import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_PLAN_POLICY,
  DIRECT_HINT,
  PLAN_HINT,
  PLAN_POLICIES,
  PLAN_POLICY_THRESHOLDS,
  buildPlanPolicyHint,
  evaluatePlanPolicy,
  isWastedPlan,
  normalizePlanPolicy,
} from '../plan-policy.js'

const COMPLEX_NUMBERED = [
  '请帮我完成以下改造：',
  '1. 在 web/ 添加登录页',
  '2. 在 api/ 增加登录接口',
  '3. 更新 shared/ 的类型定义',
  '4. 补上对应测试',
].join('\n')

const COMPLEX_INLINE_ZH = '请在 web/ 实现登录页、在 api/ 实现登录接口、在 shared/ 实现会话类型，并补充测试。'
const COMPLEX_INLINE_EN = 'Please implement the login page in web/, add the auth endpoint in api/, and update the shared types in shared/.'
const COMPLEX_BULLETS_EN = [
  '- Add login page under web/',
  '- Add auth route under api/',
  '- Update shared types in shared/',
].join('\n')

// No action verbs, connectors, commas, question words or path-like refs: it
// only pads the message past the long-text threshold.
const FILLER = '背景信息来自上周的产品评审会议与会人员包括研发与运营代表会议记录已经归档在内部目录中相关上下文可以参考历史资料与往期经验'
const LONG_TWO_POINT_REQUEST = `在 web/ 添加按钮并在 api/ 添加接口。${FILLER.repeat(11)}`
const QA_ASSISTANT_TEXT = 'React 是一个用于构建用户界面的库，它通过组件模型组织视图。'
const EDIT_ASSISTANT_TEXT = '已修改 web/login.js：修复了空指针。'

test('exports the supported policies, default and frozen thresholds', () => {
  assert.deepEqual([...PLAN_POLICIES], ['auto', 'always', 'manual'])
  assert.equal(DEFAULT_PLAN_POLICY, 'auto')
  assert.ok(Object.isFrozen(PLAN_POLICIES))
  assert.ok(Object.isFrozen(PLAN_POLICY_THRESHOLDS))
  assert.equal(PLAN_POLICY_THRESHOLDS.clearRequirementPoints, 3)
  assert.equal(PLAN_POLICY_THRESHOLDS.clearModules, 2)
  assert.equal(PLAN_POLICY_THRESHOLDS.longTextChars, 600)
  assert.match(PLAN_HINT, /本轮建议先规划/)
  assert.match(PLAN_HINT, /orchestrator_plan/)
  assert.equal(DIRECT_HINT, '本轮可直接执行，无需 `orchestrator_plan`。')
  assert.notEqual(PLAN_HINT, DIRECT_HINT)
})

test('normalizePlanPolicy accepts only the exact three values', () => {
  for (const policy of ['auto', 'always', 'manual']) assert.equal(normalizePlanPolicy(policy), policy)
  for (const raw of ['AUTO', ' auto ', 'never', '', undefined, null, 0, 1, true, {}, ['auto']]) {
    assert.equal(normalizePlanPolicy(raw), undefined, `invalid policy: ${String(raw)}`)
  }
})

test('missing or invalid planPolicy falls back to auto', () => {
  for (const raw of [undefined, null, 'AUTO', 'bogus', 42, {}, []]) {
    const result = evaluatePlanPolicy({ planPolicy: raw, userText: COMPLEX_NUMBERED })
    assert.equal(result.mode, 'auto', `policy ${String(raw)} must fall back to auto`)
    assert.equal(result.shouldPlan, true)
    assert.equal(result.hint, PLAN_HINT)
  }
  assert.equal(evaluatePlanPolicy({ userText: COMPLEX_NUMBERED }).mode, 'auto')
})

test('auto: greetings, pure Q&A and bare questions never plan', () => {
  const inputs = [
    '你好',
    'hi',
    'Hello!',
    '   ',
    '',
    '请解释一下 web/ 和 api/ 的登录流程是什么？',
    'What does pathMatchesGlob do?',
    '为什么 web/login.js 报错？',
    '如何实现登录页、接口和类型定义？',
    '请详细说明 web/、api/ 和 shared/ 之间如何协作：登录流程是什么、会话如何校验、权限如何同步？',
    '请总结 web/ 和 api/ 的设计、实现、测试、部署方案',
  ]
  for (const userText of inputs) {
    const result = evaluatePlanPolicy({ userText })
    assert.equal(result.mode, 'auto')
    assert.equal(result.shouldPlan, false, `must not plan: ${JSON.stringify(userText)}`)
    assert.equal(result.hint, DIRECT_HINT)
    assert.ok(result.score >= 0)
  }
  const explanation = evaluatePlanPolicy({ userText: '请详细说明 web/、api/ 和 shared/ 之间如何协作：登录流程是什么、会话如何校验、权限如何同步？' })
  assert.equal(explanation.signals.informationalVerbs >= 1, true)
  assert.equal(explanation.signals.informationalQuestion, true, 'an informational request stays informational despite many module refs')
})

test('auto: an informational lead-in suppresses noun-verb planning unless it links to an edit', () => {
  const summary = evaluatePlanPolicy({ userText: '请总结 web/ 和 api/ 的设计、实现、测试、部署方案' })
  assert.equal(summary.shouldPlan, false)
  assert.equal(summary.hint, DIRECT_HINT)
  assert.equal(summary.signals.informationalQuestion, true)
  assert.equal(summary.signals.infoLead, true)
  assert.ok(summary.signals.actionVerbs >= 3, 'the noun list still shows up in the signals for tuning')
  assert.ok(summary.signals.requirementPoints >= 3)

  const mixed = evaluatePlanPolicy({ userText: '请总结 web/ 和 api/ 的现状，然后重构 shared/ 和 docs/ 的接口、迁移旧调用、补充测试用例' })
  assert.equal(mixed.signals.infoLead, false, 'then + edit verb turns the request into an action request')
  assert.equal(mixed.signals.informationalQuestion, false)
  assert.equal(mixed.shouldPlan, true)
  assert.equal(mixed.hint, PLAN_HINT)

  const explainAndFixShort = evaluatePlanPolicy({ userText: '请解释 config.js 并修复这个空指针' })
  assert.equal(explainAndFixShort.signals.informationalQuestion, false)
  assert.equal(explainAndFixShort.shouldPlan, false, 'one short fix still does not need a plan')
})

test('auto: a short single task with one module does not plan', () => {
  for (const userText of ['修复 web/login.js 的空指针', '在 web/ 添加一个按钮', 'Fix the crash in web/login.js']) {
    const result = evaluatePlanPolicy({ userText })
    assert.equal(result.shouldPlan, false, userText)
    assert.equal(result.hint, DIRECT_HINT)
    assert.ok(result.signals.requirementPoints < PLAN_POLICY_THRESHOLDS.clearRequirementPoints, userText)
  }
  const single = evaluatePlanPolicy({ userText: '修复 web/login.js 的空指针' })
  assert.deepEqual(single.signals.files, ['web/login.js'])
  assert.deepEqual(single.signals.modules, ['web'])
})

test('auto: a numbered request with 3+ requirement points across modules plans', () => {
  const result = evaluatePlanPolicy({ userText: COMPLEX_NUMBERED })
  assert.equal(result.mode, 'auto')
  assert.equal(result.shouldPlan, true)
  assert.equal(result.hint, PLAN_HINT)
  assert.ok(result.signals.requirementPoints >= 3)
  assert.equal(result.signals.numberedItems, 4)
  assert.ok(result.signals.moduleCount >= 2)
  assert.deepEqual(result.signals.modules, ['api', 'shared', 'web'])
  assert.equal(result.signals.informationalQuestion, false)
  assert.equal(result.signals.primaryGate, true)
  assert.ok(result.score >= PLAN_POLICY_THRESHOLDS.secondaryScore)
})

test('auto: inline multi-verb requests and bullet lists across modules plan', () => {
  for (const userText of [COMPLEX_INLINE_ZH, COMPLEX_INLINE_EN, COMPLEX_BULLETS_EN]) {
    const result = evaluatePlanPolicy({ userText })
    assert.equal(result.shouldPlan, true, userText)
    assert.equal(result.hint, PLAN_HINT, userText)
    assert.ok(result.signals.requirementPoints >= 3, `${userText} -> ${result.signals.requirementPoints}`)
    assert.ok(result.signals.moduleCount >= 2, userText)
  }
  const zh = evaluatePlanPolicy({ userText: COMPLEX_INLINE_ZH })
  assert.deepEqual(zh.signals.modules, ['api', 'shared', 'web'])
  const en = evaluatePlanPolicy({ userText: COMPLEX_INLINE_EN })
  assert.deepEqual(en.signals.modules, ['api', 'shared', 'web'])
  const bullets = evaluatePlanPolicy({ userText: COMPLEX_BULLETS_EN })
  assert.equal(bullets.signals.bulletItems, 3)
})

test('auto: nested/file paths are counted as modules', () => {
  const result = evaluatePlanPolicy({
    userText: [
      '1. 修改 packages/web/src/app.ts 的登录页',
      '2. 修改 packages/api/src/auth.ts 的会话校验',
      '3. 更新 packages/shared/src/types.ts 的类型定义',
    ].join('\n'),
  })
  assert.equal(result.shouldPlan, true)
  assert.deepEqual(result.signals.modules, ['packages/api', 'packages/shared', 'packages/web'])
  assert.deepEqual(result.signals.files, ['packages/api/src/auth.ts', 'packages/shared/src/types.ts', 'packages/web/src/app.ts'])
  // URLs are stripped before path extraction and never count as modules.
  const withUrl = evaluatePlanPolicy({ userText: '参考 https://example.com/docs/api 解释一下 web/ 的目录结构' })
  assert.deepEqual(withUrl.signals.modules, ['web'])
  assert.equal(withUrl.shouldPlan, false)
  // A URL glued to a Chinese comma must not swallow the following verb.
  const glued = evaluatePlanPolicy({ userText: '背景见 https://example.com/docs，请修复 web/login.js 的空指针' })
  assert.equal(glued.signals.actionVerbs >= 1, true)
  assert.ok(glued.signals.files.includes('web/login.js'))
})

test('auto: short two-point, two-module gray zone stays below the planning threshold', () => {
  const result = evaluatePlanPolicy({ userText: '在 web/ 添加按钮，并在 api/ 添加接口' })
  assert.equal(result.shouldPlan, false)
  assert.equal(result.hint, DIRECT_HINT)
  assert.equal(result.signals.requirementPoints, 2)
  assert.equal(result.signals.moduleCount, 2)
  assert.equal(result.signals.primaryGate, false)
  assert.ok(result.score < PLAN_POLICY_THRESHOLDS.secondaryScore)
})

test('auto: previous-turn Q&A is a negative signal for the long secondary gate only', () => {
  const fresh = evaluatePlanPolicy({ userText: LONG_TWO_POINT_REQUEST })
  assert.ok(fresh.signals.textLength >= PLAN_POLICY_THRESHOLDS.longTextChars, `length ${fresh.signals.textLength}`)
  assert.equal(fresh.signals.requirementPoints, 2)
  assert.equal(fresh.signals.moduleCount, 2)
  assert.equal(fresh.signals.primaryGate, false)
  assert.equal(fresh.signals.secondaryGate, true)
  assert.equal(fresh.shouldPlan, true, 'a long two-point cross-module request still plans by score')
  assert.equal(fresh.signals.previousTurnWasQa, false)
  assert.equal(fresh.signals.previousTurnWasQaSourced, 'default')

  const afterQa = evaluatePlanPolicy({ userText: LONG_TWO_POINT_REQUEST, previousTurnWasQa: true })
  assert.equal(afterQa.signals.previousTurnWasQa, true)
  assert.equal(afterQa.signals.previousTurnWasQaSourced, 'argument')
  assert.equal(afterQa.signals.secondaryGate, false)
  assert.equal(afterQa.shouldPlan, false)
  assert.equal(afterQa.hint, DIRECT_HINT)
  assert.equal(afterQa.score, fresh.score - 1)

  const inferredQa = evaluatePlanPolicy({ userText: LONG_TWO_POINT_REQUEST, previousAssistantText: QA_ASSISTANT_TEXT })
  assert.equal(inferredQa.signals.previousTurnWasQa, true)
  assert.equal(inferredQa.signals.previousTurnWasQaSourced, 'inferred')
  assert.equal(inferredQa.shouldPlan, false)

  const inferredEdit = evaluatePlanPolicy({ userText: LONG_TWO_POINT_REQUEST, previousAssistantText: EDIT_ASSISTANT_TEXT })
  assert.equal(inferredEdit.signals.previousTurnWasQa, false)
  assert.equal(inferredEdit.signals.previousTurnWasQaSourced, 'inferred')
  assert.equal(inferredEdit.shouldPlan, true)

  // An explicit boolean wins over the inferred text and can both enable and disable.
  const explicitFalse = evaluatePlanPolicy({
    userText: LONG_TWO_POINT_REQUEST,
    previousAssistantText: QA_ASSISTANT_TEXT,
    previousTurnWasQa: false,
  })
  assert.equal(explicitFalse.signals.previousTurnWasQa, false)
  assert.equal(explicitFalse.signals.previousTurnWasQaSourced, 'argument')
  assert.equal(explicitFalse.shouldPlan, true)
  const explicitTrue = evaluatePlanPolicy({
    userText: LONG_TWO_POINT_REQUEST,
    previousAssistantText: EDIT_ASSISTANT_TEXT,
    previousTurnWasQa: true,
  })
  assert.equal(explicitTrue.signals.previousTurnWasQa, true)
  assert.equal(explicitTrue.shouldPlan, false)
})

test('auto: the previous-turn Q&A nudge never cancels an unambiguous 3+ point cross-module request', () => {
  const result = evaluatePlanPolicy({ userText: COMPLEX_NUMBERED, previousTurnWasQa: true, previousAssistantText: EDIT_ASSISTANT_TEXT })
  assert.equal(result.shouldPlan, true)
  assert.equal(result.signals.primaryGate, true)
  assert.equal(result.signals.secondaryGate, false)
  assert.equal(result.signals.previousTurnWasQa, true)
  assert.equal(result.hint, PLAN_HINT)
})

test('always forces planning even for a greeting; the hint is the fixed plan sentence', () => {
  for (const userText of ['你好', '', '请解释一下 web/ 和 api/ 的流程是什么？']) {
    const result = evaluatePlanPolicy({ planPolicy: 'always', userText })
    assert.equal(result.mode, 'always')
    assert.equal(result.shouldPlan, true, userText)
    assert.equal(result.hint, PLAN_HINT)
    assert.equal(buildPlanPolicyHint(result), PLAN_HINT)
  }
  assert.equal(evaluatePlanPolicy({ planPolicy: 'always' }).shouldPlan, true)
})

test('manual never intervenes: no plan, empty hint, score still computed', () => {
  const result = evaluatePlanPolicy({ planPolicy: 'manual', userText: COMPLEX_NUMBERED })
  assert.equal(result.mode, 'manual')
  assert.equal(result.shouldPlan, false)
  assert.equal(result.hint, '')
  assert.equal(buildPlanPolicyHint(result), '')
  assert.equal(Number.isFinite(result.score), true)
  assert.equal(result.signals.primaryGate, true, 'signals still describe the message for metrics')
  for (const userText of ['你好', '', COMPLEX_INLINE_EN]) {
    const modeManual = evaluatePlanPolicy({ planPolicy: 'manual', userText })
    assert.equal(modeManual.hint, '')
    assert.equal(modeManual.shouldPlan, false)
  }
})

test('malformed or missing input never throws and returns the full result shape', () => {
  const inputs = [
    undefined,
    null,
    42,
    'hi',
    [],
    {},
    { userText: null },
    { userText: 123, planPolicy: {} },
    { userText: ['a', 'b'], planPolicy: 7, previousTurnWasQa: 'yes', previousAssistantText: 9 },
    { userText: '\u0000\r\n\t', previousTurnWasQa: null },
  ]
  for (const input of inputs) {
    const result = evaluatePlanPolicy(input)
    assert.ok(['auto', 'always', 'manual'].includes(result.mode))
    assert.equal(typeof result.shouldPlan, 'boolean')
    assert.equal(typeof result.hint, 'string')
    assert.equal(Number.isFinite(result.score), true)
    assert.ok(result.score >= 0)
    assert.equal(result.hint, buildPlanPolicyHint(result))
    const signals = result.signals
    assert.equal(typeof signals, 'object')
    assert.equal(Number.isFinite(signals.textLength), true)
    assert.ok(Array.isArray(signals.modules))
    assert.ok(Array.isArray(signals.files))
    assert.equal(typeof signals.requirementPoints, 'number')
    assert.equal(typeof signals.moduleCount, 'number')
    assert.equal(typeof signals.previousTurnWasQa, 'boolean')
    assert.equal(JSON.stringify(result).includes('"scoreParts":'), true)
  }
  const fallback = evaluatePlanPolicy({ planPolicy: 'nope', userText: '你好' })
  assert.equal(fallback.mode, 'auto')
  assert.equal(fallback.shouldPlan, false)
  assert.equal(fallback.hint, DIRECT_HINT)
})

test('buildPlanPolicyHint is pure and tolerant of partial results', () => {
  assert.equal(buildPlanPolicyHint({ mode: 'auto', shouldPlan: true }), PLAN_HINT)
  assert.equal(buildPlanPolicyHint({ mode: 'auto', shouldPlan: false }), DIRECT_HINT)
  assert.equal(buildPlanPolicyHint({ mode: 'always', shouldPlan: true }), PLAN_HINT)
  assert.equal(buildPlanPolicyHint({ mode: 'manual', shouldPlan: true }), '')
  assert.equal(buildPlanPolicyHint(undefined), DIRECT_HINT)
  assert.equal(buildPlanPolicyHint(null), DIRECT_HINT)
  assert.equal(buildPlanPolicyHint('not a result'), DIRECT_HINT)
  assert.equal(buildPlanPolicyHint(42), DIRECT_HINT)
})

test('the same input produces byte-identical results and hints never embed scores', () => {
  const first = evaluatePlanPolicy({ userText: COMPLEX_NUMBERED })
  const second = evaluatePlanPolicy({ userText: COMPLEX_NUMBERED })
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.deepEqual(first.signals.modules, [...first.signals.modules].sort())
  assert.deepEqual(first.signals.files, [...first.signals.files].sort())

  const otherComplex = evaluatePlanPolicy({ userText: COMPLEX_INLINE_EN })
  assert.equal(otherComplex.hint, first.hint, 'the hint is a fixed sentence, not the score')
  const direct = evaluatePlanPolicy({ userText: '你好' })
  const directOther = evaluatePlanPolicy({ userText: '请解释一下 web/ 和 api/ 的流程是什么？' })
  assert.equal(direct.hint, directOther.hint)

  const input = { userText: COMPLEX_NUMBERED, planPolicy: 'auto', previousTurnWasQa: false }
  const snapshot = JSON.stringify(input)
  evaluatePlanPolicy(input)
  assert.equal(JSON.stringify(input), snapshot, 'the input object is not mutated')
})

test('isWastedPlan counts only planned turns without any edit', () => {
  assert.equal(isWastedPlan({ planned: true, edited: false }), true)
  assert.equal(isWastedPlan({ planned: true, edited: 0 }), true)
  assert.equal(isWastedPlan({ planned: true }), true)
  assert.equal(isWastedPlan({ planned: true, edited: true }), false)
  assert.equal(isWastedPlan({ planned: true, edited: 2 }), false)
  assert.equal(isWastedPlan({ planned: false, edited: false }), false)
  assert.equal(isWastedPlan({ planned: 'true', edited: false }), false)
  assert.equal(isWastedPlan({}), false)
  assert.equal(isWastedPlan(), false)
  assert.equal(isWastedPlan(null), false)
  assert.equal(isWastedPlan('planned'), false)
})
