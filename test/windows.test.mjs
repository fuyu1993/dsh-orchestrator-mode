import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-windows-home-'))

const evidence = await import('../evidence.js')
const { createFakeHost } = await import('./fixtures/fake-host.mjs')
const { getSessionOrchestration } = await import('../state.js')

let serial = 0
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orch-windows-repo-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'windows@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Windows'], { cwd: dir })
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

// 1. `path.relative()` may return backslashes on Windows; repoRelativePath must
// normalize them so diff chunks and ledger paths use one separator.
{
  const repo = makeRepo()
  const sub = join(repo, 'packages', 'web')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'file.js'), 'export const a = 1\n', 'utf8')
  const rel = evidence.repoRelativePath(sub, repo, 'file.js')
  assert.equal(rel, 'packages/web/file.js')
  assert.ok(!rel.includes('\\'), 'normalized paths never use a backslash')
  if (process.platform === 'win32') {
    assert.ok(relative(repo, join(sub, 'file.js')).includes('\\'), 'the Windows relative() really returns a backslash')
  }
}

// 2. A CRLF file fingerprints deterministically and still detects an edit.
{
  const dir = mkdtempSync(join(tmpdir(), 'orch-crlf-'))
  writeFileSync(join(dir, 'crlf.js'), 'const a = 1\r\nconst b = 2\r\n', 'utf8')
  const fingerprint = () => {
    const hash = createHash('sha256')
    evidence.mixFileFingerprint(hash, dir, 'crlf.js')
    return hash.digest('hex')
  }
  const first = fingerprint()
  assert.equal(fingerprint(), first, 'the same CRLF bytes produce the same fingerprint')
  writeFileSync(join(dir, 'crlf.js'), 'const a = 1\r\nconst b = 3\r\n', 'utf8')
  assert.notEqual(fingerprint(), first, 'an edit to a CRLF file changes its fingerprint')
}

// 3. `pwsh` is treated as a Shell tool: a read-only call leaves the gate clean,
// while a file-changing call marks the workspace dirty through before/after fingerprints.
{
  const repo = makeRepo()
  serial += 1
  const host = createFakeHost({ cwd: repo, sessionId: `windows-pwsh-${serial}` })
  await host.runTool('pwsh', { command: 'Get-ChildItem' })
  assert.equal(getSessionOrchestration(host.agent.id)?.reviewGate ?? 'clean', 'clean')
  await host.runTool('pwsh', { command: 'Set-Content app.js ...' }, {
    mutate: () => writeFileSync(join(repo, 'app.js'), 'export const version = 2\n', 'utf8'),
  })
  assert.equal(getSessionOrchestration(host.agent.id)?.reviewGate, 'needs_review')
}

// 4. On a case-insensitive filesystem, a screenshot path that differs only in
// case still resolves inside the workspace, while a symlink that leaves it is
// rejected by the realpath boundary check.
{
  const repo = makeRepo()
  const caseDir = join(repo, 'CaseDir')
  mkdirSync(caseDir)
  writeFileSync(join(caseDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))
  const alternateCwd = join(repo, 'casedir')
  if (existsSync(join(alternateCwd, 'shot.png'))) {
    serial += 1
    const host = createFakeHost({ cwd: alternateCwd, sessionId: `windows-case-${serial}` })
    host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'case-insensitive shot ok', findings: [] }) })
    await host.tools.get('orchestrator_review').execute({
      summary: 'case-insensitive screenshot path',
      verification: 'none',
      screenshots: ['SHOT.PNG'],
    }, { agent: host.agent, signal: new AbortController().signal })
    const text = host.lastStreamText()
    assert.ok(!text.includes('outside the working directory'), 'a case-only difference inside the workspace is accepted')

    // The real bug: the candidate is an absolute path whose directory casing
    // differs from the (also valid) cwd casing. The lexical check alone rejects it.
    const absoluteShot = join(caseDir, 'shot.png')
    host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'absolute case-insensitive shot ok', findings: [] }) })
    await host.tools.get('orchestrator_review').execute({
      summary: 'absolute screenshot path with different directory casing',
      verification: 'none',
      screenshots: [absoluteShot],
    }, { agent: host.agent, signal: new AbortController().signal })
    assert.ok(
      !host.lastStreamText().includes('outside the working directory'),
      'an absolute in-workspace path with a different directory case is accepted',
    )

    writeFileSync(join(caseDir, 'notes.js'), 'export const note = 1\n', 'utf8')
    const excerpt = evidence.readContextExcerpts(alternateCwd, [join(caseDir, 'notes.js')])
    assert.ok(excerpt !== undefined && excerpt.text.includes('export const note = 1'), 'absolute contextFiles with different directory casing resolve')
    mkdirSync(join(caseDir, '.dsh'))
    writeFileSync(join(caseDir, '.dsh', 'orchestrator-review.md'), 'Rule text from a differently-cased root.\n', 'utf8')
    const rules = evidence.readReviewRules(alternateCwd)
    assert.ok(rules !== undefined && rules.includes('Rule text from a differently-cased root.'), 'review rules resolve through the differently-cased root')

    const outsideDir = mkdtempSync(join(tmpdir(), 'orch-windows-outside-'))
    const outsideShot = join(outsideDir, 'external.png')
    writeFileSync(outsideShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]))
    const link = join(caseDir, 'escape.png')
    try {
      symlinkSync(outsideShot, link, 'file')
      serial += 1
      const escapeHost = createFakeHost({ cwd: alternateCwd, sessionId: `windows-case-escape-${serial}` })
      escapeHost.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'escaped shot refused', findings: [] }) })
      await escapeHost.tools.get('orchestrator_review').execute({
        summary: 'symlink screenshot boundary',
        verification: 'none',
        screenshots: ['escape.png'],
      }, { agent: escapeHost.agent, signal: new AbortController().signal })
      const escapeText = escapeHost.lastStreamText()
      assert.ok(escapeText.includes('escape.png (outside the working directory)'), 'the realpath boundary rejects the symlink')
    } catch (error) {
      // Some Windows runners cannot create symlinks without extra privileges;
      // the path test above still covers case-insensitive normalization there.
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    }
  } else {
    console.log('windows case-insensitive filesystem check skipped (case-sensitive filesystem)')
  }
}

console.log('orchestrator-mode Windows/path regression tests passed')
