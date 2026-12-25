/**
 * Review export helpers: three Markdown templates (summary / PR description /
 * commit trailer), content validation, and confined writes under
 * `<root>/.dsh/reviews/`.
 *
 * Zero-dependency ESM intended for both the host UI route and the browser-side
 * state layer. Renderers only pick explicit public snapshot fields — they never
 * dump the snapshot as JSON. As a second line of defence, every rendered output
 * is scrubbed of internal field names and must pass `validateExportContent`
 * before it is returned (over-long output is truncated to fit).
 */

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** Supported export templates, in UI order. */
export const EXPORT_TEMPLATES = Object.freeze(['summary', 'pr', 'trailer'])
export const DEFAULT_EXPORT_TEMPLATE = 'summary'
/** Maximum accepted export length, in UTF-16 code units (`String#length`). */
export const MAX_EXPORT_CHARS = 200_000
/** How many "same minute" files may share one session slug before giving up. */
const MAX_EXPORT_ATTEMPTS = 1000
const MAX_SLUG_CHARS = 8
const REVIEWS_SEGMENTS = ['.dsh', 'reviews']

/**
 * Runtime-internal snapshot fields that must never appear in an export.
 * Matching is case-sensitive and token-based: `live` matches "live" but not
 * "deliver" or "alive"; `liveness` is listed separately.
 */
export const INTERNAL_EXPORT_FIELDS = Object.freeze([
  'replayState',
  'reviewEpoch',
  'reviewThread',
  'reviewRouteKey',
  'reviewReqSig',
  'turnBaseHead',
  'mutationSeq',
  'forSession',
  'liveness',
  'live',
])

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const INTERNAL_FIELD_SOURCE = INTERNAL_EXPORT_FIELDS
  .slice()
  .sort((a, b) => b.length - a.length)
  .map(escapeRegExp)
  .join('|')
const INTERNAL_FIELD_RE = new RegExp(`(?<![A-Za-z0-9_$])(?:${INTERNAL_FIELD_SOURCE})(?![A-Za-z0-9_$])`)
const INTERNAL_FIELD_RE_G = new RegExp(INTERNAL_FIELD_RE.source, 'g')
const REDACTED_FIELD = '[redacted]'

// ---------------------------------------------------------------------------
// Template normalization
// ---------------------------------------------------------------------------

/** `'summary' | 'pr' | 'trailer'` (trimmed, case-insensitive) or `undefined`. */
export function normalizeExportTemplate(raw) {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase()
  return EXPORT_TEMPLATES.includes(key) ? key : undefined
}

// ---------------------------------------------------------------------------
// Content validation
// ---------------------------------------------------------------------------

/**
 * Explain why `content` is not a valid export, or return `undefined` when it
 * is valid. Rejects non-strings, empty/whitespace-only strings, content over
 * `MAX_EXPORT_CHARS` and any occurrence of an internal field name as a token.
 */
export function exportContentError(content) {
  if (typeof content !== 'string') return 'export content must be a string'
  if (content.trim().length === 0) return 'export content must not be empty'
  if (content.length > MAX_EXPORT_CHARS) {
    return `export content is too long (${content.length} > ${MAX_EXPORT_CHARS} characters)`
  }
  const internal = INTERNAL_FIELD_RE.exec(content)
  if (internal !== null) {
    return `export content must not contain internal field "${internal[0]}"`
  }
  return undefined
}

/**
 * True when `content` is a non-empty string of at most `MAX_EXPORT_CHARS` that
 * does not mention an internal field. Never throws — even for `undefined`,
 * numbers, objects or arrays. Use `exportContentError` for the reason, or
 * `assertExportContent` to throw.
 */
export function validateExportContent(content) {
  return exportContentError(content) === undefined
}

/** Throw an `Error` (code `INVALID_EXPORT_CONTENT`) when content is invalid. */
export function assertExportContent(content) {
  const message = exportContentError(content)
  if (message === undefined) return content
  const error = new Error(message)
  error.code = 'INVALID_EXPORT_CONTENT'
  throw error
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function inlineText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : undefined
}

function firstText(...values) {
  for (const value of values) {
    const text = inlineText(value)
    if (text !== undefined && text.length > 0) return text
  }
  return undefined
}

const STATUS_LABELS = { satisfied: '满足', partial: '部分满足', missing: '未满足', unknown: '未知' }

function normalizeRequirementStatus(raw) {
  if (typeof raw !== 'string') return 'unknown'
  const key = raw.trim().toLowerCase()
  if (key === 'satisfied' || key === 'met' || key === 'done' || key === 'pass') return 'satisfied'
  if (key === 'partial' || key === 'partially_satisfied') return 'partial'
  if (key === 'missing' || key === 'unsatisfied' || key === 'not_satisfied' || key === 'fail') return 'missing'
  return 'unknown'
}

function requirementRow(item) {
  if (typeof item === 'string') {
    const requirement = inlineText(item)
    if (requirement === undefined || requirement.length === 0) return undefined
    return { requirement, status: 'unknown', statusLabel: STATUS_LABELS.unknown, evidence: undefined }
  }
  if (!isObject(item)) return undefined
  const requirement = firstText(item.requirement, item.text, item.title)
  if (requirement === undefined) return undefined
  const rawStatus = inlineText(item.status)
  const status = normalizeRequirementStatus(item.status)
  const statusLabel = status === 'unknown' && rawStatus !== undefined && rawStatus.length > 0
    ? rawStatus
    : STATUS_LABELS[status]
  const evidence = firstText(item.evidence, item.note)
  return { requirement, status, statusLabel, evidence }
}

function finiteCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

/**
 * Normalize requirement data from either the full `requirementChecks` array
 * (on `review` or the snapshot) or the compact `requirements` object
 * `{ total, satisfied, issues }`. Returns undefined when nothing usable exists.
 */
function requirementsInfo(snap, review) {
  const sources = [review, snap]
  for (const source of sources) {
    if (!isObject(source)) continue
    const checks = source.requirementChecks
    if (!Array.isArray(checks) || checks.length === 0) continue
    const rows = checks.map(requirementRow).filter(Boolean)
    if (rows.length === 0) continue
    const satisfied = rows.filter(row => row.status === 'satisfied').length
    return { kind: 'checks', rows, total: rows.length, satisfied }
  }
  for (const source of sources) {
    if (!isObject(source)) continue
    const raw = source.requirements
    if (Array.isArray(raw) && raw.length > 0) {
      const rows = raw.map(requirementRow).filter(Boolean)
      if (rows.length === 0) continue
      const satisfied = rows.filter(row => row.status === 'satisfied').length
      return { kind: 'checks', rows, total: rows.length, satisfied }
    }
    if (!isObject(raw)) continue
    const issues = []
    for (const item of Array.isArray(raw.issues) ? raw.issues : []) {
      const row = requirementRow(item)
      if (row === undefined || row.status === 'satisfied') continue
      issues.push(row)
    }
    const totalRaw = finiteCount(raw.total)
    const satisfiedRaw = finiteCount(raw.satisfied)
    if (totalRaw === undefined && satisfiedRaw === undefined && issues.length === 0) continue
    const total = totalRaw ?? ((satisfiedRaw ?? 0) + issues.length)
    if (total <= 0) continue
    const satisfied = Math.min(total, satisfiedRaw ?? Math.max(0, total - issues.length))
    return { kind: 'issues', rows: issues, total, satisfied }
  }
  return undefined
}

/** `file` / `file:line` for a finding, already trimmed to one line. */
function locationText(finding) {
  const file = firstText(finding.file)
  if (file === undefined) return undefined
  return typeof finding.line === 'number' && Number.isFinite(finding.line)
    ? `${file}:${finding.line}`
    : file
}

function verdictToken(verdict) {
  const text = typeof verdict === 'string' ? verdict.trim().toLowerCase().replace(/\s+/g, '_') : ''
  return text.length > 0 ? text : 'unknown'
}

function verdictLabel(verdict) {
  const token = verdictToken(verdict)
  if (token === 'pass') return '通过（pass）'
  if (token === 'pass_with_notes') return '通过，有备注（pass_with_notes）'
  if (token === 'fail') return '未通过（fail）'
  if (token === 'unknown') return '未知'
  return firstText(verdict) ?? token
}

/** Summary of the review's usage seat, mirroring `buildRoundSummary`. */
function formatSeat(seat) {
  if (!isObject(seat)) return undefined
  const cache = typeof seat.cacheHitRate === 'number' ? ` · ${seat.cacheHitRate}% cache` : ''
  return `${seat.calls ?? 0} calls · ${seat.inputTokens ?? 0} in / ${seat.outputTokens ?? 0} out${cache}`
}

function summaryFindingLine(finding) {
  if (typeof finding === 'string') return `- [major] ${finding}`
  if (!isObject(finding)) return undefined
  const file = typeof finding.file === 'string'
    ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
    : ''
  const fix = finding.fix ? ` -> Fix: ${finding.fix}` : ''
  return `- [${finding.severity ?? 'major'}]${file} ${finding.problem ?? ''}${fix}`
}

/**
 * The existing client-side "round summary" (plan, decisions, review, turn
 * usage) as Markdown, with the same headings and line formats as
 * `buildRoundSummary` in `client/panel.js`.
 */
function renderSummary(snap) {
  const lines = ['## Orchestrator round summary']
  const plan = isObject(snap.plan) ? snap.plan : undefined
  lines.push('', '### Plan', typeof plan?.text === 'string' && plan.text.length > 0 ? plan.text : '(none)')

  const decisions = Array.isArray(snap.decisions) ? snap.decisions : []
  lines.push('', '### Decisions')
  if (decisions.length === 0) lines.push('(none)')
  for (const decision of decisions) {
    if (typeof decision === 'string') {
      lines.push(`- [Decision] ${decision}`)
      continue
    }
    if (!isObject(decision)) continue
    const label = decision.kind === 'stall' ? 'Stall check' : 'Decision'
    const step = typeof decision.step === 'number' ? ` #${decision.step}` : ''
    if (typeof decision.question === 'string' && decision.question.length > 0) {
      lines.push(`- [${label}${step}] ${decision.question} -> ${decision.text ?? ''}`)
    } else if (typeof decision.text === 'string' && decision.text.length > 0) {
      lines.push(`- [${label}${step}] ${decision.text}`)
    }
  }

  const review = snap.review
  lines.push('', '### Review')
  if (!isObject(review)) {
    lines.push('(no review yet)')
  } else {
    const verdict = typeof review.verdict === 'string' && review.verdict.length > 0
      ? review.verdict.toUpperCase()
      : 'UNKNOWN'
    lines.push(`Verdict: ${verdict}`)
    if (typeof review.reviewTier === 'string' && review.reviewTier.length > 0) {
      lines.push(`Review tier: ${review.reviewTier}`)
    }
    if (typeof review.summary === 'string' && review.summary.length > 0) lines.push(review.summary)
    const planChecks = Array.isArray(review.planChecks) ? review.planChecks : []
    if (planChecks.length > 0) {
      lines.push('', 'Plan checks:')
      for (const check of planChecks) {
        if (!isObject(check)) continue
        const note = typeof check.note === 'string' && check.note.length > 0 ? ` — ${check.note}` : ''
        lines.push(`- ${check.step ?? '?'}: ${check.status ?? '?'}${note}`)
      }
    }
    const info = requirementsInfo({}, review)
    if (info !== undefined) {
      lines.push(`Requirements: ${info.satisfied}/${info.total}`)
    } else if (review.requirements !== undefined && review.requirements !== null) {
      lines.push('Requirements: 0/0')
    }
    const findings = Array.isArray(review.findings) ? review.findings : []
    if (findings.length > 0) {
      lines.push('', 'Findings:')
      for (const finding of findings) {
        const line = summaryFindingLine(finding)
        if (line !== undefined) lines.push(line)
      }
    }
    const resolvedFindings = Array.isArray(review.resolvedFindings) ? review.resolvedFindings : []
    if (resolvedFindings.length > 0) {
      lines.push('', 'Resolved findings:')
      for (const finding of resolvedFindings) {
        if (typeof finding === 'string') {
          lines.push(`- [resolved] ${finding}`)
          continue
        }
        if (!isObject(finding)) continue
        const file = typeof finding.file === 'string'
          ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
          : ''
        lines.push(`- [${finding.status ?? 'resolved'}]${file} ${finding.problem ?? ''}`)
      }
    }
  }

  const usage = snap.usage
  if (isObject(usage)) {
    lines.push('', '### Usage')
    const planner = formatSeat(usage.planner)
    const executor = formatSeat(usage.executor)
    if (planner !== undefined) lines.push(`- Planner: ${planner}`)
    if (executor !== undefined) lines.push(`- Executor: ${executor}`)
  }
  return lines.join('\n')
}

function escapeTableCell(text) {
  return (inlineText(text) ?? '—').replace(/\|/g, '\\|')
}

function findingBullet(finding) {
  if (typeof finding === 'string') {
    const text = inlineText(finding)
    return text === undefined || text.length === 0 ? undefined : `- ${text}`
  }
  if (!isObject(finding)) return undefined
  const severity = firstText(finding.severity) ?? 'unknown'
  const location = locationText(finding)
  const problem = firstText(finding.problem, finding.summary, finding.title) ?? ''
  const fix = firstText(finding.fix, finding.suggestion, finding.remediation)
  if (location === undefined && problem.length === 0 && fix === undefined) return undefined
  let line = `- [${severity}]`
  if (location !== undefined) line += ` ${location}`
  if (problem.length > 0) line += ` ${problem}`
  if (fix !== undefined) line += `；修复建议：${fix}`
  return line
}

function isUnresolvedMinor(finding) {
  if (!isObject(finding)) return false
  const severity = typeof finding.severity === 'string' ? finding.severity.trim().toLowerCase() : undefined
  if (severity !== 'minor' && severity !== 'nit') return false
  const status = typeof finding.status === 'string' ? finding.status.trim().toLowerCase() : undefined
  if (status === 'resolved' || status === 'withdrawn') return false
  return finding.resolved !== true
}

function renderRequirementSection(info, lines) {
  lines.push('', '## 需求核对')
  if (info === undefined) {
    lines.push('', '（未提供需求核对结果）')
    return
  }
  const unsatisfied = Math.max(0, info.total - info.satisfied)
  lines.push('', `共 ${info.total} 项需求：满足 ${info.satisfied} 项，未满足 ${unsatisfied} 项。`)
  if (info.kind === 'checks') {
    lines.push('', '| 需求 | 状态 | 证据 |', '| --- | --- | --- |')
    for (const row of info.rows) {
      lines.push(`| ${escapeTableCell(row.requirement)} | ${escapeTableCell(row.statusLabel)} | ${escapeTableCell(row.evidence ?? '—')} |`)
    }
  }
  const issues = info.kind === 'checks' ? info.rows.filter(row => row.status !== 'satisfied') : info.rows
  if (issues.length > 0) {
    lines.push('', '未满足项：')
    for (const row of issues) {
      lines.push(`- [${row.statusLabel}] ${row.requirement}${row.evidence !== undefined ? ` — ${row.evidence}` : ''}`)
    }
  } else if (unsatisfied === 0) {
    lines.push('', '没有未满足的需求项。')
  }
}

/** PR description: overview, requirements checklist, review result, remaining minors. */
function renderPr(snap) {
  const review = isObject(snap.review) ? snap.review : undefined
  const lines = ['## 变更概述']
  const plan = isObject(snap.plan) ? snap.plan : undefined
  lines.push('', typeof plan?.text === 'string' && plan.text.trim().length > 0 ? plan.text.trim() : '（未提供计划说明）')

  const todoLines = []
  for (const todo of Array.isArray(snap.todos) ? snap.todos : []) {
    if (!isObject(todo)) continue
    const content = firstText(todo.content)
    if (content === undefined) continue
    const done = todo.status === 'completed'
    const progress = todo.status === 'in_progress' ? '（进行中）' : ''
    todoLines.push(`- [${done ? 'x' : ' '}] ${content}${progress}`)
  }
  if (todoLines.length > 0) lines.push('', '### 任务清单', ...todoLines)

  renderRequirementSection(requirementsInfo(snap, review), lines)

  lines.push('', '## 审查结论')
  if (review === undefined) {
    lines.push('', '（尚未提供审查结论）')
  } else {
    lines.push('', `- 结论：${verdictLabel(review.verdict)}`)
    if (typeof review.round === 'number' && Number.isFinite(review.round)) lines.push(`- 轮次：${review.round}`)
    const tier = firstText(review.reviewTier, review.tier)
    if (tier !== undefined) lines.push(`- 审查档位：${tier}`)
    if (typeof review.summary === 'string' && review.summary.trim().length > 0) lines.push('', review.summary.trim())

    lines.push('', '### 审查发现')
    const findings = Array.isArray(review.findings) ? review.findings : []
    const bullets = findings.map(findingBullet).filter(Boolean)
    if (bullets.length === 0) lines.push('无审查发现。')
    else lines.push(...bullets)

    const planChecks = Array.isArray(review.planChecks) ? review.planChecks : []
    if (planChecks.length > 0) {
      lines.push('', '### 计划核对')
      for (const check of planChecks) {
        if (!isObject(check)) continue
        const note = firstText(check.note)
        lines.push(`- ${firstText(check.step) ?? '?'}: ${firstText(check.status) ?? '?'}${note !== undefined ? ` — ${note}` : ''}`)
      }
    }
  }

  lines.push('', '## 剩余 minor 项')
  const minors = review === undefined
    ? []
    : (Array.isArray(review.findings) ? review.findings : []).filter(isUnresolvedMinor)
  const minorLines = minors.map(findingBullet).filter(line => line !== undefined)
  if (minorLines.length === 0) {
    lines.push('', '无剩余 minor / nit 项。')
  } else {
    lines.push('', ...minorLines)
  }
  return lines.join('\n')
}

/** Where the review ran: review fields first, then seats / selection fallbacks. */
function reviewRoute(snap, review) {
  const candidates = [review, review.route, snap.reviewRoute, snap.selection, snap.orchestrator, snap.planner]
  let provider
  let model
  for (const candidate of candidates) {
    if (!isObject(candidate)) continue
    provider ??= firstText(candidate.provider)
    model ??= firstText(candidate.model)
    if (provider !== undefined && model !== undefined) break
  }
  if (provider === undefined || model === undefined) {
    for (const seat of Array.isArray(snap.seats) ? snap.seats : []) {
      if (!isObject(seat) || (seat.role !== 'planner' && seat.role !== 'orchestrator')) continue
      provider ??= firstText(seat.provider)
      model ??= firstText(seat.model)
      if (provider !== undefined && model !== undefined) break
    }
  }
  return { provider, model }
}

/**
 * Commit trailer. `Reviewed-by` is emitted only when a review exists (so an
 * unreviewed snapshot never claims a review); a missing route prints
 * `unknown/unknown` rather than dropping the line.
 */
function renderTrailer(snap) {
  const review = isObject(snap.review) ? snap.review : undefined
  if (review === undefined) return 'Orchestrator-Verdict: unreviewed'
  const { provider, model } = reviewRoute(snap, review)
  const lines = [
    `Reviewed-by: Orchestrator ${provider ?? 'unknown'}/${model ?? 'unknown'}`,
    `Orchestrator-Verdict: ${verdictToken(review.verdict)}`,
  ]
  if (typeof review.round === 'number' && Number.isFinite(review.round)) lines.push(`Orchestrator-Round: ${review.round}`)
  const tier = firstText(review.reviewTier, review.tier)
  if (tier !== undefined) lines.push(`Orchestrator-Tier: ${tier}`)
  const info = requirementsInfo(snap, review)
  if (info !== undefined && info.total > 0) lines.push(`Orchestrator-Requirements: ${info.satisfied}/${info.total}`)
  return lines.join('\n')
}

function truncateExport(text) {
  const marker = '\n\n… (truncated)'
  let cut = MAX_EXPORT_CHARS - marker.length
  const last = text.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return text.slice(0, cut) + marker
}

/**
 * Normalize line endings, scrub internal field names and enforce the export
 * size limit. Throws if the invariant cannot be met (should be unreachable).
 */
function finalizeExport(raw) {
  let out = raw.replace(/\r\n?/g, '\n')
  for (let pass = 0; pass < 4; pass += 1) {
    out = out.replace(INTERNAL_FIELD_RE_G, REDACTED_FIELD)
    if (out.length > MAX_EXPORT_CHARS) out = truncateExport(out)
    if (validateExportContent(out)) return out
  }
  throw new Error(`renderReviewExport produced invalid content: ${exportContentError(out) ?? 'unknown reason'}`)
}

/**
 * Render a review export. An omitted template (`undefined`/`null`) defaults to
 * `summary`; any other unknown template throws a `TypeError`. Missing snapshot
 * fields never throw, and the returned string always passes
 * `validateExportContent` (internal field names are replaced with
 * `[redacted]`, over-long output is truncated).
 *
 * @param {'summary'|'pr'|'trailer'} [template]
 * @param {object} [snapshot] `/api/orchestrator-mode/orchestration` snapshot (partial ok).
 * @returns {string} Markdown without a trailing newline.
 */
export function renderReviewExport(template, snapshot) {
  const key = template === undefined || template === null ? DEFAULT_EXPORT_TEMPLATE : normalizeExportTemplate(template)
  if (key === undefined) throw new TypeError(`Unknown export template: ${String(template)}`)
  const snap = isObject(snapshot) ? snapshot : {}
  if (key === 'summary') return finalizeExport(renderSummary(snap))
  if (key === 'pr') return finalizeExport(renderPr(snap))
  return finalizeExport(renderTrailer(snap))
}

// ---------------------------------------------------------------------------
// Safe paths and file writes
// ---------------------------------------------------------------------------

function isInside(parent, child) {
  const relative = path.relative(parent, child)
  return relative.length > 0
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
}

function toPosixSeparators(filePath) {
  return filePath.split(path.sep).join('/')
}

function resolveExportRoot(root) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new TypeError('root must be a non-empty directory path')
  }
  if (root.includes('\0')) throw new TypeError('root must not contain NUL characters')
  return path.resolve(root)
}

/** Session ids contribute at most 8 safe filename characters. */
function sessionSlug(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  // Everything outside [A-Za-z0-9_-] becomes "_": no ".", "/", "\\" or ":" can
  // survive, so neither "../" nor an absolute path can escape the directory.
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_')
  const slug = safe.slice(0, MAX_SLUG_CHARS)
  if (slug.length === 0) throw new TypeError('sessionId must be a non-empty string')
  return slug
}

function exportDate(now) {
  const date = now instanceof Date ? now : typeof now === 'number' ? new Date(now) : undefined
  if (date === undefined || Number.isNaN(date.getTime())) {
    throw new TypeError('now must be a valid Date or a finite millisecond timestamp')
  }
  return date
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** `YYYYMMDD-HHmm` in UTC (deterministic across time zones). */
function timestampOf(date) {
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}-${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}`
}

/**
 * Resolve the confined export target:
 * `<root>/.dsh/reviews/YYYYMMDD-HHmm-<sessionId first 8 chars>.md`.
 *
 * - `root` may be absolute or relative (resolved with `path.resolve`); empty,
 *   non-string or NUL-containing roots are rejected.
 * - `sessionId` must be a non-empty string; every unsafe character is replaced
 *   with `_` before truncating to 8 characters, so traversal / absolute paths
 *   cannot survive. Empty / whitespace-only ids are rejected.
 * - `now` is a Date or millisecond timestamp; the filename always uses UTC.
 * - Returns `{ path, relativePath }`: `path` is the absolute native path and
 *   `relativePath` is POSIX-style relative to `root`
 *   (`.dsh/reviews/<name>.md`). Pure: no filesystem access.
 *
 * @param {{ root: string, sessionId: string, now?: Date|number }} options
 * @returns {{ path: string, relativePath: string }}
 */
export function safeReviewExportPath(options = {}) {
  const input = isObject(options) ? options : {}
  const repoRoot = resolveExportRoot(input.root)
  const slug = sessionSlug(input.sessionId)
  const stamp = timestampOf(exportDate(input.now ?? Date.now()))
  const reviewsDir = path.resolve(repoRoot, ...REVIEWS_SEGMENTS)
  const fileName = `${stamp}-${slug}.md`
  const filePath = path.resolve(reviewsDir, fileName)
  if (path.dirname(filePath) !== reviewsDir
    || path.basename(filePath) !== fileName
    || !isInside(repoRoot, reviewsDir)
    || !isInside(reviewsDir, filePath)) {
    throw new Error('unsafe review export path')
  }
  return { path: filePath, relativePath: toPosixSeparators(path.relative(repoRoot, filePath)) }
}

/**
 * Validate `content`, create `<root>/.dsh/reviews` recursively and write UTF-8.
 * Existing files are never clobbered: a same-minute collision gets `-2`, `-3`,
 * … before `.md` (atomic `wx` open), and the actual path is returned.
 *
 * @param {{ root: string, sessionId: string, content: string, now?: Date|number }} options
 * @returns {{ path: string, relativePath: string, bytes: number }}
 * @throws when content, root or sessionId is invalid, or the write fails.
 */
export function writeReviewExport(options) {
  if (!isObject(options)) throw new TypeError('options must be an object')
  const { root, sessionId, content, now } = options
  assertExportContent(content)
  const target = safeReviewExportPath({ root, sessionId, now })
  const repoRoot = resolveExportRoot(root)
  let realRoot
  try {
    realRoot = realpathSync(repoRoot)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    mkdirSync(repoRoot, { recursive: true })
    realRoot = realpathSync(repoRoot)
  }
  const reviewsDir = path.dirname(target.path)
  // Check every existing component before mkdir follows it. A symlinked .dsh
  // or .dsh/reviews that points outside the repository must not become a write
  // target, even though the lexical path looks confined.
  for (const candidate of [path.dirname(reviewsDir), reviewsDir]) {
    try {
      if (!isInside(realRoot, realpathSync(candidate))) throw new Error('unsafe review export path')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  mkdirSync(reviewsDir, { recursive: true })
  if (!isInside(realRoot, realpathSync(reviewsDir))) throw new Error('unsafe review export path')

  const extension = '.md'
  const base = target.path.slice(0, -extension.length)
  for (let attempt = 1; attempt <= MAX_EXPORT_ATTEMPTS; attempt += 1) {
    const filePath = attempt === 1 ? target.path : `${base}-${attempt}${extension}`
    try {
      writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if (error?.code === 'EEXIST' && attempt < MAX_EXPORT_ATTEMPTS) continue
      throw error
    }
    if (!isInside(reviewsDir, filePath)) throw new Error('unsafe review export path')
    return {
      path: filePath,
      relativePath: toPosixSeparators(path.relative(repoRoot, filePath)),
      bytes: Buffer.byteLength(content, 'utf8'),
    }
  }
  throw new Error('could not allocate a unique review export path')
}
