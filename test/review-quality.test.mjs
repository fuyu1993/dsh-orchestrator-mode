import assert from 'node:assert/strict'

const {
  anchorFinding,
  compactFinding,
  extractEvidencePaths,
  findingIdOf,
  mergeReviewRound,
  normalizeDisputeDecisions,
  normalizeFindingPath,
  normalizeFindingStatuses,
  normalizePlanChecks,
  normalizePlanStepId,
  parsePlanSteps,
  recomputeVerdict,
  validateDisputes,
} = await import('../review-quality.js')

const SEVERITY = 'major'

function finding(overrides = {}) {
  return {
    severity: SEVERITY,
    file: 'app.js',
    line: 1,
    problem: 'Missing test for subtract',
    fix: 'Add a unit test',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// #6 Stable ids
// ---------------------------------------------------------------------------
{
  const id = findingIdOf({ severity: 'major', file: './src/app.js', problem: '  Missing   error\thandling  ' })
  assert.match(id, /^f_[0-9a-f]{12}$/, 'ids are short sha256 prefixes tagged f_')
  assert.equal(id, findingIdOf({ severity: 'major', file: 'src\\app.js', problem: 'Missing error handling' }),
    'slashes, ./, case and whitespace are normalized')
  assert.equal(id, findingIdOf({ severity: 'MAJOR', file: 'src/app.js', problem: 'Missing error handling' }),
    'severity case does not change the id')
  assert.notEqual(id, findingIdOf({ severity: 'minor', file: 'src/app.js', problem: 'Missing error handling' }),
    'severity participates in the id')
  assert.notEqual(id, findingIdOf({ severity: 'major', file: 'src/other.js', problem: 'Missing error handling' }),
    'file participates in the id')
  const long = 'x'.repeat(80)
  assert.equal(
    findingIdOf({ severity: 'minor', file: 'a.js', problem: `${long}AAAA` }),
    findingIdOf({ severity: 'minor', file: 'a.js', problem: `${long}BBBB` }),
    'only the first 80 problem characters participate in the id',
  )
  assert.match(findingIdOf({ severity: 'major', problem: 'No file finding' }), /^f_[0-9a-f]{12}$/,
    'findings without a file still get an id')
  assert.equal(normalizeFindingPath('.\\src//a.js'), 'src/a.js')
}

// ---------------------------------------------------------------------------
// #10 Plan step parsing / planChecks normalization
// ---------------------------------------------------------------------------
{
  assert.deepEqual(parsePlanSteps('S1. Edit app.js\nS2. Run tests'), [
    { id: 'S1', text: 'Edit app.js' },
    { id: 'S2', text: 'Run tests' },
  ])
  assert.deepEqual(parsePlanSteps([
    '**Goal**',
    '- **S1.** Edit `app.js`',
    '**S2**: Run tests',
    '  S3) Check the output',
    'S4. **Review the result**',
  ].join('\n')), [
    { id: 'S1', text: 'Edit `app.js`' },
    { id: 'S2', text: 'Run tests' },
    { id: 'S3', text: 'Check the output' },
    { id: 'S4', text: 'Review the result' },
  ], 'bullets, bold markers, colons and indentation are tolerated')

  assert.deepEqual(parsePlanSteps('1. Edit app.js\n2. Run tests'), [],
    'plain numbered plans fall back to [] without failing')
  assert.deepEqual(parsePlanSteps('Just a prose plan.'), [])
  assert.deepEqual(parsePlanSteps(undefined), [])
  assert.deepEqual(parsePlanSteps('```\nS1. example inside a fence\n```\nS2. real step'), [
    { id: 'S2', text: 'real step' },
  ], 'fenced examples are ignored')
  assert.equal(parsePlanSteps('S1. first\nS1. duplicate').length, 1, 'duplicate step ids are dropped')

  assert.equal(normalizePlanStepId('s1.'), 'S1')
  assert.equal(normalizePlanStepId('1'), 'S1')
  assert.equal(normalizePlanStepId('Step 3'), 'S3')
  assert.equal(normalizePlanStepId('custom-step'), 'custom-step')
  assert.deepEqual(normalizePlanChecks([
    { step: 's1', status: 'DONE', note: '  ok  ' },
    { step: 'S2', status: 'skipped', note: 'not needed' },
    { step: 'S3', status: 'bogus' },
    { step: '', status: 'done' },
    'nope',
    { step: 'S1', status: 'deviated', note: 'changed order' },
  ]), [
    { step: 'S1', status: 'deviated', note: 'changed order' },
    { step: 'S2', status: 'skipped', note: 'not needed' },
  ], 'statuses are validated and a repeated step keeps the last decision')
}

// ---------------------------------------------------------------------------
// Reviewer reply normalization
// ---------------------------------------------------------------------------
{
  assert.deepEqual(normalizeFindingStatuses([
    { id: ' f_a ', status: 'resolved' },
    { id: 'f_b', status: 'PERSISTING' },
    { id: 'f_c', status: 'unknown' },
    { id: 'f_a', status: 'persisting' },
    { id: '', status: 'resolved' },
    null,
  ]), [{ id: 'f_a', status: 'resolved' }, { id: 'f_b', status: 'persisting' }])
  assert.deepEqual(normalizeFindingStatuses('nope'), [])

  assert.deepEqual(normalizeDisputeDecisions([
    { id: 'f_a', decision: 'WITHDRAWN', note: 'wrong file' },
    { id: 'f_b', decision: 'upheld' },
    { id: 'f_c', decision: 'maybe' },
  ]), [
    { id: 'f_a', decision: 'withdrawn', note: 'wrong file' },
    { id: 'f_b', decision: 'upheld' },
  ])
}

// ---------------------------------------------------------------------------
// #7 Dispute validation
// ---------------------------------------------------------------------------
{
  const available = new Set(['f_aaa', 'f_bbb'])
  assert.deepEqual(validateDisputes(undefined, available, new Set()), { ok: true, disputes: [] })
  assert.equal(validateDisputes('nope', available, new Set()).ok, false)
  assert.match(validateDisputes('nope', available, new Set()).error, /array/)
  assert.equal(validateDisputes(Array.from({ length: 6 }, () => ({ findingId: 'f_aaa', reason: 'x' })), available, new Set()).error,
    'At most 5 disputes are allowed per review (received 6).')
  assert.match(validateDisputes([{ findingId: 'f_aaa', reason: '   ' }], available, new Set()).error, /reason is required/)
  assert.match(validateDisputes([{ findingId: 'f_aaa', reason: 'x'.repeat(601) }], available, new Set()).error,
    /601 characters; the limit is 600/)
  assert.match(validateDisputes([{ findingId: 'f_unknown', reason: 'x' }], available, new Set()).error,
    /not an unresolved finding from the previous review round/)
  assert.match(validateDisputes([{ findingId: 'f_aaa', reason: 'x' }, { findingId: 'f_aaa', reason: 'y' }], available, new Set()).error,
    /already disputed/)
  assert.match(validateDisputes([{ findingId: 'f_aaa', reason: 'x' }], available, new Set(['f_aaa'])).error,
    /already disputed/)
  assert.match(validateDisputes([{ findingId: '', reason: 'x' }], available, new Set()).error, /findingId is required/)
  assert.match(validateDisputes([{ findingId: 'f_aaa', reason: 'x', evidence: 12 }], available, new Set()).error,
    /evidence must be a string/)
  const valid = validateDisputes([
    { findingId: ' f_aaa ', reason: '  Valid reason  ', evidence: '  grep output  ' },
    { findingId: 'f_bbb', reason: 'x'.repeat(600) },
  ], available, new Set())
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.disputes, [
    { findingId: 'f_aaa', reason: 'Valid reason', evidence: 'grep output' },
    { findingId: 'f_bbb', reason: 'x'.repeat(600) },
  ])
  assert.equal(validateDisputes([{ findingId: 'f_aaa', reason: 'x', evidence: 'e'.repeat(5000) }], available, new Set()).disputes[0].evidence.length, 1200)
  // A malformed call must never consume the allowed dispute.
  const already = new Set(['f_bbb'])
  assert.equal(validateDisputes([{ findingId: 'f_aaa', reason: '' }], available, already).ok, false)
  assert.deepEqual([...already], ['f_bbb'])
}

// ---------------------------------------------------------------------------
// #6 Evidence anchoring
// ---------------------------------------------------------------------------
{
  const scope = new Set(['app.js', 'src/b.js'])
  const lineCountOf = file => (file === 'app.js' ? 5 : undefined)
  const noFile = anchorFinding({ severity: 'minor', problem: 'comment typo' }, { scope, lineCountOf })
  assert.equal(noFile.anchored, undefined, 'a finding without a file is not marked unanchored')
  assert.equal('anchorReason' in noFile, false)

  const outOfScope = anchorFinding(finding({ file: 'ghost.js' }), { scope, lineCountOf })
  assert.equal(outOfScope.anchored, false)
  assert.match(outOfScope.anchorReason, /not part of this round's evidence: ghost\.js/)

  const tooLong = anchorFinding(finding({ line: 9 }), { scope, lineCountOf })
  assert.equal(tooLong.anchored, false)
  assert.match(tooLong.anchorReason, /line 9 exceeds app\.js \(5 lines\)/)

  const badLine = anchorFinding(finding({ line: 0 }), { scope, lineCountOf })
  assert.equal(badLine.anchored, false)
  assert.match(badLine.anchorReason, /not a valid line number/)

  const unreadable = anchorFinding(finding({ file: 'src/b.js', line: 1 }), { scope, lineCountOf })
  assert.equal(unreadable.anchored, false)
  assert.match(unreadable.anchorReason, /could not be read/)

  const anchored = anchorFinding(finding({ line: 5 }), { scope, lineCountOf })
  assert.equal(anchored.anchored, true)
  assert.equal('anchorReason' in anchored, false)
  assert.equal(anchorFinding(finding({ file: 'app.js', line: undefined }), { scope, lineCountOf }).anchored, true,
    'a file in scope without a line is anchored')

  const extracted = extractEvidencePaths([
    '[repository evidence collected by runtime]',
    'Changed files:',
    '  app.js',
    '  src/b.js',
    '',
    'Commits made during this task:',
    '  abc',
    '[workspace snapshot collected by runtime (non-git directory)]',
    'Files (path:bytes:mtimeMs):',
    '  notes.txt:12:1700000000000',
    '  nested/dir/file.md:3:99.5',
  ].join('\n'))
  assert.deepEqual([...extracted].sort(), ['app.js', 'nested/dir/file.md', 'notes.txt', 'src/b.js'])
  assert.equal(extractEvidencePaths('no headers').size, 0)
}

// ---------------------------------------------------------------------------
// #6 Cross-round merge
// ---------------------------------------------------------------------------
{
  const anchoredScope = new Set(['app.js'])
  const lineCountOf = () => 10

  // Round 1: a new finding.
  const round1 = mergeReviewRound({
    previous: [],
    current: [finding({ line: 2 })],
    round: 1,
    scope: anchoredScope,
    lineCountOf,
  })
  assert.equal(round1.findings.length, 1)
  const first = round1.findings[0]
  assert.equal(first.status, 'new')
  assert.equal(first.roundsOpen, 1)
  assert.equal(first.anchored, true)
  assert.equal(first.id, findingIdOf(first))
  assert.deepEqual(round1.resolvedFindings, [])
  assert.equal(round1.adjusted, false)

  // Round 2: same finding reported again → persisting ×2.
  const round2 = mergeReviewRound({
    previous: round1.findings,
    current: [finding({ line: 2, fix: 'Different wording' })],
    findingStatuses: [{ id: first.id, status: 'persisting' }],
    round: 2,
    scope: anchoredScope,
    lineCountOf,
  })
  assert.equal(round2.findings.length, 1)
  assert.equal(round2.findings[0].status, 'persisting')
  assert.equal(round2.findings[0].roundsOpen, 2)
  assert.equal(round2.findings[0].id, first.id)

  // Round 2 without findingStatuses (legacy reply): re-listed id is still persisting.
  const legacyRound2 = mergeReviewRound({
    previous: round1.findings,
    current: [finding({ line: 2 })],
    round: 2,
    scope: anchoredScope,
    lineCountOf,
  })
  assert.equal(legacyRound2.findings[0].status, 'persisting')
  assert.equal(legacyRound2.findings[0].roundsOpen, 2)
  assert.equal(legacyRound2.protocolActive, false)

  // Round 2 with findingStatuses but a missing entry → safe default persisting.
  const missingStatus = mergeReviewRound({
    previous: round1.findings,
    current: [],
    findingStatuses: [],
    round: 2,
    scope: anchoredScope,
    lineCountOf,
  })
  assert.equal(missingStatus.protocolActive, true)
  assert.equal(missingStatus.findings.length, 1, 'a missing status keeps the earlier finding open')
  assert.equal(missingStatus.findings[0].status, 'persisting')
  assert.equal(missingStatus.findings[0].roundsOpen, 2)
  assert.equal(missingStatus.findings[0].carriedForward, true)

  // Explicit persisting without re-listing it also carries the finding.
  const carried = mergeReviewRound({
    previous: round1.findings,
    current: [],
    findingStatuses: [{ id: first.id, status: 'persisting' }],
    round: 2,
    scope: anchoredScope,
    lineCountOf,
  })
  assert.equal(carried.findings.length, 1)
  assert.equal(carried.findings[0].roundsOpen, 2)
  assert.equal(carried.adjusted, false)
  assert.equal(recomputeVerdict({
    findings: carried.findings,
    requirementChecks: [],
    rawVerdict: 'pass',
    adjusted: carried.adjusted,
  }), 'fail', 'a carried persisting major still fails even if the reviewer wrote pass')

  // Round 3: marked resolved → no longer active / no longer locks the gate.
  const round3 = mergeReviewRound({
    previous: round2.findings,
    current: [],
    findingStatuses: [{ id: first.id, status: 'resolved' }],
    round: 3,
    scope: anchoredScope,
    lineCountOf,
  })
  assert.equal(round3.findings.length, 0)
  assert.equal(round3.resolvedFindings.length, 1)
  assert.equal(round3.resolvedFindings[0].status, 'resolved')
  assert.equal(round3.resolvedFindings[0].resolvedRound, 3)
  assert.equal(round3.resolvedFindings[0].roundsOpen, 2)
  assert.equal(round3.adjusted, true)
  assert.equal(recomputeVerdict({
    findings: round3.findings,
    requirementChecks: [],
    rawVerdict: 'fail',
    adjusted: round3.adjusted,
  }), 'pass', 'resolving the only major turns the gate from fail to pass')

  // A previous finding that is dropped by an old-style reply (no statuses field).
  const legacyDrop = mergeReviewRound({
    previous: round1.findings,
    current: [],
    round: 2,
    scope: anchoredScope,
    lineCountOf,
  })
  assert.deepEqual(legacyDrop.findings, [])
  assert.deepEqual(legacyDrop.resolvedFindings, [])
  assert.equal(legacyDrop.adjusted, false)
}

// ---------------------------------------------------------------------------
// #6 Anchoring downgrade & blocker protection
// ---------------------------------------------------------------------------
{
  const emptyScope = new Set()
  const lineCountOf = () => undefined

  const round1 = mergeReviewRound({
    previous: [],
    current: [finding({ file: 'ghost.js', line: 4 })],
    round: 1,
    scope: emptyScope,
    lineCountOf,
  })
  const first = round1.findings[0]
  assert.equal(first.anchored, false)
  assert.equal(first.unanchoredRounds, 1)
  assert.equal(first.severity, 'major', 'the first unanchored round does not downgrade yet')
  assert.match(first.anchorReason, /ghost\.js/)
  assert.equal(round1.adjusted, false)

  const round2 = mergeReviewRound({
    previous: round1.findings,
    current: [finding({ file: 'ghost.js', line: 4 })],
    findingStatuses: [{ id: first.id, status: 'persisting' }],
    round: 2,
    scope: emptyScope,
    lineCountOf,
  })
  const downgraded = round2.findings[0]
  assert.equal(downgraded.severity, 'minor')
  assert.equal(downgraded.downgradedFrom, 'major')
  assert.equal(downgraded.unanchoredRounds, 2)
  assert.equal(downgraded.roundsOpen, 2)
  assert.match(downgraded.downgradeNote, /Downgraded major → minor/)
  assert.match(downgraded.anchorReason, /not part of this round's evidence/)
  assert.equal(round2.downgraded.length, 1)
  assert.equal(round2.adjusted, true)
  assert.equal(recomputeVerdict({
    findings: round2.findings,
    requirementChecks: [],
    rawVerdict: 'fail',
    adjusted: true,
  }), 'pass_with_notes', 'a downgraded major leaves only a minor note')

  // The reviewer may re-list the downgraded finding as minor (different severity
  // → different sha) — the problem-key fallback keeps tracking the same issue.
  const round3 = mergeReviewRound({
    previous: round2.findings,
    current: [{ severity: 'minor', file: 'ghost.js', line: 4, problem: 'Missing test for subtract', fix: 'Add a unit test' }],
    findingStatuses: [{ id: first.id, status: 'persisting' }],
    round: 3,
    scope: emptyScope,
    lineCountOf,
  })
  assert.equal(round3.findings.length, 1)
  assert.equal(round3.findings[0].id, first.id)
  assert.equal(round3.findings[0].roundsOpen, 3)
  assert.equal(round3.findings[0].severity, 'minor')

  // Blockers are never downgraded automatically, only annotated.
  const blocker1 = mergeReviewRound({
    previous: [],
    current: [finding({ file: 'ghost.js', severity: 'blocker', problem: 'Crash on startup' })],
    round: 1,
    scope: emptyScope,
    lineCountOf,
  })
  const blocker2 = mergeReviewRound({
    previous: blocker1.findings,
    current: [finding({ file: 'ghost.js', severity: 'blocker', problem: 'Crash on startup' })],
    findingStatuses: [{ id: blocker1.findings[0].id, status: 'persisting' }],
    round: 2,
    scope: emptyScope,
    lineCountOf,
  })
  assert.equal(blocker2.findings[0].severity, 'blocker')
  assert.equal(blocker2.findings[0].downgradedFrom, undefined)
  assert.equal(blocker2.findings[0].downgradeNote, undefined)
  assert.equal(blocker2.findings[0].anchored, false)
  assert.match(blocker2.findings[0].anchorReason, /not part of this round's evidence/)
  assert.equal(blocker2.adjusted, false)
  assert.equal(recomputeVerdict({
    findings: blocker2.findings,
    requirementChecks: [],
    rawVerdict: 'fail',
    adjusted: false,
  }), 'fail')
}

// ---------------------------------------------------------------------------
// #7 Disputes in the merge
// ---------------------------------------------------------------------------
{
  const scope = new Set(['app.js'])
  const lineCountOf = () => 10
  const round1 = mergeReviewRound({
    previous: [],
    current: [finding({ line: 2 })],
    round: 1,
    scope,
    lineCountOf,
  })
  const id = round1.findings[0].id

  // Withdrawn sole major → active list empty, audit entry retained, pass.
  const withdrawn = mergeReviewRound({
    previous: round1.findings,
    current: [],
    findingStatuses: [{ id, status: 'persisting' }],
    disputes: [{ findingId: id, reason: 'The helper is tested indirectly', evidence: 'node --test' }],
    disputeDecisions: [{ id, decision: 'withdrawn', note: 'test coverage exists in suite B' }],
    round: 2,
    scope,
    lineCountOf,
  })
  assert.equal(withdrawn.findings.length, 0)
  assert.equal(withdrawn.resolvedFindings.length, 1)
  const audit = withdrawn.resolvedFindings[0]
  assert.equal(audit.status, 'withdrawn')
  assert.equal(audit.resolvedRound, 2)
  assert.equal(audit.dispute.status, 'withdrawn')
  assert.equal(audit.dispute.note, 'test coverage exists in suite B')
  assert.equal(audit.dispute.reason, 'The helper is tested indirectly')
  assert.equal(withdrawn.adjusted, true)
  assert.deepEqual(withdrawn.disputes, [{
    findingId: id,
    reason: 'The helper is tested indirectly',
    evidence: 'node --test',
    decision: 'withdrawn',
    note: 'test coverage exists in suite B',
  }])
  assert.equal(recomputeVerdict({
    findings: withdrawn.findings,
    requirementChecks: [],
    rawVerdict: 'fail',
    adjusted: withdrawn.adjusted,
  }), 'pass')

  // Upheld → finding stays active, marked with dispute, gate stays locked.
  const upheld = mergeReviewRound({
    previous: round1.findings,
    current: [finding({ line: 2 })],
    findingStatuses: [{ id, status: 'persisting' }],
    disputes: [{ findingId: id, reason: 'Test exists' }],
    disputeDecisions: [{ id, decision: 'upheld', note: 'suite B does not cover subtract' }],
    round: 2,
    scope,
    lineCountOf,
  })
  assert.equal(upheld.findings.length, 1)
  assert.equal(upheld.findings[0].dispute.status, 'upheld')
  assert.equal(upheld.findings[0].dispute.reason, 'Test exists')
  assert.equal(upheld.findings[0].dispute.note, 'suite B does not cover subtract')
  assert.equal(upheld.findings[0].status, 'persisting')
  assert.equal(upheld.findings[0].roundsOpen, 2)
  assert.equal(upheld.disputes[0].decision, 'upheld')
  assert.equal(recomputeVerdict({
    findings: upheld.findings,
    requirementChecks: [],
    rawVerdict: 'fail',
    adjusted: upheld.adjusted,
  }), 'fail')

  // A missing disputeDecision defaults to upheld (never silently withdraw).
  const defaultUpheld = mergeReviewRound({
    previous: round1.findings,
    current: [],
    findingStatuses: [{ id, status: 'resolved' }],
    disputes: [{ findingId: id, reason: 'No decision returned' }],
    round: 2,
    scope,
    lineCountOf,
  })
  assert.equal(defaultUpheld.disputes[0].decision, 'upheld')
  assert.equal(defaultUpheld.findings.length, 0, 'resolved stays resolved, dispute does not resurrect it')
  assert.equal(defaultUpheld.resolvedFindings[0].dispute.status, 'upheld')

  // Legacy reply (no findingStatuses) + upheld dispute: the disputed finding
  // must not silently disappear; the dispute itself keeps it open.
  const legacyUpheld = mergeReviewRound({
    previous: round1.findings,
    current: [],
    disputes: [{ findingId: id, reason: 'I disagree' }],
    disputeDecisions: [{ id, decision: 'upheld' }],
    round: 2,
    scope,
    lineCountOf,
  })
  assert.equal(legacyUpheld.findings.length, 1)
  assert.equal(legacyUpheld.findings[0].dispute.status, 'upheld')
  assert.equal(legacyUpheld.findings[0].roundsOpen, 2)

  // An upheld dispute tag survives later rounds that do not re-submit it.
  const later = mergeReviewRound({
    previous: upheld.findings,
    current: [finding({ line: 2 })],
    findingStatuses: [{ id, status: 'persisting' }],
    round: 3,
    scope,
    lineCountOf,
  })
  assert.equal(later.findings[0].dispute.status, 'upheld')
  assert.equal(later.findings[0].roundsOpen, 3)
}

// ---------------------------------------------------------------------------
// Verdict recomputation keeps the pre-existing gate rules
// ---------------------------------------------------------------------------
{
  // A raw fail without findings is represented by a synthetic major. Once the
  // real finding is withdrawn, that placeholder must not keep the gate locked.
  const scope = new Set(['app.js'])
  const lineCountOf = () => 10
  const first = mergeReviewRound({
    previous: [],
    current: [finding({ line: 2 })],
    round: 1,
    scope,
    lineCountOf,
  })
  const id = first.findings[0].id
  const synthetic = { severity: 'major', synthetic: true, problem: 'Review failed without listing a specific finding.' }
  const withdrawnRawFail = mergeReviewRound({
    previous: first.findings,
    current: [synthetic],
    disputes: [{ findingId: id, reason: 'The finding is wrong' }],
    disputeDecisions: [{ id, decision: 'withdrawn' }],
    round: 2,
    scope,
    lineCountOf,
  })
  assert.equal(withdrawnRawFail.adjusted, true)
  assert.deepEqual(withdrawnRawFail.findings, [], 'the synthetic placeholder is dropped once the round was adjusted')
  assert.equal(withdrawnRawFail.resolvedFindings[0].status, 'withdrawn')
  assert.equal(recomputeVerdict({
    findings: withdrawnRawFail.findings,
    requirementChecks: [],
    rawVerdict: 'fail',
    adjusted: true,
  }), 'pass')
  assert.equal(recomputeVerdict({
    findings: [synthetic],
    requirementChecks: [],
    rawVerdict: 'fail',
    adjusted: true,
  }), 'pass', 'recomputeVerdict itself ignores synthetic placeholders when adjusted')

  assert.equal(recomputeVerdict({ findings: [finding()], requirementChecks: [], rawVerdict: 'pass' }), 'fail')
  assert.equal(recomputeVerdict({
    findings: [],
    requirementChecks: [{ requirement: 'r', status: 'missing' }],
    rawVerdict: 'pass',
    adjusted: true,
  }), 'fail', 'a missing requirement check still locks the gate after adjustments')
  assert.equal(recomputeVerdict({ findings: [], requirementChecks: [], rawVerdict: 'fail', adjusted: false }), 'fail',
    'an unadjusted raw fail remains binding')
  assert.equal(recomputeVerdict({ findings: [], requirementChecks: [], rawVerdict: 'fail', adjusted: true }), 'pass')
  assert.equal(recomputeVerdict({
    findings: [],
    requirementChecks: [{ requirement: 'r', status: 'partial' }],
    rawVerdict: 'fail',
    adjusted: true,
  }), 'pass_with_notes')
  assert.equal(recomputeVerdict({ findings: [finding({ severity: 'minor' })], requirementChecks: [], rawVerdict: 'pass' }), 'pass_with_notes')
  assert.equal(recomputeVerdict({ findings: [], requirementChecks: [], rawVerdict: 'pass_with_notes' }), 'pass_with_notes')
  assert.equal(recomputeVerdict({ findings: [], requirementChecks: [], rawVerdict: 'pass' }), 'pass')
}

// ---------------------------------------------------------------------------
// Record compaction keeps the new fields
// ---------------------------------------------------------------------------
{
  const compact = compactFinding({
    id: 'f_abc',
    severity: 'minor',
    file: 'app.js',
    line: 2,
    problem: 'p'.repeat(400),
    status: 'persisting',
    roundsOpen: 3,
    anchored: false,
    anchorReason: 'a'.repeat(400),
    unanchoredRounds: 2,
    downgradedFrom: 'major',
    downgradeNote: 'd'.repeat(500),
    dispute: { status: 'upheld', reason: 'r'.repeat(400), note: 'n'.repeat(400) },
  })
  assert.equal(compact.id, 'f_abc')
  assert.equal(compact.status, 'persisting')
  assert.equal(compact.roundsOpen, 3)
  assert.equal(compact.anchored, false)
  assert.equal(compact.unanchoredRounds, 2)
  assert.equal(compact.downgradedFrom, 'major')
  assert.ok(compact.anchorReason.length <= 240)
  assert.ok(compact.downgradeNote.length <= 300)
  assert.ok(compact.problem.length <= 200)
  assert.equal(compact.dispute.status, 'upheld')
  assert.ok(compact.dispute.note.length <= 200)
  assert.equal(compactFinding('nope'), undefined)
}

// ---------------------------------------------------------------------------
// parseReviewVerdict keeps old JSON compatible and exposes the new optional
// fields (prompt + parser contract).
// ---------------------------------------------------------------------------
{
  const {
    ORCHESTRATOR_REVIEW_PROMPT,
    ORCHESTRATOR_REVIEW_REPAIR_PROMPT,
    parseReviewVerdict,
  } = await import('../review-verdict.js')

  const legacy = parseReviewVerdict(JSON.stringify({ verdict: 'pass', summary: 'All good', findings: [] }))
  assert.equal(legacy.ok, true)
  assert.equal(legacy.verdict, 'pass')
  assert.equal(legacy.rawVerdict, 'pass')
  assert.equal('findingStatuses' in legacy, false, 'an old reply has no statuses field')
  assert.equal('disputeDecisions' in legacy, false)
  assert.equal('planChecks' in legacy, false)

  const majorFinding = { severity: 'major', file: './app.js', line: 2, problem: 'Missing test' }
  const id = findingIdOf(majorFinding)
  const rich = parseReviewVerdict(JSON.stringify({
    verdict: 'fail',
    summary: 'One major remains.',
    findings: [majorFinding],
    findingStatuses: [{ id, status: 'PERSISTING' }, { id: 'f_other', status: 'nope' }],
    disputeDecisions: [{ id, decision: 'upheld', note: ' evidence stands ' }],
    planChecks: [{ step: 's1', status: 'done' }, { step: 'S2', status: 'skipped', note: 'later' }],
  }))
  assert.equal(rich.ok, true)
  assert.equal(rich.findings[0].id, id, 'parsed findings carry the stable id')
  assert.deepEqual(rich.findingStatuses, [{ id, status: 'persisting' }])
  assert.deepEqual(rich.disputeDecisions, [{ id, decision: 'upheld', note: 'evidence stands' }])
  assert.deepEqual(rich.planChecks, [
    { step: 'S1', status: 'done' },
    { step: 'S2', status: 'skipped', note: 'later' },
  ])

  const emptyStatuses = parseReviewVerdict(JSON.stringify({
    verdict: 'pass', summary: 'ok', findings: [], findingStatuses: [],
  }))
  assert.deepEqual(emptyStatuses.findingStatuses, [], 'an explicitly empty list stays present (missing entries default persisting)')

  // Existing verdict rules are untouched by the optional fields.
  const missing = parseReviewVerdict(JSON.stringify({
    verdict: 'pass_with_notes',
    summary: 'Nearly there',
    requirementChecks: [{ requirement: 'Add tests', status: 'missing', evidence: 'none' }],
    findings: [],
    planChecks: [{ step: 'S1', status: 'deviated' }],
  }))
  assert.equal(missing.verdict, 'fail')
  assert.ok(missing.findings.some(f => f.severity === 'major' && f.problem.includes('Add tests')))

  const deviatedOnly = parseReviewVerdict(JSON.stringify({
    verdict: 'pass_with_notes',
    summary: 'One step deviated with a reason',
    requirementChecks: [{ requirement: 'Ship it', status: 'satisfied', evidence: 'app.js' }],
    findings: [],
    planChecks: [{ step: 'S1', status: 'deviated', note: 'used the simpler path' }],
  }))
  assert.equal(deviatedOnly.verdict, 'pass_with_notes', 'a deviated plan step does not lock the gate on its own')

  for (const token of ['findingStatuses', 'disputeDecisions', 'planChecks', 'finding ids', 'f_…']) {
    assert.ok(ORCHESTRATOR_REVIEW_PROMPT.includes(token), `the review prompt documents ${token}`)
  }
  assert.ok(ORCHESTRATOR_REVIEW_PROMPT.includes('[plan vs. checklist]'))
  assert.ok(ORCHESTRATOR_REVIEW_REPAIR_PROMPT.includes('findingStatuses'))
  assert.ok(ORCHESTRATOR_REVIEW_REPAIR_PROMPT.includes('planChecks'))
}

console.log('orchestrator-mode review-quality unit tests passed')
