/*
 * Orchestrator mode — browser half.
 *
 * Mirrors Antigravity's Orchestrator setting inside DSH with cohesive UI across
 * every entry point (before and during conversations):
 *
 *   1. `conversation.hero.options` — pill beside mode selector on blank home screen.
 *   2. `conversation.input.model.options` — native-styled "Orchestrator" row inside
 *      the composer's bottom-right model menu so users can assign an Orchestrator
 *      model for a single conversation (or set the default).
 *   3. `conversation.session.header.actions` — live pill in the session header.
 *   4. `/orchestrator` slash command via `commandUi`.
 *   5. `conversation.composer.dock` — live streaming progress & review status dock.
 *   6. `tool.call.toolview` — custom collapsible cards for `orchestrator_plan`,
 *      `orchestrator_decide`, and `orchestrator_review` (with PASS/FAIL badges).
 *   7. Right-Sidebar `编排` page — planner/executor seats, plan, checklist and
 *      step flow, registered through `sidebarRightTabs` (mirrors dsh-agy-link).
 */
window.__ModuleLoader__.load({
  id: '@fuyu1993/dsh-orchestrator-mode',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState } = React

    /** Right-Sidebar page identity, mirroring dsh-agy-link's orchestration tab. */
    const ORCH_TAB_ID = '@fuyu1993/dsh-orchestrator-mode/orchestration'
    const ORCH_TAB_KIND = 'orchestrator-mode/orchestration'
    const ORCH_TAB_RETRY_MS = 200
    const ORCH_TAB_MAX_RETRIES = 150
    const ORCH_POLL_LIVE_MS = 2_000
    // How long a finished review banner stays in the composer dock, and which
    // live statuses count as a finished banner.
    const DOCK_BANNER_MS = 15_000
    const TERMINAL_DOCK_STATUSES = new Set(['review_pass', 'review_fail', 'no_concerns', 'unavailable'])
    const ORCH_ROLE_KEYS = ['plan', 'decide', 'stall', 'review']
    // Client-side mirrors of the host's bounds, so a half-typed number is never
    // posted (the route would answer 400 and snap the field back mid-keystroke).
    const ADVANCED_INPUT_BOUNDS = {
      maxReviewRounds: [1, 10],
      maxCallsPerTask: [1, 200],
      diffMaxChars: [2000, 200000],
      timeoutSeconds: [10, 3600],
      maxTokensPerTask: [1, 100000000],
      maxCostPerTask: [0, 1000000000],
    }
    const ADVANCED_DECIMAL_KEYS = new Set(['maxCostPerTask'])
    // Elements the dialog's Tab loop may land on. `tabindex="-1"` stays out so
    // the container itself never traps focus.
    const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    const ORCH_POLL_IDLE_MS = 8_000
    const ORCH_POLL_ERROR_MS = 15_000
    // Panel toggle shortcut. Desktop keeps the plain Alt+O default; the host's
    // Web profiles reject single-modifier Alt+O and reserve Mod+Alt+O for the
    // workspace picker, so Web gets the three-modifier Mod+Alt+Shift+O chord.
    // Web Linux stays unbound: its host profile only admits Mod+/, Mod+Shift+,
    // and Mod+Shift+. defaults, all already taken by host commands.
    const ORCH_SHORTCUT_ID = 'orchestrator-mode.toggle'
    const ORCH_SHORTCUT_ALT_O = { code: 'KeyO', modifiers: ['alt'] }
    const ORCH_SHORTCUT_WEB = { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] }
    const ORCH_SHORTCUT_DEFAULTS = {
      'desktop:macos': ORCH_SHORTCUT_ALT_O,
      'desktop:windows': ORCH_SHORTCUT_ALT_O,
      'desktop:linux': ORCH_SHORTCUT_ALT_O,
      'web:macos': ORCH_SHORTCUT_WEB,
      'web:windows': ORCH_SHORTCUT_WEB,
    }
    const ORCH_SHORTCUT_FALLBACK_ARIA = 'Alt+O'

    /** Read a Cordis service without letting an absent registry throw during load. */
    function serviceOf(target, name) {
      try {
        return target?.get?.(name)
      } catch {
        return undefined
      }
    }

    /** Browser timers when present (the vm tests stub window.setTimeout). */
    function setClientTimeout(callback, delay) {
      try {
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') return window.setTimeout(callback, delay)
      } catch {}
      return setTimeout(callback, delay)
    }

    function clearClientTimeout(handle) {
      try {
        if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
          window.clearTimeout(handle)
          return
        }
      } catch {}
      clearTimeout(handle)
    }

    function formatTokenCount(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
      if (value < 1000) return String(Math.round(value))
      if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`
      return `${(value / 1_000_000).toFixed(1)}M`
    }

    function formatStepDuration(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
      if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
      const seconds = ms / 1000
      if (seconds < 60) return `${(Math.round(seconds * 10) / 10).toFixed(seconds < 10 ? 1 : 0)}s`
      const minutes = Math.floor(seconds / 60)
      return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s`
    }

    function stepStateGlyph(state) {
      if (state === 'ACTIVE') return '◐'
      if (state === 'ERROR') return '✕'
      if (state === 'CANCELED') return '–'
      return '•'
    }

    function todoStateGlyph(state) {
      if (state === 'completed') return '✓'
      if (state === 'in_progress') return '▶'
      return '○'
    }

    const EXPORT_INTERNAL_RE = /\b(?:replayState|reviewEpoch|reviewThread|reviewRouteKey|reviewReqSig|turnBaseHead|mutationSeq|forSession|liveness|live)\b/g
    function scrubExportContent(text) {
      return String(text ?? '').replace(EXPORT_INTERNAL_RE, '[redacted]')
    }

    /** Markdown export of this round: plan, decisions, verdict, usage. */
    function buildRoundSummary(snapshot) {
      const lines = ['## Orchestrator round summary']
      const plan = snapshot?.plan
      lines.push('', '### Plan', typeof plan?.text === 'string' && plan.text.length > 0 ? plan.text : '(none)')
      const decisions = Array.isArray(snapshot?.decisions) ? snapshot.decisions : []
      lines.push('', '### Decisions')
      if (decisions.length === 0) lines.push('(none)')
      for (const decision of decisions) {
        const label = decision?.kind === 'stall' ? 'Stall check' : 'Decision'
        const step = typeof decision?.step === 'number' ? ` #${decision.step}` : ''
        if (typeof decision?.question === 'string' && decision.question.length > 0) {
          lines.push(`- [${label}${step}] ${decision.question} -> ${decision.text ?? ''}`)
        } else if (typeof decision?.text === 'string' && decision.text.length > 0) {
          lines.push(`- [${label}${step}] ${decision.text}`)
        }
      }
      const review = snapshot?.review
      lines.push('', '### Review')
      if (review === undefined) {
        lines.push('(no review yet)')
      } else {
        lines.push(`Verdict: ${String(review.verdict ?? 'unknown').toUpperCase()}`)
        if (typeof review.reviewTier === 'string' && review.reviewTier.length > 0) {
          lines.push(`Review tier: ${review.reviewTier}`)
        }
        if (typeof review.summary === 'string' && review.summary.length > 0) lines.push(review.summary)
        const planChecks = Array.isArray(review.planChecks) ? review.planChecks : []
        if (planChecks.length > 0) {
          lines.push('', 'Plan checks:')
          for (const check of planChecks) {
            lines.push(`- ${check?.step ?? '?'}: ${check?.status ?? '?'}${typeof check?.note === 'string' && check.note.length > 0 ? ` — ${check.note}` : ''}`)
          }
        }
        if (review.requirements !== undefined) {
          lines.push(`Requirements: ${review.requirements.satisfied ?? 0}/${review.requirements.total ?? 0}`)
        }
        const findings = Array.isArray(review.findings) ? review.findings : []
        if (findings.length > 0) {
          lines.push('', 'Findings:')
          for (const finding of findings) {
            const location = typeof finding?.file === 'string'
              ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
              : ''
            lines.push(`- [${finding?.severity ?? 'major'}]${location} ${finding?.problem ?? ''}${finding?.fix ? ` -> Fix: ${finding.fix}` : ''}`)
          }
        }
        const resolvedFindings = Array.isArray(review.resolvedFindings) ? review.resolvedFindings : []
        if (resolvedFindings.length > 0) {
          lines.push('', 'Resolved findings:')
          for (const finding of resolvedFindings) {
            const location = typeof finding?.file === 'string'
              ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
              : ''
            lines.push(`- [${finding?.status ?? 'resolved'}]${location} ${finding?.problem ?? ''}`)
          }
        }
      }
      const usage = snapshot?.usage
      if (usage !== undefined) {
        const formatSeat = (seat) => seat === undefined
          ? undefined
          : `${seat.calls ?? 0} calls · ${seat.inputTokens ?? 0} in / ${seat.outputTokens ?? 0} out${typeof seat.cacheHitRate === 'number' ? ` · ${seat.cacheHitRate}% cache` : ''}`
        lines.push('', '### Usage')
        const planner = formatSeat(usage.planner)
        const executor = formatSeat(usage.executor)
        if (planner !== undefined) lines.push(`- Planner: ${planner}`)
        if (executor !== undefined) lines.push(`- Executor: ${executor}`)
      }
      return scrubExportContent(lines.join('\n'))
    }

    /** PR-description template: overview, requirement table, verdict, minor items. */
    function buildPrDescription(snapshot) {
      const lines = ['## 变更概述']
      const planText = typeof snapshot?.plan?.text === 'string' ? snapshot.plan.text.trim() : ''
      lines.push(planText.length > 0 ? planText : '(no plan)')
      const todos = Array.isArray(snapshot?.todos) ? snapshot.todos : []
      if (todos.length > 0) {
        lines.push('', '### 任务清单')
        for (const todo of todos) {
          lines.push(`- [${todo?.status === 'completed' ? 'x' : ' '}] ${todo?.content ?? ''}`)
        }
      }
      const review = snapshot?.review
      const requirements = review?.requirements
      lines.push('', '## 需求核对')
      if (requirements !== undefined && requirements !== null && typeof requirements.total === 'number' && requirements.total > 0) {
        lines.push(`${requirements.satisfied ?? 0}/${requirements.total} satisfied`)
        const issues = Array.isArray(requirements.issues) ? requirements.issues : []
        for (const issue of issues) {
          if (typeof issue?.requirement !== 'string' || issue.requirement.length === 0) continue
          lines.push(`- [${issue.status ?? 'unknown'}] ${issue.requirement}${issue.evidence ? ` — ${issue.evidence}` : ''}`)
        }
      } else {
        lines.push('(no requirement checklist)')
      }
      lines.push('', '## 审查结论')
      if (review === undefined || review === null) {
        lines.push('(no review yet)')
      } else {
        lines.push(`Verdict: ${String(review.verdict ?? 'unknown').toUpperCase()}`)
        if (typeof review.reviewTier === 'string' && review.reviewTier.length > 0) lines.push(`Review tier: ${review.reviewTier}`)
        if (typeof review.round === 'number') lines.push(`Round: ${review.round}`)
        if (typeof review.summary === 'string' && review.summary.length > 0) lines.push('', review.summary)
        const findings = Array.isArray(review.findings) ? review.findings : []
        if (findings.length > 0) {
          lines.push('', '### 审查发现')
          for (const finding of findings) {
            const location = typeof finding?.file === 'string'
              ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
              : ''
            lines.push(`- [${finding?.severity ?? 'major'}]${location} ${finding?.problem ?? ''}${finding?.fix ? ` -> Fix: ${finding.fix}` : ''}`)
          }
        }
      }
      lines.push('', '## 剩余 minor 项')
      const minors = Array.isArray(review?.findings)
        ? review.findings.filter(finding => (finding?.severity === 'minor' || finding?.severity === 'nit')
            && finding?.status !== 'resolved' && finding?.status !== 'withdrawn' && finding?.resolved !== true)
        : []
      if (minors.length === 0) {
        lines.push('无剩余 minor / nit 项。')
      } else {
        for (const finding of minors) {
          const location = typeof finding?.file === 'string'
            ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
            : ''
          lines.push(`- [${finding?.severity ?? 'minor'}]${location} ${finding?.problem ?? ''}`)
        }
      }
      return scrubExportContent(lines.join('\n'))
    }

    /** Commit-trailer template: Reviewed-by plus the review verdict lines. */
    function buildCommitTrailer(snapshot) {
      const review = snapshot?.review
      if (review === undefined || review === null) return 'Orchestrator-Verdict: unreviewed'
      const plannerSeat = Array.isArray(snapshot?.seats)
        ? snapshot.seats.find(seat => seat?.role === 'planner')
        : undefined
      const provider = typeof review.provider === 'string' && review.provider.length > 0
        ? review.provider
        : (plannerSeat?.provider ?? 'unknown')
      const model = typeof review.model === 'string' && review.model.length > 0
        ? review.model
        : (plannerSeat?.model ?? 'unknown')
      const lines = [
        `Reviewed-by: Orchestrator ${provider}/${model}`,
        `Orchestrator-Verdict: ${String(review.verdict ?? 'unknown')}`,
      ]
      if (typeof review.round === 'number') lines.push(`Orchestrator-Round: ${review.round}`)
      if (typeof review.reviewTier === 'string' && review.reviewTier.length > 0) lines.push(`Orchestrator-Tier: ${review.reviewTier}`)
      return scrubExportContent(lines.join('\n'))
    }

    function AttributionSection({ attributions }) {
      const entries = Array.isArray(attributions)
        ? attributions.filter(entry => entry !== null && typeof entry === 'object')
        : []
      if (entries.length === 0) return null
      return h('section', { className: 'dsh-orch-sec', key: 'attributions' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
          h('b', { key: 'b' }, copy.attributionSection),
          h('span', { className: 'dsh-orch-sec-count', key: 'c' }, String(entries.length)),
        ]),
        ...entries.slice(-12).map((entry, index) => h('div', {
          className: 'dsh-orch-attribution-row',
          key: `a${index}`,
          'data-subagent': entry.subagentId,
        }, [
          h('div', { className: 'dsh-orch-decision-q', key: 'title' },
            `${copy.attributionSubagent} #${entry.subagentId ?? '?'}${typeof entry.task === 'string' && entry.task.length > 0 ? ` · ${entry.task}` : ''}`),
          h('div', { className: 'dsh-orch-hint', key: 'paths' },
            (Array.isArray(entry.paths) ? entry.paths : []).join(', ')),
        ])),
      ])
    }

    function gateTone(gate) {
      if (gate === 'failed') return 'fail'
      if (gate === 'passed') return 'pass'
      return 'muted'
    }

    function gateLabel(gate) {
      if (gate === 'failed') return copy.gateFailed
      if (gate === 'passed') return copy.gatePassed
      if (gate === 'exhausted') return copy.gateLimitReached
      return copy.gateNeedsReview
    }

    /** Gate text for the polite live region: a clean gate has its own wording. */
    function gateLiveLabel(gate) {
      if (gate === undefined || gate === 'clean') return copy.gateClean
      return gateLabel(gate)
    }

    function reviewVerdictLabel(verdict) {
      if (verdict === 'pass') return copy.reviewPassShort
      if (verdict === 'pass_with_notes') return copy.reviewNotesShort
      if (verdict === 'fail') return copy.reviewFailShort
      return copy.reviewUnavailableShort
    }

    /** Screen-reader summary of one seat: role, model, effort, state and usage. */
    function seatAriaLabel(seat, role) {
      const modelLabel = seat?.disabled === true
        ? copy.seatDisabled
        : (seat?.name ?? seat?.model ?? copy.seatUnset)
      const parts = [role === 'planner' ? copy.seatPlanner : copy.seatExecutor, modelLabel]
      if (typeof seat?.reasoningEffort === 'string' && seat.reasoningEffort.length > 0) parts.push(seat.reasoningEffort)
      if (seat?.active === true) parts.push(copy.seatActive)
      if (typeof seat?.calls === 'number') parts.push(`${seat.calls} ${copy.seatCalls}`)
      if (typeof seat?.inputTokens === 'number' || typeof seat?.outputTokens === 'number') {
        parts.push(`${copy.tokenIn} ${formatTokenCount(seat?.inputTokens)} / ${copy.tokenOut} ${formatTokenCount(seat?.outputTokens)}`)
      }
      if (typeof seat?.cacheHitRate === 'number') parts.push(`${seat.cacheHitRate}% ${copy.spendCached}`)
      else if (typeof seat?.calls === 'number' && seat.calls > 0 && seat?.cacheReported === false) parts.push(copy.cacheUnreported)
      if (typeof seat?.cost?.formatted === 'string') parts.push(`${copy.costEstimated} ${seat.cost.formatted}`)
      return parts.join(' · ')
    }

    /** Screen-reader summary of one review round in the trail. */
    function reviewRoundAriaLabel(entry, index, selected) {
      const round = typeof entry?.round === 'number' ? entry.round : index + 1
      const parts = [
        `${copy.turnPrefix} ${round} ${copy.turnSuffix}`.trim(),
        reviewVerdictLabel(entry?.verdict),
      ]
      const findings = Array.isArray(entry?.findings) ? entry.findings.length : 0
      if (findings > 0) parts.push(`${copy.reviewFindings} ${findings}`)
      const resolved = Array.isArray(entry?.resolvedFindings) ? entry.resolvedFindings.length : 0
      parts.push(`${copy.reviewTrailResolved} ${resolved}`)
      if (typeof entry?.summary === 'string' && entry.summary.length > 0) parts.push(entry.summary)
      return parts.join(' · ')
    }

    function findingAriaLabel(severity, location, problem, statusLabel, hints) {
      return [severity, location, problem, statusLabel, ...(Array.isArray(hints) ? hints : [])]
        .filter(part => typeof part === 'string' && part.length > 0)
        .join(' · ')
    }

    /** Next review round for a trail key; -1 when the key is not a trail key. */
    function nextReviewIndex(key, index, count) {
      if (!(count > 0)) return -1
      if (key === 'ArrowLeft') return (index - 1 + count) % count
      if (key === 'ArrowRight') return (index + 1) % count
      if (key === 'Home') return 0
      if (key === 'End') return count - 1
      return -1
    }
