import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-redaction-test-'))

const {
  isSensitivePath,
  prioritizeDiff,
  readContextExcerpts,
  readUntrackedEvidence,
  redactSecrets,
  SENSITIVE_PATH_RE,
} = await import('../evidence.js')

// 1. Built-in sensitive paths and caller-supplied globs.
for (const path of ['.env', 'config/.env.local', 'certs/server.pem', 'keys/id_rsa', 'keys/id_ed25519.pub', '.npmrc', 'secrets.json', 'src/credentials.json', '.ssh/config']) {
  assert.equal(isSensitivePath(path), true, `sensitive by default: ${path}`)
}
for (const path of ['src/app.js', 'README.md', 'src/keyboard.ts', 'docs/secret-notes.md']) {
  assert.equal(isSensitivePath(path), false, `not sensitive: ${path}`)
}
assert.equal(isSensitivePath('config/prod.vault', ['**/*.vault']), true)
assert.equal(isSensitivePath('src/prod.vault', ['**/*.vault']), true)
assert.equal(isSensitivePath('config/prod.vault', ['*.vault']), true)
assert.equal(isSensitivePath('src/app.js', ['**/*.vault']), false)
assert.ok(SENSITIVE_PATH_RE.test('deploy/id_rsa'))

// 2. Redaction covers provider keys, PEM blocks and quoted secret assignments.
{
  const openaiValue = 'sk-' + 'testkey'.repeat(4)
  const openai = redactSecrets(`const key = "${openaiValue}"\n`)
  assert.equal(openai.count, 1)
  assert.ok(openai.text.includes('«redacted:openai-key»'))
  assert.ok(!openai.text.includes(openaiValue))

  const awsValue = 'AKIA' + 'IOSFODNN7EXAMPLE'
  const aws = redactSecrets(`AWS_ACCESS_KEY_ID=${awsValue}`)
  assert.equal(aws.count, 1)
  assert.ok(aws.text.includes('«redacted:aws-access-key»'))

  const githubValue = 'ghp_' + 'a'.repeat(36)
  const github = redactSecrets(`token: ${githubValue}`)
  assert.equal(github.count, 1)
  assert.ok(github.text.includes('«redacted:github-token»'))

  const pemValue = '-----BEGIN ' + 'TEST PRIVATE KEY-----'
  const pem = redactSecrets(`${pemValue}\n`)
  assert.equal(pem.count, 1)
  assert.equal(pem.text, '«redacted:private-key»\n')

  const assignment = redactSecrets('const password = "correct-horse-battery-staple"\n')
  assert.equal(assignment.count, 1)
  assert.ok(assignment.text.includes('«redacted:secret-assignment»'))
  assert.ok(!assignment.text.includes('correct-horse-battery-staple'))

  const jsonValue = 'json-secret-value-1234'
  const json = redactSecrets(`{"api_key": "${jsonValue}"}`)
  assert.equal(json.count, 1)
  assert.ok(json.text.includes('«redacted:secret-assignment»'))
  assert.ok(!json.text.includes(jsonValue))

  const prefixed = redactSecrets('const DB_PASSWORD = "correct-horse-battery-staple"\n')
  assert.equal(prefixed.count, 1)
  assert.ok(prefixed.text.includes('«redacted:secret-assignment»'))
  const mySecret = redactSecrets('MY_SECRET = "correct-horse-battery-staple"\n')
  assert.equal(mySecret.count, 1)
  assert.ok(mySecret.text.includes('«redacted:secret-assignment»'))

  const pemBody = 'A'.repeat(64)
  const truncatedPem = redactSecrets(`-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n${'B'.repeat(40)}\n`)
  assert.equal(truncatedPem.count, 1)
  assert.ok(truncatedPem.text.includes('«redacted:private-key»'))
  assert.ok(!truncatedPem.text.includes(pemBody), 'a truncated PEM body is redacted with its header')
  const diffPem = redactSecrets(`+-----BEGIN PRIVATE KEY-----\n+${pemBody}\n`)
  assert.equal(diffPem.count, 1)
  assert.ok(!diffPem.text.includes(pemBody))

  const clean = redactSecrets('export const answer = 42\n')
  assert.deepEqual(clean, { text: 'export const answer = 42\n', count: 0 })

  // The placeholder inserted by one rule must not be re-redacted by the
  // generic assignment rule.
  const combined = redactSecrets(`const api_key = "${openaiValue}"`)
  assert.equal(combined.count, 1)
  assert.ok(!combined.text.includes('redacted:secret-assignment'))
}

// 3. A sensitive diff chunk is withheld before budgeting, while ordinary files
// are still returned unchanged.
{
  const chunk = (name, body) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n+${body}\n`
  const fakeSecret = 'plain-fake-secret-value'
  const raw = `${chunk('.env', `SECRET=${fakeSecret}`)}${chunk('src/a.js', 'export const a = 1')}`
  const filtered = prioritizeDiff(raw, 10000, new Set())
  assert.ok(filtered.withheldPaths.has('.env'))
  assert.ok(!filtered.diff.includes(fakeSecret))
  assert.ok(filtered.diff.includes('src/a.js'))
  assert.ok(filtered.diff.includes('.env (sensitive path, withheld)'))

  const off = prioritizeDiff(raw, 10000, new Set(), { redactSecrets: false })
  assert.equal(off.withheldPaths.size, 0)
  assert.ok(off.diff.includes(fakeSecret), 'redactSecrets:false keeps the pre-0.8.0 diff')

  const globFiltered = prioritizeDiff(chunk('config/prod.vault', 'value'), 10000, new Set(), { sensitivePaths: ['**/*.vault'] })
  assert.ok(globFiltered.withheldPaths.has('config/prod.vault'))
}

// 4. Untracked sensitive files are listed as withheld and never read into a block.
{
  const repo = mkdtempSync(join(tmpdir(), 'orch-sensitive-untracked-'))
  const fakeSecret = 'plain-fake-secret-value'
  writeFileSync(join(repo, '.env'), `API_TOKEN=${fakeSecret}\n`, 'utf8')
  writeFileSync(join(repo, 'app.js'), 'export const ok = true\n', 'utf8')
  const result = readUntrackedEvidence(repo, '?? .env\n?? app.js\n', 4000)
  assert.deepEqual([...result.blocks.keys()], ['app.js'])
  assert.ok(result.withheld.includes('.env'))
  assert.ok(result.text.includes('.env (sensitive path, withheld)'))
  assert.ok(!result.text.includes(fakeSecret))

  const onlySensitive = readUntrackedEvidence(repo, '?? .env\n', 4000)
  assert.equal(onlySensitive.blocks.size, 0)
  assert.ok(onlySensitive.text.includes('.env (sensitive path, withheld)'))

  const off = readUntrackedEvidence(repo, '?? .env\n', 4000, undefined, { redactSecrets: false })
  assert.ok(off.blocks.has('.env'), 'redactSecrets:false restores reading')
  assert.ok(off.text.includes(fakeSecret))
}

// 5. contextFiles: a sensitive path is refused with a marker, a git-ignored path
// is refused through git check-ignore, and the flag turns both checks off.
{
  const repo = mkdtempSync(join(tmpdir(), 'orch-sensitive-context-'))
  mkdirSync(join(repo, 'src'))
  execFileSync('git', ['init'], { cwd: repo })
  writeFileSync(join(repo, '.gitignore'), 'ignored.log\n', 'utf8')
  const fakeSecret = 'plain-fake-secret-value'
  writeFileSync(join(repo, '.env'), `API_TOKEN=${fakeSecret}\n`, 'utf8')
  writeFileSync(join(repo, 'ignored.log'), 'ignored content\n', 'utf8')
  writeFileSync(join(repo, 'src/a.js'), 'export const a = 1\n', 'utf8')
  const result = readContextExcerpts(repo, ['.env', 'ignored.log', 'src/a.js'])
  assert.ok(result.text.includes('src/a.js'))
  assert.ok(result.text.includes('1: export const a = 1'))
  assert.ok(result.text.includes('.env (sensitive path, withheld)'))
  assert.ok(result.text.includes('ignored.log (git-ignored, withheld)'))
  assert.ok(!result.text.includes(fakeSecret))
  assert.ok(!result.text.includes('ignored content'))

  const off = readContextExcerpts(repo, ['.env', 'ignored.log', 'src/a.js'], undefined, { redactSecrets: false })
  assert.ok(off.text.includes(fakeSecret))
  assert.ok(off.text.includes('ignored content'))
  assert.ok(!off.text.includes('(sensitive path, withheld)'))
}

// 6. End to end: the real orchestrator_review tool redacts before the model
// call, withholds sensitive paths, and reports the count in its tool result.
{
  const { createFakeHost } = await import('./fixtures/fake-host.mjs')
  const { getSessionOrchestration } = await import('../state.js')
  const repo = mkdtempSync(join(tmpdir(), 'orch-sensitive-e2e-'))
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'redaction@example.com'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'Redaction'], { cwd: repo })
  writeFileSync(join(repo, 'app.js'), 'export const version = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

  const fakeKey = 'sk-' + 'test'.repeat(4)
  const envSecret = 'plain-env-secret-value'
  writeFileSync(join(repo, '.env'), `API_TOKEN=${envSecret}\n`, 'utf8')
  const host = createFakeHost({ cwd: repo, sessionId: 'redaction-e2e' })
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(repo, 'app.js'), `export const key = "${fakeKey}"\nexport const version = 2\n`, 'utf8'),
  })
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Redacted review ok.', findings: [] }) })
  const result = await host.tools.get('orchestrator_review').execute({
    summary: 'adds a key',
    verification: 'node --check app.js',
    contextFiles: ['.env'],
  }, { agent: host.agent, signal: new AbortController().signal })
  assert.equal(result.verdict, 'pass')
  const sent = host.lastStreamText()
  assert.ok(sent.includes('«redacted:openai-key»'))
  assert.ok(!sent.includes(fakeKey), 'the raw API key never reaches the Orchestrator prompt')
  assert.ok(!sent.includes(envSecret), 'the .env content never reaches the Orchestrator prompt')
  assert.ok(sent.includes('.env (sensitive path, withheld)'))
  assert.ok(sent.includes('已脱敏 1 处'), 'the review prompt discloses the redaction count')
  assert.ok(String(result.note ?? '').includes('已脱敏 1 处'), 'the tool result reports the redaction count')
  assert.equal(getSessionOrchestration('redaction-e2e')?.reviewGate, 'passed')

  // Incremental round: changing only a withheld file must still disclose it
  // instead of claiming the tree is byte-identical to the previous round.
  writeFileSync(join(repo, '.env'), 'API_TOKEN=plain-env-secret-two\n', 'utf8')
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Incremental withheld check ok.', findings: [] }) })
  await host.tools.get('orchestrator_review').execute({
    summary: 'changes only the withheld env file',
    verification: 'none',
  }, { agent: host.agent, signal: new AbortController().signal })
  const incrementalSent = host.lastStreamText()
  assert.ok(incrementalSent.includes('.env (sensitive path, withheld)'), 'the incremental round keeps the withheld disclosure')
  assert.ok(!incrementalSent.includes('byte-identical to the previous review round'), 'a withheld-only change is not reported as no change')
}

console.log('orchestrator-mode redaction tests passed')
