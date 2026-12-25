import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-budget-metrics-'))

const { createFakeHost } = await import('./fixtures/fake-host.mjs')
const { getSessionOrchestration } = await import('../state.js')
const { clearMetrics, metricsFilePath, readMetrics, aggregateMetrics } = await import('../metrics.js')

function makeHost(config) {
  const cwd = mkdtempSync(join(tmpdir(), 'orch-budget-cwd-'))
  return createFakeHost({
    cwd,
    sessionId: `budget-${Math.random().toString(36).slice(2, 8)}`,
    config: { timeoutSeconds: 300, ...config },
  })
}

async function plan(host, text) {
  host.enqueue({ text })
  return await host.tools.get('orchestrator_plan').execute({ summary: 'budget probe' }, { agent: host.agent })
}

// ---------------------------------------------------------------------------
// #12: the second call over maxTokensPerTask downgrades to stallSelection, the
// result discloses it, and a new user turn resets the per-turn counter.
// ---------------------------------------------------------------------------
{
  const host = makeHost({
    provider: 'mock',
    model: 'top-tier',
    stallSelection: { provider: 'mock', model: 'fast-exec' },
    advanced: { maxTokensPerTask: 300 },
  })
  const first = await plan(host, 'Plan one\n1. Inspect')
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].config.model, 'top-tier')
  assert.ok(String(first.note ?? '').includes('预算'), 'the first over-budget result carries a budget notice')

  const second = await plan(host, 'Plan two\n1. Change')
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[1].config.model, 'fast-exec', 'the over-budget call is downgraded to the configured cheaper route')
  assert.ok(String(second.note ?? '').includes('预算降级'), 'the downgraded result says 预算降级')
  assert.equal(second.model, 'fast-exec')

  host.messages.push({ role: 'user', content: [{ type: 'text', text: 'A new task starts here.' }] })
  const third = await plan(host, 'Plan three\n1. Next task')
  assert.equal(host.calls.length, 3)
  assert.equal(host.calls[2].config.model, 'top-tier', 'a new user turn resets the per-turn budget counter')
  assert.equal(String(third.note ?? '').includes('预算降级'), false)
}

// ---------------------------------------------------------------------------
// #12: a cost budget uses the configured per-million prices (decimal limits)
// and the same downgrade path.
// ---------------------------------------------------------------------------
{
  const host = makeHost({
    provider: 'mock',
    model: 'top-tier',
    stallSelection: { provider: 'mock', model: 'fast-exec' },
    pricing: { 'mock/top-tier': { input: 1, output: 1, currency: 'USD' } },
    advanced: { maxCostPerTask: 0.0001 },
  })
  await plan(host, 'Plan one')
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].config.model, 'top-tier')
  const second = await plan(host, 'Plan two')
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[1].config.model, 'fast-exec')
  assert.ok(String(second.note ?? '').includes('预算降级'))
}

// ---------------------------------------------------------------------------
// #12: stop action returns an explanatory result, makes no further model call
// and releases the review gate as exhausted. ask stops before the next call.
// ---------------------------------------------------------------------------
{
  const host = makeHost({
    provider: 'mock',
    model: 'top-tier',
    stallSelection: { provider: 'mock', model: 'fast-exec' },
    advanced: { maxTokensPerTask: 300, budgetAction: 'stop' },
  })
  await plan(host, 'Plan one')
  const stopped = await plan(host, 'Plan two')
  assert.equal(host.calls.length, 1, 'budgetAction=stop must not make the next model call')
  assert.equal(stopped.unavailable, true)
  assert.match(stopped.plan, /budget limit reached/)
  assert.equal(getSessionOrchestration(host.agent.id).reviewGate, 'exhausted')
}

{
  const host = makeHost({
    provider: 'mock',
    model: 'top-tier',
    stallSelection: { provider: 'mock', model: 'fast-exec' },
    advanced: { maxTokensPerTask: 300, budgetAction: 'ask' },
  })
  await plan(host, 'Plan one')
  await assert.rejects(() => plan(host, 'Plan two'), /budget limit reached/)
  assert.equal(host.calls.length, 1, 'budgetAction=ask pauses before making the next call')
}

// ---------------------------------------------------------------------------
// #13: with metrics enabled, three finished turns write three sanitized rows
// and aggregate by model pairing. A disabled host adds nothing.
// ---------------------------------------------------------------------------
{
  clearMetrics()
  const host = makeHost({
    provider: 'mock',
    model: 'top-tier',
    executorProvider: 'mock',
    executorModel: 'fast-exec',
    metrics: true,
    requireReview: false,
  })
  for (let turn = 1; turn <= 3; turn += 1) {
    if (turn > 1) host.messages.push({ role: 'user', content: [{ type: 'text', text: `Task ${turn}` }] })
    await plan(host, `Plan ${turn}`)
    await host.runTurnStopping(turn)
  }
  const rows = readMetrics()
  assert.equal(rows.length, 3, 'three finished turns produce three rows')
  assert.equal(rows.every(row => row.orchestrator?.model === 'top-tier'), true)
  assert.equal(rows.every(row => row.executor?.model === 'fast-exec'), true)
  assert.equal(rows.every(row => row.reviewRounds === 0 && row.verdict === 'none'), true)
  assert.equal(rows.every(row => typeof row.tokens?.planner?.input === 'number'), true)
  const json = JSON.stringify(rows)
  for (const forbidden of ['Plan one', 'Plan two', 'Plan three', 'budget probe', 'Task 2', 'message', 'prompt', 'summary', 'diff', 'requirements']) {
    assert.equal(json.includes(forbidden), false, `metrics rows must not contain ${forbidden}`)
  }
  const groups = aggregateMetrics(rows)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].tasks, 3)
  assert.equal(groups[0].orchestrator.model, 'top-tier')
  assert.equal(groups[0].executor.model, 'fast-exec')

  // Running the turn-stopping hook again for the same turn must not duplicate.
  await host.runTurnStopping(3)
  assert.equal(readMetrics().length, 3)

  const disabled = makeHost({ provider: 'mock', model: 'top-tier', metrics: false, requireReview: false })
  await plan(disabled, 'disabled plan')
  await disabled.runTurnStopping(1)
  assert.equal(readMetrics().length, 3, 'metrics:false writes nothing')
  assert.equal(metricsFilePath().endsWith('metrics.jsonl'), true)
}

// ---------------------------------------------------------------------------
// #12: a budget-downgraded follow-up review starts a fresh reviewer session
// with the full diff, never the primary model's replayState/incremental slice.
// ---------------------------------------------------------------------------
{
  const repo = mkdtempSync(join(tmpdir(), 'orch-budget-review-'))
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'budget@example.com'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'Budget'], { cwd: repo })
  writeFileSync(join(repo, 'app.js'), 'export const version = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })
  const host = createFakeHost({
    cwd: repo,
    sessionId: 'budget-review-session',
    config: {
      provider: 'mock',
      model: 'top-tier',
      stallSelection: { provider: 'mock', model: 'fast-exec' },
      advanced: { maxTokensPerTask: 300, maxReviewRounds: 5 },
    },
  })
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(repo, 'app.js'), 'export const version = 2\n// first marker\n', 'utf8'),
  })
  host.enqueue({
    text: JSON.stringify({ verdict: 'pass', summary: 'first pass', findings: [] }),
    replayState: 'primary-replay',
  })
  const reviewTool = host.tools.get('orchestrator_review')
  const signal = () => new AbortController().signal
  const first = await reviewTool.execute({ summary: 'first', verification: 'ok' }, { agent: host.agent, signal: signal() })
  assert.equal(first.verdict, 'pass')
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].config.model, 'top-tier')
  const firstSessionId = host.calls[0].streamOptions.sessionId

  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'second pass', findings: [] }) })
  const second = await reviewTool.execute({ summary: 'second', verification: 'ok' }, { agent: host.agent, signal: signal() })
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[1].config.model, 'fast-exec', 'the follow-up review is downgraded')
  assert.notEqual(host.calls[1].streamOptions.sessionId, firstSessionId,
    'the downgraded review gets a fresh session id')
  assert.equal(host.calls[1].streamOptions.messages.length, 1,
    'the downgraded review starts a single-turn prompt instead of reusing the primary thread')
  const secondPayload = JSON.stringify(host.calls[1].streamOptions.messages)
  assert.equal(secondPayload.includes('primary-replay'), false, 'the primary replayState is not sent to the cheaper model')
  assert.ok(secondPayload.includes('first marker'), 'the downgraded review receives the full diff')
  assert.ok(String(second.note ?? '').includes('预算降级'))
}

// ---------------------------------------------------------------------------
// #13: the executor can be the conversation's active model (model/selection
// event) rather than an explicit executorProvider/executorModel config.
// ---------------------------------------------------------------------------
{
  clearMetrics()
  const host = makeHost({
    provider: 'mock',
    model: 'top-tier',
    metrics: true,
    requireReview: false,
    pricing: {
      'mock/top-tier': { input: 1, output: 1, currency: 'USD' },
      'mock/fast-exec': { input: 0.5, output: 0.5, currency: 'USD' },
    },
  })
  host.agent.session.snapshotEvents = () => [
    { type: 'model/selection', data: { provider: 'mock', model: 'fast-exec' } },
    { type: 'user/message', data: { id: 'metrics-u1' } },
  ]
  await plan(host, 'Plan for session model')
  await host.runTurnStopping(1)
  const rows = readMetrics()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].executor?.provider, 'mock')
  assert.equal(rows[0].executor?.model, 'fast-exec')
  assert.equal(rows[0].cost?.currency, 'USD')
  assert.ok(typeof rows[0].cost?.amount === 'number' && rows[0].cost.amount > 0, 'cost is recorded for the session executor')
}

console.log('orchestrator-mode budget/metrics integration tests passed')
