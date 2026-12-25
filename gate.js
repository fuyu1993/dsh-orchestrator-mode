/*
 * Orchestrator mode — gate.js lifecycle wiring extracted from index.js.
 */

import { recordTurnMetrics } from './metrics-recorder.js'

export function registerGate(runtime) {
  const { conversationUserMessageCount, createNoticeMessage, ctx, effectiveFor, limitsFor, maxNudges, patchSessionOrchestration, stateOf, syncReviewTurn } = runtime
  return   ctx.effect(() => ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
      if (agent === undefined || agent.session?.header?.parentSession !== undefined) return
      const effective = effectiveFor(agent)
      const state = stateOf(effective.rootId)
      // A new turn resets the review budget. Prefer the user-message count (Tool
      // calls have no turn number); fall back to the turn id when unavailable.
      const marker = conversationUserMessageCount(agent)
        ?? (typeof turn === 'number' ? `turn:${turn}` : undefined)
      // Metrics are recorded once per user turn when the agent actually stops
      // (not on an intermediate stop that this gate answers with a steer).
      const record = async () => {
        try {
          await recordTurnMetrics({ ctx, agent, effective, state, marker })
        } catch {}
      }
      if (!effective.requireReview) {
        await record()
        return
      }
      const selection = effective.activeSelection
      if (selection === undefined) return
      const limits = limitsFor(effective)
      if (state.declined || state.reviewUnavailable || state.calls >= limits.maxCallsPerTask) {
        await record()
        return
      }

      syncReviewTurn(state, marker, effective.rootId)

      if (state.reviewGate === 'failed') {
        if (state.reviewRoundsInTurn >= limits.maxReviewRounds) {
          // Keep the release visible in the panel as its own state: hiding it as
          // 'clean' made the panel fall back to "needs review" for a gate that
          // was actually released after the retry cap.
          state.reviewGate = 'exhausted'
          state.dirty = false
          patchSessionOrchestration(effective.rootId, { reviewGate: state.reviewGate })
          agent.steer(createNoticeMessage(
            `Orchestrator review failed ${limits.maxReviewRounds} times in a row. Stop automatic retries and honestly report the remaining unresolved findings and trade-offs to the user.`,
            `Orchestrator 连续 ${limits.maxReviewRounds} 轮未通过，请向用户如实汇报分歧`,
          ))
          return
        }
        if (state.nudges >= maxNudges + limits.maxReviewRounds) {
          await record()
          return
        }
        state.nudges += 1
        const unresolved = state.lastFindings
          .filter(f => f.severity === 'blocker' || f.severity === 'major')
          .map(f => `- [${f.severity}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} ` : ''}${f.problem}${f.fix ? ` (Fix: ${f.fix})` : ''}`)
          .join('\n')
        agent.steer(createNoticeMessage(
          `Orchestrator quality gate is still LOCKED because the last review failed.\n\nUnresolved findings:\n${unresolved || '(see previous review)'}\n\nFix these issues, re-run verification checks, and call \`orchestrator_review\` again before finishing.`,
          '质量闸门未通过：请修复 blocker/major 问题后重新调用 orchestrator_review',
        ))
        return
      }

      if (state.reviewGate === 'needs_review' || state.dirty) {
        if (state.nudges >= maxNudges) {
          await record()
          return
        }
        state.nudges += 1
        state.dirty = false
        agent.steer(createNoticeMessage(
          'Before closing this turn: the workspace changed and has not passed `orchestrator_review`. Run your build/test verification checks and call `orchestrator_review` with the real command outputs in `verification`.',
          '质量闸门提醒：工作区已修改，交付前请先调用 orchestrator_review 审查',
        ))
        return
      }
      await record()
    }), 'orchestrator-mode.quality-gate')
}
