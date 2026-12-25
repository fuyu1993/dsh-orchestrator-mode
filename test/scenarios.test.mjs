import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-scenario-home-'))

const { createFakeHost } = await import('./fixtures/fake-host.mjs')
const { getSessionOrchestration } = await import('../state.js')

let serial = 0
let templateRepo

function buildTemplateRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orch-scenario-template-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'scenario@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Scenario'], { cwd: dir })
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

function makeRepo() {
  if (templateRepo === undefined) templateRepo = buildTemplateRepo()
  const dir = mkdtempSync(join(tmpdir(), 'orch-scenario-repo-'))
  cpSync(templateRepo, dir, { recursive: true })
  return dir
}

function makeHost(repo, config = {}) {
  serial += 1
  return createFakeHost({
    cwd: repo,
    sessionId: `scenario-${serial}`,
    config: { timeoutSeconds: 300, diffMaxChars: 4000, ...config },
  })
}

const signal = () => new AbortController().signal

function reviewPass() {
  return JSON.stringify({ verdict: 'pass', summary: 'Looks good.', findings: [] })
}

function reviewFail() {
  return JSON.stringify({
    verdict: 'fail',
    summary: 'A blocking issue remains.',
    findings: [{ severity: 'major', file: 'app.js', problem: 'Version is not incremented correctly.', fix: 'Bump version.' }],
  })
}

// 1. plan → edit → review fail → fix → review pass → turn-stopping releases.
async function runFlow() {
  const repo = makeRepo()
  const host = makeHost(repo)
  const sessionId = host.agent.id

  host.enqueue({ text: 'Plan:\n1. Edit app.js\n2. Run the test command.' })
  const plan = await host.tools.get('orchestrator_plan').execute({ summary: 'app.js is small', relevantFiles: ['app.js'] }, { agent: host.agent, signal: signal() })
  assert.ok(plan.plan.includes('Edit app.js'))

  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(repo, 'app.js'), 'export const version = 2\n', 'utf8'),
  })
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'needs_review', 'an edit dirties the review gate')

  host.enqueue({ text: reviewFail() })
  const failed = await host.tools.get('orchestrator_review').execute({ summary: 'first attempt', verification: 'node --check app.js' }, { agent: host.agent, signal: signal() })
  assert.equal(failed.verdict, 'fail')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'failed')

  const steeredAfterFail = host.agent.steered.length
  await host.runTurnStopping(1)
  assert.equal(host.agent.steered.length, steeredAfterFail + 1, 'turn-stopping steers back after a failed review')

  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(repo, 'app.js'), 'export const version = 3\n', 'utf8'),
  })
  host.enqueue({ text: reviewPass() })
  const passed = await host.tools.get('orchestrator_review').execute({ summary: 'fixed', verification: 'node --check app.js' }, { agent: host.agent, signal: signal() })
  assert.equal(passed.verdict, 'pass')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'passed')

  const steeredBeforeRelease = host.agent.steered.length
  await host.runTurnStopping(1)
  assert.equal(host.agent.steered.length, steeredBeforeRelease, 'a passing gate lets turn-stopping finish without a nudge')
}

// 2. Primary timeout → fallback model takes over.
async function runFallback() {
  const repo = makeRepo()
  const host = makeHost(repo, {
    timeoutSeconds: 0.2,
    fallbackSelection: { provider: 'mock', model: 'backup' },
  })

  host.enqueue({ hang: true }, { text: 'Backup plan: edit app.js, then verify.' })
  const startedAt = Date.now()
  const result = await host.tools.get('orchestrator_plan').execute({ summary: 'needs a plan' }, { agent: host.agent, signal: signal() })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 2000, `the timeout fallback finishes promptly (${elapsed}ms)`)
  assert.ok(result.plan.includes('Backup plan'), 'the fallback model supplied the plan')
  assert.equal(result.model, 'backup')
  assert.ok(String(result.note ?? '').includes('fallback'), 'the result discloses that the fallback answered')
  assert.deepEqual(host.calls.map(call => call.config.model), ['top-tier', 'backup'])
}

// 3. An edit during an in-flight review keeps the gate locked / needs review.
async function runConcurrent() {
  const repo = makeRepo()
  const host = makeHost(repo)
  const sessionId = host.agent.id

  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(repo, 'app.js'), 'export const version = 2\n', 'utf8'),
  })

  host.enqueue({
    text: reviewPass(),
    onStream: async () => {
      await host.runTool('edit', { file_path: 'app.js' }, {
        mutate: () => writeFileSync(join(repo, 'app.js'), 'export const version = 3\n', 'utf8'),
      })
    },
  })
  const result = await host.tools.get('orchestrator_review').execute({ summary: 'review with a concurrent write', verification: 'node --check app.js' }, { agent: host.agent, signal: signal() })
  assert.equal(result.verdict, 'pass')
  assert.ok(String(result.note ?? '').includes('workspace changed'), 'the stale review is disclosed')
  assert.notEqual(getSessionOrchestration(sessionId)?.reviewGate, 'passed', 'a stale pass never unlocks the gate')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'needs_review')
}

const startedAt = Date.now()
for (let round = 0; round < 20; round += 1) {
  await runFlow()
  await runFallback()
  await runConcurrent()
}
const elapsed = Date.now() - startedAt
console.log(`orchestrator-mode scenario replay tests passed (20 × 3 runs, ${elapsed}ms)`)
