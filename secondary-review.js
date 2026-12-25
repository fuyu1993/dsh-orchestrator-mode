/*
 * Orchestrator mode — secondary-review.js
 *
 * Pure helpers behind the v0.9.1 optional dual-reviewer cross-check (#16):
 * normalize the `secondaryReviewer` preference, decide whether the secondary
 * reviewer runs for a round, and merge two already-parsed review verdicts
 * without mutating either input. Wiring, parallel execution, separate session
 * ids and budget admission stay in the caller.
 *
 * @module dsh-orchestrator-mode/secondary-review
 */

import { findingIdOf, normalizeFindingPath } from './review-quality.js'

export const SECONDARY_REVIEW_WHEN = Object.freeze(['high-risk', 'always'])
export const DEFAULT_SECONDARY_REVIEW_WHEN = 'high-risk'
export const REVIEW_VERDICTS = Object.freeze(['pass', 'pass_with_notes', 'fail'])
export const SEVERITY_ORDER = Object.freeze(['nit', 'minor', 'major', 'blocker'])

const VERDICT_STRICTNESS = Object.freeze({ pass: 0, pass_with_notes: 1, fail: 2 })
// `none` is only used for the per-file conflict comparison (no finding on that
// side). Known severities keep their real level; an unknown severity is ranked
// as `major`, mirroring parseReviewVerdict's conservative fallback.
const SEVERITY_RANK = Object.freeze({ none: 0, nit: 1, minor: 2, major: 3, blocker: 4 })
const MAX_CONFLICT_PROBLEM_CHARS = 240

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function clipText(value, limit) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1))}…` : text
}

function severityOf(value) {
  const severity = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return SEVERITY_ORDER.includes(severity) ? severity : 'major'
}

/**
 * Normalize the optional `secondaryReviewer` preference.
 *
 * - `provider` and `model` must be non-empty strings (trimmed).
 * - `reasoningEffort`, when present, must be a non-empty string (trimmed).
 * - `when` defaults to `'high-risk'`; only `'high-risk'` and `'always'` are
 *   accepted. An explicit `null` / empty value is invalid rather than defaulted.
 * - Unknown extra keys are ignored (forward compatible). The input is never
 *   mutated and the returned object is a fresh, fully-resolved preference.
 *
 * @param {unknown} raw
 * @returns {{ provider: string, model: string, reasoningEffort?: string, when: 'high-risk' | 'always' } | undefined}
 */
export function normalizeSecondaryReviewer(raw) {
  if (!isRecord(raw)) return undefined
  const provider = nonEmptyString(raw.provider)
  const model = nonEmptyString(raw.model)
  if (provider === undefined || model === undefined) return undefined
  let reasoningEffort
  if (raw.reasoningEffort !== undefined) {
    reasoningEffort = nonEmptyString(raw.reasoningEffort)
    if (reasoningEffort === undefined) return undefined
  }
  let when = DEFAULT_SECONDARY_REVIEW_WHEN
  if (raw.when !== undefined) {
    if (raw.when !== 'high-risk' && raw.when !== 'always') return undefined
    when = raw.when
  }
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    when,
  }
}

/**
 * Selection object for the secondary `runOrchestrator` call: only the route
 * fields, never the `when` trigger (or any UI/preference-only data).
 *
 * @param {unknown} secondaryReviewer
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 */
export function secondaryReviewerSelection(secondaryReviewer) {
  const reviewer = normalizeSecondaryReviewer(secondaryReviewer)
  if (reviewer === undefined) return undefined
  return {
    provider: reviewer.provider,
    model: reviewer.model,
    ...(reviewer.reasoningEffort === undefined ? {} : { reasoningEffort: reviewer.reasoningEffort }),
  }
}

/**
 * Whether the optional secondary reviewer should run for this round.
 *
 * `when: 'always'` always triggers; `when: 'high-risk'` triggers only when
 * `context.reviewTier` (or the `context.tier` fallback) is `'high-risk'`
 * (case-insensitive). An absent/invalid preference returns false. Budget
 * admission is deliberately not checked here: the caller runs `budget.js`
 * first and records the skip reason itself.
 *
 * @param {unknown} secondaryReviewer raw or normalized preference
 * @param {{ reviewTier?: string, tier?: string } | undefined} context
 * @returns {boolean}
 */
export function shouldRunSecondaryReviewer(secondaryReviewer, context) {
  const reviewer = normalizeSecondaryReviewer(secondaryReviewer)
  if (reviewer === undefined) return false
  if (reviewer.when === 'always') return true
  const tier = isRecord(context) ? (context.reviewTier ?? context.tier) : undefined
  return typeof tier === 'string' && tier.trim().toLowerCase() === 'high-risk'
}

/**
 * Effective verdict of one parsed review. `parseReviewVerdict` already records
 * verdicts consistent with findings, but a missing/malformed reply or a reply
 * whose verdict contradicts its own findings must not weaken the gate:
 *
 * - any blocker/major finding or `requirementChecks[].status === 'missing'` → fail
 * - explicit `'fail'` → fail
 * - unknown/missing side (not a plain object) or unknown verdict → fail
 * - any remaining finding (minor/nit) → at least pass_with_notes
 */
function effectiveSideVerdict(side) {
  if (!isRecord(side)) return 'fail'
  const findings = Array.isArray(side.findings) ? side.findings.filter(isRecord) : []
  const checks = Array.isArray(side.requirementChecks) ? side.requirementChecks.filter(isRecord) : []
  const hasSevere = findings.some(finding => SEVERITY_RANK[severityOf(finding.severity)] >= SEVERITY_RANK.major)
  const hasMissing = checks.some(check => typeof check.status === 'string' && check.status.trim().toLowerCase() === 'missing')
  const rawVerdict = typeof side.verdict === 'string' ? side.verdict.trim().toLowerCase() : ''
  if (rawVerdict === 'fail' || hasSevere || hasMissing) return 'fail'
  if (rawVerdict === 'pass_with_notes') return 'pass_with_notes'
  if (rawVerdict === 'pass') return findings.length > 0 ? 'pass_with_notes' : 'pass'
  return 'fail'
}

function findingIdOrComputed(finding) {
  const id = nonEmptyString(finding.id)
  return id === undefined ? findingIdOf(finding) : id
}

function conflictFinding(finding) {
  return {
    id: findingIdOrComputed(finding),
    severity: severityOf(finding.severity),
    ...(typeof finding.line === 'number' && Number.isFinite(finding.line) ? { line: Math.round(finding.line) } : {}),
    problem: clipText(String(finding.problem ?? finding.message ?? '').replace(/\s+/g, ' ').trim(), MAX_CONFLICT_PROBLEM_CHARS),
  }
}

function maxSeverity(findings) {
  let level = 'none'
  let rank = SEVERITY_RANK.none
  for (const finding of findings) {
    const severity = severityOf(finding.severity)
    if (SEVERITY_RANK[severity] > rank) {
      level = severity
      rank = SEVERITY_RANK[severity]
    }
  }
  return level
}

function copyChecks(value) {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).map(item => ({ ...item }))
}

function copySummary(side) {
  return isRecord(side) && typeof side.summary === 'string' ? side.summary.trim() : ''
}

/**
 * Merge the primary reviewer's and the secondary reviewer's parsed results.
 *
 * Verdict: the stricter side wins, `fail` > `pass_with_notes` > `pass`; a
 * missing/malformed side or unknown verdict counts as `fail`. Verdicts are
 * first reconciled with their own findings and missing requirement checks (see
 * effectiveSideVerdict), so a malformed `{ verdict: 'pass', findings: [major] }`
 * still yields `fail`.
 *
 * Findings: every primary and secondary finding (all severities) is kept. A
 * finding's dedupe key is `findingIdOf(finding)` — normalized file + severity +
 * first 80 chars of the whitespace-collapsed problem (line and fix wording are
 * intentionally not part of it). Duplicates reported by both reviewers are
 * merged once; primary's wording/fields win, except that fields missing on
 * primary are filled from secondary. Each output finding keeps all of its own
 * fields and gains `source` (a side label, or `'both'`) and `sources` (an array
 * of the labels that reported it). An existing non-empty `finding.id` is kept,
 * otherwise the computed id is attached.
 *
 * Conflicts (per normalized file): compare each side's highest severity for
 * that file (`none` when that side has no finding there). A conflict is
 * recorded when the two levels differ and at least one side is `minor` or
 * higher — e.g. major vs none, major vs minor, blocker vs major, minor vs none
 * conflict, while nit vs none does not. Each entry is
 * `{ file, primary, secondary, primaryFindings, secondaryFindings }` where the
 * first three are levels (`'blocker' | 'major' | 'minor' | 'nit' | 'none'`) and
 * the last two are compact copies `{ id, severity, line?, problem }` (problem
 * clipped to 240 chars). Conflicts are only computed when both sides are
 * objects (a missing side has no file-level opinion). They are sorted by file.
 *
 * Other fields: `summary` prefers the stricter side's summary (primary on a
 * tie, falling back to the other non-empty summary); `summaries` keeps both as
 * strings; `requirementChecks` keeps primary's entries, or secondary's when
 * primary has none. No input object/array is modified or returned by reference.
 *
 * @param {{ primary?: unknown, secondary?: unknown, primarySource?: string, secondarySource?: string }} [options]
 * @returns {{
 *   verdict: 'pass' | 'pass_with_notes' | 'fail',
 *   primaryVerdict: 'pass' | 'pass_with_notes' | 'fail',
 *   secondaryVerdict: 'pass' | 'pass_with_notes' | 'fail',
 *   summary: string,
 *   summaries: { primary: string, secondary: string },
 *   findings: object[],
 *   conflicts: Array<{ file: string, primary: string, secondary: string, primaryFindings: object[], secondaryFindings: object[] }>,
 *   requirementChecks: object[],
 * }}
 */
export function mergeReviewResults(options = {}) {
  const input = isRecord(options) ? options : {}
  const primaryLabel = nonEmptyString(input.primarySource) ?? 'primary'
  const secondaryLabel = nonEmptyString(input.secondarySource) ?? 'secondary'
  const primary = isRecord(input.primary) ? input.primary : undefined
  const secondary = isRecord(input.secondary) ? input.secondary : undefined
  const primaryVerdict = effectiveSideVerdict(primary)
  const secondaryVerdict = effectiveSideVerdict(secondary)
  const verdict = VERDICT_STRICTNESS[primaryVerdict] >= VERDICT_STRICTNESS[secondaryVerdict]
    ? primaryVerdict
    : secondaryVerdict

  const byKey = new Map()
  const entries = []
  const files = new Map()
  const sides = [
    { role: 'primary', label: primaryLabel, side: primary },
    { role: 'secondary', label: secondaryLabel, side: secondary },
  ]
  for (const { role, label, side } of sides) {
    if (side === undefined) continue
    const seenOnSide = new Set()
    for (const rawFinding of Array.isArray(side.findings) ? side.findings : []) {
      if (!isRecord(rawFinding)) continue
      const key = findingIdOf(rawFinding)
      if (seenOnSide.has(key)) continue
      seenOnSide.add(key)

      const file = typeof rawFinding.file === 'string' ? normalizeFindingPath(rawFinding.file) : ''
      if (file.length > 0) {
        let bucket = files.get(file)
        if (bucket === undefined) {
          bucket = { primary: [], secondary: [] }
          files.set(file, bucket)
        }
        bucket[role].push(rawFinding)
      }

      const existing = byKey.get(key)
      if (existing === undefined) {
        const base = {
          ...rawFinding,
          id: findingIdOrComputed(rawFinding),
        }
        const entry = { finding: base, roles: new Set([role]), labels: [label] }
        byKey.set(key, entry)
        entries.push(entry)
      } else {
        existing.roles.add(role)
        if (!existing.labels.includes(label)) existing.labels.push(label)
        for (const [field, value] of Object.entries(rawFinding)) {
          if (field === 'id' || field === 'source' || field === 'sources') continue
          if (existing.finding[field] === undefined && value !== undefined) existing.finding[field] = value
        }
      }
    }
  }

  const findings = entries.map((entry) => {
    const both = entry.roles.size > 1
    const source = both
      ? 'both'
      : (entry.roles.has('primary') ? primaryLabel : secondaryLabel)
    return {
      ...entry.finding,
      source,
      sources: entry.labels.slice(),
    }
  })

  const conflicts = []
  if (primary !== undefined && secondary !== undefined) {
    for (const file of [...files.keys()].sort()) {
      const bucket = files.get(file)
      const primaryLevel = maxSeverity(bucket.primary)
      const secondaryLevel = maxSeverity(bucket.secondary)
      const primaryRank = SEVERITY_RANK[primaryLevel]
      const secondaryRank = SEVERITY_RANK[secondaryLevel]
      if (primaryRank === secondaryRank) continue
      if (Math.max(primaryRank, secondaryRank) < SEVERITY_RANK.minor) continue
      conflicts.push({
        file,
        primary: primaryLevel,
        secondary: secondaryLevel,
        primaryFindings: bucket.primary.map(conflictFinding),
        secondaryFindings: bucket.secondary.map(conflictFinding),
      })
    }
  }

  const summaries = { primary: copySummary(primary), secondary: copySummary(secondary) }
  const primaryStricter = VERDICT_STRICTNESS[primaryVerdict] >= VERDICT_STRICTNESS[secondaryVerdict]
  const preferred = primaryStricter ? summaries.primary : summaries.secondary
  const fallback = primaryStricter ? summaries.secondary : summaries.primary
  const summary = preferred.length > 0 ? preferred : fallback

  const primaryChecks = primary === undefined ? [] : copyChecks(primary.requirementChecks)
  const secondaryChecks = secondary === undefined ? [] : copyChecks(secondary.requirementChecks)

  return {
    verdict,
    primaryVerdict,
    secondaryVerdict,
    summary,
    summaries,
    findings,
    conflicts,
    requirementChecks: primaryChecks.length > 0 ? primaryChecks : secondaryChecks,
  }
}
