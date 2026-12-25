import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

let registeredModule
const windowStub = {
  __ModuleLoader__: {
    load(mod) { registeredModule = mod },
  },
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: (fn) => { fn(); return 1 },
  clearTimeout: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
}

const documentStub = {
  visibilityState: 'visible',
  body: {},
  head: { appendChild: () => {} },
  createElement: () => ({ setAttribute: () => {}, textContent: '', remove: () => {} }),
}

globalThis.window = windowStub
globalThis.document = documentStub
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
globalThis.fetch = async (url) => ({
  ok: true,
  status: 200,
  json: async () => ({
    active: !String(url).includes('std-1'),
    isBlank: String(url).includes('blank'),
    selection: { provider: 'mock', model: 'top-tier', reasoningEffort: 'high' },
    executorSelection: { provider: 'mock', model: 'fast-exec', reasoningEffort: 'low' },
    requireReview: true,
    autoStallIntervention: true,
    profiles: [{ id: 'p1', name: 'Pair A' }],
    advanced: {
      maxReviewRounds: 3,
      maxCallsPerTask: 30,
      diffMaxChars: 28000,
      timeoutSeconds: 300,
      reviewThread: 'auto',
      incrementalReview: true,
    },
    providers: [{
      provider: 'mock',
      name: 'Mock',
      models: [
        { model: 'top-tier', name: 'TopTier', efforts: ['low', 'high'] },
        { model: 'fast-exec', name: 'FastExec', efforts: ['low', 'high'] },
      ],
    }],
  }),
})

vm.runInThisContext(clientSource, { filename: 'client.js' })
assert.ok(registeredModule && registeredModule.id === '@fuyu1993/dsh-orchestrator-mode')

const ReactStub = {
  Fragment: Symbol('Fragment'),
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (init) => ({ current: init }),
}
const ReactDOMStub = {
  createPortal: (node) => node,
}

const plugin = registeredModule.factory((id) => {
  if (id === 'react') return ReactStub
  if (id === 'react-dom') return ReactDOMStub
  throw new Error(`Unexpected require: ${id}`)
})

const slotRegistrations = []
const commands = new Map()
const sidebarTabRegistrations = []
const openedTabs = []
const sessionsMap = {
  'blank-orch': { id: 'blank-orch', blank: true, projectionValues: { agentPreset: 'orchestrator' } },
  'active-orch': { id: 'active-orch', blank: false, projectionValues: { agentPreset: 'orchestrator' } },
  'sub-orch': { id: 'sub-orch', blank: false, projectionValues: { agentPreset: 'orchestrator' } },
  'std-1': { id: 'std-1', blank: true, projectionValues: { agentPreset: 'standard' } },
}

const ctx = {
  slots: {
    inject(_slotName, factory) { return factory() },
    register(opts, component) {
      slotRegistrations.push({ opts, component })
      return () => {}
    },
  },
  effect(fn) { return fn() ?? (() => {}) },
  inject(deps, fn) {
    if (deps.includes('commandUi')) fn(ctx)
  },
  get(service) {
    if (service === 'commandUi') {
      return {
        register(spec) {
          commands.set(spec.name, spec)
          return () => commands.delete(spec.name)
        },
      }
    }
    if (service === 'sidebarRightTabs') {
      return {
        register(definition) {
          sidebarTabRegistrations.push(definition)
          return () => {}
        },
      }
    }
    if (service === 'sidebarRight') {
      return {
        openTab(kind) {
          openedTabs.push(kind)
        },
      }
    }
    if (service === 'sessions') {
      return {
        list: {
          getSnapshot: () => ({ byId: sessionsMap }),
          subscribe: () => () => {},
        },
        subagentAddress(sid) {
          return sid === 'sub-orch' ? { rootId: 'active-orch' } : undefined
        },
      }
    }
    return undefined
  },
}

plugin.apply(ctx)

const findSlot = (name, key) => slotRegistrations.find(s => s.opts.name === name && (key === undefined || s.opts.key === key))

function renderDeep(el) {
  if (el === null || el === undefined || typeof el !== 'object') return el
  if (Array.isArray(el)) return el.map(renderDeep)
  if (el.type === ReactStub.Fragment) return (el.children ?? []).map(renderDeep)
  if (typeof el.type === 'function') return renderDeep(el.type(el.props))
  if (Array.isArray(el.children)) return { ...el, children: el.children.map(renderDeep) }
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
  if (el === null || el === undefined || typeof el !== 'object') return undefined
  if (Array.isArray(el)) {
    for (const child of el) {
      const hit = findByClass(child, className)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (typeof el.props?.className === 'string' && el.props.className.split(/\s+/).includes(className)) return el
  if (Array.isArray(el.children)) return findByClass(el.children, className)
  return undefined
}

// 1. All expected slots and /orchestrator command are registered
assert.ok(findSlot('conversation.hero.options'))
assert.ok(findSlot('conversation.input.model.options'))
assert.ok(findSlot('conversation.session.header.actions'))
assert.ok(findSlot('conversation.composer.dock'))
assert.ok(findSlot('tool.call.toolview', 'orchestrator_plan'))
assert.ok(findSlot('tool.call.toolview', 'orchestrator_decide'))
assert.ok(findSlot('tool.call.toolview', 'orchestrator_review'))
assert.ok(commands.has('orchestrator'))

// 1b. Right-Sidebar orchestration page and its header entry were registered
const orchestrationTab = sidebarTabRegistrations.find(definition => definition.kind === 'orchestrator-mode/orchestration')
assert.ok(orchestrationTab)
assert.equal(orchestrationTab.id, '@fuyu1993/dsh-orchestrator-mode/orchestration')
// The right-Sidebar guide is global, so the panel must not advertise itself
// there; Orchestrator-only entries open it instead.
assert.equal(orchestrationTab.guide, undefined, 'the panel stays out of the global guide')
const orchestrationBody = findSlot('sidebar.right.pane.tab', '@fuyu1993/dsh-orchestrator-mode/orchestration')
const orchestrationTitle = findSlot('sidebar.right.pane.tab.title', '@fuyu1993/dsh-orchestrator-mode/orchestration')
assert.ok(orchestrationBody)
assert.ok(orchestrationTitle)

// 1c. The header entry button opens the orchestration tab
const headerSlot = findSlot('conversation.session.header.actions')
const headerTree = renderDeep(headerSlot.component({ sessionId: 'active-orch' }))
const entryButton = findByClass(headerTree, 'dsh-orch-pill-compact')
assert.ok(entryButton, 'header orchestration entry button renders')
entryButton.props.onClick()
assert.deepEqual(openedTabs, ['orchestrator-mode/orchestration'])

// 1d0. A standard-mode session gets no panel: it says so instead of loading
const standardPanel = renderDeep(orchestrationBody.component({
  sessionId: 'std-1',
  tab: { visible: true, actions: { close: () => {} } },
}))
assert.ok(
  JSON.stringify(standardPanel).includes('仅在 Orchestrator 模式下可用'),
  'a non-Orchestrator session is refused',
)

// 1d. The panel body renders its loading state without the host route yet
const panelTree = renderDeep(orchestrationBody.component({ sessionId: 'active-orch' }))
assert.ok(JSON.stringify(panelTree).includes('正在读取编排状态'))

// 1e. The deterministic preview renders all four sections from one snapshot
const previewTree = renderDeep(orchestrationBody.component.preview({
  active: true,
  turn: 3,
  live: { status: 'running', kind: 'plan', startedAt: Date.now() },
  seats: [
    {
      role: 'planner', provider: 'mock', model: 'top-tier', name: 'TopTier',
      reasoningEffort: 'high', calls: 2, inputTokens: 1200, outputTokens: 300, active: true,
    },
    {
      role: 'executor', provider: 'mock', model: 'fast-exec', name: 'FastExec',
      calls: 4, inputTokens: 2000, outputTokens: 500, active: false,
    },
  ],
  plan: { text: '**Goal**\n1. Do A\n2. Do B' },
  todos: [
    { content: '实现面板', status: 'in_progress' },
    { content: '跑测试', status: 'pending' },
  ],
  steps: [
    { id: 's1', seat: 'planner', tool: 'orchestrator_plan', brief: 'plan please', state: 'DONE', startedAt: 1000, endedAt: 1500 },
    { id: 's2', seat: 'executor', tool: 'read', brief: 'client.js', state: 'DONE', startedAt: 1600, endedAt: 1700 },
    { id: 's3', seat: 'executor', tool: 'bash', brief: 'npm test', state: 'ACTIVE', startedAt: Date.now() - 1200 },
  ],
  review: { verdict: 'pass_with_notes', summary: 'Looks good' },
  usage: {
    planner: { calls: 2, inputTokens: 1200, outputTokens: 300 },
    executor: { calls: 4, inputTokens: 2000, outputTokens: 500 },
  },
  taskUsage: { calls: 3, input: 2100, output: 420 },
}))
const previewText = JSON.stringify(previewTree)
for (const text of ['规划者', '执行者', '计划', 'Goal', 'Do A', '检查清单', '实现面板', '步骤流', 'orchestrator_plan', 'read', 'bash', '通过·有备注', '本任务 Orchestrator']) {
  assert.ok(previewText.includes(text), `panel preview shows ${text}`)
}

// 1f. A failing review, its findings, the gate and design decisions all render
const gatedPreview = renderDeep(orchestrationBody.component.preview({
  active: true,
  turn: 2,
  reviewGate: 'failed',
  review: {
    verdict: 'fail',
    summary: 'Missing edge-case test',
    findings: [{ severity: 'major', file: 'app.js', line: 3, problem: 'No test covers subtract' }],
  },
  decisions: [{ question: 'Named vs default export?', text: 'Keep the named export.' }],
  seats: [],
  steps: [],
  todos: [],
}))
const gatedPreviewText = JSON.stringify(gatedPreview)

for (const text of [
  '审查', '问题', 'major', 'app.js:3', 'No test covers subtract',
  '闸门锁定', '设计决策', 'Named vs default export?', 'Keep the named export.',
]) {
  assert.ok(gatedPreviewText.includes(text), `gated preview shows ${text}`)
}

// 1f-bis. A 'clean' gate has nothing pending to show; an 'exhausted' gate is a
// released cap and must have its own label instead of falling back to 待审查.
const cleanGateText = JSON.stringify(renderDeep(orchestrationBody.component.preview({
  active: true,
  reviewGate: 'clean',
  seats: [],
  steps: [],
  todos: [],
})))
assert.ok(!cleanGateText.includes('待审查'), 'a clean gate renders no gate chip')
const exhaustedGateText = JSON.stringify(renderDeep(orchestrationBody.component.preview({
  active: true,
  reviewGate: 'exhausted',
  seats: [],
  steps: [],
  todos: [],
})))
assert.ok(exhaustedGateText.includes('达上限放行'), 'the released retry cap has its own label')

// 1g. Seats are actionable, failed steps expand, and long plans stay expandable
const openedSettings = []
const seatPreview = renderDeep(orchestrationBody.component.preview({
  active: true,
  turn: 1,
  seats: [{ role: 'planner', provider: 'mock', model: 'top-tier', name: 'TopTier', calls: 1 }],
  steps: [
    { id: 's1', seat: 'planner', tool: 'orchestrator_plan', brief: 'plan', state: 'DONE' },
    { id: 's2', seat: 'executor', tool: 'bash', brief: 'npm test', state: 'ERROR', detail: 'ENOENT package.json' },
    { id: 's3', seat: 'executor', tool: 'read', brief: 'a.js', state: 'DONE' },
    { id: 's4', seat: 'executor', tool: 'read', brief: 'b.js', state: 'DONE' },
    { id: 's5', seat: 'executor', tool: 'read', brief: 'c.js', state: 'DONE' },
    { id: 's6', seat: 'executor', tool: 'read', brief: 'd.js', state: 'DONE' },
    { id: 's7', seat: 'executor', tool: 'read', brief: 'e.js', state: 'DONE' },
  ],
  todos: [],
}, { onOpenSettings: tab => openedSettings.push(tab) }))
const seatEl = findByClass(seatPreview, 'dsh-orch-seat')
seatEl.props.onClick()
assert.deepEqual(openedSettings, ['orchestrator'], 'clicking the planner seat opens its settings tab')
assert.equal(seatEl.props.role, 'button', 'a seat is a button')
assert.equal(seatEl.props['data-clickable'], true)
const stepEl = findByClass(seatPreview, 'dsh-orch-step')
assert.equal(stepEl.props['data-clickable'], false, 'a clean step is not clickable')
const failingStep = collectNodes(seatPreview, el => el?.props?.['data-state'] === 'ERROR')[0]
assert.ok(failingStep, 'the failed step rendered')
assert.equal(failingStep.props['data-clickable'], true)
const filterButtons = collectNodes(
  seatPreview,
  el => typeof el?.props?.className === 'string' && el.props.className.includes('dsh-orch-filter'),
)
assert.ok(filterButtons.length >= 3, 'step filters render for long or failing flows')

const longPlanPreview = renderDeep(orchestrationBody.component.preview({
  active: true,
  seats: [],
  steps: [],
  todos: [],
  plan: { text: 'A'.repeat(260) },
}))
assert.ok(JSON.stringify(longPlanPreview).includes('展开完整计划'), 'a long single paragraph is expandable')

// 2. /orchestrator command availability respects active preset and excludes subagents
const cmd = commands.get('orchestrator')
assert.equal(cmd.available({ sessionId: 'blank-orch' }), true)
assert.equal(cmd.available({ sessionId: 'active-orch' }), true)
assert.equal(cmd.available({ sessionId: 'sub-orch' }), false)
assert.equal(cmd.available({ sessionId: 'std-1' }), false)

const cmdOptions = await cmd.ui.options({ sessionId: 'active-orch' })
// v0.7.0 #16: the panel entry sits above the settings entry.
assert.equal(cmdOptions[0].id, '__open_panel__')
assert.equal(cmdOptions[1].id, '__open_dialog__')
assert.equal(cmdOptions[2].id, '__none__')
assert.ok(cmdOptions.some(o => o.id === 'mock/top-tier' && o.active === true))

// v0.7.1 #19: a saved pairing is one command away.
const commandPosts = []
const commandFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  commandPosts.push({ url: String(url), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
  return commandFetch(url, init)
}
try {
  assert.ok(cmdOptions.some(option => option.id === 'profile:p1'), 'saved pairings appear in the command list')
  await cmd.ui.onSelect({ id: 'profile:p1' }, { sessionId: 'active-orch' })
  assert.ok(
    commandPosts.some(entry => entry.url.endsWith('/profiles') && entry.body?.action === 'apply' && entry.body?.id === 'p1'),
    'selecting a pairing applies it to the conversation',
  )
} finally {
  globalThis.fetch = commandFetch
}

const renderEl = (el) => (el && typeof el.type === 'function' ? renderEl(el.type(el.props)) : el)

// 3. Model Menu "Orchestrator" row renders cleanly
const modelOptSlot = findSlot('conversation.input.model.options')
const menuTree = renderEl(modelOptSlot.component({ sessionId: 'active-orch', locked: false, dismiss: () => {} }))
assert.equal(menuTree.type, 'button')
assert.equal(menuTree.props.role, 'menuitem')
const menuText = JSON.stringify(menuTree)
assert.ok(menuText.includes('Orchestrator'))

// 4. Custom toolview renders PASS badge on orchestrator_review
const reviewSlot = findSlot('tool.call.toolview', 'orchestrator_review')
const reviewTree = renderEl(reviewSlot.component({
  sessionId: 'active-orch',
  block: {
    kind: 'tool-result',
    content: [{ type: 'text', text: 'Orchestrator Review · mock / top-tier · round 1 · [PASS]\n\nAll tests passed.' }],
    call: { argsRaw: JSON.stringify({ verification: 'npm test' }) },
  },
  useDisclosure: () => ({ expanded: false, toggle: () => {} }),
}))
assert.ok(JSON.stringify(reviewTree).includes('PASS'))

// 5. v0.5.1 #1: Panel footer computes total input + cacheHitRate + cacheWrite without fabricating 0% when unreported
{
  const footerPreview = renderDeep(orchestrationBody.component.preview({
    active: true,
    seats: [],
    steps: [],
    todos: [],
    usage: {
      planner: { calls: 1, inputTokens: 400, cachedTokens: 100, cacheWriteTokens: 200, cacheHitRate: 25, outputTokens: 20 },
      executor: { calls: 0, inputTokens: 0, outputTokens: 0 },
    },
    taskUsage: { calls: 1, input: 100, cached: 100, cacheWrite: 200, cacheReported: true, output: 20 },
  }))
  const footerText = JSON.stringify(footerPreview)
  assert.ok(footerText.includes('25% 缓存'), 'panel footer shows denominator-corrected 25% cache hit rate')
  assert.ok(footerText.includes('200 写缓存'), 'panel footer shows cacheWrite tokens')
  assert.ok(footerText.includes('↑400'), 'taskUsage total input sums uncached + cacheRead + cacheWrite')

  const unreportedFooter = renderDeep(orchestrationBody.component.preview({
    active: true,
    seats: [],
    steps: [],
    todos: [],
    usage: {
      planner: { calls: 1, inputTokens: 150, outputTokens: 20 },
      executor: { calls: 0, inputTokens: 0, outputTokens: 0 },
    },
    taskUsage: { calls: 1, input: 150, cached: 0, cacheWrite: 0, cacheReported: false, output: 20 },
  }))
  const unreportedText = JSON.stringify(unreportedFooter)
  assert.ok(!unreportedText.includes('% 缓存'), 'missing cacheReadTokens never shows 0% cached')
}

// 6. v0.5.1 #5: Dialog ArrowLeft/ArrowRight does not switch tabs inside search input; only switches & focuses when on a tab
{
  const listeners = new Map()
  const keyWindow = {
    __ModuleLoader__: { load(mod) { registeredModule = mod } },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
  }
  globalThis.window = keyWindow
  vm.runInThisContext(clientSource, { filename: 'client.js' })

  const stateValues = []
  let stateCursor = 0
  let roleTabSet
  const keyReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(init) {
      const idx = stateCursor++
      if (stateValues.length <= idx) stateValues.push(typeof init === 'function' ? init() : init)
      const setter = (val) => {
        stateValues[idx] = typeof val === 'function' ? val(stateValues[idx]) : val
      }
      if (stateValues[idx] === 'orchestrator' && idx > 0) roleTabSet = setter
      return [stateValues[idx], setter]
    },
    useEffect(fn) { fn() },
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
  }
  const keyPlugin = registeredModule.factory((id) => {
    if (id === 'react') return keyReact
    if (id === 'react-dom') return ReactDOMStub
    throw new Error(`Unexpected require: ${id}`)
  })
  const keySlots = []
  const keyCtx = {
    ...ctx,
    slots: {
      inject: (_n, f) => f(),
      register: (opts, component) => { keySlots.push({ opts, component }); return () => {} },
    },
    inject() {},
    get: (s) => (s === 'commandUi' ? undefined : ctx.get(s)),
  }
  keyPlugin.apply(keyCtx)

  const heroComp = keySlots.find(s => s.opts.name === 'conversation.hero.options').component
  const renderCollectHost = (el) => {
    if (!el || typeof el !== 'object') return undefined
    if (Array.isArray(el)) {
      for (const c of el) { const h = renderCollectHost(c); if (h) return h }
      return undefined
    }
    if (typeof el.type === 'function') {
      if (el.props?.hostId) return el
      return renderCollectHost(el.type(el.props))
    }
    return renderCollectHost(el.children)
  }

  const heroTree = heroComp({ sessionId: 'blank-orch' })
  // Open the dialog via hero pill button click
  const pillBtn = findByClass(renderDeep(heroTree), 'dsh-orch-pill')
  pillBtn.props.onClick()
  // Re-render Host cleanly so activeOpen is true and keydown listener is registered
  stateCursor = 0
  const hostEl = renderCollectHost(heroComp({ sessionId: 'blank-orch' }))
  let focusedExec = false
  const renderHostTree = (el) => {
    if (!el || typeof el !== 'object') return el
    if (Array.isArray(el)) return el.map(renderHostTree)
    if (el.type === keyReact.Fragment) return (el.children ?? []).map(renderHostTree)
    if (typeof el.type === 'function') return renderHostTree(el.type(el.props))
    if (el.props?.role === 'tab' && el.props?.ref) {
      el.props.ref.current = {
        focus() {
          if (el.props['aria-selected'] === false) focusedExec = true
        },
      }
    }
    if (Array.isArray(el.children)) return { ...el, children: el.children.map(renderHostTree) }
    return el
  }
  renderHostTree(hostEl)

  const onKey = listeners.get('keydown')
  assert.ok(typeof onKey === 'function', 'dialog keydown handler registered')

  // Case A: ArrowRight inside search input must NOT preventDefault or switch tab
  let preventedInInput = false
  const tabIdxBefore = stateValues.indexOf('orchestrator')
  onKey({
    key: 'ArrowRight',
    target: { tagName: 'INPUT', getAttribute: () => null },
    preventDefault() { preventedInInput = true },
  })
  assert.equal(preventedInInput, false, 'ArrowRight in search input is not intercepted')
  assert.equal(stateValues[tabIdxBefore], 'orchestrator', 'tab stays on orchestrator when typing in search input')

  // Case B: ArrowRight on a tab button switches tab and moves focus to target tab
  let preventedOnTab = false
  onKey({
    key: 'ArrowRight',
    target: { tagName: 'BUTTON', getAttribute: (k) => (k === 'role' ? 'tab' : null) },
    preventDefault() { preventedOnTab = true },
  })
  assert.equal(preventedOnTab, true, 'ArrowRight on tab button is handled')
  assert.equal(stateValues[tabIdxBefore], 'executor', 'tab switches to executor when focus is on tab button')
  assert.equal(focusedExec, true, 'focus moves to the target tab button')
}

// 7. v0.6.0 #11/#12: the panel shows the review trail, requirement checks and cache state
{
  const historySnapshot = {
    active: true,
    turn: 1,
    seats: [],
    steps: [],
    todos: [],
    reviewHistory: [
      {
        verdict: 'fail',
        round: 1,
        summary: 'Missing the test.',
        findings: [{ severity: 'major', file: 'app.js', problem: 'No test covers subtract' }],
        requirements: {
          total: 2,
          satisfied: 1,
          issues: [{ requirement: 'Add a unit test', status: 'missing', evidence: 'no output' }],
        },
        cacheHitRate: 12,
      },
      {
        verdict: 'pass',
        round: 2,
        summary: 'All requirements met.',
        findings: [],
        requirements: { total: 2, satisfied: 2, issues: [] },
      },
    ],
    review: {
      verdict: 'pass',
      round: 2,
      summary: 'All requirements met.',
      findings: [],
      requirements: { total: 2, satisfied: 2, issues: [] },
    },
    usage: {
      planner: { calls: 1, inputTokens: 150, outputTokens: 20, cacheReported: false },
      executor: { calls: 2, inputTokens: 1000, cachedTokens: 400, cacheReported: true, outputTokens: 200 },
    },
    taskUsage: { calls: 4, input: 1000, cached: 300, cacheWrite: 100, cacheReported: true, output: 200 },
  }

  // v0.6.1 #17: the panel shows which review mode is in force.
  historySnapshot.reviewMode = 'single_auto_no_cache'
  const latestTree = renderDeep(orchestrationBody.component.preview(historySnapshot, {}))
  assert.ok(JSON.stringify(latestTree).includes('单轮 · 无缓存'), 'reviewMode is shown in the panel')

  historySnapshot.reviewMode = 'threaded'
  const threadedTree = renderDeep(orchestrationBody.component.preview(historySnapshot, {}))
  assert.ok(JSON.stringify(threadedTree).includes('多轮复核'), 'a threaded review is labelled')
  const latestText = JSON.stringify(latestTree)
  assert.ok(latestText.includes('审查轨迹'), 'the review trail label renders')
  assert.ok(latestText.includes('R1 ✗1'), 'a failing round with one finding is summarized')
  assert.ok(latestText.includes('R2 ✓'), 'a passing round is summarized')
  assert.ok(latestText.includes('All requirements met.'), 'the newest round is selected by default')
  assert.ok(!latestText.includes('No test covers subtract'), 'an older round keeps its findings out of the newest view')
  assert.ok(latestText.includes('需求核对 2/2'), 'the requirement score for the newest round renders')
  assert.ok(latestText.includes('40% 缓存'), 'executor cache hit rate renders with the corrected denominator')
  assert.ok(latestText.includes('缓存未上报'), 'an unreported planner cache shows 未上报 instead of 0%')

  const firstRoundTree = renderDeep(orchestrationBody.component.preview(historySnapshot, { reviewIndex: 0 }))
  const firstRoundText = JSON.stringify(firstRoundTree)
  assert.ok(firstRoundText.includes('Missing the test.'), 'selecting R1 shows its summary')
  assert.ok(firstRoundText.includes('No test covers subtract'), 'selecting R1 shows its findings')
  assert.ok(firstRoundText.includes('需求核对 1/2'), 'selecting R1 shows its requirement score')
  assert.ok(firstRoundText.includes('Add a unit test'), 'a missing requirement is listed')
  assert.ok(firstRoundText.includes('no output'), 'the missing requirement keeps its evidence')
  assert.ok(!firstRoundText.includes('需求核对 2/2'), 'R1 does not show the newest requirement score')

  // v0.7.0 #16: the review section offers the two panel actions, and the
  // "allow once" button only appears while the gate is actually locked.
  const panelActions = []
  const actionTree = renderDeep(orchestrationBody.component.preview(
    { ...historySnapshot, reviewGate: 'failed' },
    { onAction: action => panelActions.push(action) },
  ))
  const miniButtons = collectNodes(actionTree, node => node.props?.className === 'dsh-orch-mini')
  assert.deepEqual(miniButtons.map(node => node.children[0]), ['重置审查会话', '本次放行'])
  for (const button of miniButtons) button.props.onClick()
  assert.deepEqual(panelActions, ['reset_review', 'bypass_gate'])

  const passedGateTree = renderDeep(orchestrationBody.component.preview(
    { ...historySnapshot, reviewGate: 'passed' },
    { onAction: () => {} },
  ))
  assert.equal(
    collectNodes(passedGateTree, node => node.props?.className === 'dsh-orch-mini').length,
    1,
    'an unlocked gate only offers the reset action',
  )

  // A locked gate before the first review has no trail to reset, but the user
  // must still be able to release it.
  const lockedNoTrail = renderDeep(orchestrationBody.component.preview(
    { active: true, seats: [], reviewGate: 'needs_review', reviewHistory: [] },
    { onAction: () => {} },
  ))
  assert.deepEqual(
    collectNodes(lockedNoTrail, node => node.props?.className === 'dsh-orch-mini').map(node => node.children[0]),
    ['本次放行'],
    'a locked gate without history still offers the bypass',
  )

  // An already released gate (exhausted) offers nothing to bypass.
  const exhaustedTree = renderDeep(orchestrationBody.component.preview(
    { ...historySnapshot, reviewGate: 'exhausted' },
    { onAction: () => {} },
  ))
  assert.equal(
    collectNodes(exhaustedTree, node => node.props?.className === 'dsh-orch-mini').length,
    1,
    'an exhausted gate only offers the reset action',
  )

  // v0.7.1 #20: a round with a known previous rate reports the delta.
  const trendSnapshot = {
    ...historySnapshot,
    reviewHistory: [
      { ...historySnapshot.reviewHistory[0], cacheHitRate: 12 },
      { ...historySnapshot.reviewHistory[1], cacheHitRate: 52 },
    ],
  }
  const trendTree = renderDeep(orchestrationBody.component.preview(trendSnapshot, {}))
  const trendRounds = collectNodes(trendTree, node => node.props?.className === 'dsh-orch-review-round')
  assert.ok(String(trendRounds[1].props.title ?? '').includes('(+40)'), 'the trail shows the cache delta')

  // v0.7.1 #20: the trail carries the per-round cache trend, and the panel can
  // export this round (or one finding) as Markdown.
  const copied = []
  const previousClipboard = globalThis.navigator.clipboard
  globalThis.navigator.clipboard = { writeText: (text) => { copied.push(text) } }
  try {
    const exportTree = renderDeep(orchestrationBody.component.preview(historySnapshot, {}))
    const rounds = collectNodes(exportTree, node => node.props?.className === 'dsh-orch-review-round')
    assert.ok(String(rounds[0].props.title ?? '').includes('缓存 12%'), 'the first round reports its cache rate')

    const summaryButton = collectNodes(exportTree, node =>
      node.props?.className === 'dsh-orch-copy' && String(node.children?.[0] ?? '').includes('摘要'))[0]
    assert.ok(summaryButton, 'the panel offers a round-summary export')
    summaryButton.props.onClick()
    const summary = copied.at(-1)
    assert.ok(summary.startsWith('## Orchestrator round summary'))
    assert.ok(summary.includes('### Plan'))
    assert.ok(summary.includes('### Decisions'))
    assert.ok(summary.includes('### Review'))
    assert.ok(summary.includes('Verdict: PASS'))
    assert.ok(summary.includes('### Usage'))
    assert.ok(summary.includes('Planner:'), 'the usage section is exported')
    assert.ok(!summary.includes('forSession'), 'no internal snapshot fields leak into the export')
    assert.ok(!summary.includes('liveness'), 'no internal transport fields leak into the export')

    const findingTree = renderDeep(orchestrationBody.component.preview(historySnapshot, { reviewIndex: 0 }))
    const findingButton = collectNodes(findingTree, node =>
      node.props?.className === 'dsh-orch-copy' && node.props['aria-label'] === '复制问题')[0]
    assert.ok(findingButton, 'each finding offers a copy action')
    findingButton.props.onClick()
    const findingText = copied.at(-1)
    assert.ok(findingText.includes('[major] app.js No test covers subtract'))
  } finally {
    if (previousClipboard === undefined) delete globalThis.navigator.clipboard
    else globalThis.navigator.clipboard = previousClipboard
  }
}

// ---------------------------------------------------------------------------
// A small harness for the parts of the browser half that only make sense with
// re-renders: stateful hooks, effects that actually run, captured window
// listeners and captured timers. The stub React above renders once with no-op
// state, which cannot exercise `useEffect`-driven behaviour.
// ---------------------------------------------------------------------------
function loadClientWithHooks(fetchImpl) {
  const listeners = new Map()
  const timers = []
  const win = {
    __ModuleLoader__: { load(mod) { registeredModule = mod } },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout(fn, delay) {
      const handle = { fn, delay, cleared: false }
      timers.push(handle)
      return handle
    },
    clearTimeout(handle) {
      if (handle !== null && typeof handle === 'object') handle.cleared = true
    },
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
  }
  globalThis.window = win
  if (typeof fetchImpl === 'function') globalThis.fetch = fetchImpl
  vm.runInThisContext(clientSource, { filename: 'client.js' })

  // One slot array per hook index, like #6's stub, plus stable `useRef` values
  // (a ref is a per-instance identity, so it must survive a re-render).
  const slots = []
  let cursor = 0
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(init) {
      const index = cursor++
      if (slots[index] === undefined) {
        slots[index] = { kind: 'state', value: typeof init === 'function' ? init() : init }
      }
      const slot = slots[index]
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useEffect(fn) { fn() },
    useMemo: (fn) => fn(),
    useRef(init) {
      const index = cursor++
      if (slots[index] === undefined) slots[index] = { kind: 'ref', current: init }
      return slots[index]
    },
  }
  const plugin = registeredModule.factory((id) => {
    if (id === 'react') return react
    if (id === 'react-dom') return ReactDOMStub
    throw new Error(`Unexpected require: ${id}`)
  })
  const registrations = []
  const slotCtx = {
    ...ctx,
    slots: {
      inject: (_name, factory) => factory(),
      register(opts, component) {
        registrations.push({ opts, component })
        return () => {}
      },
    },
    inject() {},
    get: service => ctx.get(service),
  }
  plugin.apply(slotCtx)

  const walk = (el) => {
    if (el === null || el === undefined || typeof el !== 'object') return el
    if (Array.isArray(el)) return el.map(walk)
    if (el.type === react.Fragment) return (el.children ?? []).map(walk)
    if (typeof el.type === 'function') {
      if (typeof harness.onElement === 'function') harness.onElement(el)
      const out = el.type(el.props)
      return walk(out)
    }
    // Stand in for the DOM ref React would attach: the dialog's Tab loop reads
    // `dialogRef.current.querySelectorAll`.
    if (el.props?.role === 'dialog' && el.props?.ref !== null && typeof el.props?.ref === 'object') {
      el.props.ref.current = harness.dialogContainer
    }
    if (Array.isArray(el.children)) return { ...el, children: el.children.map(walk) }
    return el
  }
  const harness = {
    win,
    react,
    listeners,
    timers,
    registrations,
    dialogContainer: { querySelectorAll: () => [] },
    onElement: undefined,
    render(el) {
      cursor = 0
      listeners.delete('keydown')
      return walk(el)
    },
    slot(name, key) {
      return registrations.find(item => item.opts.name === name && (key === undefined || item.opts.key === key))
    },
  }
  return harness
}

const flushAsync = async () => {
  for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
}

const nodeText = tree => JSON.stringify(tree)
const findRoleTab = tree => collectNodes(tree, node => node.props?.role === 'tab')

// 8. v0.6.6 #13: the settings dialog words its hints like the runtime behaves,
// and Tab / Shift+Tab are trapped inside the overlay.
{
  const fallbackFetch = globalThis.fetch
  const harness = loadClientWithHooks(fallbackFetch)
  try {
    const hero = harness.slot('conversation.hero.options').component
    let tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const pill = findByClass(tree, 'dsh-orch-pill')
    assert.ok(pill, 'the hero pill renders')
    pill.props.onClick()

    await flushAsync()
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const dialogText = nodeText(tree)
    assert.ok(dialogText.includes('Orchestrator 双模型设置'), 'the dialog opens on the primary host')
    assert.ok(
      dialogText.includes('连续 3 次 Shell 命令失败'),
      'the stall hint mentions the edit-test loop the runtime actually detects',
    )

    // v0.7.0 #15: the stage-effort block is collapsed by default, expands to one
    // row per role, and every change is persisted through /select.
    const posted = []
    const baseFetch = globalThis.fetch
    // A tiny stateful pairing store: save/delete change the list and /state
    // reflects it, so the dialog's refresh can be observed.
    let stubProfiles = [{ id: 'p1', name: 'Pair A' }]
    globalThis.fetch = async (url, init) => {
      const target = String(url)
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
      posted.push({ url: target, body })
      if (target.includes('/api/orchestrator-mode/profiles') && init?.method === 'POST') {
        if (body?.action === 'delete') stubProfiles = stubProfiles.filter(entry => entry.id !== body.id)
        if (body?.action === 'save') stubProfiles = [...stubProfiles, { id: `s${stubProfiles.length}`, name: body.name }]
        return { ok: true, status: 200, json: async () => ({ ok: true, profiles: stubProfiles }) }
      }
      const response = await baseFetch(url, init)
      if (!target.includes('/api/orchestrator-mode/state')) return response
      const data = await response.json()
      return { ...response, json: async () => ({ ...data, profiles: stubProfiles }) }
    }
    const rolesToggle = collectNodes(tree, node => node.props?.className === 'dsh-orch-roles-toggle')[0]
    assert.ok(rolesToggle, 'the stage-effort section renders')
    assert.ok(nodeText(rolesToggle).includes('按阶段微调推理强度'))
    assert.equal(
      collectNodes(tree, node => node.props?.className === 'dsh-orch-role-select').length,
      0,
      'the section starts collapsed',
    )
    rolesToggle.props.onClick()
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const roleSelects = collectNodes(tree, node => node.props?.className === 'dsh-orch-role-select')
    assert.equal(roleSelects.length, 4)
    const reviewSelect = roleSelects[3] ?? roleSelects.at(-1)
    reviewSelect.props.onChange({ target: { value: 'high' } })
    await flushAsync()
    const roleWrite = posted.find(entry => entry.url.endsWith('/api/orchestrator-mode/select'))
    assert.ok(roleWrite, 'a stage effort change is written through /select')
    assert.deepEqual(roleWrite.body.roleEfforts, { review: 'high' })

    // v0.7.1 #19: saved pairings can be applied to this chat. Re-render once the
    // dialog's state fetch has settled so the options are the route's list.
    await flushAsync()
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const profileSelect = collectNodes(tree, node => node.props?.className === 'dsh-orch-profile-select')[0]
    assert.ok(profileSelect, 'the saved-pairing row renders')
    assert.equal(
      collectNodes(profileSelect, node => node.type === 'option').length,
      2,
      'one saved pairing plus the placeholder',
    )
    profileSelect.props.onChange({ target: { value: 'p1' } })
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const applyButton = collectNodes(tree, node =>
      node.props?.className === 'dsh-orch-mini' && String(node.children?.[0] ?? '') === '应用')[0]
    assert.ok(applyButton, 'a pairing can be applied')
    applyButton.props.onClick()
    await flushAsync()
    assert.ok(
      posted.some(entry => entry.url.endsWith('/profiles') && entry.body?.action === 'apply' && entry.body?.id === 'p1'),
      'applying a pairing posts to /profiles',
    )

    const nameInput = collectNodes(tree, node => node.props?.className === 'dsh-orch-profile-name')[0]
    assert.ok(nameInput, 'a pairing name can be typed')
    nameInput.props.onChange({ target: { value: 'Pair B' } })
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const saveButton = collectNodes(tree, node =>
      node.props?.className === 'dsh-orch-mini' && String(node.children?.[0] ?? '') === '存为预设')[0]
    assert.ok(saveButton)
    saveButton.props.onClick()
    await flushAsync()
    assert.ok(
      posted.some(entry => entry.url.endsWith('/profiles') && entry.body?.action === 'save' && entry.body?.name === 'Pair B'),
      'saving a pairing posts the current setup',
    )

    // Deleting a pairing refreshes the dialog's cached state immediately.
    const reselect = collectNodes(tree, node => node.props?.className === 'dsh-orch-profile-select')[0]
    reselect.props.onChange({ target: { value: 'p1' } })
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const deleteButton = collectNodes(tree, node =>
      node.props?.className === 'dsh-orch-mini' && String(node.children?.[0] ?? '') === '删除')[0]
    assert.ok(deleteButton, 'a selected pairing can be deleted')
    const stateFetchesBefore = posted.filter(entry => entry.url.includes('/api/orchestrator-mode/state')).length
    deleteButton.props.onClick()
    await flushAsync()
    const deleteEntry = posted.filter(entry => entry.url.endsWith('/profiles') && entry.body?.action === 'delete').at(-1)
    assert.ok(deleteEntry, 'deleting a pairing posts to /profiles')
    assert.ok(
      posted.filter(entry => entry.url.includes('/api/orchestrator-mode/state')).length > stateFetchesBefore,
      'the dialog refreshes its state right after a delete',
    )
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const afterDelete = collectNodes(tree, node => node.props?.className === 'dsh-orch-profile-select')[0]
    const remainingNames = collectNodes(afterDelete, node => node.type === 'option')
      .map(option => String(nodeText(option)))
    assert.equal(remainingNames.some(name => name.includes('Pair A')), false, 'the deleted pairing disappears')
    assert.equal(remainingNames.some(name => name.includes('Pair B')), true, 'the other pairing survives')

    // v0.7.1 #20: the advanced section is collapsed, validates through /select.
    const advancedToggle = collectNodes(tree, node =>
      node.props?.className === 'dsh-orch-roles-toggle' && nodeText(node).includes('高级设置'))[0]
    assert.ok(advancedToggle, 'the advanced section renders collapsed')
    assert.equal(
      collectNodes(tree, node => node.props?.type === 'number').length,
      0,
      'advanced inputs stay hidden until expanded',
    )
    advancedToggle.props.onClick()
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const numberInputs = collectNodes(tree, node => node.props?.type === 'number')
    assert.equal(numberInputs.length, 6, 'six numeric runtime overrides (including the two budget limits)')
    assert.equal(numberInputs[0].props.min, 1, 'the input carries its lower bound')
    assert.equal(numberInputs[0].props.max, 10, 'the input carries its upper bound')
    // The value is edited as a draft and committed on blur, so a half-typed
    // number is never posted (which the route would reject with 400).
    numberInputs[0].props.onChange({ target: { value: '4' } })
    numberInputs[0].props.onBlur()
    await flushAsync()
    assert.equal(
      posted.filter(entry => entry.url.endsWith('/select')).some(entry => entry.body?.advanced?.maxReviewRounds === 4),
      true,
      'the committed draft replaces the override',
    )
    // An out-of-range draft is dropped locally instead of producing a 400.
    numberInputs[0].props.onChange({ target: { value: '99' } })
    numberInputs[0].props.onBlur()
    await flushAsync()
    assert.equal(
      posted.filter(entry => entry.url.endsWith('/select')).some(entry => entry.body?.advanced?.maxReviewRounds === 99),
      false,
      'an out-of-range draft is not posted',
    )
    const tokenBudgetInput = numberInputs.find(input => input.props.max === 100000000)
    assert.ok(tokenBudgetInput, 'the token budget input is rendered')
    tokenBudgetInput.props.onChange({ target: { value: '5' } })
    tokenBudgetInput.props.onBlur()
    await flushAsync()
    assert.equal(
      posted.some(entry => entry.url.endsWith('/select') && entry.body?.advanced?.maxTokensPerTask === 5),
      true,
      'the optional budget value is committed',
    )
    tokenBudgetInput.props.onChange({ target: { value: '' } })
    tokenBudgetInput.props.onBlur()
    await flushAsync()
    assert.equal(
      posted.some(entry => entry.url.endsWith('/select') && entry.body?.advanced?.maxTokensPerTask === null),
      true,
      'clearing an optional budget input posts null so the limit can be removed',
    )
    globalThis.fetch = baseFetch

    // Switch to the Executor tab; its note must describe the real scope rules.
    const executorTab = findRoleTab(tree).find(node => nodeText(node).includes('执行器模型'))
    assert.ok(executorTab, 'the executor tab renders')
    executorTab.props.onClick()
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    assert.ok(
      nodeText(tree).includes('默认只作用于当前对话'),
      'the executor note no longer claims a silent global default change',
    )

    const first = { name: 'first', focused: false, focus() { this.focused = true } }
    const middle = { name: 'middle', focused: false, focus() { this.focused = true } }
    const last = { name: 'last', focused: false, focus() { this.focused = true } }
    harness.dialogContainer = { querySelectorAll: () => [first, middle, last] }
    tree = harness.render(hero({ sessionId: 'blank-orch' }))
    const onKey = harness.listeners.get('keydown')
    assert.ok(typeof onKey === 'function', 'the dialog key handler is registered')

    const press = (overrides) => {
      const event = { key: 'Tab', shiftKey: false, prevented: false, preventDefault() { this.prevented = true }, ...overrides }
      onKey(event)
      return event
    }

    documentStub.activeElement = last
    const fromLast = press({ target: last })
    assert.equal(fromLast.prevented, true, 'Tab on the last control is intercepted')
    assert.equal(first.focused, true, 'Tab wraps to the first control')

    first.focused = false
    documentStub.activeElement = first
    const fromFirst = press({ target: first, shiftKey: true })
    assert.equal(fromFirst.prevented, true, 'Shift+Tab on the first control is intercepted')
    assert.equal(last.focused, true, 'Shift+Tab wraps to the last control')

    documentStub.activeElement = middle
    const fromMiddle = press({ target: middle })
    assert.equal(fromMiddle.prevented, false, 'Tab in the middle is left to the browser')

    middle.focused = false
    documentStub.activeElement = undefined
    const fromOutside = press({ target: {} })
    assert.equal(fromOutside.prevented, true, 'focus outside the dialog is pulled back in')
    assert.equal(first.focused, true)
    delete documentStub.activeElement
  } finally {
    globalThis.fetch = fallbackFetch
  }
}

// 9. v0.6.6 #13: the finished-review dock banner hides itself on a timer, and the
// interrupt hint uses the host's real per-call timeout.
{
  const fallbackFetch = globalThis.fetch
  const actionCalls = []
  const harness = loadClientWithHooks(async (url, init) => {
    if (String(url).includes('/api/orchestrator-mode/action')) {
      actionCalls.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)))
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    const special = String(url).includes('banner-orch')
      ? { live: { status: 'review_pass', kind: 'review', provider: 'mock', model: 'top-tier', summary: 'ok', updatedAt: Date.now() } }
      : String(url).includes('dock-orch')
        ? { timeoutSeconds: 120, live: { status: 'running', kind: 'plan', provider: 'mock', model: 'top-tier', startedAt: Date.now() - 60_000 } }
        : {}
    return {
      ok: true,
      status: 200,
      json: async () => ({
        active: true,
        isBlank: false,
        selection: { provider: 'mock', model: 'top-tier' },
        requireReview: true,
        autoStallIntervention: true,
        timeoutSeconds: 300,
        providers: [],
        ...special,
      }),
    }
  })
  try {
    const dock = harness.slot('conversation.composer.dock').component
    const renderDock = sessionId => harness.render(dock({ sessionId }))

    renderDock('dock-orch')
    await flushAsync()
    const runningTree = renderDock('dock-orch')
    const runningText = nodeText(runningTree)
    assert.ok(runningText.includes('单次最长 2 分钟'), 'the interrupt hint follows the configured timeout')
    assert.ok(!runningText.includes('单次最长 5 分钟'), 'the hard-coded five minutes is gone')

    // v0.7.0 #16: the running dock can stop just this call.
    const stopButton = collectNodes(runningTree, node => node.props?.['aria-label'] === '停止调用')[0]
    assert.ok(stopButton, 'a running call offers a stop control')
    stopButton.props.onClick()
    await flushAsync()
    assert.deepEqual(actionCalls, [{ sessionId: 'dock-orch', action: 'interrupt' }])

    harness.timers.length = 0
    renderDock('banner-orch')
    await flushAsync()
    const bannerTree = renderDock('banner-orch')
    assert.ok(nodeText(bannerTree).includes('最终审查通过'), 'a finished review renders a banner')
    const bannerTimer = harness.timers.find(timer => timer.delay > 14_000 && timer.delay <= 15_100)
    assert.ok(bannerTimer, 'the banner schedules its own hide timer')

    const realNow = Date.now
    Date.now = () => realNow() + 16_000
    try {
      const expired = nodeText(renderDock('banner-orch'))
      assert.ok(!expired.includes('最终审查通过'), 'the banner is gone once its window has passed')
    } finally {
      Date.now = realNow
    }
  } finally {
    globalThis.fetch = fallbackFetch
  }
}

// 10. v0.6.6 #13: the panel follows the newest review round unless the reader
// pinned one, and the page remounts when the conversation changes.
{
  const fallbackFetch = globalThis.fetch
  const harness = loadClientWithHooks(fallbackFetch)
  try {
    const body = harness.slot('sidebar.right.pane.tab', '@fuyu1993/dsh-orchestrator-mode/orchestration')
    assert.ok(body, 'the orchestration page is registered')
    const snapshotWith = rounds => ({
      active: true,
      seats: [],
      reviewHistory: Array.from({ length: rounds }, (_, index) => ({
        verdict: index === 0 ? 'fail' : 'pass',
        summary: `round ${index + 1}`,
        round: index + 1,
      })),
      review: { verdict: 'pass', summary: `round ${rounds}`, round: rounds },
    })
    const renderPanel = rounds => harness.render(body.component.preview(snapshotWith(rounds)))
    const trailButtons = tree => collectNodes(tree, node => node.props?.className === 'dsh-orch-review-round')

    let tree = renderPanel(2)
    assert.equal(trailButtons(tree).length, 2)
    assert.equal(trailButtons(tree)[1].props['data-selected'], true, 'the newest round is selected by default')

    trailButtons(tree)[0].props.onClick()
    tree = renderPanel(2)
    assert.equal(trailButtons(tree)[0].props['data-selected'], true, 'a manual pick holds while the trail is unchanged')

    tree = renderPanel(3)
    assert.equal(trailButtons(tree).length, 3)
    assert.equal(trailButtons(tree)[2].props['data-selected'], true, 'a new round retires the pin and follows the latest')

    // Every panel is keyed by its conversation, so switching chats remounts it
    // instead of reusing the previous chat's round selection.
    let capturedKey
    harness.onElement = (node) => {
      if (node.type.name === 'OrchestrationPanelView') capturedKey = node.props?.key
    }
    const pageProps = { sessionId: 'active-orch', tab: { visible: true, actions: { close() {} } } }
    harness.render(body.component(pageProps))
    await flushAsync()
    harness.render(body.component(pageProps))
    assert.equal(capturedKey, 'active-orch', 'the panel view is keyed by session id')
  } finally {
    globalThis.fetch = fallbackFetch
  }
}

// 11. v0.9.0: cost/savings, budget warning, metrics view and the three export
// templates are rendered from explicit snapshot fields only.
{
  const snapshot = {
    sessionId: 'active-orch',
    active: true,
    seats: [
      { role: 'planner', provider: 'mock', model: 'top-tier', name: 'TopTier', calls: 1, inputTokens: 100, outputTokens: 20, cost: { amount: 0.02328, currency: 'USD', formatted: '$0.0233' } },
      { role: 'executor', provider: 'mock', model: 'fast-exec', name: 'FastExec', calls: 1, inputTokens: 200, outputTokens: 50, cost: { amount: 0.003, currency: 'USD', formatted: '$0.00300' } },
    ],
    costs: {
      planner: { amount: 0.02328, currency: 'USD', formatted: '$0.0233' },
      executor: { amount: 0.003, currency: 'USD', formatted: '$0.00300' },
      task: { amount: 0.0294, currency: 'USD', formatted: '$0.0294' },
      turn: { actual: 0.02628, counterfactual: 0.05328, saved: 0.027, savingPercent: 50.675, currency: 'USD', formattedActual: '$0.0263', formattedCounterfactual: '$0.0533', formattedSaved: '$0.0270' },
    },
    budget: { status: 'warning', percent: '90%', ratio: 0.9, reason: 'tokens', action: 'downgrade' },
    plan: { text: 'Plan mentions replayState and live values' },
    attributions: [{ subagentId: 'sub-a', task: 'Change a', paths: ['a.js'] }],
    metrics: {
      enabled: true,
      groups: [{
        key: 'p-ui', presetId: 'p-ui', tasks: 3, firstPassRate: 66.7,
        avgReviewRounds: 1.33, cacheHitRate: 50, avgCostFormatted: '$0.0100',
      }],
    },
    review: {
      verdict: 'pass_with_notes', summary: 'Looks good', provider: 'mock', model: 'top-tier',
      round: 2, reviewTier: 'standard',
      requirements: { satisfied: 1, total: 2, issues: [{ status: 'missing', requirement: 'Add a test' }] },
      findings: [{ severity: 'minor', file: 'app.js', line: 2, problem: 'Nit to fix', source: 'secondary' }],
      secondaryReview: { provider: 'mock', model: 'reviewer-2', verdict: 'fail', findingCount: 1 },
      conflicts: [{ file: 'app.js', primary: 'none', secondary: 'minor' }],
      replayState: 'must-not-leak',
    },
    reviewGate: 'passed',
    replayState: 'must-not-leak',
  }
  const panelTree = renderDeep(orchestrationBody.component.preview(snapshot, { onAction: () => {} }))
  const panelText = JSON.stringify(panelTree)
  for (const expected of ['$0.0233', '$0.00300', '$0.0533', '50.7%', '预算预警', '统计', 'p-ui', '66.7%', '清空统计', '子代理归因', '#sub-a', 'a.js', '副审: mock/reviewer-2', '审查分歧', '主审 none / 副审 minor', 'finding 来源: 副审']) {
    assert.ok(panelText.includes(expected), `the cost/budget/stats panel shows ${expected}`)
  }
  assert.ok(panelText.includes('$0.0263'), 'the actual turn cost is shown')
  assert.ok(panelText.includes('$0.0294'), 'the task estimate is shown')
  assert.equal(panelText.includes('must-not-leak'), false, 'internal snapshot fields never render')
  const budgetNode = collectNodes(panelTree, node => node.props?.['data-budget'] === 'warning')[0]
  assert.ok(budgetNode, 'the budget warning is marked for styling')
  const clearButton = collectNodes(panelTree, node =>
    node.props?.className === 'dsh-orch-mini' && String(node.children?.[0] ?? '') === '清空统计')[0]
  assert.ok(clearButton, 'the stats view offers a clear action')

  const actions = []
  const actionTree = renderDeep(orchestrationBody.component.preview(snapshot, { onAction: action => actions.push(action) }))
  const clear = collectNodes(actionTree, node =>
    node.props?.className === 'dsh-orch-mini' && String(node.children?.[0] ?? '') === '清空统计')[0]
  clear.props.onClick()
  assert.deepEqual(actions, ['clear_metrics'])

  const copied = []
  const previousClipboard = globalThis.navigator.clipboard
  globalThis.navigator.clipboard = { writeText: (text) => { copied.push(text) } }
  try {
    const exportTree = renderDeep(orchestrationBody.component.preview(snapshot, { onAction: () => {} }))
    const prButton = collectNodes(exportTree, node =>
      node.props?.className === 'dsh-orch-copy' && String(node.children?.[0] ?? '') === '复制 PR 描述')[0]
    assert.ok(prButton, 'the panel offers a PR-description export')
    prButton.props.onClick()
    const pr = copied.at(-1)
    assert.ok(pr.includes('## 变更概述'))
    assert.ok(pr.includes('## 需求核对'))
    assert.ok(pr.includes('## 审查结论'))
    assert.ok(pr.includes('## 剩余 minor 项'))
    assert.ok(pr.includes('Nit to fix'))
    assert.ok(!pr.includes('must-not-leak'), 'the PR template never serializes internal fields')
    assert.ok(!pr.includes('replayState'))
    const trailerButton = collectNodes(exportTree, node =>
      node.props?.className === 'dsh-orch-copy' && String(node.children?.[0] ?? '') === '复制提交尾注')[0]
    assert.ok(trailerButton, 'the panel offers a commit-trailer export')
    trailerButton.props.onClick()
    const trailer = copied.at(-1)
    assert.ok(trailer.includes('Reviewed-by: Orchestrator mock/top-tier'))
    assert.ok(trailer.includes('Orchestrator-Verdict: pass_with_notes'))
    assert.ok(trailer.includes('Orchestrator-Round: 2'))
    assert.ok(trailer.includes('Orchestrator-Tier: standard'))
    assert.ok(!trailer.includes('must-not-leak'))
    const summaryButton = collectNodes(exportTree, node =>
      node.props?.className === 'dsh-orch-copy' && String(node.children?.[0] ?? '').includes('摘要'))[0]
    assert.ok(summaryButton, 'the summary export is still available')
    summaryButton.props.onClick()
    const summaryText = copied.at(-1)
    assert.ok(summaryText.includes('[redacted]'), 'the summary template scrubs internal field names')
    assert.ok(!summaryText.includes('replayState'))
    assert.ok(!summaryText.includes('live values'))
  } finally {
    if (previousClipboard === undefined) delete globalThis.navigator.clipboard
    else globalThis.navigator.clipboard = previousClipboard
  }
}

// 12. v0.9.0: a budget warning still renders in the Dock after a refresh or
// restart even when there is no active live status yet.
{
  const fallbackFetch = globalThis.fetch
  const harness = loadClientWithHooks(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      active: true,
      isBlank: false,
      selection: { provider: 'mock', model: 'top-tier' },
      timeoutSeconds: 300,
      providers: [],
      budget: { status: 'warning', percent: '90%', reason: 'tokens' },
    }),
  }))
  try {
    const dock = harness.slot('conversation.composer.dock').component
    harness.render(dock({ sessionId: 'budget-dock-only' }))
    await flushAsync()
    const tree = harness.render(dock({ sessionId: 'budget-dock-only' }))
    assert.ok(nodeText(tree).includes('预算预警'), 'a budget-only dock is visible without a live status')
  } finally {
    globalThis.fetch = fallbackFetch
  }
}

console.log('orchestrator-mode client tests passed')
