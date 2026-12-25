/*
 * Orchestrator mode — protocol prompts, small runtime helpers and the
 * documented top-level configuration defaults. Extracted from index.js so the
 * main file stays a wiring layer.
 *
 * @module dsh-orchestrator-mode/protocol
 */

import { createHash, randomUUID } from 'node:crypto'
import { clip, repoRelativePath } from './evidence.js'
import { ORCHESTRATOR_SYSTEM_PREFIX } from './review-verdict.js'
import {
  DEFAULT_AUTO_STALL_INTERVENTION,
  DEFAULT_REQUIRE_REVIEW,
  DEFAULT_TIMEOUT_SECONDS,
  cacheHitRate,
  patchSessionOrchestration,
  scaled,
  totalInputTokens,
} from './state.js'

export const name = 'orchestrator-mode'
export const inject = []

export const FILE_MUTATING_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'str_replace_editor', 'office_write', 'office_edit',
])

export const SHELL_TOOLS = new Set(['bash', 'pwsh', 'terminal_send'])

// Host built-ins that only read. Everything not listed here is still safe: a
// tool that is not a known writer falls through to the read-only fingerprint
// comparison below, so an unknown or third-party MCP tool only dirties the
// workspace when it actually changes a file.
export const READ_TOOLS = new Set([
  'read', 'read_image', 'grep', 'glob', 'list_files', 'web_fetch', 'web_search',
  'read_page', 'x_search', 'web_fetch_enhanced', 'web_search_enhanced',
  'skill', 'present',
  // tool-document (0.2.3-alpha.2) replaced tool-office: render/convert/recalculate
  // read their input and return content, so they never dirty the workspace. The
  // legacy office_* names stay listed for Sessions recorded before the rename.
  'document_render', 'document_convert', 'document_recalculate',
  'office_render', 'office_convert', 'office_recalculate',
  'memory_search', 'memory_get', 'memory_list',
  'list_agents', 'list_subagent_models',
  'list_web_fetch_providers', 'list_web_search_providers',
  'token_usage_stats', 'job_list',
  'terminal_list', 'user_terminal_list', 'user_terminal_read',
  'agy_models', 'dshm_list', 'dshm_outdated', 'dshm_search',
  'schedule_list', 'schedule_view',
])

/** The magic empty-tree object: diffing against it covers a repository's first commit. */
export const GIT_EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Consecutive failing shell calls that mean the executor is stuck in an edit→test loop. */
export const SHELL_FAIL_STREAK_TRIGGER = 3

/** Rounds after which a review thread is rebuilt around a fresh sessionId. */
export const MAX_THREAD_ROUNDS = 6

export const NON_WORK_TOOLS = new Set([
  'orchestrator_plan',
  'orchestrator_decide',
  'orchestrator_review',
  'orchestrator_select',
  'orchestrator_models',
  'todo_write',
  'ask_user_question',
  'goal_set',
  'goal_update',
  'goal_clear',
  'job_status',
  'job_output',
])

export const SELECT_WAIT_MS = 10 * 60 * 1000
export const MAX_TRACKED_TASKS = 200
export const ERROR_STREAK_TRIGGER = 2
export const DEFAULT_MAX_REVIEW_ROUNDS = 3
export const DEFAULT_MAX_CALLS_PER_TASK = 30
export const DEFAULT_MAX_NUDGES = 2
export const DEFAULT_DIFF_MAX_CHARS = 28000
export const DEFAULT_OUTPUT_MAX_CHARS = 14000
export const DEFAULT_REVIEW_RULES_FILE = '.dsh/orchestrator-review.md'
export const DEFAULT_REVIEW_THREAD = 'auto'
export const MAX_FORWARDED_IMAGES = 4
export const NOTICE_SUMMARY_MAX_CHARS = 120
export const MAX_RECENT_TOOL_ERRORS = 3
export const RECENT_TOOL_ERROR_MAX_CHARS = 900
export const SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024
// Runtime-observed shell checks: how many recent commands the review evidence
// may cite, and how much of each result is kept.
export const RECENT_CHECK_LIMIT = 6
export const CHECK_TAIL_MAX_CHARS = 240
export const SHELL_COMMAND_MAX_CHARS = 200
export const SHELL_RESULT_TEXT_MAX_CHARS = 20000

// The documented top-level configuration and its runtime defaults. The docs
// consistency test compares README/manual config tables against this object.
export const DEFAULT_PLUGIN_CONFIG = Object.freeze({
  requireReview: DEFAULT_REQUIRE_REVIEW,
  autoStallIntervention: DEFAULT_AUTO_STALL_INTERVENTION,
  maxReviewRounds: DEFAULT_MAX_REVIEW_ROUNDS,
  maxCallsPerTask: DEFAULT_MAX_CALLS_PER_TASK,
  maxNudges: DEFAULT_MAX_NUDGES,
  timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  diffMaxChars: DEFAULT_DIFF_MAX_CHARS,
  outputMaxChars: DEFAULT_OUTPUT_MAX_CHARS,
  roleEfforts: undefined,
  stallSelection: undefined,
  reviewRulesFile: DEFAULT_REVIEW_RULES_FILE,
  fallbackSelection: undefined,
  advanced: undefined,
  reviewThread: DEFAULT_REVIEW_THREAD,
  incrementalReview: true,
  redactSecrets: true,
  sensitivePaths: undefined,
  reviewPolicy: undefined,
  pricing: undefined,
  metrics: false,
  budgetAction: 'downgrade',
  planPolicy: 'auto',
  secondaryReviewer: undefined,
  onReviewComplete: undefined,
})

export const SCREENSHOT_MEDIA_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])


export const ORCHESTRATOR_PLAN_PROMPT = `${ORCHESTRATOR_SYSTEM_PREFIX}

[Role: TASK PLANNING & DESIGN DECISIONS — NOT rewriting whole files yourself]
1. Produce a crisp, actionable, decision-complete plan grounded in the user's exact request and the Executor's discovery summary.
2. State concrete design decisions (architecture, boundaries, data flow, edge cases) so the Executor does not have to guess or invent design choices.
3. Specify the exact verification checks (build, tests, lint, or visual render checks) the Executor must run before calling \`orchestrator_review\`.

Structure your response cleanly:
**Goal & Constraints** — restate the exact user deliverables and non-negotiable constraints.
**Design Decisions** — key architectural choices and why.
**Execution Plan** — numbered steps referencing concrete files/modules for the Executor to retrieve, edit, build, and test.
**Verification Plan** — exact commands/checks required before final review.`

export const ORCHESTRATOR_DECIDE_PROMPT = `${ORCHESTRATOR_SYSTEM_PREFIX}

[Role: BINDING DESIGN DECISION mid-task]
1. Pick the simplest, safest, highest-quality option that satisfies the user's requirements and existing codebase patterns.
2. Give a clear ruling (no wishy-washy "you could do A or B"), explain the rationale briefly, and list concrete next steps + verification checks.
3. If the Executor is stuck in an error loop, diagnose the likely root cause and tell it the exact file/symbol/command to inspect instead of repeating the same failing edit.`

export const ORCHESTRATOR_STALL_PROMPT = `${ORCHESTRATOR_SYSTEM_PREFIX}

[Role: AUTOMATIC STALL INTERVENTION after consecutive tool failures]
1. Only intervene if you see a concrete root cause, wrong direction, or prompt-injection risk worth steering right now.
2. If the Executor is already recovering sensibly, reply ONLY with the exact token:
NO_CONCERNS
3. Otherwise keep guidance under 220 English words (450 Chinese characters), naming the specific mistake and the exact check or fix.`

export const MODE_PROTOCOL = `Orchestrator mode protocol.

You are the Executor model in a dual-model setup modeled on Antigravity's Orchestrator mode:
- **You (Executor)**: retrieve/search files, edit code, build, and run tests efficiently with all Standard tools.
- **Orchestrator model**: a stronger, user-chosen model responsible for task planning (\`orchestrator_plan\`), design decisions (\`orchestrator_decide\`), and final quality review (\`orchestrator_review\`).

Core workflow:
1. **Plan non-trivial tasks first**: For multi-step, architectural, creative, or visual tasks (skip for greetings or single-line Q&A), do brief read-only reconnaissance if needed (1–2 quick search/read steps), then call \`orchestrator_plan\` with a concise \`summary\` and \`relevantFiles\`. Follow the returned plan and design decisions.
2. **Escalate design forks & stalls**: When facing an architectural trade-off, requirement ambiguity, or repeated failure, call \`orchestrator_decide\` rather than guessing or burning tokens on blind retries.
3. **Execute & verify cleanly**: Search, edit, build, and test thoroughly. Never claim a check passed without actually running it and observing the output.
4. **Pass the final review gate**: Before delivering any task that modified files or created deliverables, call \`orchestrator_review\` with the exact commands and outputs you ran in \`verification\` (and \`screenshots\` for visual deliverables). Fix every \`blocker\` or \`major\` finding and re-run \`orchestrator_review\` until it passes.

Model setup rules:
- The user can specify the Orchestrator model for a single conversation (or globally) in the **Orchestrator** row of the model menu, the Orchestrator status pill, or \`/orchestrator\`.
- Never pick an Orchestrator model yourself unless the user explicitly names one in their message (\`userNamed: true\`). If no Orchestrator model is set and the task is non-trivial, tell the user they can pick one in the model menu's **Orchestrator** row and proceed cleanly. Only use \`orchestrator_select\` in non-browser/TUI hosts or when the user explicitly asks to switch models in chat.`

export const text = value => [{ type: 'text', text: value }]

export const objectSchema = (properties, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length === 0 ? {} : { required }),
})

export function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const nested of Object.values(value)) deepFreeze(nested)
  return Object.freeze(value)
}

export function createNoticeMessage(body, summary) {
  const rawSummary = summary ?? body
  const clippedSummary = rawSummary.length <= NOTICE_SUMMARY_MAX_CHARS
    ? rawSummary
    : `${rawSummary.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1)}…`
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: {
      kind: 'plugin:orchestrator-mode',
      form: 'notice',
      summary: clippedSummary,
    },
  })
}

export function isNoConcerns(answer) {
  const trimmed = String(answer ?? '').trim()
  return trimmed === 'NO_CONCERNS' || /^NO_CONCERNS[.!]?$/i.test(trimmed)
}

export function estimateTokens(value) {
  const string = typeof value === 'string' ? value : String(value ?? '')
  let wide = 0
  for (let index = 0; index < string.length; index += 1) {
    if (string.charCodeAt(index) > 0x2e7f) wide += 1
  }
  const narrow = string.length - wide
  return Math.ceil(wide / 1.2 + narrow / 3.8)
}

export function estimateMessagesTokens(systemPrompt, messages) {
  let total = estimateTokens(systemPrompt)
  for (const message of messages ?? []) {
    for (const block of message?.content ?? []) {
      if (block?.type === 'text') total += estimateTokens(block.text)
      else if (block?.type === 'image') total += 1024
    }
  }
  return total
}

export function routeKeyOf(selection) {
  return `${selection.provider}\u0000${selection.model}\u0000${selection.reasoningEffort ?? ''}`
}

export function orchestratorSessionId(rootId, turnMarker, suffix) {
  if (typeof rootId !== 'string' || rootId.length === 0) return undefined
  const turnPart = turnMarker === undefined ? 't0' : `r${turnMarker}`
  return suffix ? `${rootId}#orch-${turnPart}-${suffix}` : `${rootId}#orch-${turnPart}`
}

export function formatCallUsage(usage) {
  if (usage === undefined || usage === null) return undefined
  const totalIn = totalInputTokens(usage)
  const output = typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
    ? Math.max(0, Math.round(usage.outputTokens))
    : 0
  const base = `${totalIn} in / ${output} out`
  const hit = cacheHitRate(usage)
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens > 0
    ? Math.round(usage.cacheWriteTokens)
    : 0
  const details = []
  if (hit !== undefined) details.push(`${hit}% cached`)
  if (cacheWrite > 0) details.push(`${scaled(cacheWrite)} cache-write`)
  return details.length > 0 ? `${base} (${details.join(', ')})` : base
}

/** Sum two upstream usage reports (for example a review call plus its JSON repair). */
export function mergeCallUsage(base, extra) {
  if (base === undefined) return extra
  if (extra === undefined) return base
  const merged = { ...base }
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const left = typeof base[key] === 'number' ? base[key] : undefined
    const right = typeof extra[key] === 'number' ? extra[key] : undefined
    if (left === undefined && right === undefined) continue
    merged[key] = (left ?? 0) + (right ?? 0)
  }
  return merged
}

export function requirementsSignature(digest) {
  const hash = createHash('sha256')
  hash.update(digest.userRequirements ?? '')
  for (const img of digest.images ?? []) {
    hash.update('\0')
    hash.update(String(img?.attachmentId ?? img?.name ?? ''))
  }
  return hash.digest('hex')
}

/**
 * Count the real user messages of the conversation.
 *
 * Tool calls have no turn number, so the runtime identifies a new turn by the
 * number of user-authored messages. A fresh instruction therefore resets the
 * per-turn review budget, while repeated reviews inside one turn keep counting.
 */
export function conversationUserMessageCount(agent) {
  let messages
  try {
    messages = agent?.session?.deriveMessages?.()
  } catch {
    return undefined
  }
  if (!Array.isArray(messages)) return undefined
  let count = 0
  for (const message of messages) {
    if (message?.role === 'user' && message?.source?.form !== 'notice') count += 1
  }
  return count
}

/** File paths one mutating tool call intends to write (best effort). */
export function writtenPathsOf(args) {
  const paths = []
  // Hosts hand the tool execution parsed arguments, but a raw JSON string is
  // accepted too so the ledger never silently misses an edit.
  let parsed = args
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return paths
    }
  }
  if (typeof parsed !== 'object' || parsed === null) return paths
  for (const field of ['file_path', 'path', 'notebook_path']) {
    const value = parsed[field]
    if (typeof value === 'string' && value.trim().length > 0) paths.push(value.trim())
  }
  if (typeof parsed.input === 'string') {
    const input = parsed.input
    for (const match of input.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) {
      paths.push(match[1].trim())
    }
    for (const match of input.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)) {
      paths.push(match[1].trim())
    }
  }
  return paths
}

/** Record the files an Executor write touched, as repo-relative paths. */
export function noteTouchedFiles(state, cwd, repoRoot, rawPaths) {
  const set = state.touchedFiles
  if (set === undefined || rawPaths.length === 0) return
  for (const raw of rawPaths) {
    set.add(repoRelativePath(cwd, repoRoot, raw))
  }
  // Bounded: drop the oldest entries when a very long task edits many files.
  if (set.size > 200) {
    for (const value of set) {
      set.delete(value)
      if (set.size <= 200) break
    }
  }
}

/** Reset the per-turn review budget when the conversation entered a new turn. */
export function syncReviewTurn(state, marker, rootId) {
  if (marker === undefined) return
  // The first marker of a task must not wipe the files edited before the first
  // review: they belong to the turn that is being reviewed.
  if (state.turnMarker === undefined) {
    state.turnMarker = marker
    return
  }
  if (state.turnMarker === marker) return
  state.turnMarker = marker
  state.reviewRoundsInTurn = 0
  state.nudges = 0
  state.lastFindings = []
  state.touchedFiles?.clear()
  state.reviewEvidence = undefined
  state.reviewThread = undefined
  state.reviewEpoch = 0
  state.attributions = []
  state.planCalledInTurn = false
  state.planAtSeq = 0
  state.disputedIds = new Set()
  state.reviewQualityTurn = undefined
  state.threadCacheIneffective = false
  state.reviewRouteKey = undefined
  state.reviewReqSig = undefined
  state.reviewUnavailable = false
  state.lastUnavailable = false
  state.turnBaseHead = undefined
  state.shellFailStreak = 0
  state.recentChecks = []
  // A released ("exhausted") gate belongs to the turn that hit the retry cap;
  // the next turn starts from a neutral gate instead of the previous release.
  if (state.reviewGate === 'exhausted') {
    state.reviewGate = 'clean'
    if (typeof rootId === 'string' && rootId.length > 0) {
      patchSessionOrchestration(rootId, { reviewGate: state.reviewGate })
    }
  }
}

/**
 * The command a shell tool call asked for, if the arguments are readable.
 * `bash` / `pwsh` carry `command`, terminal writes carry `text`.
 */
export function shellCommandOf(execution) {
  const raw = execution?.arguments ?? execution?.args
  let parsed = raw
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return clip(raw.trim(), SHELL_COMMAND_MAX_CHARS)
    }
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  for (const key of ['command', 'text', 'input']) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return clip(value.trim(), SHELL_COMMAND_MAX_CHARS)
    }
  }
  return undefined
}

/** Read a tool result's text across the shapes the Host has used. */
export function toolResultTextOf(result) {
  if (result === undefined || result === null) return ''
  if (typeof result === 'string') return clip(result, SHELL_RESULT_TEXT_MAX_CHARS)
  const parts = []
  const pushContent = (content) => {
    if (typeof content === 'string') {
      parts.push(content)
      return
    }
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (typeof part === 'string') parts.push(part)
      else if (part !== null && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text)
    }
  }
  if (typeof result.text === 'string') parts.push(result.text)
  pushContent(result.content)
  pushContent(result.message?.content)
  if (parts.length === 0 && typeof result.message?.text === 'string') parts.push(result.message.text)
  return clip(parts.join('\n'), SHELL_RESULT_TEXT_MAX_CHARS)
}

/** Keep the last few shell checks of the turn for the review evidence block. */
export function noteRecentCheck(state, command, outcome, durationMs) {
  const entry = {
    command: command === undefined ? undefined : clip(command, SHELL_COMMAND_MAX_CHARS),
    ok: outcome?.isError !== true,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    tail: clip(tailOf(outcome?.text), CHECK_TAIL_MAX_CHARS),
    // Staleness is decided by comparing this against the workspace counter at
    // review time; a later edit makes every earlier check stale.
    seq: state.mutationSeq ?? 0,
  }
  const list = Array.isArray(state.recentChecks) ? state.recentChecks : []
  list.push(entry)
  while (list.length > RECENT_CHECK_LIMIT) list.shift()
  state.recentChecks = list
  return entry
}

/** The last non-empty lines of a command's output, for a compact citation. */
export function tailOf(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (value.length === 0) return ''
  const lines = value.split('\n').filter(line => line.trim().length > 0)
  const tail = lines.slice(-3).join('\n').trim()
  return tail.length === 0 ? '' : tail
}

export function formatCheckDuration(ms) {
  const value = Math.max(0, Number(ms) || 0)
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`
}

/**
 * The read-only block appended under the Executor's hand-written verification
 * text. Each line is what the runtime actually observed: the command, its exit
 * status, how long it took, and whether it still describes the current
 * workspace (`fresh`) or predates the last edit (`stale`).
 */
export function shellCheckLines(state) {
  const checks = Array.isArray(state?.recentChecks) ? state.recentChecks : []
  if (checks.length === 0) return []
  const currentSeq = state.mutationSeq ?? 0
  const lines = ['[runtime-observed shell checks]']
  for (const check of checks) {
    const fresh = typeof check?.seq === 'number' && check.seq === currentSeq
    const status = check?.ok === true ? 'ok' : 'failed'
    const command = typeof check?.command === 'string' && check.command.length > 0
      ? check.command
      : '(command not recorded)'
    lines.push(`- ${command} · ${status} · ${formatCheckDuration(check?.durationMs)} · ${fresh ? 'fresh' : 'stale (workspace changed after it ran)'}`)
    if (typeof check?.tail === 'string' && check.tail.length > 0) {
      lines.push(`  tail: ${check.tail.replace(/\n/g, ' / ')}`)
    }
  }
  return lines
}
