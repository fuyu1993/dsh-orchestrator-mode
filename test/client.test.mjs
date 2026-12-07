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

// 1. All expected slots and /orchestrator command are registered
assert.ok(findSlot('conversation.hero.options'))
assert.ok(findSlot('conversation.input.model.options'))
assert.ok(findSlot('conversation.session.header.actions'))
assert.ok(findSlot('conversation.composer.dock'))
assert.ok(findSlot('tool.call.toolview', 'orchestrator_plan'))
assert.ok(findSlot('tool.call.toolview', 'orchestrator_decide'))
assert.ok(findSlot('tool.call.toolview', 'orchestrator_review'))
assert.ok(commands.has('orchestrator'))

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
