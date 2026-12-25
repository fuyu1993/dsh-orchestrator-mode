/*
 * Orchestrator mode — review-quality.js
 *
 * Pure helpers behind the v0.8.1 review-quality features:
 *   #6  stable finding ids, cross-round status tracking and evidence anchoring
 *   #7  executor disputes (validation, decisions, audit records)
 *   #10 structured plan steps and plan-vs-checklist checks
 *
 * Everything here is deterministic and dependency-free apart from node:crypto,
 * so the rules can be unit tested without a Host, and `review-thread.js` only
 * has to feed in the round's evidence scope and current findings.
 *
 * @module dsh-orchestrator-mode/review-quality
 */

import { createHash } from 'node:crypto'

export const FINDING_ID_PREFIX = 'f_'
export const FINDING_ID_HASH_CHARS = 12
export const FINDING_ID_PROBLEM_CHARS = 80
export const MAX_DISPUTES = 5
export const MAX_DISPUTE_REASON_CHARS = 600
export const MAX_DISPUTE_EVIDENCE_CHARS = 1200
export const MAX_PLAN_STEPS = 40
export const MAX_PLAN_CHECKS = 40
export const MAX_RESOLVED_FINDINGS = 6
export const MAX_RECORDED_FINDINGS = 6

export const FINDING_STATUSES = Object.freeze(['new', 'persisting', 'resolved', 'withdrawn'])
export const PLAN_CHECK_STATUSES = Object.freeze(['done', 'skipped', 'deviated'])

function clipText(value, limit) {
  const string = typeof value === 'string' ? value : String(value ?? '')
  if (string.length <= limit) return string
  return `${string.slice(0, Math.max(0, limit - 1))}…`
}

/** Repo-friendly textual path: forward slashes, no leading `./` or `/`. */
export function normalizeFindingPath(file) {
  return String(file ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
}

/** Collapse all whitespace so reflowed problem text keeps the same id. */
export function normalizeFindingProblem(problem) {
  return String(problem ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Stable finding id: hash(normalized file + severity + the first 80 characters
 * of the normalized problem), truncated to 12 hex characters with an `f_` tag.
 * The same issue reported across rounds therefore gets the same id even when
 * the line number or fix wording changes.
 */
export function findingIdOf(finding) {
  const file = normalizeFindingPath(finding?.file)
  const severity = String(finding?.severity ?? '').trim().toLowerCase()
  const problem = [...normalizeFindingProblem(finding?.problem ?? finding?.message)].slice(0, FINDING_ID_PROBLEM_CHARS).join('')
  const digest = createHash('sha256')
    .update(`${file}\n${severity}\n${problem}`)
    .digest('hex')
  return `${FINDING_ID_PREFIX}${digest.slice(0, FINDING_ID_HASH_CHARS)}`
}

/** Return a copy of the finding carrying its stable id (existing ids are kept). */
export function withFindingId(finding) {
  if (finding === null || typeof finding !== 'object') return finding
  if (typeof finding.id === 'string' && finding.id.trim().length > 0) return finding
  return { ...finding, id: findingIdOf(finding) }
}

/** Severity-independent key used to follow a finding that was downgraded. */
function problemKeyOf(finding) {
  const file = normalizeFindingPath(finding?.file)
  const problem = [...normalizeFindingProblem(finding?.problem ?? finding?.message)].slice(0, FINDING_ID_PROBLEM_CHARS).join('')
  return `${file}\n${problem}`
}

function roundsOpenOf(finding) {
  const value = Number(finding?.roundsOpen)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 1
}

/** Normalize `findingStatuses` from the reviewer reply. */
export function normalizeFindingStatuses(raw) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item === null || typeof item !== 'object') continue
    const id = typeof item.id === 'string'
      ? item.id.trim()
      : typeof item.findingId === 'string'
        ? item.findingId.trim()
        : ''
    if (id.length === 0 || seen.has(id)) continue
    const status = String(item.status ?? '').trim().toLowerCase()
    if (status !== 'resolved' && status !== 'persisting') continue
    seen.add(id)
    out.push({ id, status })
  }
  return out
}

/** Normalize `disputeDecisions` from the reviewer reply. */
export function normalizeDisputeDecisions(raw) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item === null || typeof item !== 'object') continue
    const id = typeof item.id === 'string'
      ? item.id.trim()
      : typeof item.findingId === 'string'
        ? item.findingId.trim()
        : ''
    if (id.length === 0 || seen.has(id)) continue
    const decision = String(item.decision ?? '').trim().toLowerCase()
    if (decision !== 'upheld' && decision !== 'withdrawn') continue
    seen.add(id)
    const note = typeof item.note === 'string' ? clipText(item.note.trim(), 300) : ''
    out.push({ id, decision, ...(note.length === 0 ? {} : { note }) })
  }
  return out
}

/** Canonical step label: `S1`, `S2`, … while leaving free-form labels alone. */
export function normalizePlanStepId(raw) {
  const value = String(raw ?? '').trim()
  if (value.length === 0) return ''
  const numeric = /^(?:step\s*)?#?(\d+)\s*[.)]?$/i.exec(value)
  if (numeric !== null) return `S${numeric[1]}`
  const prefixed = /^s\s*[-_.]?\s*(\d+)\s*[.):：]?$/i.exec(value)
  if (prefixed !== null) return `S${prefixed[1]}`
  return value
}

/** Normalize `planChecks` from the reviewer reply. */
export function normalizePlanChecks(raw) {
  const out = []
  const indexByStep = new Map()
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item === null || typeof item !== 'object') continue
    const step = normalizePlanStepId(item.step ?? item.id ?? item.key ?? '')
    if (step.length === 0) continue
    const status = String(item.status ?? '').trim().toLowerCase()
    if (!PLAN_CHECK_STATUSES.includes(status)) continue
    const note = typeof item.note === 'string' ? clipText(item.note.trim(), 300) : ''
    const entry = { step, status, ...(note.length === 0 ? {} : { note }) }
    const existing = indexByStep.get(step)
    if (existing === undefined) {
      indexByStep.set(step, out.length)
      out.push(entry)
    } else {
      out[existing] = entry
    }
    if (out.length >= MAX_PLAN_CHECKS) break
  }
  return out
}

/**
 * Parse `S1. …`, `S2. …` numbered plan steps. Tolerates list bullets, bold
 * markers and a colon after the number; ignores fenced code blocks. Returns
 * `[]` when the plan uses any other numbering style (the caller keeps the raw
 * plan text in that case and nothing is blocked).
 */
export function parsePlanSteps(planText) {
  const steps = []
  const seen = new Set()
  let fenced = false
  for (const rawLine of String(planText ?? '').split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const match = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?\s*S\s*(\d+)\s*(?:\*\*|__)?\s*[.):：]\s*(?:\*\*|__)?\s*(.*?)\s*$/i.exec(rawLine)
    if (match === null) continue
    let content = match[2].trim()
    if ((content.startsWith('**') && content.endsWith('**') && content.length > 4)
      || (content.startsWith('__') && content.endsWith('__') && content.length > 4)) {
      content = content.slice(2, -2).trim()
    } else {
      content = content.replace(/\s*(?:\*\*|__)\s*$/, '').trim()
    }
    content = clipText(content, 300)
    if (content.length === 0) continue
    const id = `S${match[1]}`
    if (seen.has(id)) continue
    seen.add(id)
    steps.push({ id, text: content })
    if (steps.length >= MAX_PLAN_STEPS) break
  }
  return steps
}

/**
 * Strict validation of the Executor's `disputes` argument.
 *
 * @param {unknown} raw
 * @param {Set<string>|string[]} availableIds unresolved ids from the last round
 * @param {Set<string>|string[]} [alreadyDisputed] ids already disputed earlier
 * @returns {{ ok: true, disputes: Array<{findingId: string, reason: string, evidence?: string}> } | { ok: false, error: string }}
 */
export function validateDisputes(raw, availableIds, alreadyDisputed) {
  if (raw === undefined || raw === null) return { ok: true, disputes: [] }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'disputes must be an array of at most 5 objects: [{ findingId, reason, evidence? }].' }
  }
  if (raw.length === 0) return { ok: true, disputes: [] }
  if (raw.length > MAX_DISPUTES) {
    return { ok: false, error: `At most ${MAX_DISPUTES} disputes are allowed per review (received ${raw.length}).` }
  }
  const available = availableIds instanceof Set ? availableIds : new Set(Array.isArray(availableIds) ? availableIds : [])
  const used = alreadyDisputed instanceof Set ? alreadyDisputed : new Set(Array.isArray(alreadyDisputed) ? alreadyDisputed : [])
  const disputes = []
  const seen = new Set()
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    const label = `disputes[${index}]`
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `${label} must be an object with findingId, reason and optional evidence.` }
    }
    const findingId = typeof item.findingId === 'string' ? item.findingId.trim() : ''
    if (findingId.length === 0) {
      return { ok: false, error: `${label}.findingId is required: pass the id of an unresolved finding from the previous review round.` }
    }
    const reason = typeof item.reason === 'string' ? item.reason.trim() : ''
    if (reason.length === 0) {
      return { ok: false, error: `${label}.reason is required and cannot be empty.` }
    }
    const reasonChars = [...reason].length
    if (reasonChars > MAX_DISPUTE_REASON_CHARS) {
      return { ok: false, error: `${label}.reason is ${reasonChars} characters; the limit is ${MAX_DISPUTE_REASON_CHARS}.` }
    }
    if (item.evidence !== undefined && item.evidence !== null && typeof item.evidence !== 'string') {
      return { ok: false, error: `${label}.evidence must be a string when provided.` }
    }
    if (used.has(findingId) || seen.has(findingId)) {
      return {
        ok: false,
        error: `Finding ${JSON.stringify(findingId)} was already disputed and cannot be disputed again. Each finding may be disputed only once.`,
      }
    }
    if (!available.has(findingId)) {
      return {
        ok: false,
        error: `${label}.findingId ${JSON.stringify(findingId)} is not an unresolved finding from the previous review round.${available.size === 0 ? ' There are no unresolved previous findings to dispute.' : ` Available ids: ${[...available].join(', ')}.`}`,
      }
    }
    const evidence = typeof item.evidence === 'string' ? clipText(item.evidence.trim(), MAX_DISPUTE_EVIDENCE_CHARS) : ''
    seen.add(findingId)
    disputes.push({ findingId, reason, ...(evidence.length === 0 ? {} : { evidence }) })
  }
  return { ok: true, disputes }
}

/**
 * Check whether one finding is anchored in this round's evidence. Findings
 * without a `file` are not judged (anchoring needs a location). Findings with a
 * file outside the evidence scope, or a line beyond the real end of the file,
 * get `anchored: false` and a human-readable `anchorReason`.
 *
 * @param {object} finding
 * @param {{ scope?: Set<string> | string[], lineCountOf?: (path: string) => number | undefined, normalizePath?: (path: string) => string }} [options]
 */
export function anchorFinding(finding, options = {}) {
  if (finding === null || typeof finding !== 'object') return finding
  const base = { ...finding }
  delete base.anchored
  delete base.anchorReason
  if (typeof base.file !== 'string' || base.file.trim().length === 0) return base
  const normalizePath = typeof options.normalizePath === 'function' ? options.normalizePath : normalizeFindingPath
  const scope = options.scope instanceof Set ? options.scope : new Set(Array.isArray(options.scope) ? options.scope : [])
  const file = normalizePath(base.file.trim())
  if (!scope.has(file)) {
    return { ...base, anchored: false, anchorReason: `file is not part of this round's evidence: ${file}` }
  }
  if (typeof base.line === 'number' && Number.isFinite(base.line)) {
    if (!Number.isInteger(base.line) || base.line < 1) {
      return { ...base, anchored: false, anchorReason: `line ${base.line} is not a valid line number in ${file}` }
    }
    const count = typeof options.lineCountOf === 'function' ? options.lineCountOf(file) : undefined
    if (typeof count !== 'number' || !Number.isFinite(count)) {
      return { ...base, anchored: false, anchorReason: `file could not be read to verify line ${base.line}: ${file}` }
    }
    if (base.line > count) {
      return {
        ...base,
        anchored: false,
        anchorReason: `line ${base.line} exceeds ${file} (${count} line${count === 1 ? '' : 's'})`,
      }
    }
  }
  return { ...base, anchored: true }
}

/**
 * Paths the runtime printed in its evidence header, used alongside the
 * structured maps so non-git workspaces are anchored too.
 */
export function extractEvidencePaths(text) {
  const paths = new Set()
  let mode
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*Changed files:\s*$/.test(line)) {
      mode = 'changed'
      continue
    }
    if (/^\s*Files \(path:bytes:mtimeMs\):\s*$/.test(line)) {
      mode = 'snapshot'
      continue
    }
    if (mode === undefined) continue
    if (line.trim().length === 0) {
      mode = undefined
      continue
    }
    const match = /^\s{2,}(.+?)\s*$/.exec(line)
    if (match === null) {
      mode = undefined
      continue
    }
    let value = match[1].trim()
    if (mode === 'snapshot') value = value.replace(/:\d+:\d+(?:\.\d+)?$/, '')
    value = normalizeFindingPath(value)
    if (value.length > 0) paths.add(value)
  }
  return paths
}

/**
 * Merge this round's findings with the previous unresolved list.
 *
 * - A current finding whose id matches a previous one → persisting, roundsOpen + 1.
 * - A previous finding the reviewer marked `resolved` → resolvedFindings (not
 *   part of the gate).
 * - A previous finding the reviewer marked `persisting`, or left out of the
 *   status list entirely, → carried forward as persisting, roundsOpen + 1.
 * - A previous finding simply omitted when the reply has no `findingStatuses`
 *   field at all (old-style JSON) is dropped, preserving pre-v0.8.1 behaviour.
 * - Executor disputes: `withdrawn` removes the finding from the active list and
 *   keeps it for audit; `upheld` (the default for a missing decision) keeps it
 *   and tags the finding with `dispute`.
 * - Anchoring: findings with an unanchored file/line get `anchored: false` plus
 *   `anchorReason`; a `major` unanchored for two consecutive rounds is
 *   downgraded to `minor` (with `downgradedFrom` / `downgradeNote`). A blocker
 *   is never downgraded automatically.
 *
 * @returns {{
 *   findings: object[],
 *   resolvedFindings: object[],
 *   disputes: object[],
 *   protocolActive: boolean,
 *   adjusted: boolean,
 *   downgraded: object[],
 *   unanchored: object[],
 * }}
 */
export function mergeReviewRound(options = {}) {
  const previousList = (Array.isArray(options.previous) ? options.previous : [])
    .filter(finding => finding !== null && typeof finding === 'object')
    .map(finding => withFindingId(finding))
  const previousById = new Map(previousList.map(finding => [finding.id, finding]))
  // A downgraded finding keeps the id computed from its original (major)
  // severity. When the reviewer reports it again as major, its freshly computed
  // id no longer matches, so fall back to a severity-independent problem key.
  const previousDowngradedByProblem = new Map()
  for (const finding of previousList) {
    if (typeof finding.downgradedFrom === 'string') previousDowngradedByProblem.set(problemKeyOf(finding), finding)
  }

  const protocolActive = Array.isArray(options.findingStatuses)
  const statusById = new Map()
  for (const item of Array.isArray(options.findingStatuses) ? options.findingStatuses : []) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.id === 'string' && (item.status === 'resolved' || item.status === 'persisting')) {
      statusById.set(item.id, item.status)
    }
  }

  const matchedPrevious = new Set()
  const active = []
  for (const raw of Array.isArray(options.current) ? options.current : []) {
    if (raw === null || typeof raw !== 'object') continue
    const finding = withFindingId(raw)
    active.push(finding)
  }
  // Resolve previous matches after collecting this round's findings.
  for (let index = 0; index < active.length; index += 1) {
    const finding = active[index]
    let before = previousById.get(finding.id)
    if (before === undefined) {
      const candidate = previousDowngradedByProblem.get(problemKeyOf(finding))
      if (candidate !== undefined && !matchedPrevious.has(candidate.id)) before = candidate
    }
    if (before === undefined || matchedPrevious.has(before.id)) {
      active[index] = { ...finding, status: 'new', roundsOpen: 1 }
      continue
    }
    matchedPrevious.add(before.id)
    active[index] = {
      ...finding,
      id: before.id,
      status: 'persisting',
      roundsOpen: roundsOpenOf(before) + 1,
      ...(typeof before.unanchoredRounds === 'number' ? { unanchoredRounds: before.unanchoredRounds } : {}),
      ...(typeof before.downgradedFrom === 'string' ? { downgradedFrom: before.downgradedFrom } : {}),
      ...(typeof before.downgradeNote === 'string' ? { downgradeNote: before.downgradeNote } : {}),
      ...(finding.dispute === undefined && before.dispute !== undefined ? { dispute: before.dispute } : {}),
    }
  }

  const resolvedFindings = []
  for (const before of previousList) {
    if (matchedPrevious.has(before.id)) continue
    const declared = statusById.get(before.id)
    if (declared === 'resolved') {
      resolvedFindings.push({
        ...before,
        status: 'resolved',
        roundsOpen: roundsOpenOf(before),
        resolvedRound: Number.isFinite(options.round) ? options.round : 1,
      })
    } else if (protocolActive) {
      active.push({
        ...before,
        status: 'persisting',
        roundsOpen: roundsOpenOf(before) + 1,
        carriedForward: true,
      })
    }
    // Legacy reply: no `findingStatuses` field at all — earlier findings that
    // were not re-listed are dropped just like before v0.8.1.
  }

  // --- executor disputes -----------------------------------------------------
  const decisionById = new Map()
  for (const item of Array.isArray(options.disputeDecisions) ? options.disputeDecisions : []) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.id === 'string' && (item.decision === 'upheld' || item.decision === 'withdrawn')) {
      decisionById.set(item.id, item)
    }
  }
  const disputes = []
  for (const dispute of Array.isArray(options.disputes) ? options.disputes : []) {
    if (dispute === null || typeof dispute !== 'object') continue
    const id = typeof dispute.findingId === 'string' ? dispute.findingId.trim() : ''
    const before = previousById.get(id)
    if (id.length === 0 || before === undefined) continue
    const decided = decisionById.get(id)
    const decision = decided?.decision === 'withdrawn' ? 'withdrawn' : 'upheld'
    const note = typeof decided?.note === 'string' ? decided.note.trim() : ''
    disputes.push({
      findingId: id,
      reason: clipText(dispute.reason, MAX_DISPUTE_REASON_CHARS),
      ...(typeof dispute.evidence === 'string' && dispute.evidence.length > 0
        ? { evidence: clipText(dispute.evidence, MAX_DISPUTE_EVIDENCE_CHARS) }
        : {}),
      decision,
      ...(note.length === 0 ? {} : { note }),
    })
    const activeIndex = active.findIndex(finding => finding.id === id)
    const resolvedIndex = resolvedFindings.findIndex(finding => finding.id === id)
    const disputeTag = { status: decision, reason: String(dispute.reason ?? ''), ...(note.length === 0 ? {} : { note }) }
    if (decision === 'withdrawn') {
      const removed = activeIndex >= 0 ? active.splice(activeIndex, 1)[0] : undefined
      if (resolvedIndex >= 0) {
        resolvedFindings[resolvedIndex] = { ...resolvedFindings[resolvedIndex], dispute: disputeTag }
      } else {
        resolvedFindings.push({
          ...(removed ?? before),
          status: 'withdrawn',
          roundsOpen: roundsOpenOf(before),
          resolvedRound: Number.isFinite(options.round) ? options.round : 1,
          dispute: disputeTag,
        })
      }
    } else if (activeIndex >= 0) {
      active[activeIndex] = { ...active[activeIndex], dispute: disputeTag }
    } else if (resolvedIndex >= 0) {
      resolvedFindings[resolvedIndex] = { ...resolvedFindings[resolvedIndex], dispute: disputeTag }
    } else {
      // Upheld but the reviewer omitted the finding in a legacy reply: the
      // dispute itself keeps it open.
      active.push({
        ...before,
        status: 'persisting',
        roundsOpen: roundsOpenOf(before) + 1,
        carriedForward: true,
        dispute: disputeTag,
      })
    }
  }

  // --- evidence anchoring and automatic downgrade ---------------------------
  const scope = options.scope instanceof Set
    ? options.scope
    : new Set(Array.isArray(options.scope) ? options.scope : [])
  const lineCountOf = typeof options.lineCountOf === 'function' ? options.lineCountOf : undefined
  const normalizePath = typeof options.normalizePath === 'function' ? options.normalizePath : normalizeFindingPath
  const downgraded = []
  const unanchored = []
  let adjusted = false
  if (resolvedFindings.length > 0 || disputes.some(dispute => dispute.decision === 'withdrawn')) adjusted = true
  const findings = active.map((finding) => {
    const next = anchorFinding(finding, { scope, lineCountOf, normalizePath })
    const previousRounds = Number.isFinite(finding.unanchoredRounds) && finding.unanchoredRounds > 0
      ? Math.floor(finding.unanchoredRounds)
      : 0
    if (next.anchored === false) {
      const rounds = previousRounds + 1
      const anchored = { ...next, unanchoredRounds: rounds }
      if (anchored.severity === 'major' && rounds >= 2) {
        anchored.severity = 'minor'
        anchored.downgradedFrom = 'major'
        anchored.downgradeNote = `Downgraded major → minor: ${anchored.anchorReason} (unanchored for ${rounds} consecutive rounds).`
        downgraded.push(anchored)
        adjusted = true
      }
      unanchored.push(anchored)
      return anchored
    }
    if (next.anchored === true) {
      const anchored = { ...next, unanchoredRounds: 0 }
      delete anchored.anchorReason
      // A later round that anchors the file again lets the reviewer restore the
      // original major severity without dragging a stale downgrade label along.
      if (anchored.severity === 'major' && anchored.downgradedFrom === 'major') {
        delete anchored.downgradedFrom
        delete anchored.downgradeNote
      }
      return anchored
    }
    delete next.unanchoredRounds
    return next
  })

  // A synthetic finding stands in for a raw `fail` with no listed findings.
  // Once statuses/disputes/downgrades changed this round, that placeholder must
  // not override the recomputed verdict (e.g. the only major was withdrawn).
  const finalFindings = adjusted ? findings.filter(finding => finding.synthetic !== true) : findings
  return {
    findings: finalFindings,
    resolvedFindings,
    disputes,
    protocolActive,
    adjusted,
    downgraded,
    unanchored,
  }
}

/**
 * Deterministic gate verdict recomputation after findings were merged, resolved,
 * downgraded or withdrawn. Mirrors `parseReviewVerdict`'s rules:
 * blocker/major or a missing requirement check always fail. When adjustments
 * removed the severe findings, the reviewer's original `fail` is no longer
 * binding (so a withdrawn sole major can pass); otherwise a raw `fail` stays.
 */
export function recomputeVerdict(options = {}) {
  const findings = Array.isArray(options.findings) ? options.findings : []
  const checks = Array.isArray(options.requirementChecks) ? options.requirementChecks : []
  const rawVerdict = String(options.rawVerdict ?? '').trim().toLowerCase()
  const adjusted = options.adjusted === true
  // Placeholders synthesized from a raw fail/summary must not survive an
  // adjustment that already resolved/withdrew/downgraded the real findings.
  const active = adjusted ? findings.filter(finding => finding?.synthetic !== true) : findings
  const hasSevere = active.some(finding => finding?.severity === 'blocker' || finding?.severity === 'major')
  const hasMissing = checks.some(check => check?.status === 'missing')
  if (hasSevere || hasMissing) return 'fail'
  if (rawVerdict === 'fail' && !adjusted) return 'fail'
  if (active.length > 0) return 'pass_with_notes'
  if (adjusted) return checks.some(check => check?.status === 'partial') ? 'pass_with_notes' : 'pass'
  if (rawVerdict === 'pass_with_notes') return 'pass_with_notes'
  if (rawVerdict === 'pass') return 'pass'
  return 'fail'
}

/**
 * Panel/record-safe copy of one finding: keeps the new tracking fields while
 * bounding the free text so the shared orchestration record stays small.
 */
export function compactFinding(finding) {
  if (finding === null || typeof finding !== 'object') return undefined
  const problem = clipText(String(finding.problem ?? ''), 200)
  if (problem.length === 0) return undefined
  const out = {
    severity: typeof finding.severity === 'string' && finding.severity.length > 0 ? finding.severity : 'major',
    ...(typeof finding.id === 'string' && finding.id.length > 0 ? { id: finding.id } : {}),
    ...(typeof finding.file === 'string' && finding.file.length > 0 ? { file: finding.file } : {}),
    ...(typeof finding.line === 'number' && Number.isFinite(finding.line) ? { line: finding.line } : {}),
    problem,
    ...(typeof finding.fix === 'string' && finding.fix.length > 0 ? { fix: clipText(finding.fix, 200) } : {}),
    ...(FINDING_STATUSES.includes(finding.status) ? { status: finding.status } : {}),
    ...(typeof finding.roundsOpen === 'number' && Number.isFinite(finding.roundsOpen) && finding.roundsOpen > 0
      ? { roundsOpen: Math.floor(finding.roundsOpen) }
      : {}),
    ...(typeof finding.anchored === 'boolean' ? { anchored: finding.anchored } : {}),
    ...(typeof finding.anchorReason === 'string' && finding.anchorReason.length > 0
      ? { anchorReason: clipText(finding.anchorReason, 240) }
      : {}),
    ...(typeof finding.unanchoredRounds === 'number' && Number.isFinite(finding.unanchoredRounds) && finding.unanchoredRounds > 0
      ? { unanchoredRounds: Math.floor(finding.unanchoredRounds) }
      : {}),
    ...(finding.downgradedFrom === 'major' ? { downgradedFrom: 'major' } : {}),
    ...(typeof finding.downgradeNote === 'string' && finding.downgradeNote.length > 0
      ? { downgradeNote: clipText(finding.downgradeNote, 300) }
      : {}),
    ...(typeof finding.resolvedRound === 'number' && Number.isFinite(finding.resolvedRound)
      ? { resolvedRound: Math.floor(finding.resolvedRound) }
      : {}),
    ...(finding.synthetic === true ? { synthetic: true } : {}),
    ...(typeof finding.source === 'string' && finding.source.length > 0 ? { source: clipText(finding.source, 40) } : {}),
    ...(Array.isArray(finding.sources) && finding.sources.length > 0
      ? { sources: finding.sources.filter(item => typeof item === 'string' && item.length > 0).slice(0, 4).map(item => clipText(item, 40)) }
      : {}),
  }
  if (finding.dispute !== null && typeof finding.dispute === 'object') {
    const status = finding.dispute.status === 'withdrawn' ? 'withdrawn' : 'upheld'
    out.dispute = {
      status,
      ...(typeof finding.dispute.reason === 'string' && finding.dispute.reason.length > 0
        ? { reason: clipText(finding.dispute.reason, 200) }
        : {}),
      ...(typeof finding.dispute.note === 'string' && finding.dispute.note.length > 0
        ? { note: clipText(finding.dispute.note, 200) }
        : {}),
    }
  }
  return out
}
