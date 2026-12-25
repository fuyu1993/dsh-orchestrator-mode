/*
 * Orchestrator mode — preset runtime & host/tool layer.
 * Planner tools, review gate, change tracker and lifecycle wiring; see
 * protocol/tools/review-thread. @module dsh-orchestrator-mode
 */

import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply as applyOrchestratorUi } from './ui.js'
import { MODEL_INFO_TIMEOUT_MS, cachedModelInfo, describeAllProviders } from './model-catalogue.js'
import { normalizeReviewPolicy } from './review-policy.js'
import { normalizePricing } from './pricing.js'
import { normalizeBudgetAction } from './budget.js'
import { prepareBudgetCall, budgetAskMessage, budgetStopFields, finishBudgetCall } from './budget-runtime.js'
import {
  FINGERPRINT_INLINE_MAX_BYTES,
  FINGERPRINT_MAX_PATHS,
  UNTRACKED_NOISE_RE,
  buildNonGitEvidence,
  buildNonGitFallbackEvidence,
  clip,
  diffChunkPath,
  diffEvidenceSince,
  formatDiffStat,
  isSensitivePath,
  mixFileFingerprint,
  prioritizeDiff,
  readContextExcerpts,
  readReviewRules,
  readUntrackedEvidence,
  redactSecrets,
  repoRelativePath,
  snapshotWorkspace,
  statusPathsOf,
  unquoteGitPath,
} from './evidence.js'
import {
  ORCHESTRATOR_REVIEW_PROMPT,
  ORCHESTRATOR_REVIEW_REPAIR_PROMPT,
  ORCHESTRATOR_SYSTEM_PREFIX,
  parseReviewVerdict,
  summarizeRequirementChecks,
} from './review-verdict.js'

// Re-exported for the public surface and the existing tests.
export { parseReviewVerdict, summarizeRequirementChecks } from './review-verdict.js'
export {
  unquoteGitPath,
  diffChunkPath,
  prioritizeDiff,
  formatDiffStat,
  computeLineDiff,
  unifiedDiff,
  snapshotWorkspace,
  diffWorkspaceSnapshots,
  buildNonGitEvidence,
  buildNonGitFallbackEvidence,
} from './evidence.js'
export { normalizeAdvanced, normalizeProfiles, ADVANCED_BOUNDS } from './state.js'
import {
  ADVANCED_BOUNDS,
  DEFAULT_AUTO_STALL_INTERVENTION,
  normalizeAdvanced,
  DEFAULT_REQUIRE_REVIEW,
  DEFAULT_TIMEOUT_SECONDS,
  appendSessionOrchestrationEntry,
  cacheHitRate,
  emptyUsage,
  freshStore,
  getSessionOrchestration,
  normalizeBoolean,
  normalizeRoleEfforts,
  normalizeSelection,
  patchSessionOrchestration,
  registerOrchestratorControls,
  recordOrchestratorUsage,
  recordTurnPlannerUsage,
  resolveEffectiveConfig,
  routeLabel,
  scaled,
  setLiveStatus,
  setRuntimeDefaults,
  setTaskUsage,
  totalInputTokens,
  usageLine,
  writeOrchestratorPreference,
} from './state.js'
import {
  DEFAULT_DIFF_MAX_CHARS,
  DEFAULT_MAX_CALLS_PER_TASK,
  DEFAULT_MAX_NUDGES,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_OUTPUT_MAX_CHARS,
  DEFAULT_REVIEW_RULES_FILE,
  DEFAULT_REVIEW_THREAD,
  ERROR_STREAK_TRIGGER,
  FILE_MUTATING_TOOLS,
  GIT_EMPTY_TREE_SHA,
  MAX_FORWARDED_IMAGES,
  MAX_RECENT_TOOL_ERRORS,
  MAX_THREAD_ROUNDS,
  MAX_TRACKED_TASKS,
  MODE_PROTOCOL,
  NON_WORK_TOOLS,
  ORCHESTRATOR_DECIDE_PROMPT,
  ORCHESTRATOR_PLAN_PROMPT,
  ORCHESTRATOR_STALL_PROMPT,
  READ_TOOLS,
  RECENT_TOOL_ERROR_MAX_CHARS,
  SCREENSHOT_MAX_BYTES,
  SCREENSHOT_MEDIA_TYPES,
  SELECT_WAIT_MS,
  SHELL_FAIL_STREAK_TRIGGER,
  SHELL_TOOLS,
  conversationUserMessageCount,
  createNoticeMessage,
  estimateMessagesTokens,
  estimateTokens,
  formatCallUsage,
  isNoConcerns,
  mergeCallUsage,
  noteRecentCheck,
  noteTouchedFiles,
  objectSchema,
  orchestratorSessionId,
  requirementsSignature,
  routeKeyOf,
  shellCheckLines,
  shellCommandOf,
  syncReviewTurn,
  text,
  toolResultTextOf,
  writtenPathsOf,
} from './protocol.js'
export { name, inject, DEFAULT_PLUGIN_CONFIG } from './protocol.js'
export { formatCallUsage } from './protocol.js'
import { registerPlanningTools, registerCatalogueTools } from './tools.js'
import { registerReviewTool } from './review-thread.js'
import { registerChangeTracker } from './change-tracker.js'
import { registerStall } from './stall.js'
import { registerGate } from './gate.js'


/**
 * Parse structured JSON returned by `orchestrator_review` and enforce
 * deterministic gate rules: any blocker/major forces `fail`, and a `fail`
 * with zero findings gets a synthetic major finding so the gate stays locked.
 */
export function apply(ctx, config = {}) {
  if (config.hostUi === true) {
    ctx.inject(['webServer'], (scope) => {
      applyOrchestratorUi(scope)
    })
    return
  }

  ctx.inject(['tools'], (toolCtx) => {
    applyOrchestratorPreset(toolCtx, config)
  })
}

function applyOrchestratorPreset(ctx, config = {}) {
  const timeoutSeconds = Number.isFinite(config.timeoutSeconds) && config.timeoutSeconds > 0
    ? config.timeoutSeconds
    : DEFAULT_TIMEOUT_SECONDS
  const maxReviewRounds = Number.isInteger(config.maxReviewRounds) && config.maxReviewRounds > 0
    ? config.maxReviewRounds
    : DEFAULT_MAX_REVIEW_ROUNDS
  const maxCallsPerTask = Number.isInteger(config.maxCallsPerTask) && config.maxCallsPerTask > 0
    ? config.maxCallsPerTask
    : DEFAULT_MAX_CALLS_PER_TASK
  const maxNudges = Number.isInteger(config.maxNudges) && config.maxNudges >= 0 ? config.maxNudges : DEFAULT_MAX_NUDGES
  const diffMaxChars = Number.isInteger(config.diffMaxChars) && config.diffMaxChars > 0 ? config.diffMaxChars : DEFAULT_DIFF_MAX_CHARS
  const outputMaxChars = Number.isInteger(config.outputMaxChars) && config.outputMaxChars > 0 ? config.outputMaxChars : DEFAULT_OUTPUT_MAX_CHARS
  // Re-reviews send only what changed since the previous review. Set false to
  // always send the complete diff (for example when debugging the reviewer).
  const incrementalReview = config.incrementalReview !== false
  const reviewThread = config.reviewThread === 'always' || config.reviewThread === 'off'
    ? config.reviewThread
    : DEFAULT_REVIEW_THREAD
  // Per-role reasoning depth (and an optional lighter model for automatic stall
  // checks) keeps `decide`/`stall` cheap without flattening `plan`/`review`.
  const roleEfforts = normalizeRoleEfforts(config.roleEfforts)
  const stallSelection = normalizeSelection(config.stallSelection)
  const fallbackSelection = normalizeSelection(config.fallbackSelection)
  // `advanced` in the preset is an override layer on top of the top-level keys.
  const advancedOverrides = normalizeAdvanced(config.advanced)
  const advancedConfig = advancedOverrides === null || advancedOverrides === undefined
    ? {}
    : Object.fromEntries(Object.entries(advancedOverrides).filter(([, value]) => value !== null && value !== undefined))
  const pricing = normalizePricing(config.pricing)
  const metricsEnabled = normalizeBoolean(config.metrics) === true
  const budgetAction = normalizeBudgetAction(config.budgetAction) ?? 'downgrade'
  // `reviewPolicy` is also accepted as a top-level preset key; an `advanced`
  // override wins key-for-key just like the other runtime overrides.
  const topLevelReviewPolicy = config.reviewPolicy === false
    ? false
    : config.reviewPolicy === undefined ? undefined : normalizeReviewPolicy(config.reviewPolicy)
  // Repository review rules: a path (relative to the repository root) or false.
  const reviewRulesFile = config.reviewRulesFile === false
    ? false
    : (typeof config.reviewRulesFile === 'string' && config.reviewRulesFile.trim().length > 0
        ? config.reviewRulesFile.trim()
        : DEFAULT_REVIEW_RULES_FILE)
  // Secret protection is on by default. `redactSecrets: false` restores the
  // pre-0.8.0 behavior for users who deliberately send raw evidence.
  const redactSecretsEnabled = config.redactSecrets !== false
  const sensitivePaths = Array.isArray(config.sensitivePaths)
    ? config.sensitivePaths
        .filter(path => typeof path === 'string' && path.trim().length > 0)
        .map(path => path.trim())
    : []

  const configDefaults = {
    selection: normalizeSelection(
      typeof config.provider === 'string' && typeof config.model === 'string'
        ? { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }
        : undefined,
    ),
    executorSelection: normalizeSelection(
      typeof config.executorProvider === 'string' && typeof config.executorModel === 'string'
        ? {
            provider: config.executorProvider,
            model: config.executorModel,
            reasoningEffort: config.executorReasoningEffort,
          }
        : undefined,
    ),
    requireReview: normalizeBoolean(config.requireReview) ?? DEFAULT_REQUIRE_REVIEW,
    autoStallIntervention: normalizeBoolean(config.autoStallIntervention) ?? DEFAULT_AUTO_STALL_INTERVENTION,
    ...(roleEfforts === undefined ? {} : { roleEfforts }),
    ...(stallSelection === undefined ? {} : { stallSelection }),
    ...(fallbackSelection === undefined ? {} : { fallbackSelection }),
    // Runtime overrides start from the preset values, so a stored session/global
    // override replaces one key and keeps the rest of the preset intact.
    advanced: {
      maxReviewRounds,
      maxCallsPerTask,
      diffMaxChars,
      reviewThread,
      incrementalReview,
      timeoutSeconds,
      budgetAction,
      ...(topLevelReviewPolicy === undefined ? {} : { reviewPolicy: topLevelReviewPolicy }),
      ...advancedConfig,
    },
    ...(pricing === undefined ? {} : { pricing }),
    metrics: metricsEnabled,
    // The browser reads this back to word the "interrupt" hint with the real
    // per-call timeout instead of assuming the 5 minute default.
    timeoutSeconds: advancedConfig.timeoutSeconds ?? timeoutSeconds,
  }

  setRuntimeDefaults(configDefaults)

  const tasks = new Map()
  const stateOf = (rootId) => {
    let state = tasks.get(rootId)
    if (state === undefined) {
      state = {
        plan: undefined,
        planSteps: [],
        decisions: [],
        calls: 0,
        dirty: false,
        reviewGate: 'clean', // 'clean' | 'needs_review' | 'failed' | 'passed' | 'exhausted'
        // Monotonic mutation counter: a review records it before collecting
        // evidence and re-checks it when the reply arrives, so an edit made
        // while the review was in flight can never be unlocked by a stale pass.
        mutationSeq: 0,
        reviewRoundsInTurn: 0,
        turnMarker: undefined,
        touchedFiles: new Set(),
        lastFindings: [],
        reviewEvidence: undefined,
        reviewThread: undefined,
        reviewEpoch: 0,
        disputedIds: new Set(),
        reviewQualityTurn: undefined,
        threadCacheIneffective: false,
        reviewRouteKey: undefined,
        reviewReqSig: undefined,
        lastUnavailable: false,
        reviewUnavailable: false,
        turnBaseHead: undefined,
        nudges: 0,
        declined: false,
        errorStreak: 0,
        shellFailStreak: 0,
        // Recent shell commands of this turn with their real exit status, used
        // to cross-check the Executor's hand-written `verification` text.
        recentChecks: [],
        usage: emptyUsage(),
      }
      tasks.set(rootId, state)
      // The host route (and therefore the browser half) reaches these through a
      // `Symbol.for` registry; without one the panel simply offers no controls.
      registerOrchestratorControls(rootId, {
        interrupt: () => interruptActiveCalls(rootId) > 0,
        resetReviewSession: () => {
          state.reviewThread = undefined
          // Drop the incremental baseline too: the fresh reviewer must receive
          // the complete diff rather than "only what changed since last round".
          state.reviewEvidence = undefined
          state.threadCacheIneffective = false
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
          return state.reviewEpoch
        },
        bypassGateOnce: () => {
          state.reviewGate = 'clean'
          state.dirty = false
          state.nudges = 0
          patchSessionOrchestration(rootId, { reviewGate: state.reviewGate })
          return true
        },
      })
      if (tasks.size > MAX_TRACKED_TASKS) {
        const oldest = tasks.keys().next().value
        if (oldest !== undefined && oldest !== rootId) tasks.delete(oldest)
      }
    }
    return state
  }

  const activeCalls = new Map()
  function trackActiveCall(rootId, entry) {
    let set = activeCalls.get(rootId)
    if (set === undefined) {
      set = new Set()
      activeCalls.set(rootId, set)
    }
    set.add(entry)
    return () => {
      set.delete(entry)
      if (set.size === 0) activeCalls.delete(rootId)
    }
  }

  function interruptActiveCalls(rootId) {
    const set = activeCalls.get(rootId)
    if (set === undefined) return 0
    let count = 0
    for (const entry of set) {
      try {
        entry.interruptByUser()
        count += 1
      } catch {}
    }
    return count
  }

  /**
   * Diff-priority set for a review: files edited this turn plus the Executor's
   * declared focus areas, normalized the same way as the touched-file ledger.
   */
  function priorityPathsFor(state, cwd, repoRoot, focus) {
    const priority = new Set(state.touchedFiles ?? [])
    if (!Array.isArray(focus)) return priority
    for (const raw of focus) {
      if (typeof raw !== 'string' || raw.trim().length === 0) continue
      priority.add(repoRelativePath(cwd, repoRoot, raw.trim()))
    }
    return priority
  }

  const sessions = () => ctx.get('sessions')

  function rootIdOf(agent) {
    if (agent === undefined) return undefined
    const subagents = ctx.get('subagents')
    if (subagents !== undefined) {
      try {
        return subagents.rootOf(agent).session.header.id
      } catch {}
    }
    let header = agent.session?.header
    if (header === undefined) return agent.id
    const seen = new Set([header.id])
    while (header.parentSession !== undefined && !seen.has(header.parentSession)) {
      const parent = sessions()?.get(header.parentSession)
      if (parent === undefined) return header.parentSession
      seen.add(parent.header.id)
      header = parent.header
    }
    return header.id
  }

  function effectiveFor(agent) {
    const rootId = rootIdOf(agent)
    const store = freshStore()
    const resolved = resolveEffectiveConfig(store, rootId, configDefaults)
    const activeSelection = resolved.selection === null ? undefined : resolved.selection
    const effective = {
      ...resolved,
      rootId,
      activeSelection,
    }
    pinInheritedDefaults(effective)
    return effective
  }

  /**
   * The model + reasoning effort one Orchestrator role should run with.
   *
   * Zero configuration is fully backward compatible: with no `roleEfforts` and
   * no `stallSelection` every role resolves to the main selection exactly as
   * before. A configured effort overrides only that role; the automatic stall
   * check may also run on its own lighter model.
   */
  function selectionForKind(effective, kind) {
    const dedicatedStall = kind === 'stall'
      && effective.stallSelection !== null
      && effective.stallSelection !== undefined
      && typeof effective.stallSelection === 'object'
    const base = dedicatedStall ? effective.stallSelection : effective.activeSelection
    if (base === undefined || base === null) return base
    const effort = effective.roleEfforts !== null && typeof effective.roleEfforts === 'object'
      ? effective.roleEfforts[kind]
      : undefined
    if (typeof effort !== 'string' || effort.length === 0) return base
    return { ...base, reasoningEffort: effort }
  }

  /** Effective runtime limits: session override > global override > preset config. */
  function limitsFor(effective) {
    const advanced = effective?.advanced !== null && typeof effective?.advanced === 'object'
      ? effective.advanced
      : {}
    const pick = (key, fallback) => {
      const value = advanced[key]
      return value === undefined || value === null ? fallback : value
    }
    return {
      maxReviewRounds: pick('maxReviewRounds', maxReviewRounds),
      maxCallsPerTask: pick('maxCallsPerTask', maxCallsPerTask),
      diffMaxChars: pick('diffMaxChars', diffMaxChars),
      reviewThread: pick('reviewThread', reviewThread),
      incrementalReview: pick('incrementalReview', incrementalReview),
      timeoutSeconds: pick('timeoutSeconds', timeoutSeconds),
      maxTokensPerTask: pick('maxTokensPerTask', undefined),
      maxCostPerTask: pick('maxCostPerTask', undefined),
      budgetAction: pick('budgetAction', 'downgrade'),
    }
  }

  /** The configured backup model, when it is usable and differs from the primary. */
  function fallbackFor(effective, selection) {
    const fallback = effective?.fallbackSelection
    if (fallback === null || fallback === undefined || typeof fallback !== 'object') return undefined
    if (typeof fallback.provider !== 'string' || fallback.provider.length === 0) return undefined
    if (typeof fallback.model !== 'string' || fallback.model.length === 0) return undefined
    if (selection !== undefined && selection !== null
      && fallback.provider === selection.provider && fallback.model === selection.model) {
      return undefined
    }
    return fallback
  }

  /** Disclosure text for a request the backup model answered. */
  function fallbackNote(from, to, reason) {
    const why = typeof reason === 'string' && reason.length > 0 ? ` (${clip(reason, 160)})` : ''
    return `Primary Orchestrator ${routeLabel(from.provider, from.model)} was unavailable${why}; this reply came from the fallback ${routeLabel(to.provider, to.model)}.`
  }

  /** Notes attached to a successful tool result: fallback disclosure + truncation. */
  function noteLines(fallback, res) {
    const lines = []
    if (fallback !== undefined) lines.push(fallbackNote(fallback.from, fallback.to, fallback.reason))
    if (typeof res?.redactionCount === 'number' && res.redactionCount > 0) {
      lines.push(`已脱敏 ${res.redactionCount} 处（secret-like values were replaced with «redacted:<kind>» before sending）`)
    }
    if (res?.truncated === true) lines.push('Truncated at Orchestrator max output tokens.')
    if (typeof res?.budgetNotice === 'string' && res.budgetNotice.length > 0) lines.push(res.budgetNotice)
    return lines
  }

  /**
   * Freeze a conversation at the values it is actually using the first time it
   * runs through the Orchestrator.
   *
   * Without this, a conversation that never picked its own model has no
   * `store.sessions` entry, so a default promoted in another conversation would
   * silently rewrite it later. The entry is written lazily (one save, then the
   * cheap entry check skips it) and marked with `pinnedAt` like the entries
   * `pinSessionsToCurrentGlobal` creates.
   */
  function pinInheritedDefaults(effective) {
    const rootId = effective.rootId
    if (typeof rootId !== 'string' || rootId.length === 0) return
    const store = freshStore()
    const entry = store.sessions?.[rootId]
    const pinSelection = effective.selection !== undefined
      && effective.selectionScope !== 'session'
      && effective.selectionScope !== 'unset'
      && (entry === undefined || !('selection' in entry))
    const pinExecutor = effective.executorSelection !== undefined
      && effective.executorScope !== 'session'
      && effective.executorScope !== 'unset'
      && (entry === undefined || !('executorSelection' in entry))
    if (!pinSelection && !pinExecutor) return
    try {
      // `writeOrchestratorPreference` adopts its own write, so the preference
      // cache is current for the rest of this turn without an extra call here.
      writeOrchestratorPreference({
        scope: 'session',
        sessionId: rootId,
        ...(pinSelection ? { hasSelection: true, selection: effective.selection } : {}),
        ...(pinExecutor ? { hasExecutorSelection: true, executorSelection: effective.executorSelection } : {}),
        pinned: true,
      })
    } catch {
      // Pinning is best-effort; the conversation still resolves correctly now.
    }
  }

  let catalogue
  const catalogueAt = { value: 0 }
  let cataloguePromise

  /**
   * Flatten every provider's models into one route list, with metadata attached.
   *
   * Providers are listed a few at a time instead of one after another, and the
   * metadata already resolved here is carried on the route so `orchestrator_models`
   * does not pay a second pass. Concurrent callers share one in-flight build:
   * a plan and a model listing in the same turn would otherwise both walk every
   * provider.
   */
  async function loadCatalogue() {
    if (catalogue !== undefined && Date.now() - catalogueAt.value < 60_000) return catalogue
    if (cataloguePromise !== undefined) return cataloguePromise
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('The llm service is not available in this Host.')
    const build = (async () => {
      const providers = await describeAllProviders(llm)
      const routes = []
      for (const entry of providers) {
        const provider = entry.provider
        const providerName = provider.name ?? provider.id
        if (entry.error !== undefined) {
          routes.push({ provider: provider.id, providerName, error: entry.error })
          continue
        }
        for (const item of entry.described) {
          const model = item.model
          routes.push({
            provider: provider.id,
            providerName,
            model: model.id,
            modelName: model.name ?? model.id,
            description: model.description,
            inputModalities: model.inputModalities,
            info: item.info,
          })
        }
      }
      catalogue = routes
      catalogueAt.value = Date.now()
      return routes
    })().finally(() => {
      if (cataloguePromise === build) cataloguePromise = undefined
    })
    cataloguePromise = build
    return build
  }

  function effortIds(info) {
    return (info?.reasoning?.efforts ?? []).map(effort => effort.id)
  }

  /** Panel-facing summary of one catalogue route, reusing the resolved metadata. */
  function routeSummary(route) {
    const metadata = route.info
    const modalities = metadata?.inputModalities ?? route.inputModalities
    return {
      model: route.model,
      name: route.modelName,
      ...(metadata?.reasoning?.efforts ? { efforts: effortIds(metadata) } : {}),
      ...(metadata?.context === undefined ? {} : { contextWindow: metadata.context.contextWindow }),
      ...(Array.isArray(modalities) && modalities.includes('image') ? { supportsImages: true } : {}),
    }
  }

  // ---------------------------------------------------------------------------
  // Token-efficient requirement digest (preserves 100% of user messages + images)
  // ---------------------------------------------------------------------------

  function extractConversationDigest(messages, tokenBudget) {
    const userMessages = []
    const images = []
    let recentAssistant = ''
    const recentToolErrors = []
    const toolCallNames = new Map()

    for (const message of messages ?? []) {
      if (message.role === 'system') continue
      const textParts = []
      for (const block of message.content ?? []) {
        if (!block) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'image') {
          if (block.offloaded !== true && block.attachment !== undefined) {
            images.push(block.attachment)
            textParts.push(`[image #${images.length} attached]`)
          } else {
            textParts.push('[image attached]')
          }
        } else if (block.type === 'file') {
          textParts.push(`[file: ${block.attachment?.name ?? 'attachment'}]`)
        } else if (block.type === 'tool-call' && block.id && block.name) {
          toolCallNames.set(block.id, block.name)
        }
      }
      const joined = textParts.join('\n').trim()
      if (message.role === 'user' && message.source?.form !== 'notice') {
        if (joined.length > 0) userMessages.push(clip(joined, 8000))
      } else if (message.role === 'assistant' && joined.length > 0) {
        recentAssistant = clip(joined, 1800)
      } else if (message.role === 'tool' && message.isError === true && joined.length > 0) {
        // DSH tool results carry `toolCallId`; older/fake sessions may only carry
        // the source call id. Either way, name the failing tool so the stall
        // diagnosis can tell a repeated failure from a new one.
        const callId = typeof message.toolCallId === 'string' ? message.toolCallId : message.source?.callId
        const toolName = (typeof callId === 'string' ? toolCallNames.get(callId) : undefined) ?? 'tool'
        recentToolErrors.push(`[${toolName} error]\n${clip(joined, RECENT_TOOL_ERROR_MAX_CHARS)}`)
        if (recentToolErrors.length > MAX_RECENT_TOOL_ERRORS) recentToolErrors.shift()
      }
    }

    const reqLines = userMessages.map((msg, idx) => `[user message #${idx + 1}]\n${msg}`)
    let reqSection = reqLines.join('\n\n')
    while (estimateTokens(reqSection) > Math.max(1200, Math.floor(tokenBudget * 0.45)) && reqLines.length > 2) {
      // Keep the very first user message and the newest ones, dropping only middle prose if extreme.
      reqLines.splice(1, 1)
      reqSection = reqLines.join('\n\n')
    }

    return {
      userRequirements: reqSection || '(no user messages found)',
      recentAssistant,
      recentToolError: recentToolErrors.join('\n\n'),
      recentToolErrors,
      images: images.slice(-MAX_FORWARDED_IMAGES),
    }
  }

  // ---------------------------------------------------------------------------
  // Ground-truth repository evidence & change fingerprinting (Git + non-Git)
  // ---------------------------------------------------------------------------

  function runGit(args, cwd, signal) {
    return new Promise(resolve => {
      try {
        const fullArgs = args[0] === '-c' ? args : ['-c', 'core.quotepath=false', ...args]
        execFile('git', fullArgs, { cwd, maxBuffer: 8 * 1024 * 1024, signal, timeout: 20_000 }, (error, stdout) => {
          resolve(error === null ? String(stdout) : undefined)
        })
      } catch {
        resolve(undefined)
      }
    })
  }

  // `git status` and `git diff` always print paths relative to the repository
  // root, never to the process cwd. In a monorepo whose session started in a
  // package subdirectory, joining cwd + path used to produce a duplicated path
  // and every untracked file silently disappeared from the review evidence (and
  // every dirty file hashed to `:missing`). One cached `--show-toplevel` per cwd
  // fixes the base for every caller.
  const gitRootCache = new Map()

  /** Whether `cwd` (or an ancestor) carries a `.git` entry, file or directory. */
  function hasGitMarker(cwd) {
    let current = resolve(cwd)
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        statSync(join(current, '.git'))
        return true
      } catch {
        // Keep walking towards the filesystem root.
      }
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
    return false
  }

  async function resolveGitRoot(cwd, signal) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    const cached = gitRootCache.get(cwd)
    if (cached !== undefined) return cached
    const top = await runGit(['rev-parse', '--show-toplevel'], cwd, signal)
    if (top === undefined) {
      // A non-git directory is stable and worth caching; a git repository whose
      // lookup failed (abort, timeout) must be retried on the next call.
      if (hasGitMarker(cwd)) return cwd
      gitRootCache.set(cwd, cwd)
      return cwd
    }
    const root = top.trim().length === 0 ? cwd : top.trim()
    gitRootCache.set(cwd, root)
    if (gitRootCache.size > 200) {
      const oldest = gitRootCache.keys().next().value
      if (oldest !== undefined && oldest !== cwd) gitRootCache.delete(oldest)
    }
    return root
  }

  /**
   * Remember where HEAD stood when the turn first touched the repository.
   *
   * A review that sees only `git diff HEAD` goes blind once the Executor commits
   * its work. Capture `{ captured: true, sha }` before the first mutating call so
   * the reviewer can diff from the turn's starting point instead. `sha === undefined`
   * means the repository was still unborn, which needs the empty-tree diff.
   */
  async function captureTurnBaseHead(state, cwd, signal) {
    if (state.turnBaseHead !== undefined) return
    if (typeof cwd !== 'string' || cwd.length === 0) return
    const head = await runGit(['rev-parse', '--verify', 'HEAD'], cwd, signal)
    // A non-Git workspace has no HEAD to diff against. Capture a bounded text
    // snapshot here, before the first tool call of the turn can mutate it, and
    // keep it on the turn object: later calls reuse it, and `syncReviewTurn`
    // already drops `turnBaseHead` when the conversation enters a new turn.
    // Git repositories (including an unborn one) never pay for this snapshot.
    if (head === undefined && !hasGitMarker(cwd)) {
      let nonGitSnapshot
      try {
        nonGitSnapshot = snapshotWorkspace(cwd, { sensitivePaths })
      } catch {}
      state.turnBaseHead = {
        captured: true,
        sha: undefined,
        nonGitSnapshot,
        touchedFiles: state.touchedFiles,
      }
      return
    }
    state.turnBaseHead = { captured: true, sha: head === undefined ? undefined : head.trim() }
  }

  function snapshotNonGitTree(cwd, maxFiles = 250) {
    const entries = []
    const walk = (dir, depth) => {
      if (entries.length >= maxFiles || depth > 4) return
      let items
      try {
        items = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      items.sort((a, b) => a.name.localeCompare(b.name))
      for (const item of items) {
        if (entries.length >= maxFiles) break
        const full = join(dir, item.name)
        const rel = relative(cwd, full).replace(/\\/g, '/')
        if (UNTRACKED_NOISE_RE.test(rel)) continue
        if (item.isDirectory()) {
          walk(full, depth + 1)
        } else if (item.isFile()) {
          try {
            const st = statSync(full)
            entries.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`)
          } catch {}
        }
      }
    }
    walk(cwd, 0)
    return entries
  }

  /**
   * Cheap, bounded workspace fingerprint for read-only shell calls.
   *
   * This used to run a full `git diff HEAD` (up to 8 MB) before and after every
   * read-only command. Now it reads only `status`, `HEAD` and the dirty/untracked
   * files' own fingerprints, and never diffs. `.git/index` is deliberately not
   * part of the hash: `git status` may refresh and rewrite the index, which would
   * mark a read-only command as a change.
   */
  async function workspaceFingerprint(cwd, signal) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    const [status, head, repoRoot] = await Promise.all([
      runGit(['status', '--porcelain', '-uall'], cwd, signal),
      runGit(['rev-parse', '--verify', 'HEAD'], cwd, signal),
      resolveGitRoot(cwd, signal),
    ])
    if (status !== undefined) {
      const hash = createHash('sha256')
      hash.update(head === undefined ? 'UNBORN' : head.trim())
      hash.update('\0')
      hash.update(status)
      for (const path of statusPathsOf(status).slice(0, FINGERPRINT_MAX_PATHS)) {
        mixFileFingerprint(hash, repoRoot ?? cwd, path)
      }
      return `git:${hash.digest('hex')}`
    }
    const snap = snapshotNonGitTree(cwd)
    const hash = createHash('sha256')
    hash.update(snap.join('\n'))
    return `fs:${hash.digest('hex')}`
  }

  function sniffImageMediaType(buffer) {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return 'image/png'
    }
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
    if (buffer.length >= 6 && buffer.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
    if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      return 'image/webp'
    }
    return undefined
  }

  function insideDirectory(base, candidate) {
    return candidate === base || candidate.startsWith(base.endsWith(sep) ? base : base + sep)
  }

  // On case-insensitive filesystems a caller may spell an in-workspace path
  // with different case; let the native realpath decide the canonical spelling
  // instead of rejecting the lexical comparison up front.
  function insideDirectoryIgnoringCase(base, candidate) {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return false
    const foldedBase = base.toLowerCase()
    const foldedCandidate = candidate.toLowerCase()
    return foldedCandidate === foldedBase
      || foldedCandidate.startsWith(foldedBase.endsWith(sep) ? foldedBase : foldedBase + sep)
  }

  function canonicalRealpath(path) {
    return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path)
  }

  /**
   * Resolve one caller-supplied screenshot path, refusing paths outside `cwd`.
   *
   * The lexical check alone lets a symlink inside the workspace point at an
   * image outside it; the real paths are compared as well. A path that does not
   * exist keeps its lexical value so the caller reports "unreadable" rather than
   * a misleading "outside the working directory".
   */
  function resolveInsideDirectory(cwd, candidate) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    const base = resolve(cwd)
    const full = isAbsolute(candidate) ? resolve(candidate) : resolve(base, candidate)
    if (!insideDirectory(base, full) && !insideDirectoryIgnoringCase(base, full)) return undefined
    let realBase
    try {
      realBase = canonicalRealpath(base)
    } catch {
      realBase = base
    }
    let realFull
    try {
      realFull = canonicalRealpath(full)
    } catch {
      return full
    }
    return insideDirectory(realBase, realFull) ? realFull : undefined
  }

  /**
   * Read and hash local screenshot files in memory before admitting attachments,
   * so follow-up rounds in a multi-turn thread can skip unchanged screenshots
   * without writing duplicate attachments or paying for identical images again.
   */
  function readScreenshotCandidates(cwd, screenshots, capacity) {
    if (capacity <= 0 || !Array.isArray(screenshots) || screenshots.length === 0) {
      return { candidates: [], notes: [] }
    }
    const candidates = new Map()
    const notes = []
    for (const raw of screenshots.slice(0, capacity)) {
      if (typeof raw !== 'string' || raw.trim().length === 0) continue
      const requested = raw.trim()
      const full = resolveInsideDirectory(cwd, requested)
      if (full === undefined) {
        notes.push(`${requested} (outside the working directory)`)
        continue
      }
      if (candidates.has(full)) continue
      let buffer
      try {
        const stats = statSync(full)
        if (!stats.isFile() || stats.size === 0 || stats.size > SCREENSHOT_MAX_BYTES) {
          notes.push(`${requested} (unreadable or too large)`)
          continue
        }
        buffer = readFileSync(full)
      } catch {
        notes.push(`${requested} (unreadable)`)
        continue
      }
      const mediaType = sniffImageMediaType(buffer) ?? SCREENSHOT_MEDIA_TYPES.get(`.${full.split('.').pop()?.toLowerCase() ?? ''}`)
      if (mediaType === undefined) {
        notes.push(`${requested} (not a supported image)`)
        continue
      }
      const sha256 = createHash('sha256').update(buffer).digest('hex')
      candidates.set(full, {
        key: full,
        requested,
        name: basename(full),
        mediaType,
        buffer,
        sha256,
      })
    }
    return { candidates: [...candidates.values()], notes }
  }

  async function admitScreenshotCandidates(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { images: [], admittedCandidates: [], notes: [] }
    }
    const attachments = ctx.get('attachments')
    if (attachments === undefined || typeof attachments.admitPromptContent !== 'function') {
      return {
        images: [],
        admittedCandidates: [],
        notes: ['(this Host cannot attach local images to the Orchestrator call)'],
      }
    }
    const parts = candidates.map(c => ({
      type: 'image',
      mediaType: c.mediaType,
      data: c.buffer.toString('base64'),
      name: c.name,
    }))
    try {
      const admitted = await attachments.admitPromptContent(parts)
      const images = []
      const admittedCandidates = []
      admitted.forEach((part, index) => {
        if (part?.type === 'image' && part.attachment !== undefined) {
          images.push(part.attachment)
          if (index < candidates.length) admittedCandidates.push(candidates[index])
        }
      })
      return { images, admittedCandidates, notes: [] }
    } catch (error) {
      return {
        images: [],
        admittedCandidates: [],
        notes: [`(image attachment refused: ${error instanceof Error ? error.message : String(error)})`],
      }
    }
  }

  async function collectRepositoryEvidence(cwd, signal, charBudget = diffMaxChars, priority, turnBaseHead) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    // `status`, `HEAD` and the repository root are independent; run them in parallel.
    const [status, head, repoRoot] = await Promise.all([
      runGit(['status', '--porcelain', '-uall'], cwd, signal),
      runGit(['rev-parse', '--verify', 'HEAD'], cwd, signal),
      resolveGitRoot(cwd, signal),
    ])
    if (status === undefined) {
      // Non-Git workspace: diff the turn's in-memory baseline against the
      // current text files so the reviewer sees content, not only file
      // metadata. Missing baselines, snapshot-limit overruns and unexpected
      // errors all fall through to the historical file list — review continues.
      const baseline = turnBaseHead?.nonGitSnapshot
      let snapshotNote
      try {
        if (baseline?.ok === true) {
          const current = snapshotWorkspace(cwd, { sensitivePaths })
          if (current.ok === true) {
            return buildNonGitEvidence(baseline, current, {
              charBudget,
              priority,
              redactSecrets: redactSecretsEnabled,
              sensitivePaths,
            })
          }
          snapshotNote = current.detail
        } else {
          snapshotNote = baseline?.detail
        }
      } catch {}
      const listed = snapshotNonGitTree(cwd, 120)
        .filter(line => !isSensitivePath(line.replace(/:\d+:\d+$/, ''), sensitivePaths))
      if (listed.length === 0) return undefined
      return buildNonGitFallbackEvidence(listed, {
        detail: snapshotNote,
        touchedPaths: [...(turnBaseHead?.touchedFiles ?? [])],
      })
    }

    const currentHead = head === undefined ? undefined : head.trim()
    const unborn = currentHead === undefined
    // A task whose Executor commits before submitting would otherwise hand the
    // reviewer an empty diff. Capture the turn's starting HEAD and diff from it,
    // falling back to the empty tree when the repository had no first commit.
    const captured = turnBaseHead?.captured === true
    const baseSha = captured ? turnBaseHead.sha : undefined
    const emptyTreeDiff = captured && baseSha === undefined && currentHead !== undefined
    const committedSinceTurn = captured && baseSha !== undefined && currentHead !== baseSha
    const diffTarget = emptyTreeDiff
      ? GIT_EMPTY_TREE_SHA
      : committedSinceTurn
        ? baseSha
        : undefined

    // The diff and the commit log are independent too. There is no `git diff
    // --stat` child process any more: the stats are counted from the diff text
    // below, which an unborn repository's two diffs also feed.
    let workingDiff
    let stagedDiff
    let commitLog
    if (emptyTreeDiff) {
      [workingDiff, commitLog] = await Promise.all([
        runGit(['--no-pager', 'diff', GIT_EMPTY_TREE_SHA], cwd, signal),
        runGit(['--no-pager', 'log', '--oneline'], cwd, signal),
      ])
    } else if (committedSinceTurn) {
      [workingDiff, commitLog] = await Promise.all([
        runGit(['--no-pager', 'diff', baseSha], cwd, signal),
        runGit(['--no-pager', 'log', '--oneline', `${baseSha}..HEAD`], cwd, signal),
      ])
    } else {
      // A repository without a first commit keeps everything staged, where
      // `git diff` alone shows nothing; include the index as well.
      [workingDiff, stagedDiff] = await Promise.all([
        unborn
          ? runGit(['--no-pager', 'diff'], cwd, signal)
          : runGit(['--no-pager', 'diff', 'HEAD'], cwd, signal),
        unborn ? runGit(['--no-pager', 'diff', '--cached'], cwd, signal) : Promise.resolve(undefined),
      ])
    }

    const files = status
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && !UNTRACKED_NOISE_RE.test(line))
    const body = [workingDiff, stagedDiff].filter(chunk => typeof chunk === 'string' && chunk.trim().length > 0).join('\n')
    const log = typeof commitLog === 'string' ? commitLog.trim() : ''
    if (body.trim().length === 0 && files.length === 0 && log.length === 0) return undefined
    const stat = formatDiffStat(body)

    const budget = Math.max(2000, charBudget - 4000)
    const prioritized = prioritizeDiff(body, budget, priority, {
      redactSecrets: redactSecretsEnabled,
      sensitivePaths,
    })
    const untracked = readUntrackedEvidence(
      repoRoot ?? cwd,
      status,
      Math.max(0, budget - prioritized.diff.length),
      priority,
      { redactSecrets: redactSecretsEnabled, sensitivePaths },
    )
    // The policy line count includes untracked text files as well: a one-line
    // tracked import plus a 200-line new module is not a trivial change. Any
    // untracked file whose line count is unknown (too large, binary, sensitive,
    // over a read limit) makes the count unknown rather than under-reporting.
    const untrackedPaths = status
      .split('\n')
      .filter(line => /^\?\?\s/.test(line))
      .map(line => unquoteGitPath(line.slice(3)))
      .filter(path => path.length > 0 && !UNTRACKED_NOISE_RE.test(path))
    let untrackedLines = 0
    let untrackedLinesComplete = true
    for (const path of untrackedPaths) {
      const count = untracked?.lineCounts?.get(path)
      if (typeof count !== 'number') {
        untrackedLinesComplete = false
        break
      }
      untrackedLines += count
    }
    const policyChangedLines = untrackedLinesComplete
      ? (stat === undefined && untrackedLines === 0 ? null : (stat === undefined ? 0 : stat.added + stat.removed) + untrackedLines)
      : null
    const chunkPaths = body
      .split(/^(?=diff --git )/m)
      .filter(chunk => chunk.length > 0)
      .map(chunk => diffChunkPath(chunk))
      .filter(path => path.length > 0)
    // Returned to the review-policy layer: every path touched this turn,
    // including ones whose diff was clipped or whose content is withheld.
    const changedPaths = [...new Set([...statusPathsOf(status), ...chunkPaths])]
    const sections = [
      '[repository evidence collected by runtime]',
      ...(diffTarget !== undefined
        ? [`Evidence baseline: ${emptyTreeDiff ? 'empty tree (repository had no first commit when this turn started)' : `HEAD ${diffTarget.slice(0, 12)} (captured at the start of this turn)`} — committed and uncommitted changes are both included.`]
        : []),
      'Changed files:',
      changedPaths.slice(0, 200).map(line => `  ${line}`).join('\n') || '  (none tracked)',
    ]
    if (log.length > 0) {
      sections.push('', 'Commits made during this task:', clip(log, 3000))
    }
    if (stat !== undefined) {
      sections.push('', `Diff stat: +${stat.added} -${stat.removed} across ${stat.files} file(s)`, clip(stat.text, 3000))
    }
    if (prioritized.diff.trim().length > 0) {
      sections.push('', '```diff', prioritized.diff.trim(), '```')
    } else {
      sections.push('', '(no tracked diff)')
    }
    if (untracked !== undefined) {
      // Only oversized new files: say so, instead of advertising "full contents"
      // over a block that carries annotations and no source.
      const onlySkipped = untracked.blocks.size === 0 && (untracked.tooLarge.length > 0 || (untracked.withheld?.length ?? 0) > 0)
      sections.push(
        '',
        onlySkipped
          ? 'Untracked new files (not shown: over the per-file evidence limit or a sensitive path):'
          : 'Untracked new files (full contents; `git diff` cannot show them):',
        '```diff',
        untracked.text,
        '```',
      )
    }
    // Only the chunks that fit the budget count as reviewed; a file trimmed in
    // this round must be treated as new in the next one, not "unchanged".
    const omittedPaths = prioritized.omittedPaths
    const withheldPaths = prioritized.withheldPaths ?? new Set()
    const chunks = new Map()
    for (const chunk of body.split(/^(?=diff --git )/m).filter(item => item.length > 0)) {
      const path = diffChunkPath(chunk)
      if (path.length === 0 || omittedPaths.has(path) || withheldPaths.has(path)) continue
      // In an unborn repository the body concatenates the working-tree diff and
      // the staged diff, so one path can appear twice (staged then modified
      // again). Keep both halves; overwriting the first one made the next
      // incremental review treat a changed working tree as unchanged.
      const previous = chunks.get(path)
      chunks.set(path, previous === undefined ? chunk : `${previous}\n${chunk}`)
    }
    return {
      text: sections.join('\n'),
      chunks,
      untracked: untracked?.blocks ?? new Map(),
      withheld: [...new Set([...withheldPaths, ...(untracked?.withheld ?? [])])],
      changedPaths,
      diffStat: stat,
      policyChangedLines,
    }
  }

  // ---------------------------------------------------------------------------
  // Orchestrator model invocation + live status streaming
  // ---------------------------------------------------------------------------

  async function runOrchestrator({
    agent,
    selection,
    systemPrompt,
    body,
    images,
    messages: explicitMessages,
    sessionId: explicitSessionId,
    kind,
    trackReviewUnavailable = kind === 'review',
    signal,
    step,
    timeoutSeconds: callTimeoutSeconds = timeoutSeconds,
    budgetPrep: providedBudgetPrep,
  }) {
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('The llm service is not available in this Host.')

    const rootId = rootIdOf(agent)
    const state = stateOf(rootId)
    // Keep the turn marker current before recording usage.
    syncReviewTurn(state, conversationUserMessageCount(agent), rootId)
    const effective = effectiveFor(agent)
    const limits = limitsFor(effective)
    const budgetPrep = providedBudgetPrep ?? await prepareBudgetCall({ effective, limits, state, rootId, selection, llm })
    const budget = budgetPrep.budget
    const budgetFrom = budgetPrep.from
    if (budgetFrom !== undefined && selection === budgetFrom) selection = budgetPrep.selection
    if (budget.ask) throw new Error(budgetAskMessage(budget))
    const startedAt = Date.now()

    const publishLive = (extra = {}) => {
      setLiveStatus(rootId, {
        kind,
        provider: selection.provider,
        model: selection.model,
        startedAt,
        ...(step === undefined ? {} : { step }),
        ...extra,
      })
    }

    if (budget.stop) {
      state.reviewGate = 'exhausted'
      state.dirty = false
      state.nudges = 0
      patchSessionOrchestration(rootId, { reviewGate: 'exhausted', usage: { ...state.usage } })
      const failure = 'Orchestrator budget limit reached (budgetAction=stop); calls are stopped for this task.'
      publishLive({ status: 'unavailable', summary: failure })
      return {
        text: '',
        usage: undefined,
        interrupted: false,
        unavailable: true,
        budgetStopped: true,
        truncated: false,
        failure,
        ...budgetStopFields(budget),
      }
    }

    publishLive({ status: 'running', chars: 0 })

    const controller = new AbortController()
    let timedOut = false
    let interruptedByUser = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, callTimeoutSeconds * 1000)
    const abort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const untrack = rootId === undefined ? () => {} : trackActiveCall(rootId, {
      interruptByUser: () => {
        interruptedByUser = true
        controller.abort()
      },
    })

    let prepared
    try {
      prepared = await llm.prepareCall({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      }, controller.signal)
    } catch (error) {
      if (selection.reasoningEffort !== undefined && !controller.signal.aborted) {
        try {
          prepared = await llm.prepareCall({ provider: selection.provider, model: selection.model }, controller.signal)
        } catch (retryError) {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          untrack()
          const msg = retryError instanceof Error ? retryError.message : String(retryError)
          state.lastUnavailable = true
          if (trackReviewUnavailable) state.reviewUnavailable = true
          publishLive({ status: 'unavailable', summary: msg })
          return { text: '', unavailable: true, interrupted: interruptedByUser, truncated: false, failure: msg }
        }
      } else {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        untrack()
        const msg = error instanceof Error ? error.message : String(error)
        state.lastUnavailable = true
        if (trackReviewUnavailable) state.reviewUnavailable = true
        publishLive({ status: 'unavailable', summary: msg })
        return { text: '', unavailable: true, interrupted: interruptedByUser, truncated: false, failure: msg }
      }
    }

    const acceptsImages = Array.isArray(prepared.inputModalities) && prepared.inputModalities.includes('image')
    let streamMessages
    if (Array.isArray(explicitMessages) && explicitMessages.length > 0) {
      streamMessages = explicitMessages.map(msg => {
        const blocks = Array.isArray(msg?.content) ? msg.content : []
        const content = acceptsImages ? blocks : blocks.filter(block => block?.type !== 'image')
        return {
          role: msg.role,
          content,
          ...(msg?.source === undefined ? {} : { source: msg.source }),
        }
      })
    } else {
      const content = [{ type: 'text', text: body }]
      if (acceptsImages && Array.isArray(images) && images.length > 0) {
        for (const attachment of images) {
          if (attachment !== undefined) content.push({ type: 'image', attachment })
        }
      }
      streamMessages = [{ role: 'user', content }]
    }
    const streamSessionId = explicitSessionId ?? orchestratorSessionId(rootId, state.turnMarker, `${kind}-${state.calls}`)

    // Secret-shaped text is replaced before the request leaves the Host. The
    // same pass covers plan/decide/stall bodies, verification text, context
    // excerpts and review evidence, so no caller has to remember to opt in.
    let redactionCount = 0
    if (redactSecretsEnabled) {
      streamMessages = streamMessages.map(message => {
        if (!Array.isArray(message.content)) return message
        let changed = false
        const content = message.content.map(block => {
          if (block?.type !== 'text' || typeof block.text !== 'string') return block
          const redacted = redactSecrets(block.text)
          if (redacted.count === 0) return block
          redactionCount += redacted.count
          changed = true
          return { ...block, text: redacted.text }
        })
        return changed ? { ...message, content } : message
      })
      if (redactionCount > 0) {
        const last = streamMessages[streamMessages.length - 1]
        const note = `[secret redaction] 已脱敏 ${redactionCount} 处 — secret-like values were replaced with «redacted:<kind>» before sending.`
        if (last !== undefined && Array.isArray(last.content)) {
          const textIndex = last.content.findIndex(block => block?.type === 'text' && typeof block.text === 'string')
          const content = [...last.content]
          if (textIndex >= 0) content[textIndex] = { ...content[textIndex], text: `${note}\n\n${content[textIndex].text}` }
          else content.unshift({ type: 'text', text: note })
          streamMessages[streamMessages.length - 1] = { ...last, content }
        }
      }
    }

    let answer = ''
    let usage
    let failure
    let replayState
    let truncated = false
    let lastProgressAt = 0
    const callStarted = Date.now()
    try {
      const callConfig = prepared.config ?? {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      }
      const stream = prepared.stream({
        ...callConfig,
        system: systemPrompt,
        messages: streamMessages,
        ...(streamSessionId === undefined ? {} : { sessionId: streamSessionId }),
        signal: controller.signal,
        purpose: 'orchestrator',
      })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') {
          answer += chunk.text
          const now = Date.now()
          if (now - lastProgressAt >= 600) {
            lastProgressAt = now
            publishLive({ status: 'running', chars: answer.length })
          }
        } else if (chunk.type === 'usage') {
          usage = chunk.usage
        } else if (chunk.type === 'finish') {
          if (chunk.replayState !== undefined) replayState = chunk.replayState
          if (chunk.reason.kind === 'max-tokens') truncated = true
          if (chunk.reason.kind === 'error') failure = chunk.reason.failure?.message ?? 'the Orchestrator model returned an error'
          if (chunk.reason.kind === 'aborted' && timedOut) failure = `Orchestrator call exceeded ${callTimeoutSeconds}s`
        }
      }
    } catch (error) {
      if (!interruptedByUser) {
        failure = error instanceof Error ? error.message : String(error)
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      untrack()
    }

    const durationMs = Date.now() - callStarted
    const unavailable = failure !== undefined && answer.trim().length === 0
    recordOrchestratorUsage(state.usage, { kind, usage, durationMs, truncated, unavailable })
    recordTurnPlannerUsage(rootId, state.turnMarker, { usage, durationMs })
    if (rootId !== undefined && state.turnMarker !== undefined) {
      patchSessionOrchestration(rootId, { turnMarker: state.turnMarker })
    }
    setTaskUsage(rootId, state.usage)
    state.calls += 1

    const budgetFields = {
      usedSelection: selection,
      ...finishBudgetCall({ prep: budgetPrep, selection, downgraded: budgetFrom !== undefined }),
    }

    if (interruptedByUser) {
      publishLive({ status: 'interrupted' })
      return { text: '', usage, interrupted: true, unavailable: false, truncated: false, redactionCount, ...budgetFields }
    }
    if (unavailable) {
      state.lastUnavailable = true
      if (trackReviewUnavailable) state.reviewUnavailable = true
      publishLive({ status: 'unavailable', summary: failure })
      return { text: '', usage, interrupted: false, unavailable: true, truncated: false, failure, redactionCount, ...budgetFields }
    }

    state.lastUnavailable = false
    if (trackReviewUnavailable) state.reviewUnavailable = false
    return {
      text: answer.trim(),
      usage,
      failure,
      interrupted: false,
      unavailable: false,
      truncated,
      durationMs,
      replayState,
      sentMessages: streamMessages,
      publishLive,
      redactionCount,
      ...budgetFields,
    }
  }

  /**
   * One cheap recovery attempt when a review reply is not usable JSON.
   *
   * Only the draft excerpt and the schema are sent again — never the diff or the
   * requirements — so a formatting hiccup costs a small call instead of a whole
   * extra Executor round. The caller keeps the original failure if this returns
   * undefined.
   */
  async function repairReviewJson(agent, selection, rawText, signal, budget, callTimeoutSeconds = timeoutSeconds) {
    if (typeof rawText !== 'string' || rawText.trim().length === 0) return undefined
    const rootId = rootIdOf(agent)
    const state = stateOf(rootId)
    try {
      const res = await runOrchestrator({
        agent,
        selection,
        systemPrompt: ORCHESTRATOR_REVIEW_REPAIR_PROMPT,
        body: clip([
          '[draft review output to convert]',
          clip(rawText, 12000),
          '',
          'Reply with ONLY the JSON object described by the system prompt.',
        ].join('\n'), budget * 3),
        images: [],
        sessionId: orchestratorSessionId(rootId, state.turnMarker, `repair-${state.calls}`),
        kind: 'review',
        trackReviewUnavailable: false,
        signal,
        timeoutSeconds: callTimeoutSeconds,
      })
      if (res.interrupted || res.unavailable || res.text.trim().length === 0) return undefined
      const parsed = parseReviewVerdict(res.text)
      return parsed.ok === true ? { parsed, usage: res.usage } : undefined
    } catch {
      return undefined
    }
  }

  async function resolveContextBudget(selection, signal) {
    let contextWindow = 128_000
    try {
      // The shared cache keeps a repeated plan/decide/review sequence from
      // paying one metadata round-trip before every single call.
      const info = await cachedModelInfo(ctx.get('llm'), selection.provider, selection.model)
      contextWindow = info?.context?.contextWindow ?? contextWindow
    } catch {}
    return Math.max(8_000, Math.floor((contextWindow - 8_000) * 0.72))
  }

  // ---------------------------------------------------------------------------
  // System prompt section
  // ---------------------------------------------------------------------------

  ctx.effect(() => {
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt === undefined) return () => {}
    return systemPrompt.section({
      name: 'orchestrator-mode-protocol',
      order: 120,
      text: MODE_PROTOCOL,
    })
  }, 'orchestrator-mode.protocol')

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

    const runtime = { ADVANCED_BOUNDS, ERROR_STREAK_TRIGGER, FILE_MUTATING_TOOLS, MAX_FORWARDED_IMAGES, MAX_THREAD_ROUNDS, MODEL_INFO_TIMEOUT_MS, NON_WORK_TOOLS, ORCHESTRATOR_DECIDE_PROMPT, ORCHESTRATOR_PLAN_PROMPT, ORCHESTRATOR_REVIEW_PROMPT, ORCHESTRATOR_STALL_PROMPT, READ_TOOLS, SELECT_WAIT_MS, SHELL_FAIL_STREAK_TRIGGER, SHELL_TOOLS, admitScreenshotCandidates, appendSessionOrchestrationEntry, cacheHitRate, cachedModelInfo, captureTurnBaseHead, clip, collectRepositoryEvidence, conversationUserMessageCount, createNoticeMessage, ctx, diffEvidenceSince, effectiveFor, effortIds, estimateMessagesTokens, extractConversationDigest, fallbackFor, fallbackNote, formatCallUsage, getSessionOrchestration, isNoConcerns, limitsFor, loadCatalogue, maxNudges, mergeCallUsage, normalizeBoolean, noteLines, noteRecentCheck, noteTouchedFiles, objectSchema, orchestratorSessionId, outputMaxChars, parseReviewVerdict, patchSessionOrchestration, priorityPathsFor, readContextExcerpts, readReviewRules, readScreenshotCandidates, redactSecretsEnabled, repairReviewJson, repoRelativePath, requirementsSignature, resolveContextBudget, resolveGitRoot, reviewRulesFile, rootIdOf, routeKeyOf, routeLabel, routeSummary, runOrchestrator, selectionForKind, sensitivePaths, shellCheckLines, shellCommandOf, stateOf, summarizeRequirementChecks, syncReviewTurn, text, toolResultTextOf, totalInputTokens, usageLine, workspaceFingerprint, writeOrchestratorPreference, writtenPathsOf }

  registerPlanningTools(runtime)



  registerReviewTool(runtime)

  registerCatalogueTools(runtime)



  // ---------------------------------------------------------------------------
  // Lifecycle hooks: user interrupt, mutation tracking, stall intervention, review gate
  // ---------------------------------------------------------------------------

  ctx.effect(() => ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent === undefined) return
    if (message?.role === 'user' && message?.source?.kind === 'user') {
      interruptActiveCalls(rootIdOf(agent))
    }
  }), 'orchestrator-mode.user-interrupt')

  registerChangeTracker(runtime)

  registerStall(runtime)

  registerGate(runtime)
}
