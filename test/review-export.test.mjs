import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  DEFAULT_EXPORT_TEMPLATE,
  EXPORT_TEMPLATES,
  INTERNAL_EXPORT_FIELDS,
  MAX_EXPORT_CHARS,
  assertExportContent,
  exportContentError,
  normalizeExportTemplate,
  renderReviewExport,
  safeReviewExportPath,
  validateExportContent,
  writeReviewExport,
} from '../review-export.js'

const FIXED_NOW = Date.UTC(2026, 11, 25, 7, 5) // 2026-12-25 07:05 UTC
const FIXED_STAMP = '20261225-0705'
const FILE_NAME_RE = /^\d{8}-\d{4}-[A-Za-z0-9_-]{1,8}\.md$/
const RELATIVE_PATH_RE = /^\.dsh\/reviews\/\d{8}-\d{4}-[A-Za-z0-9_-]{1,8}\.md$/

function mentionsField(text, field) {
  return new RegExp(`(?<![A-Za-z0-9_$])${field}(?![A-Za-z0-9_$])`).test(text)
}

function tempRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-review-export-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function fullSnapshot() {
  return {
    sessionId: 'session-abc123456',
    active: true,
    turn: 2,
    plan: { text: '实施计划：\n1. 新增导出模块\n2. 补充单测' },
    decisions: [
      { kind: 'decision', step: 1, question: '是否落盘？', text: '是的，放在 .dsh/reviews 下' },
      { kind: 'stall', step: 2, text: '继续执行' },
    ],
    todos: [
      { content: '编写导出模块', status: 'completed' },
      { content: '补充单测', status: 'in_progress' },
      { content: '更新文档', status: 'pending' },
    ],
    review: {
      verdict: 'pass_with_notes',
      summary: '实现完整，仅剩两个小问题。',
      round: 2,
      reviewTier: 'deep',
      provider: 'acme',
      model: 'planner-pro',
      requirementChecks: [
        { requirement: '支持三种导出模板', status: 'satisfied', evidence: 'review-export.js 单测覆盖' },
        { requirement: '保存路径不能越界', status: 'satisfied', evidence: 'safeReviewExportPath' },
        { requirement: '补充性能测试', status: 'missing', evidence: '尚未提供压测结果' },
        { requirement: 'README 增加示例', status: 'partial', evidence: '目前只有一处标题' },
      ],
      planChecks: [
        { step: 'S1', status: 'done', note: '模块完成' },
        { step: 'S2', status: 'deviated', note: '合并到单测' },
      ],
      findings: [
        { severity: 'major', file: 'docs/a.md', line: 3, problem: '文档缺少示例', fix: '补一段示例' },
        { severity: 'minor', file: 'src/a.js', line: 10, problem: '命名可以更清晰', fix: '重命名变量', status: 'new', roundsOpen: 1 },
        { severity: 'nit', file: 'src/a.js', problem: '注释多了一个空格', status: 'persisting', roundsOpen: 2 },
        { severity: 'minor', file: 'src/b.js', line: 4, problem: '已经修掉的小问题', status: 'resolved' },
        { severity: 'minor', file: 'src/c.js', problem: '已撤回的问题', status: 'withdrawn' },
      ],
      resolvedFindings: [
        { severity: 'minor', file: 'src/d.js', problem: '已解决历史项', status: 'resolved', resolvedRound: 1 },
      ],
    },
    usage: {
      planner: { calls: 3, inputTokens: 1200, outputTokens: 300, cacheHitRate: 50 },
      executor: { calls: 4, inputTokens: 5000, outputTokens: 700 },
    },
    taskUsage: { calls: 3, input: 1200, output: 300, cached: 600, cacheWrite: 0, cacheReported: true },
    costs: { planner: 0.12, executor: 0.03, total: 0.15 },
    // Internal state that must never be emitted, even though it lives on the
    // object handed to the renderer.
    replayState: 'REPLAY_STATE_SENTINEL',
    reviewEpoch: 17,
    reviewThread: { id: 'REVIEW_THREAD_SENTINEL' },
    reviewRouteKey: 'REVIEW_ROUTE_KEY_SENTINEL',
    reviewReqSig: 'REVIEW_REQ_SIG_SENTINEL',
    turnBaseHead: { sha: 'TURN_BASE_HEAD_SENTINEL' },
    mutationSeq: 42,
    forSession: 'FOR_SESSION_SENTINEL',
    liveness: { live: true, secret: 'LIVENESS_SENTINEL' },
    live: { status: 'running', secret: 'LIVE_SENTINEL' },
    internalExtra: { nested: 'NESTED_SECRET_SENTINEL' },
  }
}

// ---------------------------------------------------------------------------
// Template normalization
// ---------------------------------------------------------------------------

test('EXPORT_TEMPLATES lists the three templates and normalizeExportTemplate only accepts them', () => {
  assert.deepEqual([...EXPORT_TEMPLATES], ['summary', 'pr', 'trailer'])
  assert.equal(DEFAULT_EXPORT_TEMPLATE, 'summary')
  assert.ok(Object.isFrozen(EXPORT_TEMPLATES))

  assert.equal(normalizeExportTemplate('summary'), 'summary')
  assert.equal(normalizeExportTemplate('pr'), 'pr')
  assert.equal(normalizeExportTemplate('trailer'), 'trailer')
  assert.equal(normalizeExportTemplate(' PR '), 'pr')
  assert.equal(normalizeExportTemplate('Summary'), 'summary')
  for (const raw of ['pdf', 'pr-description', '提交尾注', '', '   ', undefined, null, 0, {}, ['pr']]) {
    assert.equal(normalizeExportTemplate(raw), undefined, `invalid template: ${String(raw)}`)
  }
})

test('renderReviewExport defaults an omitted template to summary and rejects an unknown one', () => {
  const snapshot = { plan: { text: 'Ship it' } }
  const omitted = renderReviewExport(undefined, snapshot)
  assert.equal(omitted, renderReviewExport('summary', snapshot))
  assert.equal(renderReviewExport(null, snapshot), omitted)
  assert.match(omitted, /^## Orchestrator round summary/)

  for (const template of ['pdf', '', 'PR description', 42, {}]) {
    assert.throws(() => renderReviewExport(template, snapshot), TypeError, `template=${String(template)}`)
  }
})

// ---------------------------------------------------------------------------
// summary template: equivalent Markdown to the existing "round summary"
// ---------------------------------------------------------------------------

test('summary template mirrors client buildRoundSummary line by line', () => {
  const snapshot = {
    plan: { text: 'Ship the exporter' },
    decisions: [
      { step: 2, question: 'Which format?', text: 'Markdown' },
      { kind: 'stall', text: 'Continue' },
      { text: '' },
    ],
    review: {
      verdict: 'pass',
      reviewTier: 'standard',
      summary: 'All good.',
      planChecks: [{ step: 'S1', status: 'done', note: 'ok' }],
      requirements: { total: 3, satisfied: 2, issues: [{ requirement: 'docs', status: 'partial' }] },
      findings: [{ severity: 'minor', file: 'a.js', line: 7, problem: 'typo', fix: 'rename' }],
      resolvedFindings: [{ status: 'resolved', file: 'b.js', line: 2, problem: 'old' }],
    },
    usage: {
      planner: { calls: 2, inputTokens: 100, outputTokens: 20, cacheHitRate: 80 },
      executor: { calls: 5, inputTokens: 2000, outputTokens: 300 },
    },
  }
  const expected = [
    '## Orchestrator round summary',
    '',
    '### Plan',
    'Ship the exporter',
    '',
    '### Decisions',
    '- [Decision #2] Which format? -> Markdown',
    '- [Stall check] Continue',
    '',
    '### Review',
    'Verdict: PASS',
    'Review tier: standard',
    'All good.',
    '',
    'Plan checks:',
    '- S1: done — ok',
    'Requirements: 2/3',
    '',
    'Findings:',
    '- [minor] a.js:7 typo -> Fix: rename',
    '',
    'Resolved findings:',
    '- [resolved] b.js:2 old',
    '',
    '### Usage',
    '- Planner: 2 calls · 100 in / 20 out · 80% cache',
    '- Executor: 5 calls · 2000 in / 300 out',
  ].join('\n')
  const output = renderReviewExport('summary', snapshot)
  assert.equal(output, expected)
  assert.equal(output.endsWith('\n'), false)
  assert.equal(validateExportContent(output), true)
})

test('summary template renders plan, decisions, review details and usage from a full snapshot', () => {
  const output = renderReviewExport('summary', fullSnapshot())
  assert.match(output, /^## Orchestrator round summary\n/)
  for (const heading of ['### Plan', '### Decisions', '### Review', '### Usage']) {
    assert.ok(output.includes(heading), `summary has ${heading}`)
  }
  assert.ok(output.includes('实施计划：'))
  assert.ok(output.includes('- [Decision #1] 是否落盘？ -> 是的，放在 .dsh/reviews 下'))
  assert.ok(output.includes('- [Stall check #2] 继续执行'))
  assert.ok(output.includes('Verdict: PASS_WITH_NOTES'))
  assert.ok(output.includes('Review tier: deep'))
  assert.ok(output.includes('实现完整，仅剩两个小问题。'))
  assert.ok(output.includes('- S1: done — 模块完成'))
  assert.ok(output.includes('Requirements: 2/4'))
  assert.ok(output.includes('- [major] docs/a.md:3 文档缺少示例 -> Fix: 补一段示例'))
  assert.ok(output.includes('- [minor] src/a.js:10 命名可以更清晰 -> Fix: 重命名变量'))
  assert.ok(output.includes('- [resolved] src/d.js 已解决历史项'))
  assert.ok(output.includes('- Planner: 3 calls · 1200 in / 300 out · 50% cache'))
  assert.ok(output.includes('- Executor: 4 calls · 5000 in / 700 out'))
  assert.equal(validateExportContent(output), true)
})

test('summary template handles missing fields without throwing', () => {
  for (const snapshot of [undefined, null, 'not a snapshot', 42, []]) {
    const output = renderReviewExport('summary', snapshot)
    assert.equal(validateExportContent(output), true)
    assert.ok(output.includes('### Plan'))
    assert.ok(output.includes('(none)'))
    assert.ok(output.includes('### Decisions'))
    assert.ok(output.includes('(no review yet)'))
    assert.ok(!output.includes('### Usage'))
  }

  const partial = renderReviewExport('summary', {
    plan: { text: '' },
    decisions: [null, 7, { text: '' }, 'plain decision'],
    review: {
      findings: [null, 9, 'legacy finding', { problem: 'no severity', file: 'x.js' }],
      resolvedFindings: [null, 'legacy resolved', { problem: 'old' }],
      planChecks: [null, 'oops'],
    },
    usage: { planner: null, executor: { calls: 1 } },
  })
  assert.equal(validateExportContent(partial), true)
  assert.ok(partial.includes('- [Decision] plain decision'))
  assert.ok(partial.includes('Verdict: UNKNOWN'))
  assert.ok(partial.includes('- [major] legacy finding'))
  assert.ok(partial.includes('- [major] x.js no severity'))
  assert.ok(partial.includes('- [resolved] old'))
  assert.ok(partial.includes('- [resolved] legacy resolved'))
  assert.ok(partial.includes('- Executor: 1 calls · 0 in / 0 out'))
})

// ---------------------------------------------------------------------------
// pr template
// ---------------------------------------------------------------------------

test('pr template has the four required sections in order', () => {
  const output = renderReviewExport('pr', fullSnapshot())
  const headings = ['## 变更概述', '## 需求核对', '## 审查结论', '## 剩余 minor 项']
  let previous = -1
  for (const heading of headings) {
    const index = output.indexOf(heading)
    assert.notEqual(index, -1, `missing heading ${heading}`)
    assert.ok(index > previous, `${heading} is in order`)
    previous = index
  }
  // Exactly the four top-level sections.
  const topLevel = output.split('\n').filter(line => line.startsWith('## '))
  assert.deepEqual(topLevel, headings)
  assert.equal(validateExportContent(output), true)
})

test('pr overview includes the plan and todo checklist', () => {
  const output = renderReviewExport('pr', fullSnapshot())
  const overview = output.slice(output.indexOf('## 变更概述'), output.indexOf('## 需求核对'))
  assert.ok(overview.includes('实施计划：'))
  assert.ok(overview.includes('1. 新增导出模块'))
  assert.ok(overview.includes('### 任务清单'))
  assert.ok(overview.includes('- [x] 编写导出模块'))
  assert.ok(overview.includes('- [ ] 补充单测（进行中）'))
  assert.ok(overview.includes('- [ ] 更新文档'))
})

test('pr requirements section lists satisfied and unsatisfied requirementChecks', () => {
  const output = renderReviewExport('pr', fullSnapshot())
  const section = output.slice(output.indexOf('## 需求核对'), output.indexOf('## 审查结论'))
  assert.ok(section.includes('共 4 项需求：满足 2 项，未满足 2 项。'))
  assert.ok(section.includes('| 需求 | 状态 | 证据 |'))
  assert.ok(section.includes('| 支持三种导出模板 | 满足 | review-export.js 单测覆盖 |'))
  assert.ok(section.includes('| 保存路径不能越界 | 满足 | safeReviewExportPath |'))
  assert.ok(section.includes('| 补充性能测试 | 未满足 | 尚未提供压测结果 |'))
  assert.ok(section.includes('| README 增加示例 | 部分满足 | 目前只有一处标题 |'))
  assert.ok(section.includes('未满足项：'))
  assert.ok(section.includes('- [未满足] 补充性能测试 — 尚未提供压测结果'))
  assert.ok(section.includes('- [部分满足] README 增加示例 — 目前只有一处标题'))
})

test('pr requirements section falls back to the compact requirements summary', () => {
  const snapshot = {
    review: {
      verdict: 'pass_with_notes',
      requirements: {
        total: 3,
        satisfied: 2,
        issues: [{ requirement: '补充压测', status: 'missing', evidence: '没有压测报告' }],
      },
    },
  }
  const output = renderReviewExport('pr', snapshot)
  const section = output.slice(output.indexOf('## 需求核对'), output.indexOf('## 审查结论'))
  assert.ok(section.includes('共 3 项需求：满足 2 项，未满足 1 项。'))
  assert.ok(section.includes('- [未满足] 补充压测 — 没有压测报告'))
  assert.ok(!section.includes('| 需求 | 状态 | 证据 |'), 'compact data has no table of satisfied texts')
  assert.equal(validateExportContent(output), true)

  // Compact data with nothing left unsatisfied says so explicitly.
  const clean = renderReviewExport('pr', {
    review: { verdict: 'pass', requirements: { total: 2, satisfied: 2, issues: [] } },
  })
  assert.ok(clean.includes('没有未满足的需求项。'))

  // review.requirements as an array and top-level requirementChecks both work.
  const fromArray = renderReviewExport('pr', {
    requirements: [{ requirement: 'A', status: 'satisfied' }, { requirement: 'B', status: 'missing' }],
    review: { verdict: 'fail' },
  })
  assert.ok(fromArray.includes('| A | 满足 | — |'))
  assert.ok(fromArray.includes('| B | 未满足 | — |'))

  const fromTopLevelChecks = renderReviewExport('pr', {
    requirementChecks: [{ requirement: '顶层需求', status: 'satisfied' }],
    review: { verdict: 'pass' },
  })
  assert.ok(fromTopLevelChecks.includes('| 顶层需求 | 满足 | — |'))

  // A missing requirement block is explained, not omitted.
  const missing = renderReviewExport('pr', { review: { verdict: 'pass' } })
  assert.ok(missing.includes('（未提供需求核对结果）'))
})

test('pr review section includes verdict, summary, findings and plan checks', () => {
  const output = renderReviewExport('pr', fullSnapshot())
  const section = output.slice(output.indexOf('## 审查结论'), output.indexOf('## 剩余 minor 项'))
  assert.ok(section.includes('- 结论：通过，有备注（pass_with_notes）'))
  assert.ok(section.includes('- 轮次：2'))
  assert.ok(section.includes('- 审查档位：deep'))
  assert.ok(section.includes('实现完整，仅剩两个小问题。'))
  assert.ok(section.includes('### 审查发现'))
  assert.ok(section.includes('- [major] docs/a.md:3 文档缺少示例；修复建议：补一段示例'))
  assert.ok(section.includes('- [minor] src/a.js:10 命名可以更清晰；修复建议：重命名变量'))
  assert.ok(section.includes('- [nit] src/a.js 注释多了一个空格'))
  assert.ok(section.includes('### 计划核对'))
  assert.ok(section.includes('- S1: done — 模块完成'))
  assert.ok(section.includes('- S2: deviated — 合并到单测'))

  const verdicts = {
    pass: '通过（pass）',
    pass_with_notes: '通过，有备注（pass_with_notes）',
    fail: '未通过（fail）',
  }
  for (const [verdict, label] of Object.entries(verdicts)) {
    assert.ok(renderReviewExport('pr', { review: { verdict } }).includes(`- 结论：${label}`), verdict)
  }
  const withoutReview = renderReviewExport('pr', {})
  assert.ok(withoutReview.includes('（尚未提供审查结论）'))
  assert.ok(!withoutReview.includes('### 审查发现'))
  const withoutFindings = renderReviewExport('pr', { review: { verdict: 'pass' } })
  assert.ok(withoutFindings.includes('无审查发现。'))
})

test('pr remaining minor section only lists unresolved minor/nit findings', () => {
  const output = renderReviewExport('pr', fullSnapshot())
  const minorSection = output.slice(output.indexOf('## 剩余 minor 项'))
  assert.ok(minorSection.includes('- [minor] src/a.js:10 命名可以更清晰；修复建议：重命名变量'))
  assert.ok(minorSection.includes('- [nit] src/a.js 注释多了一个空格'))
  assert.ok(!minorSection.includes('文档缺少示例'), 'major finding is not listed as minor')
  assert.ok(!minorSection.includes('已经修掉的小问题'), 'resolved minor is excluded')
  assert.ok(!minorSection.includes('已撤回的问题'), 'withdrawn minor is excluded')
  assert.equal(minorSection.split('\n').filter(line => line.startsWith('- ')).length, 2)

  const noMinor = renderReviewExport('pr', {
    review: {
      verdict: 'fail',
      findings: [
        { severity: 'major', problem: 'blocking issue' },
        { severity: 'minor', problem: 'fixed', status: 'resolved' },
        { severity: 'nit', problem: 'removed', status: 'withdrawn' },
        { severity: 'minor', problem: 'flagged resolved', resolved: true },
      ],
    },
  })
  const tail = noMinor.slice(noMinor.indexOf('## 剩余 minor 项'))
  assert.ok(tail.includes('无剩余 minor / nit 项。'))
  assert.ok(!tail.includes('blocking issue'))
  assert.ok(!tail.includes('- [minor]'))
})

// ---------------------------------------------------------------------------
// trailer template
// ---------------------------------------------------------------------------

test('trailer template carries Reviewed-by plus verdict, round, tier and requirements', () => {
  const output = renderReviewExport('trailer', fullSnapshot())
  assert.equal(output, [
    'Reviewed-by: Orchestrator acme/planner-pro',
    'Orchestrator-Verdict: pass_with_notes',
    'Orchestrator-Round: 2',
    'Orchestrator-Tier: deep',
    'Orchestrator-Requirements: 2/4',
  ].join('\n'))
  assert.equal(validateExportContent(output), true)
})

test('trailer route falls back to the planner seat, then unknown/unknown', () => {
  const fromSeat = renderReviewExport('trailer', {
    review: { verdict: 'pass', round: 1 },
    seats: [
      { role: 'executor', provider: 'exec', model: 'fast-model' },
      { role: 'planner', provider: 'planner-provider', model: 'planner-model' },
    ],
  })
  assert.ok(fromSeat.includes('Reviewed-by: Orchestrator planner-provider/planner-model'))
  assert.ok(fromSeat.includes('Orchestrator-Verdict: pass'))
  assert.ok(fromSeat.includes('Orchestrator-Round: 1'))
  assert.ok(!fromSeat.includes('Orchestrator-Tier:'))
  assert.ok(!fromSeat.includes('Orchestrator-Requirements:'))

  const fromRoute = renderReviewExport('trailer', {
    review: { verdict: 'fail', route: { provider: 'route-provider', model: 'route-model' } },
  })
  assert.ok(fromRoute.includes('Reviewed-by: Orchestrator route-provider/route-model'))

  const unknownRoute = renderReviewExport('trailer', { review: { verdict: 'fail', provider: 'only-provider' } })
  assert.ok(unknownRoute.includes('Reviewed-by: Orchestrator only-provider/unknown'))

  const noRoute = renderReviewExport('trailer', { review: { verdict: 'unknown' } })
  assert.equal(noRoute, ['Reviewed-by: Orchestrator unknown/unknown', 'Orchestrator-Verdict: unknown'].join('\n'))

  const noVerdict = renderReviewExport('trailer', { review: {} })
  assert.ok(noVerdict.includes('Orchestrator-Verdict: unknown'))
})

test('trailer without a review never claims Reviewed-by and says unreviewed', () => {
  for (const snapshot of [{}, undefined, null, { plan: { text: 'work' } }, { review: null }, { review: 'oops' }]) {
    const output = renderReviewExport('trailer', snapshot)
    assert.equal(output, 'Orchestrator-Verdict: unreviewed')
    assert.equal(validateExportContent(output), true)
  }
})

// ---------------------------------------------------------------------------
// Internal-field exclusion
// ---------------------------------------------------------------------------

test('no template emits any internal field name or sentinel value from the snapshot', () => {
  const snapshot = fullSnapshot()
  for (const template of EXPORT_TEMPLATES) {
    const output = renderReviewExport(template, snapshot)
    assert.equal(validateExportContent(output), true, `${template} output passes validation`)
    for (const field of INTERNAL_EXPORT_FIELDS) {
      assert.equal(mentionsField(output, field), false, `${template} output does not mention internal field ${field}`)
    }
    for (const sentinel of [
      'REPLAY_STATE_SENTINEL', 'REVIEW_THREAD_SENTINEL', 'REVIEW_ROUTE_KEY_SENTINEL',
      'REVIEW_REQ_SIG_SENTINEL', 'TURN_BASE_HEAD_SENTINEL', 'FOR_SESSION_SENTINEL',
      'LIVENESS_SENTINEL', 'LIVE_SENTINEL', 'NESTED_SECRET_SENTINEL', 'running',
    ]) {
      assert.ok(!output.includes(sentinel), `${template} output does not contain ${sentinel}`)
    }
  }
})

test('internal field names inside public text fields are redacted so render output stays valid', () => {
  const snapshot = {
    plan: { text: 'Explain replayState and reviewEpoch and live handling.' },
    decisions: [{ question: 'What is liveness?', text: 'A field called reviewThread.' }],
    review: {
      verdict: 'pass',
      summary: 'Uses forSession and reviewReqSig internally.',
      findings: [{ severity: 'minor', file: 'turnBaseHead.js', line: 1, problem: 'mutationSeq leaks?', fix: 'hide it' }],
      requirementChecks: [{ requirement: 'No replayState output', status: 'missing', evidence: 'live' }],
    },
  }
  for (const template of ['summary', 'pr']) {
    const output = renderReviewExport(template, snapshot)
    assert.equal(validateExportContent(output), true, `${template} output is valid`)
    for (const field of INTERNAL_EXPORT_FIELDS) {
      assert.equal(mentionsField(output, field), false, `${template} output has no ${field}`)
    }
    assert.ok(output.includes('[redacted]'), `${template} output marks redacted text`)
  }
  // The trailer only picks its own fields, so these texts never reach it.
  assert.equal(validateExportContent(renderReviewExport('trailer', snapshot)), true)
})

// ---------------------------------------------------------------------------
// validateExportContent / exportContentError
// ---------------------------------------------------------------------------

test('validateExportContent accepts non-empty strings up to the length limit', () => {
  assert.equal(validateExportContent('# Review\n\nAll good.'), true)
  assert.equal(validateExportContent('a'), true)
  assert.equal(validateExportContent('a'.repeat(MAX_EXPORT_CHARS)), true, 'exactly at the limit is accepted')
  assert.equal(validateExportContent('中'.repeat(MAX_EXPORT_CHARS)), true)
  assert.equal(validateExportContent('deliver alive lively dance'), true, 'ordinary words containing "live" are fine')
  assert.equal(validateExportContent('replayStates forSessions'), true, 'only whole field tokens are rejected')
})

test('validateExportContent rejects non-strings, empty strings and over-long content', () => {
  for (const content of [undefined, null, 0, 42, true, {}, [], () => {}]) {
    assert.equal(validateExportContent(content), false, `non-string: ${String(content)}`)
  }
  for (const content of ['', ' ', '\n', ' \t\r\n ']) {
    assert.equal(validateExportContent(content), false, `empty: ${JSON.stringify(content)}`)
  }
  assert.equal(validateExportContent('a'.repeat(MAX_EXPORT_CHARS + 1)), false)
  assert.equal(validateExportContent('😀'.repeat(MAX_EXPORT_CHARS / 2 + 1)), false, 'length counts UTF-16 code units')
})

test('validateExportContent rejects every internal field name as a token', () => {
  for (const field of INTERNAL_EXPORT_FIELDS) {
    for (const content of [field, `{"${field}": 1}`, `value = data.${field};`, `before ${field} after`, `## ${field}`]) {
      assert.equal(validateExportContent(content), false, `should reject ${field} in ${JSON.stringify(content)}`)
    }
  }
  // Case-sensitive, token-based matching.
  assert.equal(validateExportContent('ReplayState was mentioned in prose'), true)
  assert.equal(validateExportContent('a lively delivery'), true)
})

test('exportContentError explains the failure and assertExportContent throws', () => {
  assert.equal(exportContentError('ok content'), undefined)
  assert.match(exportContentError(42), /string/i)
  assert.match(exportContentError(''), /empty/i)
  assert.match(exportContentError('a'.repeat(MAX_EXPORT_CHARS + 1)), /too long/i)
  assert.match(exportContentError('text with replayState inside'), /replayState/)

  assert.equal(assertExportContent('ok content'), 'ok content')
  assert.throws(() => assertExportContent('text with reviewEpoch inside'), (error) => {
    assert.equal(error.code, 'INVALID_EXPORT_CONTENT')
    assert.match(error.message, /reviewEpoch/)
    return true
  })
})

// ---------------------------------------------------------------------------
// Renderer robustness and size limit
// ---------------------------------------------------------------------------

test('every template renders a partial/malformed snapshot without throwing and passes validation', () => {
  const snapshots = [
    {},
    { plan: null, decisions: 'not-an-array', todos: { a: 1 }, review: null, usage: 'nope', taskUsage: null, costs: 5 },
    {
      plan: { text: 42 },
      decisions: [null, { question: 1, text: 2 }],
      todos: [null, 'x', { content: '', status: 'completed' }, { content: 'ok', status: 'weird' }],
      review: {
        verdict: null,
        summary: 42,
        findings: 'not-an-array',
        requirementChecks: 'not-an-array',
        requirements: { total: 'two', satisfied: NaN, issues: [null, 'plain issue', { requirement: 5 }] },
        planChecks: 'not-an-array',
        round: 'two',
        reviewTier: 5,
      },
      usage: { planner: 'bad', executor: null },
    },
  ]
  for (const snapshot of snapshots) {
    for (const template of EXPORT_TEMPLATES) {
      const output = renderReviewExport(template, snapshot)
      assert.equal(typeof output, 'string')
      assert.equal(validateExportContent(output), true, `${template} output valid for ${JSON.stringify(snapshot).slice(0, 60)}`)
    }
  }
  const weird = renderReviewExport('pr', snapshots[2])
  assert.ok(weird.includes('- [ ] ok'))
  assert.ok(weird.includes('- [未知] plain issue'))
  assert.ok(weird.includes('- 结论：未知'))
})

test('over-long render output is truncated to the validator limit and still validates', () => {
  const plan = 'A'.repeat(MAX_EXPORT_CHARS + 5000)
  for (const template of ['summary', 'pr']) {
    const output = renderReviewExport(template, { plan: { text: plan }, review: { verdict: 'pass' } })
    assert.ok(output.length <= MAX_EXPORT_CHARS, `${template} output fits: ${output.length}`)
    assert.ok(output.includes('(truncated)'))
    assert.equal(validateExportContent(output), true)
  }
})

// ---------------------------------------------------------------------------
// safeReviewExportPath
// ---------------------------------------------------------------------------

test('safeReviewExportPath builds a UTC timestamped path under .dsh/reviews', () => {
  const root = path.join(os.tmpdir(), 'dsh-repo-root')
  const result = safeReviewExportPath({ root, sessionId: 'abcdefgh-extra-chars', now: FIXED_NOW })
  assert.deepEqual(result, {
    path: path.join(root, '.dsh', 'reviews', `${FIXED_STAMP}-abcdefgh.md`),
    relativePath: `.dsh/reviews/${FIXED_STAMP}-abcdefgh.md`,
  })
  assert.match(result.relativePath, RELATIVE_PATH_RE)
  assert.match(path.basename(result.path), FILE_NAME_RE)

  // Date and millisecond inputs are equivalent.
  assert.deepEqual(safeReviewExportPath({ root, sessionId: 'abcdefgh-extra-chars', now: new Date(FIXED_NOW) }), result)

  // UTC is used regardless of the host time zone: midnight UTC stays 0000.
  const midnight = safeReviewExportPath({ root, sessionId: 'abcdefgh', now: Date.UTC(2026, 0, 1, 0, 0) })
  assert.equal(path.basename(midnight.path), '20260101-0000-abcdefgh.md')
  const late = safeReviewExportPath({ root, sessionId: 'abcdefgh', now: Date.UTC(2026, 6, 4, 23, 59) })
  assert.equal(path.basename(late.path), '20260704-2359-abcdefgh.md')

  // No filesystem writes happen while resolving the path.
  assert.equal(existsSync(path.join(root, '.dsh')), false)
})

test('safeReviewExportPath uses only the first 8 safe sessionId characters', () => {
  const root = path.join(os.tmpdir(), 'dsh-repo-root')
  const long = safeReviewExportPath({ root, sessionId: '0123456789abcdef', now: FIXED_NOW })
  assert.equal(long.relativePath, `.dsh/reviews/${FIXED_STAMP}-01234567.md`)
  const short = safeReviewExportPath({ root, sessionId: 'abc', now: FIXED_NOW })
  assert.equal(short.relativePath, `.dsh/reviews/${FIXED_STAMP}-abc.md`)
  const unsafe = safeReviewExportPath({ root, sessionId: 'a.b/c d', now: FIXED_NOW })
  assert.equal(unsafe.relativePath, `.dsh/reviews/${FIXED_STAMP}-a_b_c_d.md`)
})

test('safeReviewExportPath cannot be escaped with traversal or absolute sessionIds', () => {
  const root = path.join(os.tmpdir(), 'dsh-repo-root')
  const resolvedRoot = path.resolve(root)
  const reviewsDir = path.join(resolvedRoot, '.dsh', 'reviews')
  const hostile = [
    '../../etc/passwd',
    '..\\..\\Windows\\System32\\evil',
    '/etc/passwd',
    'C:\\Temp\\evil',
    'a/b/c',
    '../..',
    '....//....//outside',
    'sess/../../outside',
    '\0evil',
    '💥/../x',
    '.',
    '..',
  ]
  for (const sessionId of hostile) {
    const result = safeReviewExportPath({ root, sessionId, now: FIXED_NOW })
    assert.match(result.relativePath, RELATIVE_PATH_RE, `safe relative path for ${JSON.stringify(sessionId)}`)
    assert.equal(path.dirname(result.path), reviewsDir, `stays in .dsh/reviews for ${JSON.stringify(sessionId)}`)
    assert.match(path.basename(result.path), FILE_NAME_RE)
    assert.ok(!result.relativePath.split('/').includes('..'))
    assert.ok(!result.path.includes('\0'))
    assert.ok(!path.relative(resolvedRoot, result.path).startsWith('..'))
  }
})

test('safeReviewExportPath rejects empty ids, empty roots and invalid dates', () => {
  const root = path.join(os.tmpdir(), 'dsh-repo-root')
  for (const sessionId of ['', '   ', '\t\n', undefined, null, 42, {}, []]) {
    assert.throws(() => safeReviewExportPath({ root, sessionId, now: FIXED_NOW }), TypeError, `sessionId=${String(sessionId)}`)
  }
  for (const badRoot of ['', '   ', undefined, null, 42, {}, [], 'bad\0root']) {
    assert.throws(() => safeReviewExportPath({ root: badRoot, sessionId: 'abc', now: FIXED_NOW }), TypeError, `root=${String(badRoot)}`)
  }
  for (const now of [NaN, Infinity, -Infinity, '2026-12-25', new Date('not-a-date'), {}, true]) {
    assert.throws(() => safeReviewExportPath({ root, sessionId: 'abc', now }), TypeError, `now=${String(now)}`)
  }
  assert.throws(() => safeReviewExportPath(undefined), TypeError)
  assert.throws(() => safeReviewExportPath(null), TypeError)

  // A relative root resolves against process.cwd(); trailing slashes normalize.
  const relative = path.join('tmp-review-root', 'nested')
  const fromRelative = safeReviewExportPath({ root: relative, sessionId: 'abc', now: FIXED_NOW })
  assert.equal(fromRelative.path, path.join(path.resolve(relative), '.dsh', 'reviews', `${FIXED_STAMP}-abc.md`))
  assert.equal(
    safeReviewExportPath({ root: `${root}${path.sep}`, sessionId: 'abc', now: FIXED_NOW }).path,
    safeReviewExportPath({ root, sessionId: 'abc', now: FIXED_NOW }).path,
  )
})

test('safeReviewExportPath defaults now to the current UTC minute', () => {
  const root = path.join(os.tmpdir(), 'dsh-repo-root')
  const before = Date.now()
  const result = safeReviewExportPath({ root, sessionId: 'session1' })
  const after = Date.now()
  const expected = new Set([new Date(before), new Date(after)].map(date => {
    const pad = value => String(value).padStart(2, '0')
    return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}`
  }))
  assert.ok([...expected].some(stamp => result.relativePath === `.dsh/reviews/${stamp}-session1.md`), result.relativePath)
})

// ---------------------------------------------------------------------------
// writeReviewExport
// ---------------------------------------------------------------------------

test('writeReviewExport writes UTF-8 inside .dsh/reviews and returns path, relativePath and bytes', (t) => {
  const root = tempRoot(t)
  const content = '## 审查结论\n\n通过。\n'
  const result = writeReviewExport({ root, sessionId: 'abcdefgh1234', content, now: FIXED_NOW })
  assert.deepEqual(Object.keys(result).sort(), ['bytes', 'path', 'relativePath'])
  assert.equal(result.relativePath, `.dsh/reviews/${FIXED_STAMP}-abcdefgh.md`)
  assert.equal(result.path, path.join(root, '.dsh', 'reviews', `${FIXED_STAMP}-abcdefgh.md`))
  assert.equal(result.bytes, Buffer.byteLength(content, 'utf8'))
  assert.ok(result.bytes > content.length, 'UTF-8 bytes are larger than UTF-16 code units for Chinese text')
  assert.equal(readFileSync(result.path, 'utf8'), content)
  assert.deepEqual(readdirSync(path.join(root, '.dsh', 'reviews')), [`${FIXED_STAMP}-abcdefgh.md`])
})

test('writeReviewExport never overwrites an existing file: same-minute exports get -2, -3 suffixes', (t) => {
  const root = tempRoot(t)
  const first = writeReviewExport({ root, sessionId: 'session1', content: 'first', now: FIXED_NOW })
  const second = writeReviewExport({ root, sessionId: 'session1', content: 'second', now: FIXED_NOW })
  const third = writeReviewExport({ root, sessionId: 'session1', content: 'third', now: new Date(FIXED_NOW) })
  assert.equal(first.relativePath, `.dsh/reviews/${FIXED_STAMP}-session1.md`)
  assert.equal(second.relativePath, `.dsh/reviews/${FIXED_STAMP}-session1-2.md`)
  assert.equal(third.relativePath, `.dsh/reviews/${FIXED_STAMP}-session1-3.md`)
  assert.equal(readFileSync(first.path, 'utf8'), 'first')
  assert.equal(readFileSync(second.path, 'utf8'), 'second')
  assert.equal(readFileSync(third.path, 'utf8'), 'third')
  assert.equal(second.bytes, 6)
  for (const result of [first, second, third]) {
    assert.ok(result.path.startsWith(path.join(root, '.dsh', 'reviews') + path.sep))
    assert.match(path.basename(result.path), /^\d{8}-\d{4}-[A-Za-z0-9_-]{1,8}(?:-\d+)?\.md$/)
  }
})

test('writeReviewExport preserves a pre-existing old file and writes beside it', (t) => {
  const root = tempRoot(t)
  const reviewsDir = path.join(root, '.dsh', 'reviews')
  mkdirSync(reviewsDir, { recursive: true })
  const oldPath = path.join(reviewsDir, `${FIXED_STAMP}-oldsess1.md`)
  writeFileSync(oldPath, 'old export', 'utf8')
  const result = writeReviewExport({ root, sessionId: 'oldsess1', content: 'new export', now: FIXED_NOW })
  assert.notEqual(result.path, oldPath)
  assert.equal(result.relativePath, `.dsh/reviews/${FIXED_STAMP}-oldsess1-2.md`)
  assert.equal(readFileSync(oldPath, 'utf8'), 'old export')
  assert.equal(readFileSync(result.path, 'utf8'), 'new export')
})

test('writeReviewExport rejects invalid content before creating directories or files', (t) => {
  for (const content of ['', '   \n ', 'contains replayState here', 'live', 'x'.repeat(MAX_EXPORT_CHARS + 1), 42, null, undefined]) {
    const root = tempRoot(t)
    assert.throws(() => writeReviewExport({ root, sessionId: 'session1', content, now: FIXED_NOW }), /export content|INVALID/, `content=${String(content).slice(0, 30)}`)
    assert.equal(existsSync(path.join(root, '.dsh')), false, 'nothing was created')
    assert.deepEqual(readdirSync(root), [])
  }
})

test('writeReviewExport rejects invalid roots and sessionIds', (t) => {
  const root = tempRoot(t)
  for (const badRoot of ['', '   ', null, undefined, 42, {}, 'bad\0root']) {
    assert.throws(() => writeReviewExport({ root: badRoot, sessionId: 'abc', content: 'ok', now: FIXED_NOW }), TypeError)
  }
  for (const badSession of ['', '   ', null, undefined, 7, {}]) {
    assert.throws(() => writeReviewExport({ root, sessionId: badSession, content: 'ok', now: FIXED_NOW }), TypeError)
  }
  assert.throws(() => writeReviewExport(undefined), TypeError)
  assert.throws(() => writeReviewExport({ root, sessionId: 'abc', content: 'ok', now: NaN }), TypeError)
  assert.deepEqual(readdirSync(root), [], 'rejected writes created nothing')
})

test('writeReviewExport with a hostile sessionId stays inside root/.dsh/reviews', (t) => {
  const root = tempRoot(t)
  const reviewsDir = path.join(root, '.dsh', 'reviews')
  for (const sessionId of ['../../escape', '/etc/passwd', '..\\..\\escape', 'a/b']) {
    const result = writeReviewExport({ root, sessionId, content: 'safe?', now: FIXED_NOW })
    assert.equal(path.dirname(result.path), reviewsDir, `inside reviews for ${JSON.stringify(sessionId)}`)
    assert.match(path.basename(result.path), /^\d{8}-\d{4}-[A-Za-z0-9_-]{1,8}(?:-\d+)?\.md$/)
    assert.equal(readFileSync(result.path, 'utf8'), 'safe?')
  }
  assert.ok(!existsSync(path.join(root, 'escape.md')))
  assert.deepEqual(readdirSync(root), ['.dsh'])
  for (const name of readdirSync(reviewsDir)) {
    assert.ok(!name.includes('..'))
    assert.match(name, /^\d{8}-\d{4}-[A-Za-z0-9_-]{1,8}(?:-\d+)?\.md$/)
  }
})

test('writeReviewExport accepts a relative root resolved against process.cwd()', (t) => {
  const previous = process.cwd()
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-review-export-'))
  t.after(() => {
    process.chdir(previous)
    rmSync(root, { recursive: true, force: true })
  })
  process.chdir(root)
  const result = writeReviewExport({ root: 'nested-repo', sessionId: 'abc', content: 'relative', now: FIXED_NOW })
  assert.equal(result.path, path.join(process.cwd(), 'nested-repo', '.dsh', 'reviews', `${FIXED_STAMP}-abc.md`))
  assert.equal(result.relativePath, `.dsh/reviews/${FIXED_STAMP}-abc.md`)
  assert.equal(readFileSync(result.path, 'utf8'), 'relative')
})

test('a full export from the snapshot passes validation and can be written', (t) => {
  const root = tempRoot(t)
  for (const template of EXPORT_TEMPLATES) {
    const content = renderReviewExport(template, fullSnapshot())
    const result = writeReviewExport({ root, sessionId: 'roundtrip', content, now: FIXED_NOW })
    assert.equal(readFileSync(result.path, 'utf8'), content)
    assert.equal(result.bytes, Buffer.byteLength(content, 'utf8'))
    assert.equal(validateExportContent(readFileSync(result.path, 'utf8')), true)
  }
  assert.equal(readdirSync(path.join(root, '.dsh', 'reviews')).length, 3)
})

test('writeReviewExport refuses symlinked .dsh or reviews escaping the repo', (t) => {
  for (const kind of ['dsh', 'reviews']) {
    const root = tempRoot(t)
    const outside = tempRoot(t)
    try {
      if (kind === 'dsh') {
        symlinkSync(outside, path.join(root, '.dsh'), process.platform === 'win32' ? 'junction' : 'dir')
      } else {
        mkdirSync(path.join(root, '.dsh'), { recursive: true })
        symlinkSync(outside, path.join(root, '.dsh', 'reviews'), process.platform === 'win32' ? 'junction' : 'dir')
      }
    } catch (error) {
      if (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EACCES')) {
        t.skip('symlink creation is not permitted on this Windows host')
        return
      }
      throw error
    }
    assert.throws(
      () => writeReviewExport({ root, sessionId: 'abc', content: 'escape', now: FIXED_NOW }),
      /unsafe review export path/,
      `a symlinked ${kind} directory must not become an export target`,
    )
    assert.deepEqual(readdirSync(outside), [], 'nothing may be created outside the repository')
  }
})
