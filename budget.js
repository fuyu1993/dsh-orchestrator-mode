/**
 * Pure, dependency-free Token / cost budget evaluation for one Orchestrator task.
 *
 * This module never reads files, never touches `state.js`, and never assumes a
 * usage shape: callers pass already-summed `tokensUsed` and `costUsed` numbers
 * (and optional limits) and get a plain result object back.
 *
 * Status thresholds (relative to each configured, non-negative limit):
 *   ratio < warnRatio                      -> 'ok'
 *   warnRatio <= ratio < 1                 -> 'warning'
 *   ratio >= 1                             -> 'exceeded'   (always wins)
 *
 * A limit of `0` is a configured limit (unlike `undefined` / `null`): with no
 * usage it is already at 100% (`ratio: 1`), with any usage it is exceeded
 * (`ratio: Infinity`). Negative, non-finite and non-number limits are treated
 * as not configured. Invalid usage numbers (negative / NaN / non-number) are
 * treated as `0`.
 *
 * Comparisons allow a tiny tolerance (1e-9) so decimal cost limits hit their
 * exact boundary (0.08 / 0.1 is 0.7999999999999999 in binary floating point).
 *
 * `downgrade` / `ask` / `stop` are true ONLY when `status === 'exceeded'` and
 * the normalized action matches, so `if (result.stop) ...` is safe to call
 * without checking `status` first. `nextAction` is likewise only set when the
 * budget is exceeded. `action` always carries the normalized configured action
 * (the default when input is invalid) for display / settings round-trips.
 */

export const BUDGET_ACTIONS = Object.freeze(['downgrade', 'ask', 'stop'])
export const DEFAULT_BUDGET_ACTION = 'downgrade'
export const DEFAULT_BUDGET_WARN_RATIO = 0.8

const BUDGET_ACTION_SET = new Set(BUDGET_ACTIONS)
const REACH_EPSILON = 1e-9

/** Return `raw` when it is a supported action, otherwise `undefined`. */
export function normalizeBudgetAction(raw) {
  return typeof raw === 'string' && BUDGET_ACTION_SET.has(raw) ? raw : undefined
}

/** Non-negative finite usage number, defaulting invalid input to 0. */
function usageNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** An active limit is any non-negative finite number (0 is active). */
function activeLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function usageRatio(used, limit) {
  if (limit === 0) return used > 0 ? Number.POSITIVE_INFINITY : 1
  return used / limit
}

/**
 * Evaluate `tokensUsed` / `costUsed` against optional `maxTokens` / `maxCost`.
 *
 * @param {object} [input]
 * @param {number} [input.tokensUsed]  Orchestrator tokens already spent this task/turn.
 * @param {number} [input.costUsed]    Estimated cost already spent (same currency as maxCost).
 * @param {number|null} [input.maxTokens] Optional token limit; undefined/null/negative/NaN = disabled.
 * @param {number|null} [input.maxCost]   Optional cost limit; undefined/null/negative/NaN = disabled.
 * @param {'downgrade'|'ask'|'stop'} [input.action] Action on exceeded; invalid -> default.
 * @param {number} [input.warnRatio] Warning threshold in (0, 1]; default 0.8.
 * @returns {{
 *   status: 'ok'|'warning'|'exceeded',
 *   action: 'downgrade'|'ask'|'stop',
 *   nextAction: 'downgrade'|'ask'|'stop'|undefined,
 *   downgrade: boolean, ask: boolean, stop: boolean,
 *   reason: 'tokens'|'cost'|undefined,
 *   ratio: number|undefined, used: number|undefined, limit: number|undefined,
 *   triggers: Array<{ kind: 'tokens'|'cost', ratio: number, used: number, limit: number, status: 'warning'|'exceeded' }>
 * }}
 *   `triggers` lists every limit that reached `warnRatio`, exceeded first and
 *   then by descending ratio (tokens before cost on ties). The top-level
 *   `reason` / `ratio` / `used` / `limit` describe `triggers[0]`, i.e. the
 *   primary trigger; they are `undefined` when nothing was reached.
 */
export function evaluateBudget(input = {}) {
  const options = input !== null && typeof input === 'object' ? input : {}
  const action = normalizeBudgetAction(options.action) ?? DEFAULT_BUDGET_ACTION
  const warnRatio = typeof options.warnRatio === 'number'
    && Number.isFinite(options.warnRatio)
    && options.warnRatio > 0
    && options.warnRatio <= 1
    ? options.warnRatio
    : DEFAULT_BUDGET_WARN_RATIO

  const tokensUsed = usageNumber(options.tokensUsed)
  const costUsed = usageNumber(options.costUsed)
  const triggers = []

  const check = (kind, used, limit) => {
    const max = activeLimit(limit)
    if (max === undefined) return
    const ratio = usageRatio(used, max)
    const status = ratio >= 1 - REACH_EPSILON
      ? 'exceeded'
      : ratio >= warnRatio - REACH_EPSILON
        ? 'warning'
        : undefined
    if (status === undefined) return
    triggers.push({ kind, ratio, used, limit: max, status })
  }

  check('tokens', tokensUsed, options.maxTokens)
  check('cost', costUsed, options.maxCost)

  triggers.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'exceeded' ? -1 : 1
    if (a.ratio !== b.ratio) return a.ratio > b.ratio ? -1 : 1
    return a.kind === 'tokens' ? -1 : 1
  })

  const exceeded = triggers.some(trigger => trigger.status === 'exceeded')
  const status = exceeded ? 'exceeded' : triggers.length > 0 ? 'warning' : 'ok'
  const primary = triggers[0]

  return {
    status,
    action,
    nextAction: exceeded ? action : undefined,
    downgrade: exceeded && action === 'downgrade',
    ask: exceeded && action === 'ask',
    stop: exceeded && action === 'stop',
    reason: primary?.kind,
    ratio: primary?.ratio,
    used: primary?.used,
    limit: primary?.limit,
    triggers,
  }
}

/**
 * Format a `used / limit` ratio (0.8, not 80) as a percentage string.
 * Floors to whole percent so a warning below 100% never displays as "100%".
 * Returns `undefined` for non-finite input (including an `Infinity` ratio).
 */
export function formatBudgetPercent(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return undefined
  return `${Math.floor(Math.max(0, ratio) * 100 + REACH_EPSILON)}%`
}
