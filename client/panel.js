    function liveSignature(state) {
      const live = state?.live
      if (live === undefined || live === null) return 'none'
      return `${live.status ?? ''}|${live.kind ?? ''}|${live.updatedAt ?? 0}|${live.verdict ?? ''}`
    }

    function useOrchestrationSnapshot(sessionId, visible, store) {
      const [data, setData] = useState({
        loaded: false,
        forSession: undefined,
        snapshot: undefined,
        unavailable: false,
      })
      const [refreshToken, setRefreshToken] = useState(0)

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          setData({ loaded: true, forSession: undefined, snapshot: null, unavailable: false })
          return () => {}
        }
        if (visible === false) return () => {}
        let cancelled = false
        let timer
        let lastLive = false
        setData(previous => previous.forSession === sessionId && previous.loaded
          ? { ...previous, unavailable: false }
          : { loaded: false, forSession: sessionId, snapshot: undefined, unavailable: false })

        function schedule(delay) {
          if (cancelled) return
          if (timer !== undefined) clearClientTimeout(timer)
          timer = setClientTimeout(() => { void load() }, delay)
        }

        async function load() {
          try {
            const response = await fetch(`/api/orchestrator-mode/orchestration?sessionId=${encodeURIComponent(sessionId)}`, {
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (cancelled) return
            if (response.status === 404) {
              let detail
              try { detail = await response.json() } catch {}
              if (cancelled) return
              if (detail?.error === 'session not found') {
                setData({ loaded: true, forSession: sessionId, snapshot: null, unavailable: false })
                schedule(ORCH_POLL_IDLE_MS)
                return
              }
              setData({ loaded: true, forSession: sessionId, snapshot: null, unavailable: true })
              return
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const snapshot = await response.json()
            if (cancelled) return
            lastLive = snapshot?.live?.status === 'running' || snapshot?.turnOpen === true
            setData({ loaded: true, forSession: sessionId, snapshot, unavailable: false })
            schedule(lastLive ? ORCH_POLL_LIVE_MS : ORCH_POLL_IDLE_MS)
          } catch {
            if (cancelled) return
            setData({ loaded: true, forSession: sessionId, snapshot: null, unavailable: true })
            schedule(ORCH_POLL_ERROR_MS)
          }
        }

        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') schedule(0)
        }
        void load()
        if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility)
        return () => {
          cancelled = true
          if (timer !== undefined) clearClientTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility)
        }
      }, [sessionId, refreshToken, visible])

      // The store keeps an SSE channel open per session. Wake the panel as soon
      // as the Orchestrator starts (or finishes) instead of waiting for the next
      // idle poll, which can be up to 8s away.
      useEffect(() => {
        if (store === undefined || typeof store.subscribe !== 'function' || visible === false) return () => {}
        if (typeof sessionId !== 'string' || sessionId.length === 0) return () => {}
        let last = liveSignature(store.sessionStatus(sessionId))
        let timer
        const unsubscribe = store.subscribe(() => {
          const next = liveSignature(store.sessionStatus(sessionId))
          if (next === last) return
          last = next
          if (timer !== undefined) clearClientTimeout(timer)
          timer = setClientTimeout(() => {
            timer = undefined
            setRefreshToken(token => token + 1)
          }, 120)
        })
        return () => {
          unsubscribe()
          if (timer !== undefined) clearClientTimeout(timer)
        }
      }, [store, sessionId, visible])

      return {
        ...data,
        current: data.forSession === sessionId,
        retry: () => setRefreshToken(token => token + 1),
      }
    }

    function reviewTone(verdict) {
      if (verdict === 'pass' || verdict === 'pass_with_notes') return 'pass'
      if (verdict === 'fail') return 'fail'
      return 'muted'
    }

    function reviewLabel(verdict) {
      if (verdict === 'pass') return copy.reviewPassShort
      if (verdict === 'pass_with_notes') return copy.reviewNotesShort
      if (verdict === 'fail') return copy.reviewFailShort
      return copy.reviewUnavailableShort
    }

    function reviewModeLabel(mode) {
      if (mode === 'threaded') return copy.reviewModeThreaded
      if (mode === 'single_auto_no_cache') return copy.reviewModeNoCache
      if (mode === 'single_budget') return copy.reviewModeBudget
      if (mode === 'single_long_thread') return copy.reviewModeLongThread
      return copy.reviewModeSingle
    }

    /** "缓存 82%（较上轮 +40）" for the review trail tooltip. */
    function cacheTrendText(current, previous) {
      if (typeof current !== 'number' || !Number.isFinite(current)) return undefined
      const value = Math.min(100, Math.max(0, Math.round(current)))
      if (typeof previous !== 'number' || !Number.isFinite(previous)) {
        return `${copy.cacheTrendLabel} ${value}%`
      }
      const delta = value - Math.min(100, Math.max(0, Math.round(previous)))
      const trend = delta === 0 ? copy.cacheTrendSame : `${delta > 0 ? '+' : ''}${delta}`
      return `${copy.cacheTrendLabel} ${value}% (${trend})`
    }

    /** Best-effort clipboard write; returns whether the text was handed over. */
    function copyTextToClipboard(text) {
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
        if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
          void clipboard.writeText(text)
          return true
        }
      } catch {}
      return false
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

    function SeatRow({ seat, onOpen }) {
      const role = seat.role === 'planner' ? 'planner' : 'executor'
      const modelLabel = seat.disabled === true
        ? copy.seatDisabled
        : (seat.name ?? seat.model ?? copy.seatUnset)
      const hasTokens = typeof seat.inputTokens === 'number' || typeof seat.outputTokens === 'number'
      const cacheShare = typeof seat.cacheHitRate === 'number'
        ? `${seat.cacheHitRate}% ${copy.spendCached}`
        : (typeof seat.calls === 'number' && seat.calls > 0 && seat.cacheReported === false ? copy.cacheUnreported : undefined)
      const clickable = typeof onOpen === 'function'
      return h('div', {
        className: 'dsh-orch-seat',
        'data-role': role,
        'data-active': seat.active === true,
        'data-clickable': clickable,
        ...(clickable
          ? {
              role: 'button',
              tabIndex: 0,
              title: copy.openSettings,
              onClick: () => onOpen(role === 'planner' ? 'orchestrator' : 'executor'),
              onKeyDown: (event) => {
                if (event?.key === 'Enter' || event?.key === ' ') {
                  event.preventDefault?.()
                  onOpen(role === 'planner' ? 'orchestrator' : 'executor')
                }
              },
            }
          : {}),
      }, [
        h('span', { className: 'dsh-orch-seat-chip', 'data-role': role, key: 'chip' },
          role === 'planner' ? copy.seatPlanner : copy.seatExecutor),
        h('span', {
          className: 'dsh-orch-seat-model',
          key: 'model',
          ...(typeof seat.model === 'string' ? { title: seat.model } : {}),
        }, modelLabel),
        typeof seat.reasoningEffort === 'string' && seat.reasoningEffort.length > 0
          ? h('span', { className: 'dsh-orch-seat-effort', key: 'eff' }, seat.reasoningEffort)
          : null,
        seat.active === true
          ? h('span', { className: 'dsh-orch-seat-live', key: 'live' }, copy.seatActive)
          : null,
        h('span', { className: 'dsh-orch-seat-meta', key: 'meta' }, [
          typeof seat.calls === 'number'
            ? h('span', { key: 'calls' }, `${seat.calls} ${copy.seatCalls}`)
            : null,
          hasTokens
            ? h('span', {
                key: 'tokens',
                title: `${copy.tokenIn} / ${copy.tokenOut}`,
              }, `↑${formatTokenCount(seat.inputTokens)} ↓${formatTokenCount(seat.outputTokens)}`)
            : null,
          cacheShare === undefined
            ? null
            : h('span', { key: 'cache', title: copy.spendCached }, cacheShare),
          typeof seat.cost?.formatted === 'string'
            ? h('span', { key: 'cost', title: copy.costEstimated }, seat.cost.formatted)
            : null,
        ]),
      ])
    }

    /** Minimal inline markdown: bold, italic and code, the three the plan uses most. */
    function renderInlineMarkdown(text, keyPrefix) {
      const nodes = []
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g
      let cursor = 0
      let match
      let index = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > cursor) nodes.push(text.slice(cursor, match.index))
        const token = match[0]
        const key = `${keyPrefix}:i${index}`
        index += 1
        if (token.startsWith('**') && token.endsWith('**')) {
          nodes.push(h('strong', { key }, token.slice(2, -2)))
        } else if (token.startsWith('`') && token.endsWith('`')) {
          nodes.push(h('code', { className: 'dsh-orch-md-code', key }, token.slice(1, -1)))
        } else {
          nodes.push(h('em', { key }, token.slice(1, -1)))
        }
        cursor = match.index + token.length
      }
      if (cursor < text.length) nodes.push(text.slice(cursor))
      return nodes
    }

    /** A compact renderer for the Orchestrator's Markdown plan (no external dependency). */
    function renderPlanMarkdown(text) {
      const lines = String(text).split(/\r?\n/)
      const blocks = []
      let fence = null
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]
        if (fence !== null) {
          if (/^\s*```/.test(line)) {
            blocks.push(h('pre', { className: 'dsh-orch-md-pre', key: `code:${blocks.length}` }, fence.join('\n')))
            fence = null
          } else {
            fence.push(line)
          }
          continue
        }
        if (/^\s*```/.test(line)) {
          fence = []
          continue
        }
        if (line.trim().length === 0) continue
        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading !== null) {
          blocks.push(h('div', {
            className: 'dsh-orch-md-h',
            key: `h:${blocks.length}`,
            'data-level': heading[1].length,
          }, renderInlineMarkdown(heading[2], `h:${blocks.length}`)))
          continue
        }
        const bullet = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line)
        if (bullet !== null) {
          blocks.push(h('div', {
            className: 'dsh-orch-md-li',
            key: `li:${blocks.length}`,
            style: { paddingLeft: `${Math.min(3, Math.floor(bullet[1].length / 2)) * 12}px` },
          }, [
            h('span', { className: 'dsh-orch-md-marker', key: 'm' },
              /^\d/.test(bullet[2]) ? bullet[2] : '•'),
            h('span', { className: 'dsh-orch-md-li-text', key: 't' },
              renderInlineMarkdown(bullet[3], `li:${blocks.length}`)),
          ]))
          continue
        }
        blocks.push(h('div', {
          className: 'dsh-orch-md-p',
          key: `p:${blocks.length}`,
        }, renderInlineMarkdown(line, `p:${blocks.length}`)))
      }
      if (fence !== null && fence.length > 0) {
        blocks.push(h('pre', { className: 'dsh-orch-md-pre', key: `code:${blocks.length}` }, fence.join('\n')))
      }
      return blocks.length > 0 ? blocks : [String(text)]
    }

    function PlanBlock({ text }) {
      const [open, setOpen] = useState(false)
      const lines = String(text).split(/\r?\n/)
      // A two-paragraph plan can still overflow the clamped preview; offer the
      // toggle for long text as well as for many lines.
      const expandable = lines.length > 3 || String(text).length > 220
      return h(React.Fragment, null,
        h('div', { className: 'dsh-orch-plan', 'data-open': open }, renderPlanMarkdown(text)),
        expandable
          ? h('button', {
              type: 'button',
              className: 'dsh-orch-plan-link',
              onClick: () => setOpen(value => !value),
            }, open ? copy.planCollapse : copy.planExpand(lines.length))
          : null)
    }

    /** Glyph for one planned step against the latest review's planChecks. */
    function planCheckGlyph(status) {
      if (status === 'done') return copy.planCheckDone
      if (status === 'skipped') return copy.planCheckSkipped
      if (status === 'deviated') return copy.planCheckDeviated
      return '○'
    }

    function PlanSteps({ steps, checks }) {
      const checkByStep = new Map()
      for (const check of Array.isArray(checks) ? checks : []) {
        if (check !== null && typeof check === 'object' && typeof check.step === 'string') {
          checkByStep.set(check.step, check)
        }
      }
      return h('div', {
        className: 'dsh-orch-plan-steps',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '4px',
          padding: '6px 8px',
          marginBottom: '6px',
          borderRadius: '8px',
          border: '1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16))',
          background: 'var(--dsw-alias-bg-module-platform,rgba(127,127,127,.05))',
          fontSize: '12px',
          lineHeight: '1.55',
        },
      }, steps.map((step, index) => {
        const id = typeof step?.id === 'string' ? step.id : undefined
        const check = id === undefined ? undefined : checkByStep.get(id)
        const status = typeof check?.status === 'string' ? check.status : undefined
        const note = typeof check?.note === 'string' && check.note.length > 0 ? check.note : undefined
        const tone = status === 'done' ? '#15803d' : status === 'deviated' ? '#b45309' : 'var(--dsw-alias-label-tertiary,#888)'
        return h('div', {
          key: `${id ?? index}`,
          className: 'dsh-orch-plan-step',
          'data-step': id,
          'data-status': status ?? 'unchecked',
          ...(note === undefined ? {} : { title: note }),
          style: { display: 'flex', gap: '6px', alignItems: 'baseline' },
        }, [
          h('span', {
            className: 'dsh-orch-plan-step-glyph',
            key: 'g',
            style: { flex: 'none', color: tone, fontWeight: 700 },
          }, planCheckGlyph(status)),
          h('span', {
            className: 'dsh-orch-plan-step-text',
            key: 't',
            style: { minWidth: 0, wordBreak: 'break-word' },
          }, [
            id === undefined
              ? null
              : h('span', {
                  key: 'id',
                  style: { fontFamily: 'ui-monospace,monospace', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary,#888)' },
                }, `${id} `),
            typeof step?.text === 'string' ? step.text : '',
            note === undefined
              ? null
              : h('span', {
                  key: 'note',
                  style: { color: 'var(--dsw-alias-label-tertiary,#888)' },
                }, ` — ${note}`),
          ]),
        ])
      }))
    }

    function TodoRow({ todo }) {
      const state = todo.status === 'completed'
        ? 'completed'
        : todo.status === 'in_progress'
          ? 'in_progress'
          : 'pending'
      return h('div', { className: 'dsh-orch-todo', 'data-state': state }, [
        h('span', { className: 'dsh-orch-todo-glyph', key: 'g' }, todoStateGlyph(state)),
        h('span', { className: 'dsh-orch-todo-text', key: 't' }, todo.content),
      ])
    }

    function StepRow({ step, now }) {
      const [open, setOpen] = useState(false)
      const state = step.state === 'ACTIVE' || step.state === 'ERROR' || step.state === 'CANCELED'
        ? step.state
        : 'DONE'
      const endedAt = typeof step.endedAt === 'number'
        ? step.endedAt
        : state === 'ACTIVE'
          ? now
          : undefined
      const duration = typeof step.startedAt === 'number' && typeof endedAt === 'number'
        ? formatStepDuration(Math.max(0, endedAt - step.startedAt))
        : ''
      const detail = typeof step.detail === 'string' && step.detail.length > 0 ? step.detail : undefined
      return h('div', {
        className: 'dsh-orch-step',
        'data-seat': step.seat === 'planner' ? 'planner' : 'executor',
        'data-state': state,
        'data-clickable': detail !== undefined,
        ...(detail === undefined
          ? {}
          : {
              role: 'button',
              tabIndex: 0,
              'aria-expanded': open,
              onClick: () => setOpen(value => !value),
              onKeyDown: (event) => {
                if (event?.key === 'Enter' || event?.key === ' ') {
                  event.preventDefault?.()
                  setOpen(value => !value)
                }
              },
            }),
      }, [
        h('span', {
          className: 'dsh-orch-step-dot',
          key: 'dot',
          title: state === 'ACTIVE' ? copy.stepActive : state === 'ERROR' ? copy.stepError : state === 'CANCELED' ? copy.stepCanceled : '',
        }, stepStateGlyph(state)),
        h('span', { className: 'dsh-orch-step-tool', key: 'tool', title: step.tool }, step.tool),
        h('span', { className: 'dsh-orch-step-brief', key: 'brief', title: step.brief ?? '' }, step.brief ?? ''),
        duration.length > 0
          ? h('span', {
              className: 'dsh-orch-step-dur',
              key: 'dur',
              'data-live': state === 'ACTIVE',
            }, duration)
          : null,
        open && detail !== undefined
          ? h('div', { className: 'dsh-orch-step-detail', key: 'detail' }, detail)
          : null,
      ])
    }

    /** Compact glyph for one round of the review trail. */
    function reviewTrailGlyph(entry) {
      const findings = Array.isArray(entry?.findings) ? entry.findings.length : 0
      if (entry?.verdict === 'fail') return findings > 0 ? `✗${findings}` : '✗'
      if (entry?.verdict === 'pass_with_notes') return '✓·'
      if (entry?.verdict === 'pass') return '✓'
      return '?'
    }

    function FindingRow({ finding }) {
      const severity = typeof finding?.severity === 'string' && finding.severity.length > 0
        ? finding.severity
        : 'major'
      const location = typeof finding?.file === 'string' && finding.file.length > 0
        ? `${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
        : undefined
      let statusLabel
      if (finding?.status === 'new') statusLabel = copy.findingStatusNew
      else if (finding?.status === 'persisting') {
        const rounds = typeof finding?.roundsOpen === 'number' && finding.roundsOpen > 0 ? Math.floor(finding.roundsOpen) : 2
        statusLabel = copy.findingStatusPersisting(rounds)
      } else if (finding?.status === 'resolved') statusLabel = copy.findingStatusResolved
      else if (finding?.status === 'withdrawn') statusLabel = copy.findingStatusWithdrawn
      const disputeUpheld = finding?.dispute?.status === 'upheld'
      const hints = []
      if (disputeUpheld) {
        const note = typeof finding.dispute.note === 'string' && finding.dispute.note.length > 0 ? `: ${finding.dispute.note}` : ''
        hints.push(`${copy.findingDisputeUpheld}${note}`)
      }
      if (typeof finding?.downgradedFrom === 'string' && finding.downgradedFrom !== severity) {
        hints.push(`${copy.findingDowngraded} ${finding.downgradedFrom} → ${severity}${typeof finding?.anchorReason === 'string' && finding.anchorReason.length > 0 ? ` · ${copy.findingUnanchored}: ${finding.anchorReason}` : ''}`)
      } else if (finding?.anchored === false && typeof finding?.anchorReason === 'string' && finding.anchorReason.length > 0) {
        hints.push(`${copy.findingUnanchored}: ${finding.anchorReason}`)
      }
      return h('div', {
        className: 'dsh-orch-finding',
        ...(typeof finding?.status === 'string' ? { 'data-status': finding.status } : {}),
        ...(disputeUpheld ? { 'data-dispute': 'upheld', style: { color: '#dc2626' } } : {}),
      }, [
        h('span', { className: 'dsh-orch-finding-sev', 'data-sev': severity, key: 'sev' }, severity),
        statusLabel === undefined
          ? null
          : h('span', {
              className: 'dsh-orch-finding-status',
              'data-status': finding?.status ?? '',
              key: 'status',
              style: {
                flex: 'none',
                fontSize: '10px',
                fontWeight: 600,
                whiteSpace: 'nowrap',
                color: finding?.status === 'resolved'
                  ? '#15803d'
                  : finding?.status === 'persisting'
                    ? '#b45309'
                    : 'var(--dsw-alias-label-tertiary,#888)',
              },
            }, statusLabel),
        h('span', { className: 'dsh-orch-finding-text', key: 'text' }, [
          location === undefined
            ? null
            : h('span', { className: 'dsh-orch-finding-loc', key: 'loc' }, `${location} `),
          h('span', { key: 'p' }, typeof finding?.problem === 'string' ? finding.problem : ''),
          hints.length === 0
            ? null
            : h('span', {
                className: 'dsh-orch-finding-note',
                key: 'note',
                style: {
                  display: 'block',
                  fontSize: '11px',
                  color: disputeUpheld ? '#dc2626' : '#b45309',
                },
              }, hints.join(' · ')),
        ]),
        // v0.7.1 #20: copy one finding straight into the next edit request.
        h('button', {
          key: 'copy',
          type: 'button',
          className: 'dsh-orch-copy',
          title: copy.copyFinding,
          'aria-label': copy.copyFinding,
          onClick: () => copyTextToClipboard(
            `- [${severity}]${location === undefined ? '' : ` ${location}`} ${finding?.problem ?? ''}${finding?.fix ? ` -> Fix: ${finding.fix}` : ''}`,
          ),
        }, copy.copyFinding),
      ])
    }

    function DecisionRow({ decision }) {
      const stallLabel = decision?.kind === 'stall'
        ? `${copy.stallBadge}${typeof decision.step === 'number' ? ` · #${decision.step}` : ''}`
        : undefined
      return h('div', { className: 'dsh-orch-decision' }, [
        stallLabel === undefined
          ? null
          : h('div', { className: 'dsh-orch-decision-q', key: 'stall' }, stallLabel),
        typeof decision?.question === 'string' && decision.question.length > 0
          ? h('div', { className: 'dsh-orch-decision-q', key: 'q' }, decision.question)
          : null,
        typeof decision?.text === 'string' && decision.text.length > 0
          ? h('div', { className: 'dsh-orch-decision-text', key: 't' }, decision.text)
          : null,
      ])
    }

    function OrchestrationPanelView({ snapshot, now, onOpenSettings, reviewIndex, onAction }) {
      const seats = Array.isArray(snapshot?.seats)
        ? snapshot.seats.filter(seat => seat !== null && typeof seat === 'object')
        : []
      const steps = Array.isArray(snapshot?.steps) ? snapshot.steps : []
      const todos = Array.isArray(snapshot?.todos) ? snapshot.todos : []
      const plan = snapshot?.plan
      const review = snapshot?.review ?? undefined
      const reviewHistory = Array.isArray(snapshot?.reviewHistory)
        ? snapshot.reviewHistory.filter(item => item !== null && typeof item === 'object')
        : (review === undefined ? [] : [review])
      // A pick is a *pin* on the trail the reader was looking at. Recording the
      // trail's identity with it means a newly arrived round retires the pin on
      // its own: no effect, no double render, and the view still follows the
      // latest round unless the reader deliberately stepped back.
      const trailKey = `${reviewHistory.length}|${reviewHistory
        .map(entry => `${typeof entry?.round === 'number' ? entry.round : ''}@${typeof entry?.at === 'number' ? entry.at : ''}`)
        .join('|')}`
      const [pinned, setPinned] = useState(undefined)
      const pinnedRound = pinned !== undefined && pinned.trailKey === trailKey ? pinned.index : undefined
      const trailSelection = typeof reviewIndex === 'number'
        ? reviewIndex
        : (typeof pinnedRound === 'number' ? pinnedRound : reviewHistory.length - 1)
      const activeReview = reviewHistory[trailSelection] ?? review
      const [stepFilter, setStepFilter] = useState('all')
      const reviewGate = typeof snapshot?.reviewGate === 'string' && snapshot.reviewGate.length > 0
        ? snapshot.reviewGate
        : undefined
      // 'clean' means nothing has changed since the last review (or nothing has
      // been edited yet); it is not a pending gate and must not render a chip.
      const gateVisible = reviewGate === 'needs_review'
        || reviewGate === 'failed'
        || reviewGate === 'passed'
        || reviewGate === 'exhausted'
      const reviewFindings = Array.isArray(activeReview?.findings) ? activeReview.findings : []
      const resolvedReviewFindings = Array.isArray(activeReview?.resolvedFindings) ? activeReview.resolvedFindings : []
      const planChecks = Array.isArray(activeReview?.planChecks) ? activeReview.planChecks : []
      const reviewRequirements = activeReview?.requirements
      const reviewIssues = Array.isArray(reviewRequirements?.issues) ? reviewRequirements.issues : []
      const decisions = Array.isArray(snapshot?.decisions)
        ? snapshot.decisions.filter(item => item !== null && typeof item === 'object')
        : []
      const live = snapshot?.live?.status === 'running'
      const runningSteps = steps.filter(step => step.state === 'ACTIVE').length
      const doneTodos = todos.filter(todo => todo.status === 'completed').length

      const [copied, setCopied] = useState(false)
      const [exportMessage, setExportMessage] = useState('')
      const copyRoundSummary = () => {
        if (!copyTextToClipboard(buildRoundSummary(snapshot))) return
        setCopied(true)
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
          window.setTimeout(() => setCopied(false), 1500)
        }
      }
      const savePrExport = () => {
        if (typeof fetch !== 'function') return
        const sessionId = typeof snapshot?.sessionId === 'string' ? snapshot.sessionId : ''
        if (sessionId.length === 0) return
        void fetch('/api/orchestrator-mode/export', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ sessionId, template: 'pr', content: buildPrDescription(snapshot) }),
        }).then(async (response) => {
          let detail
          try { detail = await response.json() } catch {}
          if (!response.ok) throw new Error(detail?.error ?? `HTTP ${response.status}`)
          setExportMessage(copy.exportSaved(detail?.relativePath ?? ''))
        }).catch(() => {
          setExportMessage(copy.exportFailed)
        })
      }
      const header = h('div', { className: 'dsh-orch-panel-head', key: 'head' }, [
        h('span', {
          className: 'dsh-orch-live-dot',
          key: 'live',
          'data-live': live,
          'aria-hidden': true,
        }),
        h('span', { className: 'dsh-orch-panel-title', key: 'title' }, copy.orchTab),
        h('span', {
          className: 'dsh-orch-chip',
          key: 'mode',
          'data-tone': snapshot?.active === true ? 'planner' : 'muted',
        }, snapshot?.active === true ? copy.modeOrchestrator : copy.modeStandard),
        typeof snapshot?.turn === 'number'
          ? h('span', { className: 'dsh-orch-chip', key: 'turn', 'data-tone': 'muted' },
              `${copy.turnPrefix} ${snapshot.turn} ${copy.turnSuffix}`.trim())
          : null,
        review === undefined
          ? null
          : h('span', {
              className: 'dsh-orch-chip',
              key: 'review',
              'data-tone': reviewTone(review.verdict),
              ...(typeof review.summary === 'string' && review.summary.length > 0 ? { title: review.summary } : {}),
            }, reviewLabel(review.verdict)),
        !gateVisible
          ? null
          : h('span', {
              className: 'dsh-orch-chip',
              key: 'gate',
              'data-tone': gateTone(reviewGate),
            }, gateLabel(reviewGate)),
        typeof snapshot?.reviewMode === 'string'
          ? h('span', {
              className: 'dsh-orch-chip',
              key: 'rmode',
              'data-tone': 'muted',
            }, reviewModeLabel(snapshot.reviewMode))
          : null,
        h('button', {
          className: 'dsh-orch-copy',
          key: 'summary',
          type: 'button',
          title: copy.copySummary,
          onClick: copyRoundSummary,
        }, copied ? copy.copied : copy.copySummary),
        h('span', { className: 'dsh-orch-panel-meta', key: 'meta' },
          runningSteps > 0 ? copy.runningCount(runningSteps) : copy.idle),
      ])

      const seatsSection = h('section', { className: 'dsh-orch-sec', key: 'seats' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
          h('b', { key: 'b' }, copy.seatsSection),
          h('span', { className: 'dsh-orch-sec-count', key: 'c' }, String(seats.length)),
        ]),
        ...seats.map(seat => h(SeatRow, { key: seat.role, seat, onOpen: onOpenSettings })),
      ])

      const planSteps = Array.isArray(plan?.steps)
        ? plan.steps.filter(step => step !== null && typeof step === 'object')
        : []
      const planSection = h('section', { className: 'dsh-orch-sec', key: 'plan' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [h('b', { key: 'b' }, copy.planSection)]),
        ...(planSteps.length > 0
          ? [h(PlanSteps, { key: 'steps', steps: planSteps, checks: planChecks })]
          : []),
        plan?.text
          ? h(PlanBlock, { key: 'text', text: plan.text })
          : (planSteps.length === 0
              ? h('div', { className: 'dsh-orch-panel-status', key: 'empty', style: { padding: 0 } }, copy.planEmpty)
              : null),
      ])

      const reviewTrail = reviewHistory.length > 1
        ? h('div', { className: 'dsh-orch-review-trail', key: 'trail' }, [
            h('span', { key: 'label' }, copy.reviewTrail),
            ...reviewHistory.map((entry, index) => h('button', {
              key: `r${index}`,
              type: 'button',
              className: 'dsh-orch-review-round',
              'data-tone': reviewTone(entry.verdict),
              'data-selected': index === trailSelection,
              ...(() => {
                const trend = cacheTrendText(entry.cacheHitRate, reviewHistory[index - 1]?.cacheHitRate)
                const resolvedCount = Array.isArray(entry.resolvedFindings) ? entry.resolvedFindings.length : 0
                const title = [
                  typeof entry.summary === 'string' ? entry.summary : undefined,
                  trend,
                  typeof entry.reviewTier === 'string' ? entry.reviewTier : undefined,
                  `${copy.reviewTrailResolved} ${resolvedCount}`,
                ]
                  .filter(part => typeof part === 'string' && part.length > 0)
                  .join('\n')
                return title.length === 0 ? {} : { title }
              })(),
              onClick: () => setPinned({ trailKey, index }),
            }, `${typeof entry.round === 'number' ? `R${entry.round}` : `R${index + 1}`} ${reviewTrailGlyph(entry)}`)),
          ])
        : null

      // 'needs_review' and 'failed' are the two states a bypass can release;
      // 'passed' has nothing to release and 'exhausted' was already released.
      const gateLocked = reviewGate === 'needs_review' || reviewGate === 'failed'
      const reviewSection = reviewHistory.length === 0 && !gateLocked
        ? null
        : h('section', { className: 'dsh-orch-sec', key: 'review' }, [
            h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
              h('b', { key: 'b' }, copy.reviewSection),
              reviewFindings.length > 0
                ? h('span', { className: 'dsh-orch-sec-count', key: 'c' },
                    `${copy.reviewFindings} ${reviewFindings.length}`)
                : null,
              activeReview?.fallback === undefined
                ? null
                : h('span', {
                    className: 'dsh-orch-sec-count',
                    key: 'fb',
                    title: typeof activeReview.fallback.reason === 'string' ? activeReview.fallback.reason : undefined,
                  }, `${copy.fallbackBadge} · ${activeReview.fallback.model ?? activeReview.fallback.provider ?? ''}`),
              typeof activeReview?.reviewTier === 'string' && activeReview.reviewTier.length > 0
                ? h('span', {
                    className: 'dsh-orch-sec-count',
                    key: 'tier',
                    title: copy.reviewTierTitle,
                  }, activeReview.reviewTier)
                : null,
              typeof onAction === 'function'
                ? h('span', { className: 'dsh-orch-sec-actions', key: 'actions' }, [
                    h('button', {
                      key: 'copy-pr',
                      type: 'button',
                      className: 'dsh-orch-copy',
                      onClick: () => copyTextToClipboard(buildPrDescription(snapshot)),
                    }, copy.copyPr),
                    h('button', {
                      key: 'copy-trailer',
                      type: 'button',
                      className: 'dsh-orch-copy',
                      onClick: () => copyTextToClipboard(buildCommitTrailer(snapshot)),
                    }, copy.copyTrailer),
                    h('button', {
                      key: 'save-pr',
                      type: 'button',
                      className: 'dsh-orch-copy',
                      onClick: () => savePrExport(),
                    }, copy.saveExport),
                    reviewHistory.length > 0
                      ? h('button', {
                          key: 'reset',
                          type: 'button',
                          className: 'dsh-orch-mini',
                          onClick: () => onAction('reset_review'),
                        }, copy.resetReview)
                      : null,
                    gateLocked
                      ? h('button', {
                          key: 'bypass',
                          type: 'button',
                          className: 'dsh-orch-mini',
                          onClick: () => onAction('bypass_gate'),
                        }, copy.bypassGate)
                      : null,
                  ])
                : null,
            ]),
            reviewTrail,
            typeof activeReview?.summary === 'string' && activeReview.summary.length > 0
              ? h('p', { className: 'dsh-orch-review-summary', key: 'summary' }, activeReview.summary)
              : null,
            exportMessage ? h('div', { className: 'dsh-orch-hint', key: 'exportmsg' }, exportMessage) : null,
            reviewRequirements === undefined
              ? null
              : h('div', { className: 'dsh-orch-req-head', key: 'req' },
                  `${copy.requirementsCheck} ${reviewRequirements.satisfied ?? 0}/${reviewRequirements.total ?? 0}`),
            ...(reviewIssues.length > 0
              ? reviewIssues.slice(0, 6).map((item, index) => h('div', { className: 'dsh-orch-req', key: `req${index}` }, [
                  h('span', { className: 'dsh-orch-req-sev', 'data-sev': item.status, key: 'sev' }, item.status),
                  h('span', { className: 'dsh-orch-req-text', key: 'text' }, [
                    h('span', { key: 'r' }, item.requirement ?? ''),
                    typeof item.evidence === 'string' && item.evidence.length > 0
                      ? h('span', { className: 'dsh-orch-req-evidence', key: 'ev' }, ` — ${item.evidence}`)
                      : null,
                  ]),
                ]))
              : []),
            ...(reviewFindings.length > 0
              ? reviewFindings.slice(0, 6).map((finding, index) => h(FindingRow, { key: `f${index}`, finding }))
              : [h('div', { className: 'dsh-orch-panel-status', key: 'none', style: { padding: 0 } },
                  copy.reviewNoFindings)]),
            ...(resolvedReviewFindings.length > 0
              ? [
                  h('div', { className: 'dsh-orch-req-head', key: 'resolved-head' },
                    `${copy.resolvedFindings} ${resolvedReviewFindings.length}`),
                  ...resolvedReviewFindings.slice(0, 6).map((finding, index) =>
                    h(FindingRow, { key: `r${index}`, finding })),
                ]
              : []),
          ])

      const decisionsSection = decisions.length === 0
        ? null
        : h('section', { className: 'dsh-orch-sec', key: 'decisions' }, [
            h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
              h('b', { key: 'b' }, copy.decisionsSection),
              h('span', { className: 'dsh-orch-sec-count', key: 'c' }, String(decisions.length)),
            ]),
            ...decisions.map((decision, index) => h(DecisionRow, { key: `d${index}`, decision })),
          ])

      const checklistSection = h('section', { className: 'dsh-orch-sec', key: 'todos' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
          h('b', { key: 'b' }, copy.checklistSection),
          todos.length > 0
            ? h('span', { className: 'dsh-orch-sec-count', key: 'c' }, `${doneTodos}/${todos.length}`)
            : null,
        ]),
        todos.length > 0
          ? todos.map((todo, index) => h(TodoRow, { key: `${index}:${todo.content}`, todo }))
          : h('div', { className: 'dsh-orch-panel-status', key: 'empty', style: { padding: 0 } }, copy.checklistEmpty),
      ])

      const visibleSteps = stepFilter === 'planner'
        ? steps.filter(step => step.seat === 'planner')
        : stepFilter === 'failed'
          ? steps.filter(step => step.state === 'ERROR' || step.state === 'CANCELED')
          : steps
      const stepFilters = steps.length > 6 || steps.some(step => step.state === 'ERROR')
        ? h('div', { className: 'dsh-orch-filters', key: 'filters' }, [
            [['all', copy.stepsAll], ['planner', copy.stepsPlanner], ['failed', copy.stepsFailed]]
              .map(([id, label]) => h('button', {
                key: id,
                type: 'button',
                className: 'dsh-orch-filter',
                'aria-pressed': stepFilter === id,
                onClick: () => setStepFilter(id),
              }, label)),
          ])
        : null
      const stepsSection = h('section', { className: 'dsh-orch-sec', key: 'steps' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
          h('b', { key: 'b' }, copy.stepsSection),
          h('span', { className: 'dsh-orch-sec-count', key: 'c' }, String(visibleSteps.length)),
        ]),
        stepFilters,
        steps.length === 0
          ? h('div', { className: 'dsh-orch-panel-status', key: 'empty', style: { padding: 0 } }, copy.stepsEmpty)
          : visibleSteps.length === 0
            ? h('div', { className: 'dsh-orch-panel-status', key: 'filtered', style: { padding: 0 } }, copy.stepsFilterEmpty)
            : visibleSteps.map(step => h(StepRow, { key: step.id, step, now })),
      ])

      const usageBits = []
      const plannerUsage = snapshot?.usage?.planner
      if (plannerUsage !== undefined && plannerUsage !== null && (plannerUsage.calls > 0 || plannerUsage.inputTokens > 0 || plannerUsage.outputTokens > 0)) {
        const hitRate = cacheHitRateOf(plannerUsage, plannerUsage.inputTokens, plannerUsage.cachedTokens)
        const cachedShare = hitRate !== undefined
          ? ` (${hitRate}% ${copy.spendCached})`
          : (plannerUsage.calls > 0 && plannerUsage.cacheReported === false ? ` · ${copy.cacheUnreported}` : '')
        const cacheWriteNote = typeof plannerUsage.cacheWriteTokens === 'number' && plannerUsage.cacheWriteTokens > 0
          ? ` · ${formatTokenCount(plannerUsage.cacheWriteTokens)} ${copy.spendCacheWrite}`
          : ''
        const thinking = typeof plannerUsage.thinkingTokens === 'number' && plannerUsage.thinkingTokens > 0
          ? ` · ${formatTokenCount(plannerUsage.thinkingTokens)} ${copy.thinkingLabel}`
          : ''
        const elapsed = typeof plannerUsage.durationMs === 'number' && plannerUsage.durationMs > 0
          ? ` · ${formatStepDuration(plannerUsage.durationMs)}`
          : ''
        usageBits.push(`${copy.seatPlanner} ↑${formatTokenCount(plannerUsage.inputTokens)}${cachedShare}${cacheWriteNote} ↓${formatTokenCount(plannerUsage.outputTokens)}${thinking}${elapsed}`)
      }
      const executorUsage = snapshot?.usage?.executor
      if (executorUsage !== undefined && executorUsage !== null && (executorUsage.calls > 0 || executorUsage.inputTokens > 0 || executorUsage.outputTokens > 0)) {
        const executorHit = cacheHitRateOf(executorUsage, executorUsage.inputTokens, executorUsage.cachedTokens)
        const executorCached = executorHit !== undefined
          ? ` (${executorHit}% ${copy.spendCached})`
          : (executorUsage.calls > 0 ? ` · ${copy.cacheUnreported}` : '')
        const executorCacheWrite = typeof executorUsage.cacheWriteTokens === 'number' && executorUsage.cacheWriteTokens > 0
          ? ` · ${formatTokenCount(executorUsage.cacheWriteTokens)} ${copy.spendCacheWrite}`
          : ''
        usageBits.push(`${copy.seatExecutor} ↑${formatTokenCount(executorUsage.inputTokens)}${executorCached}${executorCacheWrite} ↓${formatTokenCount(executorUsage.outputTokens)}`)
      }
      const taskUsage = snapshot?.taskUsage
      let taskLine
      if (taskUsage !== undefined && taskUsage !== null && typeof taskUsage.calls === 'number' && taskUsage.calls > 0) {
        const taskTotalIn = totalInputOfLedger(taskUsage)
        const taskHit = cacheHitRateOf(taskUsage, taskTotalIn, taskUsage.cached)
        const taskCached = taskHit !== undefined
          ? ` (${taskHit}% ${copy.spendCached})`
          : (taskUsage.cacheReported === false ? ` · ${copy.cacheUnreported}` : '')
        const taskCacheWrite = typeof taskUsage.cacheWrite === 'number' && taskUsage.cacheWrite > 0
          ? ` · ${formatTokenCount(taskUsage.cacheWrite)} ${copy.spendCacheWrite}`
          : ''
        taskLine = `${copy.usageTask}: ${taskUsage.calls} ${copy.seatCalls} · ↑${formatTokenCount(taskTotalIn)}${taskCached}${taskCacheWrite} ↓${formatTokenCount(taskUsage.output)}`
      }
      const costs = snapshot?.costs
      const costBits = []
      if (typeof costs?.planner?.formatted === 'string') costBits.push(`${copy.seatPlanner} ${costs.planner.formatted}`)
      if (typeof costs?.executor?.formatted === 'string') costBits.push(`${copy.seatExecutor} ${costs.executor.formatted}`)
      if (typeof costs?.task?.formatted === 'string') costBits.push(`${copy.costTask} ${costs.task.formatted}`)
      if (costs?.turn !== undefined && typeof costs.turn.savingPercent === 'number'
        && typeof costs.turn.formattedActual === 'string' && typeof costs.turn.formattedCounterfactual === 'string') {
        costBits.push(`${copy.costCounterfactual} ${costs.turn.formattedCounterfactual} → ${copy.costActual} ${costs.turn.formattedActual} (${copy.costSaved} ${costs.turn.savingPercent.toFixed(1)}%)`)
      } else if (costs?.turn !== undefined && typeof costs.turn.formattedActual === 'string') {
        costBits.push(`${copy.costTurn} ${costs.turn.formattedActual}`)
      }
      const costLine = costBits.length > 0
        ? costBits.join(' · ')
        : (costs?.missing === true ? copy.costMissing : undefined)
      const budget = snapshot?.budget
      let budgetLine
      if (budget !== undefined && budget !== null && budget.status !== 'ok') {
        const percent = typeof budget.percent === 'string'
          ? budget.percent
          : (typeof budget.ratio === 'number' ? `${Math.floor(budget.ratio * 100)}%` : '')
        const label = budget.status === 'exceeded' ? copy.budgetExceeded(percent) : copy.budgetWarning(percent)
        const reason = budget.reason === 'cost' ? copy.costMoneyLabel : (budget.reason === 'tokens' ? copy.costTokenLabel : '')
        const action = budget.status === 'exceeded'
          ? (budget.action === 'stop' ? copy.budgetStopped : (budget.action === 'downgrade' ? copy.budgetDowngraded : ''))
          : ''
        budgetLine = [label, reason, action].filter(part => typeof part === 'string' && part.length > 0).join(' · ')
      }
      const metrics = snapshot?.metrics
      const metricGroups = Array.isArray(metrics?.groups) ? metrics.groups : []
      const statsSection = metrics === undefined
        ? null
        : h('section', { className: 'dsh-orch-sec', key: 'stats' }, [
            h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
              h('b', { key: 'b' }, copy.statsSection),
              h('span', { className: 'dsh-orch-sec-count', key: 'c' }, metrics.enabled ? copy.statsWindow : ''),
              metrics.enabled && metricGroups.length > 0 && typeof onAction === 'function'
                ? h('span', { className: 'dsh-orch-sec-actions', key: 'actions' }, [
                    h('button', {
                      key: 'clear-stats',
                      type: 'button',
                      className: 'dsh-orch-mini',
                      onClick: () => onAction('clear_metrics'),
                    }, copy.statsClear),
                  ])
                : null,
            ]),
            !metrics.enabled
              ? h('div', { className: 'dsh-orch-panel-status', key: 'off', style: { padding: 0 } }, copy.statsDisabled)
              : metricGroups.length === 0
                ? h('div', { className: 'dsh-orch-panel-status', key: 'empty', style: { padding: 0 } }, copy.statsEmpty)
                : metricGroups.slice(0, 8).map((group, index) => h('div', {
                    className: 'dsh-orch-metric-row',
                    key: `g${index}`,
                    'data-metric': group.key,
                  }, [
                    h('div', { className: 'dsh-orch-decision-q', key: 'name' },
                      group.presetId ? `${copy.statsPreset}: ${group.presetId}` : (String(group.key ?? '').replace(/^models:/, '') || copy.statsUnknown)),
                    h('div', { className: 'dsh-orch-hint', key: 'numbers' }, [
                      `${group.tasks ?? 0} ${copy.statsTasks}`,
                      `${copy.statsFirstPass} ${group.firstPassRate ?? '-'}%`,
                      `${copy.statsAvgRounds} ${group.avgReviewRounds ?? '-'}`,
                      `${copy.statsCache} ${group.cacheHitRate ?? '-'}%`,
                      typeof group.avgCostFormatted === 'string' ? `${copy.statsAvgCost} ${group.avgCostFormatted}` : null,
                    ].filter(Boolean).join(' · ')),
                  ])),
          ])
      const footer = usageBits.length > 0 || taskLine !== undefined || costLine !== undefined || budgetLine !== undefined
        ? h('div', { className: 'dsh-orch-panel-foot', key: 'foot' }, [
            usageBits.length > 0
              ? h('div', { key: 'turn' }, `${copy.usageSection}: ${usageBits.join(' · ')}`)
              : null,
            taskLine === undefined ? null : h('div', { key: 'task' }, taskLine),
            costLine === undefined ? null : h('div', { key: 'cost' }, costLine),
            budgetLine === undefined ? null : h('div', { key: 'budget', 'data-budget': budget.status }, budgetLine),
          ])
        : null

      return h('div', { className: 'dsh-orch-panel' },
        header, seatsSection, planSection, reviewSection, decisionsSection, checklistSection, stepsSection, statsSection, footer)
    }

    function OrchestrationPage({ store, ctx, sessionId, visible, tab }) {
      // The panel is an Orchestrator-mode surface. A session whose preset is
      // known to be something else never polls, and a tab left behind by a mode
      // switch closes itself instead of showing stale orchestration data.
      const status = store.sessionStatus(sessionId)
      const knownInactive = typeof sessionId === 'string' && sessionId.length > 0
        && status.presetKnown === true && status.active === false
      const data = useOrchestrationSnapshot(sessionId, knownInactive ? false : visible, store)
      const snapshot = data.current ? data.snapshot : undefined
      const snapshotInactive = data.loaded === true && data.current === true
        && snapshot !== null && snapshot !== undefined && snapshot.active === false
      const inactive = knownInactive || snapshotInactive
      const live = snapshot?.live?.status === 'running'
      const turnOpen = snapshot?.turnOpen === true
      const activeSteps = Array.isArray(snapshot?.steps) && snapshot.steps.some(step => step.state === 'ACTIVE')
      const [now, setNow] = useState(() => Date.now())
      const closedRef = useRef(false)

      useEffect(() => {
        if (!live && !turnOpen && !activeSteps) return () => {}
        if (typeof setInterval !== 'function') return () => {}
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [live, turnOpen, activeSteps])

      // Keep the per-session SSE channel open while this page is visible, so
      // the snapshot hook above receives live Orchestrator updates.
      useEffect(() => {
        if (inactive) return () => {}
        if (store === undefined || typeof store.retainEvents !== 'function') return () => {}
        if (typeof sessionId !== 'string' || sessionId.length === 0 || visible === false) return () => {}
        return store.retainEvents(sessionId)
      }, [store, sessionId, visible, inactive])

      useEffect(() => {
        if (!inactive || closedRef.current) return () => {}
        closedRef.current = true
        const close = tab?.actions?.close
        if (typeof close === 'function') close()
        return () => {}
      }, [inactive, tab])

      if (inactive) {
        return h('div', { className: 'dsh-orch-panel-status' }, copy.orchInactiveMode)
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return h('div', { className: 'dsh-orch-panel-status' }, copy.orchNoSession)
      }
      if (!data.loaded || !data.current) {
        return h('div', { className: 'dsh-orch-panel-status' }, copy.orchLoading)
      }
      if (data.unavailable) {
        return h('div', { className: 'dsh-orch-panel-status' }, [
          h('div', { key: 'msg' }, copy.orchUnavailable),
          h('div', { key: 'retry', style: { marginTop: '10px' } },
            h('button', { type: 'button', className: 'dsh-orch-btn', onClick: data.retry }, copy.orchRetry)),
        ])
      }
      if (snapshot === null || snapshot === undefined) {
        return h('div', { className: 'dsh-orch-panel-status' }, [
          h('div', { key: 'title' }, copy.orchEmpty),
          h('div', { key: 'hint', style: { marginTop: '4px' } }, copy.orchEmptyHint),
        ])
      }
      // Clicking a seat opens the dual-model settings on that role's tab.
      const openSettings = (tab) => store.openDialog(sessionId, null, tab)
      const runPanelAction = (action) => {
        if (action === 'clear_metrics') {
          void fetch('/api/orchestrator-mode/metrics', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ action: 'clear' }),
          }).then(() => data.retry?.()).catch(() => {})
          return
        }
        void store.runAction(sessionId, action)
          .then(() => data.retry?.())
          .catch(() => {})
      }
      // `key: sessionId` remounts the view when the panel switches conversations,
      // so a round pinned in one chat is never reused in the next.
      return h(OrchestrationPanelView, {
        key: sessionId,
        snapshot,
        now,
        onOpenSettings: openSettings,
        onAction: runPanelAction,
      })
    }

    function OrchestrationTabTitle() {
      return h('span', { className: 'dsh-orch-tab-chip' },
        h('span', { className: 'dsh-orch-open-glyph' }, '◈'),
        h('span', null, copy.orchTab))
    }

    function OrchestratorEntryButton({ store, ctx, sessionId }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      if (!state.active || !store.sidebarReady()) return null
      return h('button', {
        type: 'button',
        className: 'dsh-orch-pill dsh-orch-pill-compact',
        title: copy.orchOpenTitle,
        onClick: () => store.openOrchestration(sessionId),
      }, [
        h('span', { className: 'dsh-orch-open-glyph', key: 'g', 'aria-hidden': true }, '◈'),
        h('span', { key: 't' }, copy.orchOpen),
      ])
    }

    /**
     * Register the orchestration page in the right Sidebar.
     *
     * The Sidebar's services may not exist yet when this plugin's client half
     * loads (and may not exist at all in a host without ui-sidebar-right), so
     * registration retries briefly and degrades to a plain no-op: every other
     * entry point keeps working without the panel.
     */
    function installOrchestrationTab(ctx, store) {
      if (typeof setTimeout !== 'function' && (typeof window === 'undefined' || typeof window.setTimeout !== 'function')) return () => {}
      let disposed = false
      let timer
      let retries = 0
      let teardown = []

      function install() {
        if (disposed) return
        const tabs = serviceOf(ctx, 'sidebarRightTabs')
        if (tabs === undefined || typeof tabs.register !== 'function') {
          if (retries >= ORCH_TAB_MAX_RETRIES) return
          retries += 1
          timer = setClientTimeout(install, ORCH_TAB_RETRY_MS)
          return
        }
        try {
          teardown = []
          teardown.push(tabs.register({
            id: ORCH_TAB_ID,
            kind: ORCH_TAB_KIND,
            title: () => copy.orchTab,
            // No guide entry: the right-Sidebar guide is global (not per
            // session), so listing the panel there advertised it in every mode.
            // Orchestrator-only entries (`◈ 编排`, the settings button and the
            // `/orchestrator` command) open it instead.
          }))
          const Body = props => h(OrchestrationPage, {
            store,
            ctx,
            sessionId: props.sessionId,
            visible: props.tab?.visible !== false,
            tab: props.tab,
          })
          // A deterministic snapshot render for tests and debugging without a
          // live host. `options.onOpenSettings` makes the seats actionable.
          Body.preview = (snapshot, options) => h(OrchestrationPanelView, {
            snapshot,
            now: Date.now(),
            onOpenSettings: options?.onOpenSettings,
            reviewIndex: options?.reviewIndex,
            onAction: options?.onAction,
          })
          const offBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: ORCH_TAB_ID,
            inject: sessionId => ({ sessionId }),
          }, Body))
          if (typeof offBody === 'function') teardown.push(offBody)
          const offTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: ORCH_TAB_ID,
          }, OrchestrationTabTitle))
          if (typeof offTitle === 'function') teardown.push(offTitle)
          store.markSidebarReady(true)
        } catch {
          for (const dispose of teardown) {
            try { dispose() } catch {}
          }
          teardown = []
        }
      }

      install()
      return () => {
        disposed = true
        if (timer !== undefined) clearClientTimeout(timer)
        timer = undefined
        for (const dispose of teardown) {
          try { dispose() } catch {}
        }
        teardown = []
        store.markSidebarReady(false)
      }
    }
