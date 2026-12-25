    /** Register the panel toggle with the host shortcut service; conflicts stay silent. */
    function registerOrchestrationShortcut(store, shortcuts) {
      if (shortcuts === undefined || typeof shortcuts.register !== 'function') {
        store.setShortcutMode('off')
        return () => {}
      }
      let dispose
      try {
        dispose = shortcuts.register({
          id: ORCH_SHORTCUT_ID,
          label: () => copy.togglePanel,
          aliases: ['orchestrator', 'orchestration panel', 'toggle orchestration panel'],
          defaults: ORCH_SHORTCUT_DEFAULTS,
          regions: ['page', 'editable', 'terminal'],
          modals: [],
          resolve: (context) => {
            // Windows/macOS Desktop bindings override modal controls in the
            // host; do not toggle the panel underneath an open modal.
            if (context?.modal !== null && context?.modal !== undefined) return { status: 'pass' }
            if (!store.canToggleOrchestration()) return { status: 'pass' }
            return { status: 'handled', run: () => { store.toggleOrchestration() } }
          },
        })
      } catch {
        dispose = undefined
      }
      if (typeof dispose !== 'function') {
        store.setShortcutMode('off')
        return () => {}
      }
      store.setShortcutMode('host')
      let released = false
      return () => {
        if (released) return
        released = true
        store.setShortcutMode('off')
        try { dispose() } catch {}
      }
    }

    function isEditableEventTarget(target) {
      if (target === null || target === undefined) return false
      const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
      if (target.isContentEditable === true) return true
      try {
        return typeof target.closest === 'function'
          && target.closest('[contenteditable="true"], [role="textbox"], [role="dialog"], [aria-modal="true"]') !== null
      } catch {
        return false
      }
    }

    /** Alt+O fallback used only when the host exposes no shortcut service. */
    function installFallbackOrchestrationShortcut(store) {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
      const onKeyDown = (event) => {
        if (event === null || event === undefined) return
        if (event.defaultPrevented === true || event.repeat === true || event.isComposing === true) return
        if (event.altKey !== true || event.ctrlKey === true || event.metaKey === true || event.shiftKey === true) return
        const code = typeof event.code === 'string' ? event.code : ''
        const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
        if (code !== 'KeyO' && key !== 'o' && key !== 'ø') return
        if (isEditableEventTarget(event.target)) return
        if (store.toggleOrchestration() === true) event.preventDefault?.()
      }
      window.addEventListener('keydown', onKeyDown)
      return () => {
        try { window.removeEventListener('keydown', onKeyDown) } catch {}
      }
    }

    /**
     * Host-managed when `shortcuts` is available (rebindable in host settings);
     * otherwise a safe global Alt+O listener. A late-mounting host service
     * replaces the fallback, and a conflicting registration is skipped silently.
     */
    function installOrchestrationShortcut(ctx, store) {
      const shortcutsNow = serviceOf(ctx, 'shortcuts')
      if (shortcutsNow !== undefined) return registerOrchestrationShortcut(store, shortcutsNow)
      let disposeFallback = installFallbackOrchestrationShortcut(store)
      let hostBound = false
      store.setShortcutMode('fallback')
      try {
        ctx.inject?.(['shortcuts'], (scope) => {
          if (hostBound) return
          const shortcuts = serviceOf(scope, 'shortcuts') ?? serviceOf(ctx, 'shortcuts')
          if (shortcuts === undefined) return
          hostBound = true
          try { disposeFallback() } catch {}
          disposeFallback = () => {}
          scope.effect(() => registerOrchestrationShortcut(store, shortcuts), 'orchestrator-mode: panel shortcut')
        })
      } catch {}
      return () => {
        try { disposeFallback() } catch {}
        disposeFallback = () => {}
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const store = createStore(ctx)
        ctx.effect(() => store.ensureStyle(), 'orchestrator-mode: styles')
        ctx.effect(() => installOrchestrationTab(ctx, store), 'orchestrator-mode: orchestration tab')
        ctx.effect(() => installOrchestrationShortcut(ctx, store), 'orchestrator-mode: panel shortcut')

        try {
          const remote = ctx.get?.('remote')
          if (remote?.$on) {
            ctx.effect(() => remote.$on('agent-preset/selected', (sessionId) => {
              void store.load(sessionId, false, false).catch(() => {})
            }), 'orchestrator-mode: preset listener')
          }
        } catch {}

        // 1) Home / blank session pill beside the mode selector.
        ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'orchestrator-hero-seat',
          order: 10,
          inject: sessionId => ({ sessionId }),
        }, props => h(React.Fragment, null,
          h(OrchestratorPill, { store, ctx, sessionId: props.sessionId, placement: 'hero' }),
          h(OrchestratorDialogHost, { store, ctx, hostId: `hero:${props.sessionId ?? ''}` }),
        )))

        // 2) Native-styled "Orchestrator" row inside the composer's bottom-right model menu.
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'orchestrator-model-option',
          order: 20,
          inject: sessionId => ({ sessionId }),
        }, props => h(OrchestratorModelMenuOption, {
          store,
          ctx,
          sessionId: props.sessionId,
          locked: props.locked,
          dismiss: props.dismiss,
        })))

        // 3) Header pill during active conversations.
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'orchestrator-header-seat',
          order: -20,
          inject: sessionId => ({ sessionId }),
        }, props => h(React.Fragment, null,
          h(OrchestratorPill, { store, ctx, sessionId: props.sessionId, placement: 'header' }),
          h(OrchestratorEntryButton, { store, ctx, sessionId: props.sessionId }),
          h(OrchestratorDialogHost, { store, ctx, hostId: `header:${props.sessionId ?? ''}` }),
        )))

        // 4) Live progress dock above composer.
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'orchestrator-live-dock',
          order: 30,
          inject: sessionId => ({ sessionId }),
        }, props => h(React.Fragment, null,
          h(OrchestratorLiveDock, { store, ctx, sessionId: props.sessionId }),
          h(OrchestratorDialogHost, { store, ctx, hostId: `dock:${props.sessionId ?? ''}` }),
        )))

        // 5) Custom transcript rows for orchestrator_plan / orchestrator_decide / orchestrator_review.
        for (const [toolName, kind] of [
          ['orchestrator_plan', 'plan'],
          ['orchestrator_decide', 'decide'],
          ['orchestrator_review', 'review'],
        ]) {
          ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
            name: 'tool.call.toolview',
            key: toolName,
            inject: sessionId => ({ sessionId }),
          }, props => h(OrchestratorToolView, {
            store,
            ctx,
            sessionId: props.sessionId,
            block: props.block,
            useDisclosure: props.useDisclosure,
            kind,
          })))
        }

        // 6) /orchestrator slash command.
        ctx.inject(['commandUi'], (scope) => {
          const commandUi = scope.get('commandUi')
          if (commandUi === undefined) return
          scope.effect(() => commandUi.register({
            name: 'orchestrator',
            label: () => copy.cmdLabel,
            description: () => copy.cmdDesc,
            icon: OrchestratorGlyph,
            available: (session) => {
              const sid = session?.sessionId
              return store.sessionStatus(sid).active === true
            },
            ui: {
              kind: 'popupSelect',
              searchMode: 'fuzzy-label',
              searchLabels: () => ({
                placeholder: copy.searchPlaceholder,
                empty: copy.empty,
                noResults: copy.noMatch,
              }),
              options: async (session) => {
                const sid = session?.sessionId
                const st = await store.load(sid, false, true)
                const cur = st.selection
                const rows = [
                  {
                    id: '__open_panel__',
                    label: copy.openPanel,
                    detail: copy.openPanelDesc,
                  },
                  {
                    id: '__open_dialog__',
                    label: copy.cmdAdvanced,
                    detail: copy.cmdAdvancedDetail,
                  },
                  {
                    id: '__none__',
                    label: copy.noneRow,
                    detail: copy.noneDesc,
                    ...(cur === null ? { active: true } : {}),
                  },
                ]
                // v0.7.1 #19: saved pairings are one search away.
                for (const profile of Array.isArray(st.profiles) ? st.profiles : []) {
                  if (profile === null || typeof profile !== 'object') continue
                  if (typeof profile.id !== 'string' || typeof profile.name !== 'string') continue
                  rows.push({
                    id: `profile:${profile.id}`,
                    label: `${copy.profileApply} · ${profile.name}`,
                    group: { name: 'profiles', label: copy.profilesGroup },
                  })
                }
                for (const p of st.providers ?? []) {
                  if (p.error !== undefined) continue
                  const gLabel = p.name ?? p.provider
                  for (const m of p.models ?? []) {
                    const active = cur !== null && cur !== undefined
                      && cur.provider === p.provider && cur.model === m.model
                    rows.push({
                      id: `${p.provider}/${m.model}`,
                      label: m.name ?? m.model,
                      group: { name: p.provider, label: gLabel },
                      ...(active ? { active: true } : {}),
                    })
                  }
                }
                return rows
              },
              onSelect: async (option, session) => {
                const sid = session?.sessionId
                if (option.id.startsWith('profile:')) {
                  await store.applyProfile(sid, option.id.slice('profile:'.length))
                  return
                }
                if (option.id === '__open_panel__') {
                  store.openOrchestration(sid)
                  return
                }
                if (option.id === '__open_dialog__') {
                  store.openDialog(sid, null, 'orchestrator')
                  return
                }
                const st = store.sessionStatus(sid)
                // Same rule as the settings dialog: a pick belongs to the
                // conversation it was made in, never to the global default.
                const scopeKind = 'session'
                if (option.id === '__none__') {
                  await store.update(sid, { role: 'orchestrator', clear: true, scope: scopeKind })
                  return
                }
                const slash = option.id.indexOf('/')
                if (slash <= 0) return
                const provider = option.id.slice(0, slash)
                const model = option.id.slice(slash + 1)
                let defaultEffort
                for (const p of st.providers ?? []) {
                  if (p.provider !== provider) continue
                  const hit = (p.models ?? []).find(m => m.model === model)
                  if (hit?.defaultEffort) defaultEffort = hit.defaultEffort
                }
                await store.update(sid, {
                  role: 'orchestrator',
                  provider,
                  model,
                  ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
                  scope: scopeKind,
                })
              },
            },
          }), 'orchestrator-mode: /orchestrator command')
        })
      },
    }
  },
})
