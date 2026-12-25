import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  buildReviewHookPayload,
  DEFAULT_REVIEW_HOOK_TIMEOUT_SECONDS,
  MAX_REVIEW_HOOK_TIMEOUT_SECONDS,
  normalizeReviewHook,
  REVIEW_HOOK_MAX_FINDINGS,
  REVIEW_HOOK_MAX_OUTPUT_BYTES,
  REVIEW_HOOK_SCHEMA_VERSION,
  runReviewHook,
  sanitizeReviewHookPayload,
  validateReviewHook,
} from '../review-hook.js'

const workdir = mkdtempSync(join(tmpdir(), 'orch-review-hook-'))
const cwd = realpathSync(workdir)
after(() => {
  rmSync(workdir, { recursive: true, force: true })
})

const basePayload = {
  schemaVersion: 1,
  verdict: 'pass',
  summary: 'looks good',
  provider: 'provider-a',
  model: 'model-a',
  round: 1,
  reviewTier: 'standard',
  findings: [],
  findingCount: 0,
  usage: null,
}

// Reads the hook JSON from stdin and echoes the parsed payload plus argv/cwd.
const ECHO_STDIN = [
  "let s = ''",
  "process.stdin.setEncoding('utf8')",
  "process.stdin.on('data', (chunk) => { s += chunk })",
  "process.stdin.on('end', () => {",
  '  const payload = JSON.parse(s)',
  '  console.log(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), payload }))',
  "  process.stderr.write('probe note\\n')",
  '})',
].join('\n')

// ---------------------------------------------------------------------------
// #19 Preference validation
// ---------------------------------------------------------------------------

test('normalizeReviewHook accepts argv arrays, defaults timeout and does not mutate', () => {
  const raw = { command: ['git', 'notes', 'add', '-F', '-'] }
  const hook = normalizeReviewHook(raw)
  assert.deepEqual(hook, { command: ['git', 'notes', 'add', '-F', '-'], timeoutSeconds: 10 })
  assert.equal(hook.timeoutSeconds, DEFAULT_REVIEW_HOOK_TIMEOUT_SECONDS)
  assert.equal(DEFAULT_REVIEW_HOOK_TIMEOUT_SECONDS, 10)
  assert.equal(MAX_REVIEW_HOOK_TIMEOUT_SECONDS, 120)
  assert.notEqual(hook.command, raw.command, 'the command array is copied')
  assert.deepEqual(raw, { command: ['git', 'notes', 'add', '-F', '-'] }, 'the raw preference is not mutated')
  assert.deepEqual(normalizeReviewHook(hook), hook, 'normalization is idempotent')
  assert.deepEqual(normalizeReviewHook({ command: ['/usr/bin/env', 'node', 'x.js'], timeoutSeconds: 2.5 }),
    { command: ['/usr/bin/env', 'node', 'x.js'], timeoutSeconds: 2.5 })
  assert.equal(normalizeReviewHook({ command: ['echo', 'hi'], timeoutSeconds: MAX_REVIEW_HOOK_TIMEOUT_SECONDS }).timeoutSeconds, 120)
  assert.deepEqual(normalizeReviewHook({ command: ['echo', ' two words '] }).command, ['echo', ' two words '],
    'argument whitespace is preserved verbatim')
  assert.deepEqual(normalizeReviewHook({ command: ['echo'], extra: 'ignored' }),
    { command: ['echo'], timeoutSeconds: 10 }, 'unknown keys are ignored')
})

test('normalizeReviewHook rejects malformed commands and timeouts and keeps them distinct from unconfigured', () => {
  const sparse = []
  sparse[1] = 'x'
  const invalid = [
    'git notes add',
    'git',
    42,
    true,
    ['git', 'notes'],
    {},
    { command: 'git notes add' },
    { command: [] },
    { command: ['git', ''] },
    { command: ['git', '   '] },
    { command: ['git', 42] },
    { command: ['git', null] },
    { command: ['git', ['nested']] },
    { command: ['git', 'a\0b'] },
    { command: ['g\0it', 'x'] },
    { command: sparse },
    { command: ['git'], timeoutSeconds: 0 },
    { command: ['git'], timeoutSeconds: -1 },
    { command: ['git'], timeoutSeconds: NaN },
    { command: ['git'], timeoutSeconds: Infinity },
    { command: ['git'], timeoutSeconds: '10' },
    { command: ['git'], timeoutSeconds: null },
    { command: ['git'], timeoutSeconds: true },
    { command: ['git'], timeoutSeconds: MAX_REVIEW_HOOK_TIMEOUT_SECONDS + 0.0001 },
  ]
  for (const raw of invalid) {
    assert.equal(normalizeReviewHook(raw), undefined, `invalid hook: ${JSON.stringify(raw)}`)
    const validation = validateReviewHook(raw)
    if (raw === undefined || raw === null) {
      assert.deepEqual(validation, { configured: false, ok: true })
    } else {
      assert.equal(validation.configured, true)
      assert.equal(validation.ok, false)
      assert.equal(typeof validation.error, 'string')
      assert.ok(validation.error.length > 0)
    }
  }

  assert.deepEqual(validateReviewHook(undefined), { configured: false, ok: true })
  assert.deepEqual(validateReviewHook(null), { configured: false, ok: true })
  assert.equal(normalizeReviewHook(undefined), undefined)
  assert.equal(normalizeReviewHook(null), undefined)

  const valid = validateReviewHook({ command: ['echo', 'hi'] })
  assert.equal(valid.configured, true)
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.hook, { command: ['echo', 'hi'], timeoutSeconds: 10 })
})

// ---------------------------------------------------------------------------
// #19 Redacted conclusion payload
// ---------------------------------------------------------------------------

test('buildReviewHookPayload emits a redacted whitelist-only conclusion', () => {
  const secret = 'sk-' + 'z'.repeat(32)
  const github = 'ghp_' + 'q'.repeat(36)
  const input = {
    verdict: 'fail',
    summary: `Leaked key ${secret} and token: ${github}`,
    findings: [{
      id: 'f_abc123def456',
      severity: 'major',
      file: 'src/auth.js',
      line: 42,
      problem: `Hardcoded credential ${secret} in source`,
      fix: `Remove the key and rotate ${github}`,
      replayState: { marker: 'INTERNAL_FINDING_EXTRA' },
      reviewThread: 'INTERNAL_FINDING_THREAD',
    }],
    requirementChecks: [{ requirement: 'INTERNAL_REQUIREMENTS', status: 'missing', evidence: 'x' }],
    provider: 'anthropic',
    model: 'claude-review',
    round: 2,
    reviewTier: 'high-risk',
    usage: 'orchestrator: 2 calls, 1200 in, 300 out',
    spend: 'orchestrator so far: 3 calls',
    replayState: { marker: 'INTERNAL_REPLAY_STATE' },
    reviewEpoch: 'INTERNAL_REVIEW_EPOCH',
    reviewThread: { id: 'INTERNAL_REVIEW_THREAD' },
    reviewRouteKey: 'INTERNAL_REVIEW_ROUTE_KEY',
    reviewReqSig: 'INTERNAL_REVIEW_REQ_SIG',
    turnBaseHead: 'INTERNAL_TURN_BASE_HEAD',
    mutationSeq: 'INTERNAL_MUTATION_SEQ',
    forSession: 'INTERNAL_FOR_SESSION',
    liveness: 'INTERNAL_LIVENESS',
    live: 'INTERNAL_LIVE',
    diff: 'INTERNAL_DIFF',
    rawPrompt: 'INTERNAL_RAW_PROMPT',
    context: 'INTERNAL_CONTEXT',
    prompt: 'INTERNAL_PROMPT',
  }
  const payload = buildReviewHookPayload(input)
  const json = JSON.stringify(payload)
  const parsed = JSON.parse(json)

  const markers = [
    'INTERNAL_REPLAY_STATE', 'INTERNAL_REVIEW_EPOCH', 'INTERNAL_REVIEW_THREAD', 'INTERNAL_REVIEW_ROUTE_KEY',
    'INTERNAL_REVIEW_REQ_SIG', 'INTERNAL_TURN_BASE_HEAD', 'INTERNAL_MUTATION_SEQ', 'INTERNAL_FOR_SESSION',
    'INTERNAL_LIVENESS', 'INTERNAL_LIVE', 'INTERNAL_DIFF', 'INTERNAL_RAW_PROMPT', 'INTERNAL_CONTEXT',
    'INTERNAL_PROMPT', 'INTERNAL_FINDING_EXTRA', 'INTERNAL_FINDING_THREAD', 'INTERNAL_REQUIREMENTS',
  ]
  for (const marker of markers) {
    assert.ok(!json.includes(marker), `internal marker must not leak: ${marker}`)
  }
  for (const key of ['replayState', 'reviewEpoch', 'reviewThread', 'reviewRouteKey', 'reviewReqSig', 'turnBaseHead',
    'mutationSeq', 'forSession', 'liveness', 'live', 'diff', 'rawPrompt', 'context', 'requirementChecks']) {
    assert.ok(!json.includes(`"${key}"`), `internal field must not leak: ${key}`)
  }
  assert.ok(!json.includes(secret), 'raw OpenAI-shaped key is removed')
  assert.ok(!json.includes(github), 'raw GitHub token is removed')
  assert.ok(json.includes('«redacted:openai-key»'))
  assert.ok(json.includes('«redacted:github-token»'))

  assert.equal(parsed.schemaVersion, REVIEW_HOOK_SCHEMA_VERSION)
  assert.equal(parsed.verdict, 'fail')
  assert.equal(parsed.summary, 'Leaked key «redacted:openai-key» and token: «redacted:github-token»')
  assert.equal(parsed.provider, 'anthropic')
  assert.equal(parsed.model, 'claude-review')
  assert.equal(parsed.round, 2)
  assert.equal(parsed.reviewTier, 'high-risk')
  assert.equal(parsed.usage, 'orchestrator: 2 calls, 1200 in, 300 out')
  assert.equal(parsed.spend, 'orchestrator so far: 3 calls')
  assert.equal(parsed.findingCount, 1)
  assert.deepEqual(parsed.findings, [{
    severity: 'major',
    id: 'f_abc123def456',
    file: 'src/auth.js',
    line: 42,
    problem: 'Hardcoded credential «redacted:openai-key» in source',
    fix: 'Remove the key and rotate «redacted:github-token»',
  }])
  assert.deepEqual(Object.keys(payload).sort(),
    ['findingCount', 'findings', 'model', 'provider', 'reviewTier', 'round', 'schemaVersion', 'spend', 'summary', 'usage', 'verdict'])
  assert.equal(buildReviewHookPayload, sanitizeReviewHookPayload)
})

test('buildReviewHookPayload bounds findings, drops unknown finding fields and puts severe findings first', () => {
  const findings = []
  for (let index = 0; index < 30; index += 1) {
    findings.push({
      severity: ['nit', 'minor', 'major', 'blocker'][index % 4],
      file: `src/file-${index}.js`,
      line: index + 1,
      problem: `Problem ${index} ${'x'.repeat(50)}`,
      internalExtra: 'INTERNAL_FINDING_SENTINEL',
    })
  }
  const payload = buildReviewHookPayload({ verdict: 'fail', findings, round: 1 })
  assert.equal(REVIEW_HOOK_MAX_FINDINGS, 20)
  assert.equal(payload.findingCount, 30, 'the total count is kept')
  assert.equal(payload.findings.length, 20, 'the serialized list is bounded')

  const ranks = payload.findings.map(finding => ['blocker', 'major', 'minor', 'nit'].indexOf(finding.severity))
  assert.deepEqual(ranks, [...ranks].sort((left, right) => left - right), 'most severe findings come first')
  assert.equal(payload.findings.filter(finding => finding.severity === 'blocker').length, 7)
  assert.equal(payload.findings.filter(finding => finding.severity === 'major').length, 7)
  assert.equal(payload.findings.filter(finding => finding.severity === 'minor').length, 6)
  assert.equal(payload.findings.at(-1).severity, 'minor')
  assert.deepEqual(
    payload.findings.slice(0, 7).map(finding => finding.problem),
    [3, 7, 11, 15, 19, 23, 27].map(index => `Problem ${index} ${'x'.repeat(50)}`),
    'ties keep the reviewer order',
  )

  const allowedFindingKeys = new Set(['severity', 'id', 'file', 'line', 'problem', 'fix', 'source', 'sources', 'synthetic'])
  for (const finding of payload.findings) {
    for (const key of Object.keys(finding)) {
      assert.ok(allowedFindingKeys.has(key), `unexpected finding field: ${key}`)
    }
  }
  assert.ok(!JSON.stringify(payload).includes('INTERNAL_FINDING_SENTINEL'))
})

test('buildReviewHookPayload sanitizes usage and falls back to a stable empty schema', () => {
  const fromString = buildReviewHookPayload({ usage: '  2 calls, 100 tokens  ' })
  assert.equal(fromString.usage, '2 calls, 100 tokens')
  assert.equal(fromString.verdict, 'unknown')
  assert.equal(fromString.summary, '')
  assert.deepEqual(fromString.findings, [])
  assert.equal(fromString.findingCount, 0)
  assert.equal(fromString.provider, '')
  assert.equal(fromString.model, '')
  assert.equal(fromString.round, 0)
  assert.equal(fromString.reviewTier, '')
  assert.equal(fromString.spend, undefined)
  assert.equal('spend' in fromString, false)

  const fromObject = buildReviewHookPayload({
    usage: {
      calls: 2,
      inputTokens: 100,
      output: 20,
      durationMs: 1234,
      cached: 0,
      cacheReported: true,
      bogus: 99,
      nested: { x: 1 },
      input: -5,
      outputTokens: NaN,
    },
  })
  assert.deepEqual(fromObject.usage, {
    calls: 2,
    output: 20,
    cached: 0,
    durationMs: 1234,
    inputTokens: 100,
    cacheReported: true,
  })

  assert.equal(buildReviewHookPayload({}).usage, null)
  assert.equal(buildReviewHookPayload({ usage: { bogus: 1 } }).usage, null)
  assert.equal(buildReviewHookPayload({ usage: 123 }).usage, null)
  assert.equal(buildReviewHookPayload({ usage: [] }).usage, null)

  for (const raw of [undefined, null, 'nope', 42, [], [{ verdict: 'pass' }]]) {
    const payload = sanitizeReviewHookPayload(raw)
    assert.equal(payload.verdict, 'unknown')
    assert.equal(payload.summary, '')
    assert.deepEqual(payload.findings, [])
    assert.equal(payload.usage, null)
    assert.equal(payload.round, 0)
    assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload)
  }

  const weird = buildReviewHookPayload({
    verdict: 42,
    summary: {},
    findings: [null, 'x', { severity: 'critical', file: 7, line: 'x', problem: 9 }],
    round: '3',
    reviewTier: null,
    usage: [],
  })
  assert.equal(weird.verdict, 'unknown')
  assert.equal(weird.summary, '')
  assert.equal(weird.findings.length, 1)
  assert.equal(weird.findings[0].severity, 'major')
  assert.equal(weird.findings[0].problem, '')
  assert.equal('file' in weird.findings[0], false)
  assert.equal('line' in weird.findings[0], false)
  assert.equal(weird.round, 0)
  assert.equal(weird.reviewTier, '')
})

test('buildReviewHookPayload clips long fields after redaction and stays JSON-safe', () => {
  const secret = 'sk-' + 'd'.repeat(40)
  const payload = buildReviewHookPayload({
    verdict: 'pass_with_notes',
    summary: `Line one\n"quoted" \\ slash ${'s'.repeat(3000)}`,
    findings: [{
      severity: 'minor',
      file: `${'f'.repeat(500)}.js`,
      problem: `${secret} ${'p'.repeat(5000)}`,
      fix: 'x'.repeat(2000),
    }],
    usage: `u\u0000${'u'.repeat(1000)}`,
  })
  assert.ok(payload.summary.length <= 1000)
  assert.ok(payload.findings[0].problem.length <= 600)
  assert.ok(payload.findings[0].fix.length <= 600)
  assert.ok(payload.findings[0].file.length <= 300)
  assert.equal(typeof payload.usage, 'string')
  assert.ok(payload.usage.length <= 400)
  assert.ok(!payload.summary.includes(secret))
  assert.ok(!payload.findings[0].problem.includes(secret))
  assert.ok(payload.findings[0].problem.includes('«redacted:openai-key»'),
    'redaction happens before clipping, so the marker survives')
  assert.ok(payload.findings[0].problem.startsWith('«redacted:openai-key»'))
  assert.ok(payload.summary.startsWith('Line one\n"quoted" \\ slash'))
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload)
})

test('buildReviewHookPayload keeps merged source metadata and reviews tier fallback', () => {
  const payload = buildReviewHookPayload({
    verdict: 'fail',
    findings: [{
      id: 'f_1',
      severity: 'major',
      file: 'a.js',
      line: 1,
      problem: 'p',
      fix: 'f',
      source: 'both',
      sources: ['primary', 'secondary'],
      synthetic: true,
      anchored: false,
    }],
    tier: 'high-risk',
  })
  assert.equal(payload.reviewTier, 'high-risk')
  assert.equal(payload.findings[0].source, 'both')
  assert.deepEqual(payload.findings[0].sources, ['primary', 'secondary'])
  assert.equal(payload.findings[0].synthetic, true)
  assert.equal('anchored' in payload.findings[0], false)
})

// ---------------------------------------------------------------------------
// #19 Running the hook
// ---------------------------------------------------------------------------

test('runReviewHook feeds sanitized JSON on stdin with direct argv and no shell', async () => {
  const rawSecret = 'sk-' + 's'.repeat(32)
  const payload = buildReviewHookPayload({
    verdict: 'pass_with_notes',
    summary: `contains ${rawSecret} and "quotes"`,
    provider: 'anthropic',
    model: 'reviewer-x',
    round: 2,
    reviewTier: 'high-risk',
    usage: '2 calls, 123 in, 45 out',
    findings: [{
      severity: 'minor',
      file: 'src/a.js',
      line: 3,
      problem: `note ${rawSecret}`,
      fix: 'fix it',
      replayState: 'INTERNAL_FINDING_SENTINEL',
    }],
    replayState: 'INTERNAL_SENTINEL',
  })
  const hostileArgs = ['two words', '; echo injected', '$(touch should-not-exist)', '`touch nope`', '"quoted"']
  const result = await runReviewHook({
    hook: { command: [process.execPath, '-e', ECHO_STDIN, ...hostileArgs], timeoutSeconds: 5 },
    cwd,
    payload,
  })

  assert.equal(result.ok, true, result.warning)
  assert.equal(result.configured, true)
  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
  assert.equal(typeof result.durationMs, 'number')
  assert.ok(result.stderr.includes('probe note'))
  const echoed = JSON.parse(result.stdout)
  assert.deepEqual(echoed.argv, hostileArgs, 'argv is passed verbatim without a shell')
  assert.equal(echoed.cwd, cwd, 'the hook runs in the given repository root')
  assert.deepEqual(echoed.payload, payload, 'stdin is valid JSON equal to the sanitized payload')
  assert.ok(!result.stdout.includes(rawSecret), 'the raw secret never reaches the hook')
  assert.ok(!result.stdout.includes('INTERNAL_SENTINEL'))
  assert.ok(result.stdout.includes('«redacted:openai-key»'))
  assert.equal(existsSync(join(cwd, 'should-not-exist')), false, 'shell metacharacters were not interpreted')
})

test('runReviewHook uses execFile with shell:false and writes JSON to stdin', async () => {
  const calls = []
  let stdinData
  const fakeExecFile = (file, args, options, callback) => {
    calls.push({ file, args, options })
    const child = {
      stdin: {
        on() {},
        end(data, encoding) {
          stdinData = { data, encoding }
        },
      },
      exitCode: null,
      signalCode: null,
      kill() {},
    }
    queueMicrotask(() => callback(null, 'ok-out', 'ok-err'))
    return child
  }
  const hook = { command: ['/bin/echo', 'a b', '$HOME', '; rm -rf /'], timeoutSeconds: 2.5 }
  const result = await runReviewHook({ hook, cwd: '/repo/root', payload: basePayload, execFileImpl: fakeExecFile })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, '/bin/echo')
  assert.deepEqual(calls[0].args, ['a b', '$HOME', '; rm -rf /'])
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.cwd, '/repo/root')
  assert.equal(calls[0].options.encoding, 'utf8')
  assert.equal(calls[0].options.maxBuffer, REVIEW_HOOK_MAX_OUTPUT_BYTES)
  assert.equal(REVIEW_HOOK_MAX_OUTPUT_BYTES, 1024 * 1024)
  assert.equal(calls[0].options.windowsHide, true)
  assert.equal(stdinData.data, JSON.stringify(basePayload))
  assert.equal(stdinData.encoding, 'utf8')
  assert.equal(result.ok, true)
  assert.equal(result.configured, true)
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'ok-out')
  assert.equal(result.stderr, 'ok-err')
  assert.equal(result.timedOut, false)
  assert.equal('warning' in result, false)
})

test('runReviewHook reports a non-zero exit as a one-line warning with the exit code and stderr', async () => {
  const script = "process.stdout.write('partial'); process.stderr.write('first line boom\\nsecond line'); process.exit(3)"
  const result = await runReviewHook({
    hook: { command: [process.execPath, '-e', script], timeoutSeconds: 5 },
    cwd,
    payload: basePayload,
  })
  assert.equal(result.ok, false)
  assert.equal(result.configured, true)
  assert.equal(result.exitCode, 3)
  assert.ok(result.stdout.includes('partial'))
  assert.ok(result.stderr.includes('first line boom'))
  assert.ok(result.warning.includes('退出码 3'))
  assert.ok(result.warning.includes('first line boom'))
  assert.ok(!/[\r\n]/.test(result.warning), 'the warning is a single line')
  assert.ok(!result.warning.includes('second line'), 'only the first stderr line is quoted')
})

test('runReviewHook redacts secrets from failure warnings', async () => {
  const secret = 'sk-' + 'r'.repeat(32)
  const script = `process.stderr.write(${JSON.stringify(`boom ${secret}\n`)}); process.exit(2)`
  const result = await runReviewHook({
    hook: { command: [process.execPath, '-e', script], timeoutSeconds: 5 },
    cwd,
    payload: basePayload,
  })
  assert.equal(result.ok, false)
  assert.equal(result.exitCode, 2)
  assert.ok(result.warning.includes('退出码 2'))
  assert.ok(result.warning.includes('«redacted:openai-key»'))
  assert.ok(!result.warning.includes(secret))
  assert.ok(!result.stderr.startsWith('redacted'), 'raw stderr is still returned separately')
})

test('runReviewHook returns a warning for a missing command without throwing', async () => {
  const missing = `dsh-definitely-missing-hook-${process.pid}-7c9f`
  const result = await runReviewHook({
    hook: { command: [missing, 'arg'], timeoutSeconds: 2 },
    cwd,
    payload: basePayload,
  })
  assert.equal(result.ok, false)
  assert.equal(result.configured, true)
  assert.equal(result.errorCode, 'ENOENT')
  assert.ok(result.warning.includes('失败'))
  assert.ok(result.warning.includes('ENOENT'))
  assert.ok(result.warning.includes('不存在'))
  assert.ok(!result.warning.includes('arg'), 'the warning does not echo the command arguments')
  assert.ok(!/[\r\n]/.test(result.warning))
})

test('runReviewHook kills a timed-out hook and returns a warning promptly', async () => {
  const started = Date.now()
  const script = "process.stdout.write('started'); setTimeout(() => { process.stdout.write('late') }, 30000)"
  const result = await runReviewHook({
    hook: { command: [process.execPath, '-e', script], timeoutSeconds: 0.15 },
    cwd,
    payload: basePayload,
  })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.configured, true)
  assert.equal(result.timedOut, true)
  assert.ok(result.warning.includes('超时'))
  assert.ok(!/[\r\n]/.test(result.warning))
  assert.ok(elapsed < 5000, `a timed-out hook must resolve promptly (took ${elapsed}ms)`)
  assert.ok(elapsed >= 100, `the configured timeout should be honored (took ${elapsed}ms)`)
})

test('runReviewHook escalates to SIGKILL when a timed-out hook ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const script = "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setTimeout(() => {}, 30000)"
  const started = Date.now()
  const result = await runReviewHook({
    hook: { command: [process.execPath, '-e', script], timeoutSeconds: 0.1 },
    cwd,
    payload: basePayload,
  })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.configured, true)
  assert.equal(result.timedOut, true)
  assert.ok(result.warning.includes('超时'))
  assert.ok(elapsed >= 900, `the SIGKILL fallback waits about a second (took ${elapsed}ms)`)
  assert.ok(elapsed < 5000, `the killed hook must resolve promptly (took ${elapsed}ms)`)
})

test('runReviewHook skips unconfigured hooks and rejects bad config, cwd and payload without spawning', async () => {
  const unconfigured = await runReviewHook({ hook: undefined, cwd, payload: basePayload })
  assert.deepEqual(unconfigured, { ok: true, configured: false, skipped: true, stdout: '', stderr: '' })
  assert.equal('warning' in unconfigured, false)
  const nullHook = await runReviewHook({ hook: null, cwd, payload: basePayload })
  assert.equal(nullHook.ok, true)
  assert.equal(nullHook.skipped, true)
  assert.equal(nullHook.configured, false)

  let calls = 0
  const mustNotRun = () => {
    calls += 1
    throw new Error('hook must not be spawned for invalid input')
  }
  const badString = await runReviewHook({
    hook: { command: 'echo hi' }, cwd, payload: basePayload, execFileImpl: mustNotRun,
  })
  assert.equal(badString.ok, false)
  assert.equal(badString.configured, true)
  assert.ok(badString.warning.includes('配置无效'))
  assert.ok(!/[\r\n]/.test(badString.warning))

  const badTimeout = await runReviewHook({
    hook: { command: ['echo', 'ok'], timeoutSeconds: 0 }, cwd, payload: basePayload, execFileImpl: mustNotRun,
  })
  assert.equal(badTimeout.ok, false)
  assert.ok(badTimeout.warning.includes('timeoutSeconds'))

  const noCwd = await runReviewHook({
    hook: { command: ['echo', 'ok'] }, cwd: '', payload: basePayload, execFileImpl: mustNotRun,
  })
  assert.equal(noCwd.ok, false)
  assert.ok(noCwd.warning.includes('cwd') || noCwd.warning.includes('仓库根目录'))

  const badPayload = await runReviewHook({
    hook: { command: ['echo', 'ok'] }, cwd, payload: [], execFileImpl: mustNotRun,
  })
  assert.equal(badPayload.ok, false)
  assert.ok(badPayload.warning.includes('payload'))

  const circular = {}
  circular.self = circular
  const badJson = await runReviewHook({
    hook: { command: ['echo', 'ok'] }, cwd, payload: circular, execFileImpl: mustNotRun,
  })
  assert.equal(badJson.ok, false)
  assert.ok(badJson.warning.includes('JSON'))
  assert.equal(calls, 0)
})

test('runReviewHook turns a synchronous launch failure into a warning instead of throwing', async () => {
  const result = await runReviewHook({
    hook: { command: ['definitely-not-real', 'arg'], timeoutSeconds: 2 },
    cwd,
    payload: basePayload,
    execFileImpl: () => {
      throw new Error('spawn exploded')
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.configured, true)
  assert.ok(result.warning.includes('无法启动'))
  assert.ok(result.warning.includes('spawn exploded'))
  assert.ok(!/[\r\n]/.test(result.warning))
})
