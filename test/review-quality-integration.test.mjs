import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-review-quality-home-'))

const { createFakeHost } = await import('./fixtures/fake-host.mjs')
const { getSessionOrchestration } = await import('../state.js')
const {
  planForSession,
  reviewEntryFromText,
  reviewForSession,
  reviewHistoryForSession,
} = await import('../ui-inspect.js')
const { findingIdOf } = await import('../review-quality.js')

let serial = 0

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orch-review-quality-repo-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'quality@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Quality'], { cwd: dir })
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\nexport const add = (a, b) => a + b\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

function makeHost(repo, config = {}) {
  serial += 1
  return createFakeHost({
    cwd: repo,
    sessionId: `review-quality-${serial}`,
    config: { timeoutSeconds: 300, diffMaxChars: 8000, ...config },
  })
}

const signal = () => new AbortController().signal

/** Minimal JSON-Schema check: catches fields returned without an output-schema entry. */
function assertMatchesSchema(schema, value, path = 'value') {
  if (value === undefined || value === null) return
  if (schema?.type === 'array') {
    assert.ok(Array.isArray(value), `${path} must be an array`)
    for (let index = 0; index < value.length; index += 1) {
      assertMatchesSchema(schema.items, value[index], `${path}[${index}]`)
    }
    return
  }
  if (schema?.type === 'object') {
    assert.equal(typeof value, 'object', `${path} must be an object`)
    assert.ok(!Array.isArray(value), `${path} must not be an array`)
    const properties = schema.properties ?? {}
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        assert.ok(Object.prototype.hasOwnProperty.call(properties, key), `${path}.${key} is not declared in the tool output schema`)
      }
    }
    for (const [key, sub] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) assertMatchesSchema(sub, value[key], `${path}.${key}`)
    }
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      assert.ok(Object.prototype.hasOwnProperty.call(value, key), `${path}.${key} is required by the schema`)
    }
    return
  }
  if (schema?.type === 'string') assert.equal(typeof value, 'string', `${path} must be a string`)
  else if (schema?.type === 'number') assert.equal(typeof value, 'number', `${path} must be a number`)
  else if (schema?.type === 'boolean') assert.equal(typeof value, 'boolean', `${path} must be a boolean`)
}

async function editApp(host, repo, contents = 'export const version = 2\nexport const add = (a, b) => a + b\n') {
  await host.runTool('edit', { file_path: 'app.js' }, {
    mutate: () => writeFileSync(join(repo, 'app.js'), contents, 'utf8'),
  })
}

async function review(host, args = {}) {
  const result = await host.tools.get('orchestrator_review').execute({
    summary: 'submission',
    verification: 'node --test -> ok',
    ...args,
  }, { agent: host.agent, signal: signal() })
  assertMatchesSchema(host.tools.get('orchestrator_review').output.schema, result, 'orchestrator_review result')
  return result
}

function lastReviewRecord(sessionId) {
  return getSessionOrchestration(sessionId)?.reviews?.at(-1)
}

/** Read the review state the panel would render after a host restart. */
function snapshotFor(sessionId) {
  const record = getSessionOrchestration(sessionId)
  return {
    record,
    review: reviewForSession(record, [], () => undefined),
    history: reviewHistoryForSession(record, [], () => undefined),
    plan: planForSession(record, [], () => undefined),
  }
}

// ---------------------------------------------------------------------------
// #6 same finding across rounds → persisting ×2 → resolved in the next round,
// with the gate unlocking and the snapshot carrying the new fields.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo)
  const sessionId = host.agent.id
  await editApp(host, repo)
  const problem = 'Version bump has no regression test'
  const baseFinding = { severity: 'major', file: 'app.js', line: 1, problem, fix: 'Add a test for version' }
  const expectedId = findingIdOf(baseFinding)

  host.enqueue({
    text: JSON.stringify({ verdict: 'fail', summary: 'Missing regression test.', findings: [baseFinding] }),
  })
  const first = await review(host, { summary: 'bumped version' })
  assert.equal(first.verdict, 'fail')
  assert.equal(first.findings.length, 1)
  assert.equal(first.findings[0].id, expectedId, 'findings carry the stable sha-based id')
  assert.equal(first.findings[0].status, 'new')
  assert.equal(first.findings[0].roundsOpen, 1)
  assert.equal(first.findings[0].anchored, true, 'app.js is in this round diff')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'failed')
  assert.ok(!host.lastStreamText().includes('[previous round findings'), 'round 1 has no previous findings block')

  // Round 2: the reviewer re-lists the same finding and marks it persisting.
  host.enqueue({
    text: JSON.stringify({
      verdict: 'fail',
      summary: 'Regression test still missing.',
      findings: [baseFinding],
      findingStatuses: [{ id: expectedId, status: 'persisting' }],
    }),
  })
  const second = await review(host, { summary: 'still missing the test' })
  assert.equal(second.verdict, 'fail')
  assert.equal(second.findings.length, 1)
  assert.equal(second.findings[0].id, expectedId)
  assert.equal(second.findings[0].status, 'persisting')
  assert.equal(second.findings[0].roundsOpen, 2, 'the same problem in a second round opens for round 2')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'failed')
  const secondPrompt = host.lastStreamText()
  assert.ok(secondPrompt.includes('[previous round findings'), 'the follow-up prompt lists previous findings')
  assert.ok(secondPrompt.includes(`[id: ${expectedId}]`), 'the follow-up prompt carries the bracketed id')
  assert.ok(secondPrompt.includes('[plan vs. checklist]'), 'the follow-up prompt appends the checklist section')

  // Round 3: resolved → not active any more, audit entry visible, gate passes.
  host.enqueue({
    text: JSON.stringify({
      verdict: 'pass',
      summary: 'Regression test now exists.',
      findings: [],
      findingStatuses: [{ id: expectedId, status: 'resolved' }],
    }),
  })
  const third = await review(host, { summary: 'added the test' })
  assert.equal(third.verdict, 'pass', 'the resolved major no longer locks the gate')
  assert.equal(third.findings.length, 0)
  assert.equal(third.resolvedFindings.length, 1)
  assert.equal(third.resolvedFindings[0].status, 'resolved')
  assert.equal(third.resolvedFindings[0].resolvedRound, 3)
  assert.equal(third.resolvedFindings[0].roundsOpen, 2)
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'passed')
  const record = lastReviewRecord(sessionId)
  assert.equal(record.verdict, 'pass')
  assert.equal(record.findings.length, 0)
  assert.equal(record.resolvedFindings[0].status, 'resolved')
  const rendered = host.tools.get('orchestrator_review').output.render({}, third)[0].text
  assert.ok(rendered.includes('Resolved findings:'), 'the tool text shows the resolved group')

  const snapshot = snapshotFor(sessionId)
  assert.equal(snapshot.review.verdict, 'pass')
  assert.equal(snapshot.review.resolvedFindings[0].status, 'resolved')
  assert.equal(snapshot.review.resolvedFindings[0].resolvedRound, 3)
  assert.equal(snapshot.history.at(-1).resolvedFindings[0].status, 'resolved')
  assert.equal(snapshot.history.at(-1).findings, undefined)

  // Legacy reply without findingStatuses still passes (pre-v0.8.1 compatibility).
  const legacyRepo = makeRepo()
  const legacyHost = makeHost(legacyRepo)
  await editApp(legacyHost, legacyRepo)
  legacyHost.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Problem.', findings: [baseFinding] }) })
  await review(legacyHost)
  legacyHost.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Fixed.', findings: [] }) })
  const legacyPass = await review(legacyHost, { summary: 'fixed without statuses' })
  assert.equal(legacyPass.verdict, 'pass', 'a reply without findingStatuses keeps the old behaviour')
  assert.deepEqual(legacyPass.findings, [])

  // Full (non-threaded) prompts also list the previous ids and plan checklist.
  const fullRepo = makeRepo()
  const fullHost = makeHost(fullRepo, { reviewThread: 'off' })
  await editApp(fullHost, fullRepo)
  fullHost.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Problem.', findings: [baseFinding] }) })
  const fullFirst = await review(fullHost)
  const fullId = fullFirst.findings[0].id
  assert.equal(fullId, expectedId)
  fullHost.enqueue({
    text: JSON.stringify({
      verdict: 'fail',
      summary: 'Still missing.',
      findings: [baseFinding],
      findingStatuses: [{ id: fullId, status: 'persisting' }],
    }),
  })
  const fullSecond = await review(fullHost)
  assert.equal(fullSecond.findings[0].roundsOpen, 2)
  const fullPrompt = fullHost.lastStreamText()
  assert.ok(fullPrompt.includes('[previous round findings'), 'a rebuilt full prompt lists previous findings')
  assert.ok(fullPrompt.includes(`[id: ${fullId}]`), 'a rebuilt full prompt carries the bracketed id')
  assert.ok(fullPrompt.includes('[plan vs. checklist]'), 'a rebuilt full prompt appends the checklist section')

  // A raw fail without findings becomes a synthetic major; the next round can
  // resolve that id and unlock the gate.
  const syntheticRepo = makeRepo()
  const syntheticHost = makeHost(syntheticRepo)
  await editApp(syntheticHost, syntheticRepo)
  syntheticHost.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Something is wrong without a listed finding.', findings: [] }) })
  const syntheticFirst = await review(syntheticHost)
  assert.equal(syntheticFirst.verdict, 'fail')
  assert.equal(syntheticFirst.findings[0].synthetic, true)
  const syntheticId = syntheticFirst.findings[0].id
  syntheticHost.enqueue({
    text: JSON.stringify({
      verdict: 'pass',
      summary: 'The earlier concern no longer applies.',
      findings: [],
      findingStatuses: [{ id: syntheticId, status: 'resolved' }],
    }),
  })
  const syntheticSecond = await review(syntheticHost)
  assert.equal(syntheticSecond.verdict, 'pass')
  assert.equal(syntheticSecond.findings.length, 0)
  assert.equal(syntheticSecond.resolvedFindings[0].id, syntheticId)
  assert.equal(syntheticSecond.resolvedFindings[0].status, 'resolved')
  assert.equal(getSessionOrchestration(syntheticHost.agent.id)?.reviewGate, 'passed')
}

// ---------------------------------------------------------------------------
// #6 An unanchored major is downgraded in its second consecutive round with
// the reason kept in the tool result/record; a blocker is only annotated.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo)
  const sessionId = host.agent.id
  await editApp(host, repo)
  const ghost = { severity: 'major', file: 'ghost.js', line: 12, problem: 'Ghost module misses its guard clause' }
  const ghostId = findingIdOf(ghost)

  host.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Ghost guard missing.', findings: [ghost] }) })
  const first = await review(host)
  assert.equal(first.verdict, 'fail')
  assert.equal(first.findings[0].severity, 'major', 'round 1 keeps major on the first unanchored hit')
  assert.equal(first.findings[0].anchored, false)
  assert.match(first.findings[0].anchorReason, /ghost\.js/)
  assert.equal(first.findings[0].unanchoredRounds, 1)

  host.enqueue({
    text: JSON.stringify({
      verdict: 'fail',
      summary: 'Ghost guard still missing.',
      findings: [ghost],
      findingStatuses: [{ id: ghostId, status: 'persisting' }],
    }),
  })
  const second = await review(host)
  assert.equal(second.findings[0].severity, 'minor', 'round 2 downgrades the unanchored major')
  assert.equal(second.findings[0].downgradedFrom, 'major')
  assert.equal(second.findings[0].unanchoredRounds, 2)
  assert.match(second.findings[0].anchorReason, /not part of this round's evidence/)
  assert.match(second.findings[0].downgradeNote, /Downgraded major → minor/)
  assert.equal(second.verdict, 'pass_with_notes', 'the downgraded finding no longer locks the gate')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'passed')
  assert.ok(String(second.note ?? '').includes('Downgraded unanchored major finding'), 'the tool result discloses the downgrade')
  const rendered = host.tools.get('orchestrator_review').output.render({}, second)[0].text
  assert.ok(rendered.includes('not anchored:'), 'the tool text shows the anchor reason')
  assert.ok(rendered.includes('Downgraded major → minor'), 'the tool text shows the downgrade reason')
  const recorded = lastReviewRecord(sessionId)
  assert.equal(recorded.findings[0].severity, 'minor')
  assert.equal(recorded.findings[0].downgradedFrom, 'major')
  assert.match(recorded.findings[0].anchorReason, /not part of this round's evidence/)
  assert.equal(snapshotFor(sessionId).review.findings[0].downgradedFrom, 'major')

  // Blocker: never auto-downgraded, still fails, reason stays visible.
  const repo2 = makeRepo()
  const host2 = makeHost(repo2)
  await editApp(host2, repo2)
  const blocker = { severity: 'blocker', file: 'ghost.js', line: 3, problem: 'Startup crash in ghost module' }
  const blockerId = findingIdOf(blocker)
  host2.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Crash.', findings: [blocker] }) })
  await review(host2)
  host2.enqueue({
    text: JSON.stringify({
      verdict: 'fail',
      summary: 'Crash still open.',
      findings: [blocker],
      findingStatuses: [{ id: blockerId, status: 'persisting' }],
    }),
  })
  const blockerSecond = await review(host2)
  assert.equal(blockerSecond.verdict, 'fail')
  assert.equal(blockerSecond.findings[0].severity, 'blocker', 'a blocker is not auto-downgraded')
  assert.equal(blockerSecond.findings[0].downgradedFrom, undefined)
  assert.match(blockerSecond.findings[0].anchorReason, /not part of this round's evidence/)
  assert.equal(getSessionOrchestration(host2.agent.id)?.reviewGate, 'failed')
  const blockerRender = host2.tools.get('orchestrator_review').output.render({}, blockerSecond)[0].text
  assert.ok(blockerRender.includes('not anchored:'), 'the blocker carries the anchoring hint')
}

// ---------------------------------------------------------------------------
// #7 Executor disputes: withdrawn → pass; upheld → fail with dispute state;
// a second dispute of the same finding id is rejected before any model call.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo)
  const sessionId = host.agent.id
  await editApp(host, repo)
  const finding = { severity: 'major', file: 'app.js', line: 2, problem: 'Subtract has no unit test' }
  const id = findingIdOf(finding)
  host.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Test missing.', findings: [finding] }) })
  const first = await review(host)
  assert.equal(first.verdict, 'fail')
  assert.equal(first.findings[0].id, id)

  host.enqueue({
    text: JSON.stringify({
      verdict: 'pass',
      summary: 'Withdrawn: the existing suite covers this path.',
      findings: [],
      findingStatuses: [{ id, status: 'persisting' }],
      disputeDecisions: [{ id, decision: 'withdrawn', note: 'suite covers subtract via property test' }],
    }),
  })
  const withdrawn = await review(host, {
    disputes: [{
      findingId: id,
      reason: 'The test suite covers subtract',
      evidence: 'node --test -> 3 passed',
    }],
  })
  assert.equal(withdrawn.verdict, 'pass')
  assert.equal(withdrawn.findings.length, 0)
  assert.equal(withdrawn.resolvedFindings[0].status, 'withdrawn')
  assert.equal(withdrawn.resolvedFindings[0].dispute.status, 'withdrawn')
  assert.equal(withdrawn.disputes[0].decision, 'withdrawn')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'passed')
  const prompt = host.lastStreamText()
  assert.ok(prompt.includes('[executor disputes]'), 'the prompt carries the disputes section')
  assert.ok(prompt.includes(`[id: ${id}]`), 'the dispute prompt names the finding id')
  assert.ok(prompt.includes('The test suite covers subtract'), 'the prompt carries the executor reason')
  assert.ok(prompt.includes('node --test -> 3 passed'), 'the prompt carries the executor evidence')
  const record = lastReviewRecord(sessionId)
  assert.equal(record.disputes[0].decision, 'withdrawn')
  assert.equal(record.resolvedFindings[0].status, 'withdrawn')
  assert.equal(snapshotFor(sessionId).review.resolvedFindings[0].status, 'withdrawn')

  // Same id again → rejected before any Orchestrator call.
  const callsBefore = host.calls.length
  await assert.rejects(
    review(host, { disputes: [{ findingId: id, reason: 'Trying again' }] }),
    /already disputed/,
  )
  assert.equal(host.calls.length, callsBefore, 'the duplicate dispute is rejected without calling the model')

  // Upheld: the finding stays active, is marked, and the gate stays locked.
  const repo2 = makeRepo()
  const host2 = makeHost(repo2)
  const sessionId2 = host2.agent.id
  await editApp(host2, repo2)
  host2.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Test missing.', findings: [finding] }) })
  await review(host2)
  host2.enqueue({
    text: JSON.stringify({
      verdict: 'fail',
      summary: 'The dispute is upheld: subtract is still untested.',
      findings: [finding],
      findingStatuses: [{ id, status: 'persisting' }],
      disputeDecisions: [{ id, decision: 'upheld', note: 'the suite only covers add' }],
    }),
  })
  const upheld = await review(host2, {
    disputes: [{ findingId: id, reason: 'I believe it is tested', evidence: 'grep test output' }],
  })
  assert.equal(upheld.verdict, 'fail')
  assert.equal(upheld.findings.length, 1)
  assert.equal(upheld.findings[0].dispute.status, 'upheld')
  assert.equal(upheld.findings[0].dispute.note, 'the suite only covers add')
  assert.equal(upheld.findings[0].status, 'persisting')
  assert.equal(upheld.findings[0].roundsOpen, 2)
  assert.equal(getSessionOrchestration(sessionId2)?.reviewGate, 'failed')
  const upheldRecord = lastReviewRecord(sessionId2)
  assert.equal(upheldRecord.findings[0].dispute.status, 'upheld')
  assert.equal(upheldRecord.disputes[0].decision, 'upheld')
  assert.equal(upheldRecord.disputes[0].findingId, id)
  const upheldRender = host2.tools.get('orchestrator_review').output.render({}, upheld)[0].text
  assert.ok(upheldRender.includes('dispute upheld'), 'the tool text marks an upheld dispute')
  const snapshot = snapshotFor(sessionId2)
  assert.equal(snapshot.review.findings[0].dispute.status, 'upheld')
  assert.equal(snapshot.review.findings[0].dispute.note, 'the suite only covers add')
  assert.equal(snapshot.history.at(-1).findings[0].dispute.status, 'upheld')

  await assert.rejects(
    review(host2, { disputes: [{ findingId: id, reason: 'Second attempt' }] }),
    /already disputed/,
  )

  // A new turn resets lastFindings; the dispute ledger follows the new turn so
  // the same id can be disputed again when it appears in a fresh round.
  host2.messages.push({ role: 'user', content: [{ type: 'text', text: 'Next task in this chat' }] })
  host2.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Same issue again.', findings: [finding] }) })
  const newTurn = await review(host2, { summary: 'fresh turn' })
  assert.equal(newTurn.findings[0].status, 'new')
  assert.equal(newTurn.findings[0].roundsOpen, 1)
  assert.equal(newTurn.findings[0].dispute, undefined, 'the previous turn dispute does not leak into the new turn')
  host2.enqueue({
    text: JSON.stringify({
      verdict: 'pass',
      summary: 'Withdrawn in the fresh turn.',
      findings: [],
      disputeDecisions: [{ id, decision: 'withdrawn', note: 're-checked in the new turn' }],
    }),
  })
  const freshTurnDispute = await review(host2, {
    disputes: [{ findingId: id, reason: 'Still covered by the property suite' }],
  })
  assert.equal(freshTurnDispute.verdict, 'pass')
  assert.equal(freshTurnDispute.resolvedFindings[0].status, 'withdrawn')
  assert.equal(getSessionOrchestration(sessionId2)?.reviewGate, 'passed')

  // Strict argument validation: empty reason, over-long reason, unknown id, >5.
  await assert.rejects(review(host2, { disputes: [{ findingId: id, reason: '  ' }] }), /reason is required/)
  await assert.rejects(review(host2, { disputes: [{ findingId: id, reason: 'x'.repeat(601) }] }), /limit is 600/)
  await assert.rejects(review(host2, { disputes: [{ findingId: 'f_does_not_exist', reason: 'x' }] }), /not an unresolved finding/)
  await assert.rejects(
    review(host2, { disputes: Array.from({ length: 6 }, (_, index) => ({ findingId: `f_${index}`, reason: 'x' })) }),
    /At most 5 disputes/,
  )

  // Even when the reviewer writes verdict "fail" with no findings while
  // withdrawing the sole major, the recomputed gate is pass.
  const repo3 = makeRepo()
  const host3 = makeHost(repo3)
  await editApp(host3, repo3)
  host3.enqueue({ text: JSON.stringify({ verdict: 'fail', summary: 'Test missing.', findings: [finding] }) })
  await review(host3)
  host3.enqueue({
    text: JSON.stringify({
      verdict: 'fail',
      summary: 'The only major should be withdrawn.',
      findings: [],
      disputeDecisions: [{ id, decision: 'withdrawn', note: 'tested through the property suite' }],
    }),
  })
  const withdrawnRawFail = await review(host3, {
    disputes: [{ findingId: id, reason: 'The property suite covers this path' }],
  })
  assert.equal(withdrawnRawFail.findings.length, 0)
  assert.equal(withdrawnRawFail.verdict, 'pass', 'withdrawing the sole major recomputes the verdict to pass')
  assert.equal(getSessionOrchestration(host3.agent.id)?.reviewGate, 'passed')
}

// ---------------------------------------------------------------------------
// #10 Structured plan steps, plan-vs-checklist evidence and planChecks.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo)
  const sessionId = host.agent.id
  host.enqueue({
    text: [
      '**Goal**',
      'Ship four planned steps.',
      '',
      '**Execution Plan**',
      'S1. Add the feature',
      'S2. Add the unit tests',
      'S3. Run the full checks',
      'S4. Update the documentation',
      '',
      '**Verification Plan**',
      'node --test',
    ].join('\n'),
  })
  const plan = await host.tools.get('orchestrator_plan').execute({ summary: 'four steps' }, { agent: host.agent, signal: signal() })
  assertMatchesSchema(host.tools.get('orchestrator_plan').output.schema, plan, 'orchestrator_plan result')
  assert.deepEqual(plan.planSteps.map(step => step.id), ['S1', 'S2', 'S3', 'S4'])
  assert.deepEqual(plan.planSteps[0], { id: 'S1', text: 'Add the feature' })
  assert.deepEqual(plan.planSteps[3], { id: 'S4', text: 'Update the documentation' })
  const planRecord = getSessionOrchestration(sessionId)?.plan
  assert.ok(Array.isArray(planRecord.steps))
  assert.deepEqual(planRecord.steps.map(step => step.id), ['S1', 'S2', 'S3', 'S4'])
  assert.ok(host.lastStreamText().includes('S1. …'), 'the planning request asks for S1./S2. numbering')

  await editApp(host, repo)
  host.enqueue({
    text: JSON.stringify({
      verdict: 'pass_with_notes',
      summary: 'Three steps done; checks deviated and docs skipped.',
      requirementChecks: [{ requirement: 'Ship four planned steps', status: 'satisfied', evidence: 'feature and tests present' }],
      findings: [],
      planChecks: [
        { step: 's1', status: 'done' },
        { step: 'S2', status: 'done' },
        { step: 'S3', status: 'deviated', note: 'ran targeted tests only' },
        { step: 'S4', status: 'skipped', note: 'docs follow-up' },
      ],
    }),
  })
  const reviewResult = await review(host, { summary: 'feature + tests, docs pending' })
  assert.equal(reviewResult.verdict, 'pass_with_notes', 'deviated/skipped plan steps do not lock the gate by themselves')
  assert.equal(getSessionOrchestration(sessionId)?.reviewGate, 'passed')
  assert.deepEqual(reviewResult.planChecks.map(check => `${check.step}:${check.status}`), [
    'S1:done', 'S2:done', 'S3:deviated', 'S4:skipped',
  ])
  assert.equal(reviewResult.planChecks[3].note, 'docs follow-up')
  const reviewPrompt = host.lastStreamText()
  assert.ok(reviewPrompt.includes('[plan vs. checklist]'), 'the review prompt includes the plan/checklist section')
  for (const expected of ['S1: Add the feature', 'S4: Update the documentation', 'Files edited in this round:', '- app.js', 'Latest todo checklist:']) {
    assert.ok(reviewPrompt.includes(expected), `the plan section includes ${expected}`)
  }
  const record = lastReviewRecord(sessionId)
  assert.equal(record.planChecks.length, 4)
  assert.equal(record.planChecks[3].status, 'skipped')
  assert.equal(record.planChecks[3].note, 'docs follow-up')
  const rendered = host.tools.get('orchestrator_review').output.render({}, reviewResult)[0].text
  assert.ok(rendered.includes('Plan checks:'))
  assert.ok(rendered.includes('S4: skipped — docs follow-up'))
  const snapshot = snapshotFor(sessionId)
  assert.equal(snapshot.review.planChecks[3].status, 'skipped')
  assert.equal(snapshot.review.planChecks[3].note, 'docs follow-up')
  assert.equal(snapshot.history.at(-1).planChecks[3].status, 'skipped')
  assert.deepEqual(snapshot.plan.steps.map(step => step.id), ['S1', 'S2', 'S3', 'S4'])

  // Session projections supply the latest todo checklist when the Host has one.
  const todoRepo = makeRepo()
  const todoHost = makeHost(todoRepo)
  const originalGet = todoHost.ctx.get
  todoHost.ctx.get = (name) => name === 'sessionProjections'
    ? {
        snapshot: () => ({
          values: {
            todos: [
              { content: 'Add the feature', status: 'completed' },
              { content: 'Update the documentation', status: 'pending' },
            ],
          },
        }),
      }
    : originalGet(name)
  await editApp(todoHost, todoRepo)
  todoHost.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }) })
  await review(todoHost)
  const todoPrompt = todoHost.lastStreamText()
  assert.ok(todoPrompt.includes('Latest todo checklist:'))
  assert.ok(todoPrompt.includes('- [completed] Add the feature'), 'the latest todo statuses come from session projections')
  assert.ok(todoPrompt.includes('- [pending] Update the documentation'))
  assert.ok(todoPrompt.includes('- app.js'), 'the files edited this round are listed for the reviewer')

  // Legacy free-form plan: parse fails soft, raw plan text and flow stay intact.
  const legacyRepo = makeRepo()
  const legacyHost = makeHost(legacyRepo)
  legacyHost.enqueue({ text: 'Plan:\n1. Edit app.js\n2. Run the tests' })
  const legacyPlan = await legacyHost.tools.get('orchestrator_plan').execute({ summary: 'legacy plan' }, { agent: legacyHost.agent, signal: signal() })
  assertMatchesSchema(legacyHost.tools.get('orchestrator_plan').output.schema, legacyPlan, 'orchestrator_plan result')
  assert.deepEqual(legacyPlan.planSteps, [], 'unstructured plans parse to [] without blocking')
  assert.ok(legacyPlan.plan.includes('Edit app.js'))
  assert.deepEqual(getSessionOrchestration(legacyHost.agent.id)?.plan.steps, [])
  await editApp(legacyHost, legacyRepo)
  legacyHost.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Looks fine.', findings: [] }) })
  const legacyReview = await review(legacyHost)
  assert.equal(legacyReview.verdict, 'pass')
  assert.equal(legacyReview.planChecks, undefined)
  assert.ok(legacyHost.lastStreamText().includes('no S1./S2. numbered steps'), 'a legacy plan is noted as unstructured, not rejected')
  const legacySnapshot = snapshotFor(legacyHost.agent.id)
  assert.equal(legacySnapshot.plan.text, legacyPlan.plan)
  assert.deepEqual(legacySnapshot.plan.steps, [], 'a legacy plan keeps an empty step list and its raw text')
  assert.equal(legacySnapshot.plan, planForSession(getSessionOrchestration(legacyHost.agent.id), [], () => undefined))
}

// ---------------------------------------------------------------------------
// Host-restart replay: v0.8.1 renders indented ↳ detail lines under findings
// and new trailing sections. Parsing must skip detail lines (not stop the
// findings section) and must not leak those sections into the summary.
// ---------------------------------------------------------------------------
{
  const rendered = [
    'Orchestrator Review · mock / top-tier · round 2 · [FAIL] · standard',
    'Two issues remain.',
    '',
    'Findings:',
    '- [major] (id: f_abc, unresolved ×2) app.js:1 First problem -> Fix: fix one',
    '  ↳ not anchored: line 99 is beyond app.js (3 lines)',
    '- [minor] (id: f_def, new) app.js:2 Second problem -> Fix: fix two',
    '  ↳ executor dispute upheld: original stands',
    '',
    'Resolved findings:',
    '- [resolved] app.js:3 Third old problem',
    '',
    'Plan checks:',
    '- S1: done — implemented',
    '',
    'usage: 10 in / 2 out (0% cached)',
  ].join('\n')
  const entry = reviewEntryFromText(rendered)
  assert.equal(entry.summary, 'Two issues remain.')
  assert.equal(entry.findings.length, 2, 'a ↳ detail line must not hide the following findings')
  assert.match(entry.findings[0].problem, /First problem/)
  assert.match(entry.findings[1].problem, /Second problem/)
  assert.equal(entry.resolvedFindings.length, 1)
  assert.equal(entry.planChecks.length, 1)

  const noFindings = [
    'Orchestrator Review · mock / top-tier · round 3 · [PASS] · standard',
    'All issues resolved.',
    '',
    'Resolved findings:',
    '- [resolved] app.js:1 Old problem',
    '',
    'Plan checks:',
    '- S1: done',
    '',
    'Executor disputes:',
    '- f_x: withdrawn',
    '',
    'usage: 5 in / 1 out',
  ].join('\n')
  const cleanEntry = reviewEntryFromText(noFindings)
  assert.equal(cleanEntry.summary, 'All issues resolved.', 'new trailing sections are not part of the summary')
  assert.equal(cleanEntry.resolvedFindings.length, 1)
  assert.equal(cleanEntry.planChecks.length, 1)
}

// ---------------------------------------------------------------------------
// A withheld sensitive path can be listed as changed, but it is not evidence:
// a finding citing .env must not be anchored by reading its line count.
// ---------------------------------------------------------------------------
{
  const repo = makeRepo()
  const host = makeHost(repo)
  await host.runTool('edit', { file_path: '.env' }, {
    mutate: () => writeFileSync(join(repo, '.env'), 'SECRET_ONE=1\nSECRET_TWO=2\nSECRET_THREE=3\n', 'utf8'),
  })
  host.enqueue({
    text: JSON.stringify({
      verdict: 'fail',
      summary: 'Sensitive config finding.',
      findings: [{ severity: 'major', file: '.env', line: 99, problem: 'Env var misuse', fix: 'Fix the config' }],
    }),
  })
  const result = await review(host)
  assert.equal(result.verdict, 'fail')
  assert.equal(result.findings[0].anchored, false)
  assert.match(result.findings[0].anchorReason, /not part of this round's evidence/)
  assert.ok(!result.findings[0].anchorReason.includes('exceeds .env'), 'the line count of a withheld file is not disclosed')
  assert.ok(!host.lastStreamText().includes('SECRET_ONE'), 'the sensitive file content was never sent')
}

console.log('orchestrator-mode review-quality integration tests passed')
