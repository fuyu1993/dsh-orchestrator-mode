import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'

// Every file operation below must stay inside this throwaway home; nothing is
// ever written to the developer's real ~/.dsh.
const home = mkdtempSync(join(tmpdir(), 'orch-metrics-home-'))
process.env.DSH_HOME = home

const {
  METRICS_FILE_MAX_BYTES,
  METRICS_WINDOW_DAYS,
  aggregateMetrics,
  appendMetric,
  clearMetrics,
  metricsFilePath,
  readMetrics,
  sanitizeMetricRecord,
} = await import('../metrics.js')

const defaultMetricsFile = metricsFilePath()
assert.equal(defaultMetricsFile, join(home, 'orchestrator-mode', 'metrics.jsonl'))
assert.equal(existsSync(defaultMetricsFile), false, 'importing metrics.js must not create a file')

after(() => {
  rmSync(home, { recursive: true, force: true })
})

let serial = 0
function freshPath(label = 'case') {
  serial += 1
  return join(home, 'custom', `${label}-${serial}`, 'metrics.jsonl')
}

const SECRET_MARKERS = [
  'SECRET',
  'const secret = 1',
  'requirements',
  'findings',
]

function fullRecord(overrides = {}) {
  return {
    at: 1_700_000_000_000,
    presetId: '  balanced  ',
    orchestrator: { provider: 'mock', model: 'top-tier', reasoningEffort: 'high', apiKey: 'SECRET_API_KEY' },
    executor: { provider: 'mock', model: 'fast-exec', extra: 'SECRET_ENDPOINT' },
    reviewRounds: 2,
    verdict: ' pass_with_notes ',
    tokens: {
      planner: { input: 100, output: 50, cached: 20, cacheWrite: 5, raw: 'SECRET_TOKEN_META' },
      executor: { input: 200, output: 30, cached: 10, cacheWrite: 0 },
      task: { input: 300, output: 80, cached: 30, cacheWrite: 5 },
    },
    cost: {
      currency: 'usd',
      amount: 0.123,
      counterfactual: 0.5,
      saved: 0.377,
      savingPercent: 75.4,
      note: 'SECRET_COST_META',
    },
    disputes: { total: 2, upheld: 1, withdrawn: 1, detail: 'SECRET_DISPUTE_META' },
    code: 'const secret = 1',
    prompt: 'SECRET_PROMPT_TEXT',
    summary: 'SECRET_SUMMARY_TEXT',
    requirements: 'SECRET_REQUIREMENTS_TEXT',
    findings: 'SECRET_FINDINGS_TEXT',
    diff: 'SECRET_DIFF_TEXT',
    nested: { anything: 'SECRET_NESTED_TEXT' },
    ...overrides,
  }
}

test('metrics constants match the documented defaults', () => {
  assert.equal(METRICS_FILE_MAX_BYTES, 5 * 1024 * 1024)
  assert.equal(METRICS_WINDOW_DAYS, 30)
})

test('sanitizeMetricRecord keeps only whitelisted fields and drops raw content', () => {
  const sanitized = sanitizeMetricRecord(fullRecord())
  assert.deepEqual(sanitized, {
    at: 1_700_000_000_000,
    presetId: 'balanced',
    orchestrator: { provider: 'mock', model: 'top-tier' },
    executor: { provider: 'mock', model: 'fast-exec' },
    reviewRounds: 2,
    verdict: 'pass_with_notes',
    tokens: {
      planner: { input: 100, output: 50, cached: 20, cacheWrite: 5 },
      executor: { input: 200, output: 30, cached: 10, cacheWrite: 0 },
      task: { input: 300, output: 80, cached: 30, cacheWrite: 5 },
    },
    cost: { currency: 'USD', amount: 0.123, counterfactual: 0.5, saved: 0.377, savingPercent: 75.4 },
    disputes: { total: 2, upheld: 1, withdrawn: 1 },
  })

  const serialized = JSON.stringify(sanitized)
  for (const marker of ['SECRET', 'const secret', '"code"', '"prompt"', '"summary"', '"requirements"', '"findings"', '"diff"']) {
    assert.ok(!serialized.includes(marker), `sanitized record must not contain ${marker}`)
  }

  assert.equal(sanitizeMetricRecord(null), undefined)
  assert.equal(sanitizeMetricRecord([]), undefined)
  assert.equal(sanitizeMetricRecord('record'), undefined)
  assert.deepEqual(sanitizeMetricRecord({ code: 'SECRET_ONLY', prompt: 'x' }), {})
})

test('sanitizeMetricRecord clips strings and bounds numbers', () => {
  const longId = 'p'.repeat(200)
  const longModel = 'm'.repeat(200)
  const longVerdict = 'v'.repeat(100)
  const sanitized = sanitizeMetricRecord({
    at: '2026-01-02T03:04:05.000Z',
    presetId: `  ${longId}  `,
    orchestrator: { provider: longId, model: longModel },
    executor: { provider: 42, model: '  fast  ' },
    reviewRounds: 2.6,
    verdict: ` ${longVerdict} `,
    tokens: {
      planner: { input: 10.4, output: -1, cached: '5', cacheWrite: 2.2, secret: 'x' },
      executor: { input: 'bad', output: Infinity },
      unknown: { input: 100 },
    },
    cost: { currency: 'usd', amount: 1, counterfactual: -1, saved: -3, savingPercent: -50, extra: 'x' },
    disputes: { total: 3, upheld: -2, withdrawn: 1.8, extra: 'x' },
  })

  assert.equal(sanitized.at, Date.parse('2026-01-02T03:04:05.000Z'))
  assert.equal(sanitized.presetId.length, 128)
  assert.equal(sanitized.presetId, longId.slice(0, 128))
  assert.equal(sanitized.orchestrator.provider.length, 128)
  assert.equal(sanitized.orchestrator.model.length, 128)
  assert.deepEqual(sanitized.executor, { model: 'fast' })
  assert.equal(sanitized.reviewRounds, 3)
  assert.equal(sanitized.verdict.length, 64)
  assert.equal(sanitized.verdict, longVerdict.slice(0, 64))
  // A role with no valid numeric field at all is dropped, not invented as zeros.
  assert.deepEqual(sanitized.tokens, {
    planner: { input: 10, output: 0, cached: 0, cacheWrite: 2 },
  })
  assert.deepEqual(sanitized.cost, { currency: 'USD', amount: 1, saved: -3, savingPercent: -50 })
  assert.deepEqual(sanitized.disputes, { total: 3, upheld: 0, withdrawn: 2 })

  // A cost without a valid currency/amount is dropped entirely.
  assert.equal(sanitizeMetricRecord({ at: 1, cost: { amount: 1 } }).cost, undefined)
  assert.equal(sanitizeMetricRecord({ at: 1, cost: { currency: 'USD', amount: -1 } }).cost, undefined)
  assert.equal(sanitizeMetricRecord({ at: 1, cost: { currency: '', amount: 1 } }).cost, undefined)
  assert.deepEqual(sanitizeMetricRecord({ at: 1, tokens: { planner: { nope: 1 } } }), { at: 1 })
})

test('appendMetric writes one sanitized JSONL line and readMetrics returns it', () => {
  const file = freshPath('append')
  const record = fullRecord({ at: 1_700_000_000_000 })
  const written = appendMetric(record, { filePath: file })
  assert.ok(written)
  assert.equal(existsSync(file), true)

  const raw = readFileSync(file, 'utf8')
  assert.ok(raw.endsWith('\n'))
  assert.equal(raw.split('\n').filter(Boolean).length, 1)
  const onDisk = JSON.parse(raw.trim())
  assert.deepEqual(onDisk, sanitizeMetricRecord(record))
  assert.deepEqual(onDisk, written)
  for (const marker of SECRET_MARKERS) {
    assert.ok(!raw.includes(marker), `JSONL must not contain ${marker}`)
  }
  assert.deepEqual(readMetrics({ filePath: file }), [written])

  // A missing `at` is stamped on write so every stored row has a timestamp.
  const second = appendMetric({ presetId: 'p2', verdict: 'pass' }, { filePath: file })
  assert.equal(typeof second.at, 'number')
  const rows = readMetrics({ filePath: file })
  assert.equal(rows.length, 2)
  assert.equal(rows[1].presetId, 'p2')

  // Invalid input writes nothing and returns undefined.
  const invalidFile = freshPath('invalid')
  assert.equal(appendMetric(null, { filePath: invalidFile }), undefined)
  assert.equal(existsSync(invalidFile), false)
})

test('default path lives under DSH_HOME and clearing is idempotent', () => {
  assert.equal(metricsFilePath(), join(home, 'orchestrator-mode', 'metrics.jsonl'))
  assert.equal(existsSync(defaultMetricsFile), false)

  const written = appendMetric({ at: 1_700_000_000_000, presetId: 'default-path', verdict: 'pass' })
  assert.equal(existsSync(defaultMetricsFile), true)
  assert.deepEqual(readMetrics(), [written])

  assert.equal(clearMetrics(), true)
  assert.equal(existsSync(defaultMetricsFile), false)
  assert.equal(clearMetrics(), true) // missing file is not an error
  assert.deepEqual(readMetrics(), []) // missing file reads as empty

  const customMissing = freshPath('missing')
  assert.equal(clearMetrics({ filePath: customMissing }), true)
  assert.deepEqual(readMetrics({ filePath: customMissing }), [])
})

test('appendMetric rolls over on line boundaries and keeps the newest records', () => {
  const probe = freshPath('probe')
  const sample = { at: 1_700_000_000_000, presetId: 'p0', reviewRounds: 1, verdict: 'pass' }
  appendMetric(sample, { filePath: probe })
  const unitBytes = statSync(probe).size
  assert.ok(unitBytes > 0)

  const file = freshPath('roll')
  const maxBytes = unitBytes * 2
  for (let index = 0; index < 5; index += 1) {
    appendMetric({ ...sample, at: sample.at + index, presetId: `p${index}` }, { filePath: file, maxBytes })
  }

  const raw = readFileSync(file, 'utf8')
  assert.equal(statSync(file).size, maxBytes)
  assert.ok(statSync(file).size <= maxBytes)
  assert.ok(raw.endsWith('\n'))
  assert.deepEqual(readMetrics({ filePath: file }).map(row => row.presetId), ['p3', 'p4'])
  assert.deepEqual(readMetrics({ filePath: file }).map(row => row.at), [sample.at + 3, sample.at + 4])
})

test('an oversized single record is kept whole rather than producing a corrupt file', () => {
  const file = freshPath('oversized')
  const tinyLimit = 20
  const line = { at: 1_700_000_000_100, presetId: 'large-preset', reviewRounds: 1, verdict: 'pass' }
  const first = appendMetric(line, { filePath: file, maxBytes: tinyLimit })
  const raw = readFileSync(file, 'utf8')
  assert.ok(statSync(file).size > tinyLimit, 'the oversized newest record is preserved')
  assert.ok(raw.endsWith('\n'))
  assert.equal(raw.trim().split('\n').length, 1)
  assert.deepEqual(JSON.parse(raw), first)
  assert.deepEqual(readMetrics({ filePath: file }), [first])

  const second = appendMetric(
    { ...line, at: line.at + 1, presetId: 'second-large' },
    { filePath: file, maxBytes: tinyLimit },
  )
  const secondRaw = readFileSync(file, 'utf8')
  assert.equal(secondRaw.trim().split('\n').length, 1, 'only the newest oversized record remains')
  assert.deepEqual(JSON.parse(secondRaw), second)
  assert.ok(!secondRaw.includes('large-preset'))
  assert.deepEqual(readMetrics({ filePath: file }), [second])
})

test('readMetrics skips corrupt or non-metric lines and survives a partial last line', () => {
  const file = freshPath('corrupt')
  mkdirSync(dirname(file), { recursive: true })
  const validA = { at: 1000, presetId: 'a', verdict: 'pass', code: 'SECRET_A' }
  const validB = { at: 2000, presetId: 'b', verdict: 'fail' }
  const content = [
    JSON.stringify(validA),
    '',
    '{not json',
    '"just a string"',
    '[1,2,3]',
    JSON.stringify({ presetId: 'no-at' }),
    JSON.stringify({ at: 1500, presetId: 'c', tokens: { planner: { input: 5, cached: 2 } } }),
    JSON.stringify(validB),
    '{"at": 3000, "presetId": "partial"', // truncated final line, no newline
  ].join('\n')
  writeFileSync(file, content, 'utf8')

  const rows = readMetrics({ filePath: file })
  assert.deepEqual(rows.map(row => row.presetId), ['a', 'c', 'b'])
  assert.deepEqual(rows[0], { at: 1000, presetId: 'a', verdict: 'pass' })
  assert.deepEqual(rows[1].tokens, { planner: { input: 5, output: 0, cached: 2, cacheWrite: 0 } })

  // A BOM at the start is tolerated.
  const bomFile = freshPath('bom')
  mkdirSync(dirname(bomFile), { recursive: true })
  writeFileSync(bomFile, `\uFEFF${JSON.stringify({ at: 4000, presetId: 'bom' })}\n`, 'utf8')
  assert.deepEqual(readMetrics({ filePath: bomFile }).map(row => row.presetId), ['bom'])
})

test('appendMetric separates a new record from a partial existing line', () => {
  const file = freshPath('partial-append')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{"at": 1, "presetId": "partial"', 'utf8')

  const written = appendMetric({ at: 5000, presetId: 'fresh', verdict: 'pass' }, { filePath: file, maxBytes: 10_000 })
  assert.deepEqual(readMetrics({ filePath: file }), [written])
  const raw = readFileSync(file, 'utf8')
  assert.ok(raw.startsWith('{"at": 1, "presetId": "partial"\n'))
  assert.ok(raw.endsWith('\n'))
})

test('aggregateMetrics groups by preset and reports hand-checked rates', () => {
  const now = Date.UTC(2026, 0, 15, 12, 0, 0)
  const DAY = 24 * 60 * 60 * 1000
  const rows = [
    {
      at: now - DAY,
      presetId: 'preset-a',
      orchestrator: { provider: 'p', model: 'top' },
      executor: { provider: 'q', model: 'fast' },
      reviewRounds: 1,
      verdict: 'pass',
      tokens: {
        planner: { input: 100, output: 20, cached: 50, cacheWrite: 10 },
        executor: { input: 100, output: 30, cached: 50, cacheWrite: 0 },
        task: { input: 100, output: 10, cached: 100, cacheWrite: 0 },
      },
      cost: { currency: 'usd', amount: 0.12, counterfactual: 0.4, saved: 0.28, savingPercent: 70 },
    },
    {
      at: now - 2 * DAY,
      presetId: 'preset-a',
      orchestrator: { provider: 'p', model: 'top' },
      executor: { provider: 'q', model: 'fast' },
      reviewRounds: 2,
      verdict: 'pass_with_notes',
      tokens: { planner: { input: 90, output: 10, cached: 0, cacheWrite: 0 } },
      cost: { currency: 'USD', amount: 0.08 },
    },
    {
      at: now - 2 * DAY,
      presetId: 'preset-b',
      orchestrator: { provider: 'p', model: 'top' },
      executor: { provider: 'q', model: 'slow' },
      reviewRounds: 1,
      verdict: 'changes_required',
      tokens: { executor: { input: 100, output: 100, cached: 0, cacheWrite: 0 } },
      cost: { currency: 'CNY', amount: 1 },
    },
    {
      at: now - 3 * DAY,
      presetId: 'preset-c',
      reviewRounds: 0,
      verdict: 'PASS',
      tokens: { planner: { input: 0, output: 4, cached: 0, cacheWrite: 0 } },
    },
    { at: now - 31 * DAY, presetId: 'preset-old', reviewRounds: 1, verdict: 'pass' },
    { at: now + DAY, presetId: 'preset-future', reviewRounds: 1, verdict: 'pass' },
    { at: now - 30 * DAY, presetId: 'preset-edge', reviewRounds: 1, verdict: 'pass' },
    {
      at: now - 3 * DAY,
      orchestrator: { provider: 'p', model: 'top' },
      executor: { provider: 'q', model: 'fast' },
      reviewRounds: 1,
      verdict: 'pass_with_notes',
      tokens: { planner: { input: 10, output: 0, cached: 0, cacheWrite: 0 } },
    },
    {
      at: now - 4 * DAY,
      orchestrator: { provider: 'p', model: 'top' },
      executor: { provider: 'q', model: 'fast' },
      reviewRounds: 1,
      verdict: 'pass',
      tokens: { executor: { input: 10, output: 0, cached: 0, cacheWrite: 0 } },
    },
    {
      at: now - 5 * DAY,
      orchestrator: { provider: 'p', model: 'other' },
      executor: { provider: 'q', model: 'fast' },
      reviewRounds: 1,
      verdict: 'pass',
    },
  ]

  const snapshot = JSON.stringify(rows)
  const groups = aggregateMetrics(rows, { now })
  assert.equal(JSON.stringify(rows), snapshot, 'aggregateMetrics must not mutate rows')
  assert.deepEqual(groups.map(group => group.key), [
    'models:p/top -> q/fast',
    'preset-a',
    'models:p/other -> q/fast',
    'preset-b',
    'preset-c',
    'preset-edge',
  ])
  const byKey = new Map(groups.map(group => [group.key, group]))

  // preset-a: two tasks, all three token roles are summed per record.
  // r1 input = 160 + 150 + 200 = 510, cached = 200; r2 input = 90, cached = 0.
  const a = byKey.get('preset-a')
  assert.equal(a.presetId, 'preset-a')
  assert.deepEqual(a.orchestrator, { provider: 'p', model: 'top' })
  assert.deepEqual(a.executor, { provider: 'q', model: 'fast' })
  assert.equal(a.tasks, 2)
  assert.equal(a.totalInputTokens, 600)
  assert.equal(a.totalCachedTokens, 200)
  assert.equal(a.totalOutputTokens, 70)
  assert.equal(a.totalCacheWriteTokens, 10)
  assert.equal(a.firstPassRate, 50) // 1 of 2 (rounds 1 + pass; rounds 2 is not first pass)
  assert.equal(a.avgReviewRounds, 1.5)
  assert.equal(a.cacheHitRate, 33.3) // 200 / 600
  assert.equal(a.avgCost, 0.1) // (0.12 + 0.08) / 2
  assert.equal(a.currency, 'USD')
  assert.equal(a.costCount, 2)

  const b = byKey.get('preset-b')
  assert.equal(b.presetId, 'preset-b')
  assert.equal(b.tasks, 1)
  assert.equal(b.firstPassRate, 0) // changes_required is not a pass
  assert.equal(b.avgReviewRounds, 1)
  assert.equal(b.totalInputTokens, 100)
  assert.equal(b.cacheHitRate, 0)
  assert.equal(b.avgCost, 1)
  assert.equal(b.currency, 'CNY')
  assert.equal(b.costCount, 1)

  const c = byKey.get('preset-c')
  assert.equal(c.presetId, 'preset-c')
  assert.deepEqual(c.orchestrator, null)
  assert.deepEqual(c.executor, null)
  assert.equal(c.tasks, 1)
  assert.equal(c.firstPassRate, 100) // uppercase PASS + zero rounds
  assert.equal(c.avgReviewRounds, 0)
  assert.equal(c.cacheHitRate, null) // no total input tokens
  assert.equal(c.avgCost, null)
  assert.equal(c.currency, null)
  assert.equal(c.costCount, 0)

  // Records outside the 30-day window (including future timestamps) are dropped;
  // the lower boundary is inclusive.
  assert.equal(byKey.has('preset-old'), false)
  assert.equal(byKey.has('preset-future'), false)
  assert.equal(byKey.get('preset-edge').tasks, 1)

  // No presetId: fall back to a deterministic orchestrator/executor model key.
  const fallback = byKey.get('models:p/top -> q/fast')
  assert.equal(fallback.presetId, null)
  assert.deepEqual(fallback.orchestrator, { provider: 'p', model: 'top' })
  assert.deepEqual(fallback.executor, { provider: 'q', model: 'fast' })
  assert.equal(fallback.tasks, 2)
  assert.equal(fallback.totalInputTokens, 20)
  assert.equal(fallback.totalCachedTokens, 0)
  assert.equal(fallback.firstPassRate, 100) // rounds 1, pass / pass_with_notes
  assert.equal(fallback.avgReviewRounds, 1)
  assert.equal(fallback.cacheHitRate, 0)
  assert.equal(fallback.avgCost, null)
  assert.equal(fallback.currency, null)
  assert.equal(fallback.costCount, 0)

  // days=1 keeps only the record at exactly now - 1 day (inclusive boundary).
  const short = aggregateMetrics(rows, { now, days: 1 })
  assert.deepEqual(short.map(group => group.key), ['preset-a'])
  assert.equal(short[0].tasks, 1)
  assert.equal(short[0].firstPassRate, 100)
  assert.equal(short[0].avgReviewRounds, 1)
  assert.equal(short[0].cacheHitRate, 39.2) // 200 / 510 = 39.215…
  assert.equal(short[0].avgCost, 0.12)
  assert.equal(short[0].currency, 'USD')
  assert.equal(short[0].costCount, 1)

  assert.deepEqual(aggregateMetrics([], { now }), [])
  assert.deepEqual(aggregateMetrics(null, { now }), [])
  assert.deepEqual(aggregateMetrics([{ presetId: 'no-at' }, null, 'x'], { now }), [])
})

test('aggregateMetrics reports no currency for mixed-cost groups', () => {
  const now = 2_000_000_000_000
  const rows = [
    { at: now - 1, presetId: 'mixed', cost: { currency: 'USD', amount: 1 } },
    { at: now - 2, presetId: 'mixed', cost: { currency: 'CNY', amount: 3 } },
  ]
  const [group] = aggregateMetrics(rows, { now })
  assert.equal(group.key, 'mixed')
  assert.equal(group.tasks, 2)
  assert.equal(group.costCount, 2)
  assert.equal(group.currency, null)
  assert.equal(group.avgCost, 2) // mean over records that carry cost.amount
  assert.equal(group.firstPassRate, 0)
  assert.equal(group.avgReviewRounds, 0)
  assert.equal(group.cacheHitRate, null)
})

test('readMetrics feeds aggregateMetrics after a JSONL round-trip', () => {
  const file = freshPath('roundtrip')
  const now = 1_800_000_000_000
  appendMetric({
    at: now - 1000,
    presetId: 'rt',
    reviewRounds: 1,
    verdict: 'pass',
    tokens: { planner: { input: 100, output: 10, cached: 100, cacheWrite: 0 } },
    cost: { currency: 'USD', amount: 0.5 },
  }, { filePath: file })
  appendMetric({
    at: now - 500,
    presetId: 'rt',
    reviewRounds: 2,
    verdict: 'fail',
    tokens: { planner: { input: 0, output: 10, cached: 0, cacheWrite: 0 } },
  }, { filePath: file })

  const groups = aggregateMetrics(readMetrics({ filePath: file }), { now })
  assert.equal(groups.length, 1)
  assert.equal(groups[0].tasks, 2)
  assert.equal(groups[0].firstPassRate, 50)
  assert.equal(groups[0].avgReviewRounds, 1.5)
  assert.equal(groups[0].totalInputTokens, 200)
  assert.equal(groups[0].cacheHitRate, 50)
  assert.equal(groups[0].avgCost, 0.5)
  assert.equal(groups[0].currency, 'USD')
})
