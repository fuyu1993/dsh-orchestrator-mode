/*
 * Orchestrator mode — local, opt-in history metrics.
 *
 * When the user enables metrics, each finished turn may append one sanitized
 * JSON line to `$DSH_HOME/orchestrator-mode/metrics.jsonl`. This module never
 * decides whether metrics are enabled, never reads preferences, and never
 * uploads anything: callers only invoke `appendMetric` when the user opted in.
 *
 * A strict whitelist drops unknown fields before a record is written or read,
 * so raw prompts, replies, code, requirements, summaries, findings and diffs
 * never enter the file. Fields are trimmed/clipped and numeric fields are
 * bounded: counts and amounts are non-negative finite numbers; `cost.saved`
 * and `cost.savingPercent` are allowed to be negative because an executor can
 * be more expensive than the planner.
 *
 * All file operations are synchronous, matching `state.js`, and every exported
 * file operation accepts `{ filePath }` so tests (and callers) can redirect it.
 *
 * @module dsh-orchestrator-mode/metrics
 */

import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from './state.js'

export const METRICS_FILE_MAX_BYTES = 5 * 1024 * 1024
export const METRICS_WINDOW_DAYS = 30

const METRICS_DIRECTORY = 'orchestrator-mode'
const METRICS_FILE_NAME = 'metrics.jsonl'
const MAX_ID_LENGTH = 128
const MAX_VERDICT_LENGTH = 64
const MAX_CURRENCY_LENGTH = 12
const DAY_MS = 24 * 60 * 60 * 1000

const TOKEN_ROLES = ['planner', 'executor', 'task']
const TOKEN_FIELDS = ['input', 'output', 'cached', 'cacheWrite']
const DISPUTE_FIELDS = ['total', 'upheld', 'withdrawn']

/** `$DSH_HOME/orchestrator-mode/metrics.jsonl` (resolved on every call). */
export function metricsFilePath() {
  return join(dshHome(), METRICS_DIRECTORY, METRICS_FILE_NAME)
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function clippedString(value, maxLength) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function nonNegativeInteger(value) {
  const number = nonNegativeNumber(value)
  return number === undefined ? undefined : Math.round(number)
}

function signedNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeCurrency(value) {
  if (typeof value !== 'string') return undefined
  const currency = value.trim().toUpperCase()
  if (currency.length === 0 || currency.length > MAX_CURRENCY_LENGTH) return undefined
  return currency
}

function metricTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return undefined
}

function sanitizeEndpoint(value) {
  if (!isPlainObject(value)) return undefined
  const provider = clippedString(value.provider, MAX_ID_LENGTH)
  const model = clippedString(value.model, MAX_ID_LENGTH)
  if (provider === undefined && model === undefined) return undefined
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
  }
}

function sanitizeTokenRole(value) {
  if (!isPlainObject(value)) return undefined
  const role = {}
  let hasNumericField = false
  for (const field of TOKEN_FIELDS) {
    const number = nonNegativeInteger(value[field])
    if (number === undefined) {
      role[field] = 0
    } else {
      role[field] = number
      hasNumericField = true
    }
  }
  return hasNumericField ? role : undefined
}

function sanitizeTokens(value) {
  if (!isPlainObject(value)) return undefined
  const tokens = {}
  for (const role of TOKEN_ROLES) {
    const sanitized = sanitizeTokenRole(value[role])
    if (sanitized !== undefined) tokens[role] = sanitized
  }
  return Object.keys(tokens).length === 0 ? undefined : tokens
}

function sanitizeCost(value) {
  if (!isPlainObject(value)) return undefined
  const currency = normalizeCurrency(value.currency)
  const amount = nonNegativeNumber(value.amount)
  if (currency === undefined || amount === undefined) return undefined

  const cost = { currency, amount }
  const counterfactual = nonNegativeNumber(value.counterfactual)
  if (counterfactual !== undefined) cost.counterfactual = counterfactual
  // Savings can be negative when the executor costs more than the planner.
  const saved = signedNumber(value.saved)
  if (saved !== undefined) cost.saved = saved
  const savingPercent = signedNumber(value.savingPercent)
  if (savingPercent !== undefined) cost.savingPercent = savingPercent
  return cost
}

function sanitizeDisputes(value) {
  if (!isPlainObject(value)) return undefined
  let hasNumericField = false
  const disputes = {}
  for (const field of DISPUTE_FIELDS) {
    const number = nonNegativeInteger(value[field])
    if (number === undefined) {
      disputes[field] = 0
    } else {
      disputes[field] = number
      hasNumericField = true
    }
  }
  return hasNumericField ? disputes : undefined
}

/**
 * Whitelist one metric record. Unknown fields (code, prompt, summary,
 * requirements, findings, diff, …) are always dropped, including unknown
 * fields nested inside models, tokens, cost and disputes.
 *
 * Returns a new plain object (possibly `{}` when nothing known was present), or
 * `undefined` when `record` is not a plain object. `at` may be an epoch-ms
 * number or an ISO date string; it is normalized to epoch milliseconds.
 */
export function sanitizeMetricRecord(record) {
  if (!isPlainObject(record)) return undefined
  const sanitized = {}

  const at = metricTimestamp(record.at)
  if (at !== undefined) sanitized.at = at
  const presetId = clippedString(record.presetId, MAX_ID_LENGTH)
  if (presetId !== undefined) sanitized.presetId = presetId
  const orchestrator = sanitizeEndpoint(record.orchestrator)
  if (orchestrator !== undefined) sanitized.orchestrator = orchestrator
  const executor = sanitizeEndpoint(record.executor)
  if (executor !== undefined) sanitized.executor = executor
  const reviewRounds = nonNegativeInteger(record.reviewRounds)
  if (reviewRounds !== undefined) sanitized.reviewRounds = reviewRounds
  const planWithoutEdit = nonNegativeInteger(record.planWithoutEdit)
  if (planWithoutEdit !== undefined) sanitized.planWithoutEdit = planWithoutEdit
  const verdict = clippedString(record.verdict, MAX_VERDICT_LENGTH)
  if (verdict !== undefined) sanitized.verdict = verdict
  const tokens = sanitizeTokens(record.tokens)
  if (tokens !== undefined) sanitized.tokens = tokens
  const cost = sanitizeCost(record.cost)
  if (cost !== undefined) sanitized.cost = cost
  const disputes = sanitizeDisputes(record.disputes)
  if (disputes !== undefined) sanitized.disputes = disputes

  return sanitized
}

function optionPath(options) {
  const filePath = options?.filePath
  return typeof filePath === 'string' && filePath.length > 0 ? filePath : metricsFilePath()
}

function optionMaxBytes(options) {
  const maxBytes = options?.maxBytes
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) return METRICS_FILE_MAX_BYTES
  return Math.max(1, Math.floor(maxBytes))
}

/**
 * Keep the newest complete lines of `buffer` that fit in `maxBytes`.
 * The newest line is kept even when it alone exceeds the limit, so the most
 * recent record is never lost; older lines are only dropped as whole lines.
 */
function trimToRecentLines(buffer, maxBytes) {
  const lines = []
  let start = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0x0A) continue
    lines.push(buffer.subarray(start, index + 1))
    start = index + 1
  }
  // Any trailing bytes without a newline are a partial/corrupt line: drop it.
  if (lines.length === 0) return buffer

  const kept = []
  let total = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (total + line.length > maxBytes) {
      if (kept.length === 0) kept.push(line)
      break
    }
    kept.push(line)
    total += line.length
  }
  return Buffer.concat(kept.reverse())
}

/**
 * Append one sanitized metric record as a JSON line (with trailing newline).
 *
 * Creates the parent directory when needed. `options.maxBytes` defaults to
 * `METRICS_FILE_MAX_BYTES`; when the appended file would exceed it, older
 * complete lines are dropped from the front so only the most recent lines
 * remain and the file stays at or below the limit. If the newest line alone is
 * larger than `maxBytes`, that single line is kept as the whole file (still
 * valid JSONL, still newline-terminated).
 *
 * Returns the written record (with `at` stamped to `Date.now()` when missing),
 * or `undefined` when `record` is not an object.
 */
export function appendMetric(record, options = {}) {
  const sanitized = sanitizeMetricRecord(record)
  if (sanitized === undefined) return undefined
  const written = { at: sanitized.at ?? Date.now(), ...sanitized }

  const file = optionPath(options)
  const maxBytes = optionMaxBytes(options)
  const line = `${JSON.stringify(written)}\n`
  const lineBytes = Buffer.byteLength(line, 'utf8')

  mkdirSync(dirname(file), { recursive: true })
  let existing = Buffer.alloc(0)
  try {
    existing = readFileSync(file)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }

  // Never concatenate a new record onto a partial existing last line: add the
  // separator first so the new record stays parseable while the old partial
  // line is simply skipped by readers.
  const needsSeparator = existing.length > 0 && existing[existing.length - 1] !== 0x0A
  const prefix = needsSeparator ? Buffer.concat([existing, Buffer.from('\n')]) : existing

  if (prefix.length + lineBytes <= maxBytes) {
    appendFileSync(file, `${needsSeparator ? '\n' : ''}${line}`)
    return written
  }

  const combined = Buffer.concat([prefix, Buffer.from(line, 'utf8')])
  writeFileSync(file, trimToRecentLines(combined, maxBytes))
  return written
}

/**
 * Read valid metric rows in file order. Missing files return `[]`; malformed
 * JSON, non-object lines, unknown-field-only rows and rows without a valid
 * `at` are skipped. Every returned row is passed through the whitelist again.
 */
export function readMetrics(options = {}) {
  const file = optionPath(options)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)

  const rows = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const sanitized = sanitizeMetricRecord(parsed)
    if (sanitized === undefined || typeof sanitized.at !== 'number') continue
    rows.push(sanitized)
  }
  return rows
}

/** Delete the metrics file. A missing file (or missing parent) is not an error. */
export function clearMetrics(options = {}) {
  try {
    unlinkSync(optionPath(options))
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }
  return true
}

function endpointLabel(endpoint) {
  if (endpoint === undefined || endpoint === null) return 'unknown'
  const provider = endpoint.provider
  const model = endpoint.model
  if (provider !== undefined && model !== undefined) return `${provider}/${model}`
  if (model !== undefined) return model
  if (provider !== undefined) return `${provider}/*`
  return 'unknown'
}

function metricGroupKey(row) {
  if (row.presetId !== undefined) return row.presetId
  const executor = row.executor === undefined ? 'none' : endpointLabel(row.executor)
  return `models:${endpointLabel(row.orchestrator)} -> ${executor}`
}

function mergeEndpoint(current, next) {
  if (next === undefined) return current
  const merged = { ...(current ?? {}) }
  if (merged.provider === undefined && next.provider !== undefined) merged.provider = next.provider
  if (merged.model === undefined && next.model !== undefined) merged.model = next.model
  return Object.keys(merged).length === 0 ? null : merged
}

function roundTo(value, factor) {
  return Math.round(value * factor) / factor
}

function percent(part, whole) {
  if (!(whole > 0)) return null
  return roundTo(Math.min(100, (part / whole) * 100), 10)
}

function validNow(now) {
  if (now instanceof Date) {
    const time = now.getTime()
    return Number.isFinite(time) ? time : Date.now()
  }
  return typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
}

/**
 * Aggregate records inside the trailing window `[now - days*DAY, now]`.
 *
 * Groups by `presetId`; records without one are grouped by their orchestrator +
 * executor models and receive a `models:<orch> -> <exec>` key. Groups sort by
 * task count descending, then key ascending.
 *
 * Per group:
 *   - `tasks`: number of in-window records
 *   - `firstPassRate` (0..100, 1 decimal): reviewRounds <= 1 (missing = 0) and
 *     verdict `pass` / `pass_with_notes`, divided by all tasks
 *   - `avgReviewRounds` (2 decimals): average over all tasks (missing = 0)
 *   - `cacheHitRate` (0..100, 1 decimal, or null): total cached tokens divided
 *     by total input tokens (uncached input + cached + cacheWrite), summed over
 *     every `tokens.planner` / `tokens.executor` / `tokens.task` role present
 *   - `avgCost` (8 decimals, or null): mean `cost.amount` over records that
 *     carry a cost; `currency` is the shared currency, or null when no cost was
 *     recorded or currencies are mixed
 *   - totals (`totalInputTokens`, `totalCachedTokens`, `totalOutputTokens`,
 *     `totalCacheWriteTokens`) and `costCount` expose the denominators
 */
export function aggregateMetrics(rows, { now = Date.now(), days = 30 } = {}) {
  const nowMs = validNow(now)
  const windowDays = typeof days === 'number' && Number.isFinite(days) && days > 0 ? days : METRICS_WINDOW_DAYS
  const cutoff = nowMs - windowDays * DAY_MS

  const groups = new Map()
  for (const raw of Array.isArray(rows) ? rows : []) {
    const row = sanitizeMetricRecord(raw)
    if (row === undefined || typeof row.at !== 'number') continue
    if (row.at < cutoff || row.at > nowMs) continue

    const key = metricGroupKey(row)
    let group = groups.get(key)
    if (group === undefined) {
      group = {
        key,
        presetId: row.presetId ?? null,
        orchestrator: null,
        executor: null,
        tasks: 0,
        firstPass: 0,
        reviewRoundsSum: 0,
        planWithoutEditSum: 0,
        totalInputTokens: 0,
        totalCachedTokens: 0,
        totalOutputTokens: 0,
        totalCacheWriteTokens: 0,
        costAmountSum: 0,
        costCount: 0,
        currencies: new Set(),
      }
      groups.set(key, group)
    }
    group.orchestrator = mergeEndpoint(group.orchestrator, row.orchestrator)
    group.executor = mergeEndpoint(group.executor, row.executor)

    group.tasks += 1
    const rounds = row.reviewRounds ?? 0
    group.reviewRoundsSum += rounds
    group.planWithoutEditSum += row.planWithoutEdit ?? 0
    const verdict = typeof row.verdict === 'string' ? row.verdict.toLowerCase() : undefined
    if (rounds <= 1 && (verdict === 'pass' || verdict === 'pass_with_notes')) group.firstPass += 1

    if (row.tokens !== undefined) {
      for (const role of TOKEN_ROLES) {
        const tokens = row.tokens[role]
        if (tokens === undefined) continue
        group.totalInputTokens += tokens.input + tokens.cached + tokens.cacheWrite
        group.totalCachedTokens += tokens.cached
        group.totalOutputTokens += tokens.output
        group.totalCacheWriteTokens += tokens.cacheWrite
      }
    }

    if (row.cost !== undefined) {
      group.costAmountSum += row.cost.amount
      group.costCount += 1
      group.currencies.add(row.cost.currency)
    }
  }

  const result = []
  for (const group of groups.values()) {
    const tasks = group.tasks
    const currency = group.costCount > 0 && group.currencies.size === 1 ? [...group.currencies][0] : null
    result.push({
      key: group.key,
      presetId: group.presetId,
      orchestrator: group.orchestrator,
      executor: group.executor,
      tasks,
      firstPassRate: percent(group.firstPass, tasks),
      avgReviewRounds: roundTo(group.reviewRoundsSum / tasks, 100),
      planWithoutEdit: group.planWithoutEditSum,
      planWithoutEditRate: percent(group.planWithoutEditSum, tasks),
      cacheHitRate: percent(group.totalCachedTokens, group.totalInputTokens),
      avgCost: group.costCount > 0 ? roundTo(group.costAmountSum / group.costCount, 1e8) : null,
      currency,
      totalInputTokens: group.totalInputTokens,
      totalCachedTokens: group.totalCachedTokens,
      totalOutputTokens: group.totalOutputTokens,
      totalCacheWriteTokens: group.totalCacheWriteTokens,
      costCount: group.costCount,
    })
  }
  result.sort((left, right) => (
    right.tasks - left.tasks
    || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
  ))
  return result
}
