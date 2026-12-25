import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-v091-home-'))

const { createFakeHost } = await import('./fixtures/fake-host.mjs')
const { getSessionOrchestration, getTaskUsage, loadStore, writeOrchestratorPreference } = await import('../state.js')
const { clearMetrics, readMetrics } = await import('../metrics.js')

function makeRepo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-v091-repo-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'v091@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'V091'], { cwd: dir })
  const all = { 'app.js': 'export const app = 1\n', ...files }
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content, 'utf8')
  }
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

function makeHost(repo, config = {}, sessionId) {
  return createFakeHost({
    cwd: repo,
    sessionId: sessionId ?? `v091-${Math.random().toString(36).slice(2, 8)}`,
    config: { provider: 'mock', model: 'top-tier', timeoutSeconds: 300, ...config },
  })
}

async function edit(host, repo, path, content) {
  await host.runTool('edit', { file_path: path }, {
    mutate: () => {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), content, 'utf8')
    },
  })
}

async function review(host, args = {}) {
  return await host.tools.get('orchestrator_review').execute({
    summary: 'submission', verification: 'node --test -> ok', ...args,
  }, { agent: host.agent, signal: new AbortController().signal })
}

// ---------------------------------------------------------------------------
// #17: the dynamic system prompt carries the planPolicy hint per user message.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo, { planPolicy: 'auto' }, 'plan-policy-auto')
  const section = host.systemSections.find(entry => entry.name === 'orchestrator-mode-protocol')
  assert.ok(section, 'the protocol system-prompt section was registered')
  const promptFor = (text) => {
    host.messages = [{ role: 'user', content: [{ type: 'text', text }] }]
    return section.text({ session: host.agent.session })
  }
  const chat = promptFor('请解释一下这个项目是做什么的，谢谢。')
  assert.ok(chat.includes('本轮可直接执行，无需 `orchestrator_plan`'), 'pure Q&A gets the direct hint')
  const complex = promptFor('实现 web/login.js 的校验、添加 api/rate.js 限流中间件、编写 tests/login.test.js 并更新 docs/deploy.md 部署文档。')
  assert.ok(complex.includes('本轮建议先规划'), 'a multi-requirement cross-module request gets the plan hint')
  assert.ok(complex.includes('orchestrator_plan'))

  const always = makeHost(repo, { planPolicy: 'always' }, 'plan-policy-always')
  const alwaysSection = always.systemSections.find(entry => entry.name === 'orchestrator-mode-protocol')
  always.messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  assert.ok(alwaysSection.text({ session: always.agent.session }).includes('本轮建议先规划'), 'always forces a plan hint')
  const manual = makeHost(repo, { planPolicy: 'manual' }, 'plan-policy-manual')
  const manualSection = manual.systemSections.find(entry => entry.name === 'orchestrator-mode-protocol')
  manual.messages = [{ role: 'user', content: [{ type: 'text', text: '实现多个模块并测试' }] }]
  const manualText = manualSection.text({ session: manual.agent.session })
  assert.ok(!manualText.includes('本轮建议先规划'), 'manual leaves planning entirely to the executor')
  assert.ok(!manualText.includes('本轮可直接执行'), 'manual adds no hint')
}

// ---------------------------------------------------------------------------
// #17 + #13: a plan call with no following edit is recorded in the metrics row.
// ---------------------------------------------------------------------------
{
  clearMetrics()
  const repo = makeRepo()
  const host = makeHost(repo, { metrics: true, requireReview: false }, 'plan-metric')
  host.enqueue({ text: 'Plan one\n1. X' })
  await host.tools.get('orchestrator_plan').execute({ summary: 'plan' }, { agent: host.agent })
  await host.runTurnStopping(1)
  const rows = readMetrics()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].planWithoutEdit, 1, 'a plan followed by no edit is counted')

  // Edit after the plan: the turn no longer counts as a wasted plan.
  host.messages.push({ role: 'user', content: [{ type: 'text', text: 'second task' }] })
  host.enqueue({ text: 'Plan two\n1. Y' })
  await host.tools.get('orchestrator_plan').execute({ summary: 'plan again' }, { agent: host.agent })
  await edit(host, repo, 'app.js', 'export const app = 2\n')
  await host.runTurnStopping(2)
  const after = readMetrics()
  assert.equal(after.length, 2)
  assert.equal(after[1].planWithoutEdit, 0, 'an edit after the plan cancels the plan-without-edit count')
}

// ---------------------------------------------------------------------------
// #16: high-risk changes run the secondary reviewer in parallel with an
// independent session; its major finding makes the merged verdict fail and is
// attributed to the secondary source. Normal changes do not trigger it.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo({ 'db/migrations/001.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY);\n' })
  const host = makeHost(repo, {
    secondaryReviewer: { provider: 'mock', model: 'reviewer-2', reasoningEffort: 'high', when: 'high-risk' },
  }, 'secondary-high-risk')
  await edit(host, repo, 'db/migrations/001.sql', 'CREATE TABLE users (id INTEGER PRIMARY KEY);\n-- add email\n')
  const responder = (call) => call.config.model === 'top-tier'
    ? { text: JSON.stringify({ verdict: 'pass', summary: 'Primary approves.', findings: [] }) }
    : { text: JSON.stringify({
        verdict: 'fail', summary: 'Secondary found a problem.',
        findings: [{ severity: 'major', file: 'db/migrations/001.sql', line: 1, problem: 'Missing email column constraint', fix: 'Add a NOT NULL email column' }],
      }) }
  host.enqueue(responder, responder)
  const result = await review(host)
  assert.equal(host.calls.length, 2, 'both reviewers are called in parallel')
  assert.deepEqual(host.calls.map(call => call.config.model).sort(), ['reviewer-2', 'top-tier'])
  assert.notEqual(host.calls[0].streamOptions.sessionId, host.calls[1].streamOptions.sessionId, 'each reviewer gets an independent session')
  assert.equal(result.verdict, 'fail', 'the stricter secondary verdict wins')
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].source, 'secondary')
  assert.equal(result.findings[0].severity, 'major')
  assert.equal(result.secondaryReview.model, 'reviewer-2')
  assert.equal(result.secondaryReview.verdict, 'fail')
  assert.equal(result.usage, '600 in / 120 out (33% cached)', 'the round usage line merges both reviewers tokens')
  assert.equal(getTaskUsage(host.agent.id).calls, 2, 'the secondary call is counted in the task usage/budget ledger')
  assert.equal(result.conflicts[0].file, 'db/migrations/001.sql')
  assert.equal(result.note.includes('审查分歧'), true)
  const snap = getSessionOrchestration(host.agent.id).reviews.at(-1)
  assert.equal(snap.findings[0].source, 'secondary')
  assert.equal(snap.conflicts[0].file, 'db/migrations/001.sql')

  const normalRepo = makeRepo()
  const normal = makeHost(normalRepo, { secondaryReviewer: { provider: 'mock', model: 'reviewer-2', when: 'high-risk' } }, 'secondary-normal')
  await edit(normal, normalRepo, 'app.js', 'export const app = 2\n')
  normal.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }) })
  const normalResult = await review(normal)
  assert.equal(normal.calls.length, 1, 'non-high-risk changes do not call the secondary reviewer')
  assert.equal(normalResult.secondaryReview, undefined)
}

// ---------------------------------------------------------------------------
// #16: when the next review's budget is already exhausted, the secondary
// reviewer is skipped with a note and no secondary call is made.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo({ 'db/migrations/001.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY);\n' })
  const host = makeHost(repo, {
    stallSelection: { provider: 'mock', model: 'fast-exec' },
    secondaryReviewer: { provider: 'mock', model: 'reviewer-2', when: 'high-risk' },
    advanced: { maxTokensPerTask: 100 },
  }, 'secondary-budget-skip')
  host.enqueue({ text: 'Plan first\n1. Do it' })
  await host.tools.get('orchestrator_plan').execute({ summary: 'plan first' }, { agent: host.agent })
  await edit(host, repo, 'db/migrations/001.sql', 'CREATE TABLE users (id INTEGER PRIMARY KEY);\n-- changed\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Primary still passes.', findings: [] }) })
  const result = await review(host)
  assert.equal(result.secondaryReview.skipped, true)
  assert.equal(result.secondaryReview.reason, 'budget')
  assert.ok(String(result.note ?? '').includes('副审已跳过'))
  assert.equal(host.calls.some(call => call.config.model === 'reviewer-2'), false, 'the skipped secondary never calls its model')
}

// ---------------------------------------------------------------------------
// #18: only rules whose paths intersect the round's changed files are sent;
// the rule section is byte-identical across two rounds with the same hit set.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo({
    'web/a.js': 'export const a = 1\n',
    'infra/main.tf': 'resource "x" "y" {}\n',
    '.dsh/orchestrator-review.md': 'LEGACY GLOBAL RULE\n',
    '.dsh/review-rules/web.md': '---\npaths:\n  - web/**\npriority: 10\n---\nWEB RULE ONLY\n',
    '.dsh/review-rules/infra.md': '---\npaths:\n  - infra/**\npriority: 20\n---\nINFRA RULE ONLY\n',
    '.dsh/review-rules/global.md': 'GLOBAL DIR RULE\n',
  })
  const host = makeHost(repo, { reviewThread: 'off' }, 'review-rules-path')
  await edit(host, repo, 'web/a.js', 'export const a = 2\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }) })
  const first = await review(host)
  const firstPrompt = host.lastStreamText()
  assert.ok(firstPrompt.includes('WEB RULE ONLY'))
  assert.ok(firstPrompt.includes('LEGACY GLOBAL RULE'))
  assert.ok(firstPrompt.includes('GLOBAL DIR RULE'))
  assert.ok(!firstPrompt.includes('INFRA RULE ONLY'), 'infra rule is not injected for a web-only change')
  assert.ok(String(first.note ?? '').includes('web.md'))
  assert.ok(!String(first.note ?? '').includes('infra.md'))
  const extractRules = text => /\[repository review rules\]\n([\s\S]*?)\n\n\[/.exec(text)?.[1]
  const rules1 = extractRules(firstPrompt)
  assert.ok(rules1 && rules1.includes('WEB RULE ONLY'))

  await edit(host, repo, 'web/a.js', 'export const a = 3\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'ok again', findings: [] }) })
  await review(host)
  const rules2 = extractRules(host.lastStreamText())
  assert.equal(rules2, rules1, 'the same effective rule set produces byte-identical rule text')
}

// ---------------------------------------------------------------------------
// #18: in threaded mode a changed effective rule set resets the review thread
// and sends the new rule; an unchanged set keeps reusing the threaded session.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo({
    'web/a.js': 'export const a = 1\n',
    'infra/main.tf': 'resource "x" "y" {}\n',
    '.dsh/review-rules/web.md': '---\npaths:\n  - web/**\n---\nWEB THREAD RULE\n',
    '.dsh/review-rules/infra.md': '---\npaths:\n  - infra/**\n---\nINFRA THREAD RULE\n',
  })
  const host = makeHost(repo, {}, 'review-rules-threaded')
  await edit(host, repo, 'web/a.js', 'export const a = 2\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }) })
  const first = await review(host)
  assert.equal(first.verdict, 'pass')
  assert.ok(host.lastStreamText().includes('WEB THREAD RULE'))
  assert.ok(!host.lastStreamText().includes('INFRA THREAD RULE'))

  await edit(host, repo, 'web/a.js', 'export const a = 1\n')
  await edit(host, repo, 'infra/main.tf', 'resource "x" "y" { changed = true }\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'ok2', findings: [] }) })
  const second = await review(host)
  assert.equal(second.verdict, 'pass')
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[1].streamOptions.messages.length, 1, 'a changed rule set resets the threaded review to a fresh full prompt')
  const secondPrompt = host.lastStreamText()
  assert.ok(secondPrompt.includes('INFRA THREAD RULE'), 'the newly applicable rule reaches the reviewer after a thread reset')
  assert.ok(!secondPrompt.includes('WEB THREAD RULE'), 'a rule that no longer matches is not injected')
  assert.ok(String(second.note ?? '').includes('infra.md'))
}

// ---------------------------------------------------------------------------
// #19: onReviewComplete runs without a shell and its stdin is the sanitized
// conclusion JSON; a missing command only adds a warning and keeps the verdict.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo, { onReviewComplete: { command: ['git', 'notes', 'add', '-F', '-'], timeoutSeconds: 5 } }, 'hook-git-notes')
  await edit(host, repo, 'app.js', 'export const app = 2\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Looks good.', findings: [] }) })
  const result = await review(host)
  assert.equal(result.verdict, 'pass')
  assert.equal(String(result.note ?? '').includes('onReviewComplete'), false, 'successful hook adds no warning')
  const notes = execFileSync('git', ['notes', 'show', 'HEAD'], { cwd: repo, encoding: 'utf8' })
  const payload = JSON.parse(notes)
  assert.equal(payload.verdict, 'pass')
  assert.equal(payload.provider, 'mock')
  assert.equal(payload.model, 'top-tier')
  assert.equal(Array.isArray(payload.findings), true)
  assert.equal('replayState' in payload, false)
  assert.equal('reviewEpoch' in payload, false)

  const badRepo = makeRepo()
  const bad = makeHost(badRepo, { onReviewComplete: { command: ['definitely-not-a-real-command-v091'] } }, 'hook-missing')
  await edit(bad, badRepo, 'app.js', 'export const app = 3\n')
  bad.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Still pass.', findings: [] }) })
  const badResult = await review(bad)
  assert.equal(badResult.verdict, 'pass', 'a failed hook never changes the review verdict')
  assert.ok(String(badResult.note ?? '').includes('onReviewComplete'), 'a failed hook adds a warning note')
  assert.equal(getSessionOrchestration(bad.agent.id).reviewGate, 'passed')
}

// A malformed hook config is preserved for validation and produces a warning,
// not silence or a gate change.
{
  const repo = makeRepo()
  const bad = makeHost(repo, { onReviewComplete: { command: 'echo not-an-array' } }, 'hook-invalid-config')
  await edit(bad, repo, 'app.js', 'export const app = 4\n')
  bad.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Invalid hook config.', findings: [] }) })
  const result = await review(bad)
  assert.equal(result.verdict, 'pass')
  assert.ok(String(result.note ?? '').includes('onReviewComplete 配置无效'), 'invalid hook config surfaces a warning')
  assert.equal(getSessionOrchestration(bad.agent.id).reviewGate, 'passed')
}

// Invalid onReviewComplete values survive load/save so a later UI preference
// write cannot silently delete a mistyped local hook, and the validation error
// can still surface as a review warning.
{
  const previousHome = process.env.DSH_HOME
  const tmpHome = mkdtempSync(join(tmpdir(), 'orch-hook-store-'))
  process.env.DSH_HOME = tmpHome
  try {
    const badHook = { command: 'not-an-array' }
    writeFileSync(join(tmpHome, 'orchestrator-mode.json'), JSON.stringify({ onReviewComplete: badHook, requireReview: false }), 'utf8')
    const loaded = loadStore()
    assert.deepEqual(loaded.onReviewComplete, badHook, 'loadStore preserves the raw invalid hook for validation')
    writeOrchestratorPreference({ scope: 'global', requireReview: true })
    const persisted = JSON.parse(readFileSync(join(tmpHome, 'orchestrator-mode.json'), 'utf8'))
    assert.deepEqual(persisted.onReviewComplete, badHook, 'an unrelated preference write does not delete the mistyped hook')
  } finally {
    process.env.DSH_HOME = previousHome
  }
}

console.log('orchestrator-mode v0.9.1 integration tests passed')
