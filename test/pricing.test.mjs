import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_CURRENCY,
  PRICE_UNIT,
  computeCost,
  computeSavings,
  costBreakdown,
  formatCost,
  normalizePriceEntry,
  normalizePricing,
  normalizeUsageTokens,
  priceFromModelInfo,
  resolvePrice,
  summarizeCosts,
} from '../pricing.js'

function closeTo(actual, expected, message, tolerance = 1e-9) {
  assert.equal(typeof actual, 'number', `${message ?? ''} expected a number, got ${actual}`)
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message ?? 'value'}: ${actual} is not within ${tolerance} of ${expected}`,
  )
}

test('pricing constants use the per-million unit and USD default', () => {
  assert.equal(PRICE_UNIT, 1_000_000)
  assert.equal(DEFAULT_CURRENCY, 'USD')
})

test('normalizePriceEntry fills cache defaults and uppercases currency', () => {
  assert.deepEqual(normalizePriceEntry({ input: 3, output: 15 }), {
    input: 3,
    output: 15,
    cacheRead: 3,
    cacheWrite: 3,
    currency: 'USD',
  })
  assert.deepEqual(normalizePriceEntry({ input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25, currency: 'cny' }), {
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 1.25,
    currency: 'CNY',
  })
  // Zero is a valid (free) price.
  assert.deepEqual(normalizePriceEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'EUR' }), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    currency: 'EUR',
  })
  // Per-million aliases used by host metadata are accepted as well.
  assert.deepEqual(normalizePriceEntry({
    inputPerMillion: 2,
    outputPerMillion: 8,
    cacheReadPerMillion: 0.2,
    cacheWritePerMillion: 2,
    currencyCode: 'usd',
  }), {
    input: 2,
    output: 8,
    cacheRead: 0.2,
    cacheWrite: 2,
    currency: 'USD',
  })
})

test('normalizePriceEntry rejects invalid values without coercion', () => {
  const invalidInputs = [
    undefined,
    null,
    'USD',
    [],
    {},
    { input: 1 },
    { output: 1 },
    { input: -1, output: 1 },
    { input: 1, output: -0.1 },
    { input: 1, output: Infinity },
    { input: NaN, output: 1 },
    { input: '1', output: 2 },
    { input: 1, output: 2, cacheRead: -1 },
    { input: 1, output: 2, cacheWrite: '0.5' },
    { input: 1, output: 2, cacheRead: null },
    { input: 1, output: 2, currency: '' },
    { input: 1, output: 2, currency: '   ' },
    { input: 1, output: 2, currency: 123 },
    { input: 1, output: 2, currency: 'X'.repeat(13) },
  ]
  for (const raw of invalidInputs) {
    assert.equal(normalizePriceEntry(raw), undefined, `should reject ${JSON.stringify(raw)}`)
  }
})

test('normalizePricing validates every entry or rejects the whole map', () => {
  const raw = {
    'mock/top': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' },
    'mock/fast': { input: 0.25, output: 1.25, currency: 'usd' },
  }
  assert.deepEqual(normalizePricing(raw), {
    'mock/top': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' },
    'mock/fast': { input: 0.25, output: 1.25, cacheRead: 0.25, cacheWrite: 0.25, currency: 'USD' },
  })
  assert.deepEqual(normalizePricing({}), {})

  // One bad entry rejects the complete map: callers can reject the config
  // instead of silently dropping a model's price.
  assert.equal(normalizePricing({
    'mock/top': { input: 1, output: 2 },
    'mock/bad': { input: 1, output: -1 },
  }), undefined)

  for (const value of [undefined, null, [], 'pricing']) {
    assert.equal(normalizePricing(value), undefined)
  }
})

test('priceFromModelInfo reads common host metadata shapes', () => {
  const pricing = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' }
  assert.deepEqual(priceFromModelInfo({ id: 'top', pricing }), pricing)

  // Container precedence: pricing > price > cost > top-level aliases.
  assert.deepEqual(priceFromModelInfo({
    pricing: { input: 1, output: 2, currency: 'EUR' },
    price: { input: 9, output: 9 },
    cost: { input: 8, output: 8 },
    inputPerMillion: 7,
    outputPerMillion: 7,
    currency: 'USD',
  }), { input: 1, output: 2, cacheRead: 1, cacheWrite: 1, currency: 'EUR' })

  assert.deepEqual(priceFromModelInfo({ price: { input: 4, output: 8 } }), {
    input: 4,
    output: 8,
    cacheRead: 4,
    cacheWrite: 4,
    currency: 'USD',
  })
  assert.deepEqual(priceFromModelInfo({ cost: { input: 5, output: 10, currency: 'cny' } }), {
    input: 5,
    output: 10,
    cacheRead: 5,
    cacheWrite: 5,
    currency: 'CNY',
  })
  assert.deepEqual(priceFromModelInfo({
    inputPerMillion: 2,
    outputPerMillion: 6,
    cacheReadPerMillion: 0.2,
    cacheWritePerMillion: 2.5,
    currency: 'eur',
  }), {
    input: 2,
    output: 6,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    currency: 'EUR',
  })

  // Top-level currency is inherited when a nested container omits it.
  assert.deepEqual(priceFromModelInfo({ currency: 'cny', pricing: { input: 1, output: 2 } }), {
    input: 1,
    output: 2,
    cacheRead: 1,
    cacheWrite: 1,
    currency: 'CNY',
  })

  // An invalid higher-priority container falls through to the next valid one.
  assert.deepEqual(priceFromModelInfo({
    pricing: { input: 'nope', output: 2 },
    price: { input: 4, output: 8 },
  }), { input: 4, output: 8, cacheRead: 4, cacheWrite: 4, currency: 'USD' })

  assert.equal(priceFromModelInfo(undefined), undefined)
  assert.equal(priceFromModelInfo(null), undefined)
  assert.equal(priceFromModelInfo({ context: { contextWindow: 64000 } }), undefined)
  assert.equal(priceFromModelInfo({ cost: 0.5 }), undefined)

  // Bare root input/output numbers are not pricing metadata: they could be
  // limits or modalities. Only nested containers or explicit per-million root
  // aliases are interpreted as prices.
  assert.equal(priceFromModelInfo({ input: 128000, output: 4096 }), undefined)
})

test('resolvePrice prefers host price and falls back to provider/model config', () => {
  const pricing = {
    'mock/top': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' },
    'mock/fast': { input: 0.25, output: 1.25, currency: 'USD' },
  }
  const hostInfo = { pricing: { input: 1, output: 2, currency: 'EUR' } }

  assert.deepEqual(resolvePrice({ info: hostInfo, pricing, provider: 'mock', model: 'top' }), {
    input: 1,
    output: 2,
    cacheRead: 1,
    cacheWrite: 1,
    currency: 'EUR',
    source: 'host',
  })
  assert.deepEqual(resolvePrice({ info: { context: {} }, pricing, provider: 'mock', model: 'fast' }), {
    input: 0.25,
    output: 1.25,
    cacheRead: 0.25,
    cacheWrite: 0.25,
    currency: 'USD',
    source: 'config',
  })

  // An invalid host price is not a price; the config entry still applies.
  assert.deepEqual(resolvePrice({
    info: { price: { input: -1, output: 2 } },
    pricing,
    provider: 'mock',
    model: 'top',
  }), {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    currency: 'USD',
    source: 'config',
  })

  // Already-normalized pricing maps work too.
  assert.equal(resolvePrice({
    info: null,
    pricing: normalizePricing(pricing),
    provider: 'mock',
    model: 'fast',
  }).source, 'config')

  // Host metadata wins even when config has no matching route.
  assert.equal(resolvePrice({ info: hostInfo, pricing: {}, provider: 'other', model: 'x' }).source, 'host')

  assert.equal(resolvePrice({ pricing, provider: 'mock', model: 'missing' }), undefined)
  assert.equal(resolvePrice({ pricing, provider: 'mock' }), undefined)
  assert.equal(resolvePrice({
    pricing: { 'mock/top': { input: 1, output: -1 } },
    provider: 'mock',
    model: 'top',
  }), undefined)
  assert.equal(resolvePrice(), undefined)
})

test('costBreakdown prices seat usage without double-counting cached tokens', () => {
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' }
  // Seat/turn usage: inputTokens is the total prompt (includes cache read + write).
  const usage = {
    inputTokens: 1_200_000,
    outputTokens: 200_000,
    cachedTokens: 800_000,
    cacheWriteTokens: 100_000,
  }
  // uncached = 1.2M - 0.8M - 0.1M = 0.3M
  // 0.3M*3 + 0.8M*0.3 + 0.1M*3.75 + 0.2M*15 = 0.9 + 0.24 + 0.375 + 3 = 4.515
  const breakdown = costBreakdown(usage, price)
  assert.equal(breakdown.currency, 'USD')
  assert.equal(breakdown.inputTokens, 1_200_000)
  assert.equal(breakdown.outputTokens, 200_000)
  assert.equal(breakdown.cachedTokens, 800_000)
  assert.equal(breakdown.cacheWriteTokens, 100_000)
  assert.equal(breakdown.uncachedInputTokens, 300_000)
  closeTo(breakdown.amount, 4.515, 'seat usage cost')
  closeTo(computeCost(usage, price), 4.515, 'computeCost')

  // Missing cache rates fall back to the full input rate.
  const fallbackPrice = { input: 2, output: 10, currency: 'USD' }
  // uncached 0.6M*2 + cached 0.4M*2 + output 0.1M*10 = 1.2 + 0.8 + 1.0 = 3.0
  closeTo(computeCost({
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cachedTokens: 400_000,
  }, fallbackPrice), 3, 'cache defaults to input rate')

  assert.equal(computeCost(usage, undefined), undefined)
  assert.equal(computeCost(undefined, price), undefined)
})

test('costBreakdown accepts task/structured usage and both cache field spellings', () => {
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' }
  const seat = { inputTokens: 1_200_000, outputTokens: 200_000, cachedTokens: 800_000, cacheWriteTokens: 100_000 }
  // Structured/task usage: input is the uncached part.
  const task = { input: 300_000, output: 200_000, cached: 800_000, cacheWrite: 100_000 }

  assert.deepEqual(normalizeUsageTokens(seat), {
    input: 300_000,
    output: 200_000,
    cached: 800_000,
    cacheWrite: 100_000,
  })
  assert.deepEqual(normalizeUsageTokens(task), normalizeUsageTokens(seat))
  closeTo(costBreakdown(task, price).amount, 4.515, 'task usage cost')
  closeTo(costBreakdown(seat, price).amount, costBreakdown(task, price).amount, 'both shapes agree')

  // Structured usage with cacheReadTokens / cacheWriteTokens aliases.
  const structured = {
    input: 500_000,
    output: 100_000,
    cacheReadTokens: 300_000,
    cacheWriteTokens: 100_000,
  }
  const cheapCache = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2.5, currency: 'USD' }
  // 0.5M*2 + 0.3M*0.5 + 0.1M*2.5 + 0.1M*8 = 1 + 0.15 + 0.25 + 0.8 = 2.2
  assert.deepEqual(normalizeUsageTokens(structured), {
    input: 500_000,
    output: 100_000,
    cached: 300_000,
    cacheWrite: 100_000,
  })
  closeTo(computeCost(structured, cheapCache), 2.2, 'structured cacheReadTokens usage')

  // The shape returned by state.js emptyUsage() / the task ledger.
  const ledger = {
    calls: 3,
    plans: 1,
    decisions: 0,
    reviews: 2,
    input: 500_000,
    output: 100_000,
    cached: 300_000,
    cacheWrite: 100_000,
    cacheReported: true,
    thinking: 20,
    durationMs: 50,
    unavailable: 0,
    truncated: 0,
  }
  assert.deepEqual(normalizeUsageTokens(ledger), {
    input: 500_000,
    output: 100_000,
    cached: 300_000,
    cacheWrite: 100_000,
  })
  closeTo(computeCost(ledger, cheapCache), 2.2, 'task ledger usage')
})

test('costBreakdown handles zero, missing and inconsistent usage safely', () => {
  const price = { input: 2, output: 10, currency: 'USD' }
  assert.deepEqual(costBreakdown({ inputTokens: 0, outputTokens: 0 }, price), {
    amount: 0,
    currency: 'USD',
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    uncachedInputTokens: 0,
  })
  assert.equal(costBreakdown({}, price), undefined)
  assert.equal(costBreakdown(null, price), undefined)
  assert.equal(costBreakdown({ calls: 0 }, price), undefined)
  assert.equal(costBreakdown({ inputTokens: 100 }, { input: -1, output: 1 }), undefined)

  // Reported cache tokens larger than the total: uncached clamps to zero and
  // the amount is never negative.
  const inconsistent = costBreakdown(
    { inputTokens: 100, cachedTokens: 300, outputTokens: 10 },
    { input: 2, output: 10, cacheRead: 0.5, currency: 'USD' },
  )
  assert.equal(inconsistent.uncachedInputTokens, 0)
  assert.equal(inconsistent.cachedTokens, 300)
  assert.equal(inconsistent.inputTokens, 300)
  closeTo(inconsistent.amount, (300 * 0.5 + 10 * 10) / 1_000_000, 'inconsistent usage cost')
  assert.ok(inconsistent.amount >= 0)
})

test('summarizeCosts computes seat, task and counterfactual savings by hand', () => {
  const plannerPrice = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' }
  const executorPrice = { input: 0.25, output: 1.25, cacheRead: 0.025, cacheWrite: 0.25, currency: 'USD' }
  const plannerUsage = {
    inputTokens: 500_000,
    outputTokens: 100_000,
    cachedTokens: 200_000,
    cacheWriteTokens: 50_000,
  }
  const executorUsage = {
    inputTokens: 4_000_000,
    outputTokens: 1_000_000,
    cachedTokens: 3_000_000,
    cacheWriteTokens: 200_000,
  }
  const taskUsage = { input: 250_000, output: 100_000, cached: 200_000, cacheWrite: 50_000 }

  // planner: 0.25M*3 + 0.2M*0.3 + 0.05M*3.75 + 0.1M*15 = 2.4975
  // executor: 0.8M*0.25 + 3M*0.025 + 0.2M*0.25 + 1M*1.25 = 1.575
  // counterfactual executor at planner price:
  //   0.8M*3 + 3M*0.3 + 0.2M*3.75 + 1M*15 = 19.05
  // actual = 2.4975 + 1.575 = 4.0725
  // counterfactual total = 2.4975 + 19.05 = 21.5475
  // saved = 17.475; savingPercent = 17.475 / 21.5475 * 100 ≈ 81.0999%
  const summary = summarizeCosts({ plannerUsage, executorUsage, taskUsage, plannerPrice, executorPrice })

  closeTo(summary.planner.amount, 2.4975, 'planner amount')
  assert.equal(summary.planner.currency, 'USD')
  closeTo(summary.executor.amount, 1.575, 'executor amount')
  assert.equal(summary.executor.currency, 'USD')
  closeTo(summary.task.amount, 2.4975, 'task ledger uses planner price')
  assert.equal(summary.task.currency, 'USD')

  closeTo(summary.turn.actual, 4.0725, 'turn actual')
  closeTo(summary.turn.counterfactual, 21.5475, 'turn counterfactual')
  closeTo(summary.turn.saved, 17.475, 'turn saved')
  closeTo(summary.turn.savingPercent, (17.475 / 21.5475) * 100, 'turn savingPercent')
  assert.equal(summary.turn.currency, 'USD')

  // Error against the hand computation is far below the 1% acceptance bar.
  assert.ok(Math.abs(summary.turn.actual - 4.0725) / 4.0725 < 0.01)

  assert.equal(computeSavings, summarizeCosts)
  assert.deepEqual(
    computeSavings({ plannerUsage, executorUsage, taskUsage, plannerPrice, executorPrice }),
    summary,
  )
})

test('summarizeCosts refuses to guess prices or mix currencies', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 100_000 }
  const usd = { input: 3, output: 15, currency: 'USD' }
  const usdCheap = { input: 0.25, output: 1.25, currency: 'USD' }
  const cny = { input: 2, output: 10, currency: 'CNY' }

  // Missing executor price: planner/task costs survive, executor and turn do not.
  const noExecutorPrice = summarizeCosts({
    plannerUsage: usage,
    executorUsage: usage,
    taskUsage: usage,
    plannerPrice: usd,
    executorPrice: undefined,
  })
  assert.equal(noExecutorPrice.planner.currency, 'USD')
  assert.equal(noExecutorPrice.executor, undefined)
  assert.equal(noExecutorPrice.task.currency, 'USD')
  assert.equal(noExecutorPrice.turn, undefined)

  // Missing planner price: only the executor seat can be priced.
  const noPlannerPrice = summarizeCosts({
    plannerUsage: usage,
    executorUsage: usage,
    taskUsage: usage,
    plannerPrice: undefined,
    executorPrice: usdCheap,
  })
  assert.equal(noPlannerPrice.planner, undefined)
  assert.equal(noPlannerPrice.executor.currency, 'USD')
  assert.equal(noPlannerPrice.task, undefined)
  assert.equal(noPlannerPrice.turn, undefined)

  // Different currencies: seat and task costs remain, the comparison does not.
  const mixed = summarizeCosts({
    plannerUsage: usage,
    executorUsage: usage,
    taskUsage: usage,
    plannerPrice: usd,
    executorPrice: cny,
  })
  assert.equal(mixed.planner.currency, 'USD')
  assert.equal(mixed.executor.currency, 'CNY')
  assert.equal(mixed.task.currency, 'USD')
  assert.equal(mixed.turn, undefined)

  const missingUsage = summarizeCosts({ plannerUsage: usage, plannerPrice: usd, executorPrice: usdCheap })
  assert.equal(missingUsage.executor, undefined)
  assert.equal(missingUsage.turn, undefined)
  assert.equal(missingUsage.planner.currency, 'USD')

  const invalidPrice = summarizeCosts({
    plannerUsage: usage,
    executorUsage: usage,
    plannerPrice: { input: -1, output: 2 },
    executorPrice: usdCheap,
  })
  assert.equal(invalidPrice.planner, undefined)
  assert.equal(invalidPrice.turn, undefined)
  assert.equal(invalidPrice.executor.currency, 'USD')

  // An explicit taskPrice overrides the planner-price default for the ledger.
  const override = summarizeCosts({ taskUsage: usage, taskPrice: usdCheap })
  assert.equal(override.task.currency, 'USD')
  closeTo(override.task.amount, (1_000_000 * 0.25 + 100_000 * 1.25) / 1_000_000, 'explicit taskPrice')
})

test('summarizeCosts keeps zero-counterfactual and negative savings honest', () => {
  const zeroPrice = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'USD' }
  const zeroUsage = { inputTokens: 10_000, outputTokens: 1_000 }
  const zero = summarizeCosts({
    plannerUsage: zeroUsage,
    executorUsage: zeroUsage,
    plannerPrice: zeroPrice,
    executorPrice: zeroPrice,
  })
  assert.equal(zero.planner.amount, 0)
  assert.equal(zero.executor.amount, 0)
  assert.deepEqual(zero.turn, {
    actual: 0,
    counterfactual: 0,
    saved: 0,
    savingPercent: undefined,
    currency: 'USD',
  })

  // An executor that costs more than the planner produces negative savings.
  const usage = { inputTokens: 1_000_000, outputTokens: 0 }
  const plannerPrice = { input: 1, output: 1, currency: 'USD' }
  const pricierExecutor = { input: 10, output: 10, currency: 'USD' }
  const worse = summarizeCosts({ plannerUsage: usage, executorUsage: usage, plannerPrice, executorPrice: pricierExecutor })
  // planner = 1, executor actual = 10, counterfactual = planner 1 + executor at planner rate 1 = 2
  closeTo(worse.turn.actual, 11, 'negative-savings actual')
  closeTo(worse.turn.counterfactual, 2, 'negative-savings counterfactual')
  closeTo(worse.turn.saved, -9, 'negative-savings saved')
  closeTo(worse.turn.savingPercent, -450, 'negative-savings savingPercent')
})

test('formatCost is stable for USD, other currencies, small amounts and missing input', () => {
  assert.equal(formatCost(0.0123, 'USD'), '$0.0123')
  assert.equal(formatCost(0.0123, 'usd'), '$0.0123')
  assert.equal(formatCost(0.0123, 'CNY'), 'CNY 0.0123')
  assert.equal(formatCost(12.5, 'USD'), '$12.5000')
  assert.equal(formatCost(0, 'USD'), '$0.0000')
  // Small amounts keep enough decimals to stay meaningful (no exponents).
  assert.equal(formatCost(0.0001234, 'USD'), '$0.000123')
  assert.equal(formatCost(0.00001234, 'USD'), '$0.0000123')
  assert.equal(formatCost(-0.0123, 'USD'), '-$0.0123')
  assert.equal(formatCost(-0.0123, 'EUR'), '-EUR 0.0123')

  assert.equal(formatCost(undefined, 'USD'), undefined)
  assert.equal(formatCost(NaN, 'USD'), undefined)
  assert.equal(formatCost(Infinity, 'USD'), undefined)
  assert.equal(formatCost('0.01', 'USD'), undefined)
  assert.equal(formatCost(0.01, undefined), undefined)
  assert.equal(formatCost(0.01, ''), undefined)
  assert.equal(formatCost(0.01, 123), undefined)
})
