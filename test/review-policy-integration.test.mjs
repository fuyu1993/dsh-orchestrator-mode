import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-review-policy-home-'))

const { createFakeHost } = await import('./fixtures/fake-host.mjs')
const { getSessionOrchestration } = await import('../state.js')
const {
  reviewEntryFromText,
  reviewForSession,
  reviewHistoryForSession,
} = await import('../ui-inspect.js')

let serial = 0

function makeRepo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-review-policy-repo-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'policy@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Policy'], { cwd: dir })
  const all = { 'app.js': 'export const version = 1\n', 'README.md': '# Demo\n\nInitial docs.\n', ...files }
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content, 'utf8')
  }
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

function makeHost(repo, config = {}) {
  serial += 1
  return createFakeHost({
    cwd: repo,
    sessionId: `review-policy-${serial}`,
    config: { timeoutSeconds: 300, diffMaxChars: 8000, ...config },
  })
}

async function editFile(host, repo, path, content) {
  await host.runTool('edit', { file_path: path }, {
    mutate: () => {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), content, 'utf8')
    },
  })
}

async function review(host, args = {}) {
  return await host.tools.get('orchestrator_review').execute({
    summary: 'submission',
    verification: 'node --test -> ok',
    ...args,
  }, { agent: host.agent, signal: new AbortController().signal })
}

function lastMessageText(host) {
  const messages = host.lastCall()?.streamOptions?.messages
  const last = Array.isArray(messages) ? messages[messages.length - 1] : undefined
  return JSON.stringify(last ?? '')
}

function snapshotFor(sessionId) {
  const record = getSessionOrchestration(sessionId)
  return {
    record,
    review: reviewForSession(record, [], () => undefined),
    history: reviewHistoryForSession(record, [], () => undefined),
  }
}

// ---------------------------------------------------------------------------
// Default policy: a docs-only change is a trivial light review. The panel
// snapshot and the rendered tool text both carry the tier.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo)
  const sessionId = host.agent.id
  await editFile(host, repo, 'README.md', '# Demo\n\nUpdated docs with a typo fix.\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Docs look right.', findings: [] }) })
  const result = await review(host, { summary: 'fixed docs' })
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls.at(-1).config.reasoningEffort, 'low', 'a trivial light review uses low reasoning effort')
  assert.equal(result.verdict, 'pass')
  assert.equal(result.reviewTier, 'trivial · light')
  assert.equal(result.skipped, undefined)
  assert.equal(getSessionOrchestration(sessionId).reviewGate, 'passed')
  const rendered = host.tools.get('orchestrator_review').output.render({}, result)[0].text
  assert.ok(rendered.split('\n', 1)[0].endsWith('· trivial · light'), 'the tool header shows the review tier')
  assert.equal(reviewEntryFromText(rendered).reviewTier, 'trivial · light', 'the rendered header parses back to the tier')
  const snapshot = snapshotFor(sessionId)
  assert.equal(snapshot.record.reviews.at(-1).reviewTier, 'trivial · light')
  assert.equal(snapshot.review.reviewTier, 'trivial · light')
  assert.equal(snapshot.history.at(-1).reviewTier, 'trivial · light')
}

// ---------------------------------------------------------------------------
// reviewPolicy.trivial = 'skip': a docs-only change never calls the reviewer,
// is recorded as a pass, and unlocks the gate.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo, { reviewPolicy: { trivial: 'skip' } })
  const sessionId = host.agent.id
  await editFile(host, repo, 'README.md', '# Demo\n\nSmall docs-only edit.\n')
  const result = await review(host, { summary: 'docs only' })
  assert.equal(host.calls.length, 0, 'a skipped trivial review must not spend an Orchestrator call')
  assert.equal(result.verdict, 'pass')
  assert.equal(result.skipped, true)
  assert.equal(result.reviewTier, 'trivial · skip')
  assert.equal(result.findings.length, 0)
  assert.ok(result.summary.includes('reviewPolicy'))
  assert.equal(getSessionOrchestration(sessionId).reviewGate, 'passed')
  const record = getSessionOrchestration(sessionId).reviews.at(-1)
  assert.equal(record.verdict, 'pass')
  assert.equal(record.reviewTier, 'trivial · skip')
  const rendered = host.tools.get('orchestrator_review').output.render({}, result)[0].text
  assert.ok(rendered.split('\n', 1)[0].endsWith('· trivial · skip'))
  assert.equal(reviewEntryFromText(rendered).reviewTier, 'trivial · skip')
  // A skipped pass leaves no lock, so turn-stopping does not nudge.
  await host.runTurnStopping()
}

// ---------------------------------------------------------------------------
// Risk paths always win over a skip policy: high reasoning effort, a full diff
// (also on a re-review) and the +50% diff budget.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo({ 'db/migrations/001.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY);\n' })
  const host = makeHost(repo, { reviewPolicy: { trivial: 'skip' } })
  await editFile(host, repo, 'db/migrations/001.sql',
    'CREATE TABLE users (id INTEGER PRIMARY KEY);\n-- high-risk first marker\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Migration is fine.', findings: [] }) })
  const first = await review(host, { summary: 'migration change' })
  assert.equal(host.calls.length, 1, 'a risk path must still be reviewed even when trivial is skip')
  assert.equal(host.calls.at(-1).config.reasoningEffort, 'high')
  assert.equal(first.reviewTier, 'high-risk')
  assert.equal(first.round, 1)
  assert.ok(lastMessageText(host).includes('high-risk first marker'), 'the high-risk round sends the full diff')

  await editFile(host, repo, 'db/migrations/001.sql',
    'CREATE TABLE users (id INTEGER PRIMARY KEY);\n-- high-risk first marker\n-- high-risk second marker\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Second migration change is fine.', findings: [] }) })
  const second = await review(host, { summary: 'second migration change' })
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls.at(-1).config.reasoningEffort, 'high')
  assert.equal(second.reviewTier, 'high-risk')
  assert.equal(second.round, 2)
  assert.ok(lastMessageText(host).includes('high-risk first marker'),
    'a high-risk re-review sends the full diff, not only the incremental change')
  assert.ok(lastMessageText(host).includes('high-risk second marker'))
  const messages = host.lastCall().streamOptions.messages
  assert.ok(messages.length >= 3, 'the high-risk re-review keeps the threaded conversation (effort is part of the route key)')
}

// ---------------------------------------------------------------------------
// An open finding prevents a trivial skip. The next tiny/docs-only edit must
// still be reviewed; resolving the finding then unlocks the gate.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo, { reviewPolicy: { trivial: 'skip', trivialLines: 1 } })
  await editFile(host, repo, 'app.js', 'export const version = 2\n')
  const finding = { severity: 'major', file: 'app.js', line: 1, problem: 'Version bump has no regression test', fix: 'Add a test' }
  host.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Missing test.', findings: [finding] }) })
  const first = await review(host, { summary: 'bumped version' })
  assert.equal(host.calls.length, 1, 'a change at/above trivialLines is reviewed normally')
  assert.equal(first.verdict, 'fail')
  assert.equal(first.reviewTier, 'standard')
  assert.equal(getSessionOrchestration(host.agent.id).reviewGate, 'failed')
  const findingId = first.findings[0].id

  // Restore the code change so this round is docs-only: without the open
  // finding the skip policy would now bypass the reviewer entirely.
  await editFile(host, repo, 'app.js', 'export const version = 1\n')
  await editFile(host, repo, 'README.md', '# Demo\n\nDocumented the version bump.\n')
  host.enqueue({ text: JSON.stringify({
    verdict: 'pass',
    summary: 'Test added and finding resolved.',
    findings: [],
    findingStatuses: [{ id: findingId, status: 'resolved' }],
  }) })
  const second = await review(host, { summary: 'added the test and docs' })
  assert.equal(host.calls.length, 2, 'an open finding forces a light review instead of a trivial skip')
  assert.equal(host.calls.at(-1).config.reasoningEffort, 'low')
  assert.equal(second.reviewTier, 'trivial · light')
  assert.equal(second.verdict, 'pass')
  assert.equal(second.resolvedFindings.length, 1)
  assert.equal(second.resolvedFindings[0].status, 'resolved')
  assert.equal(getSessionOrchestration(host.agent.id).reviewGate, 'passed')
  assert.ok(host.lastStreamText().includes(findingId), 'the light follow-up still carries the open finding id')
}

// ---------------------------------------------------------------------------
// Git untracked new files count towards the trivial threshold. A one-line
// tracked edit plus a large new module must be standard (and must not be
// skipped under trivial: 'skip'). Unknown-size untracked files are conservative.
// ---------------------------------------------------------------------------
{
  const newModule = `${Array.from({ length: 25 }, (_, index) => `export const value${index} = ${index}`).join('\n')}\n`
  for (const reviewPolicy of [undefined, { trivial: 'skip' }]) {
    const repo = makeRepo()
    const host = makeHost(repo, reviewPolicy === undefined ? {} : { reviewPolicy })
    await editFile(host, repo, 'app.js', 'export const version = 2\n')
    await editFile(host, repo, 'new-module.js', newModule)
    host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Fine.', findings: [] }) })
    const result = await review(host, { summary: 'one-line tracked edit plus a new module' })
    assert.equal(host.calls.length, 1, `the new file is reviewed (${JSON.stringify(reviewPolicy)})`)
    assert.equal(result.reviewTier, 'standard', 'tracked + untracked lines exceed the trivial threshold')
    assert.equal(result.skipped, undefined)
    assert.equal(host.calls.at(-1).config.reasoningEffort, undefined, 'a standard review does not downgrade effort')
  }

  const huge = 'x'.repeat(100 * 1024)
  for (const [path, content] of [
    ['huge-new.js', huge],
    ['image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])],
  ]) {
    const repo = makeRepo()
    const host = makeHost(repo, { reviewPolicy: { trivial: 'skip' } })
    await editFile(host, repo, 'app.js', 'export const version = 2\n')
    await host.runTool('edit', { file_path: path }, {
      mutate: () => writeFileSync(join(repo, path), content),
    })
    host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Fine.', findings: [] }) })
    const result = await review(host, { summary: 'tiny edit with an uncounted untracked file' })
    assert.equal(host.calls.length, 1, `an unknown-size untracked file prevents a trivial skip (${path})`)
    assert.equal(result.reviewTier, 'standard')
    assert.equal(result.skipped, undefined)
  }
}

// ---------------------------------------------------------------------------
// reviewPolicy: false disables grading entirely, even for a docs-only change.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo, { reviewPolicy: false })
  await editFile(host, repo, 'README.md', '# Demo\n\nSmall docs-only edit.\n')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Docs look right.', findings: [] }) })
  const result = await review(host, { summary: 'docs with policy disabled' })
  assert.equal(host.calls.length, 1)
  assert.equal(result.reviewTier, 'standard')
  assert.equal(host.calls.at(-1).config.reasoningEffort, undefined)
}

console.log('orchestrator-mode review-policy integration tests passed')
