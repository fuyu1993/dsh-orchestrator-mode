import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-ui-test-'))

const { apply } = await import('../ui.js')
const {
  clearSessionOrchestration,
  freshStore,
  patchSessionOrchestration,
  recordTurnPlannerUsage,
  setLiveStatus,
  setTaskUsage,
  getRuntimeDefaults,
  setRuntimeDefaults,
  preferenceFilePath,
} = await import('../state.js')

const routes = new Map()
const sessions = new Map()
sessions.list = () => [...sessions.values()]
sessions.set('session-blank', { header: { id: 'session-blank', agentPreset: 'orchestrator' }, snapshotEvents: () => [] })
const activeEvents = [
  { seq: 0, time: 1000, type: 'session/created', data: {} },
  { seq: 1, time: 1100, type: 'model/selection', data: { provider: 'mock', model: 'fast-exec', reasoningEffort: 'low' } },
  { seq: 2, time: 1200, type: 'user/message', data: { id: 'u1' } },
  { seq: 3, time: 1300, type: 'turn/start', data: { turn: 1 } },
  {
    seq: 4,
    time: 1400,
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'c1', name: 'orchestrator_plan', arguments: JSON.stringify({ summary: 'plan please' }) },
  },
  {
    seq: 5,
    time: 1500,
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'c1',
        content: [{
          type: 'text',
          text: 'Orchestrator Plan · mock / top-tier\n\n**Goal**\n1. Do A\n2. Do B\n\nusage: 1200 in / 300 out\n\norchestrator so far: 1 call(s), 1.2k in, 300 out',
        }],
      },
    },
  },
  {
    seq: 6,
    time: 1600,
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'c2', name: 'read', arguments: JSON.stringify({ file_path: 'client.js' }) },
  },
  {
    seq: 7,
    time: 1700,
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'file body' }] } },
  },
  {
    seq: 8,
    time: 1800,
    type: 'todo/write',
    data: {
      todos: [
        { content: '实现编排面板', status: 'in_progress' },
        { content: '跑测试', status: 'pending' },
      ],
    },
  },
  {
    seq: 9,
    time: 1900,
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { inputTokens: 2000, outputTokens: 500 } },
  },
  {
    seq: 10,
    time: 2000,
    type: 'tool/call',
    data: {
      turn: 1,
      step: 2,
      callId: 'c3',
      name: 'orchestrator_review',
      arguments: JSON.stringify({ summary: 'done', verification: 'npm test' }),
    },
  },
  {
    seq: 11,
    time: 2100,
    type: 'tool/result',
    data: {
      turn: 1,
      step: 2,
      message: {
        role: 'tool',
        toolCallId: 'c3',
        content: [{ type: 'text', text: 'Orchestrator Review · mock / top-tier · round 1 · [PASS]\n\nAll tests passed.\n\nusage: 900 in / 120 out (85% cached)' }],
      },
    },
  },
]
sessions.set('session-active', {
  header: { id: 'session-active', agentPreset: 'orchestrator' },
  snapshotEvents: () => activeEvents,
})

const seqEvents = [
  { seq: 0, time: 3000, type: 'turn/start', data: { turn: 5 } },
  { seq: 1, time: 3100, type: 'tool/call', data: { turn: 5, step: 1, callId: 'q1', name: 'glob', arguments: JSON.stringify({ pattern: '**/*.js' }) } },
  { seq: 2, time: 3200, type: 'tool/result', data: { turn: 5, step: 1, message: { role: 'tool', toolCallId: 'q1', content: [{ type: 'text', text: 'a.js' }] } } },
  { seq: 3, time: 3300, type: 'todo/write', data: { todos: [{ content: 'seq 清单', status: 'completed' }] } },
]
sessions.set('session-seq', {
  header: { id: 'session-seq', agentPreset: 'orchestrator' },
  seq: seqEvents.length,
  eventAt: index => seqEvents[index],
})

sessions.set('session-events-only', {
  header: { id: 'session-events-only', agentPreset: 'orchestrator' },
  snapshotEvents: () => [
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'tool/call', data: { turn: 2, step: 1, callId: 'p1', name: 'orchestrator_plan', arguments: '{}' } },
    {
      type: 'tool/result',
      data: {
        turn: 2,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'p1',
          content: [{ type: 'text', text: 'Orchestrator Plan · mock / top-tier\n\nEvent-only plan.\n\nusage: 500 in / 100 out' }],
        },
      },
    },
    { type: 'todo/write', data: { todos: [{ content: '事件清单', status: 'pending' }] } },
  ],
})
sessions.set('session-other', { header: { id: 'session-other', agentPreset: 'standard' }, snapshotEvents: () => [] })

// A Session that exposes the production tail API; `eventAt` counts calls so the
// incremental inspection can be verified to read only the appended range.
const liveEvents = [
  { seq: 0, time: 10, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } },
  { seq: 1, time: 11, type: 'user/message', data: { id: 'u1' } },
  { seq: 2, time: 12, type: 'model/selection', data: { provider: 'mock', model: 'fast-exec' } },
]
let liveEventReads = 0
const liveSession = {
  header: { id: 'session-live', agentPreset: 'standard' },
  seq: liveEvents.length,
  eventAt(index) { liveEventReads += 1; return liveEvents[index] },
}
sessions.set('session-live', liveSession)
sessions.set('session-projected', {
  header: { id: 'session-projected', agentPreset: 'orchestrator' },
  snapshotEvents: () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'todo/write', data: { todos: [{ content: '旧清单', status: 'pending' }] } },
  ],
})
sessions.set('session-projected-items', {
  header: { id: 'session-projected-items', agentPreset: 'orchestrator' },
  snapshotEvents: () => [],
})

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

// A long conversation whose only mode switch sits far behind the 480-event tail.
const longEvents = [{ seq: 0, time: 100, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } }]
for (let index = 1; index < 520; index += 1) {
  longEvents.push({
    seq: index,
    time: 100 + index,
    type: 'assistant/message',
    data: { turn: 1, message: { role: 'assistant', content: [] }, usage: { inputTokens: 1, outputTokens: 1 } },
  })
}
sessions.set('session-long', {
  header: { id: 'session-long', agentPreset: 'standard' },
  seq: longEvents.length,
  eventAt: index => longEvents[index],
  snapshotEvents: () => longEvents,
})

// A conversation whose decisions only exist in the event log (host restarted).
sessions.set('session-decisions', {
  header: { id: 'session-decisions', agentPreset: 'orchestrator' },
  snapshotEvents: () => [
    { seq: 0, time: 1, type: 'tool/call', data: { turn: 1, step: 1, callId: 'd1', name: 'orchestrator_decide', arguments: '{}' } },
    {
      seq: 1,
      time: 2,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'd1',
          content: [{ type: 'text', text: 'Orchestrator Decision · mock / top-tier\n\nKeep the named export.\n\nusage: 300 in / 40 out' }],
        },
      },
    },
  ],
})

let activeListings = 0
let maxActiveListings = 0

const ctx = {
  effect(fn) { fn(); return () => {} },
  get(name) {
    if (name === 'webServer') return { register: (route) => { routes.set(route.path, route); return () => {} } }
    if (name === 'sessions') return { get: (id) => sessions.get(id), list: () => sessions.list() }
    if (name === 'sessionProjections') {
      return {
        snapshot(session) {
          if (session.header.id === 'session-projected') return { values: { todos: null } }
          if (session.header.id === 'session-projected-items') {
            return { values: { todos: [{ content: '投影清单', status: 'in_progress' }] } }
          }
          return { values: {} }
        },
      }
    }
    if (name === 'llm') {
      return {
        // Two providers with a small delay: the catalogue must list them
        // concurrently, and the order must stay the source order.
        listProviders: () => [{ id: 'mock', name: 'Mock' }, { id: 'mock-2', name: 'Mock2' }],
        listModels: async (provider) => {
          activeListings += 1
          maxActiveListings = Math.max(maxActiveListings, activeListings)
          await new Promise(resolve => setTimeout(resolve, 10))
          activeListings -= 1
          if (provider === 'mock-2') return [{ id: 'second', name: 'Second' }]
          return [
            { id: 'top-tier', name: 'TopTier', inputModalities: ['text', 'image'] },
            { id: 'fast-exec', name: 'FastExec' },
          ]
        },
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
assert.ok(routes.has('/api/orchestrator-mode/orchestration'))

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
assert.equal(stateBlank.json.providers.length, 2, 'every provider reaches the catalogue')
assert.equal(stateBlank.json.providers[1].provider, 'mock-2', 'provider order is preserved')
assert.ok(maxActiveListings >= 2, 'providers are listed concurrently')

const stateActive = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0' }))
assert.equal(stateActive.json.active, true)
assert.equal(stateActive.json.isBlank, false)
assert.equal(stateActive.json.sessionModel.model, 'fast-exec')
assert.equal(stateActive.json.live.status, 'running')
assert.equal(stateActive.json.providers, undefined)

const stateOther = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-other' }))
assert.equal(stateOther.json.active, false)

// 1b. Orchestration snapshot merges the shared record with session events
await call('/api/orchestrator-mode/select', request({
  method: 'POST',
  body: JSON.stringify({ role: 'orchestrator', provider: 'mock', model: 'top-tier', reasoningEffort: 'high', scope: 'global' }),
}))
patchSessionOrchestration('session-active', {
  plan: { text: '**Shared plan**\n1. X', at: 999, provider: 'mock', model: 'top-tier' },
  reviews: [{ verdict: 'pass_with_notes', summary: 'Looks good', round: 1, at: 999 }],
})
setTaskUsage('session-active', {
  calls: 3, plans: 1, decisions: 0, reviews: 1, input: 2100, output: 420,
  cached: 0, thinking: 0, durationMs: 1200, unavailable: 0, truncated: 0,
})

const orchestration = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-active',
}))
assert.equal(orchestration.status, 200)
assert.equal(orchestration.json.active, true)
assert.equal(orchestration.json.turn, 1)
assert.equal(orchestration.json.seats.length, 2)
assert.equal(orchestration.json.seats[0].role, 'planner')
assert.equal(orchestration.json.seats[0].model, 'top-tier')
assert.equal(orchestration.json.seats[0].active, true)
assert.equal(orchestration.json.seats[1].role, 'executor')
assert.equal(orchestration.json.seats[1].model, 'fast-exec')
assert.equal(orchestration.json.plan.text, '**Shared plan**\n1. X')
assert.equal(orchestration.json.review.verdict, 'pass_with_notes')
assert.equal(orchestration.json.todos.length, 2)
assert.equal(orchestration.json.todos[0].status, 'in_progress')
assert.deepEqual(orchestration.json.steps.map(step => [step.tool, step.seat, step.state]), [
  ['orchestrator_plan', 'planner', 'DONE'],
  ['read', 'executor', 'DONE'],
  ['orchestrator_review', 'planner', 'DONE'],
])
assert.equal(orchestration.json.steps[1].brief, 'client.js')
// v0.6.6 #11: a replay of the tool text now recovers the cache share too — the
// review line says `(85% cached)`, so 85% of its 900 input tokens are counted as
// cached and the planner hit rate follows from the turn total.
assert.deepEqual(orchestration.json.usage.planner, {
  calls: 2,
  inputTokens: 2100,
  outputTokens: 420,
  cachedTokens: 765,
  cacheReported: true,
  cacheHitRate: 36,
})
assert.deepEqual(orchestration.json.usage.executor, { calls: 1, inputTokens: 2000, outputTokens: 500 })
assert.equal(orchestration.json.taskUsage.calls, 3)

// 1c. Without the shared record the same snapshot is reconstructed from events
clearSessionOrchestration('session-active')
const fallback = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-active',
}))
assert.equal(fallback.status, 200)
assert.ok(fallback.json.plan.text.includes('**Goal**'))
assert.equal(fallback.json.review.verdict, 'pass')

// 1d. Review findings, the gate and design decisions reach the panel
patchSessionOrchestration('session-active', {
  decisions: [{
    question: 'Named vs default export?',
    text: 'Keep the named export.',
    provider: 'mock',
    model: 'top-tier',
    at: 111,
  }],
  reviews: [{
    verdict: 'fail',
    summary: 'Missing edge-case test',
    round: 2,
    findings: [{ severity: 'major', file: 'app.js', line: 3, problem: 'No test covers subtract' }],
    at: 112,
  }],
  reviewGate: 'failed',
})
const gated = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-active',
}))
assert.equal(gated.json.reviewGate, 'failed')
assert.equal(gated.json.review.verdict, 'fail')
assert.equal(gated.json.review.findings.length, 1)
assert.equal(gated.json.review.findings[0].severity, 'major')
assert.equal(gated.json.review.findings[0].file, 'app.js')
assert.equal(gated.json.review.findings[0].line, 3)
assert.equal(gated.json.review.findings[0].problem, 'No test covers subtract')
assert.equal(gated.json.decisions.length, 1)
assert.equal(gated.json.decisions[0].question, 'Named vs default export?')
assert.equal(gated.json.decisions[0].text, 'Keep the named export.')
clearSessionOrchestration('session-active')

// 1e. Without the shared record, decisions replay from the event log
const decisionReplay = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-decisions',
}))
assert.equal(decisionReplay.status, 200)
assert.equal(decisionReplay.json.decisions.length, 1)
assert.ok(decisionReplay.json.decisions[0].text.includes('Keep the named export.'))

// 1f. A preset switch beyond the 480-event tail still marks the session active
const longSession = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-long',
}))
assert.equal(longSession.status, 200)
assert.equal(longSession.json.active, true, 'preset switch survives the tail limit')

const eventsOnly = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-events-only',
}))
assert.equal(eventsOnly.status, 200)
assert.ok(eventsOnly.json.plan.text.includes('Event-only plan.'))
assert.equal(eventsOnly.json.todos[0].content, '事件清单')

const seqSession = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-seq',
}))
assert.equal(seqSession.status, 200)
assert.equal(seqSession.json.turn, 5)
assert.equal(seqSession.json.turnOpen, true)
assert.equal(seqSession.json.steps.length, 1)
assert.equal(seqSession.json.steps[0].tool, 'glob')
assert.equal(seqSession.json.steps[0].brief, '**/*.js')
assert.equal(seqSession.json.todos[0].content, 'seq 清单')
assert.equal(seqSession.json.todos[0].status, 'completed')

const clearedTodos = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-projected',
}))
assert.equal(clearedTodos.status, 200)
assert.equal(clearedTodos.json.todos, undefined)

const projectedTodos = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-projected-items',
}))
assert.equal(projectedTodos.json.todos[0].content, '投影清单')
assert.equal(projectedTodos.json.todos[0].status, 'in_progress')

const missing = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration',
}))
assert.equal(missing.status, 400)
const unknown = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-missing',
}))
assert.equal(unknown.status, 404)
const orchestrationNonLoopback = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-active',
  remote: '10.0.0.5',
}))
assert.equal(orchestrationNonLoopback.status, 403)

const stateSwitched = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-switched' }))
assert.equal(stateSwitched.json.active, true)

const stateSub = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-sub' }))
assert.equal(stateSub.json.active, false)
assert.equal(stateSub.json.isSubagent, true)

// 1g. The /state route scans only appended events on repeated polls
const stateLive1 = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-live&providers=0' }))
assert.equal(stateLive1.json.active, true)
assert.equal(stateLive1.json.isBlank, false)
assert.equal(stateLive1.json.sessionModel.model, 'fast-exec')
const firstReads = liveEventReads
assert.equal(firstReads, liveEvents.length, 'the cold scan reads the whole log once')

const stateLive2 = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-live&providers=0' }))
assert.equal(stateLive2.json.active, true)
assert.equal(liveEventReads, firstReads, 'an unchanged session reads no events')

liveEvents.push({ seq: 3, time: 13, type: 'turn/start', data: { turn: 2 } })
liveSession.seq = liveEvents.length
const stateLive3 = await call('/api/orchestrator-mode/state', request({ url: '/api/orchestrator-mode/state?sessionId=session-live&providers=0' }))
assert.equal(stateLive3.json.active, true)
assert.equal(liveEventReads, firstReads + 1, 'only the appended event is read')

// 1h. Structured per-turn planner usage wins over the tool-text fallback
recordTurnPlannerUsage('session-live', 2, {
  usage: { inputTokens: 900, outputTokens: 120, cacheReadTokens: 400, reasoningTokens: 60 },
  durationMs: 1500,
})
const usageLive = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-live',
}))
assert.equal(usageLive.status, 200)
assert.equal(usageLive.json.usage.planner.calls, 1)
assert.equal(usageLive.json.usage.planner.inputTokens, 1300)
assert.equal(usageLive.json.usage.planner.cachedTokens, 400)
assert.equal(usageLive.json.usage.planner.cacheHitRate, 31)
assert.equal(usageLive.json.usage.planner.thinkingTokens, 60)

// 1h-bis. Executor cache hit rate must use a total denominator, not a total
// that already contains the cached tokens. `inputTokens` is the summed prompt
// size (uncached + cacheRead + cacheWrite), so re-feeding it to `cacheHitRate`
// counted the cache reads twice and halved the reported rate.
const executorCacheEvents = [
  { seq: 0, time: 10, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } },
  { seq: 1, time: 11, type: 'model/selection', data: { provider: 'mock', model: 'fast-exec', reasoningEffort: 'low' } },
  { seq: 2, time: 12, type: 'user/message', data: { id: 'u1' } },
  { seq: 3, time: 13, type: 'turn/start', data: { turn: 1 } },
  { seq: 4, time: 14, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { inputTokens: 90038, cacheReadTokens: 3391232, outputTokens: 87448 } } },
]
sessions.set('session-exec-cache', {
  header: { id: 'session-exec-cache', agentPreset: 'orchestrator' },
  seq: executorCacheEvents.length,
  eventAt: index => executorCacheEvents[index],
  snapshotEvents: () => executorCacheEvents,
})
const execCache = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-exec-cache',
}))
assert.equal(execCache.status, 200)
const execSeat = execCache.json.seats.find(seat => seat.role === 'executor')
assert.equal(execSeat.calls, 1)
assert.equal(execSeat.inputTokens, 3481270, 'executor inputTokens is the summed prompt size')
assert.equal(execSeat.cachedTokens, 3391232)
assert.equal(execSeat.cacheHitRate, 97, 'cache hit rate divides by the total prompt, not total + cached')
assert.equal(execCache.json.usage.executor.cacheHitRate, 97)

// 1i. Entering a new user turn isolates planner usage even before any tool or Orchestrator runs
const turnIsoEvents = [
  { seq: 0, time: 10, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } },
  { seq: 1, time: 11, type: 'user/message', data: { id: 'u1' } },
  { seq: 2, time: 12, type: 'turn/start', data: { turn: 1 } },
  { seq: 3, time: 13, type: 'turn/end', data: { turn: 1 } },
]
const turnIsoSession = {
  header: { id: 'session-turn-iso', agentPreset: 'orchestrator' },
  seq: turnIsoEvents.length,
  eventAt: index => turnIsoEvents[index],
}
sessions.set('session-turn-iso', turnIsoSession)
recordTurnPlannerUsage('session-turn-iso', 1, {
  usage: { inputTokens: 500, outputTokens: 80, cacheReadTokens: 500, cacheWriteTokens: 200 },
  durationMs: 700,
})
patchSessionOrchestration('session-turn-iso', { turnMarker: 1 })
const isoTurn1 = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-turn-iso',
}))
assert.equal(isoTurn1.json.usage.planner.calls, 1)
assert.equal(isoTurn1.json.usage.planner.inputTokens, 1200)
assert.equal(isoTurn1.json.usage.planner.cacheHitRate, 42)
assert.equal(isoTurn1.json.usage.planner.cacheWriteTokens, 200)

// User sends message #2 (before any tool/orchestrator runs in turn 2): planner usage must be 0
turnIsoEvents.push(
  { seq: 4, time: 20, type: 'user/message', data: { id: 'u2' } },
  { seq: 5, time: 21, type: 'turn/start', data: { turn: 2 } },
)
turnIsoSession.seq = turnIsoEvents.length
const isoTurn2 = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-turn-iso',
}))
assert.equal(isoTurn2.json.usage.planner.calls, 0, 'new turn isolates planner calls from turn 1')
assert.equal(isoTurn2.json.usage.planner.inputTokens, 0, 'new turn isolates planner inputTokens from turn 1')
assert.equal(isoTurn2.json.usage.planner.outputTokens, 0, 'new turn isolates planner outputTokens from turn 1')

// 1i0. v0.6.0 #11/#12: review history trail and the compact requirement checklist
sessions.set('session-history', {
  header: { id: 'session-history', agentPreset: 'orchestrator' },
  snapshotEvents: () => [],
})
patchSessionOrchestration('session-history', {
  reviews: [
    {
      verdict: 'fail',
      round: 1,
      summary: 'Missing the test.',
      findings: [{ severity: 'major', file: 'app.js', problem: 'No test covers subtract' }],
      requirements: { total: 2, satisfied: 1, issues: [{ requirement: 'Add a test', status: 'missing', evidence: 'no output' }] },
      cacheHitRate: 12,
      at: 1,
    },
    {
      verdict: 'pass',
      round: 2,
      summary: 'All requirements met.',
      findings: [],
      requirements: { total: 2, satisfied: 2, issues: [] },
      at: 2,
    },
  ],
  reviewGate: 'passed',
})
const historySnapshot = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-history',
}))
assert.equal(historySnapshot.status, 200)
assert.equal(historySnapshot.json.reviewHistory.length, 2, 'both review rounds reach the panel')
assert.equal(historySnapshot.json.reviewHistory[0].round, 1)
assert.equal(historySnapshot.json.reviewHistory[0].verdict, 'fail')
assert.equal(historySnapshot.json.reviewHistory[0].cacheHitRate, 12)
assert.deepEqual(historySnapshot.json.reviewHistory[0].requirements, {
  total: 2,
  satisfied: 1,
  issues: [{ requirement: 'Add a test', status: 'missing', evidence: 'no output' }],
})
assert.equal(historySnapshot.json.reviewHistory[1].round, 2)
assert.equal(historySnapshot.json.reviewHistory[1].verdict, 'pass')
assert.equal(historySnapshot.json.review.verdict, 'pass', 'the latest round stays the primary review')
assert.equal(historySnapshot.json.review.requirements.satisfied, 2)

// 1i1. Without the shared record the trail and requirement checks replay from events
sessions.set('session-review-log', {
  header: { id: 'session-review-log', agentPreset: 'orchestrator' },
  snapshotEvents: () => [
    { seq: 0, time: 1, type: 'tool/call', data: { turn: 1, step: 1, callId: 'r1', name: 'orchestrator_review', arguments: '{}' } },
    {
      seq: 1,
      time: 2,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'r1',
          content: [{
            type: 'text',
            text: 'Orchestrator Review · mock / top-tier · round 1 · [FAIL]\n\nMissing the test.\n\nFindings:\n- [major] app.js No test covers subtract\n\nRequirement checks: 1/2 satisfied\n- [missing] Add a test — no output\n\nusage: 900 in / 40 out (25% cached)',
          }],
        },
      },
    },
    { seq: 2, time: 3, type: 'tool/call', data: { turn: 1, step: 2, callId: 'r2', name: 'orchestrator_review', arguments: '{}' } },
    {
      seq: 3,
      time: 4,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 2,
        message: {
          role: 'tool',
          toolCallId: 'r2',
          content: [{
            type: 'text',
            text: 'Orchestrator Review · mock / top-tier · round 2 · [PASS]\n\nAll requirements met.\n\nRequirement checks: 2/2 satisfied\n\nusage: 950 in / 30 out (80% cached)',
          }],
        },
      },
    },
  ],
})
const replayHistory = await call('/api/orchestrator-mode/orchestration', request({
  url: '/api/orchestrator-mode/orchestration?sessionId=session-review-log',
}))
assert.equal(replayHistory.status, 200)
assert.equal(replayHistory.json.reviewHistory.length, 2, 'the event log replays every review round')
assert.equal(replayHistory.json.reviewHistory[0].verdict, 'fail')
assert.equal(replayHistory.json.reviewHistory[0].round, 1)
assert.equal(replayHistory.json.reviewHistory[0].cacheHitRate, 25)
assert.equal(replayHistory.json.reviewHistory[0].requirements.satisfied, 1)
assert.equal(replayHistory.json.reviewHistory[0].requirements.issues[0].status, 'missing')
assert.equal(replayHistory.json.reviewHistory[1].verdict, 'pass')
assert.equal(replayHistory.json.reviewHistory[1].requirements.total, 2)
assert.equal(replayHistory.json.reviewHistory[1].requirements.satisfied, 2)
assert.equal(replayHistory.json.review.summary, 'All requirements met.')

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

// 3b. A pick without an explicit scope stays with its own conversation.
// Writing the global default here is what made a model chosen in a fresh chat
// silently re-point every other chat that had not picked one.
const scopeBlankSession = {
  header: { id: 'session-scope-blank', agentPreset: 'orchestrator' },
  seq: 1,
  eventAt: () => ({ seq: 0, time: 1, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } }),
  snapshotEvents: () => [{ seq: 0, time: 1, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } }],
}
sessions.set('session-scope-blank', scopeBlankSession)
sessions.set('session-scope-other', {
  header: { id: 'session-scope-other', agentPreset: 'orchestrator' },
  seq: 0,
  eventAt: () => undefined,
  snapshotEvents: () => [],
})

const globalBefore = freshStore().selection
const noScopePick = await call('/api/orchestrator-mode/select', request({
  method: 'POST',
  body: JSON.stringify({ sessionId: 'session-scope-blank', role: 'orchestrator', provider: 'mock', model: 'top-tier' }),
}))
assert.equal(noScopePick.status, 200)
assert.equal(noScopePick.json.selectionScope, 'session', 'an unqualified pick is session-scoped')
assert.deepEqual(freshStore().selection, globalBefore, 'an unqualified pick never rewrites the global default')

const otherSession = await call('/api/orchestrator-mode/state', request({
  url: '/api/orchestrator-mode/state?sessionId=session-scope-other&providers=0',
}))
assert.equal(otherSession.status, 200)
assert.equal(otherSession.json.selectionScope, 'global',
  'a conversation that never picked a model still resolves to the global default')
assert.deepEqual(otherSession.json.selection, globalBefore,
  'another conversation keeps the model it was already using')

// 3c. Promoting a global default also freezes a live, non-blank conversation
// that never wrote its own entry. It is not in `store.sessions`, so the old
// iteration over stored entries could not see it and silently re-pointed it.
sessions.set('session-live-inherit', {
  header: { id: 'session-live-inherit', agentPreset: 'orchestrator' },
  seq: 2,
  eventAt: (index) => [
    { seq: 0, time: 1, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } },
    { seq: 1, time: 2, type: 'user/message', data: { id: 'u1' } },
  ][index],
  snapshotEvents: () => [
    { seq: 0, time: 1, type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } },
    { seq: 1, time: 2, type: 'user/message', data: { id: 'u1' } },
  ],
})
const promoteDefault = await call('/api/orchestrator-mode/select', request({
  method: 'POST',
  body: JSON.stringify({
    sessionId: 'session-live-promoter',
    role: 'orchestrator',
    provider: 'mock',
    model: 'fast-exec',
    alsoSetDefault: true,
  }),
}))
assert.equal(promoteDefault.status, 200)
assert.equal(promoteDefault.json.globalSelection.model, 'fast-exec')
const frozenLive = freshStore().sessions['session-live-inherit']
assert.ok(frozenLive, 'the live inheriting conversation gets a frozen entry')
assert.equal(frozenLive.selection.model, 'top-tier', 'it stays on the model it was already using')
assert.equal(typeof frozenLive.pinnedAt, 'number')
const liveState = await call('/api/orchestrator-mode/state', request({
  url: '/api/orchestrator-mode/state?sessionId=session-live-inherit&providers=0',
}))
assert.equal(liveState.json.selectionScope, 'session')
assert.equal(liveState.json.selection.model, 'top-tier')
const newState = await call('/api/orchestrator-mode/state', request({
  url: '/api/orchestrator-mode/state?sessionId=session-live-new&providers=0',
}))
assert.equal(newState.json.selectionScope, 'global')
assert.equal(newState.json.selection.model, 'fast-exec', 'a conversation started afterwards gets the new default')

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

// 6. v0.6.6 #11: one incremental inspection feeds the panel, so a preset switch
// is immediate, the whole review trail replays after a restart, and free local
// tools do not inflate the planner call count.
{
  const replayEvents = []
  const push = event => replayEvents.push({ seq: replayEvents.length, time: 2000 + replayEvents.length, ...event })
  const reviewResult = (callId, round, verdict, usage) => ({
    type: 'tool/result',
    data: {
      turn: 1,
      step: round,
      message: {
        role: 'tool',
        toolCallId: callId,
        content: [{
          type: 'text',
          text: `Orchestrator Review · mock / top-tier · round ${round} · [${verdict}]\n\nRound ${round} note.\n\n${usage}`,
        }],
      },
    },
  })
  push({ type: 'agent-preset/selected', data: { agentPreset: 'orchestrator' } })
  for (const round of [1, 2]) {
    push({ type: 'tool/call', data: { turn: 1, step: round, callId: `rt${round}`, name: 'orchestrator_review', arguments: '{}' } })
    push(reviewResult(`rt${round}`, round, round === 1 ? 'FAIL' : 'PASS', 'usage: 4000 in / 200 out'))
  }
  // Push both reviews behind the 480-event tail, exactly like a Host restart.
  for (let index = 0; index < 520; index += 1) {
    push({ type: 'assistant/message', data: { turn: 2, message: { role: 'assistant', content: [] }, usage: { inputTokens: 1, outputTokens: 1 } } })
  }
  push({ type: 'turn/start', data: { turn: 3 } })
  push({ type: 'tool/call', data: { turn: 3, step: 1, callId: 'rm', name: 'orchestrator_models', arguments: '{}' } })
  push({ type: 'tool/result', data: { turn: 3, step: 1, message: { role: 'tool', toolCallId: 'rm', content: [{ type: 'text', text: 'Orchestrator: mock / top-tier' }] } } })
  push({ type: 'tool/call', data: { turn: 3, step: 2, callId: 'rs', name: 'orchestrator_select', arguments: '{}' } })
  push({ type: 'tool/result', data: { turn: 3, step: 2, message: { role: 'tool', toolCallId: 'rs', content: [{ type: 'text', text: 'Orchestrator: mock / top-tier (session)' }] } } })
  push({ type: 'tool/call', data: { turn: 3, step: 3, callId: 'rt3', name: 'orchestrator_review', arguments: '{}' } })
  push(reviewResult('rt3', 3, 'PASS', 'usage: 10000 in / 500 out (82% cached, 12.3k cache-write)'))
  sessions.set('session-replay', {
    header: { id: 'session-replay', agentPreset: 'standard' },
    seq: replayEvents.length,
    eventAt: index => replayEvents[index],
    snapshotEvents: () => replayEvents,
  })

  const replay = await call('/api/orchestrator-mode/orchestration', request({
    url: '/api/orchestrator-mode/orchestration?sessionId=session-replay',
  }))
  assert.equal(replay.status, 200)
  assert.equal(replay.json.active, true, 'a preset switch behind the tail is still honoured')
  assert.equal(replay.json.reviewHistory.length, 3, 'earlier rounds survive the tail limit')
  assert.deepEqual(replay.json.reviewHistory.map(entry => entry.round), [1, 2, 3])
  assert.equal(replay.json.reviewHistory[0].verdict, 'fail')
  assert.equal(replay.json.usage.planner.calls, 1, 'orchestrator_models / orchestrator_select are free')
  assert.equal(replay.json.usage.planner.cachedTokens, 8200, 'the cached share is replayed from the usage line')
  assert.equal(replay.json.usage.planner.cacheWriteTokens, 12300)
  assert.equal(replay.json.usage.planner.cacheHitRate, 82)
  assert.equal(replay.json.usage.planner.cacheReported, true)
  assert.deepEqual(replay.json.steps.map(step => [step.tool, step.seat]), [
    ['orchestrator_models', 'planner'],
    ['orchestrator_select', 'planner'],
    ['orchestrator_review', 'planner'],
  ], 'the step flow still labels them as planner steps')

  // A new round can land while the whole-log facts are still inside their 30s
  // cache. The tail already sees it, so the merge must append it instead of
  // showing a trail that is missing its newest round.
  replayEvents.push({ seq: replayEvents.length, time: 8000, type: 'tool/call', data: { turn: 3, step: 4, callId: 'rt4', name: 'orchestrator_review', arguments: '{}' } })
  push(reviewResult('rt4', 4, 'FAIL', 'usage: 1000 in / 100 out'))
  sessions.get('session-replay').seq = replayEvents.length
  const grown = await call('/api/orchestrator-mode/orchestration', request({
    url: '/api/orchestrator-mode/orchestration?sessionId=session-replay',
  }))
  assert.deepEqual(grown.json.reviewHistory.map(entry => entry.round), [1, 2, 3, 4], 'a round the cached facts do not know yet is appended from the tail')

  // The switch back to Standard appends at the tail: it must show up on the very
  // next poll, not after a cold-scan cache expires.
  replayEvents.push({ seq: replayEvents.length, time: 9000, type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
  sessions.get('session-replay').seq = replayEvents.length
  const switched = await call('/api/orchestrator-mode/orchestration', request({
    url: '/api/orchestrator-mode/orchestration?sessionId=session-replay',
  }))
  assert.equal(switched.json.active, false, 'a mode switch is reflected immediately')
}

// 7. v0.6.6 #13: the host hands the browser its real per-call timeout
{
  const { getRuntimeDefaults, setRuntimeDefaults } = await import('../state.js')
  const defaults = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.equal(defaults.json.timeoutSeconds, 300, 'the default is reported when the preset sets nothing')

  const originalDefaults = getRuntimeDefaults()
  setRuntimeDefaults({ ...(originalDefaults ?? {}), timeoutSeconds: 120 })
  try {
    const shortened = await call('/api/orchestrator-mode/state', request({
      url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
    }))
    assert.equal(shortened.json.timeoutSeconds, 120)
  } finally {
    setRuntimeDefaults(originalDefaults)
  }
}

// 8. v0.6.6 #10: a select write is adopted by the preference cache immediately
{
  const adoptWrite = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-adopt', provider: 'mock', model: 'top-tier', scope: 'session' }),
  }))
  assert.equal(adoptWrite.status, 200)
  const adopted = freshStore()
  assert.equal(adopted.sessions['session-adopt'].selection.model, 'top-tier', 'the write needs no re-read to be visible')
  assert.equal(freshStore(), adopted, 'a later reader reuses the adopted document')
}

// 9. v0.7.0 #16: the panel action endpoint validates every write and dispatches
// to the hooks the runtime published for that conversation.
{
  const { registerOrchestratorControls } = await import('../state.js')
  const invoked = []
  const dispose = registerOrchestratorControls('session-active', {
    interrupt: () => { invoked.push('interrupt'); return true },
    resetReviewSession: () => { invoked.push('reset_review'); return 7 },
    bypassGateOnce: () => { invoked.push('bypass_gate'); return true },
  })
  try {
    const actionUrl = '/api/orchestrator-mode/action'
    const getRes = await call(actionUrl, request({ url: actionUrl }))
    assert.equal(getRes.status, 405, 'only POST is accepted')

    const nonLoopback = await call(actionUrl, request({
      method: 'POST',
      remote: '10.0.0.5',
      body: JSON.stringify({ sessionId: 'session-active', action: 'interrupt' }),
    }))
    assert.equal(nonLoopback.status, 403)

    const crossSite = await call(actionUrl, request({
      method: 'POST',
      origin: 'https://evil.example',
      body: JSON.stringify({ sessionId: 'session-active', action: 'interrupt' }),
    }))
    assert.equal(crossSite.status, 403)

    const wrongType = await call(actionUrl, request({
      method: 'POST',
      contentType: 'text/plain',
      body: JSON.stringify({ sessionId: 'session-active', action: 'interrupt' }),
    }))
    assert.equal(wrongType.status, 415)

    const badAction = await call(actionUrl, request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-active', action: 'explode' }),
    }))
    assert.equal(badAction.status, 400)

    const missingSession = await call(actionUrl, request({
      method: 'POST',
      body: JSON.stringify({ action: 'interrupt' }),
    }))
    assert.equal(missingSession.status, 400)

    const unknownSession = await call(actionUrl, request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-missing', action: 'interrupt' }),
    }))
    assert.equal(unknownSession.status, 404)

    const noHooks = await call(actionUrl, request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-other', action: 'interrupt' }),
    }))
    assert.equal(noHooks.status, 409, 'a conversation without live runtime state says so')

    const interrupted = await call(actionUrl, request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-active', action: 'interrupt' }),
    }))
    assert.equal(interrupted.status, 200)
    assert.equal(interrupted.json.changed, true)

    const reset = await call(actionUrl, request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-active', action: 'reset_review' }),
    }))
    assert.equal(reset.status, 200)
    assert.equal(reset.json.epoch, 7)

    const bypass = await call(actionUrl, request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-active', action: 'bypass_gate' }),
    }))
    assert.equal(bypass.status, 200)
    assert.deepEqual(invoked, ['interrupt', 'reset_review', 'bypass_gate'])
  } finally {
    dispose()
  }
}

// 10. v0.7.0 #16: an automatic stall intervention is visible in the panel
{
  sessions.set('session-stall', {
    header: { id: 'session-stall', agentPreset: 'orchestrator' },
    snapshotEvents: () => [],
  })
  patchSessionOrchestration('session-stall', {
    decisions: [{
      kind: 'stall',
      step: 7,
      text: 'Re-run the failing test after the edit.',
      provider: 'mock',
      model: 'top-tier',
    }],
  })
  const stallView = await call('/api/orchestrator-mode/orchestration', request({
    url: '/api/orchestrator-mode/orchestration?sessionId=session-stall',
  }))
  assert.equal(stallView.status, 200)
  assert.equal(stallView.json.decisions.length, 1)
  assert.equal(stallView.json.decisions[0].kind, 'stall')
  assert.equal(stallView.json.decisions[0].step, 7)
  assert.ok(stallView.json.decisions[0].text.includes('Re-run the failing test'))
}

// 11. v0.7.0 #15: role efforts round-trip through /select and /state
{
  const roleWrite = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-roles-ui', roleEfforts: { review: 'low', stall: 'high' } }),
  }))
  assert.equal(roleWrite.status, 200)
  assert.deepEqual(roleWrite.json.roleEfforts, { review: 'low', stall: 'high' })

  const roleState = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-roles-ui&providers=0',
  }))
  assert.deepEqual(roleState.json.roleEfforts, { review: 'low', stall: 'high' })

  const unknownRole = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-roles-ui', roleEfforts: { think: 'high' } }),
  }))
  assert.equal(unknownRole.status, 400)

  const badValue = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-roles-ui', roleEfforts: { review: 42 } }),
  }))
  assert.equal(badValue.status, 400)

  const cleared = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-roles-ui', roleEfforts: null }),
  }))
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.roleEfforts, undefined, 'clearing removes the override')
}

// 12. v0.7.1 #19: saved pairings are stored, applied session-scoped, deleted
{
  // Give session-active its own pairing first, so the snapshot has something to save.
  await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-active', provider: 'mock', model: 'top-tier', scope: 'session' }),
  }))
  await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'session-active',
      role: 'executor',
      provider: 'mock',
      model: 'fast-exec',
      scope: 'session',
    }),
  }))
  await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-active', roleEfforts: { review: 'low' } }),
  }))
  const saved = await call('/api/orchestrator-mode/profiles', request({
    method: 'POST',
    body: JSON.stringify({ action: 'save', name: 'Pair one', sessionId: 'session-active' }),
  }))
  assert.equal(saved.status, 200)
  const profile = saved.json.profiles.at(-1)
  assert.equal(profile.name, 'Pair one')
  assert.equal(profile.orchestrator.model, 'top-tier')
  assert.equal(profile.executor.model, 'fast-exec', 'the pairing snapshots both seats')
  assert.deepEqual(profile.roleEfforts, { review: 'low' }, 'stage efforts travel with the pairing')

  const listed = await call('/api/orchestrator-mode/profiles', request({ url: '/api/orchestrator-mode/profiles' }))
  assert.equal(listed.status, 200)
  assert.ok(listed.json.profiles.some(entry => entry.id === profile.id), 'the pairing is listed')

  const stateWithProfiles = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.ok(stateWithProfiles.json.profiles.some(entry => entry.id === profile.id), '/state exposes pairings')

  const applied = await call('/api/orchestrator-mode/profiles', request({
    method: 'POST',
    body: JSON.stringify({ action: 'apply', id: profile.id, sessionId: 'session-other' }),
  }))
  assert.equal(applied.status, 200)
  const otherState = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-other&providers=0',
  }))
  assert.equal(otherState.json.selection.model, 'top-tier')
  assert.equal(otherState.json.executorSelection.model, 'fast-exec', 'the Executor is applied too')
  assert.deepEqual(otherState.json.roleEfforts, { review: 'low' })
  assert.equal(otherState.json.selectionScope, 'session', 'applying writes the session scope')
  const unrelated = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-switched&providers=0',
  }))
  assert.notEqual(unrelated.json.selectionScope, 'session', 'another conversation keeps its own scope')

  const removed = await call('/api/orchestrator-mode/profiles', request({
    method: 'POST',
    body: JSON.stringify({ action: 'delete', id: profile.id }),
  }))
  assert.equal(removed.status, 200)
  assert.equal(removed.json.profiles.some(entry => entry.id === profile.id), false)

  const noName = await call('/api/orchestrator-mode/profiles', request({
    method: 'POST',
    body: JSON.stringify({ action: 'save', name: '   ' }),
  }))
  assert.equal(noName.status, 400)
  const unknown = await call('/api/orchestrator-mode/profiles', request({
    method: 'POST',
    body: JSON.stringify({ action: 'apply', id: 'nope', sessionId: 'session-active' }),
  }))
  assert.equal(unknown.status, 404, 'an unknown pairing is not applied')
  const badAction = await call('/api/orchestrator-mode/profiles', request({
    method: 'POST',
    body: JSON.stringify({ action: 'explode' }),
  }))
  assert.equal(badAction.status, 400)
}

// 13. v0.7.1 #20: advanced overrides validate and surface the effective values
{
  const ok = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'session-active',
      advanced: { maxReviewRounds: 2, reviewThread: 'off', incrementalReview: false, timeoutSeconds: 120 },
    }),
  }))
  assert.equal(ok.status, 200)
  const state = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.equal(state.json.advanced.maxReviewRounds, 2)
  assert.equal(state.json.advanced.reviewThread, 'off')
  assert.equal(state.json.advanced.incrementalReview, false)
  assert.equal(state.json.timeoutSeconds, 120, '/state reports the overridden timeout')

  const rejected = [
    { maxReviewRounds: 0 },
    { maxReviewRounds: 11 },
    { maxCallsPerTask: 'many' },
    { diffMaxChars: 100 },
    { timeoutSeconds: 5 },
    { reviewThread: 'sometimes' },
    { incrementalReview: 'yes' },
    { unknownKey: 1 },
  ]
  for (const advanced of rejected) {
    const response = await call('/api/orchestrator-mode/select', request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-active', advanced }),
    }))
    assert.equal(response.status, 400, `invalid advanced patch must be rejected: ${JSON.stringify(advanced)}`)
  }
}

// 13b. v0.8.1 #8: reviewPolicy accepts the documented shape through /select.
{
  const policy = { trivial: 'skip', docsPaths: ['notes/**'], trivialLines: 4, riskPaths: ['secrets/**'] }
  const ok = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-active', advanced: { reviewPolicy: policy } }),
  }))
  assert.equal(ok.status, 200)
  const state = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.deepEqual(state.json.advanced.reviewPolicy, policy)
  const disabled = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-active', advanced: { reviewPolicy: false } }),
  }))
  assert.equal(disabled.status, 200)
  const disabledState = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.equal(disabledState.json.advanced.reviewPolicy, false)
  for (const reviewPolicy of [
    { trivial: 'sometimes' },
    { trivialLines: -1 },
    { docsPaths: 'docs/**' },
    { riskPaths: [''] },
    { unknownKey: true },
  ]) {
    const response = await call('/api/orchestrator-mode/select', request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-active', advanced: { reviewPolicy } }),
    }))
    assert.equal(response.status, 400, `invalid reviewPolicy must be rejected: ${JSON.stringify(reviewPolicy)}`)
  }
}

// 14. v0.7.1 #18: the panel record discloses which model actually answered
{
  sessions.set('session-fallback-ui', {
    header: { id: 'session-fallback-ui', agentPreset: 'orchestrator' },
    snapshotEvents: () => [],
  })
  patchSessionOrchestration('session-fallback-ui', {
    reviews: [{
      verdict: 'pass',
      summary: 'Backup answered.',
      round: 1,
      provider: 'mock',
      model: 'fast-exec',
      fallback: { provider: 'mock', model: 'fast-exec', reason: 'primary model is unavailable' },
    }],
  })
  const view = await call('/api/orchestrator-mode/orchestration', request({
    url: '/api/orchestrator-mode/orchestration?sessionId=session-fallback-ui',
  }))
  assert.equal(view.status, 200)
  assert.equal(view.json.review.fallback.model, 'fast-exec')
  assert.ok(view.json.review.fallback.reason.includes('unavailable'))
  assert.equal(view.json.reviewHistory[0].fallback.model, 'fast-exec')
}

// 15. v0.7.1 #18: /select accepts, validates and clears a backup model
{
  const accepted = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'session-active',
      fallbackSelection: { provider: 'mock', model: 'fast-exec', reasoningEffort: 'low' },
    }),
  }))
  assert.equal(accepted.status, 200)
  const withFallback = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.equal(withFallback.json.fallbackSelection.model, 'fast-exec')

  const rejected = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-active', fallbackSelection: { provider: 'mock' } }),
  }))
  assert.equal(rejected.status, 400, 'a backup without a model is refused')

  const cleared = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-active', fallbackSelection: null }),
  }))
  assert.equal(cleared.status, 200)
  const withoutFallback = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.equal(withoutFallback.json.fallbackSelection, undefined, 'null clears the backup route')
}

// 16. v0.9.0 #11: configured pricing produces per-seat, task and counterfactual
// costs for the current orchestration snapshot. Missing pricing never invents
// an amount.
{
  const previous = getRuntimeDefaults()
  setRuntimeDefaults({
    ...(previous ?? {}),
    pricing: {
      'mock/top-tier': { input: 10, output: 20, cacheRead: 2, currency: 'USD' },
      'mock/fast-exec': { input: 1, output: 2, currency: 'USD' },
    },
  })
  try {
    const priced = await call('/api/orchestrator-mode/orchestration', request({
      url: '/api/orchestrator-mode/orchestration?sessionId=session-active',
    }))
    assert.equal(priced.status, 200)
    assert.ok(Math.abs(priced.json.costs.planner.amount - 0.02328) < 1e-12, 'planner cost matches manual calculation')
    assert.equal(priced.json.costs.planner.formatted, '$0.0233')
    assert.ok(Math.abs(priced.json.costs.executor.amount - 0.003) < 1e-12)
    assert.equal(priced.json.costs.executor.formatted, '$0.00300')
    assert.ok(Math.abs(priced.json.costs.task.amount - 0.0294) < 1e-12)
    assert.ok(Math.abs(priced.json.costs.turn.actual - 0.02628) < 1e-12)
    assert.ok(Math.abs(priced.json.costs.turn.counterfactual - 0.05328) < 1e-12)
    assert.ok(Math.abs(priced.json.costs.turn.savingPercent - 50.675675) < 0.001)
    assert.ok(Math.abs(priced.json.seats[0].cost.amount - 0.02328) < 1e-12)
    assert.ok(Math.abs(priced.json.seats[1].cost.amount - 0.003) < 1e-12)
    assert.equal(priced.json.costs.planner.currency, 'USD')

    setRuntimeDefaults(previous)
    const unpriced = await call('/api/orchestrator-mode/orchestration', request({
      url: '/api/orchestrator-mode/orchestration?sessionId=session-active',
    }))
    assert.equal(unpriced.json.costs.missing, true)
    assert.equal(unpriced.json.costs.planner, undefined)
    assert.equal(JSON.stringify(unpriced.json).includes('$'), false, 'no guessed amount when pricing is absent')
  } finally {
    setRuntimeDefaults(previous)
  }
}

// 17. v0.9.0 #12: /state exposes the per-turn budget status; the advanced
// overrides accept decimal cost limits and reject invalid values.
{
  sessions.set('session-budget', {
    header: { id: 'session-budget', agentPreset: 'orchestrator' },
    snapshotEvents: () => [{ type: 'user/message', data: { id: 'budget-u1' } }],
  })
  const accepted = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'session-budget',
      advanced: { maxTokensPerTask: 1000, maxCostPerTask: 0.01, budgetAction: 'stop' },
    }),
  }))
  assert.equal(accepted.status, 200)
  recordTurnPlannerUsage('session-budget', 1, { usage: { inputTokens: 800, outputTokens: 100 }, durationMs: 1 })
  const warning = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-budget&providers=0',
  }))
  assert.equal(warning.json.budget.status, 'warning')
  assert.equal(warning.json.budget.percent, '90%')
  assert.equal(warning.json.budget.reason, 'tokens')
  recordTurnPlannerUsage('session-budget', 1, { usage: { inputTokens: 300, outputTokens: 0 }, durationMs: 1 })
  const exceeded = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-budget&providers=0',
  }))
  assert.equal(exceeded.json.budget.status, 'exceeded')
  assert.equal(exceeded.json.budget.action, 'stop')
  assert.equal(exceeded.json.budget.stop, true)

  for (const advanced of [
    { maxTokensPerTask: 0 },
    { maxCostPerTask: -1 },
    { budgetAction: 'explode' },
  ]) {
    const rejected = await call('/api/orchestrator-mode/select', request({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-budget', advanced }),
    }))
    assert.equal(rejected.status, 400, `invalid budget override must be rejected: ${JSON.stringify(advanced)}`)
  }
}

// 18. v0.9.0 #13: the metrics route aggregates local rows and supports clearing.
{
  const previous = getRuntimeDefaults()
  setRuntimeDefaults({ ...(previous ?? {}), metrics: true })
  const { appendMetric, metricsFilePath } = await import('../metrics.js')
  try {
    appendMetric({
      at: Date.now(),
      presetId: 'p-ui',
      orchestrator: { provider: 'mock', model: 'top-tier' },
      executor: { provider: 'mock', model: 'fast-exec' },
      reviewRounds: 1,
      verdict: 'pass',
      tokens: { planner: { input: 100, output: 20, cached: 50, cacheWrite: 0 }, executor: { input: 200, output: 30, cached: 100, cacheWrite: 0 } },
      cost: { currency: 'USD', amount: 0.01 },
    })
    const listed = await call('/api/orchestrator-mode/metrics', request({
      url: '/api/orchestrator-mode/metrics?sessionId=session-active',
    }))
    assert.equal(listed.status, 200)
    assert.equal(listed.json.enabled, true)
    assert.equal(listed.json.total, 1)
    assert.equal(listed.json.groups[0].presetId, 'p-ui')
    assert.equal(listed.json.groups[0].tasks, 1)
    assert.equal(listed.json.groups[0].firstPassRate, 100)
    assert.equal(listed.json.groups[0].avgCostFormatted, '$0.0100')
    const cleared = await call('/api/orchestrator-mode/metrics', request({
      method: 'POST',
      body: JSON.stringify({ action: 'clear' }),
    }))
    assert.equal(cleared.status, 200)
    assert.equal(existsSync(metricsFilePath()), false)
    const afterClear = await call('/api/orchestrator-mode/metrics', request({
      url: '/api/orchestrator-mode/metrics?sessionId=session-active',
    }))
    assert.equal(afterClear.json.total, 0)
  } finally {
    setRuntimeDefaults(previous)
  }
}

// 19. v0.9.0 #14: the export route writes inside the session repository only,
// validates internal fields/template, and never overwrites an existing file.
{
  const dir = mkdtempSync(join(tmpdir(), 'orch-ui-export-'))
  sessions.set('session-export', {
    header: { id: 'session-export', agentPreset: 'orchestrator', cwd: dir },
    snapshotEvents: () => [],
  })
  const content = '## 变更概述\n\nEverything is fine.\n'
  const saved = await call('/api/orchestrator-mode/export', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-export', template: 'pr', content }),
  }))
  assert.equal(saved.status, 200)
  assert.match(saved.json.relativePath, /^\.dsh\/reviews\/\d{8}-\d{4}-session-\.md$/)
  assert.equal(existsSync(saved.json.path), true)
  assert.equal(readFileSync(saved.json.path, 'utf8'), content)
  const savedAgain = await call('/api/orchestrator-mode/export', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-export', template: 'pr', content }),
  }))
  assert.equal(savedAgain.status, 200)
  assert.notEqual(savedAgain.json.path, saved.json.path, 'an existing export is not clobbered')

  const internal = await call('/api/orchestrator-mode/export', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-export', template: 'pr', content: 'replayState leaked' }),
  }))
  assert.equal(internal.status, 400)
  const badTemplate = await call('/api/orchestrator-mode/export', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-export', template: 'html', content }),
  }))
  assert.equal(badTemplate.status, 400)
  const missing = await call('/api/orchestrator-mode/export', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'missing-session', template: 'pr', content }),
  }))
  assert.equal(missing.status, 404)
  const crossOrigin = await call('/api/orchestrator-mode/export', request({
    method: 'POST',
    origin: 'https://evil.example',
    body: JSON.stringify({ sessionId: 'session-export', template: 'pr', content }),
  }))
  assert.equal(crossOrigin.status, 403)
}

// 20. v0.9.0 #12: /state (structured turn bucket) and /orchestration (seat
// usage shape) must compute the same budget total and status; cached tokens
// are already included in inputTokens and output tokens must not be dropped.
{
  recordTurnPlannerUsage('session-active', 1, {
    usage: { inputTokens: 1335, cacheReadTokens: 765, outputTokens: 420 },
    durationMs: 1,
  })
  const selected = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-active', advanced: { maxTokensPerTask: 3000, budgetAction: 'downgrade' } }),
  }))
  assert.equal(selected.status, 200)
  const stateBudget = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  const orchestrationBudget = await call('/api/orchestrator-mode/orchestration', request({
    url: '/api/orchestrator-mode/orchestration?sessionId=session-active',
  }))
  assert.equal(stateBudget.json.budget.used, 2520)
  assert.equal(orchestrationBudget.json.budget.used, 2520, 'both routes count 2100 input (incl. 765 cached) + 420 output once')
  assert.equal(stateBudget.json.budget.status, 'warning')
  assert.equal(orchestrationBudget.json.budget.status, 'warning')
  assert.equal(orchestrationBudget.json.budget.ratio, stateBudget.json.budget.ratio)
}

// 21. v0.9.1 #15: subagent attribution entries from the runtime record reach
// the orchestration payload for the panel.
{
  sessions.set('session-attr-ui', {
    header: { id: 'session-attr-ui', agentPreset: 'orchestrator' },
    snapshotEvents: () => [],
  })
  patchSessionOrchestration('session-attr-ui', {
    attributions: [
      { subagentId: 'sub-a', task: 'Change a', paths: ['a.js'], at: 1 },
      { subagentId: 'sub-b', task: 'Change b', paths: ['b.js'], at: 2 },
    ],
  })
  const attr = await call('/api/orchestrator-mode/orchestration', request({
    url: '/api/orchestrator-mode/orchestration?sessionId=session-attr-ui',
  }))
  assert.equal(attr.status, 200)
  assert.equal(attr.json.attributions.length, 2)
  assert.deepEqual(attr.json.attributions.map(entry => [entry.subagentId, entry.paths]), [['sub-a', ['a.js']], ['sub-b', ['b.js']]])
}

// 22. v0.9.1 #19: onReviewComplete is not writable through the web settings
// route, directly or inside advanced.
{
  const before = JSON.stringify(freshStore())
  for (const payload of [
    { sessionId: 'session-active', onReviewComplete: { command: ['echo', 'x'] } },
    { sessionId: 'session-active', advanced: { onReviewComplete: { command: ['echo', 'x'] } } },
  ]) {
    const response = await call('/api/orchestrator-mode/select', request({
      method: 'POST',
      body: JSON.stringify(payload),
    }))
    assert.equal(response.status, 400, `onReviewComplete must not be writable via /select: ${JSON.stringify(payload)}`)
  }
  assert.equal(JSON.stringify(freshStore()), before, 'rejected hook writes leave the preference store unchanged')
}

// 23. v1.0.0 #20: a corrupt preference file produces a recovery notice on /state
// and the settings UI can acknowledge it once (clearing the server notice).
{
  writeFileSync(preferenceFilePath(), '{ this is not valid json', 'utf8')
  freshStore()
  const noticeState = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.equal(noticeState.status, 200)
  assert.equal(noticeState.json.recoveryNotice.kind, 'corrupt')
  assert.match(noticeState.json.recoveryNotice.backupPath, /orchestrator-mode\.json\.corrupt-\d+/)
  assert.ok(String(noticeState.json.recoveryNotice.message).includes('备份'))
  const acknowledged = await call('/api/orchestrator-mode/select', request({
    method: 'POST',
    body: JSON.stringify({ acknowledgeRecoveryNotice: true }),
  }))
  assert.equal(acknowledged.status, 200)
  const clearedState = await call('/api/orchestrator-mode/state', request({
    url: '/api/orchestrator-mode/state?sessionId=session-active&providers=0',
  }))
  assert.equal(clearedState.json.recoveryNotice, undefined)
}

console.log('orchestrator-mode UI tests passed')
