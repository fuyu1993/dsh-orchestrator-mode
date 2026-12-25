import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_SECONDARY_REVIEW_WHEN,
  mergeReviewResults,
  normalizeSecondaryReviewer,
  REVIEW_VERDICTS,
  SECONDARY_REVIEW_WHEN,
  secondaryReviewerSelection,
  shouldRunSecondaryReviewer,
} from '../secondary-review.js'
import { findingIdOf } from '../review-quality.js'

function findingOf(overrides = {}) {
  return {
    severity: 'major',
    file: 'src/app.js',
    line: 12,
    problem: 'Missing error handling',
    fix: 'Add try/catch',
    ...overrides,
  }
}

function sideOf(verdict, findings = [], extra = {}) {
  return { ok: true, verdict, rawVerdict: verdict, summary: `${verdict} from side`, findings, requirementChecks: [], ...extra }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

// ---------------------------------------------------------------------------
// #16 Preference normalization and triggering
// ---------------------------------------------------------------------------

test('normalizeSecondaryReviewer defaults when to high-risk and trims fields', () => {
  const raw = { provider: ' anthropic ', model: ' claude-x ', reasoningEffort: ' high ', when: 'always', extra: true }
  const normalized = normalizeSecondaryReviewer(raw)
  assert.deepEqual(normalized, { provider: 'anthropic', model: 'claude-x', reasoningEffort: 'high', when: 'always' })
  assert.deepEqual(raw, { provider: ' anthropic ', model: ' claude-x ', reasoningEffort: ' high ', when: 'always', extra: true },
    'input preference object is not mutated')

  const defaults = normalizeSecondaryReviewer({ provider: 'openai', model: 'gpt-review', unknown: 'ignored' })
  assert.deepEqual(defaults, { provider: 'openai', model: 'gpt-review', when: 'high-risk' })
  assert.equal('reasoningEffort' in defaults, false, 'absent reasoningEffort stays absent')
  assert.equal(DEFAULT_SECONDARY_REVIEW_WHEN, 'high-risk')
  assert.deepEqual([...SECONDARY_REVIEW_WHEN], ['high-risk', 'always'])
  assert.deepEqual([...REVIEW_VERDICTS], ['pass', 'pass_with_notes', 'fail'])
  assert.ok(Object.isFrozen(SECONDARY_REVIEW_WHEN))
  assert.ok(Object.isFrozen(REVIEW_VERDICTS))
  assert.deepEqual(normalizeSecondaryReviewer(normalized), normalized, 'normalization is idempotent')
  assert.notEqual(normalizeSecondaryReviewer(normalized), normalized, 'a fresh object is returned')
})

test('normalizeSecondaryReviewer rejects missing or malformed fields', () => {
  const invalid = [
    undefined,
    null,
    'provider/model',
    42,
    [],
    {},
    { provider: 'p' },
    { model: 'm' },
    { provider: '', model: 'm' },
    { provider: 'p', model: '   ' },
    { provider: 42, model: 'm' },
    { provider: 'p', model: null },
    { provider: 'p', model: 'm', reasoningEffort: '' },
    { provider: 'p', model: 'm', reasoningEffort: '   ' },
    { provider: 'p', model: 'm', reasoningEffort: null },
    { provider: 'p', model: 'm', reasoningEffort: 3 },
    { provider: 'p', model: 'm', when: 'sometimes' },
    { provider: 'p', model: 'm', when: 'HIGH-RISK' },
    { provider: 'p', model: 'm', when: '' },
    { provider: 'p', model: 'm', when: null },
    { provider: 'p', model: 'm', when: true },
  ]
  for (const raw of invalid) {
    assert.equal(normalizeSecondaryReviewer(raw), undefined, `invalid preference: ${JSON.stringify(raw)}`)
  }
  assert.deepEqual(normalizeSecondaryReviewer({ provider: 'p', model: 'm', when: 'high-risk' }),
    { provider: 'p', model: 'm', when: 'high-risk' })
  assert.deepEqual(normalizeSecondaryReviewer({ provider: 'p', model: 'm', when: 'always', reasoningEffort: 'low' }),
    { provider: 'p', model: 'm', reasoningEffort: 'low', when: 'always' })
})

test('shouldRunSecondaryReviewer triggers high-risk by default and always when configured', () => {
  const highRiskOnly = { provider: 'p', model: 'm' }
  const always = { provider: 'p', model: 'm', when: 'always' }
  assert.equal(shouldRunSecondaryReviewer(highRiskOnly, { reviewTier: 'high-risk' }), true)
  assert.equal(shouldRunSecondaryReviewer(highRiskOnly, { reviewTier: ' HIGH-RISK ' }), true)
  assert.equal(shouldRunSecondaryReviewer(highRiskOnly, { tier: 'high-risk' }), true, 'context.tier fallback')
  assert.equal(shouldRunSecondaryReviewer(highRiskOnly, { reviewTier: 'standard' }), false)
  assert.equal(shouldRunSecondaryReviewer(highRiskOnly, { reviewTier: 'trivial · skip' }), false)
  assert.equal(shouldRunSecondaryReviewer(highRiskOnly, {}), false)
  assert.equal(shouldRunSecondaryReviewer(highRiskOnly, undefined), false)
  assert.equal(shouldRunSecondaryReviewer(always, { reviewTier: 'standard' }), true)
  assert.equal(shouldRunSecondaryReviewer(always, { reviewTier: 'high-risk' }), true)
  assert.equal(shouldRunSecondaryReviewer(always, undefined), true)
  assert.equal(shouldRunSecondaryReviewer(always, null), true)
  assert.equal(shouldRunSecondaryReviewer({ ...always, when: 'always ' }, { reviewTier: 'standard' }), false)
  assert.equal(shouldRunSecondaryReviewer(undefined, { reviewTier: 'high-risk' }), false)
  assert.equal(shouldRunSecondaryReviewer({}, { reviewTier: 'high-risk' }), false)
  assert.equal(shouldRunSecondaryReviewer({ provider: '', model: 'm', when: 'always' }, { reviewTier: 'high-risk' }), false)
})

test('secondaryReviewerSelection exposes only route fields and drops when', () => {
  assert.deepEqual(secondaryReviewerSelection({ provider: 'p', model: 'm', when: 'always' }), { provider: 'p', model: 'm' })
  assert.deepEqual(secondaryReviewerSelection({ provider: 'p', model: 'm', reasoningEffort: 'low' }),
    { provider: 'p', model: 'm', reasoningEffort: 'low' })
  const selection = secondaryReviewerSelection({ provider: 'p', model: 'm', when: 'always', reasoningEffort: 'high' })
  assert.equal('when' in selection, false)
  assert.equal(secondaryReviewerSelection({ provider: 'p' }), undefined)
  assert.equal(secondaryReviewerSelection(undefined), undefined)
})

// ---------------------------------------------------------------------------
// #16 Merging two parsed review results
// ---------------------------------------------------------------------------

test('primary pass + secondary major yields fail and a finding tagged secondary', () => {
  const primary = { verdict: 'pass', summary: 'Looks good.', findings: [], requirementChecks: [] }
  const secondary = { verdict: 'fail', summary: 'Missing validation.', findings: [findingOf()], requirementChecks: [] }
  const merged = mergeReviewResults({ primary, secondary })

  assert.equal(merged.verdict, 'fail')
  assert.equal(merged.primaryVerdict, 'pass')
  assert.equal(merged.secondaryVerdict, 'fail')
  assert.equal(merged.summary, 'Missing validation.', 'stricter side summary is preferred')
  assert.deepEqual(merged.summaries, { primary: 'Looks good.', secondary: 'Missing validation.' })
  assert.equal(merged.findings.length, 1)

  const finding = merged.findings[0]
  assert.equal(finding.source, 'secondary')
  assert.deepEqual(finding.sources, ['secondary'])
  assert.equal(finding.severity, 'major')
  assert.equal(finding.file, 'src/app.js')
  assert.equal(finding.line, 12)
  assert.equal(finding.problem, 'Missing error handling')
  assert.equal(finding.fix, 'Add try/catch')
  assert.match(finding.id, /^f_[0-9a-f]{12}$/)
  assert.equal(finding.id, findingIdOf(finding))

  assert.deepEqual(merged.conflicts, [{
    file: 'src/app.js',
    primary: 'none',
    secondary: 'major',
    primaryFindings: [],
    secondaryFindings: [{ id: finding.id, severity: 'major', line: 12, problem: 'Missing error handling' }],
  }])
  assert.deepEqual(merged.requirementChecks, [])
})

test('primary fail + secondary pass stays fail and keeps the primary finding', () => {
  const primary = { verdict: 'fail', summary: 'Broken.', findings: [findingOf()] }
  const secondary = { verdict: 'pass', summary: 'Fine.' }
  const merged = mergeReviewResults({ primary, secondary })

  assert.equal(merged.verdict, 'fail')
  assert.equal(merged.primaryVerdict, 'fail')
  assert.equal(merged.secondaryVerdict, 'pass')
  assert.equal(merged.summary, 'Broken.')
  assert.equal(merged.findings.length, 1)
  assert.equal(merged.findings[0].source, 'primary')
  assert.deepEqual(merged.findings[0].sources, ['primary'])
  assert.equal(merged.conflicts.length, 1)
  assert.equal(merged.conflicts[0].primary, 'major')
  assert.equal(merged.conflicts[0].secondary, 'none')

  const rawFail = mergeReviewResults({
    primary: { verdict: 'fail', summary: 'No.' },
    secondary: { verdict: 'pass', summary: 'Yes.' },
  })
  assert.equal(rawFail.verdict, 'fail')
  assert.deepEqual(rawFail.findings, [])
  assert.deepEqual(rawFail.conflicts, [])
})

test('verdict ordering is fail > pass_with_notes > pass and pass_with_notes wins over pass', () => {
  assert.equal(mergeReviewResults({ primary: sideOf('pass'), secondary: sideOf('pass') }).verdict, 'pass')
  assert.equal(mergeReviewResults({
    primary: sideOf('pass'),
    secondary: sideOf('pass_with_notes', [findingOf({ severity: 'minor' })]),
  }).verdict, 'pass_with_notes')
  assert.equal(mergeReviewResults({
    primary: sideOf('pass_with_notes', [findingOf({ severity: 'minor' })]),
    secondary: sideOf('pass'),
  }).verdict, 'pass_with_notes')
  assert.equal(mergeReviewResults({
    primary: sideOf('fail'),
    secondary: sideOf('pass_with_notes', [findingOf({ severity: 'minor' })]),
  }).verdict, 'fail')
  assert.equal(mergeReviewResults({
    primary: sideOf('pass_with_notes', [findingOf({ severity: 'minor' })]),
    secondary: sideOf('fail'),
  }).verdict, 'fail')
})

test('the same finding from both reviewers is deduplicated and tagged both', () => {
  const primaryFinding = findingOf({ file: './src/app.js', line: 10, problem: 'Missing   error handling', fix: 'Primary fix' })
  const secondaryFinding = findingOf({ file: 'src/app.js', line: 11, problem: 'Missing error handling' })
  delete secondaryFinding.fix
  const merged = mergeReviewResults({
    primary: { verdict: 'fail', summary: 'p', findings: [primaryFinding] },
    secondary: { verdict: 'fail', summary: 's', findings: [secondaryFinding] },
  })

  assert.equal(merged.findings.length, 1)
  const [finding] = merged.findings
  assert.equal(finding.source, 'both')
  assert.deepEqual(finding.sources, ['primary', 'secondary'])
  assert.equal(finding.file, './src/app.js', 'original primary fields are preserved')
  assert.equal(finding.line, 10)
  assert.equal(finding.fix, 'Primary fix', 'primary wording wins')
  assert.equal(finding.id, findingIdOf(primaryFinding))
  assert.deepEqual(merged.conflicts, [])

  const primaryWithoutFix = findingOf()
  delete primaryWithoutFix.fix
  const filled = mergeReviewResults({
    primary: { verdict: 'fail', findings: [primaryWithoutFix] },
    secondary: { verdict: 'fail', findings: [findingOf({ fix: 'Secondary fix' })] },
  })
  assert.equal(filled.findings.length, 1)
  assert.equal(filled.findings[0].fix, 'Secondary fix', 'a field missing on primary is filled from secondary')
  assert.equal(filled.findings[0].source, 'both')

  const duplicateWithinSide = mergeReviewResults({
    primary: { verdict: 'fail', findings: [findingOf(), findingOf({ line: 99 })] },
    secondary: { verdict: 'pass', findings: [] },
  })
  assert.equal(duplicateWithinSide.findings.length, 1, 'duplicates inside one side collapse too')
  assert.deepEqual(duplicateWithinSide.findings[0].sources, ['primary'])
  assert.equal(duplicateWithinSide.findings[0].line, 12, 'the first occurrence on that side is kept')
})

test('conflicts compare each side\'s highest severity per normalized file', () => {
  const conflictsOf = (primaryFindings, secondaryFindings) => mergeReviewResults({
    primary: { verdict: 'pass_with_notes', findings: primaryFindings },
    secondary: { verdict: 'pass_with_notes', findings: secondaryFindings },
  }).conflicts

  const majorVsMinor = conflictsOf(
    [findingOf({ severity: 'major', file: './src/a.js', problem: 'P' })],
    [findingOf({ severity: 'minor', file: 'src/a.js', problem: 'S' })],
  )
  assert.equal(majorVsMinor.length, 1)
  assert.deepEqual([majorVsMinor[0].file, majorVsMinor[0].primary, majorVsMinor[0].secondary], ['src/a.js', 'major', 'minor'])
  assert.equal(majorVsMinor[0].primaryFindings[0].problem, 'P')
  assert.equal(majorVsMinor[0].secondaryFindings[0].problem, 'S')
  assert.equal(majorVsMinor[0].primaryFindings[0].severity, 'major')
  assert.equal(majorVsMinor[0].secondaryFindings[0].severity, 'minor')
  assert.equal(majorVsMinor[0].primaryFindings[0].line, 12)

  const majorVsNone = conflictsOf([findingOf({ file: 'src/a.js' })], [])
  assert.deepEqual(majorVsNone.map(c => [c.file, c.primary, c.secondary]), [['src/a.js', 'major', 'none']])
  assert.deepEqual(majorVsNone[0].secondaryFindings, [])

  const blockerVsMajor = conflictsOf(
    [findingOf({ severity: 'blocker', file: 'src/a.js' })],
    [findingOf({ severity: 'major', file: 'src/a.js', problem: 'Other' })],
  )
  assert.deepEqual(blockerVsMajor.map(c => [c.primary, c.secondary]), [['blocker', 'major']])

  const minorVsNone = conflictsOf([findingOf({ severity: 'minor', file: 'src/a.js' })], [])
  assert.deepEqual(minorVsNone.map(c => [c.primary, c.secondary]), [['minor', 'none']])

  const nitVsNone = conflictsOf([findingOf({ severity: 'nit', file: 'src/a.js' })], [])
  assert.deepEqual(nitVsNone, [], 'nit vs none is not reported as a conflict')

  const nitVsMinor = conflictsOf(
    [findingOf({ severity: 'nit', file: 'src/a.js' })],
    [findingOf({ severity: 'minor', file: 'src/a.js', problem: 'Other' })],
  )
  assert.deepEqual(nitVsMinor.map(c => [c.primary, c.secondary]), [['nit', 'minor']])

  const sameLevelDifferentProblems = conflictsOf(
    [findingOf({ severity: 'major', file: 'src/a.js', problem: 'One' })],
    [findingOf({ severity: 'major', file: 'src/a.js', problem: 'Two' })],
  )
  assert.deepEqual(sameLevelDifferentProblems, [], 'same highest severity is not a conflict')

  const onlySecondary = conflictsOf([], [findingOf({ severity: 'major', file: 'src\\a.js', problem: 'Only secondary' })])
  assert.deepEqual(onlySecondary.map(c => [c.file, c.primary, c.secondary]), [['src/a.js', 'none', 'major']])

  const sorted = conflictsOf(
    [findingOf({ severity: 'major', file: 'src/b.js' }), findingOf({ severity: 'major', file: 'src/a.js', problem: 'A issue' })],
    [findingOf({ severity: 'minor', file: 'src/b.js', problem: 'B minor' }), findingOf({ severity: 'minor', file: 'src//a.js', problem: 'A minor' })],
  )
  assert.deepEqual(sorted.map(c => c.file), ['src/a.js', 'src/b.js'])
})

test('missing, malformed or contradictory review results are handled conservatively', () => {
  const empty = mergeReviewResults()
  assert.deepEqual(empty, {
    verdict: 'fail',
    primaryVerdict: 'fail',
    secondaryVerdict: 'fail',
    summary: '',
    summaries: { primary: '', secondary: '' },
    findings: [],
    conflicts: [],
    requirementChecks: [],
  })
  assert.equal(mergeReviewResults(undefined).verdict, 'fail')
  assert.equal(mergeReviewResults(null).verdict, 'fail')

  assert.equal(mergeReviewResults({ primary: { verdict: 'pass' }, secondary: { verdict: 'pass' } }).verdict, 'pass')
  assert.equal(mergeReviewResults({ primary: { verdict: 'PASS' }, secondary: { verdict: 'pass' } }).verdict, 'pass',
    'verdict case is normalized')

  const missingSecondary = mergeReviewResults({ primary: { verdict: 'pass', findings: 'oops', requirementChecks: 'oops' }, secondary: null })
  assert.equal(missingSecondary.verdict, 'fail')
  assert.equal(missingSecondary.secondaryVerdict, 'fail')
  assert.deepEqual(missingSecondary.findings, [])
  assert.deepEqual(missingSecondary.conflicts, [])
  assert.deepEqual(missingSecondary.requirementChecks, [])

  const unknownVerdict = mergeReviewResults({ primary: { verdict: 'nonsense', findings: [] }, secondary: { verdict: 'pass' } })
  assert.equal(unknownVerdict.primaryVerdict, 'fail')
  assert.equal(unknownVerdict.verdict, 'fail')
  assert.equal(mergeReviewResults({ primary: { verdict: 'unavailable' }, secondary: { verdict: 'pass' } }).verdict, 'fail')

  const contradictory = mergeReviewResults({ primary: { verdict: 'pass', findings: [findingOf({ severity: 'major' })] }, secondary: { verdict: 'pass' } })
  assert.equal(contradictory.primaryVerdict, 'fail', 'a major finding overrides a declared pass')
  assert.equal(contradictory.verdict, 'fail')
  assert.equal(contradictory.secondaryVerdict, 'pass')

  const missingCheck = mergeReviewResults({
    primary: { verdict: 'pass', findings: [] },
    secondary: { verdict: 'pass', requirementChecks: [{ requirement: 'R', status: 'missing', evidence: '' }] },
  })
  assert.equal(missingCheck.secondaryVerdict, 'fail')
  assert.equal(missingCheck.verdict, 'fail')
  assert.deepEqual(missingCheck.requirementChecks, [{ requirement: 'R', status: 'missing', evidence: '' }],
    'primary has no checks, so secondary checks are kept')

  const notes = mergeReviewResults({ primary: { verdict: 'pass_with_notes', findings: [] }, secondary: { verdict: 'pass' } })
  assert.equal(notes.verdict, 'pass_with_notes')

  const malformedFindings = mergeReviewResults({
    primary: {
      verdict: 'fail',
      findings: [null, 1, 'x', undefined, findingOf({ severity: 'critical', file: 'src/z.js', problem: 'Weird severity' })],
    },
    secondary: { verdict: 'pass', findings: [] },
  })
  assert.equal(malformedFindings.findings.length, 1, 'non-object findings are ignored')
  assert.equal(malformedFindings.findings[0].severity, 'critical', 'the original severity field is preserved')
  assert.equal(malformedFindings.findings[0].source, 'primary')
  assert.equal(malformedFindings.primaryVerdict, 'fail', 'unknown severity ranks as major')
  assert.deepEqual(malformedFindings.conflicts.map(c => c.secondaryFindings), [[]])
  assert.equal(malformedFindings.conflicts[0].primary, 'major')

  const noFile = mergeReviewResults({
    primary: { verdict: 'pass', findings: [findingOf({ file: undefined, problem: 'No location' })] },
    secondary: { verdict: 'pass' },
  })
  assert.equal(noFile.findings.length, 1)
  assert.deepEqual(noFile.conflicts, [])
})

test('mergeReviewResults never mutates its inputs and returns detached copies', () => {
  const primary = deepFreeze({
    ok: true,
    verdict: 'fail',
    rawVerdict: 'fail',
    summary: 'Primary summary',
    findings: [findingOf({ id: 'f_primary_explicit', nested: { a: 1 } })],
    requirementChecks: [{ requirement: 'Req A', status: 'partial', evidence: 'e' }],
  })
  const secondary = deepFreeze({
    ok: true,
    verdict: 'pass_with_notes',
    summary: 'Secondary summary',
    findings: [findingOf({ severity: 'minor', file: 'src/other.js', problem: 'Other issue' })],
  })
  const before = JSON.stringify({ primary, secondary })
  const merged = mergeReviewResults({ primary, secondary })
  const mergedSnapshot = JSON.stringify(merged)

  assert.equal(JSON.stringify({ primary, secondary }), before, 'input snapshots are unchanged')

  merged.findings[0].problem = 'changed'
  merged.findings[1].severity = 'nit'
  merged.requirementChecks[0].status = 'missing'
  merged.summaries.primary = 'changed'
  merged.conflicts[0].primaryFindings.push({})

  assert.equal(primary.findings[0].problem, 'Missing error handling')
  assert.equal(secondary.findings[0].severity, 'minor')
  assert.equal(primary.requirementChecks[0].status, 'partial')
  assert.equal(primary.summary, 'Primary summary')
  assert.equal(primary.findings[0].id, 'f_primary_explicit', 'an existing non-empty id is kept')
  assert.notEqual(merged.findings[0], primary.findings[0])
  assert.notEqual(merged.requirementChecks, primary.requirementChecks)
  assert.notEqual(merged.requirementChecks[0], primary.requirementChecks[0])
  assert.equal(merged.findings[0].nested, primary.findings[0].nested, 'deep fields are preserved, not cloned')

  const second = mergeReviewResults({ primary, secondary })
  assert.equal(JSON.stringify(second), mergedSnapshot, 'a fresh merge of the untouched inputs gives the same result')
})

test('source labels, summaries and requirementChecks keep a predictable shape', () => {
  const sharedProblem = 'Shared minor issue'
  const primary = {
    verdict: 'pass_with_notes',
    summary: '  Primary text  ',
    findings: [findingOf({ severity: 'minor', file: 'src/a.js', problem: sharedProblem })],
    requirementChecks: [{ requirement: 'Req A', status: 'satisfied', evidence: 'ok' }],
  }
  const secondary = {
    verdict: 'pass_with_notes',
    summary: 'Secondary text',
    findings: [findingOf({ severity: 'minor', file: 'src/a.js', problem: sharedProblem })],
    requirementChecks: [{ requirement: 'Req A', status: 'satisfied', evidence: 'ok' }],
  }
  const merged = mergeReviewResults({ primary, secondary, primarySource: ' reviewer-a ', secondarySource: 'reviewer-b' })
  assert.equal(merged.findings.length, 1)
  assert.equal(merged.findings[0].source, 'both')
  assert.deepEqual(merged.findings[0].sources, ['reviewer-a', 'reviewer-b'])
  assert.equal(merged.summary, 'Primary text', 'on a verdict tie the primary summary is preferred')
  assert.deepEqual(merged.summaries, { primary: 'Primary text', secondary: 'Secondary text' })
  assert.deepEqual(merged.requirementChecks, primary.requirementChecks)
  assert.notEqual(merged.requirementChecks, primary.requirementChecks)
  assert.notEqual(merged.requirementChecks[0], primary.requirementChecks[0])

  const emptyPrimarySummary = mergeReviewResults({
    primary: { verdict: 'fail', summary: '   ' },
    secondary: { verdict: 'fail', summary: 'Secondary fallback' },
  })
  assert.equal(emptyPrimarySummary.summary, 'Secondary fallback', 'an empty stricter-side summary falls back')

  const fallback = mergeReviewResults({
    primary: { verdict: 'pass', findings: [findingOf({ severity: 'minor', file: 'src/a.js' })] },
    secondary: { verdict: 'pass' },
    primarySource: '   ',
    secondarySource: 42,
  })
  assert.equal(fallback.findings[0].source, 'primary')
  assert.deepEqual(fallback.findings[0].sources, ['primary'])
  assert.deepEqual(fallback.summaries, { primary: '', secondary: '' })
  assert.equal(fallback.summary, '')

  const secondaryChecks = mergeReviewResults({
    primary: { verdict: 'pass', requirementChecks: [] },
    secondary: { verdict: 'pass', requirementChecks: [{ requirement: 'Req B', status: 'satisfied', evidence: 'ok' }] },
  })
  assert.deepEqual(secondaryChecks.requirementChecks, [{ requirement: 'Req B', status: 'satisfied', evidence: 'ok' }])
})
