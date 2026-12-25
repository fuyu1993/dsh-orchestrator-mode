    function OrchestratorLiveDock({ store, ctx, sessionId }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      const [now, setNow] = useState(() => Date.now())
      const live = state?.live
      const running = live?.status === 'running'

      useEffect(() => {
        if (!running) return
        const id = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(id)
      }, [running])

      // A finished review banner is time-based, so it needs a timer of its own:
      // the old code only re-rendered on incoming events, and a quiet terminal
      // state left the banner on screen until something unrelated happened.
      const terminal = state.active && live !== undefined
        && typeof live.status === 'string'
        && TERMINAL_DOCK_STATUSES.has(live.status)
        && typeof live.updatedAt === 'number'
      const bannerVisible = terminal
        && live.updatedAt > store.getDismissedAt()
        && Date.now() - live.updatedAt < DOCK_BANNER_MS

      // Depend on the banner's identity rather than on elapsed time: a clock
      // reading in the deps would tear down and re-register the timer on every
      // unrelated store notification.
      useEffect(() => {
        if (!bannerVisible) return
        const remaining = Math.max(0, DOCK_BANNER_MS - Math.max(0, Date.now() - live.updatedAt))
        const id = window.setTimeout(() => setNow(Date.now()), remaining + 50)
        return () => window.clearTimeout(id)
      }, [bannerVisible, live?.updatedAt, live?.status])

      if (!state.active) return null
      const budget = state?.budget
      const budgetText = budget !== undefined && budget !== null && budget.status !== 'ok'
        ? `${budget.status === 'exceeded'
            ? copy.budgetExceeded(budget.percent ?? '100%')
            : copy.budgetWarning(budget.percent ?? '80%')}${budget.reason === 'cost' ? ` · ${copy.costMoneyLabel}` : budget.reason === 'tokens' ? ` · ${copy.costTokenLabel}` : ''}`
        : undefined

      if (running) {
        const secs = typeof live.startedAt === 'number' ? Math.max(0, Math.floor((now - live.startedAt) / 1000)) : 0
        const head = runningLabelForKind(live.kind)
        let line = `${head} (${live.model})`
        if (typeof live.chars === 'number' && live.chars > 0) line += ` · ${live.chars}${copy.progressSuffix}`
        if (secs >= 15) line += ` · ${copy.waitedPrefix} ${secs}s`
        if (secs >= 35) line += ` · ${copy.interruptHint(state?.timeoutSeconds)}`
        if (budgetText !== undefined) line += ` · ${budgetText}`
        return h('div', { className: 'dsh-orch-dock', role: 'status' }, [
          h('span', { className: 'dsh-orch-dot', key: 'd', 'aria-hidden': true }),
          h('span', { className: 'dsh-orch-dock-text', key: 't' }, line),
          // Interrupt only this Orchestrator call instead of sending a message,
          // which would interrupt the whole conversation.
          typeof store.runAction === 'function'
            ? h('button', {
                key: 'stop',
                type: 'button',
                className: 'dsh-orch-dock-close',
                title: copy.stopCall,
                'aria-label': copy.stopCall,
                onClick: () => {
                  void store.runAction(sessionId, 'interrupt').catch(() => {})
                },
              }, '■')
            : null,
        ])
      }

      if (bannerVisible) {
        let textLine = live.status === 'review_pass'
          ? `${copy.reviewPassDock}${live.summary ? ` · ${live.summary}` : ''}`
          : live.status === 'review_fail'
            ? `${copy.reviewFailDock}${live.summary ? ` · ${live.summary}` : ''}`
            : live.status === 'unavailable'
              ? `${copy.unavailableHint}${live.summary ? ` · ${live.summary}` : ''}`
              : copy.noConcerns
        if (budgetText !== undefined) textLine += ` · ${budgetText}`
        const dataState = live.status === 'review_pass' ? 'pass' : (live.status === 'review_fail' || live.status === 'unavailable') ? 'fail' : 'info'
        return h('div', { className: 'dsh-orch-dock', 'data-state': dataState, role: 'status' }, [
          h(OrchestratorGlyph, { key: 'g' }),
          h('span', { className: 'dsh-orch-dock-text', key: 't' }, textLine),
          h('button', {
            key: 'x',
            type: 'button',
            className: 'dsh-orch-dock-close',
            'aria-label': copy.close,
            onClick: () => store.dismissDock(live.updatedAt),
          }, '×'),
        ])
      }

      if (budgetText !== undefined) {
        return h('div', { className: 'dsh-orch-dock', 'data-state': budget.status === 'exceeded' ? 'fail' : 'info', role: 'status' }, [
          h(OrchestratorGlyph, { key: 'g' }),
          h('span', { className: 'dsh-orch-dock-text', key: 't' }, budgetText),
        ])
      }

      return null
    }

    function parseToolResultText(block) {
      if (!block || !Array.isArray(block.content)) return ''
      return block.content
        .map(part => (part?.type === 'text' ? String(part.text ?? '') : ''))
        .filter(Boolean)
        .join('\n')
    }

    function OrchestratorToolView({ store, ctx, sessionId, block, useDisclosure, kind }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      const disclosure = typeof useDisclosure === 'function' ? useDisclosure() : { expanded: false, toggle: () => {} }
      const startedAtRef = useRef(Date.now())
      const [now, setNow] = useState(() => Date.now())

      const done = block !== undefined && block !== null && 'kind' in block
      const running = !done
      useEffect(() => {
        if (!running) return
        const id = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(id)
      }, [running])

      const title = kind === 'plan'
        ? copy.planToolTitle
        : kind === 'decide'
          ? copy.decideToolTitle
          : copy.reviewToolTitle

      const requestHint = !done
        ? (typeof block?.args?.text === 'function'
            ? (block.args.text('question') ?? block.args.text('summary') ?? block.args.text('verification') ?? '')
            : '')
        : (() => {
            try {
              const parsed = JSON.parse(block?.call?.argsRaw ?? '{}')
              return parsed.question ?? parsed.summary ?? parsed.verification ?? ''
            } catch {
              return ''
            }
          })()

      const modelName = resolveModelLabel(state.providers, state.selection) ?? state?.selection?.model ?? ''
      if (running) {
        const startedAt = state?.live?.status === 'running' && typeof state.live.startedAt === 'number'
          ? state.live.startedAt
          : startedAtRef.current
        const secs = Math.max(0, Math.floor((now - startedAt) / 1000))
        const parts = [modelName, requestHint].filter(Boolean)
        if (secs >= 15) parts.push(`${copy.waitedPrefix} ${secs}s`)
        if (secs >= 35) parts.push(copy.interruptHint(state?.timeoutSeconds))
        return h('div', { className: 'dsh-orch-tool' },
          h('div', { className: 'dsh-orch-tool-head' }, [
            h('span', { className: 'dsh-orch-dot', key: 'd', 'aria-hidden': true }),
            h('span', { className: 'dsh-orch-tool-title', key: 't' }, title),
            h('span', { className: 'dsh-orch-tool-meta', key: 'm' }, parts.join(' · ')),
          ]),
        )
      }

      const rawOut = parseToolResultText(block)
      const lines = rawOut.split('\n')
      const firstLine = lines[0] ?? ''
      const bodyText = lines.slice(1).join('\n').trim() || rawOut.trim()

      let verdictBadge = null
      if (kind === 'review') {
        if (firstLine.includes('[PASS_WITH_NOTES]')) {
          verdictBadge = h('span', { className: 'dsh-orch-badge', 'data-verdict': 'pass', key: 'vb' }, copy.verdictPassNotes)
        } else if (firstLine.includes('[PASS]')) {
          verdictBadge = h('span', { className: 'dsh-orch-badge', 'data-verdict': 'pass', key: 'vb' }, copy.verdictPass)
        } else if (firstLine.includes('[FAIL]')) {
          verdictBadge = h('span', { className: 'dsh-orch-badge', 'data-verdict': 'fail', key: 'vb' }, copy.verdictFail)
        }
      }

      return h('div', { className: 'dsh-orch-tool' }, [
        h('button', {
          key: 'head',
          type: 'button',
          className: 'dsh-orch-tool-head',
          'aria-expanded': disclosure.expanded === true,
          onClick: () => disclosure.toggle?.(),
        }, [
          h(OrchestratorGlyph, { key: 'g' }),
          h('span', { className: 'dsh-orch-tool-title', key: 't' }, title),
          verdictBadge,
          h('span', { className: 'dsh-orch-tool-meta', key: 'm' },
            [firstLine || modelName, requestHint].filter(Boolean).join(' · ')),
          h(ChevronRight, {
            key: 'c',
            style: { transform: disclosure.expanded ? 'rotate(90deg)' : 'none', transition: 'transform .12s', flex: 'none' },
          }),
        ]),
        disclosure.expanded
          ? h('div', { className: 'dsh-orch-tool-body', key: 'body' }, [
              requestHint
                ? h('div', { key: 'q' }, [
                    h('div', { className: 'dsh-orch-tool-sec', key: 'ql' }, copy.toolExpandedInput),
                    h('pre', { className: 'dsh-orch-tool-pre', key: 'qt' }, requestHint),
                  ])
                : null,
              bodyText
                ? h('div', { key: 'a' }, [
                    h('div', { className: 'dsh-orch-tool-sec', key: 'al' }, copy.toolExpandedOutput),
                    h('pre', { className: 'dsh-orch-tool-pre', key: 'at' }, bodyText),
                  ])
                : null,
            ])
          : null,
      ])
    }

    // -------------------------------------------------------------------------
    // Right-Sidebar orchestration page: seats, plan, checklist and step flow
    // -------------------------------------------------------------------------

    /** Live-status fingerprint: only a real change should force a panel refresh. */
