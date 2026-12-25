/*
 * Orchestrator mode — runtime budget gate around one Orchestrator call.
 *
 * `budget.js` is pure arithmetic; this module supplies the per-turn usage and
 * cost estimate, chooses the cheaper route when the configured action is
 * `downgrade`, and formats the notices attached to tool results.
 */

import { cachedModelInfo } from './model-catalogue.js'
import { evaluateBudget, formatBudgetPercent } from './budget.js'
import { computeCost, resolvePrice } from './pricing.js'
import { getTurnPlannerUsage, routeLabel, totalInputTokens } from './state.js'

function tokensOf(usage) {
  return totalInputTokens(usage) + (Number.isFinite(usage?.output) ? usage.output : 0)
}

/**
 * Evaluate the budget before one call and choose the downgrade selection when
 * needed. Returns the evaluation plus the (possibly cheaper) selection.
 */
export async function prepareBudgetCall({ effective, limits, state, rootId, selection, llm }) {
  let price
  if (limits.maxCostPerTask !== undefined && limits.maxCostPerTask !== null
    && effective.selection !== undefined && effective.selection !== null) {
    try {
      const info = await cachedModelInfo(llm, effective.selection.provider, effective.selection.model)
      price = resolvePrice({
        info,
        pricing: effective.pricing,
        provider: effective.selection.provider,
        model: effective.selection.model,
      })
    } catch {}
  }
  const budgetInput = () => {
    const turnUsage = getTurnPlannerUsage(rootId, state.turnMarker)
    return {
      tokensUsed: tokensOf(turnUsage),
      costUsed: limits.maxCostPerTask === undefined || limits.maxCostPerTask === null
        ? undefined
        : computeCost(turnUsage, price),
      maxTokens: limits.maxTokensPerTask,
      maxCost: limits.maxCostPerTask,
      action: limits.budgetAction,
    }
  }
  const budget = evaluateBudget(budgetInput())
  let from
  let nextSelection = selection
  if (budget.downgrade) {
    // Budget pressure is the one moment a cheaper route overrides the model the
    // user picked for this role. The stored preference is left untouched.
    const cheaper = [effective.stallSelection, effective.fallbackSelection]
      .find(candidate => candidate !== undefined && candidate !== null
        && (candidate.provider !== selection.provider || candidate.model !== selection.model))
    if (cheaper !== undefined) {
      from = selection
      nextSelection = cheaper
    }
  }
  return { budget, selection: nextSelection, from, budgetInput }
}

export function budgetAskMessage(budget) {
  return `Orchestrator budget limit reached (${budget.reason === 'cost' ? 'maxCostPerTask' : 'maxTokensPerTask'}); increase the budget or change budgetAction to continue.`
}

export function budgetStopFields(budget) {
  return {
    budget,
    budgetNotice: '预算停止：已达到本回合预算上限，Orchestrator 调用已停止，质量闸门按 exhausted 放行。',
  }
}

/** Re-evaluate after the call and build the disclosure attached to its result. */
export function finishBudgetCall({ prep, selection, downgraded }) {
  const postBudget = evaluateBudget(prep.budgetInput())
  const bits = []
  if (downgraded) {
    bits.push(`预算降级：本回合预算已达上限，后续调用改用 ${routeLabel(selection.provider, selection.model)}。`)
  }
  if (postBudget.status === 'warning') {
    bits.push(`预算预警：本回合已使用 ${formatBudgetPercent(postBudget.ratio) ?? '?'} 的${postBudget.reason === 'cost' ? '成本' : 'Token'}预算。`)
  } else if (postBudget.status === 'exceeded' && !downgraded) {
    bits.push(`预算超限：本回合已超过${postBudget.reason === 'cost' ? '成本' : 'Token'}预算（${postBudget.action}）。`)
  }
  const budget = {
    ...postBudget,
    downgraded,
    ...(downgraded
      ? {
          from: { provider: prep.from.provider, model: prep.from.model },
          to: { provider: selection.provider, model: selection.model },
        }
      : {}),
  }
  return {
    budget,
    ...(bits.length === 0 ? {} : { budgetNotice: bits.join(' ') }),
  }
}
