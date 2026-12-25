/*
 * Orchestrator mode — model pricing, cost estimates, and counterfactual savings.
 *
 * Prices are expressed in currency units per million tokens. This module is
 * pure: it never reads preferences or the network, so the host UI and the
 * client can share exactly the same arithmetic. Host model metadata wins over
 * the user's `pricing` map; a missing price stays `undefined` instead of being
 * guessed.
 *
 * Two usage shapes are understood:
 *   - seat / turn usage:
 *       { inputTokens, outputTokens, cachedTokens?, cacheWriteTokens? }
 *     where `inputTokens` is the *total* prompt input and already includes
 *     cache read and cache write tokens.
 *   - task / structured usage:
 *       { input, output, cached?, cacheWrite? }
 *     or { input, output, cacheReadTokens?, cacheWriteTokens? }, where `input`
 *     is the *uncached* input portion.
 *
 * Cached tokens are therefore charged once, at the cache rate: never again at
 * the full input rate.
 *
 * @module dsh-orchestrator-mode/pricing
 */

export const DEFAULT_CURRENCY = 'USD'
export const PRICE_UNIT = 1_000_000

const MAX_CURRENCY_LENGTH = 12

// Price aliases accepted from host model metadata and configuration entries.
// Bare `input` / `output` are canonical; the explicit PerMillion / Per1M forms
// cover the common metadata shapes without changing the unit (always /1M).
const INPUT_PRICE_KEYS = ['input', 'inputPerMillion', 'inputPer1M', 'inputPricePerMillion', 'input_per_million']
const OUTPUT_PRICE_KEYS = ['output', 'outputPerMillion', 'outputPer1M', 'outputPricePerMillion', 'output_per_million']
const CACHE_READ_PRICE_KEYS = ['cacheRead', 'cacheReadPerMillion', 'cacheReadPer1M', 'cacheReadPricePerMillion', 'cache_read_per_million']
const CACHE_WRITE_PRICE_KEYS = ['cacheWrite', 'cacheWritePerMillion', 'cacheWritePer1M', 'cacheWritePricePerMillion', 'cache_write_per_million']
const CURRENCY_KEYS = ['currency', 'currencyCode']
// Bare `input` / `output` at the metadata root can mean something unrelated to
// pricing (limits, modalities, …). Only explicit per-million aliases are read
// there; canonical `input` / `output` are accepted inside pricing/price/cost.
const ROOT_PRICE_KEYS = [
  'inputPerMillion', 'inputPer1M', 'inputPricePerMillion', 'input_per_million',
  'outputPerMillion', 'outputPer1M', 'outputPricePerMillion', 'output_per_million',
  'cacheReadPerMillion', 'cacheReadPer1M', 'cacheReadPricePerMillion', 'cache_read_per_million',
  'cacheWritePerMillion', 'cacheWritePer1M', 'cacheWritePricePerMillion', 'cache_write_per_million',
  ...CURRENCY_KEYS,
]

const INPUT_USAGE_KEYS = ['input']
const OUTPUT_USAGE_KEYS = ['outputTokens', 'output']
const CACHE_READ_USAGE_KEYS = ['cacheReadTokens', 'cachedTokens', 'cached', 'cacheRead']
const CACHE_WRITE_USAGE_KEYS = ['cacheWriteTokens', 'cacheWrite']
const USAGE_NUMBER_KEYS = [
  'inputTokens',
  'outputTokens',
  'input',
  'output',
  ...CACHE_READ_USAGE_KEYS,
  ...CACHE_WRITE_USAGE_KEYS,
]

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function nonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** First declared, non-undefined value among `keys`; `{ present: false }` if none. */
function firstField(object, keys) {
  for (const key of keys) {
    if (Object.hasOwn(object, key) && object[key] !== undefined) {
      return { present: true, value: object[key] }
    }
  }
  return { present: false, value: undefined }
}

function normalizeCurrency(value) {
  if (typeof value !== 'string') return undefined
  const currency = value.trim().toUpperCase()
  if (currency.length === 0 || currency.length > MAX_CURRENCY_LENGTH) return undefined
  return currency
}

/**
 * Validate and normalize one price entry.
 *
 * Returns `{ input, output, cacheRead, cacheWrite, currency }` (all prices per
 * million tokens) or `undefined` for an invalid entry. `currency` defaults to
 * `USD`; missing cache rates default to the full input rate. Any present but
 * invalid field invalidates the whole entry — values are never coerced or
 * guessed.
 */
export function normalizePriceEntry(raw) {
  if (!isPlainObject(raw)) return undefined

  const inputField = firstField(raw, INPUT_PRICE_KEYS)
  const outputField = firstField(raw, OUTPUT_PRICE_KEYS)
  if (!inputField.present || !outputField.present) return undefined
  const input = nonNegativeFinite(inputField.value)
  const output = nonNegativeFinite(outputField.value)
  if (input === undefined || output === undefined) return undefined

  const cacheReadField = firstField(raw, CACHE_READ_PRICE_KEYS)
  const cacheWriteField = firstField(raw, CACHE_WRITE_PRICE_KEYS)
  let cacheRead = input
  let cacheWrite = input
  if (cacheReadField.present) {
    cacheRead = nonNegativeFinite(cacheReadField.value)
    if (cacheRead === undefined) return undefined
  }
  if (cacheWriteField.present) {
    cacheWrite = nonNegativeFinite(cacheWriteField.value)
    if (cacheWrite === undefined) return undefined
  }

  const currencyField = firstField(raw, CURRENCY_KEYS)
  let currency = DEFAULT_CURRENCY
  if (currencyField.present) {
    currency = normalizeCurrency(currencyField.value)
    if (currency === undefined) return undefined
  }

  return { input, output, cacheRead, cacheWrite, currency }
}

/**
 * Validate and normalize a `pricing` map (`"<provider>/<model>"` → entry).
 *
 * An empty object is a valid (empty) map. If any entry is invalid the whole map
 * returns `undefined`, so a configuration layer can reject the complete value
 * instead of silently dropping one model's price.
 */
export function normalizePricing(raw) {
  if (!isPlainObject(raw)) return undefined
  const entries = []
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || key.trim().length === 0) return undefined
    const entry = normalizePriceEntry(value)
    if (entry === undefined) return undefined
    entries.push([key, entry])
  }
  return Object.fromEntries(entries)
}

/**
 * Extract a normalized price from host model metadata.
 *
 * Looks at `info.pricing`, then `info.price`, then `info.cost`, and finally the
 * metadata object itself (for flat `{ inputPerMillion, outputPerMillion,
 * currency }` shapes, where only explicit per-million keys are read). The first
 * container that yields a valid entry wins. A currency declared at the top
 * level is used when a nested container omits it.
 */
export function priceFromModelInfo(info) {
  if (!isPlainObject(info)) return undefined

  const rootCurrencyField = firstField(info, CURRENCY_KEYS)
  const rootCurrency = rootCurrencyField.present ? normalizeCurrency(rootCurrencyField.value) : undefined

  for (const container of [info.pricing, info.price, info.cost]) {
    if (!isPlainObject(container)) continue
    let candidate = container
    if (rootCurrency !== undefined) {
      const declaresCurrency = CURRENCY_KEYS.some(key => Object.hasOwn(container, key) && container[key] !== undefined)
      if (!declaresCurrency) candidate = { ...container, currency: rootCurrency }
    }
    const price = normalizePriceEntry(candidate)
    if (price !== undefined) return price
  }

  const rootCandidate = {}
  for (const key of ROOT_PRICE_KEYS) {
    if (Object.hasOwn(info, key) && info[key] !== undefined) rootCandidate[key] = info[key]
  }
  return normalizePriceEntry(rootCandidate)
}

/**
 * Resolve the effective price for one model route.
 *
 * Host metadata takes priority. Otherwise the config entry at
 * `"<provider>/<model>"` is used. Returns `{ ...price, source: 'host' | 'config' }`
 * or `undefined` when neither source has a valid price.
 */
export function resolvePrice({ info, pricing, provider, model } = {}) {
  const hostPrice = priceFromModelInfo(info)
  if (hostPrice !== undefined) return { ...hostPrice, source: 'host' }

  if (typeof provider !== 'string' || provider.trim().length === 0) return undefined
  if (typeof model !== 'string' || model.trim().length === 0) return undefined
  const normalized = normalizePricing(pricing)
  if (normalized === undefined) return undefined
  const key = `${provider}/${model}`
  if (!Object.hasOwn(normalized, key)) return undefined
  return { ...normalized[key], source: 'config' }
}

function usageField(usage, keys) {
  for (const key of keys) {
    if (!Object.hasOwn(usage, key)) continue
    const value = usage[key]
    if (value === undefined || value === null) continue
    return { present: true, value: nonNegativeFinite(value) ?? 0 }
  }
  return { present: false, value: 0 }
}

function hasNumericUsage(usage) {
  return USAGE_NUMBER_KEYS.some(key => Object.hasOwn(usage, key) && nonNegativeFinite(usage[key]) !== undefined)
}

/**
 * Convert either supported usage shape into `{ input, output, cached, cacheWrite }`
 * where `input` is the *uncached* input tokens (the shape the metrics history
 * stores). Returns `undefined` when the object carries no usable token number.
 *
 * This helper exists so callers can hand seat usage (`inputTokens` = total) to
 * metrics without accidentally counting cached tokens twice.
 */
export function normalizeUsageTokens(usage) {
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return undefined
  if (!hasNumericUsage(usage)) return undefined

  const output = usageField(usage, OUTPUT_USAGE_KEYS).value
  const cached = usageField(usage, CACHE_READ_USAGE_KEYS).value
  const cacheWrite = usageField(usage, CACHE_WRITE_USAGE_KEYS).value
  const totalInput = nonNegativeFinite(usage.inputTokens)

  if (totalInput !== undefined) {
    // Seat / turn usage: `inputTokens` already contains cache read + write, so
    // subtract them once to obtain the uncached portion (never below zero).
    const uncached = Math.max(0, totalInput - cached - cacheWrite)
    return { input: uncached, output, cached, cacheWrite }
  }

  // Task / structured usage: `input` is already the uncached portion.
  return { input: usageField(usage, INPUT_USAGE_KEYS).value, output, cached, cacheWrite }
}

/**
 * Price one usage object. Returns the breakdown and amount, or `undefined` when
 * the price or usage is unusable.
 *
 * `inputTokens` in the breakdown is the total prompt input (uncached + cached +
 * cache write); `uncachedInputTokens` is the portion charged at the full input
 * rate. Amount is not rounded; format it at the presentation layer.
 */
export function costBreakdown(usage, price) {
  const normalizedPrice = normalizePriceEntry(price)
  if (normalizedPrice === undefined) return undefined
  const tokens = normalizeUsageTokens(usage)
  if (tokens === undefined) return undefined

  const amount = (
    tokens.input * normalizedPrice.input
    + tokens.cached * normalizedPrice.cacheRead
    + tokens.cacheWrite * normalizedPrice.cacheWrite
    + tokens.output * normalizedPrice.output
  ) / PRICE_UNIT
  if (!Number.isFinite(amount)) return undefined

  return {
    amount,
    currency: normalizedPrice.currency,
    inputTokens: tokens.input + tokens.cached + tokens.cacheWrite,
    outputTokens: tokens.output,
    cachedTokens: tokens.cached,
    cacheWriteTokens: tokens.cacheWrite,
    uncachedInputTokens: tokens.input,
  }
}

/** Estimated cost as a number, or `undefined` when it cannot be computed. */
export function computeCost(usage, price) {
  return costBreakdown(usage, price)?.amount
}

/**
 * Summarize seat, task, and counterfactual ("if the executor also ran on the
 * planner model") costs.
 *
 * - `planner`: plannerUsage priced with plannerPrice
 * - `executor`: executorUsage priced with executorPrice
 * - `task`: taskUsage priced with plannerPrice (the task ledger is the
 *   Orchestrator's ledger); an explicit `taskPrice` may override that choice
 * - `turn`: actual = planner + executor; counterfactual = planner + executor
 *   usage re-priced with plannerPrice; saved = counterfactual - actual;
 *   savingPercent = saved / counterfactual * 100 (undefined when the
 *   counterfactual is zero). `turn` is undefined unless both seat costs exist
 *   and both prices share one currency.
 *
 * A seat or task cost that can be computed is still returned when `turn` is
 * unavailable. Negative `saved` / `savingPercent` values are meaningful (the
 * executor can be more expensive than the planner) and are not clamped.
 */
export function summarizeCosts({
  plannerUsage,
  executorUsage,
  taskUsage,
  plannerPrice,
  executorPrice,
  taskPrice,
} = {}) {
  const summarize = (usage, price) => {
    const breakdown = costBreakdown(usage, price)
    return breakdown === undefined ? undefined : { amount: breakdown.amount, currency: breakdown.currency }
  }

  const planner = summarize(plannerUsage, plannerPrice)
  const executor = summarize(executorUsage, executorPrice)
  const task = summarize(taskUsage, taskPrice ?? plannerPrice)

  let turn
  if (planner !== undefined && executor !== undefined && planner.currency === executor.currency) {
    const counterfactualExecutor = costBreakdown(executorUsage, plannerPrice)
    if (counterfactualExecutor !== undefined && counterfactualExecutor.currency === planner.currency) {
      const actual = planner.amount + executor.amount
      const counterfactual = planner.amount + counterfactualExecutor.amount
      const saved = counterfactual - actual
      const savingPercent = counterfactual > 0 ? (saved / counterfactual) * 100 : undefined
      turn = {
        actual,
        counterfactual,
        saved,
        savingPercent,
        currency: planner.currency,
      }
    }
  }

  return { planner, executor, task, turn }
}

export const computeSavings = summarizeCosts

function costDecimals(value) {
  if (value === 0) return 4
  // At least 4 decimals (e.g. $0.0123); smaller amounts get enough extra
  // decimals to keep roughly three significant digits without using exponents.
  return Math.min(12, Math.max(4, Math.ceil(-Math.log10(value)) + 2))
}

/**
 * Stable, human-readable cost string. USD uses `$`; other currencies use
 * `<CURRENCY> <amount>`. Returns `undefined` when amount or currency is missing
 * or invalid.
 */
export function formatCost(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return undefined
  const code = normalizeCurrency(currency)
  if (code === undefined) return undefined

  const magnitude = Math.abs(amount)
  const body = magnitude.toFixed(costDecimals(magnitude))
  const sign = amount < 0 ? '-' : ''
  return code === 'USD' ? `${sign}$${body}` : `${sign}${code} ${body}`
}
