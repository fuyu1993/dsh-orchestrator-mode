import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// v1.0.0 #22: accessibility (ARIA, keyboard) and the panel toggle shortcut.
// The harness renders the real client.js with a small stateful hook runtime so
// selection state and refs survive re-renders.
const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const ORCH_TAB_ID = '@fuyu1993/dsh-orchestrator-mode/orchestration'
const ORCH_TAB_KIND = 'orchestrator-mode/orchestration'
const SHORTCUT_ID = 'orchestrator-mode.toggle'

function createReactApi(runEffects) {
  const slots = []
  let cursor = 0
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(init) {
      const index = cursor++
      if (slots[index] === undefined) slots[index] = { value: typeof init === 'function' ? init() : init }
      const slot = slots[index]
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useEffect(fn) { if (runEffects) fn() },
    useMemo: (fn) => fn(),
    useRef(init) {
      const index = cursor++
      if (slots[index] === undefined) slots[index] = { current: init }
      return slots[index]
    },
  }
  return { react, begin() { cursor = 0 } }
}

function createClientHarness(options = {}) {
  let registered
  const windowListeners = new Map()
  const win = {
    __ModuleLoader__: { load(mod) { registered = mod } },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set())
      windowListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn)
    },
  }
  globalThis.window = win
  globalThis.document = {
    visibilityState: 'visible',
    body: {},
    head: { appendChild: () => {} },
    createElement: () => ({ setAttribute: () => {}, textContent: '', remove: () => {} }),
  }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
  globalThis.fetch = options.fetch ?? (async () => ({ ok: true, status: 200, json: async () => ({}) }))

  vm.runInThisContext(clientSource, { filename: 'client.js' })
  assert.ok(registered && registered.id === '@fuyu1993/dsh-orchestrator-mode')

  const reactApi = createReactApi(options.runEffects === true)
  const refLog = []
  const plugin = registered.factory((id) => {
    if (id === 'react') return reactApi.react
    if (id === 'react-dom') return { createPortal: node => node }
    throw new Error(`Unexpected require: ${id}`)
  })

  const slotRegistrations = []
  const disposers = []
  const injectCallbacks = []
  let shortcutsValue = options.shortcuts
  const sessionsById = options.sessionsById ?? {}

  function makeScope() {
    return {
      get(name) { return name === 'shortcuts' ? shortcutsValue : ctx.get(name) },
      effect(fn, label) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push({ label, dispose })
        return dispose
      },
    }
  }

  const ctx = {
    slots: {
      inject(_name, factory) { return factory() },
      register(opts, component) {
        slotRegistrations.push({ opts, component })
        return () => {}
      },
    },
    effect(fn, label) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push({ label, dispose })
      return dispose
    },
    inject(deps, fn) {
      if (!Array.isArray(deps)) return
      if (deps.includes('shortcuts')) injectCallbacks.push(fn)
      else if (deps.includes('commandUi') && options.commandUi !== undefined) fn(makeScope())
    },
    get(service) {
      if (service === 'shortcuts') return shortcutsValue
      if (service === 'sidebarRight') return options.sidebarRight
      if (service === 'sidebarRightTabs') return options.sidebarRightTabs ?? { register: () => () => {} }
      if (service === 'sessions') {
        return {
          list: { getSnapshot: () => ({ byId: sessionsById }), subscribe: () => () => {} },
          subagentAddress: () => undefined,
        }
      }
      if (service === 'commandUi') return options.commandUi
      return undefined
    },
  }
  plugin.apply(ctx)

  const harness = {
    win,
    ctx,
    refLog,
    slotRegistrations,
    slot(name, key) {
      return slotRegistrations.find(item => item.opts.name === name && (key === undefined || item.opts.key === key))
    },
    renderPreview(snapshot, previewOptions = {}) {
      const body = harness.slot('sidebar.right.pane.tab')
      assert.ok(body, 'the orchestration page is registered')
      reactApi.begin()
      return renderTree(body.component.preview(snapshot, previewOptions), reactApi, refLog)
    },
    renderSlot(name, props) {
      const entry = harness.slot(name)
      assert.ok(entry, `slot ${name} is registered`)
      reactApi.begin()
      return renderTree(entry.component(props), reactApi, refLog)
    },
    keydownListeners() {
      return [...(windowListeners.get('keydown') ?? [])]
    },
    dispatchKey(overrides = {}) {
      const event = {
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        defaultPrevented: false,
        isComposing: false,
        key: '',
        code: '',
        target: null,
        preventDefault() { event.defaultPrevented = true },
        ...overrides,
      }
      for (const fn of harness.keydownListeners()) fn(event)
      return event
    },
    provideShortcuts(service) {
      shortcutsValue = service
      for (const fn of [...injectCallbacks]) fn(makeScope())
    },
    disposeAll() {
      for (const entry of disposers.splice(0).reverse()) {
        try { entry.dispose() } catch {}
      }
    },
  }
  return harness
}

function renderTree(el, reactApi, refLog) {
  if (el === null || el === undefined || typeof el !== 'object') return el
  if (Array.isArray(el)) return el.map(child => renderTree(child, reactApi, refLog))
  if (el.type === reactApi.react.Fragment) return (el.children ?? []).map(child => renderTree(child, reactApi, refLog))
  if (typeof el.type === 'function') return renderTree(el.type(el.props), reactApi, refLog)
  if (typeof el.props?.ref === 'function') {
    el.props.ref({
      focus() { refLog.push(String(el.props['aria-label'] ?? el.props.className ?? '')) },
    })
  }
  if (Array.isArray(el.children)) return { ...el, children: el.children.map(child => renderTree(child, reactApi, refLog)) }
  return el
}

function collectNodes(el, predicate, out = []) {
  if (el === null || el === undefined || typeof el !== 'object') return out
  if (Array.isArray(el)) {
    for (const child of el) collectNodes(child, predicate, out)
    return out
  }
  if (predicate(el)) out.push(el)
  if (Array.isArray(el.children)) collectNodes(el.children, predicate, out)
  return out
}

function findByClass(el, className) {
  return collectNodes(el, node =>
    typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(className))[0]
}

const treeText = tree => JSON.stringify(tree)
const flushAsync = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve))
}

function createShortcutService(initialAria = 'Alt+O') {
  const commands = new Map()
  const disposed = []
  let catalog = [{ id: SHORTCUT_ID, aria: initialAria }]
  return {
    commands,
    disposed,
    service: {
      runtime: 'desktop',
      platform: 'macos',
      catalog: {
        getSnapshot: () => catalog,
        subscribe: () => () => {},
      },
      register(command) {
        if (commands.has(command.id)) throw new Error(`Duplicate shortcut command: ${command.id}`)
        commands.set(command.id, command)
        return () => {
          disposed.push(command.id)
          commands.delete(command.id)
        }
      },
    },
    setCatalog(next) { catalog = next },
  }
}

function createSidebar({ mounted = 'orch-1', onlyExplicit = false } = {}) {
  const calls = []
  let activeTab
  let expanded = false
  let openTabs = []
  const service = {
    mounted: { getSnapshot: () => mounted },
    active: () => activeTab,
    isExpanded: () => expanded,
    openTabs: { getSnapshot: () => openTabs },
    close(tabId) {
      calls.push(['close', tabId])
      activeTab = undefined
      expanded = false
      openTabs = []
    },
  }
  const open = (sessionId, kind) => {
    calls.push(sessionId === undefined ? ['openTab', kind] : ['openTabIn', sessionId, kind])
    activeTab = { id: 'tab-orch', kind, contentId: ORCH_TAB_ID }
    expanded = true
    openTabs = [{ sessionId: sessionId ?? mounted, tabId: 'tab-orch', kind, contentId: ORCH_TAB_ID }]
  }
  if (!onlyExplicit) service.openTab = (kind) => open(undefined, kind)
  service.openTabIn = (sessionId, kind) => open(sessionId, kind)
  return { calls, service }
}

// ---------------------------------------------------------------------------
// 1. Seats, review trail, findings and panel controls expose accessible names
// ---------------------------------------------------------------------------
{
  const harness = createClientHarness()
  const snapshot = {
    sessionId: 'orch-1',
    active: true,
    turn: 2,
    reviewGate: 'failed',
    seats: [
      {
        role: 'planner', provider: 'mock', model: 'top-tier', name: 'TopTier', reasoningEffort: 'high',
        active: true, calls: 2, inputTokens: 1200, outputTokens: 300, cacheHitRate: 40, cost: { formatted: '$0.02' },
      },
      { role: 'executor', provider: 'mock', model: 'fast-exec', name: 'FastExec', calls: 4, inputTokens: 2000, outputTokens: 500 },
    ],
    plan: { text: '**Goal**\nShip it' },
    todos: [{ content: 'Write tests', status: 'completed' }],
    steps: [{ id: 's1', seat: 'planner', tool: 'orchestrator_plan', brief: 'plan', state: 'DONE' }],
    reviewHistory: [
      {
        round: 1, verdict: 'fail', summary: 'First round failed',
        findings: [{ severity: 'major', file: 'app.js', line: 7, problem: 'Broken add', status: 'new', roundsOpen: 1 }],
        resolvedFindings: [],
      },
      {
        round: 2, verdict: 'pass_with_notes', summary: 'Looks fine now', findings: [],
        resolvedFindings: [{ severity: 'minor', file: 'app.js', line: 9, problem: 'Tidy up', status: 'resolved' }],
      },
    ],
    review: { round: 2, verdict: 'pass_with_notes', summary: 'Looks fine now', findings: [] },
    metrics: { enabled: true, groups: [{ key: 'g', tasks: 1, firstPassRate: 100, avgReviewRounds: 1, cacheHitRate: 50 }] },
  }
  const opened = []
  const tree = harness.renderPreview(snapshot, { onOpenSettings: tab => opened.push(tab), onAction: () => {} })

  const seats = collectNodes(tree, node => node.props?.className === 'dsh-orch-seat')
  assert.equal(seats.length, 2)
  assert.equal(seats[0].props.role, 'button', 'a clickable seat is a button')
  assert.equal(seats[0].props.tabIndex, 0, 'a clickable seat is in the tab order')
  assert.ok(seats[0].props['aria-label'].includes('规划者'), 'seat label names the role')
  assert.ok(seats[0].props['aria-label'].includes('TopTier'), 'seat label names the model')
  assert.ok(seats[0].props['aria-label'].includes('high'), 'seat label includes the effort')
  assert.ok(seats[0].props['aria-label'].includes('运行中'), 'seat label includes the active state')
  assert.ok(seats[0].props['aria-label'].includes('2 次调用'), 'seat label includes the call count')
  assert.ok(seats[0].props['aria-label'].includes('40% 缓存'), 'seat label includes cache usage')
  assert.ok(seats[0].props['aria-label'].includes('$0.02'), 'seat label includes cost')
  assert.ok(seats[1].props['aria-label'].includes('执行者'))
  assert.ok(seats[1].props['aria-label'].includes('FastExec'))

  // Enter and Space both activate the clickable seat.
  let prevented = 0
  seats[0].props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1 } })
  seats[0].props.onKeyDown({ key: ' ', preventDefault: () => { prevented += 1 } })
  assert.deepEqual(opened, ['orchestrator', 'orchestrator'], 'Enter/Space activate the seat')
  assert.equal(prevented, 2)
  seats[0].props.onClick()
  assert.equal(opened.length, 3)

  const trail = findByClass(tree, 'dsh-orch-review-trail')
  assert.equal(trail.props.role, 'group')
  assert.equal(trail.props['aria-label'], '审查轨迹')
  const rounds = collectNodes(tree, node => node.props?.className === 'dsh-orch-review-round')
  assert.equal(rounds.length, 2)
  assert.equal(rounds[0].props.type, 'button', 'a review round is a native button')
  assert.equal(rounds[0].props['aria-pressed'], false)
  assert.equal(rounds[1].props['aria-pressed'], true, 'the newest round is pressed by default')
  assert.equal(rounds[1].props['aria-current'], 'true')
  assert.equal(rounds[0].props['aria-current'], undefined)
  assert.ok(rounds[0].props['aria-label'].includes('第 1 轮'), 'round label includes the round number')
  assert.ok(rounds[0].props['aria-label'].includes('审查未通过'), 'round label includes the verdict')
  assert.ok(rounds[0].props['aria-label'].includes('问题 1'), 'round label includes the finding count')
  assert.ok(rounds[0].props['aria-label'].includes('First round failed'), 'round label includes the summary')
  assert.ok(rounds[1].props['aria-label'].includes('第 2 轮'))
  assert.ok(rounds[1].props['aria-label'].includes('通过·有备注'))
  assert.ok(rounds[1].props['aria-label'].includes('已解决 1'))

  // A pinned selection flips aria-pressed/aria-current on both buttons.
  const firstTree = harness.renderPreview(snapshot, { reviewIndex: 0, onOpenSettings: () => {}, onAction: () => {} })
  const firstRounds = collectNodes(firstTree, node => node.props?.className === 'dsh-orch-review-round')
  assert.equal(firstRounds[0].props['aria-pressed'], true)
  assert.equal(firstRounds[0].props['aria-current'], 'true')
  assert.equal(firstRounds[1].props['aria-pressed'], false)
  assert.equal(firstRounds[1].props['aria-current'], undefined)

  // Finding rows announce severity, location, problem and status; copy stays a button.
  const finding = findByClass(firstTree, 'dsh-orch-finding')
  assert.equal(finding.props.role, 'group')
  assert.ok(finding.props['aria-label'].includes('major'), 'finding label includes the severity')
  assert.ok(finding.props['aria-label'].includes('app.js:7'), 'finding label includes the file and line')
  assert.ok(finding.props['aria-label'].includes('Broken add'), 'finding label includes the problem')
  assert.ok(finding.props['aria-label'].includes('新增'), 'finding label includes the status')
  const findingCopy = collectNodes(finding, node => node.props?.className === 'dsh-orch-copy')[0]
  assert.equal(findingCopy.props.type, 'button')
  assert.equal(findingCopy.props['aria-label'], '复制问题')
  assert.equal(typeof findingCopy.props.onClick, 'function')

  // Export/review/stats controls carry explicit aria-labels (visible text alone
  // would still be readable, but the label keeps the name stable when the text
  // changes, e.g. 复制本轮摘要 → 已复制).
  const labelled = collectNodes(tree, node =>
    typeof node.props?.['aria-label'] === 'string'
    && typeof node.props?.className === 'string'
    && /\bdsh-orch-(copy|mini)\b/.test(node.props.className))
  const labels = labelled.map(node => node.props['aria-label'])
  for (const expected of [
    '复制本轮摘要', '复制 PR 描述', '复制提交尾注', '保存 PR 描述到仓库',
    '重置审查会话', '本次放行', '清空统计',
  ]) {
    assert.ok(labels.includes(expected), `a control is labelled ${expected}`)
  }

  // A non-clickable seat is still a named group, just not focusable.
  const readOnlySeats = collectNodes(harness.renderPreview({
    active: true, seats: [{ role: 'planner', name: 'TopTier' }], steps: [], todos: [],
  }), node => node.props?.className === 'dsh-orch-seat')
  assert.equal(readOnlySeats[0].props.role, 'group')
  assert.equal(readOnlySeats[0].props.tabIndex, undefined)
  assert.ok(readOnlySeats[0].props['aria-label'].includes('规划者'))

  harness.disposeAll()
}

// ---------------------------------------------------------------------------
// 2. The gate live region announces every gate state, including clean
// ---------------------------------------------------------------------------
{
  const harness = createClientHarness()
  const expected = {
    clean: '无需审查',
    needs_review: '待审查',
    failed: '闸门锁定',
    passed: '已通过',
    exhausted: '达上限放行',
  }
  for (const [gate, text] of Object.entries(expected)) {
    const tree = harness.renderPreview({ active: true, seats: [], steps: [], todos: [], reviewGate: gate })
    const live = collectNodes(tree, node => node.props?.['aria-live'] === 'polite')
    assert.equal(live.length, 1, `one polite live region for ${gate}`)
    assert.equal(live[0].props.role, 'status')
    assert.equal(live[0].props.className, 'dsh-orch-sr-only')
    assert.equal(live[0].props['aria-atomic'], 'true')
    assert.equal(live[0].children[0], text, `the live region reads ${text} for ${gate}`)
  }
  const cleanTree = harness.renderPreview({ active: true, seats: [], steps: [], todos: [], reviewGate: 'clean' })
  assert.ok(!treeText(cleanTree).includes('待审查'), 'a clean gate never announces needs-review')
  const unsetTree = harness.renderPreview({ active: true, seats: [], steps: [], todos: [] })
  const unsetLive = collectNodes(unsetTree, node => node.props?.['aria-live'] === 'polite')[0]
  assert.equal(unsetLive.children[0], '无需审查', 'an unset gate reads clean')
  harness.disposeAll()
}

// ---------------------------------------------------------------------------
// 3. ArrowLeft/ArrowRight/Home/End switch review rounds; Enter stays native
// ---------------------------------------------------------------------------
{
  const harness = createClientHarness()
  const snapshot = {
    active: true,
    seats: [],
    steps: [],
    todos: [],
    reviewHistory: [
      {
        round: 1, verdict: 'fail', summary: 'First round',
        findings: [{ severity: 'major', file: 'app.js', problem: 'Broken add', status: 'new', roundsOpen: 1 }],
      },
      { round: 2, verdict: 'pass', summary: 'Second round', findings: [] },
    ],
    review: { round: 2, verdict: 'pass', summary: 'Second round', findings: [] },
  }
  const roundsOf = tree => collectNodes(tree, node => node.props?.className === 'dsh-orch-review-round')
  let tree = harness.renderPreview(snapshot)
  let rounds = roundsOf(tree)
  assert.equal(rounds[1].props['aria-pressed'], true)

  let prevented = 0
  let stopped = 0
  rounds[1].props.onKeyDown({ key: 'ArrowLeft', preventDefault: () => { prevented += 1 }, stopPropagation: () => { stopped += 1 } })
  assert.equal(prevented, 1, 'ArrowLeft is handled')
  assert.equal(stopped, 1)
  tree = harness.renderPreview(snapshot)
  rounds = roundsOf(tree)
  assert.equal(rounds[0].props['aria-pressed'], true, 'ArrowLeft selects the previous round')
  assert.equal(rounds[0].props['aria-current'], 'true')
  assert.equal(rounds[0].props['data-selected'], true)
  assert.equal(rounds[1].props['aria-pressed'], false)
  assert.equal(rounds[1].props['aria-current'], undefined)
  assert.equal(findByClass(tree, 'dsh-orch-review-summary').children[0], 'First round', 'the selected round content follows')
  assert.ok(harness.refLog.some(label => label.includes('第 1 轮')), 'focus moves to the selected round')

  rounds[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} })
  tree = harness.renderPreview(snapshot)
  rounds = roundsOf(tree)
  assert.equal(rounds[1].props['aria-pressed'], true, 'ArrowRight selects the next round')

  rounds[1].props.onKeyDown({ key: 'Home', preventDefault() {}, stopPropagation() {} })
  tree = harness.renderPreview(snapshot)
  rounds = roundsOf(tree)
  assert.equal(rounds[0].props['aria-pressed'], true, 'Home selects the first round')

  rounds[0].props.onKeyDown({ key: 'End', preventDefault() {}, stopPropagation() {} })
  tree = harness.renderPreview(snapshot)
  rounds = roundsOf(tree)
  assert.equal(rounds[1].props['aria-pressed'], true, 'End selects the last round')

  // Other keys are left alone (no preventDefault), so native Enter/Space click
  // activation and page scrolling still work.
  let unrelatedPrevented = false
  rounds[1].props.onKeyDown({ key: 'a', preventDefault() { unrelatedPrevented = true }, stopPropagation() {} })
  rounds[1].props.onKeyDown({ key: 'Enter', preventDefault() { unrelatedPrevented = true }, stopPropagation() {} })
  rounds[1].props.onKeyDown({ key: ' ', preventDefault() { unrelatedPrevented = true }, stopPropagation() {} })
  assert.equal(unrelatedPrevented, false)

  // Mouse click still pins a round.
  rounds[0].props.onClick()
  tree = harness.renderPreview(snapshot)
  rounds = roundsOf(tree)
  assert.equal(rounds[0].props['aria-pressed'], true)
  harness.disposeAll()
}

// ---------------------------------------------------------------------------
// 4. Host shortcut registration: Alt+O desktop default, toggle, modal guard
// ---------------------------------------------------------------------------
{
  const shortcuts = createShortcutService('Alt+O')
  const sidebar = createSidebar({ mounted: 'orch-1' })
  const harness = createClientHarness({ shortcuts: shortcuts.service, sidebarRight: sidebar.service })
  const command = shortcuts.commands.get(SHORTCUT_ID)
  assert.ok(command, 'the toggle command is registered with ctx.shortcuts.register')
  assert.equal(command.label(), '打开或关闭编排面板')
  assert.ok(Array.isArray(command.aliases) && command.aliases.length > 0)
  assert.deepEqual(command.defaults['desktop:macos'], { code: 'KeyO', modifiers: ['alt'] })
  assert.deepEqual(command.defaults['desktop:windows'], { code: 'KeyO', modifiers: ['alt'] })
  assert.deepEqual(command.defaults['desktop:linux'], { code: 'KeyO', modifiers: ['alt'] })
  // The host's Web profiles reject single-modifier Alt+O (isWebBindingAllowed)
  // and Mod+Alt+O is taken by workspace.add; Web gets Mod+Alt+Shift+O instead.
  assert.deepEqual(command.defaults['web:macos'], { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] })
  assert.deepEqual(command.defaults['web:windows'], { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] })
  assert.equal(command.defaults['web:linux'], undefined, 'Web Linux stays unbound (host allows only taken combos)')
  assert.deepEqual(command.regions, ['page', 'editable', 'terminal'])
  assert.deepEqual(command.modals, [])

  const context = { modal: null, region: 'page', target: null, source: 'keyboard' }
  const first = command.resolve(context)
  assert.equal(first.status, 'handled')
  first.run()
  assert.deepEqual(sidebar.calls, [['openTab', ORCH_TAB_KIND]], 'the command opens the orchestration panel')
  const second = command.resolve(context)
  assert.equal(second.status, 'handled')
  second.run()
  assert.deepEqual(sidebar.calls, [['openTab', ORCH_TAB_KIND], ['close', 'tab-orch']], 'a second press closes the visible panel')
  assert.equal(command.resolve({ ...context, modal: 'settings' }).status, 'pass', 'an open modal is never toggled underneath')

  // Disposal unregisters the host command and leaves no fallback listener.
  assert.equal(shortcuts.commands.size, 1)
  harness.disposeAll()
  assert.deepEqual(shortcuts.disposed, [SHORTCUT_ID])
  assert.equal(shortcuts.commands.size, 0)
  assert.equal(harness.keydownListeners().length, 0)
}

// ---------------------------------------------------------------------------
// 5. Conflicts, throws and false returns are skipped silently (no fallback)
// ---------------------------------------------------------------------------
{
  const sidebar = createSidebar()
  const throwing = {
    register() { throw new Error('Conflicting shortcut defaults: orchestrator-mode.toggle and workspace.add') },
  }
  const first = createClientHarness({ shortcuts: throwing, sidebarRight: sidebar.service })
  assert.equal(first.keydownListeners().length, 0, 'no fallback listener when the host owns shortcuts')
  assert.equal(sidebar.calls.length, 0)
  first.disposeAll()

  const refusing = { register() { return false } }
  const second = createClientHarness({ shortcuts: refusing, sidebarRight: sidebar.service })
  assert.equal(second.keydownListeners().length, 0)
  assert.equal(sidebar.calls.length, 0)
  second.disposeAll()

  // A service that throws while resolving/registering never breaks apply().
  const hostile = { register() { throw new TypeError('boom') } }
  const third = createClientHarness({ shortcuts: hostile, sidebarRight: sidebar.service })
  assert.equal(third.keydownListeners().length, 0)
  third.disposeAll()
}

// ---------------------------------------------------------------------------
// 6. Without a host shortcut service, Alt+O works as a safe DOM fallback
// ---------------------------------------------------------------------------
{
  const sidebar = createSidebar({ mounted: 'orch-1' })
  const harness = createClientHarness({ sidebarRight: sidebar.service })
  assert.equal(harness.keydownListeners().length, 1, 'the fallback listener is installed')

  let event = harness.dispatchKey({ code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'BODY' } })
  assert.equal(event.defaultPrevented, true, 'the handled combo is consumed')
  assert.deepEqual(sidebar.calls, [['openTab', ORCH_TAB_KIND]])
  event = harness.dispatchKey({ code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'BODY' } })
  assert.equal(event.defaultPrevented, true)
  assert.deepEqual(sidebar.calls, [['openTab', ORCH_TAB_KIND], ['close', 'tab-orch']], 'Alt+O toggles the panel')

  // Ignored: prevented, repeated, composing, editable targets, extra modifiers,
  // missing Alt, and unrelated keys.
  const ignored = [
    { code: 'KeyO', key: 'o', altKey: true, defaultPrevented: true, target: { tagName: 'BODY' } },
    { code: 'KeyO', key: 'o', altKey: true, repeat: true, target: { tagName: 'BODY' } },
    { code: 'KeyO', key: 'o', altKey: true, isComposing: true, target: { tagName: 'BODY' } },
    { code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'INPUT' } },
    { code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'TEXTAREA' } },
    { code: 'KeyO', key: 'o', altKey: true, target: { isContentEditable: true, tagName: 'DIV' } },
    { code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'DIV', closest: () => ({}) } },
    { code: 'KeyO', key: 'o', altKey: true, ctrlKey: true, target: { tagName: 'BODY' } },
    { code: 'KeyO', key: 'o', altKey: true, shiftKey: true, target: { tagName: 'BODY' } },
    { code: 'KeyO', key: 'o', target: { tagName: 'BODY' } },
    { code: 'KeyP', key: 'p', altKey: true, target: { tagName: 'BODY' } },
  ]
  for (const overrides of ignored) {
    const ignoredEvent = harness.dispatchKey(overrides)
    const alreadyPrevented = overrides.defaultPrevented === true
    assert.equal(
      ignoredEvent.defaultPrevented,
      alreadyPrevented,
      `ignored event is not consumed by the shortcut: ${JSON.stringify(overrides)}`,
    )
  }
  assert.equal(sidebar.calls.length, 2, 'ignored events never toggle the panel')

  // macOS reports Option+O as 'ø'; the fallback still recognises it.
  event = harness.dispatchKey({ key: 'ø', altKey: true, target: { tagName: 'BODY' } })
  assert.equal(event.defaultPrevented, true)
  assert.equal(sidebar.calls.length, 3)

  // Unloading removes the listener.
  harness.disposeAll()
  assert.equal(harness.keydownListeners().length, 0)
  harness.dispatchKey({ code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'BODY' } })
  assert.equal(sidebar.calls.length, 3, 'no listener after disposal')
}

// ---------------------------------------------------------------------------
// 7. Fallback without a sidebar service stays inert; a late host service takes over
// ---------------------------------------------------------------------------
{
  const idle = createClientHarness()
  assert.equal(idle.keydownListeners().length, 1)
  const idleEvent = idle.dispatchKey({ code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'BODY' } })
  assert.equal(idleEvent.defaultPrevented, false, 'no panel service → the key is not consumed')
  idle.disposeAll()

  const sidebar = createSidebar({ mounted: 'orch-1' })
  const harness = createClientHarness({ sidebarRight: sidebar.service })
  assert.equal(harness.keydownListeners().length, 1, 'fallback while the host service is absent')
  const shortcuts = createShortcutService()
  harness.provideShortcuts(shortcuts.service)
  assert.equal(harness.keydownListeners().length, 0, 'fallback is removed when the host service arrives')
  assert.ok(shortcuts.commands.has(SHORTCUT_ID), 'the late host service gets the command')
  harness.dispatchKey({ code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'BODY' } })
  assert.equal(sidebar.calls.length, 0, 'the old fallback no longer fires')
  shortcuts.commands.get(SHORTCUT_ID).resolve({ modal: null }).run()
  assert.deepEqual(sidebar.calls, [['openTab', ORCH_TAB_KIND]])
  harness.disposeAll()
  assert.equal(shortcuts.commands.size, 0, 'the late registration is disposed with the plugin')
}

// ---------------------------------------------------------------------------
// 8. The toggle targets the current or most recent session
// ---------------------------------------------------------------------------
{
  const calls = []
  const explicitOnly = {
    mounted: { getSnapshot: () => undefined },
    openTabIn(sessionId, kind) { calls.push([sessionId, kind]) },
  }
  const shortcuts = createShortcutService()
  const harness = createClientHarness({
    shortcuts: shortcuts.service,
    sidebarRight: explicitOnly,
    sessionsById: { 'main-session': { id: 'main-session', retainedBy: { mainView: 1 } } },
  })
  const command = shortcuts.commands.get(SHORTCUT_ID)
  command.resolve({ modal: null }).run()
  assert.deepEqual(calls, [['main-session', ORCH_TAB_KIND]], 'the main-view session is the current target')
  harness.disposeAll()

  // With no mounted/main-view session, a session rendered by any slot is remembered.
  const recentCalls = []
  const recentShortcuts = createShortcutService()
  const recent = createClientHarness({
    shortcuts: recentShortcuts.service,
    sidebarRight: {
      mounted: { getSnapshot: () => undefined },
      openTabIn(sessionId, kind) { recentCalls.push([sessionId, kind]) },
    },
  })
  recent.renderSlot('conversation.session.header.actions', { sessionId: 'recent-orch' })
  recentShortcuts.commands.get(SHORTCUT_ID).resolve({ modal: null }).run()
  assert.deepEqual(recentCalls, [['recent-orch', ORCH_TAB_KIND]], 'the most recent session is the fallback target')
  recent.disposeAll()
}

// ---------------------------------------------------------------------------
// 8b. The shortcut passes through outside known Orchestrator sessions
// ---------------------------------------------------------------------------
{
  const standardSessions = {
    'std-1': { id: 'std-1', blank: false, projectionValues: { agentPreset: 'standard' } },
  }
  const shortcuts = createShortcutService()
  const sidebar = createSidebar({ mounted: 'std-1' })
  const harness = createClientHarness({
    shortcuts: shortcuts.service,
    sidebarRight: sidebar.service,
    sessionsById: standardSessions,
  })
  const command = shortcuts.commands.get(SHORTCUT_ID)
  const resolved = command.resolve({ modal: null })
  assert.equal(resolved.status, 'pass', 'a known Standard session does not consume the shortcut')
  assert.equal(resolved.run, undefined, 'no panel action is offered in a Standard session')
  assert.deepEqual(sidebar.calls, [], 'the Standard session gets no orchestration tab')
  harness.disposeAll()

  const fallbackSidebar = createSidebar({ mounted: 'std-1' })
  const fallback = createClientHarness({
    sidebarRight: fallbackSidebar.service,
    sessionsById: standardSessions,
  })
  const event = fallback.dispatchKey({ code: 'KeyO', key: 'o', altKey: true, target: { tagName: 'BODY' } })
  assert.equal(event.defaultPrevented, false, 'the fallback leaves the shortcut alone in Standard mode')
  assert.deepEqual(fallbackSidebar.calls, [], 'the fallback does not open the panel in Standard mode')
  fallback.disposeAll()
}

// ---------------------------------------------------------------------------
// 9. Entry button exposes aria-keyshortcuts from the host catalog (rebindable)
// ---------------------------------------------------------------------------
{
  const shortcuts = createShortcutService('Alt+O')
  const sidebar = createSidebar({ mounted: 'active-orch' })
  const harness = createClientHarness({
    shortcuts: shortcuts.service,
    sidebarRight: sidebar.service,
    runEffects: true,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        active: true,
        isBlank: false,
        selection: { provider: 'mock', model: 'top-tier' },
        providers: [],
      }),
    }),
  })
  const header = harness.slot('conversation.session.header.actions')
  harness.renderSlot('conversation.session.header.actions', { sessionId: 'active-orch' })
  await flushAsync()
  let tree = harness.renderSlot('conversation.session.header.actions', { sessionId: 'active-orch' })
  let entry = findByClass(tree, 'dsh-orch-pill-compact')
  assert.ok(entry, 'the header entry button renders')
  assert.equal(entry.props['aria-keyshortcuts'], 'Alt+O')
  assert.equal(entry.props['aria-label'], '打开编排面板：规划者/执行者席位、计划、检查清单与步骤流')
  assert.equal(header.opts.name, 'conversation.session.header.actions')

  // A user rebinding changes the host catalog's aria value; the next render
  // reflects the effective binding instead of a hard-coded Alt+O.
  shortcuts.setCatalog([{ id: SHORTCUT_ID, aria: 'Meta+Alt+Shift+O' }])
  tree = harness.renderSlot('conversation.session.header.actions', { sessionId: 'active-orch' })
  entry = findByClass(tree, 'dsh-orch-pill-compact')
  assert.equal(entry.props['aria-keyshortcuts'], 'Meta+Alt+Shift+O')

  // An unbound command advertises no shortcut.
  shortcuts.setCatalog([{ id: SHORTCUT_ID, aria: undefined }])
  tree = harness.renderSlot('conversation.session.header.actions', { sessionId: 'active-orch' })
  entry = findByClass(tree, 'dsh-orch-pill-compact')
  assert.equal(entry.props['aria-keyshortcuts'], undefined)
  harness.disposeAll()
}

// ---------------------------------------------------------------------------
// 10. The settings dialog renders the recovery notice and acknowledges it once
// ---------------------------------------------------------------------------
{
  let recoveryNotice = {
    kind: 'corrupt',
    message: '偏好文件无法解析，已将原文件备份为 orchestrator-mode.json.corrupt-1，并恢复默认设置继续运行。',
    backupPath: '/tmp/orchestrator-mode.json.corrupt-1',
  }
  const requests = []
  const harness = createClientHarness({
    runEffects: true,
    fetch: async (url, init = {}) => {
      const requestUrl = String(url)
      requests.push({ url: requestUrl, method: init.method ?? 'GET', body: init.body })
      if (requestUrl === '/api/orchestrator-mode/select' && init.method === 'POST') {
        const body = JSON.parse(init.body)
        if (body.acknowledgeRecoveryNotice === true) recoveryNotice = undefined
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          active: true,
          isBlank: true,
          selection: { provider: 'mock', model: 'top-tier' },
          executorSelection: { provider: 'mock', model: 'fast-exec' },
          providers: [],
          ...(recoveryNotice === undefined ? {} : { recoveryNotice }),
        }),
      }
    },
  })

  let tree = harness.renderSlot('conversation.hero.options', { sessionId: 'active-orch' })
  await flushAsync()
  tree = harness.renderSlot('conversation.hero.options', { sessionId: 'active-orch' })
  const pill = findByClass(tree, 'dsh-orch-pill')
  assert.ok(pill, 'the Orchestrator settings pill is rendered')
  pill.props.onClick()
  tree = harness.renderSlot('conversation.hero.options', { sessionId: 'active-orch' })
  const banner = collectNodes(tree, node =>
    node.props?.className === 'dsh-orch-warn' && node.props?.role === 'status')[0]
  assert.ok(banner, 'the settings dialog shows the recovery notice as a status')
  assert.ok(treeText(banner).includes(recoveryNotice.message), 'the recovery message is shown')
  const dismiss = collectNodes(tree, node =>
    node.type === 'button' && treeText(node.children).includes('知道了'))[0]
  assert.ok(dismiss, 'the recovery notice has a dismiss button')
  dismiss.props.onClick()
  await flushAsync()
  await flushAsync()
  const acknowledged = requests.find(request =>
    request.url === '/api/orchestrator-mode/select'
    && request.method === 'POST'
    && JSON.parse(request.body).acknowledgeRecoveryNotice === true)
  assert.ok(acknowledged, 'dismissing posts acknowledgeRecoveryNotice: true')
  tree = harness.renderSlot('conversation.hero.options', { sessionId: 'active-orch' })
  const bannerAfterAck = collectNodes(tree, node =>
    node.props?.className === 'dsh-orch-warn' && node.props?.role === 'status')[0]
  assert.equal(bannerAfterAck, undefined, 'the notice disappears after the acknowledged refresh')
  harness.disposeAll()
}

console.log('orchestrator-mode client a11y & shortcut tests passed')
