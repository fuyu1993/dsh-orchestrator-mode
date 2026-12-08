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
assert.equal(cmdOptions[0].id, '__open_dialog__')
assert.equal(cmdOptions[1].id, '__none__')
assert.ok(cmdOptions.some(o => o.id === 'mock/top-tier' && o.active === true))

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

console.log('orchestrator-mode client tests passed')
