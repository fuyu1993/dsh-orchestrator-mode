/*
 * Orchestrator mode — stall.js lifecycle wiring extracted from index.js.
 */

export function registerStall(runtime) {
  const { ERROR_STREAK_TRIGGER, ORCHESTRATOR_STALL_PROMPT, SHELL_FAIL_STREAK_TRIGGER, appendSessionOrchestrationEntry, clip, createNoticeMessage, ctx, effectiveFor, extractConversationDigest, fallbackFor, fallbackNote, isNoConcerns, limitsFor, outputMaxChars, resolveContextBudget, routeLabel, runOrchestrator, selectionForKind, stateOf } = runtime
  return   ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!decision || decision.kind !== 'enter') return decision
      const agent = payload?.agent
      if (agent === undefined || agent.session?.header?.parentSession !== undefined) return decision
      if (payload.signal?.aborted) return decision
  
      try {
        const effective = effectiveFor(agent)
        if (!effective.autoStallIntervention) return decision
        const selection = selectionForKind(effective, 'stall')
        if (selection === undefined) return decision
  
        const limits = limitsFor(effective)
        const state = stateOf(effective.rootId)
        if (state.declined || state.calls >= limits.maxCallsPerTask) return decision
        // Tool failures cover "anything failed twice". A separate shell streak
        // catches the edit→test→fail loop, whose successful edits would otherwise
        // keep resetting `errorStreak`.
        const shellLoop = (state.shellFailStreak ?? 0) >= SHELL_FAIL_STREAK_TRIGGER
        if (state.errorStreak < ERROR_STREAK_TRIGGER && !shellLoop) return decision
  
        const stallTrigger = shellLoop
          ? `${state.shellFailStreak} consecutive shell command failures (edit → run test → fail loop)`
          : `${state.errorStreak} consecutive tool failures`
        state.errorStreak = 0
        state.shellFailStreak = 0
        const budget = await resolveContextBudget(selection, payload.signal)
        const digest = extractConversationDigest(agent.session.deriveMessages(), budget)
        const recentToolErrors = Array.isArray(digest.recentToolErrors) ? digest.recentToolErrors : []
        const sections = [
          '[user requirements]',
          digest.userRequirements,
          ...(state.plan ? ['', '[active plan]', clip(state.plan, 2000)] : []),
          '',
          `[automatic stall check at step ${payload.step}: ${stallTrigger} detected]`,
          ...(recentToolErrors.length > 0 ? ['[recent tool failures]', ...recentToolErrors] : []),
          ...(digest.recentAssistant ? ['', `Executor last message:\n${digest.recentAssistant}`] : []),
          '',
          'Reply NO_CONCERNS if the Executor is already recovering cleanly; otherwise give concrete root-cause guidance.',
        ]
  
        const runStall = candidate => runOrchestrator({
          agent,
          selection: candidate,
          systemPrompt: ORCHESTRATOR_STALL_PROMPT,
          body: clip(sections.join('\n'), budget * 3),
          images: digest.images,
          kind: 'stall',
          signal: payload.signal,
          step: payload.step,
          timeoutSeconds: limits.timeoutSeconds,
        })
        let res = await runStall(selection)
        let activeSelection = selection
        let fallback
        if (res.unavailable && !res.interrupted) {
          const backup = fallbackFor(effective, selection)
          if (backup !== undefined) {
            const retried = await runStall(backup)
            // An interrupt is an outcome of *this* call: adopt it instead of
            // reporting the primary's earlier unavailability. An abort that lands
            // during the backup's own prepareCall also surfaces as unavailable.
            if (!retried.unavailable || retried.interrupted) {
              if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
              activeSelection = backup
              res = retried
            }
          }
        }
  
        if (res.interrupted || res.unavailable || isNoConcerns(res.text) || res.text.length === 0) {
          if (!res.interrupted && !res.unavailable && isNoConcerns(res.text)) {
            res.publishLive?.({ status: 'no_concerns', step: payload.step })
          }
          return decision
        }
  
        const guidance = clip(res.text, outputMaxChars)
        res.publishLive?.({
          status: 'done',
          summary: clip(guidance.split('\n').find(l => l.trim().length > 0) ?? 'Guidance ready', 120),
        })
        // Keep the automatic intervention in the panel's design-decision list so
        // the user can review what the Orchestrator said without scrolling the
        // transcript back to a notice message.
        appendSessionOrchestrationEntry(effective.rootId, 'decisions', {
          kind: 'stall',
          step: payload.step,
          text: clip(guidance, 600),
          provider: activeSelection.provider,
          model: activeSelection.model,
        })
        const disclosure = fallback === undefined ? '' : `\n\n${fallbackNote(fallback.from, fallback.to, fallback.reason)}`
        const notice = createNoticeMessage(
          `[Orchestrator stall intervention — step ${payload.step} (${routeLabel(activeSelection.provider, activeSelection.model)})]\n\n${guidance}${disclosure}`,
          `Orchestrator 卡点介入 (第${payload.step}步) · ${activeSelection.model}`,
        )
        return {
          ...decision,
          messages: [...(decision.messages ?? []), notice],
        }
      } catch {
        return decision
      }
    }), 'orchestrator-mode.stall-intervention')
}
