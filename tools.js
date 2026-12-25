/*
 * Orchestrator mode — tool registrations extracted from index.js.
 */

import { parsePlanSteps } from './review-quality.js'

export function registerPlanningTools(runtime) {
  const { ADVANCED_BOUNDS, ORCHESTRATOR_DECIDE_PROMPT, ORCHESTRATOR_PLAN_PROMPT, appendSessionOrchestrationEntry, clip, ctx, effectiveFor, extractConversationDigest, fallbackFor, formatCallUsage, limitsFor, noteLines, objectSchema, outputMaxChars, patchSessionOrchestration, resolveContextBudget, runOrchestrator, selectionForKind, stateOf, text, usageLine } = runtime

  ctx.tools.register({
      name: 'orchestrator_plan',
      description: 'Ask the top-tier Orchestrator model to create a decision-complete task plan and make upfront architectural/design decisions before editing files. Sends a compact digest (saving tokens) rather than raw search logs.',
      parameters: objectSchema({
        summary: {
          type: 'string',
          description: 'Concise digest of what you discovered in the workspace (architecture, key files, constraints).',
        },
        relevantFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Key file paths relevant to the plan.',
        },
        openQuestions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific design choices or trade-offs you want the Orchestrator to settle now.',
        },
        constraints: {
          type: 'string',
          description: 'Build/runtime/environment constraints observed so far.',
        },
      }),
      output: {
        schema: objectSchema({
          plan: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          usage: { type: 'string' },
          spend: { type: 'string' },
          unavailable: { type: 'boolean' },
          interrupted: { type: 'boolean' },
          note: { type: 'string' },
          planSteps: {
            type: 'array',
            items: objectSchema({
              id: { type: 'string' },
              text: { type: 'string' },
            }),
          },
        }, ['plan', 'provider', 'model']),
        render: (_args, value) => text([
          `Orchestrator Plan · ${value.provider} / ${value.model}`,
          '',
          value.plan,
          ...value.note === undefined ? [] : ['', value.note],
          ...value.usage === undefined ? [] : ['', `usage: ${value.usage}`],
          ...value.spend === undefined ? [] : ['', value.spend],
        ].join('\n')),
      },
      // The internal call timeout honours runtime overrides; the Host-level tool
      // timeout only needs to be an upper bound.
      timeoutMs: (ADVANCED_BOUNDS.timeoutSeconds.max + 60) * 1000,
      async execute(args, exec) {
        if (exec.agent === undefined) throw new Error('orchestrator_plan needs a calling agent')
        const effective = effectiveFor(exec.agent)
        const selection = selectionForKind(effective, 'plan')
        if (selection === undefined) {
          throw new Error('No Orchestrator model is chosen. Tell the user they can pick one in the model menu Orchestrator row (or call orchestrator_select), then retry.')
        }
        const rootId = effective.rootId
        const state = stateOf(rootId)
        const limits = limitsFor(effective)
        if (state.calls >= limits.maxCallsPerTask) {
          throw new Error(`This task reached the ${limits.maxCallsPerTask}-call Orchestrator limit. Finish with your own judgement and report remaining risks.`)
        }
  
        const budget = await resolveContextBudget(selection, exec.signal)
        const digest = extractConversationDigest(exec.agent.session.deriveMessages(), budget)
        const cwd = exec.agent.session.header.cwd
        const sections = [
          '[user requirements]',
          digest.userRequirements,
          '',
          '[planning request from Executor]',
          ...(cwd === undefined ? [] : [`Working directory: ${cwd}`]),
          'Output requirement: number the Execution Plan steps as `S1. …`, `S2. …` — one step per line — so the runtime can compare them with the checklist during review.',
          ...(args.summary ? [`Executor discovery summary:\n${clip(args.summary, 6000)}`] : []),
          ...(Array.isArray(args.relevantFiles) && args.relevantFiles.length > 0
            ? [`Relevant files:\n${args.relevantFiles.slice(0, 40).map(f => `- ${f}`).join('\n')}`]
            : []),
          ...(args.constraints ? [`Observed constraints:\n${clip(args.constraints, 2000)}`] : []),
          ...(Array.isArray(args.openQuestions) && args.openQuestions.length > 0
            ? [`Design questions to decide:\n${args.openQuestions.map(q => `- ${q}`).join('\n')}`]
            : []),
          ...(state.plan ? ['', 'Earlier plan in this task:', clip(state.plan, 2500)] : []),
        ]
  
        const runPlan = candidate => runOrchestrator({
          agent: exec.agent,
          selection: candidate,
          systemPrompt: ORCHESTRATOR_PLAN_PROMPT,
          body: clip(sections.join('\n'), budget * 3),
          images: digest.images,
          kind: 'plan',
          signal: exec.signal,
          timeoutSeconds: limits.timeoutSeconds,
        })
        let res = await runPlan(selection)
        let usedSelection = res.usedSelection ?? selection
        let fallback
        // One backup attempt, only for a route that reported itself unavailable:
        // a user interrupt must never be retried on another model.
        if (res.unavailable && !res.interrupted && res.budgetStopped !== true) {
          const backup = fallbackFor(effective, selection)
          if (backup !== undefined) {
            const retried = await runPlan(backup)
            // An interrupt is an outcome of *this* call: adopt it instead of
            // reporting the primary's earlier unavailability. An abort that lands
            // during the backup's own prepareCall also surfaces as unavailable.
            if (!retried.unavailable || retried.interrupted) {
              if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
              usedSelection = retried.usedSelection ?? backup
              res = retried
            }
          }
        }
  
        if (res.interrupted) {
          return {
            plan: 'Orchestrator planning was interrupted by a new user message. Read the new message first.',
            provider: usedSelection.provider,
            model: usedSelection.model,
            interrupted: true,
          }
        }
        if (res.unavailable) {
          return {
            plan: `Orchestrator unavailable: ${res.failure}. Proceed carefully using your own plan and note this in your final reply.`,
            provider: usedSelection.provider,
            model: usedSelection.model,
            unavailable: true,
          }
        }
  
        const plan = clip(res.text || '(empty plan returned)', outputMaxChars)
        state.plan = clip(plan, 4000)
        // Optional v0.8.1 structure. Unstructured plans stay valid: the parse
        // returns [] and the raw plan text is still what the user/panel sees.
        const planSteps = parsePlanSteps(plan)
        state.planSteps = planSteps
        state.planCalledInTurn = true
        state.planAtSeq = state.mutationSeq ?? 0
        state.errorStreak = 0
        patchSessionOrchestration(rootId, {
          ...(typeof res.text !== 'string' || res.text.trim().length === 0
            ? {}
            : {
                plan: {
                  text: clip(plan, 8000),
                  at: Date.now(),
                  provider: usedSelection.provider,
                  model: usedSelection.model,
                  steps: planSteps,
                },
              }),
          reviewGate: state.reviewGate,
          usage: { ...state.usage },
        })
        res.publishLive?.({
          status: 'done',
          summary: clip(plan.split('\n').find(l => l.trim().length > 0) ?? 'Plan ready', 120),
        })
  
        const usage = formatCallUsage(res.usage)
        const spend = usageLine(state.usage)
        return {
          plan,
          planSteps,
          provider: usedSelection.provider,
          model: usedSelection.model,
          ...(usage === undefined ? {} : { usage }),
          ...(spend === undefined ? {} : { spend }),
          ...(noteLines(fallback, res).length === 0 ? {} : { note: noteLines(fallback, res).join(' ') }),
        }
      },
    })

  ctx.tools.register({
      name: 'orchestrator_decide',
      description: 'Ask the Orchestrator model to make a binding architectural or design decision when facing trade-offs, ambiguity, or repeated failures.',
      parameters: objectSchema({
        question: {
          type: 'string',
          description: 'Concrete design question or trade-off to settle.',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Candidate approaches or options under consideration.',
        },
        context: {
          type: 'string',
          description: 'Focused code/error/constraint context needed for the decision.',
        },
        evidence: {
          type: 'string',
          description: 'Exact command outputs or failures observed so far.',
        },
      }, ['question']),
      output: {
        schema: objectSchema({
          decision: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          usage: { type: 'string' },
          spend: { type: 'string' },
          unavailable: { type: 'boolean' },
          interrupted: { type: 'boolean' },
          note: { type: 'string' },
        }, ['decision', 'provider', 'model']),
        render: (_args, value) => text([
          `Orchestrator Decision · ${value.provider} / ${value.model}`,
          '',
          value.decision,
          ...value.note === undefined ? [] : ['', value.note],
          ...value.usage === undefined ? [] : ['', `usage: ${value.usage}`],
          ...value.spend === undefined ? [] : ['', value.spend],
        ].join('\n')),
      },
      // The internal call timeout honours runtime overrides; the Host-level tool
      // timeout only needs to be an upper bound.
      timeoutMs: (ADVANCED_BOUNDS.timeoutSeconds.max + 60) * 1000,
      async execute(args, exec) {
        if (exec.agent === undefined) throw new Error('orchestrator_decide needs a calling agent')
        const effective = effectiveFor(exec.agent)
        const selection = selectionForKind(effective, 'decide')
        if (selection === undefined) {
          throw new Error('No Orchestrator model is chosen. Tell the user to pick one in the model menu Orchestrator row.')
        }
        const rootId = effective.rootId
        const state = stateOf(rootId)
        const limits = limitsFor(effective)
        if (state.calls >= limits.maxCallsPerTask) {
          throw new Error(`This task reached the ${limits.maxCallsPerTask}-call Orchestrator limit.`)
        }
  
        const budget = await resolveContextBudget(selection, exec.signal)
        const digest = extractConversationDigest(exec.agent.session.deriveMessages(), budget)
        const sections = [
          '[user requirements]',
          digest.userRequirements,
          ...(state.plan ? ['', '[active plan]', clip(state.plan, 2500)] : []),
          ...(state.decisions.length > 0
            ? ['', '[earlier design decisions]', ...state.decisions.slice(-3).map((d, i) => `(${i + 1}) ${d}`)]
            : []),
          '',
          '[design decision request from Executor]',
          `Question: ${args.question}`,
          ...(Array.isArray(args.options) && args.options.length > 0
            ? ['Options:', ...args.options.map((o, idx) => `${idx + 1}. ${o}`)]
            : []),
          ...(args.context ? [`Context:\n${clip(args.context, 6000)}`] : []),
          ...(args.evidence ? [`Evidence:\n${clip(args.evidence, 4000)}`] : []),
        ]
  
        const runDecide = candidate => runOrchestrator({
          agent: exec.agent,
          selection: candidate,
          systemPrompt: ORCHESTRATOR_DECIDE_PROMPT,
          body: clip(sections.join('\n'), budget * 3),
          images: digest.images,
          kind: 'decide',
          signal: exec.signal,
          timeoutSeconds: limits.timeoutSeconds,
        })
        let res = await runDecide(selection)
        let usedSelection = res.usedSelection ?? selection
        let fallback
        if (res.unavailable && !res.interrupted && res.budgetStopped !== true) {
          const backup = fallbackFor(effective, selection)
          if (backup !== undefined) {
            const retried = await runDecide(backup)
            // An interrupt is an outcome of *this* call: adopt it instead of
            // reporting the primary's earlier unavailability. An abort that lands
            // during the backup's own prepareCall also surfaces as unavailable.
            if (!retried.unavailable || retried.interrupted) {
              if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
              usedSelection = retried.usedSelection ?? backup
              res = retried
            }
          }
        }
  
        if (res.interrupted) {
          return {
            decision: 'Orchestrator decision was interrupted by a new user message.',
            provider: usedSelection.provider,
            model: usedSelection.model,
            interrupted: true,
          }
        }
        if (res.unavailable) {
          return {
            decision: `Orchestrator unavailable: ${res.failure}. Choose the safest option aligned with user requirements.`,
            provider: usedSelection.provider,
            model: usedSelection.model,
            unavailable: true,
          }
        }
  
        const decision = clip(res.text || '(empty decision returned)', outputMaxChars)
        state.decisions.push(clip(`${args.question} -> ${decision}`, 1800))
        state.errorStreak = 0
        appendSessionOrchestrationEntry(rootId, 'decisions', {
          question: clip(args.question, 500),
          text: clip(decision, 1600),
          provider: usedSelection.provider,
          model: usedSelection.model,
        })
        patchSessionOrchestration(rootId, {
          reviewGate: state.reviewGate,
          usage: { ...state.usage },
        })
        res.publishLive?.({
          status: 'done',
          summary: clip(decision.split('\n').find(l => l.trim().length > 0) ?? 'Decision ready', 120),
        })
  
        const usage = formatCallUsage(res.usage)
        const spend = usageLine(state.usage)
        return {
          decision,
          provider: usedSelection.provider,
          model: usedSelection.model,
          ...(usage === undefined ? {} : { usage }),
          ...(spend === undefined ? {} : { spend }),
          ...(noteLines(fallback, res).length === 0 ? {} : { note: noteLines(fallback, res).join(' ') }),
        }
      },
    })
}

export function registerCatalogueTools(runtime) {
  const { MODEL_INFO_TIMEOUT_MS, SELECT_WAIT_MS, cachedModelInfo, ctx, effectiveFor, effortIds, loadCatalogue, normalizeBoolean, objectSchema, rootIdOf, routeLabel, routeSummary, stateOf, text, usageLine, writeOrchestratorPreference } = runtime

  ctx.tools.register({
      name: 'orchestrator_select',
      description: 'Fallback selector to configure the Orchestrator or Executor model when Host UI is unavailable or when the user explicitly names a model in chat (`userNamed: true`). Pass `clear: true` to turn off the Orchestrator for this scope.',
      parameters: objectSchema({
        role: {
          type: 'string',
          enum: ['orchestrator', 'executor'],
          description: 'Target role to update (default: orchestrator).',
        },
        provider: {
          type: 'string',
          description: 'Provider route id.',
        },
        model: {
          type: 'string',
          description: 'Model id from orchestrator_models.',
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort id.',
        },
        requireReview: {
          type: 'boolean',
          description: 'Enable or disable final quality-gate enforcement on turn-stopping.',
        },
        autoStallIntervention: {
          type: 'boolean',
          description: 'Enable or disable automatic stall intervention after consecutive tool errors.',
        },
        clear: {
          type: 'boolean',
          description: 'Set true to disable the Orchestrator (or clear saved Executor default).',
        },
        scope: {
          type: 'string',
          enum: ['global', 'session'],
          description: 'session updates only this conversation; global updates the default for new conversations.',
        },
        userNamed: {
          type: 'boolean',
          description: 'Set true ONLY when the user explicitly named this model in their own message.',
        },
      }),
      output: {
        schema: objectSchema({
          role: { type: 'string' },
          selection: objectSchema({
            provider: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
            contextWindow: { type: 'number' },
          }),
          requireReview: { type: 'boolean' },
          autoStallIntervention: { type: 'boolean' },
          scope: { type: 'string' },
          pending: { type: 'boolean' },
          cleared: { type: 'boolean' },
          message: { type: 'string' },
          warning: { type: 'string' },
        }),
        render: (_args, value) => {
          if (value.pending) return text(value.message ?? 'Waiting for user selection.')
          if (value.cleared) return text(value.message ?? 'Selection cleared.')
          if (!value.selection) return text(value.message ?? 'Updated settings.')
          const line = `${value.role === 'executor' ? 'Executor' : 'Orchestrator'}: ${routeLabel(value.selection.provider, value.selection.model)}${value.selection.reasoningEffort ? ` · effort ${value.selection.reasoningEffort}` : ''} (${value.scope})`
          // The Executor *is* this chat's model. The browser half switches the
          // session model for the user; a Host without that half only has the saved
          // preference, so say so instead of implying the live chat changed.
          if (value.role === 'executor') {
            return text(`${line}\nThis chat keeps its current model until it is switched from the model menu; the saved Executor preference applies to new Orchestrator chats.`)
          }
          return text(line)
        },
      },
      timeoutMs: 15 * 60 * 1000,
      async execute(args, exec) {
        const llm = ctx.get('llm')
        if (llm === undefined) throw new Error('The llm service is not available in this Host.')
        if (exec.agent === undefined) throw new Error('orchestrator_select needs a calling agent')
  
        const rootId = rootIdOf(exec.agent)
        const taskState = stateOf(rootId)
        const currentEffective = effectiveFor(exec.agent)
        const role = args.role === 'executor' ? 'executor' : 'orchestrator'
        const requireReview = args.requireReview !== undefined ? normalizeBoolean(args.requireReview) : undefined
        const autoStallIntervention = args.autoStallIntervention !== undefined
          ? normalizeBoolean(args.autoStallIntervention)
          : undefined
        const scope = args.scope ?? 'session'
  
        if (args.clear === true) {
          let warning
          try {
            writeOrchestratorPreference({
              scope,
              sessionId: rootId,
              ...(role === 'executor'
                ? { hasExecutorSelection: true, executorSelection: null }
                : { hasSelection: true, selection: null }),
              requireReview,
              autoStallIntervention,
            })
          } catch (error) {
            warning = error instanceof Error ? error.message : String(error)
          }
          if (role === 'orchestrator') taskState.declined = true
          return {
            role,
            cleared: true,
            scope,
            requireReview: requireReview ?? currentEffective.requireReview,
            autoStallIntervention: autoStallIntervention ?? currentEffective.autoStallIntervention,
            message: `${role === 'executor' ? 'Executor default cleared.' : 'Orchestrator turned off for this scope.'}`,
            ...(warning === undefined ? {} : { warning }),
          }
        }
  
        const explicit = typeof args.provider === 'string' && typeof args.model === 'string'
        const firstSetup = role === 'orchestrator' && currentEffective.selection === undefined
        let chosen
  
        if (!explicit && (requireReview !== undefined || autoStallIntervention !== undefined)) {
          chosen = role === 'executor' ? currentEffective.executorSelection : currentEffective.activeSelection
        } else if (explicit && (!firstSetup || args.userNamed === true)) {
          chosen = {
            provider: args.provider,
            model: args.model,
            ...(typeof args.reasoningEffort === 'string' ? { reasoningEffort: args.reasoningEffort } : {}),
          }
        } else {
          const routes = await loadCatalogue()
          const usable = routes.filter(route => route.error === undefined)
          if (usable.length === 0) throw new Error('No models are available.')
          const shown = usable.slice(0, 14)
          const routeByLabel = new Map()
          const options = shown.map((route) => {
            const label = `${route.modelName} · ${route.provider}`
            routeByLabel.set(label, route)
            return {
              label,
              description: `${route.model}${route.description === undefined ? '' : ` — ${route.description}`}`,
            }
          })
          const userQuestions = ctx.get('userQuestions')
          if (userQuestions === undefined) {
            throw new Error('The userQuestions service is unavailable. Call orchestrator_select with provider and model.')
          }
          const result = await userQuestions.askTimed({
            questions: [{
              id: `${role}-model`,
              header: role === 'executor' ? '执行器模型' : 'Orchestrator 模型',
              question: role === 'executor'
                ? '选择负责检索、编辑、构建与测试的执行器模型？'
                : '选择负责规划任务、设计决策与最终审查的 Orchestrator 模型？',
              options,
            }],
            agent: exec.agent,
            signal: exec.signal,
          }, exec.callId, SELECT_WAIT_MS)
          if (result !== undefined && 'pending' in result) {
            if (role === 'orchestrator') taskState.declined = true
            return { role, pending: true, message: 'No model chosen yet; continue working.' }
          }
          const answer = result?.answers?.[0]
          if (answer === undefined || (answer.selected.length === 0 && answer.custom === undefined)) {
            if (role === 'orchestrator') taskState.declined = true
            return { role, pending: false, message: 'User skipped selecting a model.' }
          }
          if (answer.selected.length > 0) {
            const route = routeByLabel.get(answer.selected[0])
            if (route === undefined) throw new Error(`Unknown option ${answer.selected[0]}`)
            chosen = { provider: route.provider, model: route.model }
          } else {
            const custom = String(answer.custom).trim()
            const matched = usable.find(r => r.model === custom || r.modelName === custom || `${r.provider}/${r.model}` === custom)
            if (matched === undefined) throw new Error(`No route matches ${custom}`)
            chosen = { provider: matched.provider, model: matched.model }
          }
        }
  
        let info
        let finalSelection
        let metadataWarning
        if (chosen !== undefined && chosen !== null) {
          // Bounded like the picker's own lookup: a provider that never answers
          // must not pin a model-selection call open for the whole turn. Missing
          // metadata is "unknown", not a hard failure — the choice is still saved
          // and the caller is told the reasoning effort was not verified.
          info = await cachedModelInfo(llm, chosen.provider, chosen.model, MODEL_INFO_TIMEOUT_MS)
          if (chosen.reasoningEffort !== undefined) {
            const allowed = effortIds(info)
            if (allowed.length > 0 && !allowed.includes(chosen.reasoningEffort)) {
              throw new Error(`Model ${chosen.model} does not accept effort ${chosen.reasoningEffort}. Available: ${allowed.join(', ')}`)
            }
            if (info === undefined) {
              metadataWarning = `Model metadata for ${chosen.provider} / ${chosen.model} was unavailable; reasoning effort ${chosen.reasoningEffort} could not be verified.`
            }
          }
          finalSelection = {
            provider: chosen.provider,
            model: chosen.model,
            ...(chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort }),
          }
        }
  
        if (role === 'orchestrator') {
          taskState.declined = false
          taskState.reviewUnavailable = false
        }
        let warning = metadataWarning
        try {
          writeOrchestratorPreference({
            scope,
            sessionId: rootId,
            ...(finalSelection !== undefined
              ? (role === 'executor'
                  ? { hasExecutorSelection: true, executorSelection: finalSelection }
                  : { hasSelection: true, selection: finalSelection })
              : {}),
            requireReview,
            autoStallIntervention,
          })
        } catch (error) {
          const failure = error instanceof Error ? error.message : String(error)
          warning = warning === undefined ? failure : `${warning} ${failure}`
        }
  
        return {
          role,
          ...(finalSelection === undefined ? {} : {
            selection: {
              ...finalSelection,
              ...(info?.context === undefined ? {} : { contextWindow: info.context.contextWindow }),
            },
          }),
          requireReview: requireReview ?? currentEffective.requireReview,
          autoStallIntervention: autoStallIntervention ?? currentEffective.autoStallIntervention,
          scope,
          ...(warning === undefined ? {} : { warning }),
        }
      },
    })

  ctx.tools.register({
      name: 'orchestrator_models',
      description: 'List registered LLM providers and models, plus current Orchestrator & Executor selections and Orchestrator token spend. Read-only and free.',
      parameters: objectSchema({}),
      output: {
        schema: objectSchema({
          orchestrator: objectSchema({
            provider: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
          }),
          executor: objectSchema({
            provider: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
          }),
          requireReview: { type: 'boolean' },
          autoStallIntervention: { type: 'boolean' },
          spend: { type: 'string' },
          providers: {
            type: 'array',
            items: objectSchema({
              provider: { type: 'string' },
              name: { type: 'string' },
              models: {
                type: 'array',
                items: objectSchema({
                  model: { type: 'string' },
                  name: { type: 'string' },
                  efforts: { type: 'array', items: { type: 'string' } },
                  contextWindow: { type: 'number' },
                  supportsImages: { type: 'boolean' },
                }),
              },
              error: { type: 'string' },
            }),
          },
        }),
        render: (_args, value) => {
          const lines = [
            value.orchestrator
              ? `Orchestrator now: ${routeLabel(value.orchestrator.provider, value.orchestrator.model)}${value.orchestrator.reasoningEffort ? ` · effort ${value.orchestrator.reasoningEffort}` : ''}`
              : 'Orchestrator: not chosen (pick one in the model menu Orchestrator row).',
            value.executor
              ? `Executor default: ${routeLabel(value.executor.provider, value.executor.model)}${value.executor.reasoningEffort ? ` · effort ${value.executor.reasoningEffort}` : ''}`
              : 'Executor: uses the session model selected in the model menu.',
            `Quality gate: ${value.requireReview ? 'on' : 'off'} · Stall intervention: ${value.autoStallIntervention ? 'on' : 'off'}`,
          ]
          if (value.spend) lines.push(value.spend)
          for (const p of value.providers) {
            lines.push('', `${p.name ?? p.provider} (${p.provider})`)
            if (p.error) {
              lines.push(`  unavailable: ${p.error}`)
              continue
            }
            for (const m of p.models) {
              lines.push(`  - ${m.name ?? m.model} — ${m.model}`)
            }
          }
          return text(lines.join('\n'))
        },
      },
      timeoutMs: 120 * 1000,
      async execute(_args, exec) {
        // The catalogue already carries resolved metadata: listing here is pure
        // projection, so a second provider/model walk would only repeat work the
        // shared cache did a moment ago.
        const routes = await loadCatalogue()
        const byProvider = new Map()
        for (const route of routes) {
          let entry = byProvider.get(route.provider)
          if (entry === undefined) {
            entry = { provider: route.provider, name: route.providerName, models: [] }
            byProvider.set(route.provider, entry)
          }
          if (route.error !== undefined) {
            entry.error = route.error
            continue
          }
          if (entry.models.some(candidate => candidate.model === route.model)) continue
          entry.models.push(routeSummary(route))
        }
        const providers = [...byProvider.values()]
        const effective = effectiveFor(exec.agent)
        const spend = usageLine(stateOf(effective.rootId).usage)
        return {
          ...(effective.activeSelection === undefined ? {} : { orchestrator: effective.activeSelection }),
          ...(effective.executorSelection === null || effective.executorSelection === undefined
            ? {}
            : { executor: effective.executorSelection }),
          requireReview: effective.requireReview,
          autoStallIntervention: effective.autoStallIntervention,
          ...(spend === undefined ? {} : { spend }),
          providers,
        }
      },
    })
}
