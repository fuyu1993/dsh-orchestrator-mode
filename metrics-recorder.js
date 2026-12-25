/*
 * Orchestrator mode — one sanitized metrics row per finished turn.
 *
 * The metrics module owns the JSONL file and its whitelist; this helper only
 * gathers the runtime's per-turn numbers (planner usage from the structured
 * turn bucket, executor usage replayed from the session events) and the
 * optional cost estimate. It never stores prompts, diffs or findings.
 */

import { cachedModelInfo } from './model-catalogue.js'
import { appendMetric } from './metrics.js'
import { normalizeUsageTokens, resolvePrice, summarizeCosts } from './pricing.js'
import { getSessionOrchestration, getTurnPlannerUsage, readProfiles } from './state.js'
import { inspectSession, latestTurnWindow, readSessionEvents, turnUsage } from './ui-inspect.js'

function endpointsMatch(selection, endpoint) {
  return selection !== undefined && selection !== null
    && endpoint !== undefined && endpoint !== null
    && selection.provider === endpoint.provider
    && selection.model === endpoint.model
}

function presetIdFor(effective, executorSelection) {
  const profiles = readProfiles()
  const match = profiles.find(profile => (
    endpointsMatch(effective.selection, profile.orchestrator)
    && endpointsMatch(executorSelection, profile.executor)
  ))
  return match?.id
}

function normalizeTokenRole(usage) {
  if (usage === undefined || usage === null) return undefined
  return normalizeUsageTokens(usage)
}

async function priceFor(ctx, effective, selection) {
  if (selection === undefined || selection === null) return undefined
  let info
  try {
    info = await cachedModelInfo(ctx.get('llm'), selection.provider, selection.model)
  } catch {}
  return resolvePrice({
    info,
    pricing: effective.pricing,
    provider: selection.provider,
    model: selection.model,
  })
}

function disputeCounts(disputes) {
  if (!Array.isArray(disputes) || disputes.length === 0) return undefined
  const counts = { total: disputes.length, upheld: 0, withdrawn: 0 }
  for (const dispute of disputes) {
    const decision = typeof dispute?.decision === 'string' ? dispute.decision : ''
    if (decision === 'upheld') counts.upheld += 1
    else if (decision === 'withdrawn') counts.withdrawn += 1
  }
  return counts
}

/**
 * Record the current turn's metrics row if metrics are enabled and this turn
 * has not been recorded yet. Returns the written row, or undefined when
 * disabled / already recorded / not enough data.
 */
export async function recordTurnMetrics({ ctx, agent, effective, state, marker }) {
  if (effective?.metrics !== true) return undefined
  const turnKey = marker ?? state?.turnMarker
  if (turnKey === undefined || turnKey === null) return undefined
  if (state.metricsRecordedMarker === turnKey) return undefined

  const rootId = effective.rootId
  const plannerStructured = getTurnPlannerUsage(rootId, turnKey)
  let windowEvents = []
  try {
    windowEvents = latestTurnWindow(readSessionEvents(agent?.session)).events
  } catch {}
  const usage = turnUsage(windowEvents, plannerStructured)
  const plannerUsage = usage.planner
  const executorUsage = usage.executor
  let sessionModel
  try {
    sessionModel = inspectSession(agent?.session).sessionModel
  } catch {}
  const executorSelection = sessionModel ?? (effective.executorSelection === null ? undefined : effective.executorSelection)
  const reviewRounds = typeof state.reviewRoundsInTurn === 'number' ? state.reviewRoundsInTurn : 0
  const record = getSessionOrchestration(rootId)
  const latestReview = Array.isArray(record?.reviews) && record.reviews.length > 0
    ? record.reviews[record.reviews.length - 1]
    : undefined
  const verdict = reviewRounds > 0 && typeof latestReview?.verdict === 'string'
    ? latestReview.verdict
    : 'none'

  const tokens = {}
  const plannerTokens = normalizeTokenRole(plannerUsage)
  if (plannerTokens !== undefined) tokens.planner = plannerTokens
  const executorTokens = normalizeTokenRole(executorUsage)
  if (executorTokens !== undefined) tokens.executor = executorTokens

  let cost
  try {
    const plannerPrice = await priceFor(ctx, effective, effective.selection)
    const executorPrice = await priceFor(ctx, effective, executorSelection)
    if (plannerPrice !== undefined || executorPrice !== undefined) {
      const summary = summarizeCosts({
        plannerUsage,
        executorUsage,
        plannerPrice,
        executorPrice,
      })
      if (summary.turn !== undefined) {
        cost = {
          currency: summary.turn.currency,
          amount: summary.turn.actual,
          counterfactual: summary.turn.counterfactual,
          saved: summary.turn.saved,
          savingPercent: summary.turn.savingPercent,
        }
      }
    }
  } catch {}

  const presetId = presetIdFor(effective, executorSelection)
  const row = {
    at: Date.now(),
    ...(presetId === undefined ? {} : { presetId }),
    ...(effective.selection === undefined || effective.selection === null
      ? {}
      : { orchestrator: { provider: effective.selection.provider, model: effective.selection.model } }),
    ...(executorSelection === undefined || executorSelection === null
      ? {}
      : { executor: { provider: executorSelection.provider, model: executorSelection.model } }),
    reviewRounds,
    verdict,
    planWithoutEdit: state.planCalledInTurn === true && (state.mutationSeq ?? 0) === (state.planAtSeq ?? 0) ? 1 : 0,
    ...(Object.keys(tokens).length === 0 ? {} : { tokens }),
    ...(cost === undefined ? {} : { cost }),
    ...(reviewRounds > 0 ? (() => {
      const disputes = disputeCounts(latestReview?.disputes)
      return disputes === undefined ? {} : { disputes }
    })() : {}),
  }
  const written = appendMetric(row)
  if (written !== undefined) state.metricsRecordedMarker = turnKey
  return written
}
