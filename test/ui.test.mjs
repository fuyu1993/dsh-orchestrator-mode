import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-ui-test-'))

const { apply } = await import('../ui.js')
const { setLiveStatus } = await import('../state.js')

const routes = new Map()
const sessions = new Map()
sessions.set('session-blank', { header: { id: 'session-blank', agentPreset: 'orchestrator' }, snapshotEvents: () => [] })
sessions.set('session-active', {
  header: { id: 'session-active', agentPreset: 'orchestrator' },
  snapshotEvents: () => [
    { type: 'session/created', data: {} },
    { type: 'model/selection', data: { provider: 'mock', model: 'fast-exec', reasoningEffort: 'low' } },
    { type: 'user/message', data: { id: 'u1' } },
  ],
})
sessions.set('session-other', { header: { id: 'session-other', agentPreset: 'standard' }, snapshotEvents: () => [] })
sessions.set('session-switched', {
  header: { id: 'session-switched', agentPreset: 'standard' },
  snapshotEvents: () => [
    { type: 'session/created', data: {} },
    { type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } },
  ],
})
sessions.set('session-sub', {
  header: { id: 'session-sub', agentPreset: 'orchestrator', parentSession: 'session-active' },
  snapshotEvents: () => [],
})

const ctx = {
  effect(fn) { fn(); return () => {} },
  get(name) {
    if (name === 'webServer') return { register: (route) => { routes.set(route.path, route); return () => {} } }
    if (name === 'sessions') return { get: (id) => sessions.get(id) }
    if (name === 'llm') {
      return {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: async () => [
          { id: 'top-tier', name: 'TopTier', inputModalities: ['text', 'image'] },
          { id: 'fast-exec', name: 'FastExec' },
        ],
        resolveModelInfo: async (provider, model) => ({
          provider,
          id: model,
          name: model,
          context: { contextWindow: 64000 },
          inputModalities: model === 'top-tier' ? ['text', 'image'] : ['text'],
          reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
        }),
      }
    }
    return undefined
  },
}

apply(ctx)
assert.ok(routes.has('/api/orchestrator-mode/state'))
assert.ok(routes.has('/api/orchestrator-mode/events'))
assert.ok(routes.has('/api/orchestrator-mode/select'))

function request({ method = 'GET', url = '/', origin = 'http://127.0.0.1:51946', contentType = 'application/json', body, remote = '127.0.0.1' }) {
  return {
    method,
    url,
    headers: { origin, host: '127.0.0.1:51946', ...(contentType === undefined ? {} : { 'content-type': contentType }) },
    socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
}

function response() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers ?? {} },
    end(body) { out.body = body ?? '' },
  }
}

async function call(path, req) {
  const res = response()
  await routes.get(path).handler(req, res)
  return { ...res.out, json: res.out.body === '' ? undefined : JSON.parse(res.out.body) }
}

// 1. State reports active, isBlank, sessionModel, efforts, supportsImages, and live status
setLiveStatus('session-active', { status: 'running', kind: 'plan', provider: 'mock', model: 'top-tier', startedAt: Date.now() })
const stateBlank = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-blank' }))
assert.equal(stateBlank.status, 200)
assert.equal(stateBlank.json.active, true)
assert.equal(stateBlank.json.isBlank, true)
assert.deepEqual(stateBlank.json.providers[0].models[0].efforts, ['low', 'high'])
assert.equal(stateBlank.json.providers[0].models[0].supportsImages, true)

const stateActive = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0' }))
assert.equal(stateActive.json.active, true)
assert.equal(stateActive.json.isBlank, false)
assert.equal(stateActive.json.sessionModel.model, 'fast-exec')
assert.equal(stateActive.json.live.status, 'running')
assert.equal(stateActive.json.providers, undefined)

const stateOther = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-other' }))
assert.equal(stateOther.json.active, false)

const stateSwitched = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-switched' }))
assert.equal(stateSwitched.json.active, true)

const stateSub = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-sub' }))
assert.equal(stateSub.json.active, false)
assert.equal(stateSub.json.isSubagent, true)

// 2. Security guards: loopback + same-origin
const nonLoopback = await call('/api/orchestrator-mode/state', request({ remote: '10.0.0.5' }))
assert.equal(nonLoopback.status, 403)
const crossOrigin = await call('/api/orchestrator-mode/select', request({ method: 'POST', origin: 'https://evil.example', body: '{}' }))
assert.equal(crossOrigin.status, 403)

// 3. Global default + single-conversation Orchestrator override + Executor default
const setGlobal = await call('/api/orchestrator-mode/select', request({
  method: 'POST',
  body: JSON.stringify({ role: 'orchestrator', provider: 'mock', model: 'top-tier', reasoningEffort: 'high', scope: 'global' }),
}))
assert.equal(setGlobal.status, 200)
assert.equal(setGlobal.json.selection.model, 'top-tier')
assert.equal(setGlobal.json.selectionScope, 'global')

const setSingleChat = await call('/api/orchestrator-mode/select', request({
  method: 'POST',
  body: JSON.stringify({ sessionId: 'session-active', role: 'orchestrator', provider: 'mock', model: 'fast-exec', scope: 'session' }),
}))
assert.equal(setSingleChat.status, 200)
assert.equal(setSingleChat.json.selection.model, 'fast-exec')
assert.equal(setSingleChat.json.selectionScope, 'session')
assert.equal(setSingleChat.json.globalSelection.model, 'top-tier')

const setExecutor = await call('/api/orchestrator-mode/select', request({
  method: 'POST',
  body: JSON.stringify({ role: 'executor', provider: 'mock', model: 'fast-exec', reasoningEffort: 'low', scope: 'global' }),
}))
assert.equal(setExecutor.status, 200)
assert.equal(setExecutor.json.executorSelection.model, 'fast-exec')

// 4. Toggles
const setFlags = await call('/api/orchestrator-mode/select', request({
  method: 'POST',
  body: JSON.stringify({ sessionId: 'session-active', requireReview: false, autoStallIntervention: false }),
}))
assert.equal(setFlags.status, 200)
assert.equal(setFlags.json.requireReview, false)
assert.equal(setFlags.json.autoStallIntervention, false)

// 5. SSE events endpoint
const sseChunks = []
const sseRes = {
  writeHead() {},
  write(chunk) { sseChunks.push(chunk) },
  end() {},
}
const closeHandlers = []
const sseReq = {
  method: 'GET',
  url: '/api/orchestrator-mode/events?sessionId=session-active',
  socket: { remoteAddress: '127.0.0.1' },
  on(ev, fn) { if (ev === 'close') closeHandlers.push(fn) },
}
await routes.get('/api/orchestrator-mode/events').handler(sseReq, sseRes)
setLiveStatus('session-active', { status: 'review_pass', kind: 'review', provider: 'mock', model: 'top-tier', summary: 'ok' })
for (const fn of closeHandlers) fn()
assert.ok(sseChunks.some(c => c.includes('review_pass')))

console.log('orchestrator-mode UI tests passed')
