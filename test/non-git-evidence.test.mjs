import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The plugin mounts the real runtime against a fake Host; keep its state in a
// throwaway DSH_HOME like the other scenario tests.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-nongit-home-'))

const {
  buildNonGitEvidence,
  buildNonGitFallbackEvidence,
  computeLineDiff,
  diffWorkspaceSnapshots,
  formatDiffStat,
  snapshotWorkspace,
  unifiedDiff,
  WORKSPACE_SNAPSHOT_FILE_MAX_BYTES,
  WORKSPACE_SNAPSHOT_MAX_BYTES,
  WORKSPACE_SNAPSHOT_MAX_FILES,
} = await import('../evidence.js')
const { createFakeHost, textOfMessages } = await import('./fixtures/fake-host.mjs')

function makeWorkspace(label) {
  return mkdtempSync(join(tmpdir(), `orch-nongit-${label}-`))
}

let serial = 0
function makeHost(cwd, config = {}) {
  serial += 1
  return createFakeHost({
    cwd,
    sessionId: `nongit-${serial}`,
    config: { timeoutSeconds: 60, diffMaxChars: 12000, ...config },
  })
}

const reviewPass = () => JSON.stringify({ verdict: 'pass', summary: 'Looks good.', findings: [] })

async function runReview(host) {
  host.enqueue({ text: reviewPass() })
  return host.tools.get('orchestrator_review').execute(
    { summary: 'non-git review', verification: 'node --check app.js' },
    { agent: host.agent, signal: new AbortController().signal },
  )
}

/** The user message sent to the Orchestrator by the latest review call. */
function latestReviewText(host) {
  return textOfMessages(host.lastCall()?.streamOptions?.messages?.slice(-1) ?? [])
}

// ---------------------------------------------------------------------------
// 1. Zero-dependency unified diff: line ops, hunks, new/deleted files.
// ---------------------------------------------------------------------------
{
  const ops = computeLineDiff('one\ntwo\nthree\n', 'one\nTWO\nthree\n')
  assert.deepEqual(
    ops.map(op => `${op.type}:${op.line}`),
    ['equal:one', 'delete:two', 'insert:TWO', 'equal:three'],
  )

  const modified = unifiedDiff('one\ntwo\nthree\nfour\nfive\n', 'one\nTWO\nthree\nfour\nfive\n', { path: 'src/app.js' })
  assert.ok(modified.startsWith('diff --git a/src/app.js b/src/app.js\n'))
  assert.ok(modified.includes('\n--- a/src/app.js\n+++ b/src/app.js\n'))
  assert.ok(modified.includes('@@ -1,5 +1,5 @@\n one\n-two\n+TWO\n three\n four\n five\n'))

  // Changes far apart become two separate hunks with the usual 3-line context.
  const separated = unifiedDiff(
    'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n',
    'A\nb\nc\nd\ne\nf\ng\nh\ni\nJ\n',
    { path: 'separated.txt' },
  )
  assert.ok(separated.includes('@@ -1,4 +1,4 @@'))
  assert.ok(separated.includes('@@ -7,4 +7,4 @@'))
  assert.equal((separated.match(/^@@ /gm) ?? []).length, 2)

  const added = unifiedDiff(undefined, 'created line\n', { path: 'created.js' })
  assert.ok(added.includes('new file mode 100644'))
  assert.ok(added.includes('--- /dev/null\n+++ b/created.js\n@@ -0,0 +1 @@\n+created line\n'))

  const emptyAdded = unifiedDiff(undefined, '', { path: 'empty.txt' })
  assert.ok(emptyAdded.includes('--- /dev/null\n+++ b/empty.txt\n'))
  assert.ok(!emptyAdded.includes('@@'))

  const deleted = unifiedDiff('gone line\n', undefined, { path: 'gone.js' })
  assert.ok(deleted.includes('deleted file mode 100644'))
  assert.ok(deleted.includes('--- a/gone.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone line\n'))

  assert.equal(unifiedDiff('same\n', 'same\n', { path: 'same.txt' }), '')
  const noNewline = unifiedDiff('tail', 'tail\n', { path: 'tail.txt' })
  assert.ok(noNewline.includes('\\ No newline at end of file'))
  assert.ok(noNewline.includes('-tail\n'))

  // A tiny edit-distance cap forces the bounded whole-middle replacement path,
  // which must still parse as a valid single-file diff.
  const capped = unifiedDiff('a\nb\nc\nd\n', 'a\nX\nY\nZ\nd\n', { path: 'capped.txt', maxEditDistance: 0 })
  assert.ok(capped.includes('@@ -1,4 +1,5 @@'))
  assert.ok(capped.includes('-b\n-c\n') && capped.includes('+X\n+Y\n+Z\n'))
}

// ---------------------------------------------------------------------------
// 2. Snapshot limits use the documented defaults and fail closed (never throw).
// ---------------------------------------------------------------------------
{
  assert.equal(WORKSPACE_SNAPSHOT_MAX_FILES, 400)
  assert.equal(WORKSPACE_SNAPSHOT_FILE_MAX_BYTES, 64 * 1024)
  assert.equal(WORKSPACE_SNAPSHOT_MAX_BYTES, 4 * 1024 * 1024)

  const many = makeWorkspace('many-')
  for (let index = 0; index < 401; index += 1) {
    writeFileSync(join(many, `f${String(index).padStart(3, '0')}.txt`), 'x\n')
  }
  const tooManyFiles = snapshotWorkspace(many)
  assert.equal(tooManyFiles.ok, false)
  assert.equal(tooManyFiles.reason, 'too-many-files')

  const big = makeWorkspace('big-')
  writeFileSync(join(big, 'big.txt'), `${'x'.repeat(64 * 1024)}\n`)
  const tooLarge = snapshotWorkspace(big)
  assert.equal(tooLarge.ok, false)
  assert.equal(tooLarge.reason, 'file-too-large')

  const heavy = makeWorkspace('heavy-')
  const exactlyAtCap = `${'x'.repeat(64 * 1024 - 1)}\n` // 64 KiB: allowed per file
  for (let index = 0; index < 65; index += 1) {
    writeFileSync(join(heavy, `t${String(index).padStart(2, '0')}.txt`), exactlyAtCap)
  }
  const tooHeavy = snapshotWorkspace(heavy)
  assert.equal(tooHeavy.ok, false)
  assert.equal(tooHeavy.reason, 'total-size')

  const missing = snapshotWorkspace(join(tmpdir(), 'orch-nongit-workspace-does-not-exist-'))
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'unreadable')

  const noise = makeWorkspace('noise-')
  mkdirSync(join(noise, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(noise, 'app.js'), 'export const ok = true\n')
  writeFileSync(join(noise, 'node_modules', 'pkg', 'index.js'), 'ignored\n')
  const snapshot = snapshotWorkspace(noise)
  assert.equal(snapshot.ok, true)
  assert.deepEqual([...snapshot.files.keys()], ['app.js'])
}

// ---------------------------------------------------------------------------
// 3. Sensitive files: metadata only in the snapshot, never content or a chunk.
// ---------------------------------------------------------------------------
{
  const dir = makeWorkspace('sensitive-')
  mkdirSync(join(dir, 'config'), { recursive: true })
  writeFileSync(join(dir, 'app.js'), 'export const v = 1\n')
  writeFileSync(join(dir, '.env'), 'SERVICE_TOKEN=SENSITIVE_MARKER_ONE\n')
  writeFileSync(join(dir, 'config', 'credentials.json'), '{"secret":"SENSITIVE_MARKER_TWO"}\n')

  const before = snapshotWorkspace(dir)
  assert.equal(before.ok, true)
  assert.deepEqual([...before.files.keys()], ['app.js'])
  const snapshotText = [...before.files.values()].join('\n')
  assert.ok(!snapshotText.includes('SENSITIVE_MARKER_ONE'))
  assert.ok(!snapshotText.includes('SENSITIVE_MARKER_TWO'))

  writeFileSync(join(dir, '.env'), 'SERVICE_TOKEN=SENSITIVE_MARKER_THREE\n')
  writeFileSync(join(dir, 'config', 'credentials.json'), '{"secret":"SENSITIVE_MARKER_FOUR"}\n')
  writeFileSync(join(dir, 'app.js'), 'export const v = 2\n')
  const after = snapshotWorkspace(dir)
  assert.equal(after.ok, true)
  const comparison = diffWorkspaceSnapshots(before, after)
  assert.deepEqual([...comparison.chunks.keys()], ['app.js'])
  assert.ok(comparison.text.includes('diff --git a/app.js b/app.js'))
  for (const marker of ['SENSITIVE_MARKER_ONE', 'SENSITIVE_MARKER_TWO', 'SENSITIVE_MARKER_THREE', 'SENSITIVE_MARKER_FOUR']) {
    assert.ok(!comparison.text.includes(marker), `${marker} must not appear in diff evidence`)
  }
  assert.ok(comparison.changedPaths.includes('.env'), 'changedPaths still names hidden paths')
  assert.ok(comparison.changedPaths.includes('config/credentials.json'))
  assert.ok(comparison.withheld.includes('.env'))
  const stat = formatDiffStat(comparison.text)
  assert.deepEqual(
    { added: stat.added, removed: stat.removed, files: stat.files },
    { added: 1, removed: 1, files: 1 },
  )
}

// ---------------------------------------------------------------------------
// 3b. changedPaths/diffStat cover every changed file even when the diff budget
//     trims a file; new files land in `untracked`, modified ones in `chunks`.
// ---------------------------------------------------------------------------
{
  const dir = makeWorkspace('budget-')
  const bigLines = Array.from({ length: 120 }, (_, index) => `export const value${index} = "original-${index}"`)
  const big = `${bigLines.join('\n')}\n`
  writeFileSync(join(dir, 'a.js'), 'export const a = 1\n')
  writeFileSync(join(dir, 'z-big.js'), big)
  const before = snapshotWorkspace(dir)
  writeFileSync(join(dir, 'a.js'), 'export const a = 2\n')
  writeFileSync(join(dir, 'new.js'), 'export const fresh = true\n')
  writeFileSync(join(dir, 'z-big.js'), big.replace(/original-/g, 'changed-value-'))
  const after = snapshotWorkspace(dir)

  const evidence = buildNonGitEvidence(before, after, {
    charBudget: 2000,
    priority: new Set(),
    redactSecrets: true,
    sensitivePaths: [],
  })
  assert.ok(evidence !== undefined)
  assert.deepEqual([...evidence.changedPaths].sort(), ['a.js', 'new.js', 'z-big.js'])
  assert.equal(evidence.diffStat.files, 3)
  assert.equal(evidence.diffStat.added, 1 + 1 + 120)
  assert.equal(evidence.diffStat.removed, 1 + 120)
  assert.ok(evidence.chunks.has('a.js'))
  assert.ok(evidence.untracked.has('new.js'))
  assert.ok(!evidence.chunks.has('new.js'), 'a new file is not a modified-file chunk')
  assert.ok(!evidence.chunks.has('z-big.js'), 'a budget-omitted file is not marked reviewed')
  assert.ok(evidence.text.includes('  z-big.js'), 'changedPaths still lists the omitted file')
  assert.ok(!evidence.text.includes('+export const value0 = "changed-value-0"'), 'the omitted diff is not sent')

  const fallback = buildNonGitFallbackEvidence(
    ['app.js:25:1798179664174', 'huge.txt:65537:1798179664145'],
    { detail: 'huge.txt (65537 bytes > 65536)', touchedPaths: ['app.js'] },
  )
  assert.ok(fallback.text.includes('建议 `git init` 以获得完整审查'))
  assert.ok(fallback.text.includes('  app.js:25:1798179664174'))
  assert.deepEqual(fallback.changedPaths, ['app.js'])
  assert.equal(fallback.diffStat, undefined)
  assert.equal(fallback.chunks.size, 0)
  assert.equal(fallback.untracked.size, 0)
}

// ---------------------------------------------------------------------------
// 4. End-to-end (a): edit an existing file + create a new one in a non-Git dir.
// ---------------------------------------------------------------------------
{
  const dir = makeWorkspace('e2e-diff-')
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\nexport const name = "demo"\n')
  const host = makeHost(dir)
  // A read call is the turn's first tool call, so the baseline is captured
  // before anything in this turn can modify the workspace.
  await host.runTool('read', { file_path: 'app.js' })
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => {
      writeFileSync(join(dir, 'app.js'), 'export const version = 2\nexport const name = "demo"\n')
      writeFileSync(join(dir, 'created.js'), 'export const created = true\n')
    },
  })

  const result = await runReview(host)
  assert.equal(result.verdict, 'pass')
  const prompt = host.lastStreamText()
  assert.ok(prompt.includes('[repository evidence collected by runtime (non-git directory)]'))
  assert.ok(prompt.includes('diff --git a/app.js b/app.js'))
  assert.ok(prompt.includes('--- a/app.js\n+++ b/app.js'))
  assert.ok(prompt.includes('-export const version = 1'))
  assert.ok(prompt.includes('+export const version = 2'))
  assert.ok(prompt.includes('diff --git a/created.js b/created.js'))
  assert.ok(prompt.includes('--- /dev/null\n+++ b/created.js'))
  assert.ok(prompt.includes('+export const created = true'))
  assert.ok(prompt.includes('Diff stat: +2 -1 across 2 file(s)'))
  assert.ok(!prompt.includes('path:bytes:mtimeMs'))
}

// ---------------------------------------------------------------------------
// 5. End-to-end (incremental): chunks/untracked feed diffEvidenceSince().
// ---------------------------------------------------------------------------
{
  const dir = makeWorkspace('e2e-incremental-')
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\n')
  const host = makeHost(dir)
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => {
      writeFileSync(join(dir, 'app.js'), 'export const version = 2\n')
      writeFileSync(join(dir, 'created.js'), 'export const created = true\n')
    },
  })
  let result = await runReview(host)
  assert.equal(result.verdict, 'pass')
  assert.ok(latestReviewText(host).includes('diff --git a/created.js b/created.js'))

  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(dir, 'app.js'), 'export const version = 3\n'),
  })
  result = await runReview(host)
  assert.equal(result.verdict, 'pass')
  const latest = latestReviewText(host)
  assert.ok(latest.includes('[repository evidence since the previous review round]'))
  assert.ok(latest.includes('Unchanged new files: created.js'))
  assert.ok(latest.includes('-export const version = 1'))
  assert.ok(latest.includes('+export const version = 3'))
  assert.ok(!latest.includes('+export const created = true'), 'unchanged new-file content is not resent')
}

// ---------------------------------------------------------------------------
// 6. End-to-end (c): the baseline survives later syncs within the turn, and a
//    new user message rebuilds it from the current workspace.
// ---------------------------------------------------------------------------
{
  const dir = makeWorkspace('e2e-turn-')
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\n')
  const host = makeHost(dir)
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(dir, 'app.js'), 'export const version = 2\n'),
  })
  // A read tool calls syncReviewTurn + captureTurnBaseHead again; the turn's
  // original baseline (version 1) must not be replaced here.
  await host.runTool('read', { file_path: 'app.js' })
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(dir, 'app.js'), 'export const version = 2b\n'),
  })
  let result = await runReview(host)
  assert.equal(result.verdict, 'pass')
  let latest = latestReviewText(host)
  assert.ok(latest.includes('-export const version = 1'), 'diff is still against the turn baseline')
  assert.ok(latest.includes('+export const version = 2b'))

  // A new user message changes the turn marker: syncReviewTurn drops
  // turnBaseHead and the next tool call captures a fresh version-2b baseline.
  host.messages.push({ role: 'user', content: [{ type: 'text', text: 'Now bump it again.' }] })
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(dir, 'app.js'), 'export const version = 3\n'),
  })
  result = await runReview(host)
  assert.equal(result.verdict, 'pass')
  latest = latestReviewText(host)
  assert.ok(latest.includes('-export const version = 2b'), 'new turn diffs from the rebuilt baseline')
  assert.ok(latest.includes('+export const version = 3'))
  assert.ok(!latest.includes('-export const version = 1'))
}

// ---------------------------------------------------------------------------
// 7. End-to-end (b): over the snapshot limit → file list + git init hint; the
//    review still completes normally.
// ---------------------------------------------------------------------------
{
  const dir = makeWorkspace('e2e-fallback-')
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\n')
  writeFileSync(join(dir, 'huge.txt'), `${'x'.repeat(64 * 1024)}\n`)
  const host = makeHost(dir)
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(dir, 'app.js'), 'export const version = 2\n'),
  })

  const result = await runReview(host)
  assert.equal(result.verdict, 'pass')
  const prompt = host.lastStreamText()
  assert.ok(prompt.includes('Full content evidence is unavailable'))
  assert.ok(prompt.includes('huge.txt (65537 bytes > 65536)'))
  assert.ok(prompt.includes('建议 `git init` 以获得完整审查'))
  assert.ok(prompt.includes('Files (path:bytes:mtimeMs):'))
  assert.ok(prompt.includes('app.js:'))
  assert.ok(prompt.includes('huge.txt:'))
  assert.ok(!prompt.includes('diff --git a/app.js'))
  assert.ok(!prompt.includes('@@ -'))
}

// ---------------------------------------------------------------------------
// 8. End-to-end (d): a rotated sensitive file is never sent, even though its
//    path is reported as changed/withheld.
// ---------------------------------------------------------------------------
{
  const dir = makeWorkspace('e2e-sensitive-')
  writeFileSync(join(dir, 'app.js'), 'export const value = "visible"\n')
  writeFileSync(join(dir, '.env'), 'SERVICE_TOKEN=LITERAL_ENV_TOKEN_A_4f9x\n')
  const host = makeHost(dir)
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => {
      writeFileSync(join(dir, 'app.js'), 'export const value = "changed"\n')
      writeFileSync(join(dir, '.env'), 'SERVICE_TOKEN=LITERAL_ENV_TOKEN_B_7k2m\n')
    },
  })

  const result = await runReview(host)
  assert.equal(result.verdict, 'pass')
  const prompt = host.lastStreamText()
  assert.ok(prompt.includes('diff --git a/app.js b/app.js'))
  assert.ok(prompt.includes('+export const value = "changed"'))
  assert.ok(!prompt.includes('LITERAL_ENV_TOKEN_A_4f9x'))
  assert.ok(!prompt.includes('LITERAL_ENV_TOKEN_B_7k2m'))
  assert.ok(!prompt.includes('diff --git a/.env'))
  assert.ok(!prompt.includes('SERVICE_TOKEN='))
  assert.ok(prompt.includes('.env (content withheld)'))
}

console.log('orchestrator-mode non-git content evidence tests passed')
