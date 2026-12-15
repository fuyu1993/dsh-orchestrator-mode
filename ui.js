/*
 * Orchestrator mode — Host half of the selector & live status API.
 *
 * Endpoints (loopback-only):
 *   GET  /api/orchestrator-mode/state?sessionId=…[&refresh=1][&providers=0]
 *   GET  /api/orchestrator-mode/events?sessionId=…
 *   GET  /api/orchestrator-mode/orchestration?sessionId=…
 *   POST /api/orchestrator-mode/select
 *
 * @module dsh-orchestrator-mode/ui
 */

import {
  ADVANCED_BOUNDS,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_PROFILES,
  ORCH_ROLE_IDS,
  cacheHitRate,
  freshStore,
  getLiveStatus,
  getOrchestratorControls,
  getRuntimeDefaults,
  getSessionOrchestration,
  getTaskUsage,
  getTurnPlannerUsage,
  normalizeAdvanced,
  normalizeBoolean,
  normalizeRoleEfforts,
  normalizeSelection,
  readProfiles,
  resolveEffectiveConfig,
  writeProfiles,
  subscribeLiveStatus,
  totalInputTokens,
  writeOrchestratorPreference,
} from './state.js'
import { cachedModelInfo, describeAllProviders } from './model-catalogue.js'

export const name = 'orchestrator-mode-api'
export const inject = ['webServer']

const MAX_BODY = 16 * 1024
const CATALOGUE_TTL_MS = 60_000
const ORCH_PROVIDER_CONCURRENCY = 3
const SELECT_INFO_TIMEOUT_MS = 2_000

function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sameOrigin(req) {
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0 || origin === 'null') return true
  let scheme
  let host
  try {
    const parsed = new URL(origin)
    scheme = parsed.protocol
    host = parsed.hostname.replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (scheme !== 'http:' && scheme !== 'https:') {
    const requestHost = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    return requestHost === '127.0.0.1' || requestHost === 'localhost' || requestHost === '::1'
  }
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('body too large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('invalid JSON body')
  }
}

function rootSessionIdOf(ctx, session) {
  if (session === undefined) return undefined
  let header = session.header
  if (header === undefined) return undefined
  const seen = new Set([header.id])
  const sessions = ctx.get('sessions')
  while (header.parentSession !== undefined && !seen.has(header.parentSession)) {
    const parent = sessions?.get(header.parentSession)
    if (parent === undefined) return header.parentSession
    seen.add(parent.header.id)
    header = parent.header
  }
  return header.id
}

/**
 * Live, non-blank conversations that already run in Orchestrator mode.
 *
 * They may resolve their model from the global default without ever having
 * written a `store.sessions` entry. Before a global default moves, these ids are
 * handed to `pinSessionsToCurrentGlobal` so such a conversation is frozen at the
 * value it is actually using instead of being silently re-pointed.
 */
function activeOrchestratorSessionIds(ctx) {
  let list
  try {
    const sessions = ctx.get('sessions')
    if (typeof sessions?.list !== 'function') return []
    list = sessions.list()
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  const ids = []
  for (const session of list) {
    const header = session?.header
    if (typeof header?.id !== 'string' || header.id.length === 0) continue
    if (header.parentSession !== undefined) continue
    try {
      const { preset, isBlank } = inspectSession(session)
      if (preset !== 'orchestrator' || isBlank === true) continue
    } catch {
      continue
    }
    ids.push(header.id)
  }
  return ids
}

/**
 * Fold one session event into the inspection state.
 * Shared by the cold full scan and the incremental tail scan.
 */
function applyInspectionEvent(state, event) {
  if (event?.type === 'agent-preset/selected') {
    const value = event.data?.agentPreset
    if (typeof value === 'string' && value.length > 0) state.preset = value
    return
  }
  if (event?.type === 'model/selection') {
    const value = event.data
    if (value !== null && typeof value === 'object' && typeof value.model === 'string') {
      state.sessionModel = {
        ...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
        model: value.model,
        ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0
          ? { reasoningEffort: value.reasoningEffort }
          : {}),
      }
    }
    return
  }
  if (event?.type === 'user/message') {
    state.isBlank = false
    if (event.data?.source?.form !== 'notice' && event.data?.message?.source?.form !== 'notice') {
      state.userMessageCount = (state.userMessageCount ?? 0) + 1
    }
    return
  }
  if (event?.type === 'turn/start' || event?.type === 'assistant/message') {
    state.isBlank = false
  }
}

// Incremental inspection state per session: `{ seq, key, preset, isBlank, sessionModel, userMessageCount }`.
// A `/state` poll usually arrives with a handful of new events; folding only that
// tail keeps a long conversation from re-copying its whole log every few seconds.
const inspectionStates = new Map()
const INSPECTION_STATE_LIMIT = 100

function rememberInspection(key, state) {
  inspectionStates.set(key, state)
  if (inspectionStates.size > INSPECTION_STATE_LIMIT) {
    const oldest = inspectionStates.keys().next().value
    if (oldest !== undefined && oldest !== key) inspectionStates.delete(oldest)
  }
  return state
}

/**
 * Inspect session events to determine the active preset, whether the conversation
 * has started (`isBlank`), the session's live native Executor model (`model/selection`),
 * and the count of real user-authored messages.
 *
 * Production Sessions expose `seq` + `eventAt`, so only the events appended since
 * the previous call are read; a Session without them falls back to one snapshot.
 */
function inspectSession(session) {
  if (session === undefined) return { preset: undefined, isBlank: true, sessionModel: undefined, userMessageCount: 0 }
  const key = sessionKeyOf(session)
  const headerPreset = session.header?.agentPreset

  if (typeof session.eventAt === 'function' && typeof session.seq === 'number') {
    const seq = session.seq
    const cached = key === undefined ? undefined : inspectionStates.get(key)
    if (cached !== undefined && cached.seq === seq && cached.headerPreset === headerPreset) {
      return {
        preset: cached.preset,
        isBlank: cached.isBlank,
        sessionModel: cached.sessionModel,
        userMessageCount: cached.userMessageCount ?? 0,
      }
    }
    const state = cached === undefined || cached.headerPreset !== headerPreset || cached.seq > seq
      ? { seq: 0, preset: headerPreset, isBlank: true, sessionModel: undefined, userMessageCount: 0 }
      : { ...cached, userMessageCount: cached.userMessageCount ?? 0 }
    try {
      for (let cursor = state.seq; cursor < seq; cursor += 1) {
        applyInspectionEvent(state, session.eventAt(cursor))
      }
      state.seq = seq
      if (key !== undefined) rememberInspection(key, { ...state, headerPreset })
      return {
        preset: state.preset,
        isBlank: state.isBlank,
        sessionModel: state.sessionModel,
        userMessageCount: state.userMessageCount,
      }
    } catch {
      // Fall through to the snapshot reader.
    }
  }

  const state = { preset: headerPreset, isBlank: true, sessionModel: undefined, userMessageCount: 0 }
  try {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (const event of events) applyInspectionEvent(state, event)
  } catch {
    // Fall back to header only.
  }
  return {
    preset: state.preset,
    isBlank: state.isBlank,
    sessionModel: state.sessionModel,
    userMessageCount: state.userMessageCount,
  }
}

// ---------------------------------------------------------------------------
// Orchestration panel snapshot: seats, plan, checklist and step flow
// ---------------------------------------------------------------------------
//
// The panel mirrors dsh-agy-link's orchestration page, but the two halves of
// this plugin record different things: `index.js` owns the authoritative plan,
// decisions and review trail of the preset runtime, while the executor's tool
// steps and todo checklist live in the root Session's event log. This route
// merges both, so the browser only polls one small JSON document.

const ORCH_EVENT_TAIL = 480
const ORCH_FULL_SCAN_LIMIT = 8000
const ORCH_STEP_LIMIT = 80
const ORCH_PLAN_MAX_CHARS = 8000
const ORCH_DECISION_MAX_CHARS = 600
const ORCH_DECISION_LIMIT = 4
const ORCH_FINDING_LIMIT = 6
const ORCH_REVIEW_HISTORY_LIMIT = 5
const ORCH_BRIEF_MAX_CHARS = 120
const ORCH_TODO_MAX_ITEMS = 60
const ORCH_SCAN_CACHE_LIMIT = 40
const ORCH_MODEL_NAME_TTL_MS = 60_000

const ORCH_TOOL_BRIEF_FIELDS = {
  bash: ['command'],
  pwsh: ['command'],
  terminal_send: ['text'],
  read: ['file_path'],
  write: ['file_path'],
  edit: ['file_path'],
  apply_patch: ['input'],
  grep: ['pattern', 'path'],
  glob: ['pattern', 'path'],
  orchestrator_plan: ['summary'],
  orchestrator_decide: ['question'],
  orchestrator_review: ['summary', 'verification'],
  orchestrator_select: ['role'],
  subagent: ['description'],
  subagent_fork: ['description'],
  workflow: ['description'],
}

function clipText(value, max) {
  if (typeof value !== 'string') return ''
  const normalized = value
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, Math.max(0, max - 1))}…`
}

function oneLine(value, max) {
  return clipText(String(value ?? '').replace(/\s+/g, ' ').trim(), max)
}

function sessionKeyOf(session) {
  return session?.header?.id ?? session?.id
}

/**
 * A bounded tail of the session log.
 *
 * Production Sessions expose `seq` and `eventAt`, so the panel reads only the
 * newest events; the fake Sessions in tests expose `snapshotEvents`, which the
 * fallback accepts.
 */
function readSessionEvents(session, limit = ORCH_EVENT_TAIL) {
  if (session === undefined || session === null) return []
  try {
    if (typeof session.eventAt === 'function' && typeof session.seq === 'number') {
      const end = session.seq
      const from = Number.isFinite(limit) ? Math.max(0, end - limit) : 0
      const events = []
      for (let seq = from; seq < end; seq += 1) {
        const event = session.eventAt(seq)
        if (event !== undefined && event !== null) events.push(event)
      }
      return events
    }
  } catch {
    // Fall through to the snapshot reader.
  }
  try {
    return typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
  } catch {
    return []
  }
}

function toolResultText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const chunks = []
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') chunks.push(part.text)
  }
  return chunks.join('\n')
}

function normalizeTodoList(raw) {
  if (!Array.isArray(raw)) return undefined
  const todos = []
  for (const item of raw.slice(0, ORCH_TODO_MAX_ITEMS)) {
    const content = oneLine(item?.content, 300)
    if (content.length === 0) continue
    const status = item?.status === 'completed'
      ? 'completed'
      : item?.status === 'in_progress'
        ? 'in_progress'
        : 'pending'
    todos.push({ content, status })
  }
  return todos
}

function latestTodoList(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'todo/write') return normalizeTodoList(events[index].data?.todos)
  }
  return undefined
}

function latestToolResult(events, matches) {
  const names = new Map()
  let latest
  for (const event of events) {
    if (event?.type === 'tool/call') {
      const data = event.data
      if (typeof data?.callId === 'string' && typeof data?.name === 'string') names.set(data.callId, data.name)
      continue
    }
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    const name = typeof callId === 'string' ? names.get(callId) : undefined
    const text = toolResultText(event.data?.message)
    if (matches(name, text)) latest = { event, name, text }
  }
  return latest
}

function extractPlanText(text) {
  let body = text
  const firstBreak = body.indexOf('\n')
  if (firstBreak >= 0 && /^Orchestrator Plan\b/.test(body)) body = body.slice(firstBreak + 1)
  const cut = body.search(/\n\s*\nusage:/)
  if (cut >= 0) body = body.slice(0, cut)
  return clipText(body.trim(), ORCH_PLAN_MAX_CHARS)
}

function latestPlanFromEvents(events) {
  const found = latestToolResult(events, (name, text) => name === 'orchestrator_plan' || /^Orchestrator Plan\b/.test(text))
  if (found === undefined) return undefined
  const text = extractPlanText(found.text)
  if (text.length === 0) return undefined
  const header = /^Orchestrator Plan · ([^/]+?) \/ (.+)$/.exec(found.text)
  return {
    text,
    ...(typeof found.event.time === 'number' ? { at: found.event.time } : {}),
    ...(header === null
      ? {}
      : { provider: header[1].trim(), model: header[2].trim() }),
  }
}

function reviewSummaryFromText(text) {
  const lines = text.split('\n')
  const summary = []
  for (const line of lines.slice(1)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    if (/^(findings:|usage:|requirement checks:|orchestrator so far:|note:)/i.test(trimmed)) break
    summary.push(trimmed)
    if (summary.length >= 4) break
  }
  return oneLine(summary.join(' '), 300)
}

/**
 * Findings rendered by the runtime (`- [major] file:line problem -> Fix: …`).
 * Parsed back so a host restart can still show the failing review's details.
 */
function findingsFromReviewText(text) {
  const findings = []
  const lines = String(text ?? '').split('\n')
  const start = lines.findIndex(line => /^\s*findings:\s*$/i.test(line))
  if (start < 0) return findings
  for (const line of lines.slice(start + 1)) {
    const match = /^\s*-\s*\[(blocker|major|minor|nit)\]\s*(.+)$/i.exec(line)
    if (match === null) {
      if (line.trim().length === 0) continue
      break
    }
    const detail = match[2].trim()
    const fixAt = detail.search(/\s->\sFix:\s/i)
    findings.push({
      severity: match[1].toLowerCase(),
      problem: oneLine(fixAt < 0 ? detail : detail.slice(0, fixAt), 220),
      ...(fixAt < 0 ? {} : { fix: oneLine(detail.slice(fixAt).replace(/^\s->\sFix:\s/i, ''), 220) }),
    })
    if (findings.length >= ORCH_FINDING_LIMIT) break
  }
  return findings
}

function latestReviewFromEvents(events) {
  const history = reviewHistoryFromEvents(events, 1)
  return history.length === 0 ? undefined : history[history.length - 1]
}

/**
 * Requirement checklist rendered by the runtime (`Requirement checks: 4/5 satisfied`
 * followed by `- [partial|missing] …`). Parsed back so a host restart keeps it.
 */
function requirementsFromReviewText(text) {
  const lines = String(text ?? '').split('\n')
  let headerIndex = -1
  let match
  for (let index = 0; index < lines.length; index += 1) {
    match = /^requirement checks:\s*(\d+)\s*\/\s*(\d+)\s+satisfied/i.exec(lines[index].trim())
    if (match !== null) {
      headerIndex = index
      break
    }
  }
  if (headerIndex < 0 || match === null) return undefined
  const issues = []
  for (const line of lines.slice(headerIndex + 1)) {
    const item = /^\s*-\s*\[(partial|missing)\]\s*(.+)$/i.exec(line)
    if (item === null) {
      if (line.trim().length === 0) continue
      break
    }
    const detail = item[2].trim()
    const separator = detail.indexOf(' — ')
    issues.push({
      requirement: oneLine(separator < 0 ? detail : detail.slice(0, separator), 160),
      status: item[1].toLowerCase(),
      ...(separator < 0 ? {} : { evidence: oneLine(detail.slice(separator + 3), 200) }),
    })
    if (issues.length >= ORCH_FINDING_LIMIT) break
  }
  return {
    total: Number(match[2]) || 0,
    satisfied: Number(match[1]) || 0,
    issues,
  }
}

/** One review result parsed from its rendered tool text. */
function reviewEntryFromText(text, at) {
  const verdict = /\[PASS_WITH_NOTES\]/i.test(text)
    ? 'pass_with_notes'
    : /\[PASS\]/i.test(text)
      ? 'pass'
      : /\[FAIL\]/i.test(text)
        ? 'fail'
        : 'unknown'
  const summary = reviewSummaryFromText(text)
  const findings = findingsFromReviewText(text)
  const requirements = requirementsFromReviewText(text)
  const header = text.split('\n', 1)[0] ?? ''
  const roundMatch = /·\s*round\s+(\d+)/i.exec(header)
  const usageMatch = /usage:\s*(\d+)\s+in\s*\/\s*(\d+)\s*out(?:\s*\((\d+)%\s*cached)?/i.exec(text)
  const cacheHitRate = usageMatch !== null && usageMatch[3] !== undefined
    ? Math.min(100, Number(usageMatch[3]))
    : undefined
  return {
    verdict,
    ...(summary.length === 0 ? {} : { summary }),
    ...(findings.length === 0 ? {} : { findings }),
    ...(requirements === undefined ? {} : { requirements }),
    ...(roundMatch === null ? {} : { round: Number(roundMatch[1]) }),
    ...(cacheHitRate === undefined ? {} : { cacheHitRate }),
    ...(typeof at === 'number' ? { at } : {}),
  }
}

/** Every `orchestrator_review` result in the log, oldest first (bounded). */
function reviewHistoryFromEvents(events, limit = ORCH_REVIEW_HISTORY_LIMIT) {
  const names = new Map()
  const entries = []
  for (const event of events) {
    if (event?.type === 'tool/call') {
      const data = event.data
      if (typeof data?.callId === 'string' && typeof data?.name === 'string') names.set(data.callId, data.name)
      continue
    }
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    const name = typeof callId === 'string' ? names.get(callId) : undefined
    const text = toolResultText(event.data?.message)
    if (!(name === 'orchestrator_review' || /^Orchestrator Review\b/.test(text))) continue
    entries.push(reviewEntryFromText(text, event.time))
  }
  return entries.slice(-limit)
}

/** The newest `orchestrator_decide` outcomes, in submission order. */
function decisionsFromEvents(events) {
  const names = new Map()
  const found = []
  for (const event of events) {
    if (event?.type === 'tool/call') {
      const data = event.data
      if (typeof data?.callId === 'string' && typeof data?.name === 'string') names.set(data.callId, data.name)
      continue
    }
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    const name = typeof callId === 'string' ? names.get(callId) : undefined
    if (name !== 'orchestrator_decide') continue
    const text = toolResultText(event.data?.message)
    let body = text
    const firstBreak = body.indexOf('\n')
    if (firstBreak >= 0 && /^Orchestrator Decision\b/.test(body)) body = body.slice(firstBreak + 1)
    const cut = body.search(/\n\s*\nusage:/)
    if (cut >= 0) body = body.slice(0, cut)
    const decision = oneLine(body, ORCH_DECISION_MAX_CHARS)
    if (decision.length === 0) continue
    found.push({
      text: decision,
      ...(typeof event.time === 'number' ? { at: event.time } : {}),
    })
  }
  return found.slice(-ORCH_DECISION_LIMIT)
}

const orchestrationScanCache = new Map()

/**
 * Facts that require the whole log (the newest plan, review and todo write may
 * sit far behind the tail). Cached per session sequence so a live poll folds
 * only what the tail already covers.
 */
function fullSessionFacts(session) {
  if (session === undefined) return undefined
  const key = sessionKeyOf(session)
  const seq = typeof session.seq === 'number' ? session.seq : undefined
  if (key !== undefined) {
    const cached = orchestrationScanCache.get(key)
    if (cached !== undefined && (cached.seq === seq || Date.now() - cached.at < 30_000)) return cached
  }
  const events = readSessionEvents(session, ORCH_FULL_SCAN_LIMIT)
  const todos = latestTodoList(events)
  const plan = latestPlanFromEvents(events)
  // One pass over the whole log keeps the entire review trail, not just the
  // newest entry: after a Host restart the earlier rounds can sit far behind the
  // 480-event tail, and parsing only the latest one collapsed the panel's
  // convergence trail to a single round.
  const reviewHistory = reviewHistoryFromEvents(events, ORCH_REVIEW_HISTORY_LIMIT)
  const review = reviewHistory.length === 0 ? undefined : reviewHistory[reviewHistory.length - 1]
  const decisions = decisionsFromEvents(events)
  const facts = {
    ...(seq === undefined ? {} : { seq }),
    at: Date.now(),
    ...(todos === undefined ? {} : { todos }),
    ...(plan === undefined ? {} : { plan }),
    ...(reviewHistory.length === 0 ? {} : { reviewHistory }),
    ...(review === undefined ? {} : { review }),
    ...(decisions.length === 0 ? {} : { decisions }),
  }
  if (key !== undefined) {
    orchestrationScanCache.set(key, facts)
    if (orchestrationScanCache.size > ORCH_SCAN_CACHE_LIMIT) {
      const oldest = orchestrationScanCache.keys().next().value
      if (oldest !== undefined) orchestrationScanCache.delete(oldest)
    }
  }
  return facts
}

/** The newest turn's window, and whether it is still open. */
function latestTurnWindow(events) {
  let startIndex = -1
  let turn
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') {
      startIndex = index
      turn = events[index].data?.turn
      break
    }
  }
  const windowEvents = startIndex >= 0 ? events.slice(startIndex) : events
  let ended = false
  if (startIndex >= 0) {
    for (const event of windowEvents) {
      if (event?.type === 'turn/end' && (turn === undefined || event.data?.turn === turn)) {
        ended = true
        break
      }
    }
  }
  return {
    events: windowEvents,
    ...(typeof turn === 'number' ? { turn } : {}),
    open: typeof turn === 'number' && !ended,
    ended,
  }
}

function parseToolArguments(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

function briefOfToolCall(name, rawArguments) {
  const args = parseToolArguments(rawArguments)
  if (args === undefined) return ''
  const fields = ORCH_TOOL_BRIEF_FIELDS[name] ?? []
  for (const field of fields) {
    const value = args[field]
    if (typeof value === 'string' && value.trim().length > 0) return oneLine(value, ORCH_BRIEF_MAX_CHARS)
  }
  for (const value of Object.values(args)) {
    if (typeof value === 'string' && value.trim().length > 0) return oneLine(value, ORCH_BRIEF_MAX_CHARS)
  }
  return ''
}

function buildSteps(windowEvents, turnEnded) {
  const calls = []
  const results = new Map()
  for (let index = 0; index < windowEvents.length; index += 1) {
    const event = windowEvents[index]
    if (event?.type === 'tool/call') {
      const data = event.data
      if (typeof data?.callId !== 'string' || typeof data?.name !== 'string') continue
      calls.push({
        seq: typeof event.seq === 'number' ? event.seq : index,
        callId: data.callId,
        tool: data.name,
        args: data.arguments,
        ...(typeof event.time === 'number' ? { startedAt: event.time } : {}),
      })
    } else if (event?.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId
      if (typeof callId === 'string') results.set(callId, event)
    }
  }
  const steps = calls.map(call => {
    const result = results.get(call.callId)
    const failed = result?.data?.message?.isError === true
    const state = result === undefined
      ? (turnEnded ? 'CANCELED' : 'ACTIVE')
      : failed
        ? 'ERROR'
        : 'DONE'
    return {
      id: `${call.seq}:${call.callId}`,
      seat: call.tool.startsWith('orchestrator_') ? 'planner' : 'executor',
      tool: call.tool,
      brief: briefOfToolCall(call.tool, call.args),
      state,
      ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }),
      ...(typeof result?.time === 'number' ? { endedAt: result.time } : {}),
      // Failed steps carry their error text so the panel can expand them.
      ...(failed ? { detail: clipText(oneLine(toolResultText(result.data?.message), 400), 400) } : {}),
    }
  })
  return steps.slice(-ORCH_STEP_LIMIT)
}

// Tools that actually spend an Orchestrator LLM call. `orchestrator_models` and
// `orchestrator_select` are local and free (the latter only writes a preference
// or asks the user), so counting them made the panel overstate planner calls.
const PLANNER_LLM_TOOLS = new Set(['orchestrator_plan', 'orchestrator_decide', 'orchestrator_review'])
// `formatCallUsage` renders `N in / M out (82% cached, 12.3k cache-write)`.
const PLANNER_USAGE_RE = /usage:\s*(\d+)\s+in\s*\/\s*(\d+)\s*out(?:\s*\(([^)]*)\))?/i
const CACHED_SHARE_RE = /(\d+)\s*%\s*cached/i
const CACHE_WRITE_RE = /(\d+(?:\.\d+)?)\s*([kKmM]?)\s*cache-write/i

/** `12.3k` / `1.2M` / `840` from a usage-line suffix. */
function scaledTokens(raw, suffix) {
  const value = Number(raw)
  if (!Number.isFinite(value)) return 0
  const unit = String(suffix ?? '').toLowerCase()
  if (unit === 'k') return Math.round(value * 1_000)
  if (unit === 'm') return Math.round(value * 1_000_000)
  return Math.round(value)
}

function turnUsage(windowEvents, structuredPlanner) {
  const planner = { calls: 0, inputTokens: 0, outputTokens: 0 }
  const executor = { calls: 0, inputTokens: 0, outputTokens: 0 }
  // Kept outside `executor` so it never leaks into the panel payload: the hit
  // rate needs the uncached part, while `inputTokens` stays the total.
  let executorUncachedTokens = 0
  // Replay-only cache figures: the runtime's structured bucket is authoritative
  // when it exists, and merging these in afterwards would leave stale numbers.
  let plannerCachedTokens = 0
  let plannerCacheWriteTokens = 0
  let plannerCacheReported = false
  const callNames = new Map()
  for (const event of windowEvents) {
    if (event?.type === 'tool/call') {
      const data = event.data
      if (typeof data?.callId === 'string' && typeof data?.name === 'string') {
        callNames.set(data.callId, data.name)
        if (PLANNER_LLM_TOOLS.has(data.name)) planner.calls += 1
      }
      continue
    }
    if (event?.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId
      const name = typeof callId === 'string' ? callNames.get(callId) : undefined
      if (typeof name !== 'string' || !PLANNER_LLM_TOOLS.has(name)) continue
      const text = toolResultText(event.data?.message)
      const usage = PLANNER_USAGE_RE.exec(text)
      if (usage !== null) {
        const callInput = Number(usage[1]) || 0
        planner.inputTokens += callInput
        planner.outputTokens += Number(usage[2]) || 0
        const details = usage[3] ?? ''
        const share = details.length === 0 ? null : CACHED_SHARE_RE.exec(details)
        if (share !== null) {
          // The usage line reports the hit rate, not the byte count, so cached
          // tokens are reconstructed from this call's own total — the same ratio
          // the runtime used to print it.
          plannerCachedTokens += Math.round(callInput * (Number(share[1]) || 0) / 100)
          plannerCacheReported = true
        }
        const write = details.length === 0 ? null : CACHE_WRITE_RE.exec(details)
        if (write !== null) plannerCacheWriteTokens += scaledTokens(write[1], write[2])
      }
      continue
    }
    if (event?.type === 'assistant/message') {
      executor.calls += 1
      const usage = event.data?.usage
      if (usage !== undefined) {
        executor.inputTokens += totalInputTokens(usage)
        const uncached = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) && usage.inputTokens > 0
          ? Math.round(usage.inputTokens)
          : (typeof usage.input === 'number' && Number.isFinite(usage.input) && usage.input > 0 ? Math.round(usage.input) : 0)
        executorUncachedTokens += uncached
        executor.outputTokens += typeof usage.outputTokens === 'number' ? usage.outputTokens : 0
        if (typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens)) {
          executor.cachedTokens = (executor.cachedTokens ?? 0) + usage.cacheReadTokens
          executor.cacheReported = true
        }
        if (typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens)) {
          executor.cacheWriteTokens = (executor.cacheWriteTokens ?? 0) + usage.cacheWriteTokens
        }
        if (typeof usage.reasoningTokens === 'number' && Number.isFinite(usage.reasoningTokens)) {
          executor.thinkingTokens = (executor.thinkingTokens ?? 0) + usage.reasoningTokens
        }
      }
    }
  }
  // The runtime records every Orchestrator call (including automatic stall
  // interventions, which have no tool call) against the turn it ran in. Prefer
  // that structured bucket; fall back to the event text for older records.
  const pref = structuredPlanner
  if (pref !== undefined && pref !== null && typeof pref.calls === 'number' && pref.calls > 0) {
    planner.calls = pref.calls
    planner.inputTokens = totalInputTokens(pref)
    planner.outputTokens = pref.output ?? 0
    planner.cachedTokens = pref.cached ?? 0
    planner.cacheReported = pref.cacheReported === true
    if (typeof pref.cacheWrite === 'number' && pref.cacheWrite > 0) planner.cacheWriteTokens = pref.cacheWrite
    const hitRate = cacheHitRate(pref)
    if (hitRate !== undefined) planner.cacheHitRate = hitRate
    planner.thinkingTokens = pref.thinking ?? 0
    planner.durationMs = pref.durationMs ?? 0
  } else if (plannerCacheReported && planner.inputTokens > 0) {
    planner.cachedTokens = plannerCachedTokens
    planner.cacheReported = true
    planner.cacheHitRate = Math.min(100, Math.round((plannerCachedTokens / planner.inputTokens) * 100))
    if (plannerCacheWriteTokens > 0) planner.cacheWriteTokens = plannerCacheWriteTokens
  } else if (plannerCacheWriteTokens > 0) {
    planner.cacheWriteTokens = plannerCacheWriteTokens
  }
  // `executor.inputTokens` is already the *total* prompt size: `totalInputTokens`
  // folds uncached input, cache read and cache write into it. `cacheHitRate`
  // builds that same total from its argument, so handing it this bucket counted
  // the cached tokens twice and roughly halved the reported rate (a session at
  // 97% surfaced as 49%). Pass the raw parts instead, which is what
  // `cacheHitRate` expects.
  if (executor.calls > 0) {
    const hitRate = cacheHitRate({
      inputTokens: executorUncachedTokens,
      ...(executor.cachedTokens === undefined ? {} : { cacheReadTokens: executor.cachedTokens }),
      ...(executor.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: executor.cacheWriteTokens }),
      cacheReported: executor.cacheReported === true,
    })
    if (hitRate !== undefined) executor.cacheHitRate = hitRate
  }
  return { planner, executor }
}

const modelNameCache = new Map()

/** Reuse a provider's model list the picker already fetched. */
function seedModelNames(provider, models) {
  if (typeof provider !== 'string' || provider.length === 0 || !Array.isArray(models)) return
  modelNameCache.set(provider, { at: Date.now(), models })
  if (modelNameCache.size > 50) {
    const oldest = modelNameCache.keys().next().value
    if (oldest !== undefined && oldest !== provider) modelNameCache.delete(oldest)
  }
}

async function modelDisplayName(llm, provider, model) {
  const stored = modelNameCache.get(provider)
  const cached = stored !== undefined && Date.now() - stored.at <= ORCH_MODEL_NAME_TTL_MS ? stored : undefined
  if (cached !== undefined) {
    const hit = cached.models.find(item => item?.id === model)
    return typeof hit?.name === 'string' && hit.name.length > 0 ? hit.name : undefined
  }
  if (llm === undefined || typeof llm.listModels !== 'function') return undefined
  let entry = cached
  if (entry === undefined) {
    try {
      const models = await llm.listModels(provider)
      entry = { at: Date.now(), models: Array.isArray(models) ? models : [] }
    } catch {
      entry = { at: Date.now(), models: [] }
    }
    seedModelNames(provider, entry.models)
  }
  const hit = entry.models.find(item => item?.id === model)
  return typeof hit?.name === 'string' && hit.name.length > 0 ? hit.name : undefined
}

async function buildSeats(ctx, effective, sessionModel, usage, live, turnOpen) {
  const llm = ctx.get('llm')
  const seats = []

  const plannerSelection = effective.selection === null ? null : effective.selection
  if (plannerSelection === null || plannerSelection === undefined) {
    seats.push({ role: 'planner', ...(plannerSelection === null ? { disabled: true } : { unset: true }) })
  } else {
    const name = await modelDisplayName(llm, plannerSelection.provider, plannerSelection.model)
    seats.push({
      role: 'planner',
      provider: plannerSelection.provider,
      model: plannerSelection.model,
      ...(name === undefined ? {} : { name }),
      ...(plannerSelection.reasoningEffort === undefined ? {} : { reasoningEffort: plannerSelection.reasoningEffort }),
      calls: usage.planner.calls,
      inputTokens: usage.planner.inputTokens,
      outputTokens: usage.planner.outputTokens,
      ...(usage.planner.cachedTokens === undefined ? {} : { cachedTokens: usage.planner.cachedTokens }),
      ...(usage.planner.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.planner.cacheWriteTokens }),
      cacheReported: usage.planner.cacheReported === true,
      ...(typeof usage.planner.cacheHitRate === 'number' ? { cacheHitRate: usage.planner.cacheHitRate } : {}),
      active: live?.status === 'running',
    })
  }

  const executorSelection = sessionModel
    ?? (effective.executorSelection === null ? undefined : effective.executorSelection)
  if (executorSelection === undefined) {
    seats.push({ role: 'executor', unset: true })
  } else {
    const name = await modelDisplayName(llm, executorSelection.provider, executorSelection.model)
    const idle = live?.status !== 'running'
    seats.push({
      role: 'executor',
      provider: executorSelection.provider,
      model: executorSelection.model,
      ...(name === undefined ? {} : { name }),
      ...(executorSelection.reasoningEffort === undefined ? {} : { reasoningEffort: executorSelection.reasoningEffort }),
      calls: usage.executor.calls,
      inputTokens: usage.executor.inputTokens,
      outputTokens: usage.executor.outputTokens,
      ...(usage.executor.cachedTokens === undefined ? {} : { cachedTokens: usage.executor.cachedTokens }),
      ...(usage.executor.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.executor.cacheWriteTokens }),
      cacheReported: usage.executor.cacheReported === true,
      ...(typeof usage.executor.cacheHitRate === 'number' ? { cacheHitRate: usage.executor.cacheHitRate } : {}),
      active: idle && turnOpen,
    })
  }

  return seats
}

function planForSession(record, tailEvents, getFacts) {
  if (record?.plan?.text) return record.plan
  const fromTail = latestPlanFromEvents(tailEvents)
  if (fromTail !== undefined) return fromTail
  return getFacts()?.plan
}

function reviewForSession(record, tailEvents, getFacts) {
  const recorded = Array.isArray(record?.reviews) && record.reviews.length > 0
    ? record.reviews[record.reviews.length - 1]
    : undefined
  if (recorded !== undefined) {
    const findings = normalizeRecordedFindings(recorded.findings)
    return {
      verdict: recorded.verdict,
      ...(typeof recorded.summary === 'string' && recorded.summary.length > 0 ? { summary: recorded.summary } : {}),
      ...(findings.length === 0 ? {} : { findings }),
      ...(normalizeRecordedRequirements(recorded.requirements) === undefined
        ? {}
        : { requirements: normalizeRecordedRequirements(recorded.requirements) }),
      ...(typeof recorded.round === 'number' ? { round: recorded.round } : {}),
      ...(typeof recorded.cacheHitRate === 'number' ? { cacheHitRate: recorded.cacheHitRate } : {}),
      ...(typeof recorded.at === 'number' ? { at: recorded.at } : {}),
      ...(recorded.fallback === undefined || recorded.fallback === null
        ? {}
        : {
            fallback: {
              ...(typeof recorded.fallback.provider === 'string' ? { provider: recorded.fallback.provider } : {}),
              ...(typeof recorded.fallback.model === 'string' ? { model: recorded.fallback.model } : {}),
              ...(typeof recorded.fallback.reason === 'string' ? { reason: clipText(recorded.fallback.reason, 160) } : {}),
            },
          }),
    }
  }
  const fromTail = latestReviewFromEvents(tailEvents)
  if (fromTail !== undefined) return fromTail
  return getFacts()?.review
}

/** Most recent review rounds for the panel's convergence trail (oldest first). */
function reviewHistoryForSession(record, tailEvents, getFacts) {
  const recorded = Array.isArray(record?.reviews) ? record.reviews : []
  if (recorded.length > 0) {
    return recorded.slice(-ORCH_REVIEW_HISTORY_LIMIT).map((entry) => {
      if (entry === null || typeof entry !== 'object') return undefined
      const findings = normalizeRecordedFindings(entry.findings)
      const requirements = normalizeRecordedRequirements(entry.requirements)
      return {
        verdict: entry.verdict,
        ...(typeof entry.summary === 'string' && entry.summary.length > 0 ? { summary: entry.summary } : {}),
        ...(findings.length === 0 ? {} : { findings }),
        ...(requirements === undefined ? {} : { requirements }),
        ...(typeof entry.round === 'number' ? { round: entry.round } : {}),
        ...(typeof entry.cacheHitRate === 'number' ? { cacheHitRate: entry.cacheHitRate } : {}),
        ...(typeof entry.at === 'number' ? { at: entry.at } : {}),
        ...(entry.fallback === undefined || entry.fallback === null
          ? {}
          : {
              fallback: {
                ...(typeof entry.fallback.provider === 'string' ? { provider: entry.fallback.provider } : {}),
                ...(typeof entry.fallback.model === 'string' ? { model: entry.fallback.model } : {}),
                ...(typeof entry.fallback.reason === 'string' ? { reason: clipText(entry.fallback.reason, 160) } : {}),
              },
            }),
      }
    }).filter(Boolean)
  }
  const fromTail = reviewHistoryFromEvents(tailEvents)
  // The tail holds the last 480 events: a short conversation's tail *is* the
  // whole log, so nothing is missing and the whole-log scan can stay lazy.
  const tailComplete = tailEvents.length < ORCH_EVENT_TAIL || fromTail.length >= ORCH_REVIEW_HISTORY_LIMIT
  if (tailComplete) return fromTail
  const factsHistory = getFacts()?.reviewHistory
  if (Array.isArray(factsHistory) && factsHistory.length > fromTail.length) {
    // The facts cache can lag the tail by its own TTL: keep its older rounds but
    // append anything the tail already knows and the cache does not.
    const newestKnown = factsHistory[factsHistory.length - 1]?.at ?? 0
    const fresh = fromTail.filter(entry => (entry?.at ?? 0) > newestKnown)
    return fresh.length === 0
      ? factsHistory
      : [...factsHistory, ...fresh].slice(-ORCH_REVIEW_HISTORY_LIMIT)
  }
  if (fromTail.length > 0) return fromTail
  const latest = getFacts()?.review
  return latest === undefined ? [] : [latest]
}

/** Compact requirement checklist stored by the runtime, kept panel-safe. */
function normalizeRecordedRequirements(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const total = typeof raw.total === 'number' && Number.isFinite(raw.total) ? raw.total : 0
  if (total <= 0) return undefined
  const satisfied = typeof raw.satisfied === 'number' && Number.isFinite(raw.satisfied) ? raw.satisfied : 0
  const issues = []
  for (const item of Array.isArray(raw.issues) ? raw.issues : []) {
    if (item === null || typeof item !== 'object') continue
    const requirement = typeof item.requirement === 'string' ? oneLine(item.requirement, 160) : ''
    if (requirement.length === 0) continue
    issues.push({
      requirement,
      status: item.status === 'missing' ? 'missing' : 'partial',
      ...(typeof item.evidence === 'string' && item.evidence.length > 0
        ? { evidence: oneLine(item.evidence, 200) }
        : {}),
    })
    if (issues.length >= ORCH_FINDING_LIMIT) break
  }
  return { total, satisfied, issues }
}

/**
 * Older runtime records stored findings as plain strings; newer ones store
 * structured objects. Normalize both so the panel can always list them.
 */
function normalizeRecordedFindings(raw) {
  if (!Array.isArray(raw)) return []
  const findings = []
  for (const item of raw.slice(0, ORCH_FINDING_LIMIT)) {
    if (typeof item === 'string') {
      const problem = oneLine(item, 220)
      if (problem.length > 0) findings.push({ severity: 'major', problem })
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const problem = typeof item.problem === 'string' ? oneLine(item.problem, 220) : ''
    if (problem.length === 0) continue
    findings.push({
      severity: typeof item.severity === 'string' && item.severity.length > 0 ? item.severity : 'major',
      ...(typeof item.file === 'string' && item.file.length > 0 ? { file: item.file } : {}),
      ...(typeof item.line === 'number' ? { line: item.line } : {}),
      problem,
      ...(typeof item.fix === 'string' && item.fix.length > 0 ? { fix: oneLine(item.fix, 220) } : {}),
    })
  }
  return findings
}

/** Gate state for the panel: the runtime record wins, then the last verdict. */
function reviewGateForSession(record, review) {
  if (typeof record?.reviewGate === 'string' && record.reviewGate.length > 0) return record.reviewGate
  if (review === undefined) return undefined
  if (review.verdict === 'fail') return 'failed'
  if (review.verdict === 'pass' || review.verdict === 'pass_with_notes') return 'passed'
  return undefined
}

/** Design decisions made this task: shared record first, then event replay. */
function decisionsForSession(record, tailEvents, getFacts) {
  const recorded = Array.isArray(record?.decisions) ? record.decisions : []
  if (recorded.length > 0) {
    return recorded.slice(-ORCH_DECISION_LIMIT).map((entry) => {
      if (entry === null || typeof entry !== 'object') return undefined
      const question = typeof entry.question === 'string' ? clipText(entry.question, 240) : ''
      const text = typeof entry.text === 'string' ? clipText(entry.text, ORCH_DECISION_MAX_CHARS) : ''
      if (question.length === 0 && text.length === 0) return undefined
      return {
        ...(question.length === 0 ? {} : { question }),
        ...(text.length === 0 ? {} : { text }),
        ...(entry.kind === 'stall' ? { kind: 'stall' } : {}),
        ...(typeof entry.step === 'number' ? { step: entry.step } : {}),
        ...(typeof entry.provider === 'string' ? { provider: entry.provider } : {}),
        ...(typeof entry.model === 'string' ? { model: entry.model } : {}),
        ...(typeof entry.at === 'number' ? { at: entry.at } : {}),
      }
    }).filter(Boolean)
  }
  const fromTail = decisionsFromEvents(tailEvents)
  if (fromTail.length > 0) return fromTail
  return getFacts()?.decisions ?? []
}

function todosForSession(ctx, session, tailEvents, getFacts) {
  const projections = ctx.get('sessionProjections')
  if (projections !== undefined && typeof projections.snapshot === 'function') {
    try {
      const snapshot = projections.snapshot(session, ['todos'])
      const values = snapshot?.values
      // A registered `todos` view is authoritative: `null` means the standing
      // list was cleared at the start of the current turn, and the previous
      // turn's `todo/write` event must not resurrect it.
      if (values !== undefined && values !== null && Object.prototype.hasOwnProperty.call(values, 'todos')) {
        return Array.isArray(values.todos) ? normalizeTodoList(values.todos) : undefined
      }
    } catch {
      // Fall through to the log projection.
    }
  }
  const fromTail = latestTodoList(tailEvents)
  if (fromTail !== undefined) return fromTail
  return getFacts()?.todos
}

export function apply(ctx) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) return

  let catalogue
  let catalogueAt = 0
  let cataloguePromise

  /** Project one described model into the shape the model picker renders. */
  function pickerModel(model, info) {
    const efforts = (info?.reasoning?.efforts ?? []).map(effort => effort.id)
    const defaultEffort = info?.reasoning?.defaultEffort
    const contextWindow = info?.context?.contextWindow
    const modalities = info?.inputModalities ?? model.inputModalities
    const supportsImages = Array.isArray(modalities) && modalities.includes('image')
    return {
      model: model.id,
      name: model.name ?? model.id,
      ...(model.description === undefined ? {} : { description: model.description }),
      ...(efforts.length === 0 ? {} : { efforts }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(supportsImages ? { supportsImages: true } : {}),
    }
  }

  async function readCatalogue(forceRefresh = false) {
    if (!forceRefresh && catalogue !== undefined && Date.now() - catalogueAt < CATALOGUE_TTL_MS) {
      return catalogue
    }
    if (!forceRefresh && cataloguePromise !== undefined) return cataloguePromise
    const build = (async () => {
      const llm = ctx.get('llm')
      if (llm === undefined) {
        catalogue = []
        catalogueAt = Date.now()
        return catalogue
      }
      // Cold-opening the picker used to walk every provider serially, so one slow
      // provider delayed all the others. The shared helper lists a few at a time,
      // keeps the source order the picker renders, and resolves each model's
      // metadata through the same bounded pool `orchestrator_models` uses.
      const providers = await describeAllProviders(llm, {
        providerConcurrency: ORCH_PROVIDER_CONCURRENCY,
        onModelsListed: seedModelNames,
      })
      const mapped = providers.map(entry => ({
        provider: entry.provider.id,
        name: entry.provider.name ?? entry.provider.id,
        models: entry.described.map(item => pickerModel(item.model, item.info)),
        ...(entry.error === undefined ? {} : { error: entry.error }),
      }))
      catalogue = mapped
      catalogueAt = Date.now()
      return mapped
    })().finally(() => {
      if (cataloguePromise === build) cataloguePromise = undefined
    })
    cataloguePromise = build
    return build
  }

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/state',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const refresh = url.searchParams.get('refresh') === '1'
      const withProviders = url.searchParams.get('providers') !== '0'
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get(sessionId)
      const isSubagent = session?.header?.parentSession !== undefined
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      const { preset, isBlank, sessionModel } = inspectSession(session)
      const active = preset === 'orchestrator' && !isSubagent

      const store = freshStore()
      // A blank conversation resolves against its own session entry too: it now
      // holds a session-scoped pick instead of the global default, so reading the
      // global value here would show a model the conversation is not using.
      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      const live = getLiveStatus(rootId)
      const usage = getTaskUsage(rootId)

      return json(res, 200, {
        active,
        isBlank,
        ...(isSubagent ? { isSubagent: true } : {}),
        ...(sessionModel === undefined ? {} : { sessionModel }),
        ...(effective.selection === undefined ? {} : { selection: effective.selection }),
        selectionScope: effective.selectionScope,
        ...(effective.globalSelection === undefined ? {} : { globalSelection: effective.globalSelection }),
        ...(effective.executorSelection === undefined ? {} : { executorSelection: effective.executorSelection }),
        executorScope: effective.executorScope,
        ...(effective.globalExecutorSelection === undefined ? {} : { globalExecutorSelection: effective.globalExecutorSelection }),
        requireReview: effective.requireReview,
        autoStallIntervention: effective.autoStallIntervention,
        ...(effective.roleEfforts !== null && typeof effective.roleEfforts === 'object'
          ? { roleEfforts: effective.roleEfforts }
          : {}),
        ...(effective.stallSelection === null || typeof effective.stallSelection !== 'object'
          ? {}
          : { stallSelection: effective.stallSelection }),
        ...(effective.fallbackSelection === null || typeof effective.fallbackSelection !== 'object'
          ? {}
          : { fallbackSelection: effective.fallbackSelection }),
        ...(effective.advanced === undefined ? {} : { advanced: effective.advanced }),
        timeoutSeconds: effective.advanced?.timeoutSeconds
          ?? getRuntimeDefaults()?.timeoutSeconds
          ?? DEFAULT_TIMEOUT_SECONDS,
        profiles: readProfiles().map(profile => ({ id: profile.id, name: profile.name })),
        ...(live === undefined ? {} : { live }),
        ...(usage === undefined ? {} : { usage }),
        ...(withProviders ? { providers: await readCatalogue(refresh) } : {}),
      })
    },
  }), 'orchestrator-mode: state route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/orchestration',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      if (sessionId === undefined) return json(res, 400, { error: 'sessionId is required' })
      const session = ctx.get('sessions')?.get(sessionId)
      if (session === undefined) return json(res, 404, { error: 'session not found' })

      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      const rootSession = rootId === sessionId
        ? session
        : (ctx.get('sessions')?.get(rootId) ?? session)

      // `inspectSession` already folds the whole log incrementally by `seq`, so
      // the preset switch and the session model are known even when they sit far
      // behind the tail. Replaying the tail here (and falling back to a 60s
      // cold-scan cache) both repeated that work and lagged behind a mode switch
      // until the cache expired.
      const inspection = inspectSession(rootSession)
      const preset = inspection.preset
      const sessionModel = inspection.sessionModel
      const currentUserMessageCount = inspection.userMessageCount
      const events = readSessionEvents(rootSession)
      const active = preset === 'orchestrator' && rootSession.header?.parentSession === undefined

      const store = freshStore()
      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      const record = getSessionOrchestration(rootId)
      const live = getLiveStatus(rootId)
      const taskUsage = getTaskUsage(rootId)

      const window = latestTurnWindow(events)
      // Isolate per-turn planner usage by the current user-message count: when a
      // new user message arrives before any Orchestrator call runs in the new
      // turn, `record.turnMarker` still holds the previous turn's count and must
      // not leak previous-turn tokens into the fresh turn.
      let structuredPlanner
      if (typeof record?.turnMarker === 'number' || typeof record?.turnMarker === 'string') {
        structuredPlanner = record.turnMarker === currentUserMessageCount
          ? getTurnPlannerUsage(rootId, record.turnMarker)
          : undefined
      } else if (currentUserMessageCount === 0) {
        structuredPlanner = getTurnPlannerUsage(rootId, window.turn)
      } else {
        structuredPlanner = getTurnPlannerUsage(rootId, currentUserMessageCount)
          ?? (record === undefined ? getTurnPlannerUsage(rootId, window.turn) : undefined)
      }
      const usage = turnUsage(window.events, structuredPlanner)
      const seats = await buildSeats(ctx, effective, sessionModel, usage, live, window.open)

      let facts
      const getFacts = () => {
        if (facts === undefined) facts = fullSessionFacts(rootSession)
        return facts
      }

      const plan = planForSession(record, events, getFacts)
      const review = reviewForSession(record, events, getFacts)
      const reviewHistory = reviewHistoryForSession(record, events, getFacts)
      const reviewGate = reviewGateForSession(record, review)
      const decisions = decisionsForSession(record, events, getFacts)
      const todos = todosForSession(ctx, rootSession, events, getFacts)
      const steps = buildSteps(window.events, window.ended)

      return json(res, 200, {
        sessionId: rootId,
        active,
        ...(typeof window.turn === 'number' ? { turn: window.turn, turnOpen: window.open } : {}),
        ...(live === undefined ? {} : { live }),
        seats,
        steps,
        ...(plan === undefined ? {} : { plan }),
        ...(todos === undefined ? {} : { todos }),
        ...(review === undefined ? {} : { review }),
        ...(reviewHistory.length === 0 ? {} : { reviewHistory }),
        ...(reviewGate === undefined ? {} : { reviewGate }),
        ...(typeof record?.reviewMode === 'string' ? { reviewMode: record.reviewMode } : {}),
        ...(decisions.length === 0 ? {} : { decisions }),
        usage,
        ...(taskUsage === undefined ? {} : { taskUsage }),
        updatedAt: Date.now(),
      })
    },
  }), 'orchestrator-mode: orchestration route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/events',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get(sessionId)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })

      const writeEvent = (live) => {
        try {
          res.write(`event: live\ndata: ${JSON.stringify({ live: live ?? null })}\n\n`)
        } catch {
          // Socket closed.
        }
      }

      writeEvent(getLiveStatus(rootId))
      const unsubscribe = subscribeLiveStatus(rootId, writeEvent)
      const heartbeat = setInterval(() => {
        try {
          res.write(': keepalive\n\n')
        } catch {
          // Socket closed.
        }
      }, 25_000)
      heartbeat.unref?.()

      const cleanup = () => {
        clearInterval(heartbeat)
        unsubscribe()
      }
      req.on?.('close', cleanup)
      res.on?.('close', cleanup)
    },
  }), 'orchestrator-mode: events route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/select',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }

      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (typeof body !== 'object' || body === null) {
        return json(res, 400, { error: 'JSON object body required' })
      }

      const sessionIdParam = typeof body.sessionId === 'string' && body.sessionId.length > 0
        ? body.sessionId
        : undefined
      const session = sessionIdParam === undefined ? undefined : ctx.get('sessions')?.get(sessionIdParam)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionIdParam

      const requestedScope = body.scope === 'session' || body.scope === 'global'
        ? body.scope
        : (rootId === undefined ? 'global' : 'session')
      const alsoSetDefault = body.alsoSetDefault === true

      const targetRole = body.role === 'executor' ? 'executor' : 'orchestrator'
      const requireReview = body.requireReview !== undefined ? normalizeBoolean(body.requireReview) : undefined
      if (body.requireReview !== undefined && requireReview === undefined) {
        return json(res, 400, { error: 'invalid requireReview; expected boolean' })
      }
      const autoStallIntervention = body.autoStallIntervention !== undefined
        ? normalizeBoolean(body.autoStallIntervention)
        : undefined
      if (body.autoStallIntervention !== undefined && autoStallIntervention === undefined) {
        return json(res, 400, { error: 'invalid autoStallIntervention; expected boolean' })
      }
      // Optional backup model for the fallback path.
      let hasFallbackSelection = false
      let fallbackSelection
      if (body.fallbackSelection !== undefined) {
        if (body.fallbackSelection !== null) {
          if (typeof body.fallbackSelection !== 'object' || Array.isArray(body.fallbackSelection)
            || typeof body.fallbackSelection.provider !== 'string' || body.fallbackSelection.provider.length === 0
            || typeof body.fallbackSelection.model !== 'string' || body.fallbackSelection.model.length === 0) {
            return json(res, 400, { error: 'fallbackSelection must be { provider, model } or null' })
          }
        }
        hasFallbackSelection = true
        fallbackSelection = normalizeSelection(body.fallbackSelection)
      }

      // Runtime overrides: every provided number is checked against its bounds.
      let hasAdvanced = false
      let advanced
      if (body.advanced !== undefined) {
        if (body.advanced !== null) {
          if (typeof body.advanced !== 'object' || Array.isArray(body.advanced)) {
            return json(res, 400, { error: 'advanced must be an object or null' })
          }
          for (const [key, value] of Object.entries(body.advanced)) {
            const bounds = ADVANCED_BOUNDS[key]
            if (bounds === undefined && key !== 'reviewThread' && key !== 'incrementalReview') {
              return json(res, 400, { error: `unknown advanced key ${key}` })
            }
            if (value === null) continue
            if (bounds !== undefined) {
              if (!Number.isFinite(value) || Math.round(value) !== value
                || value < bounds.min || value > bounds.max) {
                return json(res, 400, {
                  error: `advanced.${key} must be an integer between ${bounds.min} and ${bounds.max}`,
                })
              }
              continue
            }
            if (key === 'reviewThread') {
              if (value !== 'auto' && value !== 'always' && value !== 'off') {
                return json(res, 400, { error: 'advanced.reviewThread must be auto, always or off' })
              }
              continue
            }
            if (key === 'incrementalReview') {
              if (typeof value !== 'boolean') {
                return json(res, 400, { error: 'advanced.incrementalReview must be a boolean' })
              }
            }
          }
        }
        hasAdvanced = true
        advanced = normalizeAdvanced(body.advanced)
      }

      // Per-role reasoning efforts: an object of known roles, or null to clear.
      let hasRoleEfforts = false
      let roleEfforts
      if (body.roleEfforts !== undefined) {
        if (body.roleEfforts !== null) {
          if (typeof body.roleEfforts !== 'object' || Array.isArray(body.roleEfforts)) {
            return json(res, 400, { error: 'roleEfforts must be an object or null' })
          }
          for (const [key, value] of Object.entries(body.roleEfforts)) {
            if (!ORCH_ROLE_IDS.includes(key)) {
              return json(res, 400, { error: `unknown role ${key}; expected one of ${ORCH_ROLE_IDS.join(', ')}` })
            }
            if (value !== null && (typeof value !== 'string' || value.length === 0)) {
              return json(res, 400, { error: `roleEfforts.${key} must be a non-empty string or null` })
            }
          }
        }
        roleEfforts = normalizeRoleEfforts(body.roleEfforts)
        hasRoleEfforts = true
      }

      const clear = body.clear === true || body.provider === null
      let hasSelection = false
      let selection
      let hasExecutorSelection = false
      let executorSelection
      let info

      if (clear) {
        if (targetRole === 'executor') {
          hasExecutorSelection = true
          executorSelection = null
        } else {
          hasSelection = true
          selection = null
        }
      } else if (body.provider !== undefined || body.model !== undefined) {
        if (typeof body.provider !== 'string' || typeof body.model !== 'string'
          || body.provider.length === 0 || body.model.length === 0) {
          return json(res, 400, { error: 'provider and model must be non-empty strings' })
        }
        const llm = ctx.get('llm')
        if (llm === undefined) return json(res, 503, { error: 'llm service is unavailable' })

        const candidate = {
          provider: body.provider,
          model: body.model,
          ...(typeof body.reasoningEffort === 'string' && body.reasoningEffort.length > 0
            ? { reasoningEffort: body.reasoningEffort }
            : {}),
        }
        try {
          // The picker already resolved this metadata; reuse the shared cache with
          // a short timeout instead of forcing an unbounded second round-trip.
          info = await cachedModelInfo(llm, candidate.provider, candidate.model, SELECT_INFO_TIMEOUT_MS)
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        if (info === undefined) {
          return json(res, 400, { error: `could not resolve model ${candidate.provider} / ${candidate.model}` })
        }
        if (candidate.reasoningEffort !== undefined) {
          const allowed = (info.reasoning?.efforts ?? []).map(effort => effort.id)
          if (allowed.length > 0 && !allowed.includes(candidate.reasoningEffort)) {
            return json(res, 400, { error: `unknown reasoning effort; available: ${allowed.join(', ')}` })
          }
        }
        if (targetRole === 'executor') {
          hasExecutorSelection = true
          executorSelection = candidate
        } else {
          hasSelection = true
          selection = candidate
        }
      } else if (requireReview === undefined && autoStallIntervention === undefined
        && !hasRoleEfforts && !hasFallbackSelection && !hasAdvanced) {
        return json(res, 400, { error: 'nothing to update' })
      }

      let store
      try {
        const movingDefault = alsoSetDefault || requestedScope === 'global'
        store = writeOrchestratorPreference({
          scope: requestedScope,
          sessionId: rootId,
          alsoSetDefault,
          activeSessionIds: movingDefault ? activeOrchestratorSessionIds(ctx) : undefined,
          selection,
          hasSelection,
          executorSelection,
          hasExecutorSelection,
          ...(hasRoleEfforts ? { hasRoleEfforts: true, roleEfforts } : {}),
          ...(hasFallbackSelection ? { hasFallbackSelection: true, fallbackSelection } : {}),
          ...(hasAdvanced ? { hasAdvanced: true, advanced } : {}),
          requireReview,
          autoStallIntervention,
        })
      } catch (error) {
        return json(res, 500, { error: `could not save orchestrator choice: ${error instanceof Error ? error.message : String(error)}` })
      }

      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      return json(res, 200, {
        ...(effective.selection === undefined ? {} : {
          selection: effective.selection === null
            ? null
            : {
                ...effective.selection,
                ...(targetRole === 'orchestrator' && info?.context !== undefined
                  ? { contextWindow: info.context.contextWindow }
                  : {}),
              },
        }),
        selectionScope: effective.selectionScope,
        ...(effective.globalSelection === undefined ? {} : { globalSelection: effective.globalSelection }),
        ...(effective.executorSelection === undefined ? {} : {
          executorSelection: effective.executorSelection === null
            ? null
            : {
                ...effective.executorSelection,
                ...(targetRole === 'executor' && info?.context !== undefined
                  ? { contextWindow: info.context.contextWindow }
                  : {}),
              },
        }),
        executorScope: effective.executorScope,
        ...(effective.globalExecutorSelection === undefined ? {} : { globalExecutorSelection: effective.globalExecutorSelection }),
        requireReview: effective.requireReview,
        autoStallIntervention: effective.autoStallIntervention,
        ...(effective.roleEfforts !== null && typeof effective.roleEfforts === 'object'
          ? { roleEfforts: effective.roleEfforts }
          : {}),
      })
    },
  }), 'orchestrator-mode: select route')

  // Lightweight panel controls. The panel is read-only by design elsewhere, so
  // every action goes through the same origin/loopback/JSON gate as /select and
  // only works when the runtime published live hooks for that conversation.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/action',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }

      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return json(res, 400, { error: 'body must be an object' })
      }
      const action = body.action
      if (action !== 'interrupt' && action !== 'reset_review' && action !== 'bypass_gate') {
        return json(res, 400, { error: 'action must be interrupt, reset_review or bypass_gate' })
      }
      if (typeof body.sessionId !== 'string' || body.sessionId.length === 0) {
        return json(res, 400, { error: 'sessionId is required' })
      }
      const session = ctx.get('sessions')?.get(body.sessionId)
      if (session === undefined) return json(res, 404, { error: 'session not found' })
      const rootId = rootSessionIdOf(ctx, session) ?? body.sessionId
      const controls = getOrchestratorControls(rootId)
      if (controls === undefined) {
        return json(res, 409, { error: 'this conversation has no live Orchestrator state yet' })
      }
      try {
        if (action === 'interrupt') {
          return json(res, 200, { ok: true, action, changed: controls.interrupt?.() === true })
        }
        if (action === 'reset_review') {
          const epoch = controls.resetReviewSession?.()
          return json(res, 200, {
            ok: true,
            action,
            ...(typeof epoch === 'number' ? { epoch } : {}),
          })
        }
        return json(res, 200, { ok: true, action, changed: controls.bypassGateOnce?.() === true })
      } catch (error) {
        return json(res, 500, { error: `action failed: ${error instanceof Error ? error.message : String(error)}` })
      }
    },
  }), 'orchestrator-mode: action route')

  // Saved model pairings. Reading is loopback-only like the other routes; every
  // write goes through the same origin/JSON gate as /select.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/profiles',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method === 'GET') return json(res, 200, { profiles: readProfiles() })
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }

      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return json(res, 400, { error: 'body must be an object' })
      }
      const action = body.action
      if (action !== 'save' && action !== 'apply' && action !== 'delete') {
        return json(res, 400, { error: 'action must be save, apply or delete' })
      }
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0
        ? body.sessionId
        : undefined
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get(sessionId)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      const profiles = readProfiles()

      if (action === 'save') {
        if (profiles.length >= MAX_PROFILES) {
          return json(res, 400, { error: `at most ${MAX_PROFILES} saved pairings are supported; delete one first` })
        }
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (name.length === 0 || name.length > 60) {
          return json(res, 400, { error: 'name must be a non-empty string of at most 60 characters' })
        }
        const effective = resolveEffectiveConfig(freshStore(), rootId, getRuntimeDefaults())
        const orchestrator = effective.selection === null ? null : effective.selection
        const executor = effective.executorSelection === null ? null : effective.executorSelection
        if (orchestrator === undefined && executor === undefined) {
          return json(res, 400, { error: 'nothing to save: pick an Orchestrator or Executor model first' })
        }
        const profile = {
          id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          name,
          ...(orchestrator === undefined ? {} : { orchestrator }),
          ...(executor === undefined ? {} : { executor }),
          ...(effective.roleEfforts === null || effective.roleEfforts === undefined
            ? {}
            : { roleEfforts: effective.roleEfforts }),
          requireReview: effective.requireReview,
          autoStallIntervention: effective.autoStallIntervention,
          createdAt: Date.now(),
        }
        const saved = writeProfiles([...profiles, profile])
        return json(res, 200, { ok: true, action, profiles: saved })
      }

      const id = typeof body.id === 'string' ? body.id : ''
      const target = profiles.find(profile => profile.id === id)
      if (target === undefined) return json(res, 404, { error: `unknown profile ${id}` })

      if (action === 'delete') {
        const remaining = writeProfiles(profiles.filter(profile => profile.id !== id))
        return json(res, 200, { ok: true, action, profiles: remaining })
      }

      // apply: session-scoped only, so other conversations keep their models.
      if (rootId === undefined) return json(res, 400, { error: 'sessionId is required to apply a profile' })
      let store
      try {
        store = writeOrchestratorPreference({
          scope: 'session',
          sessionId: rootId,
          ...(target.orchestrator === undefined
            ? {}
            : { hasSelection: true, selection: target.orchestrator }),
          ...(target.executor === undefined
            ? {}
            : { hasExecutorSelection: true, executorSelection: target.executor }),
          // Send the key even when the pairing has none: switching pairings must
          // clear stage efforts the conversation carried from a previous one.
          hasRoleEfforts: true,
          roleEfforts: target.roleEfforts ?? null,
          ...(target.requireReview === undefined ? {} : { requireReview: target.requireReview }),
          ...(target.autoStallIntervention === undefined
            ? {}
            : { autoStallIntervention: target.autoStallIntervention }),
        })
      } catch (error) {
        return json(res, 500, { error: `could not apply profile: ${error instanceof Error ? error.message : String(error)}` })
      }
      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      return json(res, 200, {
        ok: true,
        action,
        profiles,
        ...(effective.selection === undefined ? {} : { selection: effective.selection }),
        selectionScope: effective.selectionScope,
        ...(effective.executorSelection === undefined ? {} : { executorSelection: effective.executorSelection }),
        executorScope: effective.executorScope,
        ...(effective.roleEfforts === null || effective.roleEfforts === undefined
          ? {}
          : { roleEfforts: effective.roleEfforts }),
        requireReview: effective.requireReview,
        autoStallIntervention: effective.autoStallIntervention,
      })
    },
  }), 'orchestrator-mode: profiles route')
}
