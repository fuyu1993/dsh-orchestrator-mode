import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// Renders the orchestration panel preview from client.js. Only enough of the
// browser/runtime stubs to exercise FindingRow, the plan step list and the
// review-trail tooltip (see test/client.test.mjs for the full harness).
const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

let registeredModule
globalThis.window = {
  __ModuleLoader__: { load(mod) { registeredModule = mod } },
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: () => 1,
  clearTimeout: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
}
globalThis.document = {
  visibilityState: 'visible',
  body: {},
  head: { appendChild: () => {} },
  createElement: () => ({ setAttribute: () => {}, textContent: '', remove: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
}
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })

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
const ReactDOMStub = { createPortal: (node) => node }
const plugin = registeredModule.factory((id) => {
  if (id === 'react') return ReactStub
  if (id === 'react-dom') return ReactDOMStub
  throw new Error(`Unexpected require: ${id}`)
})

const slotRegistrations = []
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
    if (Array.isArray(deps) && deps.includes('commandUi')) fn(ctx)
  },
  get(service) {
    if (service === 'commandUi') return { register: () => () => {} }
    if (service === 'sidebarRightTabs') return { register: () => () => {} }
    if (service === 'sidebarRight') return { openTab: () => {} }
    if (service === 'sessions') {
      return {
        list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
        subagentAddress: () => undefined,
      }
    }
    return undefined
  },
}
plugin.apply(ctx)

const orchestrationBody = slotRegistrations.find(entry =>
  entry.opts.name === 'sidebar.right.pane.tab'
  && entry.opts.key === '@fuyu1993/dsh-orchestrator-mode/orchestration')
assert.ok(orchestrationBody, 'the orchestration sidebar tab is registered')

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

function preview(snapshot, options = {}) {
  return renderDeep(orchestrationBody.component.preview({ active: true, seats: [], steps: [], todos: [], ...snapshot }, options))
}

// ---------------------------------------------------------------------------
// #6 Finding status badges, resolved group, dispute red-flag
// ---------------------------------------------------------------------------
{
  const tree = preview({
    reviewGate: 'failed',
    review: {
      verdict: 'fail',
      summary: 'Two problems remain.',
      findings: [
        { severity: 'major', file: 'app.js', line: 1, problem: 'Brand new problem', status: 'new', roundsOpen: 1 },
        {
          severity: 'major', file: 'app.js', line: 2, problem: 'Older problem', status: 'persisting', roundsOpen: 2,
          anchored: false, anchorReason: "file is not part of this round's evidence: ghost.js",
          dispute: { status: 'upheld', reason: 'It is tested elsewhere', note: 'the suite only covers add' },
        },
      ],
      resolvedFindings: [
        { severity: 'minor', file: 'app.js', line: 3, problem: 'Fixed problem', status: 'resolved', roundsOpen: 2, resolvedRound: 3 },
        { severity: 'major', file: 'app.js', problem: 'Withdrawn problem', status: 'withdrawn', roundsOpen: 1, resolvedRound: 4, dispute: { status: 'withdrawn', note: 'wrong file' } },
      ],
    },
  })
  const text = JSON.stringify(tree)
  for (const expected of ['新增', '未解决 ×2', '已解决 2', '已撤回', 'Fixed problem', 'Withdrawn problem', '申诉已维持', '证据未锚定', 'ghost.js']) {
    assert.ok(text.includes(expected), `the review panel shows ${expected}`)
  }
  const badges = collectNodes(tree, node => node.props?.className === 'dsh-orch-finding-status')
  assert.deepEqual(badges.map(node => node.children[0]), ['新增', '未解决 ×2', '已解决', '已撤回'])
  const disputed = collectNodes(tree, node => node.props?.['data-dispute'] === 'upheld')
  assert.equal(disputed.length, 1, 'an upheld dispute marks its finding row')
  assert.equal(disputed[0].props.style.color, '#dc2626', 'the upheld dispute row is red')
  assert.equal(collectNodes(tree, node => node.props?.className === 'dsh-orch-finding').length, 4,
    'two active + two resolved/withdrawn finding rows render')

  // Old records without statuses render no status badge.
  const legacyTree = preview({
    review: { verdict: 'pass', findings: [{ severity: 'minor', problem: 'Old format finding' }] },
  })
  assert.equal(collectNodes(legacyTree, node => node.props?.className === 'dsh-orch-finding-status').length, 0)
  assert.ok(JSON.stringify(legacyTree).includes('Old format finding'))
}

// ---------------------------------------------------------------------------
// #6 Review-trail tooltip reports the resolved count for each round
// ---------------------------------------------------------------------------
{
  const tree = preview({
    reviewHistory: [
      {
        verdict: 'fail', summary: 'First round', round: 1,
        findings: [{ severity: 'major', problem: 'One issue', status: 'new', roundsOpen: 1 }],
        resolvedFindings: [{ severity: 'major', problem: 'Resolved earlier', status: 'resolved', resolvedRound: 1 }],
      },
      { verdict: 'pass', summary: 'Second round', round: 2, findings: [], resolvedFindings: [] },
    ],
  })
  const rounds = collectNodes(tree, node => node.props?.className === 'dsh-orch-review-round')
  assert.equal(rounds.length, 2)
  assert.ok(String(rounds[0].props.title ?? '').includes('已解决 1'), 'round 1 tooltip shows one resolved finding')
  assert.ok(String(rounds[1].props.title ?? '').includes('已解决 0'), 'round 2 tooltip shows the resolved count even when zero')
}

// ---------------------------------------------------------------------------
// #10 Plan steps with ✓ / ⤼ 偏离 / – 跳过; old plans keep their text
// ---------------------------------------------------------------------------
{
  const steps = [
    { id: 'S1', text: 'Add the feature' },
    { id: 'S2', text: 'Add tests' },
    { id: 'S3', text: 'Run the checks' },
    { id: 'S4', text: 'Update the docs' },
  ]
  const tree = preview({
    plan: { text: '**Goal**\nShip it\n\nS1. Add the feature\nS2. Add tests\nS3. Run the checks\nS4. Update the docs', steps },
    review: {
      verdict: 'pass_with_notes', findings: [], summary: 'Mostly done.',
      planChecks: [
        { step: 'S1', status: 'done' },
        { step: 'S2', status: 'done' },
        { step: 'S3', status: 'deviated', note: 'targeted tests only' },
        { step: 'S4', status: 'skipped', note: 'docs follow-up' },
      ],
    },
  })
  const text = JSON.stringify(tree)
  for (const expected of ['Add the feature', 'Add tests', 'Run the checks', 'Update the docs', '✓', '⤼ 偏离', '– 跳过', 'targeted tests only', 'docs follow-up', 'Ship it']) {
    assert.ok(text.includes(expected), `the plan block shows ${expected}`)
  }
  const rows = collectNodes(tree, node => node.props?.className === 'dsh-orch-plan-step')
  assert.deepEqual(rows.map(node => [node.props['data-step'], node.props['data-status']]), [
    ['S1', 'done'], ['S2', 'done'], ['S3', 'deviated'], ['S4', 'skipped'],
  ], 'each planned step gets its planChecks status')
  assert.deepEqual(
    rows.map(node => collectNodes(node, child => child.props?.className === 'dsh-orch-plan-step-glyph')[0].children[0]),
    ['✓', '✓', '⤼ 偏离', '– 跳过'],
  )

  // Old-format plan (text only, no steps) still renders through PlanBlock.
  const legacy = preview({
    plan: { text: '**Legacy Goal**\n1. Do A\n2. Do B' },
    review: { verdict: 'pass', findings: [] },
  })
  const legacyText = JSON.stringify(legacy)
  assert.ok(legacyText.includes('Legacy Goal'))
  assert.ok(legacyText.includes('Do A'))
  assert.equal(collectNodes(legacy, node => node.props?.className === 'dsh-orch-plan-step').length, 0,
    'a plan without steps renders no structured step rows')
}

console.log('orchestrator-mode review-quality client tests passed')
