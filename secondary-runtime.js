/*
 * Orchestrator mode — runtime glue for the optional secondary reviewer (#16).
 * The pure trigger/merge rules live in secondary-review.js; this helper builds
 * an independent prompt and folds a settled secondary verdict into the primary
 * parsed review before the quality merge/gate recomputation.
 */

import { parseReviewVerdict } from './review-verdict.js'
import { mergeReviewResults, secondaryReviewerSelection, shouldRunSecondaryReviewer } from './secondary-review.js'

export function planSecondaryReview(secondaryReviewer, reviewTier, budgetStatus) {
  if (!shouldRunSecondaryReviewer(secondaryReviewer, { reviewTier })) return undefined
  const selection = secondaryReviewerSelection(secondaryReviewer)
  if (selection === undefined) return undefined
  const review = { provider: selection.provider, model: selection.model }
  if (budgetStatus === 'exceeded') {
    return {
      selection,
      skipped: true,
      review: { ...review, skipped: true, reason: 'budget', findingCount: 0 },
      note: '副审已跳过：本回合预算不足。',
    }
  }
  return { selection, skipped: false, review }
}

export function startSecondaryReview({ plan, runOrchestrator, agent, buildMessage, sessionId, systemPrompt, signal, timeoutSeconds }) {
  if (plan === undefined || plan.skipped === true) return undefined
  try {
    return Promise.resolve(runOrchestrator({
      agent,
      selection: plan.selection,
      systemPrompt,
      messages: [buildMessage()],
      sessionId,
      kind: 'review',
      signal,
      timeoutSeconds,
      trackReviewUnavailable: false,
      skipBudgetGate: true,
    })).then(result => ({ ok: true, result }), error => ({ ok: false, error }))
  } catch (error) {
    return Promise.resolve({ ok: false, error })
  }
}

export async function settleSecondaryReview({ plan, pending, primary }) {
  if (plan === undefined) return { review: undefined, conflicts: [], note: undefined }
  let review = plan.review
  let note = plan.note
  let conflicts = []
  if (plan.skipped === true || pending === undefined) return { review, conflicts, note }
  let settled
  try {
    settled = await pending
  } catch {}
  const result = settled?.result
  if (settled?.ok !== true || result?.unavailable || result?.interrupted
    || typeof result?.text !== 'string' || result.text.trim().length === 0) {
    const reason = result?.unavailable ? 'unavailable' : result?.interrupted ? 'interrupted' : 'unavailable'
    review = { ...(review ?? {}), skipped: true, reason, findingCount: 0 }
    note = reason === 'interrupted' ? '副审被中断，已忽略副审结果。' : '副审不可用，已忽略副审结果。'
    return { review, conflicts, note }
  }
  const secondaryParsed = parseReviewVerdict(result.text)
  if (!secondaryParsed.ok) {
    return {
      review: { ...(review ?? {}), skipped: true, reason: 'parse_failed', findingCount: 0 },
      conflicts,
      note: '副审回复无法解析，已忽略副审结果。',
    }
  }
  const merged = mergeReviewResults({ primary, secondary: secondaryParsed })
  primary.verdict = merged.verdict
  primary.rawVerdict = merged.verdict
  primary.summary = merged.summary
  primary.findings = merged.findings
  primary.requirementChecks = merged.requirementChecks
  const secondaryChecks = Array.isArray(secondaryParsed.requirementChecks) ? secondaryParsed.requirementChecks : []
  if (secondaryChecks.length > 0) {
    const checks = new Map((Array.isArray(primary.requirementChecks) ? primary.requirementChecks : [])
      .map(check => [check?.requirement ?? '', check]))
    for (const check of secondaryChecks) {
      if (check !== null && typeof check === 'object' && check.status === 'missing') checks.set(check.requirement ?? '', check)
    }
    primary.requirementChecks = [...checks.values()]
  }
  conflicts = merged.conflicts
  review = {
    ...(review ?? {}),
    verdict: secondaryParsed.verdict,
    findingCount: Array.isArray(secondaryParsed.findings) ? secondaryParsed.findings.length : 0,
  }
  return { review, conflicts, note }
}
