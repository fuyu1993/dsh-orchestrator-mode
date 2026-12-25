/*
 * Orchestrator mode — change-tracker.js lifecycle wiring extracted from index.js.
 */

import {
  captureFileSignatures,
  describeSubagentCall,
  diffFileSignatures,
  isAttributionTool,
  mergeAttribution,
} from './attribution.js'

export function registerChangeTracker(runtime) {
  const { FILE_MUTATING_TOOLS, NON_WORK_TOOLS, READ_TOOLS, SHELL_TOOLS, captureTurnBaseHead, conversationUserMessageCount, ctx, getSessionOrchestration, noteRecentCheck, noteTouchedFiles, patchSessionOrchestration, resolveGitRoot, rootIdOf, shellCommandOf, stateOf, syncReviewTurn, toolResultTextOf, workspaceFingerprint, writtenPathsOf } = runtime
  return   ctx.effect(() => ctx.on('tools/execute', async (execution, next) => {
      const agent = execution.agent
      if (agent === undefined) return await next()
  
      const rootId = rootIdOf(agent)
      const state = stateOf(rootId)
      // A new user turn must clear the previous turn's ledger before this turn's
      // edits are recorded — syncing only inside the review would erase exactly
      // the files it is about to review.
      syncReviewTurn(state, conversationUserMessageCount(agent), rootId)
  
      if (NON_WORK_TOOLS.has(execution.name)) {
        return await next()
      }
  
      const isWrite = FILE_MUTATING_TOOLS.has(execution.name)
      const isShell = SHELL_TOOLS.has(execution.name)
      const isAttribution = isAttributionTool(execution.name)
      const cwd = agent.session?.header?.cwd
      // `subagent`, `workflow` and third-party MCP tools are not known writers,
      // but they may still modify the workspace. Sample the fingerprint around
      // them exactly like a shell call instead of assuming the worst.
      const isUnknown = !isWrite && !isShell && !READ_TOOLS.has(execution.name)
  
      // Remember where HEAD stood before this turn mutates anything, so a review
      // still sees work the Executor committed before submitting.
      if (cwd !== undefined) {
        await captureTurnBaseHead(state, cwd, execution.signal).catch(() => {})
      }
  
      // Sample around every shell/unknown call, even in an already dirty
      // workspace: skipping the comparison made each read-only command bump the
      // mutation counter, which in turn marked earlier passing checks `stale`.
      const sampleBefore = (isShell || isUnknown) && cwd !== undefined
      const before = sampleBefore ? await workspaceFingerprint(cwd, execution.signal).catch(() => undefined) : undefined
      const attributionRoot = isAttribution && cwd !== undefined
        ? (await resolveGitRoot(cwd, execution.signal).catch(() => undefined) ?? cwd)
        : undefined
      const beforeSignatures = attributionRoot !== undefined ? captureFileSignatures(attributionRoot) : undefined
  
      const startedAt = Date.now()
      const result = await next()
  
      // Record every shell command with the workspace counter it ran against, so
      // the review can tell a check that still describes the workspace from one
      // that predates the last edit. `check.seq` is refreshed below when this
      // very command is the one that changed files.
      const check = isShell
        ? noteRecentCheck(state, shellCommandOf(execution), {
            isError: result?.isError === true,
            text: toolResultTextOf(result),
          }, Date.now() - startedAt)
        : undefined
  
      if (result?.isError === true) {
        state.errorStreak += 1
        // A failing shell command independent of source edits is the classic
        // "edit → run test → fail → edit again" loop; `errorStreak` alone misses it
        // because every successful edit resets it.
        if (isShell) state.shellFailStreak = (state.shellFailStreak ?? 0) + 1
        return result
      }
      state.errorStreak = 0
      if (isShell) state.shellFailStreak = 0
  
      if (!isWrite && READ_TOOLS.has(execution.name)) {
        return result
      }

      let attributionChanged = false
      if (isAttribution && attributionRoot !== undefined && beforeSignatures !== undefined) {
        const afterSignatures = captureFileSignatures(attributionRoot)
        const paths = diffFileSignatures(beforeSignatures, afterSignatures)
        if (paths.length > 0) {
          attributionChanged = true
          const described = describeSubagentCall(execution)
          state.attributions = mergeAttribution(state.attributions ?? [], { ...described, paths })
          noteTouchedFiles(state, attributionRoot, attributionRoot, paths)
          const record = getSessionOrchestration(rootId)
          const prior = Array.isArray(record?.attributions) ? record.attributions : []
          patchSessionOrchestration(rootId, {
            attributions: [...prior, { ...described, paths, at: Date.now() }].slice(-12),
          })
        }
      }
  
      const markWorkspaceDirty = () => {
        state.dirty = true
        state.mutationSeq = (state.mutationSeq ?? 0) + 1
        // A formatter or coverage run may rewrite files as a side effect: the
        // check itself is not stale relative to its own write, only to later ones.
        if (check !== undefined) check.seq = state.mutationSeq
        state.reviewUnavailable = false
        state.reviewGate = 'needs_review'
        if (getSessionOrchestration(rootId)?.reviewGate !== state.reviewGate) {
          patchSessionOrchestration(rootId, { reviewGate: state.reviewGate })
        }
      }
  
      if (isWrite) {
        const repoRoot = cwd === undefined
          ? undefined
          : await resolveGitRoot(cwd, execution.signal).catch(() => undefined)
        // 0.2.3 renamed ToolExecution#args to #arguments; read both so a review
        // keeps seeing which files the turn touched on either release line.
        noteTouchedFiles(state, cwd, repoRoot, writtenPathsOf(execution.arguments ?? execution.args))
        markWorkspaceDirty()
        return result
      }
  
      if ((isShell || isUnknown) && cwd !== undefined) {
        if (before === undefined) {
          markWorkspaceDirty()
          return result
        }
        const after = await workspaceFingerprint(cwd, execution.signal).catch(() => undefined)
        if (after !== undefined && after === before && !attributionChanged) return result
        markWorkspaceDirty()
        return result
      }
  
      markWorkspaceDirty()
      return result
    }), 'orchestrator-mode.change-tracker')
}
