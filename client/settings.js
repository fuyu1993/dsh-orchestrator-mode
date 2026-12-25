    function OrchestratorDialogHost({ store, ctx, hostId }) {
      const [, setTick] = useState(0)
      useEffect(() => store.subscribe(() => setTick(n => n + 1)), [store])
      useEffect(() => store.registerDialogHost(hostId), [store, hostId])
      const { open, sessionId, initialTab } = store.getDialog()
      const state = useOrchestratorSession(store, ctx, sessionId)

      const [roleTab, setRoleTab] = useState('orchestrator')
      // Arrow-key switching needs the live tab value; the dialog's key handler
      // is registered once per open, so it reads a ref instead of a stale closure.
      const roleTabRef = useRef('orchestrator')
      roleTabRef.current = roleTab
      const [query, setQuery] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [alsoDefault, setAlsoDefault] = useState(false)
      const [roleEffortsOpen, setRoleEffortsOpen] = useState(false)
      const [advancedOpen, setAdvancedOpen] = useState(false)
      const [selectedProfile, setSelectedProfile] = useState('')
      const [profileName, setProfileName] = useState('')
      const [profileError, setProfileError] = useState(undefined)
      const [recoveryDismissing, setRecoveryDismissing] = useState(false)
      const [advancedDraft, setAdvancedDraft] = useState({})
      // Mirrors `advancedDraft` synchronously: blur/Enter can fire before React
      // has re-rendered the field, and the commit must see the typed value.
      const advancedDraftRef = useRef({})
      const searchRef = useRef(null)
      const orchTabRef = useRef(null)
      const execTabRef = useRef(null)
      const dialogRef = useRef(null)

      const isPrimary = store.isPrimaryDialogHost(hostId)
      const activeOpen = open && isPrimary

      useEffect(() => {
        if (!activeOpen) return
        setRoleTab(initialTab ?? 'orchestrator')
        setError(undefined)
        setQuery('')
        setAlsoDefault(false)
        setRoleEffortsOpen(false)
        setAdvancedOpen(false)
        advancedDraftRef.current = {}
        setAdvancedDraft({})
        setSelectedProfile('')
        setProfileName('')
        setProfileError(undefined)
        void store.load(sessionId, false, true).catch((cause) => {
          setError(cause instanceof Error ? cause.message : String(cause))
        })
        const timer = window.setTimeout(() => {
          searchRef.current?.focus()
        }, 0)
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            store.closeDialog()
            return
          }
          // Arrow-key tab switching only applies when a tab button itself has focus,
          // so Left/Right continues to move the text cursor inside inputs.
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            const target = event.target
            const tag = typeof target?.tagName === 'string' ? target.tagName.toUpperCase() : ''
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true) {
              return
            }
            if (target?.getAttribute?.('role') !== 'tab') return
            event.preventDefault()
            const nextTab = roleTabRef.current === 'orchestrator' ? 'executor' : 'orchestrator'
            setRoleTab(nextTab)
            const nextEl = nextTab === 'orchestrator' ? orchTabRef.current : execTabRef.current
            nextEl?.focus?.()
            return
          }
          // Keep Tab inside the modal: the overlay is not a native <dialog>, so
          // without this the focus ring walks into the page behind it.
          if (event.key === 'Tab') {
            const container = dialogRef.current
            if (container === null || typeof container?.querySelectorAll !== 'function') return
            const focusable = [...container.querySelectorAll(FOCUSABLE_SELECTOR)]
              .filter(element => element !== null && element.disabled !== true && typeof element.focus === 'function')
            if (focusable.length === 0) return
            const first = focusable[0]
            const last = focusable[focusable.length - 1]
            const active = typeof document === 'undefined' ? undefined : document.activeElement
            const current = active ?? event.target
            const inside = focusable.includes(current)
            if (event.shiftKey === true) {
              if (!inside || current === first) {
                event.preventDefault()
                last.focus()
              }
              return
            }
            if (!inside || current === last) {
              event.preventDefault()
              first.focus()
            }
          }
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.clearTimeout(timer)
          window.removeEventListener('keydown', onKey)
        }
      }, [activeOpen, initialTab, sessionId, store])

      // A blank conversation is still *one* conversation: its pick must not
      // rewrite the global default, or switching models in a fresh chat would
      // retroactively change the model every other chat is using. Promoting to
      // the global default stays an explicit opt-in via the checkbox.
      const scope = 'session'
      const orchSelection = state.selection
      const execSelection = state.executorSelection ?? state.sessionModel
      const activeCurrent = roleTab === 'executor' ? execSelection : orchSelection
      const providers = state.providers ?? []

      const orchName = resolveModelLabel(providers, orchSelection) ?? copy.noneShort
      const execName = resolveModelLabel(providers, execSelection) ?? copy.execCurrentActive

      const sameModel = orchSelection && execSelection
        && orchSelection.provider === execSelection.provider
        && orchSelection.model === execSelection.model

      const normalizedQuery = query.trim().toLowerCase()
      const filteredProviders = useMemo(() => {
        if (!normalizedQuery) return providers
        return providers.map((p) => {
          const pName = (p.name ?? p.provider ?? '').toLowerCase()
          const pMatch = pName.includes(normalizedQuery) || p.provider.toLowerCase().includes(normalizedQuery)
          const models = (p.models ?? []).filter((m) =>
            pMatch
            || (m.name ?? '').toLowerCase().includes(normalizedQuery)
            || (m.model ?? '').toLowerCase().includes(normalizedQuery),
          )
          return { ...p, models }
        }).filter(p => p.models.length > 0 || p.error !== undefined)
      }, [providers, normalizedQuery])

      if (!activeOpen) return null

      const applyPatch = async (patch) => {
        setBusy(true)
        setError(undefined)
        try {
          await store.update(sessionId, {
            ...patch,
            scope,
            ...(scope === 'session' && alsoDefault ? { alsoSetDefault: true } : {}),
          })
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy(false)
        }
      }

      const pickModel = async (providerId, modelObj, effort) => {
        const chosenEffort = effort
          ?? (activeCurrent && activeCurrent.provider === providerId && activeCurrent.model === modelObj.model
            ? activeCurrent.reasoningEffort
            : modelObj.defaultEffort)
        await applyPatch({
          role: roleTab,
          provider: providerId,
          model: modelObj.model,
          ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
        })
      }

      const pickClear = async () => {
        await applyPatch({ role: roleTab, clear: true })
        if (roleTab === 'orchestrator') store.closeDialog()
      }

      // Stage-level efforts are offered against the Orchestrator model's own
      // effort list; a model without efforts simply shows the inherit option.
      const orchEffortIds = (() => {
        const sel = orchSelection
        if (sel === null || sel === undefined) return []
        for (const provider of state.providers ?? []) {
          if (provider.provider !== sel.provider) continue
          const hit = (provider.models ?? []).find(model => model.model === sel.model)
          if (hit !== undefined) return Array.isArray(hit.efforts) ? hit.efforts : []
        }
        return []
      })()
      const currentRoleEfforts = state.roleEfforts !== null && typeof state.roleEfforts === 'object'
        ? state.roleEfforts
        : {}
      const applyRoleEffort = async (role, value) => {
        const next = { ...currentRoleEfforts }
        if (value === '') delete next[role]
        else next[role] = value
        await applyPatch({ roleEfforts: next })
      }

      const profiles = Array.isArray(state.profiles) ? state.profiles : []
      const runProfileAction = async (action) => {
        try {
          await action()
          setProfileError(undefined)
        } catch (cause) {
          setProfileError(cause instanceof Error ? cause.message : String(cause))
        }
      }
      const saveCurrentProfile = () => runProfileAction(async () => {
        const name = profileName.trim()
        if (name.length === 0) {
          setProfileError(copy.profileNamePlaceholder)
          return
        }
        await store.saveProfile(sessionId, name)
        setProfileName('')
      })
      const applySelectedProfile = () => runProfileAction(async () => {
        if (selectedProfile.length === 0) return
        await store.applyProfile(sessionId, selectedProfile)
      })
      const deleteSelectedProfile = () => runProfileAction(async () => {
        if (selectedProfile.length === 0) return
        await store.deleteProfile(sessionId, selectedProfile)
        setSelectedProfile('')
      })

      // Advanced overrides merge over the effective values; an emptied field
      // clears its override and falls back to the preset/session value.
      const advancedValues = state.advanced !== null && typeof state.advanced === 'object' ? state.advanced : {}
      const applyAdvanced = async (key, value) => {
        const next = { ...advancedValues }
        if (value === '' || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) delete next[key]
        else next[key] = value
        await applyPatch({ advanced: next })
      }

      // Numeric overrides are edited as a local draft and committed on blur/Enter:
      // posting every keystroke made multi-digit values impossible to type.
      const advancedInputValue = (key) => {
        if (advancedDraft[key] !== undefined) return advancedDraft[key]
        return typeof advancedValues[key] === 'number' ? advancedValues[key] : ''
      }
      const commitAdvancedNumber = async (key) => {
        const raw = advancedDraftRef.current[key]
        if (raw === undefined) return
        const nextDraft = { ...advancedDraftRef.current }
        delete nextDraft[key]
        advancedDraftRef.current = nextDraft
        setAdvancedDraft(nextDraft)
        if (String(raw).trim() === '') {
          if (key === 'maxTokensPerTask' || key === 'maxCostPerTask') await applyAdvanced(key, null)
          return
        }
        const value = Number(raw)
        const bounds = ADVANCED_INPUT_BOUNDS[key]
        if (raw === '' || !Number.isFinite(value)
          || (!ADVANCED_DECIMAL_KEYS.has(key) && !Number.isInteger(value))
          || value < bounds[0] || value > bounds[1]) {
          return
        }
        await applyAdvanced(key, value)
      }

      const dismissRecoveryNotice = async () => {
        setRecoveryDismissing(true)
        try {
          await fetch('/api/orchestrator-mode/select', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ acknowledgeRecoveryNotice: true }),
          })
        } catch {}
        setRecoveryDismissing(false)
        await store.load(sessionId, true, false).catch(() => {})
      }

      const spendLine = formatSpend(state.usage)

      return ReactDOM.createPortal(
        h('div', {
          className: 'dsh-orch-overlay',
          role: 'presentation',
          onMouseDown: (e) => {
            if (e.target === e.currentTarget) store.closeDialog()
          },
        }, h('div', {
          className: 'dsh-orch-dialog',
          role: 'dialog',
          ref: dialogRef,
          'aria-modal': 'true',
          'aria-label': copy.title,
          tabIndex: -1,
        }, [
          h('div', { className: 'dsh-orch-head', key: 'head' }, [
            h('div', { key: 'copy' }, [
              h('h2', { key: 't' }, copy.title),
              h('p', { key: 'd' }, copy.subtitle),
            ]),
            h('button', {
              key: 'x',
              type: 'button',
              className: 'dsh-orch-close',
              'aria-label': copy.close,
              onClick: () => store.closeDialog(),
            }, '×'),
          ]),
          state.recoveryNotice !== undefined && state.recoveryNotice !== null
            ? h('div', { className: 'dsh-orch-warn', key: 'recoveryNotice', role: 'status' }, [
                h('strong', { key: 'title' }, copy.recoveryNoticeTitle),
                h('div', { key: 'message' }, state.recoveryNotice.message ?? ''),
                h('button', {
                  key: 'dismiss',
                  type: 'button',
                  className: 'dsh-orch-mini',
                  disabled: recoveryDismissing,
                  onClick: () => void dismissRecoveryNotice(),
                }, copy.recoveryNoticeDismiss),
              ])
            : null,
          // v0.7.1 #19: saved pairings apply to this chat only.
          h('div', { className: 'dsh-orch-profiles', key: 'profiles' }, [
            h('select', {
              key: 'pick',
              className: 'dsh-orch-profile-select',
              'aria-label': copy.profileNone,
              value: selectedProfile,
              disabled: busy,
              onChange: (e) => setSelectedProfile(e.target.value),
            }, [
              h('option', { key: '', value: '' }, copy.profileNone),
              ...profiles.map(profile => h('option', { key: profile.id, value: profile.id }, profile.name)),
            ]),
            h('button', {
              key: 'apply',
              type: 'button',
              className: 'dsh-orch-mini',
              disabled: busy || selectedProfile.length === 0,
              onClick: () => void applySelectedProfile(),
            }, copy.profileApply),
            h('input', {
              key: 'name',
              type: 'text',
              className: 'dsh-orch-profile-name',
              placeholder: copy.profileNamePlaceholder,
              'aria-label': copy.profileNamePlaceholder,
              value: profileName,
              maxLength: 60,
              disabled: busy,
              onChange: (e) => setProfileName(e.target.value),
            }),
            h('button', {
              key: 'save',
              type: 'button',
              className: 'dsh-orch-mini',
              disabled: busy,
              onClick: () => void saveCurrentProfile(),
            }, copy.profileSave),
            selectedProfile.length > 0
              ? h('button', {
                  key: 'del',
                  type: 'button',
                  className: 'dsh-orch-mini',
                  disabled: busy,
                  onClick: () => void deleteSelectedProfile(),
                }, copy.profileDelete)
              : null,
            profileError === undefined
              ? null
              : h('span', { key: 'err', className: 'dsh-orch-hint' }, profileError),
            h('span', { key: 'hint', className: 'dsh-orch-hint' }, copy.profilesHint),
          ]),
          h('div', { className: 'dsh-orch-tabs', role: 'tablist', key: 'tabs' }, [
            h('button', {
              key: 'orch',
              ref: orchTabRef,
              type: 'button',
              role: 'tab',
              className: 'dsh-orch-tab',
              'aria-selected': roleTab === 'orchestrator',
              onClick: () => setRoleTab('orchestrator'),
            }, [
              h('div', { className: 'dsh-orch-tab-title', key: 't' }, [
                h('span', { key: 'n' }, `1 · ${copy.tabOrch}`),
                h('span', { className: 'dsh-orch-tab-val', key: 'v' }, orchName),
              ]),
              h('div', { className: 'dsh-orch-tab-sub', key: 's' }, copy.tabOrchHint),
            ]),
            h('button', {
              key: 'exec',
              ref: execTabRef,
              type: 'button',
              role: 'tab',
              className: 'dsh-orch-tab',
              'aria-selected': roleTab === 'executor',
              onClick: () => setRoleTab('executor'),
            }, [
              h('div', { className: 'dsh-orch-tab-title', key: 't' }, [
                h('span', { key: 'n' }, `2 · ${copy.tabExec}`),
                h('span', { className: 'dsh-orch-tab-val', key: 'v' }, execName),
              ]),
              h('div', { className: 'dsh-orch-tab-sub', key: 's' }, copy.tabExecHint),
            ]),
          ]),
          h('div', { className: 'dsh-orch-controls', key: 'controls' }, [
            h('div', { className: 'dsh-orch-scope', key: 'scope' }, [
              h('span', { key: 'lbl' }, copy.scopeDuring),
              h('label', { className: 'dsh-orch-checklabel', key: 'def' }, [
                h('input', {
                  key: 'cb',
                  type: 'checkbox',
                  checked: alsoDefault,
                  onChange: (e) => setAlsoDefault(e.target.checked),
                }),
                h('span', { key: 'txt' }, copy.alsoDefault),
              ]),
            ]),
            h('div', { className: 'dsh-orch-toggles', key: 'toggles' }, [
              h('label', { className: 'dsh-orch-checklabel', key: 'rev', title: copy.requireReviewHint }, [
                h('input', {
                  key: 'cb',
                  type: 'checkbox',
                  checked: state.requireReview !== false,
                  disabled: busy,
                  onChange: (e) => void applyPatch({ requireReview: e.target.checked }),
                }),
                h('span', { key: 'txt' }, copy.requireReviewLabel),
              ]),
              h('label', { className: 'dsh-orch-checklabel', key: 'stall', title: copy.autoStallHint }, [
                h('input', {
                  key: 'cb',
                  type: 'checkbox',
                  checked: state.autoStallIntervention !== false,
                  disabled: busy,
                  onChange: (e) => void applyPatch({ autoStallIntervention: e.target.checked }),
                }),
                h('span', { key: 'txt' }, copy.autoStallLabel),
              ]),
            ]),
            roleTab === 'orchestrator'
              ? h('div', { className: 'dsh-orch-roles', key: 'roles' }, [
                  h('button', {
                    key: 'toggle',
                    type: 'button',
                    className: 'dsh-orch-roles-toggle',
                    'aria-expanded': roleEffortsOpen,
                    onClick: () => setRoleEffortsOpen(!roleEffortsOpen),
                  }, `${roleEffortsOpen ? '▾' : '▸'} ${copy.roleEffortsSection}`),
                  roleEffortsOpen
                    ? h('div', { className: 'dsh-orch-roles-body', key: 'body' }, [
                        h('div', { className: 'dsh-orch-hint', key: 'hint' }, copy.roleEffortsHint),
                        ...ORCH_ROLE_KEYS.map(role => h('label', { className: 'dsh-orch-role-row', key: role }, [
                          h('span', { key: 'n' }, copy.roleLabels[role]),
                          h('select', {
                            key: 'sel',
                            className: 'dsh-orch-role-select',
                            disabled: busy || orchEffortIds.length === 0,
                            value: typeof currentRoleEfforts[role] === 'string' ? currentRoleEfforts[role] : '',
                            onChange: (e) => void applyRoleEffort(role, e.target.value),
                          }, [
                            h('option', { key: '', value: '' }, copy.inheritEffort),
                            ...orchEffortIds.map(id => h('option', { key: id, value: id }, id)),
                          ]),
                        ])),
                      ])
                    : null,
                ])
              : null,
            h('div', { className: 'dsh-orch-roles', key: 'advanced' }, [
              h('button', {
                key: 'toggle',
                type: 'button',
                className: 'dsh-orch-roles-toggle',
                'aria-expanded': advancedOpen,
                onClick: () => setAdvancedOpen(!advancedOpen),
              }, `${advancedOpen ? '▾' : '▸'} ${copy.advancedSection}`),
              advancedOpen
                ? h('div', { className: 'dsh-orch-roles-body', key: 'body' }, [
                    h('div', { className: 'dsh-orch-hint', key: 'hint' }, copy.advancedHint),
                    ...Object.keys(ADVANCED_INPUT_BOUNDS).map(key => (
                      h('label', { className: 'dsh-orch-role-row', key }, [
                        h('span', { key: 'n' }, copy.advancedLabels[key]),
                        h('input', {
                          key: 'i',
                          type: 'number',
                          className: 'dsh-orch-profile-name',
                          disabled: busy,
                          min: ADVANCED_INPUT_BOUNDS[key][0],
                          max: ADVANCED_INPUT_BOUNDS[key][1],
                          step: ADVANCED_DECIMAL_KEYS.has(key) ? 0.01 : 1,
                          value: advancedInputValue(key),
                          onChange: (e) => {
                            advancedDraftRef.current = { ...advancedDraftRef.current, [key]: e.target.value }
                            setAdvancedDraft(advancedDraftRef.current)
                          },
                          onBlur: () => void commitAdvancedNumber(key),
                          onKeyDown: (event) => {
                            if (event?.key === 'Enter') {
                              event.preventDefault?.()
                              void commitAdvancedNumber(key)
                            }
                          },
                        }),
                      ])
                    )),
                    h('label', { className: 'dsh-orch-role-row', key: 'reviewThread' }, [
                      h('span', { key: 'n' }, copy.advancedLabels.reviewThread),
                      h('select', {
                        key: 's',
                        className: 'dsh-orch-role-select',
                        disabled: busy,
                        value: typeof advancedValues.reviewThread === 'string' ? advancedValues.reviewThread : 'auto',
                        onChange: (e) => void applyAdvanced('reviewThread', e.target.value),
                      }, Object.entries(copy.advancedThreadOptions).map(([value, label]) => (
                        h('option', { key: value, value }, label)
                      ))),
                    ]),
                    h('label', { className: 'dsh-orch-checklabel', key: 'incremental' }, [
                      h('input', {
                        key: 'cb',
                        type: 'checkbox',
                        disabled: busy,
                        checked: advancedValues.incrementalReview !== false,
                        onChange: (e) => void applyAdvanced('incrementalReview', e.target.checked),
                      }),
                      h('span', { key: 'txt' }, copy.advancedLabels.incrementalReview),
                    ]),
                    h('label', { className: 'dsh-orch-role-row', key: 'budgetAction' }, [
                      h('span', { key: 'n' }, copy.advancedLabels.budgetAction),
                      h('select', {
                        key: 's',
                        className: 'dsh-orch-role-select',
                        disabled: busy,
                        value: typeof advancedValues.budgetAction === 'string' ? advancedValues.budgetAction : 'downgrade',
                        onChange: (e) => void applyAdvanced('budgetAction', e.target.value),
                      }, Object.entries(copy.budgetActionOptions).map(([value, label]) => (
                        h('option', { key: value, value }, label)
                      ))),
                    ]),
                  ])
                : null,
            ]),
            roleTab === 'executor' ? h('div', { className: 'dsh-orch-hint', key: 'execnote' }, copy.execFollowNote) : null,
            sameModel ? h('div', { className: 'dsh-orch-warn', key: 'same' }, copy.sameModelHint) : null,
            spendLine ? h('div', { className: 'dsh-orch-spend', key: 'spend' }, `${copy.spendLabel}: ${spendLine}`) : null,
          ]),
          h('div', { className: 'dsh-orch-search-wrap', key: 'search' },
            h('input', {
              ref: searchRef,
              type: 'search',
              className: 'dsh-orch-search',
              placeholder: copy.searchPlaceholder,
              'aria-label': copy.searchPlaceholder,
              value: query,
              onChange: (e) => setQuery(e.target.value),
            }),
          ),
          error === undefined ? null : h('div', { className: 'dsh-orch-error', key: 'err' }, `${copy.error}: ${error}`),
          h('div', { className: 'dsh-orch-list', key: 'list' }, [
            h('button', {
              key: '__clear__',
              type: 'button',
              className: 'dsh-orch-row',
              'aria-current': roleTab === 'orchestrator' ? orchSelection === null : state.executorSelection === null,
              disabled: busy,
              onClick: () => void pickClear(),
            }, [
              h('div', { className: 'dsh-orch-row-main', key: 'm' }, [
                h('span', { className: 'dsh-orch-row-name', key: 'n' },
                  roleTab === 'executor' ? copy.execResetRow : copy.noneRow),
                h('span', { className: 'dsh-orch-id', key: 'd' },
                  roleTab === 'executor' ? copy.execResetDesc : copy.noneDesc),
              ]),
              (roleTab === 'orchestrator' ? orchSelection === null : state.executorSelection === null)
                ? h('span', { className: 'dsh-orch-check', key: 'c' }, '✓')
                : null,
            ]),
            !state.ready
              ? h('div', { className: 'dsh-orch-status', key: 'loading' }, copy.loading)
              : providers.length === 0
                ? h('div', { className: 'dsh-orch-status', key: 'empty' }, copy.empty)
                : filteredProviders.length === 0
                  ? h('div', { className: 'dsh-orch-status', key: 'nomatch' }, copy.noMatch)
                  : filteredProviders.map(provider =>
                    h('div', { className: 'dsh-orch-group', key: provider.provider }, [
                      h('h3', { key: 'h' }, provider.name ?? provider.provider),
                      provider.error === undefined ? null : h('div', { className: 'dsh-orch-status', key: 'pe' }, provider.error),
                      ...(provider.models ?? []).map((model) => {
                        const selected = activeCurrent !== null && activeCurrent !== undefined
                          && activeCurrent.provider === provider.provider && activeCurrent.model === model.model
                        const ctxLabel = formatContext(model.contextWindow)
                        const efforts = model.efforts ?? []
                        return h(React.Fragment, { key: `${roleTab}:${provider.provider}/${model.model}` }, [
                          h('button', {
                            key: 'row',
                            type: 'button',
                            className: 'dsh-orch-row',
                            'aria-current': selected,
                            disabled: busy,
                            onClick: () => void pickModel(provider.provider, model),
                          }, [
                            h('div', { className: 'dsh-orch-row-main', key: 'm' }, [
                              h('div', { className: 'dsh-orch-row-top', key: 'top' }, [
                                h('span', { className: 'dsh-orch-row-name', key: 'n' }, model.name ?? model.model),
                                ctxLabel ? h('span', { className: 'dsh-orch-badge', key: 'ctx' }, ctxLabel) : null,
                                roleTab === 'orchestrator' && typeof model.contextWindow === 'number' && model.contextWindow >= 500_000
                                  ? h('span', { className: 'dsh-orch-badge', 'data-warn': true, key: 'lctx' }, copy.largeCtxBadge)
                                  : null,
                                model.supportsImages ? h('span', { className: 'dsh-orch-badge', key: 'vis' }, copy.visionBadge) : null,
                              ]),
                              h('span', { className: 'dsh-orch-id', key: 'id' }, `${provider.provider} / ${model.model}`),
                            ]),
                            selected ? h('span', { className: 'dsh-orch-check', key: 'c' }, '✓') : null,
                          ]),
                          selected && efforts.length > 0
                            ? h('div', { className: 'dsh-orch-efforts', key: 'eff' }, [
                                h('span', { className: 'dsh-orch-efforts-lbl', key: 'el' }, `${copy.effortLabel}:`),
                                ...efforts.map((eff) => {
                                  const activeEff = (activeCurrent?.reasoningEffort ?? model.defaultEffort) === eff
                                  return h('button', {
                                    key: eff,
                                    type: 'button',
                                    className: 'dsh-orch-effort-btn',
                                    'aria-pressed': activeEff,
                                    disabled: busy,
                                    onClick: () => void pickModel(provider.provider, model, eff),
                                  }, eff)
                                }),
                              ])
                            : null,
                        ])
                      }),
                    ]),
                  ),
          ]),
          h('div', { className: 'dsh-orch-foot', key: 'foot' }, [
            store.sidebarReady() && state.active
              ? h('button', {
                  key: 'panel',
                  type: 'button',
                  className: 'dsh-orch-btn',
                  'aria-label': copy.openPanel,
                  style: { marginRight: 'auto' },
                  onClick: () => {
                    store.openOrchestration(sessionId)
                    store.closeDialog()
                  },
                }, copy.openPanel)
              : null,
            h('button', {
              key: 'refresh',
              type: 'button',
              className: 'dsh-orch-btn',
              'aria-label': copy.refresh,
              disabled: busy,
              onClick: () => void store.load(sessionId, true, true).catch(e => setError(e instanceof Error ? e.message : String(e))),
            }, copy.refresh),
            h('button', {
              key: 'done',
              type: 'button',
              className: 'dsh-orch-btn',
              'aria-label': copy.close,
              onClick: () => store.closeDialog(),
            }, copy.close),
          ]),
        ])),
        document.body,
      )
    }

    function runningLabelForKind(kind) {
      if (kind === 'plan') return copy.phasePlan
      if (kind === 'decide') return copy.phaseDecide
      if (kind === 'stall') return copy.phaseStall
      return copy.phaseReview
    }

    function OrchestratorPill({ store, ctx, sessionId, placement }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      const btnRef = useRef(null)
      const [now, setNow] = useState(() => Date.now())

      const live = state?.live
      const running = live?.status === 'running'
      useEffect(() => {
        if (!running) return
        const id = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(id)
      }, [running])

      if (!state.active) return null
      if (placement === 'hero' && !state.isBlank) return null
      if (placement === 'header' && state.isBlank) return null

      const orchLabel = resolveModelLabel(state.providers, state.selection)
      const execLabel = resolveModelLabel(state.providers, state.executorSelection ?? state.sessionModel)
      const effort = state.selection?.reasoningEffort
      const elapsedSec = running && typeof live.startedAt === 'number'
        ? Math.max(0, Math.floor((now - live.startedAt) / 1000))
        : 0

      let textLabel
      if (running) {
        const prefix = runningLabelForKind(live.kind)
        textLabel = elapsedSec >= 2 ? `${prefix} · ${elapsedSec}s` : prefix
      } else if (orchLabel === undefined) {
        textLabel = copy.pickOrch
      } else {
        textLabel = `${copy.seat} · ${orchLabel}${effort ? ` (${effort})` : ''}`
      }

      return h('button', {
        ref: btnRef,
        type: 'button',
        className: 'dsh-orch-pill',
        'data-empty': orchLabel === undefined && !running,
        'data-running': running,
        title: copy.title,
        onClick: () => store.openDialog(sessionId, btnRef.current, 'orchestrator'),
      },
      running ? h('span', { className: 'dsh-orch-dot', 'aria-hidden': true }) : h(OrchestratorGlyph),
      h('span', { className: 'dsh-orch-pill-name' }, textLabel),
      !running && execLabel && placement === 'hero'
        ? h('span', { className: 'dsh-orch-pill-tag' }, `${copy.execSeat}: ${execLabel}`)
        : null)
    }

    /** Native-styled "Orchestrator" row inside the composer's bottom-right model menu. */
    function OrchestratorModelMenuOption({ store, ctx, sessionId, locked, dismiss }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      if (!state.active) return null

      const modelName = resolveModelLabel(state.providers, state.selection)
      const effort = state.selection?.reasoningEffort
      const valueText = modelName === undefined
        ? copy.pickOrch
        : effort
          ? `${modelName} · ${effort}`
          : modelName

      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'dsh-orch-menu-cell',
        disabled: locked === true,
        onClick: () => {
          dismiss?.()
          store.openDialog(sessionId, null, 'orchestrator')
        },
      }, [
        h('span', { className: 'dsh-orch-menu-label', key: 'l' }, copy.seat),
        h('span', { className: 'dsh-orch-menu-val', key: 'v' }, valueText),
        h(ChevronRight, { className: 'dsh-orch-menu-chev', key: 'c' }),
      ])
    }
