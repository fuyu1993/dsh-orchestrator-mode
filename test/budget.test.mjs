import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  BUDGET_ACTIONS,
  DEFAULT_BUDGET_ACTION,
  DEFAULT_BUDGET_WARN_RATIO,
  evaluateBudget,
  formatBudgetPercent,
  normalizeBudgetAction,
} from '../budget.js'

test('exports the supported actions, default action and default warning ratio', () => {
  assert.deepEqual([...BUDGET_ACTIONS], ['downgrade', 'ask', 'stop'])
  assert.equal(DEFAULT_BUDGET_ACTION, 'downgrade')
  assert.equal(DEFAULT_BUDGET_WARN_RATIO, 0.8)
  assert.ok(Object.isFrozen(BUDGET_ACTIONS), 'the action list is frozen')
})

test('normalizeBudgetAction accepts only the three legal actions', () => {
  for (const action of ['downgrade', 'ask', 'stop']) {
    assert.equal(normalizeBudgetAction(action), action)
  }
  for (const raw of ['DOWNGRADE', 'restart', ' stop ', '', undefined, null, 0, 1, {}, ['ask'], 'warn']) {
    assert.equal(normalizeBudgetAction(raw), undefined, `invalid action: ${String(raw)}`)
  }
})

test('no limits configured is always ok, no matter how much was used', () => {
  for (const input of [undefined, {}, { tokensUsed: 9_999_999, costUsed: 1_000_000 }, { maxTokens: undefined, maxCost: null }]) {
    const result = evaluateBudget(input)
    assert.equal(result.status, 'ok')
    assert.equal(result.action, 'downgrade')
    assert.equal(result.nextAction, undefined)
    assert.equal(result.downgrade, false)
    assert.equal(result.ask, false)
    assert.equal(result.stop, false)
    assert.equal(result.reason, undefined)
    assert.equal(result.ratio, undefined)
    assert.equal(result.used, undefined)
    assert.equal(result.limit, undefined)
    assert.deepEqual(result.triggers, [])
  }
})

test('the configured action is reported on ok results but never actionable', () => {
  for (const action of ['downgrade', 'ask', 'stop']) {
    const result = evaluateBudget({ action, tokensUsed: 10, maxTokens: 100 })
    assert.equal(result.status, 'ok')
    assert.equal(result.action, action)
    assert.equal(result.nextAction, undefined)
    assert.equal(result.downgrade, false)
    assert.equal(result.ask, false)
    assert.equal(result.stop, false)
  }
})

test('below 80% is ok for tokens and cost', () => {
  const tokens = evaluateBudget({ tokensUsed: 79, maxTokens: 100 })
  assert.equal(tokens.status, 'ok')
  assert.equal(tokens.reason, undefined)
  assert.deepEqual(tokens.triggers, [])

  const cost = evaluateBudget({ costUsed: 0.79, maxCost: 1 })
  assert.equal(cost.status, 'ok')
  assert.equal(cost.reason, undefined)
  assert.deepEqual(cost.triggers, [])

  // Usage that is not a number (or is negative / non-finite) counts as zero.
  for (const tokensUsed of [undefined, null, NaN, -50, Infinity, '500']) {
    const result = evaluateBudget({ tokensUsed, maxTokens: 100 })
    assert.equal(result.status, 'ok', `tokensUsed=${String(tokensUsed)}`)
  }
})

test('exactly 80% is a warning with ratio, reason, used and limit', () => {
  const result = evaluateBudget({ tokensUsed: 80, maxTokens: 100 })
  assert.equal(result.status, 'warning')
  assert.equal(result.reason, 'tokens')
  assert.equal(result.ratio, 0.8)
  assert.equal(result.used, 80)
  assert.equal(result.limit, 100)
  assert.equal(result.action, 'downgrade')
  assert.equal(result.nextAction, undefined, 'a warning is not actionable yet')
  assert.equal(result.downgrade, false)
  assert.equal(result.ask, false)
  assert.equal(result.stop, false)
  assert.deepEqual(result.triggers, [
    { kind: 'tokens', ratio: 0.8, used: 80, limit: 100, status: 'warning' },
  ])
})

test('a configured non-default action stays non-actionable while only warning', () => {
  for (const action of ['downgrade', 'ask', 'stop']) {
    const result = evaluateBudget({ action, tokensUsed: 90, maxTokens: 100 })
    assert.equal(result.status, 'warning')
    assert.equal(result.action, action)
    assert.equal(result.downgrade, false)
    assert.equal(result.ask, false)
    assert.equal(result.stop, false)
    assert.equal(result.nextAction, undefined)
  }
})

test('decimal cost limits still hit the 80% boundary (floating-point tolerance)', () => {
  // 0.08 / 0.1 === 0.7999999999999999 in IEEE-754 arithmetic.
  const boundary = evaluateBudget({ costUsed: 0.08, maxCost: 0.1 })
  assert.equal(boundary.status, 'warning')
  assert.equal(boundary.reason, 'cost')

  const below = evaluateBudget({ costUsed: 0.0799, maxCost: 0.1 })
  assert.equal(below.status, 'ok')

  // Genuinely below the boundary stays a warning, not exceeded.
  const nearly = evaluateBudget({ tokensUsed: 999_999, maxTokens: 1_000_000 })
  assert.equal(nearly.status, 'warning')
})

test('exactly 100% is exceeded and honors the default downgrade action', () => {
  const result = evaluateBudget({ tokensUsed: 100, maxTokens: 100 })
  assert.equal(result.status, 'exceeded')
  assert.equal(result.reason, 'tokens')
  assert.equal(result.ratio, 1)
  assert.equal(result.used, 100)
  assert.equal(result.limit, 100)
  assert.equal(result.action, 'downgrade')
  assert.equal(result.nextAction, 'downgrade')
  assert.equal(result.downgrade, true)
  assert.equal(result.ask, false)
  assert.equal(result.stop, false)
  assert.deepEqual(result.triggers, [
    { kind: 'tokens', ratio: 1, used: 100, limit: 100, status: 'exceeded' },
  ])
})

test('usage above 100% reports the raw ratio', () => {
  const result = evaluateBudget({ tokensUsed: 150, maxTokens: 100 })
  assert.equal(result.status, 'exceeded')
  assert.equal(result.ratio, 1.5)
  assert.equal(result.downgrade, true)
})

test('each action maps to exactly one exposed boolean when exceeded', () => {
  const ask = evaluateBudget({ tokensUsed: 101, maxTokens: 100, action: 'ask' })
  assert.equal(ask.status, 'exceeded')
  assert.equal(ask.action, 'ask')
  assert.equal(ask.nextAction, 'ask')
  assert.equal(ask.downgrade, false)
  assert.equal(ask.ask, true)
  assert.equal(ask.stop, false)

  const stop = evaluateBudget({ costUsed: 2, maxCost: 1, action: 'stop' })
  assert.equal(stop.status, 'exceeded')
  assert.equal(stop.reason, 'cost')
  assert.equal(stop.action, 'stop')
  assert.equal(stop.nextAction, 'stop')
  assert.equal(stop.downgrade, false)
  assert.equal(stop.ask, false)
  assert.equal(stop.stop, true)
})

test('an invalid action falls back to downgrade even when exceeded', () => {
  for (const action of ['bogus', 'DOWNGRADE', '', null, undefined, 42]) {
    const result = evaluateBudget({ tokensUsed: 200, maxTokens: 100, action })
    assert.equal(result.status, 'exceeded')
    assert.equal(result.action, 'downgrade', `action=${String(action)}`)
    assert.equal(result.nextAction, 'downgrade')
    assert.equal(result.downgrade, true)
    assert.equal(result.ask, false)
    assert.equal(result.stop, false)
  }
})

test('cost limits trigger on their own at warning and exceeded', () => {
  const warning = evaluateBudget({ costUsed: 0.8, maxCost: 1, tokensUsed: 1, maxTokens: 10_000 })
  assert.equal(warning.status, 'warning')
  assert.equal(warning.reason, 'cost')
  assert.equal(warning.ratio, 0.8)
  assert.equal(warning.used, 0.8)
  assert.equal(warning.limit, 1)

  const exceeded = evaluateBudget({ costUsed: 1.25, maxCost: 1, tokensUsed: 1, maxTokens: 10_000 })
  assert.equal(exceeded.status, 'exceeded')
  assert.equal(exceeded.reason, 'cost')
  assert.equal(exceeded.ratio, 1.25)
  assert.equal(exceeded.downgrade, true)
})

test('only one configured limit is evaluated; the other usage number is ignored', () => {
  const tokensOnly = evaluateBudget({ tokensUsed: 50, maxTokens: 100, costUsed: 1_000_000 })
  assert.equal(tokensOnly.status, 'ok')
  assert.equal(tokensOnly.reason, undefined)

  const tokensOnlyExceeded = evaluateBudget({ tokensUsed: 100, maxTokens: 100, costUsed: 0 })
  assert.equal(tokensOnlyExceeded.status, 'exceeded')
  assert.equal(tokensOnlyExceeded.reason, 'tokens')

  const costOnly = evaluateBudget({ costUsed: 0.9, maxCost: 1, tokensUsed: 9_999_999 })
  assert.equal(costOnly.status, 'warning')
  assert.equal(costOnly.reason, 'cost')

  const costOnlyExceeded = evaluateBudget({ costUsed: 1, maxCost: 1, tokensUsed: 0 })
  assert.equal(costOnlyExceeded.status, 'exceeded')
  assert.equal(costOnlyExceeded.reason, 'cost')
})

test('exceeded wins over warning when both kinds trigger, and the primary trigger is the worse one', () => {
  const costExceeded = evaluateBudget({ tokensUsed: 85, maxTokens: 100, costUsed: 1.1, maxCost: 1 })
  assert.equal(costExceeded.status, 'exceeded')
  assert.equal(costExceeded.reason, 'cost')
  assert.equal(costExceeded.ratio, 1.1)
  assert.equal(costExceeded.used, 1.1)
  assert.equal(costExceeded.limit, 1)
  assert.equal(costExceeded.downgrade, true)
  assert.deepEqual(costExceeded.triggers.map(t => [t.kind, t.status]), [
    ['cost', 'exceeded'],
    ['tokens', 'warning'],
  ])

  const tokensExceeded = evaluateBudget({ tokensUsed: 120, maxTokens: 100, costUsed: 0.85, maxCost: 1 })
  assert.equal(tokensExceeded.status, 'exceeded')
  assert.equal(tokensExceeded.reason, 'tokens')
  assert.equal(tokensExceeded.ratio, 1.2)
  assert.deepEqual(tokensExceeded.triggers.map(t => [t.kind, t.status]), [
    ['tokens', 'exceeded'],
    ['cost', 'warning'],
  ])
})

test('when both limits exceed, the larger ratio is primary; both stay in triggers', () => {
  const costWorse = evaluateBudget({ tokensUsed: 120, maxTokens: 100, costUsed: 2.5, maxCost: 1 })
  assert.equal(costWorse.reason, 'cost')
  assert.equal(costWorse.ratio, 2.5)
  assert.deepEqual(costWorse.triggers.map(t => [t.kind, t.ratio]), [['cost', 2.5], ['tokens', 1.2]])

  const tokensWorse = evaluateBudget({ tokensUsed: 300, maxTokens: 100, costUsed: 1.2, maxCost: 1 })
  assert.equal(tokensWorse.reason, 'tokens')
  assert.equal(tokensWorse.ratio, 3)
  assert.deepEqual(tokensWorse.triggers.map(t => [t.kind, t.ratio]), [['tokens', 3], ['cost', 1.2]])
})

test('equal ratios put tokens first deterministically', () => {
  const warningTie = evaluateBudget({ tokensUsed: 80, maxTokens: 100, costUsed: 0.8, maxCost: 1 })
  assert.equal(warningTie.status, 'warning')
  assert.equal(warningTie.reason, 'tokens')
  assert.deepEqual(warningTie.triggers.map(t => t.kind), ['tokens', 'cost'])

  const exceededTie = evaluateBudget({ tokensUsed: 100, maxTokens: 100, costUsed: 1, maxCost: 1 })
  assert.equal(exceededTie.status, 'exceeded')
  assert.equal(exceededTie.reason, 'tokens')
  assert.deepEqual(exceededTie.triggers.map(t => [t.kind, t.status]), [
    ['tokens', 'exceeded'],
    ['cost', 'exceeded'],
  ])
})

test('a zero limit is configured: reached with zero usage, exceeded with any usage', () => {
  const zeroAtZero = evaluateBudget({ tokensUsed: 0, maxTokens: 0 })
  assert.equal(zeroAtZero.status, 'exceeded')
  assert.equal(zeroAtZero.reason, 'tokens')
  assert.equal(zeroAtZero.ratio, 1)
  assert.equal(zeroAtZero.used, 0)
  assert.equal(zeroAtZero.limit, 0)
  assert.equal(zeroAtZero.downgrade, true)

  const zeroWithUsage = evaluateBudget({ tokensUsed: 5, maxTokens: 0 })
  assert.equal(zeroWithUsage.status, 'exceeded')
  assert.equal(zeroWithUsage.ratio, Infinity)
  assert.equal(zeroWithUsage.used, 5)
  assert.equal(zeroWithUsage.limit, 0)
  assert.equal(zeroWithUsage.downgrade, true)

  const zeroCost = evaluateBudget({ costUsed: 0, maxCost: 0, action: 'ask' })
  assert.equal(zeroCost.status, 'exceeded')
  assert.equal(zeroCost.reason, 'cost')
  assert.equal(zeroCost.ask, true)

  const zeroTokensWithCostFine = evaluateBudget({ tokensUsed: 0, maxTokens: 0, costUsed: 0.1, maxCost: 1 })
  assert.equal(zeroTokensWithCostFine.status, 'exceeded')
  assert.equal(zeroTokensWithCostFine.reason, 'tokens')
})

test('negative, NaN, infinite and non-number limits are treated as not configured', () => {
  for (const limit of [-1, -0.01, NaN, Infinity, -Infinity, '100', {}, [], true]) {
    const tokens = evaluateBudget({ tokensUsed: 1_000_000, maxTokens: limit })
    assert.equal(tokens.status, 'ok', `maxTokens=${String(limit)}`)
    assert.deepEqual(tokens.triggers, [])

    const cost = evaluateBudget({ costUsed: 1_000_000, maxCost: limit })
    assert.equal(cost.status, 'ok', `maxCost=${String(limit)}`)
    assert.deepEqual(cost.triggers, [])
  }
})

test('invalid usage is zero, so only a zero limit can exceed without real usage', () => {
  const result = evaluateBudget({ tokensUsed: NaN, costUsed: 1.2, maxTokens: 100, maxCost: 1 })
  assert.equal(result.status, 'exceeded')
  assert.equal(result.reason, 'cost')
  assert.equal(result.triggers.length, 1)

  const zeroLimit = evaluateBudget({ tokensUsed: NaN, maxTokens: 0 })
  assert.equal(zeroLimit.status, 'exceeded')
  assert.equal(zeroLimit.ratio, 1)
})

test('warnRatio is configurable and invalid values fall back to 0.8', () => {
  const custom = evaluateBudget({ tokensUsed: 50, maxTokens: 100, warnRatio: 0.5 })
  assert.equal(custom.status, 'warning')
  assert.equal(custom.ratio, 0.5)

  const customBelow = evaluateBudget({ tokensUsed: 49, maxTokens: 100, warnRatio: 0.5 })
  assert.equal(customBelow.status, 'ok')

  for (const warnRatio of [NaN, 0, -0.5, 1.5, Infinity, '0.5']) {
    const result = evaluateBudget({ tokensUsed: 80, maxTokens: 100, warnRatio })
    assert.equal(result.status, 'warning', `warnRatio=${String(warnRatio)}`)
    const below = evaluateBudget({ tokensUsed: 79, maxTokens: 100, warnRatio })
    assert.equal(below.status, 'ok', `warnRatio=${String(warnRatio)}`)
  }

  // warnRatio 1 means there is no warning band: 99.9% is still ok.
  const one = evaluateBudget({ tokensUsed: 999, maxTokens: 1000, warnRatio: 1 })
  assert.equal(one.status, 'ok')
  const oneAtLimit = evaluateBudget({ tokensUsed: 1000, maxTokens: 1000, warnRatio: 1 })
  assert.equal(oneAtLimit.status, 'exceeded')
})

test('formatBudgetPercent formats ratios and floors so warnings never read 100%', () => {
  assert.equal(formatBudgetPercent(0.8), '80%')
  assert.equal(formatBudgetPercent(0.7999999999999999), '80%')
  assert.equal(formatBudgetPercent(0.799), '79%')
  assert.equal(formatBudgetPercent(0.29), '29%')
  assert.equal(formatBudgetPercent(0.996), '99%')
  assert.equal(formatBudgetPercent(1), '100%')
  assert.equal(formatBudgetPercent(1.234), '123%')
  assert.equal(formatBudgetPercent(0), '0%')
  assert.equal(formatBudgetPercent(-1), '0%')
  for (const invalid of [undefined, null, NaN, Infinity, -Infinity, '0.8']) {
    assert.equal(formatBudgetPercent(invalid), undefined, `ratio=${String(invalid)}`)
  }
})

test('evaluateBudget does not mutate its input', () => {
  const input = { tokensUsed: 85, maxTokens: 100, costUsed: 1.2, maxCost: 1, action: 'stop' }
  const copy = { ...input }
  const result = evaluateBudget(input)
  assert.deepEqual(input, copy)
  assert.notEqual(result.triggers, input.triggers)
  assert.equal(result.stop, true)
  assert.equal(result.nextAction, 'stop')
})
