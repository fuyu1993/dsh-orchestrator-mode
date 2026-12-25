    function OrchestratorGlyph(props) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 15,
        height: 15,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        ...props,
      },
      h('circle', { cx: 8, cy: 3.5, r: 2 }),
      h('circle', { cx: 3.75, cy: 12.25, r: 1.75 }),
      h('circle', { cx: 12.25, cy: 12.25, r: 1.75 }),
      h('path', { d: 'M6.8 5.2L4.6 10.6M9.2 5.2L11.4 10.6M5.5 12.25h5' }))
    }

    function ChevronRight(props) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 12,
        height: 12,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        ...props,
      }, h('path', { d: 'M6 3.5L10.5 8L6 12.5' }))
    }

    function formatContext(ctxWin) {
      if (typeof ctxWin !== 'number' || !Number.isFinite(ctxWin) || ctxWin <= 0) return undefined
      if (ctxWin >= 1_000_000) return `${Math.round(ctxWin / 100_000) / 10}M`
      return `${Math.round(ctxWin / 1000)}K`
    }

    function totalInputOfLedger(usage) {
      if (usage === undefined || usage === null) return 0
      const input = typeof usage.input === 'number' && Number.isFinite(usage.input) && usage.input > 0 ? usage.input : 0
      const cached = typeof usage.cached === 'number' && Number.isFinite(usage.cached) && usage.cached > 0 ? usage.cached : 0
      const cacheWrite = typeof usage.cacheWrite === 'number' && Number.isFinite(usage.cacheWrite) && usage.cacheWrite > 0 ? usage.cacheWrite : 0
      return input + cached + cacheWrite
    }

    function cacheHitRateOf(usage, totalInput, cachedTokens) {
      if (typeof usage?.cacheHitRate === 'number' && Number.isFinite(usage.cacheHitRate)) {
        return Math.min(100, Math.max(0, Math.round(usage.cacheHitRate)))
      }
      if (!(totalInput > 0)) return undefined
      if (usage?.cacheReported === false) return undefined
      if (usage?.cacheReported === true || (typeof cachedTokens === 'number' && cachedTokens > 0)) {
        const safeCached = typeof cachedTokens === 'number' && Number.isFinite(cachedTokens) && cachedTokens > 0 ? cachedTokens : 0
        return Math.min(100, Math.round((safeCached / totalInput) * 100))
      }
      return undefined
    }

    function formatSpend(usage) {
      if (usage === undefined || typeof usage.calls !== 'number' || usage.calls === 0) return undefined
      const scaled = (value) => {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0'
        return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value))
      }
      const totalIn = totalInputOfLedger(usage)
      const hit = cacheHitRateOf(usage, totalIn, usage.cached)
      const cached = hit !== undefined ? ` (${hit}% ${copy.spendCached})` : ''
      const cacheWrite = typeof usage.cacheWrite === 'number' && usage.cacheWrite > 0
        ? ` · ${scaled(usage.cacheWrite)} ${copy.spendCacheWrite}`
        : ''
      const elapsed = typeof usage.durationMs === 'number' && usage.durationMs > 0
        ? ` · ${copy.spendElapsed} ${(usage.durationMs / 1000).toFixed(1)}s`
        : ''
      return `${usage.calls} ${copy.spendCalls} · ${copy.spendInput} ${scaled(totalIn)}${cached}${cacheWrite} · ${copy.spendOutput} ${scaled(usage.output)}${elapsed}`
    }

    async function fetchState(sessionId, refresh = false, withProviders = true) {
      const params = new URLSearchParams()
      if (typeof sessionId === 'string' && sessionId.length > 0) params.set('sessionId', sessionId)
      if (refresh) params.set('refresh', '1')
      if (!withProviders) params.set('providers', '0')
      const qs = params.toString()
      const response = await fetch(`/api/orchestrator-mode/state${qs ? `?${qs}` : ''}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    async function postSelect(payload) {
      const response = await fetch('/api/orchestrator-mode/select', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
      return data
    }

    /** Best-effort sync of DSH's native session Executor model via SessionBinding or Remote RPC. */
    async function trySyncSessionModel(ctx, sessionId, selection) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || !selection?.provider || !selection?.model) {
        return false
      }
      const payload = {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      }
      try {
        const binding = ctx.get?.('sessions')?.binding?.(sessionId)
        if (typeof binding?.selectModel === 'function') {
          await binding.selectModel(payload)
          return true
        }
      } catch {}
      try {
        const remote = ctx.get?.('remote')
        if (typeof remote?.$call === 'function') {
          await remote.$call('session.selectModel', { sessionId, ...payload })
          return true
        }
      } catch {}
      return false
    }

    function resolveModelLabel(providers, sel) {
      if (sel === null) return copy.noneShort
      if (sel === undefined) return undefined
      for (const p of providers ?? []) {
        if (p.provider !== sel.provider) continue
        for (const m of p.models ?? []) {
          if (m.model === sel.model) return m.name ?? sel.model
        }
      }
      return sel.model
    }

    function createStore(ctx) {
      const bySession = new Map()
      const inflight = new Map()
      const listeners = new Set()
      const autoSyncedBlank = new Set()
      let dialogSessionId
      let dialogOpen = false
      let dialogTab = 'orchestrator'
      let dialogReturnFocus = null
      let styleInjected = false
      let dismissedAt = 0
      let sidebarReady = false
      let recentSessionId
      let recentActiveSessionId
      let shortcutMode = 'unknown'
      const dialogHosts = []

      // A browser tab that stays open all day visits many conversations; the
      // panel only ever polls one or two, so the rest is pure leak. Both caches
      // are bounded with Map/Set insertion order as LRU order.
      const SESSION_CACHE_LIMIT = 200

      function rememberSession(key, value) {
        bySession.delete(key)
        bySession.set(key, value)
        if (bySession.size > SESSION_CACHE_LIMIT) {
          const oldest = bySession.keys().next().value
          if (oldest !== undefined && oldest !== key) bySession.delete(oldest)
        }
      }

      function markAutoSyncedBlank(sessionId) {
        autoSyncedBlank.delete(sessionId)
        autoSyncedBlank.add(sessionId)
        if (autoSyncedBlank.size > SESSION_CACHE_LIMIT) {
          const oldest = autoSyncedBlank.values().next().value
          if (oldest !== undefined && oldest !== sessionId) autoSyncedBlank.delete(oldest)
        }
      }

      function emit() {
        for (const fn of listeners) {
          try { fn() } catch {}
        }
      }

      function ensureStyle() {
        if (styleInjected || typeof document === 'undefined') return
        styleInjected = true
        const tag = document.createElement('style')
        tag.setAttribute('data-dsh-orchestrator-mode', '')
        tag.textContent = css
        document.head.appendChild(tag)
        return () => {
          tag.remove()
          styleInjected = false
        }
      }

      function markSidebarReady(value) {
        const next = value === true
        if (next === sidebarReady) return
        sidebarReady = next
        emit()
      }

      function openOrchestration(sessionId) {
        const sidebar = serviceOf(ctx, 'sidebarRight')
        if (sidebar === undefined) return false
        let mounted
        try {
          mounted = sidebar.mounted?.getSnapshot?.()
        } catch {}
        const explicit = typeof sessionId === 'string' && sessionId.length > 0
        try {
          if (explicit && mounted !== undefined && mounted !== sessionId && typeof sidebar.openTabIn === 'function') {
            sidebar.openTabIn(sessionId, ORCH_TAB_KIND)
            return true
          }
          if (typeof sidebar.openTab === 'function') {
            sidebar.openTab(ORCH_TAB_KIND)
            return true
          }
        } catch {
          // Fall back to the explicitly-session-scoped opener below.
        }
        try {
          if (typeof sidebar.openTabIn === 'function' && explicit) {
            sidebar.openTabIn(sessionId, ORCH_TAB_KIND)
            return true
          }
        } catch {}
        return false
      }

      function noteSession(sessionId, active) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        recentSessionId = sessionId
        if (active === true) recentActiveSessionId = sessionId
      }

      /** Current session (on screen / main view), else the most recent one seen. */
      function resolveSessionId(sessionId) {
        if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId
        try {
          const mounted = serviceOf(ctx, 'sidebarRight')?.mounted?.getSnapshot?.()
          if (typeof mounted === 'string' && mounted.length > 0) return mounted
        } catch {}
        try {
          const byId = serviceOf(ctx, 'sessions')?.list?.getSnapshot?.()?.byId
          if (byId !== null && typeof byId === 'object') {
            for (const [id, row] of Object.entries(byId)) {
              if (row !== null && typeof row === 'object' && (row.retainedBy?.mainView ?? 0) > 0) {
                return typeof row.id === 'string' && row.id.length > 0 ? row.id : id
              }
            }
          }
        } catch {}
        return recentActiveSessionId ?? recentSessionId
      }

      function isOrchestrationTab(tab) {
        if (tab === null || tab === undefined || typeof tab !== 'object') return false
        return tab.kind === ORCH_TAB_KIND || tab.contentId === ORCH_TAB_ID || tab.id === ORCH_TAB_ID
      }

      /** Shortcut only applies to known Orchestrator sessions (never Standard/subagents). */
      function sessionAllowsOrchestration(sessionId) {
        const status = sessionStatus(sessionId)
        return status.isSubagent !== true
          && !(status.presetKnown === true && status.active === false)
      }

      function canToggleOrchestration() {
        const target = resolveSessionId()
        return serviceOf(ctx, 'sidebarRight') !== undefined
          && target !== undefined
          && sessionAllowsOrchestration(target)
      }

      /** Open the panel, or close it when its tab is the visible active tab. */
      function toggleOrchestration(sessionId) {
        const sidebar = serviceOf(ctx, 'sidebarRight')
        if (sidebar === undefined) return false
        const target = resolveSessionId(sessionId)
        try {
          const active = typeof sidebar.active === 'function' ? sidebar.active() : undefined
          if (isOrchestrationTab(active) && active.id !== undefined) {
            const expanded = typeof sidebar.isExpanded === 'function' ? sidebar.isExpanded() : true
            let mounted
            try {
              mounted = sidebar.mounted?.getSnapshot?.()
            } catch {}
            const sameSession = target === undefined || mounted === undefined || mounted === target
            if (expanded === true && sameSession && typeof sidebar.close === 'function') {
              sidebar.close(active.id)
              return true
            }
          }
        } catch {}
        if (target !== undefined && !sessionAllowsOrchestration(target)) return false
        return openOrchestration(target)
      }

      function setShortcutMode(mode) {
        shortcutMode = mode
      }

      /** aria-keyshortcuts text: the host's effective binding, or the fallback Alt+O. */
      function shortcutAria() {
        if (shortcutMode === 'off') return undefined
        const shortcuts = serviceOf(ctx, 'shortcuts')
        if (shortcutMode === 'fallback' || shortcuts === undefined) {
          return shortcutMode === 'fallback' ? ORCH_SHORTCUT_FALLBACK_ARIA : undefined
        }
        try {
          const catalog = shortcuts.catalog?.getSnapshot?.()
          if (Array.isArray(catalog)) {
            const row = catalog.find(entry => entry?.id === ORCH_SHORTCUT_ID)
            if (row === undefined) return undefined
            return typeof row.aria === 'string' && row.aria.length > 0 ? row.aria : undefined
          }
        } catch {}
        return ORCH_SHORTCUT_FALLBACK_ARIA
      }

      function sessionSummary(sessionId) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
        try {
          return ctx.get?.('sessions')?.list?.getSnapshot?.()?.byId?.[sessionId]
        } catch {
          return undefined
        }
      }

      function isSubagentSession(sessionId) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return false
        try {
          const sessions = ctx.get?.('sessions')
          if (typeof sessions?.subagentAddress === 'function' && sessions.subagentAddress(sessionId) !== undefined) {
            return true
          }
        } catch {}
        return false
      }

      function sessionStatus(sessionId) {
        const key = sessionId ?? '__global__'
        const fetched = bySession.get(key)
        const summary = sessionSummary(sessionId)
        const subagent = isSubagentSession(sessionId) || fetched?.isSubagent === true
        const reactivePreset = summary?.projectionValues?.agentPreset
        const active = !subagent && (
          typeof reactivePreset === 'string'
            ? reactivePreset === 'orchestrator'
            : (fetched?.active ?? false)
        )
        const isBlank = typeof summary?.blank === 'boolean'
          ? summary.blank
          : (fetched?.isBlank ?? true)
        return {
          ...(fetched ?? {}),
          active,
          isBlank,
          isSubagent: subagent,
          // Whether `active` reflects a real preset rather than "not fetched yet".
          presetKnown: typeof reactivePreset === 'string',
          ready: fetched !== undefined,
        }
      }

      const eventSources = new Map()
      const pollers = new Map()

      function pollInterval(entry) {
        if (eventSources.has(entry.key)) return 15_000
        return entry.fast > 0 ? 2_000 : 12_000
      }

      function schedulePoll(entry) {
        if (typeof window === 'undefined') return
        const interval = pollInterval(entry)
        if (entry.timer !== undefined && entry.interval === interval) return
        if (entry.timer !== undefined) window.clearInterval(entry.timer)
        entry.interval = interval
        entry.timer = window.setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            void load(entry.sessionId, false, false).catch(() => {})
          }
        }, interval)
      }

      function retainPoll(sessionId, fast) {
        const key = sessionId ?? '__global__'
        let entry = pollers.get(key)
        if (entry === undefined) {
          entry = { key, sessionId, refs: 0, fast: 0, timer: undefined, interval: undefined }
          pollers.set(key, entry)
        }
        entry.refs += 1
        if (fast) entry.fast += 1
        schedulePoll(entry)
        return () => {
          entry.refs -= 1
          if (fast) entry.fast -= 1
          if (entry.refs <= 0) {
            if (entry.timer !== undefined && typeof window !== 'undefined') {
              window.clearInterval(entry.timer)
            }
            pollers.delete(key)
          } else {
            schedulePoll(entry)
          }
        }
      }

      function retainEvents(sessionId) {
        if (typeof EventSource === 'undefined' || typeof sessionId !== 'string' || sessionId.length === 0) {
          return () => {}
        }
        let entry = eventSources.get(sessionId)
        if (entry === undefined) {
          const es = new EventSource(`/api/orchestrator-mode/events?sessionId=${encodeURIComponent(sessionId)}`)
          entry = { refs: 0, es }
          es.addEventListener('live', (event) => {
            try {
              const payload = JSON.parse(event.data)
              const prev = bySession.get(sessionId) ?? {}
              rememberSession(sessionId, {
                ...prev,
                live: payload.live === null ? undefined : payload.live,
              })
              emit()
            } catch {}
          })
          eventSources.set(sessionId, entry)
        }
        entry.refs += 1
        const p = pollers.get(sessionId)
        if (p !== undefined) schedulePoll(p)
        return () => {
          entry.refs -= 1
          if (entry.refs <= 0) {
            try { entry.es.close() } catch {}
            eventSources.delete(sessionId)
            const pe = pollers.get(sessionId)
            if (pe !== undefined) schedulePoll(pe)
          }
        }
      }

      async function load(sessionId, refresh = false, withProviders = true) {
        const key = sessionId ?? '__global__'
        if (!refresh && inflight.has(key)) return inflight.get(key)
        const needProviders = withProviders || bySession.get(key)?.providers === undefined
        const promise = fetchState(sessionId, refresh, needProviders)
          .then((next) => {
            const prev = bySession.get(key)
            const merged = next.providers === undefined && prev?.providers !== undefined
              ? { ...next, providers: prev.providers }
              : next
            rememberSession(key, merged)
            emit()

            // When entering a blank Orchestrator session with a saved Executor default,
            // sync DSH's native session model once if not yet applied.
            if (
              typeof sessionId === 'string'
              && sessionId.length > 0
              && merged.active
              && merged.isBlank !== false
              && merged.executorSelection
              && !autoSyncedBlank.has(sessionId)
            ) {
              markAutoSyncedBlank(sessionId)
              const sm = merged.sessionModel
              const ex = merged.executorSelection
              if (!sm || sm.provider !== ex.provider || sm.model !== ex.model || sm.reasoningEffort !== ex.reasoningEffort) {
                void trySyncSessionModel(ctx, sessionId, ex)
              }
            }
            return merged
          })
          .finally(() => {
            if (inflight.get(key) === promise) inflight.delete(key)
          })
        inflight.set(key, promise)
        return promise
      }

      async function runAction(sessionId, action) {
        const response = await fetch('/api/orchestrator-mode/action', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, action }),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
        emit()
        await load(sessionId, false, false).catch(() => {})
        return data
      }

      async function postProfiles(payload) {
        const response = await fetch('/api/orchestrator-mode/profiles', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
        return data
      }

      async function saveProfile(sessionId, name) {
        const data = await postProfiles({ action: 'save', name, ...(sessionId ? { sessionId } : {}) })
        emit()
        // Force the refresh: the poll may already be in flight with the old list.
        await load(sessionId, true, false).catch(() => {})
        return data
      }

      async function applyProfile(sessionId, id) {
        const data = await postProfiles({ action: 'apply', id, ...(sessionId ? { sessionId } : {}) })
        if (sessionId && data.executorSelection) {
          // Keep DSH's native session model in step with the paired Executor.
          await trySyncSessionModel(ctx, sessionId, data.executorSelection).catch(() => {})
        }
        emit()
        await load(sessionId, true, true).catch(() => {})
        return data
      }

      async function deleteProfile(sessionId, id) {
        const data = await postProfiles({ action: 'delete', id })
        emit()
        await load(sessionId, true, false).catch(() => {})
        return data
      }

      async function update(sessionId, payload) {
        const res = await postSelect({ ...payload, ...(sessionId ? { sessionId } : {}) })
        const key = sessionId ?? '__global__'
        const prev = bySession.get(key)
        if (prev !== undefined) {
          rememberSession(key, {
            ...prev,
            selection: res.selection,
            selectionScope: res.selectionScope,
            globalSelection: res.globalSelection,
            executorSelection: res.executorSelection,
            executorScope: res.executorScope,
            globalExecutorSelection: res.globalExecutorSelection,
            requireReview: res.requireReview,
            autoStallIntervention: res.autoStallIntervention,
            ...(res.roleEfforts === undefined ? {} : { roleEfforts: res.roleEfforts }),
          })
        }
        if (payload.role === 'executor' && payload.provider && payload.model && sessionId) {
          await trySyncSessionModel(ctx, sessionId, {
            provider: payload.provider,
            model: payload.model,
            reasoningEffort: payload.reasoningEffort,
          })
        }
        emit()
        await load(sessionId, false, false).catch(() => {})
        return res
      }

      function openDialog(sessionId, triggerEl = null, initialTab = 'orchestrator') {
        dialogSessionId = sessionId
        dialogTab = initialTab === 'executor' ? 'executor' : 'orchestrator'
        dialogOpen = true
        dialogReturnFocus = triggerEl
        void load(sessionId, false, true).catch(() => {})
        emit()
      }

      function closeDialog() {
        dialogOpen = false
        const target = dialogReturnFocus
        dialogReturnFocus = null
        emit()
        if (target && typeof target.focus === 'function') {
          try { target.focus() } catch {}
        }
      }

      function dismissDock(updatedAt) {
        dismissedAt = updatedAt ?? Date.now()
        emit()
      }

      return {
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        registerDialogHost(id) {
          if (!dialogHosts.includes(id)) dialogHosts.push(id)
          return () => {
            const idx = dialogHosts.indexOf(id)
            if (idx >= 0) dialogHosts.splice(idx, 1)
          }
        },
        isPrimaryDialogHost(id) {
          return dialogHosts[0] === id
        },
        sessionStatus,
        retainEvents,
        retainPoll,
        load,
        update,
        runAction,
        saveProfile,
        applyProfile,
        deleteProfile,
        openDialog,
        closeDialog,
        getDialog: () => ({ open: dialogOpen, sessionId: dialogSessionId, initialTab: dialogTab }),
        getDismissedAt: () => dismissedAt,
        dismissDock,
        ensureStyle,
        emit,
        sidebarReady: () => sidebarReady,
        markSidebarReady,
        openOrchestration,
        toggleOrchestration,
        canToggleOrchestration,
        resolveSessionId,
        noteSession,
        setShortcutMode,
        shortcutAria,
      }
    }

    function useOrchestratorSession(store, ctx, sessionId) {
      const [, setTick] = useState(0)
      useEffect(() => store.subscribe(() => setTick(n => n + 1)), [store])

      useEffect(() => {
        let stopSessions
        try {
          const sessions = ctx.get?.('sessions')
          if (sessions?.list?.subscribe) {
            let lastKey = ''
            stopSessions = sessions.list.subscribe(() => {
              const s = sessionId ? sessions.list.getSnapshot()?.byId?.[sessionId] : undefined
              const nextKey = `${s?.projectionValues?.agentPreset ?? ''}|${s?.blank ?? ''}`
              if (nextKey !== lastKey) {
                lastKey = nextKey
                store.emit()
                void store.load(sessionId, false, false).catch(() => {})
              }
            })
          }
        } catch {}
        return () => { stopSessions?.() }
      }, [ctx, store, sessionId])

      useEffect(() => {
        void store.load(sessionId, false, true).catch(() => {})
      }, [store, sessionId])

      const state = store.sessionStatus(sessionId)
      const isRunning = state?.live?.status === 'running'

      useEffect(() => {
        if (!state.active) return
        return store.retainEvents(sessionId)
      }, [store, sessionId, state.active])

      useEffect(() => {
        if (!state.active) return
        return store.retainPoll(sessionId, isRunning)
      }, [store, sessionId, state.active, isRunning])

      // Re-render when the host shortcut catalog changes (e.g. a rebinding),
      // so the entry button's aria-keyshortcuts tracks the effective binding.
      useEffect(() => {
        let off
        try {
          const catalog = serviceOf(ctx, 'shortcuts')?.catalog
          if (typeof catalog?.subscribe === 'function') off = catalog.subscribe(() => setTick(n => n + 1))
        } catch {}
        return () => {
          try {
            if (typeof off === 'function') off()
          } catch {}
        }
      }, [ctx])

      store.noteSession(state.isSubagent === true ? undefined : sessionId, state.active === true)
      return state
    }
