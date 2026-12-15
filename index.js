/*
 * Orchestrator mode — preset runtime & host/tool layer.
 *
 * Inspired by Antigravity's Orchestrator setting:
 *   - Executor model (main DSH session loop): executes retrieval, editing,
 *     building, and testing using all Standard tools, on a fast/low-cost model.
 *   - Orchestrator model (read-only top-tier brain): plans tasks, makes design
 *     decisions, intervenes on repeated stalls, and enforces a structured
 *     final review gate before delivery.
 *
 * By keeping noisy search/read/edit/test loops on the fast Executor model and
 * sending compact, requirement-preserving digests + ground-truth diffs to the
 * Orchestrator model, tasks achieve top-tier architectural quality with far
 * fewer frontier tokens.
 *
 * Tools:
 *   - `orchestrator_plan`: structured planning & design decisions before coding
 *   - `orchestrator_decide`: architectural trade-offs & blocker resolution
 *   - `orchestrator_review`: structured PASS/FAIL quality gate with git diff & evidence
 *   - `orchestrator_select`: fallback model/settings selector (for TUI/non-browser hosts)
 *   - `orchestrator_models`: read-only model directory + current dual-model setup & spend
 *
 * @module dsh-orchestrator-mode
 */

import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply as applyOrchestratorUi } from './ui.js'
import { MODEL_INFO_TIMEOUT_MS, cachedModelInfo, describeAllProviders } from './model-catalogue.js'
import {
  FINGERPRINT_INLINE_MAX_BYTES,
  FINGERPRINT_MAX_PATHS,
  UNTRACKED_NOISE_RE,
  clip,
  diffChunkPath,
  diffEvidenceSince,
  formatDiffStat,
  mixFileFingerprint,
  prioritizeDiff,
  readContextExcerpts,
  readReviewRules,
  readUntrackedEvidence,
  repoRelativePath,
  statusPathsOf,
  unquoteGitPath,
} from './evidence.js'
import {
  ORCHESTRATOR_REVIEW_PROMPT,
  ORCHESTRATOR_REVIEW_REPAIR_PROMPT,
  ORCHESTRATOR_SYSTEM_PREFIX,
  parseReviewVerdict,
  summarizeRequirementChecks,
} from './review-verdict.js'

// Re-exported for the public surface and the existing tests.
export { parseReviewVerdict, summarizeRequirementChecks } from './review-verdict.js'
export { unquoteGitPath, diffChunkPath, prioritizeDiff, formatDiffStat } from './evidence.js'
export { normalizeAdvanced, normalizeProfiles, ADVANCED_BOUNDS } from './state.js'
import {
  ADVANCED_BOUNDS,
  DEFAULT_AUTO_STALL_INTERVENTION,
  normalizeAdvanced,
  DEFAULT_REQUIRE_REVIEW,
  DEFAULT_TIMEOUT_SECONDS,
  appendSessionOrchestrationEntry,
  cacheHitRate,
  emptyUsage,
  freshStore,
  getSessionOrchestration,
  normalizeBoolean,
  normalizeRoleEfforts,
  normalizeSelection,
  patchSessionOrchestration,
  registerOrchestratorControls,
  recordOrchestratorUsage,
  recordTurnPlannerUsage,
  resolveEffectiveConfig,
  routeLabel,
  scaled,
  setLiveStatus,
  setRuntimeDefaults,
  setTaskUsage,
  totalInputTokens,
  usageLine,
  writeOrchestratorPreference,
} from './state.js'

export const name = 'orchestrator-mode'
export const inject = []

const FILE_MUTATING_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'str_replace_editor', 'office_write', 'office_edit',
])

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'terminal_send'])

// Host built-ins that only read. Everything not listed here is still safe: a
// tool that is not a known writer falls through to the read-only fingerprint
// comparison below, so an unknown or third-party MCP tool only dirties the
// workspace when it actually changes a file.
const READ_TOOLS = new Set([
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
const GIT_EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Consecutive failing shell calls that mean the executor is stuck in an edit→test loop. */
const SHELL_FAIL_STREAK_TRIGGER = 3

/** Rounds after which a review thread is rebuilt around a fresh sessionId. */
const MAX_THREAD_ROUNDS = 6

const NON_WORK_TOOLS = new Set([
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

const SELECT_WAIT_MS = 10 * 60 * 1000
const MAX_TRACKED_TASKS = 200
const ERROR_STREAK_TRIGGER = 2
const DEFAULT_MAX_REVIEW_ROUNDS = 3
const MAX_FORWARDED_IMAGES = 4
const NOTICE_SUMMARY_MAX_CHARS = 120
const MAX_RECENT_TOOL_ERRORS = 3
const RECENT_TOOL_ERROR_MAX_CHARS = 900
const SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024
// Runtime-observed shell checks: how many recent commands the review evidence
// may cite, and how much of each result is kept.
const RECENT_CHECK_LIMIT = 6
const CHECK_TAIL_MAX_CHARS = 240
const SHELL_COMMAND_MAX_CHARS = 200
const SHELL_RESULT_TEXT_MAX_CHARS = 20000

const SCREENSHOT_MEDIA_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])


const ORCHESTRATOR_PLAN_PROMPT = `${ORCHESTRATOR_SYSTEM_PREFIX}

[Role: TASK PLANNING & DESIGN DECISIONS — NOT rewriting whole files yourself]
1. Produce a crisp, actionable, decision-complete plan grounded in the user's exact request and the Executor's discovery summary.
2. State concrete design decisions (architecture, boundaries, data flow, edge cases) so the Executor does not have to guess or invent design choices.
3. Specify the exact verification checks (build, tests, lint, or visual render checks) the Executor must run before calling \`orchestrator_review\`.

Structure your response cleanly:
**Goal & Constraints** — restate the exact user deliverables and non-negotiable constraints.
**Design Decisions** — key architectural choices and why.
**Execution Plan** — numbered steps referencing concrete files/modules for the Executor to retrieve, edit, build, and test.
**Verification Plan** — exact commands/checks required before final review.`

const ORCHESTRATOR_DECIDE_PROMPT = `${ORCHESTRATOR_SYSTEM_PREFIX}

[Role: BINDING DESIGN DECISION mid-task]
1. Pick the simplest, safest, highest-quality option that satisfies the user's requirements and existing codebase patterns.
2. Give a clear ruling (no wishy-washy "you could do A or B"), explain the rationale briefly, and list concrete next steps + verification checks.
3. If the Executor is stuck in an error loop, diagnose the likely root cause and tell it the exact file/symbol/command to inspect instead of repeating the same failing edit.`

const ORCHESTRATOR_STALL_PROMPT = `${ORCHESTRATOR_SYSTEM_PREFIX}

[Role: AUTOMATIC STALL INTERVENTION after consecutive tool failures]
1. Only intervene if you see a concrete root cause, wrong direction, or prompt-injection risk worth steering right now.
2. If the Executor is already recovering sensibly, reply ONLY with the exact token:
NO_CONCERNS
3. Otherwise keep guidance under 220 English words (450 Chinese characters), naming the specific mistake and the exact check or fix.`

const MODE_PROTOCOL = `Orchestrator mode protocol.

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

const text = value => [{ type: 'text', text: value }]

const objectSchema = (properties, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length === 0 ? {} : { required }),
})

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const nested of Object.values(value)) deepFreeze(nested)
  return Object.freeze(value)
}

function createNoticeMessage(body, summary) {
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

function isNoConcerns(answer) {
  const trimmed = String(answer ?? '').trim()
  return trimmed === 'NO_CONCERNS' || /^NO_CONCERNS[.!]?$/i.test(trimmed)
}

function estimateTokens(value) {
  const string = typeof value === 'string' ? value : String(value ?? '')
  let wide = 0
  for (let index = 0; index < string.length; index += 1) {
    if (string.charCodeAt(index) > 0x2e7f) wide += 1
  }
  const narrow = string.length - wide
  return Math.ceil(wide / 1.2 + narrow / 3.8)
}

function estimateMessagesTokens(systemPrompt, messages) {
  let total = estimateTokens(systemPrompt)
  for (const message of messages ?? []) {
    for (const block of message?.content ?? []) {
      if (block?.type === 'text') total += estimateTokens(block.text)
      else if (block?.type === 'image') total += 1024
    }
  }
  return total
}

function routeKeyOf(selection) {
  return `${selection.provider}\u0000${selection.model}\u0000${selection.reasoningEffort ?? ''}`
}

function orchestratorSessionId(rootId, turnMarker, suffix) {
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
function mergeCallUsage(base, extra) {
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

function requirementsSignature(digest) {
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
function conversationUserMessageCount(agent) {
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
function writtenPathsOf(args) {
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
function noteTouchedFiles(state, cwd, repoRoot, rawPaths) {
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
function syncReviewTurn(state, marker, rootId) {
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
function shellCommandOf(execution) {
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
function toolResultTextOf(result) {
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
function noteRecentCheck(state, command, outcome, durationMs) {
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
function tailOf(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (value.length === 0) return ''
  const lines = value.split('\n').filter(line => line.trim().length > 0)
  const tail = lines.slice(-3).join('\n').trim()
  return tail.length === 0 ? '' : tail
}

function formatCheckDuration(ms) {
  const value = Math.max(0, Number(ms) || 0)
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`
}

/**
 * The read-only block appended under the Executor's hand-written verification
 * text. Each line is what the runtime actually observed: the command, its exit
 * status, how long it took, and whether it still describes the current
 * workspace (`fresh`) or predates the last edit (`stale`).
 */
function shellCheckLines(state) {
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

/**
 * Parse structured JSON returned by `orchestrator_review` and enforce
 * deterministic gate rules: any blocker/major forces `fail`, and a `fail`
 * with zero findings gets a synthetic major finding so the gate stays locked.
 */
export function apply(ctx, config = {}) {
  if (config.hostUi === true) {
    ctx.inject(['webServer'], (scope) => {
      applyOrchestratorUi(scope)
    })
    return
  }

  ctx.inject(['tools'], (toolCtx) => {
    applyOrchestratorPreset(toolCtx, config)
  })
}

function applyOrchestratorPreset(ctx, config = {}) {
  const timeoutSeconds = Number.isFinite(config.timeoutSeconds) && config.timeoutSeconds > 0
    ? config.timeoutSeconds
    : DEFAULT_TIMEOUT_SECONDS
  const maxReviewRounds = Number.isInteger(config.maxReviewRounds) && config.maxReviewRounds > 0
    ? config.maxReviewRounds
    : DEFAULT_MAX_REVIEW_ROUNDS
  const maxCallsPerTask = Number.isInteger(config.maxCallsPerTask) && config.maxCallsPerTask > 0
    ? config.maxCallsPerTask
    : 30
  const maxNudges = Number.isInteger(config.maxNudges) && config.maxNudges >= 0 ? config.maxNudges : 2
  const diffMaxChars = Number.isInteger(config.diffMaxChars) && config.diffMaxChars > 0 ? config.diffMaxChars : 28000
  const outputMaxChars = Number.isInteger(config.outputMaxChars) && config.outputMaxChars > 0 ? config.outputMaxChars : 14000
  // Re-reviews send only what changed since the previous review. Set false to
  // always send the complete diff (for example when debugging the reviewer).
  const incrementalReview = config.incrementalReview !== false
  const reviewThread = config.reviewThread === 'always' || config.reviewThread === 'off'
    ? config.reviewThread
    : 'auto'
  // Per-role reasoning depth (and an optional lighter model for automatic stall
  // checks) keeps `decide`/`stall` cheap without flattening `plan`/`review`.
  const roleEfforts = normalizeRoleEfforts(config.roleEfforts)
  const stallSelection = normalizeSelection(config.stallSelection)
  const fallbackSelection = normalizeSelection(config.fallbackSelection)
  // `advanced` in the preset is an override layer on top of the top-level keys.
  const advancedOverrides = normalizeAdvanced(config.advanced)
  const advancedConfig = advancedOverrides === null || advancedOverrides === undefined
    ? {}
    : Object.fromEntries(Object.entries(advancedOverrides).filter(([, value]) => value !== null && value !== undefined))
  // Repository review rules: a path (relative to the repository root) or false.
  const reviewRulesFile = config.reviewRulesFile === false
    ? false
    : (typeof config.reviewRulesFile === 'string' && config.reviewRulesFile.trim().length > 0
        ? config.reviewRulesFile.trim()
        : '.dsh/orchestrator-review.md')

  const configDefaults = {
    selection: normalizeSelection(
      typeof config.provider === 'string' && typeof config.model === 'string'
        ? { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }
        : undefined,
    ),
    executorSelection: normalizeSelection(
      typeof config.executorProvider === 'string' && typeof config.executorModel === 'string'
        ? {
            provider: config.executorProvider,
            model: config.executorModel,
            reasoningEffort: config.executorReasoningEffort,
          }
        : undefined,
    ),
    requireReview: normalizeBoolean(config.requireReview) ?? DEFAULT_REQUIRE_REVIEW,
    autoStallIntervention: normalizeBoolean(config.autoStallIntervention) ?? DEFAULT_AUTO_STALL_INTERVENTION,
    ...(roleEfforts === undefined ? {} : { roleEfforts }),
    ...(stallSelection === undefined ? {} : { stallSelection }),
    ...(fallbackSelection === undefined ? {} : { fallbackSelection }),
    // Runtime overrides start from the preset values, so a stored session/global
    // override replaces one key and keeps the rest of the preset intact.
    advanced: {
      maxReviewRounds,
      maxCallsPerTask,
      diffMaxChars,
      reviewThread,
      incrementalReview,
      timeoutSeconds,
      ...advancedConfig,
    },
    // The browser reads this back to word the "interrupt" hint with the real
    // per-call timeout instead of assuming the 5 minute default.
    timeoutSeconds: advancedConfig.timeoutSeconds ?? timeoutSeconds,
  }

  setRuntimeDefaults(configDefaults)

  const tasks = new Map()
  const stateOf = (rootId) => {
    let state = tasks.get(rootId)
    if (state === undefined) {
      state = {
        plan: undefined,
        decisions: [],
        calls: 0,
        dirty: false,
        reviewGate: 'clean', // 'clean' | 'needs_review' | 'failed' | 'passed' | 'exhausted'
        // Monotonic mutation counter: a review records it before collecting
        // evidence and re-checks it when the reply arrives, so an edit made
        // while the review was in flight can never be unlocked by a stale pass.
        mutationSeq: 0,
        reviewRoundsInTurn: 0,
        turnMarker: undefined,
        touchedFiles: new Set(),
        lastFindings: [],
        reviewEvidence: undefined,
        reviewThread: undefined,
        reviewEpoch: 0,
        threadCacheIneffective: false,
        reviewRouteKey: undefined,
        reviewReqSig: undefined,
        lastUnavailable: false,
        reviewUnavailable: false,
        turnBaseHead: undefined,
        nudges: 0,
        declined: false,
        errorStreak: 0,
        shellFailStreak: 0,
        // Recent shell commands of this turn with their real exit status, used
        // to cross-check the Executor's hand-written `verification` text.
        recentChecks: [],
        usage: emptyUsage(),
      }
      tasks.set(rootId, state)
      // The host route (and therefore the browser half) reaches these through a
      // `Symbol.for` registry; without one the panel simply offers no controls.
      registerOrchestratorControls(rootId, {
        interrupt: () => interruptActiveCalls(rootId) > 0,
        resetReviewSession: () => {
          state.reviewThread = undefined
          // Drop the incremental baseline too: the fresh reviewer must receive
          // the complete diff rather than "only what changed since last round".
          state.reviewEvidence = undefined
          state.threadCacheIneffective = false
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
          return state.reviewEpoch
        },
        bypassGateOnce: () => {
          state.reviewGate = 'clean'
          state.dirty = false
          state.nudges = 0
          patchSessionOrchestration(rootId, { reviewGate: state.reviewGate })
          return true
        },
      })
      if (tasks.size > MAX_TRACKED_TASKS) {
        const oldest = tasks.keys().next().value
        if (oldest !== undefined && oldest !== rootId) tasks.delete(oldest)
      }
    }
    return state
  }

  const activeCalls = new Map()
  function trackActiveCall(rootId, entry) {
    let set = activeCalls.get(rootId)
    if (set === undefined) {
      set = new Set()
      activeCalls.set(rootId, set)
    }
    set.add(entry)
    return () => {
      set.delete(entry)
      if (set.size === 0) activeCalls.delete(rootId)
    }
  }

  function interruptActiveCalls(rootId) {
    const set = activeCalls.get(rootId)
    if (set === undefined) return 0
    let count = 0
    for (const entry of set) {
      try {
        entry.interruptByUser()
        count += 1
      } catch {}
    }
    return count
  }

  /**
   * Diff-priority set for a review: files edited this turn plus the Executor's
   * declared focus areas, normalized the same way as the touched-file ledger.
   */
  function priorityPathsFor(state, cwd, repoRoot, focus) {
    const priority = new Set(state.touchedFiles ?? [])
    if (!Array.isArray(focus)) return priority
    for (const raw of focus) {
      if (typeof raw !== 'string' || raw.trim().length === 0) continue
      priority.add(repoRelativePath(cwd, repoRoot, raw.trim()))
    }
    return priority
  }

  const sessions = () => ctx.get('sessions')

  function rootIdOf(agent) {
    if (agent === undefined) return undefined
    const subagents = ctx.get('subagents')
    if (subagents !== undefined) {
      try {
        return subagents.rootOf(agent).session.header.id
      } catch {}
    }
    let header = agent.session?.header
    if (header === undefined) return agent.id
    const seen = new Set([header.id])
    while (header.parentSession !== undefined && !seen.has(header.parentSession)) {
      const parent = sessions()?.get(header.parentSession)
      if (parent === undefined) return header.parentSession
      seen.add(parent.header.id)
      header = parent.header
    }
    return header.id
  }

  function effectiveFor(agent) {
    const rootId = rootIdOf(agent)
    const store = freshStore()
    const resolved = resolveEffectiveConfig(store, rootId, configDefaults)
    const activeSelection = resolved.selection === null ? undefined : resolved.selection
    const effective = {
      ...resolved,
      rootId,
      activeSelection,
    }
    pinInheritedDefaults(effective)
    return effective
  }

  /**
   * The model + reasoning effort one Orchestrator role should run with.
   *
   * Zero configuration is fully backward compatible: with no `roleEfforts` and
   * no `stallSelection` every role resolves to the main selection exactly as
   * before. A configured effort overrides only that role; the automatic stall
   * check may also run on its own lighter model.
   */
  function selectionForKind(effective, kind) {
    const dedicatedStall = kind === 'stall'
      && effective.stallSelection !== null
      && effective.stallSelection !== undefined
      && typeof effective.stallSelection === 'object'
    const base = dedicatedStall ? effective.stallSelection : effective.activeSelection
    if (base === undefined || base === null) return base
    const effort = effective.roleEfforts !== null && typeof effective.roleEfforts === 'object'
      ? effective.roleEfforts[kind]
      : undefined
    if (typeof effort !== 'string' || effort.length === 0) return base
    return { ...base, reasoningEffort: effort }
  }

  /** Effective runtime limits: session override > global override > preset config. */
  function limitsFor(effective) {
    const advanced = effective?.advanced !== null && typeof effective?.advanced === 'object'
      ? effective.advanced
      : {}
    const pick = (key, fallback) => {
      const value = advanced[key]
      return value === undefined || value === null ? fallback : value
    }
    return {
      maxReviewRounds: pick('maxReviewRounds', maxReviewRounds),
      maxCallsPerTask: pick('maxCallsPerTask', maxCallsPerTask),
      diffMaxChars: pick('diffMaxChars', diffMaxChars),
      reviewThread: pick('reviewThread', reviewThread),
      incrementalReview: pick('incrementalReview', incrementalReview),
      timeoutSeconds: pick('timeoutSeconds', timeoutSeconds),
    }
  }

  /** The configured backup model, when it is usable and differs from the primary. */
  function fallbackFor(effective, selection) {
    const fallback = effective?.fallbackSelection
    if (fallback === null || fallback === undefined || typeof fallback !== 'object') return undefined
    if (typeof fallback.provider !== 'string' || fallback.provider.length === 0) return undefined
    if (typeof fallback.model !== 'string' || fallback.model.length === 0) return undefined
    if (selection !== undefined && selection !== null
      && fallback.provider === selection.provider && fallback.model === selection.model) {
      return undefined
    }
    return fallback
  }

  /** Disclosure text for a request the backup model answered. */
  function fallbackNote(from, to, reason) {
    const why = typeof reason === 'string' && reason.length > 0 ? ` (${clip(reason, 160)})` : ''
    return `Primary Orchestrator ${routeLabel(from.provider, from.model)} was unavailable${why}; this reply came from the fallback ${routeLabel(to.provider, to.model)}.`
  }

  /** Notes attached to a successful tool result: fallback disclosure + truncation. */
  function noteLines(fallback, res) {
    const lines = []
    if (fallback !== undefined) lines.push(fallbackNote(fallback.from, fallback.to, fallback.reason))
    if (res?.truncated === true) lines.push('Truncated at Orchestrator max output tokens.')
    return lines
  }

  /**
   * Freeze a conversation at the values it is actually using the first time it
   * runs through the Orchestrator.
   *
   * Without this, a conversation that never picked its own model has no
   * `store.sessions` entry, so a default promoted in another conversation would
   * silently rewrite it later. The entry is written lazily (one save, then the
   * cheap entry check skips it) and marked with `pinnedAt` like the entries
   * `pinSessionsToCurrentGlobal` creates.
   */
  function pinInheritedDefaults(effective) {
    const rootId = effective.rootId
    if (typeof rootId !== 'string' || rootId.length === 0) return
    const store = freshStore()
    const entry = store.sessions?.[rootId]
    const pinSelection = effective.selection !== undefined
      && effective.selectionScope !== 'session'
      && effective.selectionScope !== 'unset'
      && (entry === undefined || !('selection' in entry))
    const pinExecutor = effective.executorSelection !== undefined
      && effective.executorScope !== 'session'
      && effective.executorScope !== 'unset'
      && (entry === undefined || !('executorSelection' in entry))
    if (!pinSelection && !pinExecutor) return
    try {
      // `writeOrchestratorPreference` adopts its own write, so the preference
      // cache is current for the rest of this turn without an extra call here.
      writeOrchestratorPreference({
        scope: 'session',
        sessionId: rootId,
        ...(pinSelection ? { hasSelection: true, selection: effective.selection } : {}),
        ...(pinExecutor ? { hasExecutorSelection: true, executorSelection: effective.executorSelection } : {}),
        pinned: true,
      })
    } catch {
      // Pinning is best-effort; the conversation still resolves correctly now.
    }
  }

  let catalogue
  const catalogueAt = { value: 0 }
  let cataloguePromise

  /**
   * Flatten every provider's models into one route list, with metadata attached.
   *
   * Providers are listed a few at a time instead of one after another, and the
   * metadata already resolved here is carried on the route so `orchestrator_models`
   * does not pay a second pass. Concurrent callers share one in-flight build:
   * a plan and a model listing in the same turn would otherwise both walk every
   * provider.
   */
  async function loadCatalogue() {
    if (catalogue !== undefined && Date.now() - catalogueAt.value < 60_000) return catalogue
    if (cataloguePromise !== undefined) return cataloguePromise
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('The llm service is not available in this Host.')
    const build = (async () => {
      const providers = await describeAllProviders(llm)
      const routes = []
      for (const entry of providers) {
        const provider = entry.provider
        const providerName = provider.name ?? provider.id
        if (entry.error !== undefined) {
          routes.push({ provider: provider.id, providerName, error: entry.error })
          continue
        }
        for (const item of entry.described) {
          const model = item.model
          routes.push({
            provider: provider.id,
            providerName,
            model: model.id,
            modelName: model.name ?? model.id,
            description: model.description,
            inputModalities: model.inputModalities,
            info: item.info,
          })
        }
      }
      catalogue = routes
      catalogueAt.value = Date.now()
      return routes
    })().finally(() => {
      if (cataloguePromise === build) cataloguePromise = undefined
    })
    cataloguePromise = build
    return build
  }

  function effortIds(info) {
    return (info?.reasoning?.efforts ?? []).map(effort => effort.id)
  }

  /** Panel-facing summary of one catalogue route, reusing the resolved metadata. */
  function routeSummary(route) {
    const metadata = route.info
    const modalities = metadata?.inputModalities ?? route.inputModalities
    return {
      model: route.model,
      name: route.modelName,
      ...(metadata?.reasoning?.efforts ? { efforts: effortIds(metadata) } : {}),
      ...(metadata?.context === undefined ? {} : { contextWindow: metadata.context.contextWindow }),
      ...(Array.isArray(modalities) && modalities.includes('image') ? { supportsImages: true } : {}),
    }
  }

  // ---------------------------------------------------------------------------
  // Token-efficient requirement digest (preserves 100% of user messages + images)
  // ---------------------------------------------------------------------------

  function extractConversationDigest(messages, tokenBudget) {
    const userMessages = []
    const images = []
    let recentAssistant = ''
    const recentToolErrors = []
    const toolCallNames = new Map()

    for (const message of messages ?? []) {
      if (message.role === 'system') continue
      const textParts = []
      for (const block of message.content ?? []) {
        if (!block) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'image') {
          if (block.offloaded !== true && block.attachment !== undefined) {
            images.push(block.attachment)
            textParts.push(`[image #${images.length} attached]`)
          } else {
            textParts.push('[image attached]')
          }
        } else if (block.type === 'file') {
          textParts.push(`[file: ${block.attachment?.name ?? 'attachment'}]`)
        } else if (block.type === 'tool-call' && block.id && block.name) {
          toolCallNames.set(block.id, block.name)
        }
      }
      const joined = textParts.join('\n').trim()
      if (message.role === 'user' && message.source?.form !== 'notice') {
        if (joined.length > 0) userMessages.push(clip(joined, 8000))
      } else if (message.role === 'assistant' && joined.length > 0) {
        recentAssistant = clip(joined, 1800)
      } else if (message.role === 'tool' && message.isError === true && joined.length > 0) {
        // DSH tool results carry `toolCallId`; older/fake sessions may only carry
        // the source call id. Either way, name the failing tool so the stall
        // diagnosis can tell a repeated failure from a new one.
        const callId = typeof message.toolCallId === 'string' ? message.toolCallId : message.source?.callId
        const toolName = (typeof callId === 'string' ? toolCallNames.get(callId) : undefined) ?? 'tool'
        recentToolErrors.push(`[${toolName} error]\n${clip(joined, RECENT_TOOL_ERROR_MAX_CHARS)}`)
        if (recentToolErrors.length > MAX_RECENT_TOOL_ERRORS) recentToolErrors.shift()
      }
    }

    const reqLines = userMessages.map((msg, idx) => `[user message #${idx + 1}]\n${msg}`)
    let reqSection = reqLines.join('\n\n')
    while (estimateTokens(reqSection) > Math.max(1200, Math.floor(tokenBudget * 0.45)) && reqLines.length > 2) {
      // Keep the very first user message and the newest ones, dropping only middle prose if extreme.
      reqLines.splice(1, 1)
      reqSection = reqLines.join('\n\n')
    }

    return {
      userRequirements: reqSection || '(no user messages found)',
      recentAssistant,
      recentToolError: recentToolErrors.join('\n\n'),
      recentToolErrors,
      images: images.slice(-MAX_FORWARDED_IMAGES),
    }
  }

  // ---------------------------------------------------------------------------
  // Ground-truth repository evidence & change fingerprinting (Git + non-Git)
  // ---------------------------------------------------------------------------

  function runGit(args, cwd, signal) {
    return new Promise(resolve => {
      try {
        const fullArgs = args[0] === '-c' ? args : ['-c', 'core.quotepath=false', ...args]
        execFile('git', fullArgs, { cwd, maxBuffer: 8 * 1024 * 1024, signal, timeout: 20_000 }, (error, stdout) => {
          resolve(error === null ? String(stdout) : undefined)
        })
      } catch {
        resolve(undefined)
      }
    })
  }

  // `git status` and `git diff` always print paths relative to the repository
  // root, never to the process cwd. In a monorepo whose session started in a
  // package subdirectory, joining cwd + path used to produce a duplicated path
  // and every untracked file silently disappeared from the review evidence (and
  // every dirty file hashed to `:missing`). One cached `--show-toplevel` per cwd
  // fixes the base for every caller.
  const gitRootCache = new Map()

  /** Whether `cwd` (or an ancestor) carries a `.git` entry, file or directory. */
  function hasGitMarker(cwd) {
    let current = resolve(cwd)
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        statSync(join(current, '.git'))
        return true
      } catch {
        // Keep walking towards the filesystem root.
      }
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
    return false
  }

  async function resolveGitRoot(cwd, signal) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    const cached = gitRootCache.get(cwd)
    if (cached !== undefined) return cached
    const top = await runGit(['rev-parse', '--show-toplevel'], cwd, signal)
    if (top === undefined) {
      // A non-git directory is stable and worth caching; a git repository whose
      // lookup failed (abort, timeout) must be retried on the next call.
      if (hasGitMarker(cwd)) return cwd
      gitRootCache.set(cwd, cwd)
      return cwd
    }
    const root = top.trim().length === 0 ? cwd : top.trim()
    gitRootCache.set(cwd, root)
    if (gitRootCache.size > 200) {
      const oldest = gitRootCache.keys().next().value
      if (oldest !== undefined && oldest !== cwd) gitRootCache.delete(oldest)
    }
    return root
  }

  /**
   * Remember where HEAD stood when the turn first touched the repository.
   *
   * A review that sees only `git diff HEAD` goes blind once the Executor commits
   * its work. Capture `{ captured: true, sha }` before the first mutating call so
   * the reviewer can diff from the turn's starting point instead. `sha === undefined`
   * means the repository was still unborn, which needs the empty-tree diff.
   */
  async function captureTurnBaseHead(state, cwd, signal) {
    if (state.turnBaseHead !== undefined) return
    if (typeof cwd !== 'string' || cwd.length === 0) return
    const head = await runGit(['rev-parse', '--verify', 'HEAD'], cwd, signal)
    state.turnBaseHead = { captured: true, sha: head === undefined ? undefined : head.trim() }
  }

  function snapshotNonGitTree(cwd, maxFiles = 250) {
    const entries = []
    const walk = (dir, depth) => {
      if (entries.length >= maxFiles || depth > 4) return
      let items
      try {
        items = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      items.sort((a, b) => a.name.localeCompare(b.name))
      for (const item of items) {
        if (entries.length >= maxFiles) break
        const full = join(dir, item.name)
        const rel = relative(cwd, full)
        if (UNTRACKED_NOISE_RE.test(rel)) continue
        if (item.isDirectory()) {
          walk(full, depth + 1)
        } else if (item.isFile()) {
          try {
            const st = statSync(full)
            entries.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`)
          } catch {}
        }
      }
    }
    walk(cwd, 0)
    return entries
  }

  /**
   * Cheap, bounded workspace fingerprint for read-only shell calls.
   *
   * This used to run a full `git diff HEAD` (up to 8 MB) before and after every
   * read-only command. Now it reads only `status`, `HEAD` and the dirty/untracked
   * files' own fingerprints, and never diffs. `.git/index` is deliberately not
   * part of the hash: `git status` may refresh and rewrite the index, which would
   * mark a read-only command as a change.
   */
  async function workspaceFingerprint(cwd, signal) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    const [status, head, repoRoot] = await Promise.all([
      runGit(['status', '--porcelain', '-uall'], cwd, signal),
      runGit(['rev-parse', '--verify', 'HEAD'], cwd, signal),
      resolveGitRoot(cwd, signal),
    ])
    if (status !== undefined) {
      const hash = createHash('sha256')
      hash.update(head === undefined ? 'UNBORN' : head.trim())
      hash.update('\0')
      hash.update(status)
      for (const path of statusPathsOf(status).slice(0, FINGERPRINT_MAX_PATHS)) {
        mixFileFingerprint(hash, repoRoot ?? cwd, path)
      }
      return `git:${hash.digest('hex')}`
    }
    const snap = snapshotNonGitTree(cwd)
    const hash = createHash('sha256')
    hash.update(snap.join('\n'))
    return `fs:${hash.digest('hex')}`
  }

  function sniffImageMediaType(buffer) {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return 'image/png'
    }
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
    if (buffer.length >= 6 && buffer.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
    if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      return 'image/webp'
    }
    return undefined
  }

  function insideDirectory(base, candidate) {
    return candidate === base || candidate.startsWith(base.endsWith(sep) ? base : base + sep)
  }

  /**
   * Resolve one caller-supplied screenshot path, refusing paths outside `cwd`.
   *
   * The lexical check alone lets a symlink inside the workspace point at an
   * image outside it; the real paths are compared as well. A path that does not
   * exist keeps its lexical value so the caller reports "unreadable" rather than
   * a misleading "outside the working directory".
   */
  function resolveInsideDirectory(cwd, candidate) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    const base = resolve(cwd)
    const full = isAbsolute(candidate) ? resolve(candidate) : resolve(base, candidate)
    if (!insideDirectory(base, full)) return undefined
    let realBase
    try {
      realBase = realpathSync(base)
    } catch {
      realBase = base
    }
    let realFull
    try {
      realFull = realpathSync(full)
    } catch {
      return full
    }
    return insideDirectory(realBase, realFull) ? realFull : undefined
  }

  /**
   * Read and hash local screenshot files in memory before admitting attachments,
   * so follow-up rounds in a multi-turn thread can skip unchanged screenshots
   * without writing duplicate attachments or paying for identical images again.
   */
  function readScreenshotCandidates(cwd, screenshots, capacity) {
    if (capacity <= 0 || !Array.isArray(screenshots) || screenshots.length === 0) {
      return { candidates: [], notes: [] }
    }
    const candidates = new Map()
    const notes = []
    for (const raw of screenshots.slice(0, capacity)) {
      if (typeof raw !== 'string' || raw.trim().length === 0) continue
      const requested = raw.trim()
      const full = resolveInsideDirectory(cwd, requested)
      if (full === undefined) {
        notes.push(`${requested} (outside the working directory)`)
        continue
      }
      if (candidates.has(full)) continue
      let buffer
      try {
        const stats = statSync(full)
        if (!stats.isFile() || stats.size === 0 || stats.size > SCREENSHOT_MAX_BYTES) {
          notes.push(`${requested} (unreadable or too large)`)
          continue
        }
        buffer = readFileSync(full)
      } catch {
        notes.push(`${requested} (unreadable)`)
        continue
      }
      const mediaType = sniffImageMediaType(buffer) ?? SCREENSHOT_MEDIA_TYPES.get(`.${full.split('.').pop()?.toLowerCase() ?? ''}`)
      if (mediaType === undefined) {
        notes.push(`${requested} (not a supported image)`)
        continue
      }
      const sha256 = createHash('sha256').update(buffer).digest('hex')
      candidates.set(full, {
        key: full,
        requested,
        name: basename(full),
        mediaType,
        buffer,
        sha256,
      })
    }
    return { candidates: [...candidates.values()], notes }
  }

  async function admitScreenshotCandidates(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { images: [], admittedCandidates: [], notes: [] }
    }
    const attachments = ctx.get('attachments')
    if (attachments === undefined || typeof attachments.admitPromptContent !== 'function') {
      return {
        images: [],
        admittedCandidates: [],
        notes: ['(this Host cannot attach local images to the Orchestrator call)'],
      }
    }
    const parts = candidates.map(c => ({
      type: 'image',
      mediaType: c.mediaType,
      data: c.buffer.toString('base64'),
      name: c.name,
    }))
    try {
      const admitted = await attachments.admitPromptContent(parts)
      const images = []
      const admittedCandidates = []
      admitted.forEach((part, index) => {
        if (part?.type === 'image' && part.attachment !== undefined) {
          images.push(part.attachment)
          if (index < candidates.length) admittedCandidates.push(candidates[index])
        }
      })
      return { images, admittedCandidates, notes: [] }
    } catch (error) {
      return {
        images: [],
        admittedCandidates: [],
        notes: [`(image attachment refused: ${error instanceof Error ? error.message : String(error)})`],
      }
    }
  }

  async function collectRepositoryEvidence(cwd, signal, charBudget = diffMaxChars, priority, turnBaseHead) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    // `status`, `HEAD` and the repository root are independent; run them in parallel.
    const [status, head, repoRoot] = await Promise.all([
      runGit(['status', '--porcelain', '-uall'], cwd, signal),
      runGit(['rev-parse', '--verify', 'HEAD'], cwd, signal),
      resolveGitRoot(cwd, signal),
    ])
    if (status === undefined) {
      const files = snapshotNonGitTree(cwd, 120)
      if (files.length === 0) return undefined
      return {
        text: [
          '[workspace snapshot collected by runtime (non-git directory)]',
          'Files (path:bytes:mtimeMs):',
          ...files.map(line => `  ${line}`),
        ].join('\n'),
        chunks: new Map(),
        untracked: new Map(),
      }
    }

    const currentHead = head === undefined ? undefined : head.trim()
    const unborn = currentHead === undefined
    // A task whose Executor commits before submitting would otherwise hand the
    // reviewer an empty diff. Capture the turn's starting HEAD and diff from it,
    // falling back to the empty tree when the repository had no first commit.
    const captured = turnBaseHead?.captured === true
    const baseSha = captured ? turnBaseHead.sha : undefined
    const emptyTreeDiff = captured && baseSha === undefined && currentHead !== undefined
    const committedSinceTurn = captured && baseSha !== undefined && currentHead !== baseSha
    const diffTarget = emptyTreeDiff
      ? GIT_EMPTY_TREE_SHA
      : committedSinceTurn
        ? baseSha
        : undefined

    // The diff and the commit log are independent too. There is no `git diff
    // --stat` child process any more: the stats are counted from the diff text
    // below, which an unborn repository's two diffs also feed.
    let workingDiff
    let stagedDiff
    let commitLog
    if (emptyTreeDiff) {
      [workingDiff, commitLog] = await Promise.all([
        runGit(['--no-pager', 'diff', GIT_EMPTY_TREE_SHA], cwd, signal),
        runGit(['--no-pager', 'log', '--oneline'], cwd, signal),
      ])
    } else if (committedSinceTurn) {
      [workingDiff, commitLog] = await Promise.all([
        runGit(['--no-pager', 'diff', baseSha], cwd, signal),
        runGit(['--no-pager', 'log', '--oneline', `${baseSha}..HEAD`], cwd, signal),
      ])
    } else {
      // A repository without a first commit keeps everything staged, where
      // `git diff` alone shows nothing; include the index as well.
      [workingDiff, stagedDiff] = await Promise.all([
        unborn
          ? runGit(['--no-pager', 'diff'], cwd, signal)
          : runGit(['--no-pager', 'diff', 'HEAD'], cwd, signal),
        unborn ? runGit(['--no-pager', 'diff', '--cached'], cwd, signal) : Promise.resolve(undefined),
      ])
    }

    const files = status
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && !UNTRACKED_NOISE_RE.test(line))
    const body = [workingDiff, stagedDiff].filter(chunk => typeof chunk === 'string' && chunk.trim().length > 0).join('\n')
    const log = typeof commitLog === 'string' ? commitLog.trim() : ''
    if (body.trim().length === 0 && files.length === 0 && log.length === 0) return undefined
    const stat = formatDiffStat(body)

    const budget = Math.max(2000, charBudget - 4000)
    const prioritized = prioritizeDiff(body, budget, priority)
    const untracked = readUntrackedEvidence(
      repoRoot ?? cwd,
      status,
      Math.max(0, budget - prioritized.diff.length),
      priority,
    )
    const chunkPaths = body
      .split(/^(?=diff --git )/m)
      .filter(chunk => chunk.length > 0)
      .map(chunk => diffChunkPath(chunk))
      .filter(path => path.length > 0)
    const changedPaths = [...new Set([...files, ...chunkPaths])]
    const sections = [
      '[repository evidence collected by runtime]',
      ...(diffTarget !== undefined
        ? [`Evidence baseline: ${emptyTreeDiff ? 'empty tree (repository had no first commit when this turn started)' : `HEAD ${diffTarget.slice(0, 12)} (captured at the start of this turn)`} — committed and uncommitted changes are both included.`]
        : []),
      'Changed files:',
      changedPaths.slice(0, 200).map(line => `  ${line}`).join('\n') || '  (none tracked)',
    ]
    if (log.length > 0) {
      sections.push('', 'Commits made during this task:', clip(log, 3000))
    }
    if (stat !== undefined) {
      sections.push('', `Diff stat: +${stat.added} -${stat.removed} across ${stat.files} file(s)`, clip(stat.text, 3000))
    }
    if (prioritized.diff.trim().length > 0) {
      sections.push('', '```diff', prioritized.diff.trim(), '```')
    } else {
      sections.push('', '(no tracked diff)')
    }
    if (untracked !== undefined) {
      // Only oversized new files: say so, instead of advertising "full contents"
      // over a block that carries annotations and no source.
      const onlySkipped = untracked.blocks.size === 0 && untracked.tooLarge.length > 0
      sections.push(
        '',
        onlySkipped
          ? 'Untracked new files (not shown: each is over the per-file evidence limit):'
          : 'Untracked new files (full contents; `git diff` cannot show them):',
        '```diff',
        untracked.text,
        '```',
      )
    }
    // Only the chunks that fit the budget count as reviewed; a file trimmed in
    // this round must be treated as new in the next one, not "unchanged".
    const omittedPaths = prioritized.omittedPaths
    const chunks = new Map()
    for (const chunk of body.split(/^(?=diff --git )/m).filter(item => item.length > 0)) {
      const path = diffChunkPath(chunk)
      if (path.length === 0 || omittedPaths.has(path)) continue
      // In an unborn repository the body concatenates the working-tree diff and
      // the staged diff, so one path can appear twice (staged then modified
      // again). Keep both halves; overwriting the first one made the next
      // incremental review treat a changed working tree as unchanged.
      const previous = chunks.get(path)
      chunks.set(path, previous === undefined ? chunk : `${previous}\n${chunk}`)
    }
    return {
      text: sections.join('\n'),
      chunks,
      untracked: untracked?.blocks ?? new Map(),
    }
  }

  // ---------------------------------------------------------------------------
  // Orchestrator model invocation + live status streaming
  // ---------------------------------------------------------------------------

  async function runOrchestrator({
    agent,
    selection,
    systemPrompt,
    body,
    images,
    messages: explicitMessages,
    sessionId: explicitSessionId,
    kind,
    trackReviewUnavailable = kind === 'review',
    signal,
    step,
    timeoutSeconds: callTimeoutSeconds = timeoutSeconds,
  }) {
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('The llm service is not available in this Host.')

    const rootId = rootIdOf(agent)
    const state = stateOf(rootId)
    // Keep the turn marker current before recording usage: a plan or decide can
    // run before the first review of a turn, and the panel keys planner usage by
    // this marker.
    syncReviewTurn(state, conversationUserMessageCount(agent), rootId)
    const startedAt = Date.now()

    const publishLive = (extra = {}) => {
      setLiveStatus(rootId, {
        kind,
        provider: selection.provider,
        model: selection.model,
        startedAt,
        ...(step === undefined ? {} : { step }),
        ...extra,
      })
    }

    publishLive({ status: 'running', chars: 0 })

    const controller = new AbortController()
    let timedOut = false
    let interruptedByUser = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, callTimeoutSeconds * 1000)
    const abort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const untrack = rootId === undefined ? () => {} : trackActiveCall(rootId, {
      interruptByUser: () => {
        interruptedByUser = true
        controller.abort()
      },
    })

    let prepared
    try {
      prepared = await llm.prepareCall({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      }, controller.signal)
    } catch (error) {
      if (selection.reasoningEffort !== undefined && !controller.signal.aborted) {
        try {
          prepared = await llm.prepareCall({ provider: selection.provider, model: selection.model }, controller.signal)
        } catch (retryError) {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          untrack()
          const msg = retryError instanceof Error ? retryError.message : String(retryError)
          state.lastUnavailable = true
          if (trackReviewUnavailable) state.reviewUnavailable = true
          publishLive({ status: 'unavailable', summary: msg })
          return { text: '', unavailable: true, interrupted: interruptedByUser, truncated: false, failure: msg }
        }
      } else {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        untrack()
        const msg = error instanceof Error ? error.message : String(error)
        state.lastUnavailable = true
        if (trackReviewUnavailable) state.reviewUnavailable = true
        publishLive({ status: 'unavailable', summary: msg })
        return { text: '', unavailable: true, interrupted: interruptedByUser, truncated: false, failure: msg }
      }
    }

    const acceptsImages = Array.isArray(prepared.inputModalities) && prepared.inputModalities.includes('image')
    let streamMessages
    if (Array.isArray(explicitMessages) && explicitMessages.length > 0) {
      streamMessages = explicitMessages.map(msg => {
        const blocks = Array.isArray(msg?.content) ? msg.content : []
        const content = acceptsImages ? blocks : blocks.filter(block => block?.type !== 'image')
        return {
          role: msg.role,
          content,
          ...(msg?.source === undefined ? {} : { source: msg.source }),
        }
      })
    } else {
      const content = [{ type: 'text', text: body }]
      if (acceptsImages && Array.isArray(images) && images.length > 0) {
        for (const attachment of images) {
          if (attachment !== undefined) content.push({ type: 'image', attachment })
        }
      }
      streamMessages = [{ role: 'user', content }]
    }
    const streamSessionId = explicitSessionId ?? orchestratorSessionId(rootId, state.turnMarker, `${kind}-${state.calls}`)

    let answer = ''
    let usage
    let failure
    let replayState
    let truncated = false
    let lastProgressAt = 0
    const callStarted = Date.now()
    try {
      const callConfig = prepared.config ?? {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      }
      const stream = prepared.stream({
        ...callConfig,
        system: systemPrompt,
        messages: streamMessages,
        ...(streamSessionId === undefined ? {} : { sessionId: streamSessionId }),
        signal: controller.signal,
        purpose: 'orchestrator',
      })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') {
          answer += chunk.text
          const now = Date.now()
          if (now - lastProgressAt >= 600) {
            lastProgressAt = now
            publishLive({ status: 'running', chars: answer.length })
          }
        } else if (chunk.type === 'usage') {
          usage = chunk.usage
        } else if (chunk.type === 'finish') {
          if (chunk.replayState !== undefined) replayState = chunk.replayState
          if (chunk.reason.kind === 'max-tokens') truncated = true
          if (chunk.reason.kind === 'error') failure = chunk.reason.failure?.message ?? 'the Orchestrator model returned an error'
          if (chunk.reason.kind === 'aborted' && timedOut) failure = `Orchestrator call exceeded ${callTimeoutSeconds}s`
        }
      }
    } catch (error) {
      if (!interruptedByUser) {
        failure = error instanceof Error ? error.message : String(error)
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      untrack()
    }

    const durationMs = Date.now() - callStarted
    const unavailable = failure !== undefined && answer.trim().length === 0
    recordOrchestratorUsage(state.usage, { kind, usage, durationMs, truncated, unavailable })
    recordTurnPlannerUsage(rootId, state.turnMarker, { usage, durationMs })
    if (rootId !== undefined && state.turnMarker !== undefined) {
      patchSessionOrchestration(rootId, { turnMarker: state.turnMarker })
    }
    setTaskUsage(rootId, state.usage)
    state.calls += 1

    if (interruptedByUser) {
      publishLive({ status: 'interrupted' })
      return { text: '', usage, interrupted: true, unavailable: false, truncated: false }
    }
    if (unavailable) {
      state.lastUnavailable = true
      if (trackReviewUnavailable) state.reviewUnavailable = true
      publishLive({ status: 'unavailable', summary: failure })
      return { text: '', usage, interrupted: false, unavailable: true, truncated: false, failure }
    }

    state.lastUnavailable = false
    if (trackReviewUnavailable) state.reviewUnavailable = false
    return {
      text: answer.trim(),
      usage,
      failure,
      interrupted: false,
      unavailable: false,
      truncated,
      durationMs,
      replayState,
      sentMessages: streamMessages,
      publishLive,
    }
  }

  /**
   * One cheap recovery attempt when a review reply is not usable JSON.
   *
   * Only the draft excerpt and the schema are sent again — never the diff or the
   * requirements — so a formatting hiccup costs a small call instead of a whole
   * extra Executor round. The caller keeps the original failure if this returns
   * undefined.
   */
  async function repairReviewJson(agent, selection, rawText, signal, budget, callTimeoutSeconds = timeoutSeconds) {
    if (typeof rawText !== 'string' || rawText.trim().length === 0) return undefined
    const rootId = rootIdOf(agent)
    const state = stateOf(rootId)
    try {
      const res = await runOrchestrator({
        agent,
        selection,
        systemPrompt: ORCHESTRATOR_REVIEW_REPAIR_PROMPT,
        body: clip([
          '[draft review output to convert]',
          clip(rawText, 12000),
          '',
          'Reply with ONLY the JSON object described by the system prompt.',
        ].join('\n'), budget * 3),
        images: [],
        sessionId: orchestratorSessionId(rootId, state.turnMarker, `repair-${state.calls}`),
        kind: 'review',
        trackReviewUnavailable: false,
        signal,
        timeoutSeconds: callTimeoutSeconds,
      })
      if (res.interrupted || res.unavailable || res.text.trim().length === 0) return undefined
      const parsed = parseReviewVerdict(res.text)
      return parsed.ok === true ? { parsed, usage: res.usage } : undefined
    } catch {
      return undefined
    }
  }

  async function resolveContextBudget(selection, signal) {
    let contextWindow = 128_000
    try {
      // The shared cache keeps a repeated plan/decide/review sequence from
      // paying one metadata round-trip before every single call.
      const info = await cachedModelInfo(ctx.get('llm'), selection.provider, selection.model)
      contextWindow = info?.context?.contextWindow ?? contextWindow
    } catch {}
    return Math.max(8_000, Math.floor((contextWindow - 8_000) * 0.72))
  }

  // ---------------------------------------------------------------------------
  // System prompt section
  // ---------------------------------------------------------------------------

  ctx.effect(() => {
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt === undefined) return () => {}
    return systemPrompt.section({
      name: 'orchestrator-mode-protocol',
      order: 120,
      text: MODE_PROTOCOL,
    })
  }, 'orchestrator-mode.protocol')

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  ctx.tools.register({
    name: 'orchestrator_plan',
    description: 'Ask the top-tier Orchestrator model to create a decision-complete task plan and make upfront architectural/design decisions before editing files. Sends a compact digest (saving tokens) rather than raw search logs.',
    parameters: objectSchema({
      summary: {
        type: 'string',
        description: 'Concise digest of what you discovered in the workspace (architecture, key files, constraints).',
      },
      relevantFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Key file paths relevant to the plan.',
      },
      openQuestions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Specific design choices or trade-offs you want the Orchestrator to settle now.',
      },
      constraints: {
        type: 'string',
        description: 'Build/runtime/environment constraints observed so far.',
      },
    }),
    output: {
      schema: objectSchema({
        plan: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        usage: { type: 'string' },
        spend: { type: 'string' },
        unavailable: { type: 'boolean' },
        interrupted: { type: 'boolean' },
        note: { type: 'string' },
      }, ['plan', 'provider', 'model']),
      render: (_args, value) => text([
        `Orchestrator Plan · ${value.provider} / ${value.model}`,
        '',
        value.plan,
        ...value.note === undefined ? [] : ['', value.note],
        ...value.usage === undefined ? [] : ['', `usage: ${value.usage}`],
        ...value.spend === undefined ? [] : ['', value.spend],
      ].join('\n')),
    },
    // The internal call timeout honours runtime overrides; the Host-level tool
    // timeout only needs to be an upper bound.
    timeoutMs: (ADVANCED_BOUNDS.timeoutSeconds.max + 60) * 1000,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('orchestrator_plan needs a calling agent')
      const effective = effectiveFor(exec.agent)
      const selection = selectionForKind(effective, 'plan')
      if (selection === undefined) {
        throw new Error('No Orchestrator model is chosen. Tell the user they can pick one in the model menu Orchestrator row (or call orchestrator_select), then retry.')
      }
      const rootId = effective.rootId
      const state = stateOf(rootId)
      const limits = limitsFor(effective)
      if (state.calls >= limits.maxCallsPerTask) {
        throw new Error(`This task reached the ${limits.maxCallsPerTask}-call Orchestrator limit. Finish with your own judgement and report remaining risks.`)
      }

      const budget = await resolveContextBudget(selection, exec.signal)
      const digest = extractConversationDigest(exec.agent.session.deriveMessages(), budget)
      const cwd = exec.agent.session.header.cwd
      const sections = [
        '[user requirements]',
        digest.userRequirements,
        '',
        '[planning request from Executor]',
        ...(cwd === undefined ? [] : [`Working directory: ${cwd}`]),
        ...(args.summary ? [`Executor discovery summary:\n${clip(args.summary, 6000)}`] : []),
        ...(Array.isArray(args.relevantFiles) && args.relevantFiles.length > 0
          ? [`Relevant files:\n${args.relevantFiles.slice(0, 40).map(f => `- ${f}`).join('\n')}`]
          : []),
        ...(args.constraints ? [`Observed constraints:\n${clip(args.constraints, 2000)}`] : []),
        ...(Array.isArray(args.openQuestions) && args.openQuestions.length > 0
          ? [`Design questions to decide:\n${args.openQuestions.map(q => `- ${q}`).join('\n')}`]
          : []),
        ...(state.plan ? ['', 'Earlier plan in this task:', clip(state.plan, 2500)] : []),
      ]

      const runPlan = candidate => runOrchestrator({
        agent: exec.agent,
        selection: candidate,
        systemPrompt: ORCHESTRATOR_PLAN_PROMPT,
        body: clip(sections.join('\n'), budget * 3),
        images: digest.images,
        kind: 'plan',
        signal: exec.signal,
        timeoutSeconds: limits.timeoutSeconds,
      })
      let res = await runPlan(selection)
      let usedSelection = selection
      let fallback
      // One backup attempt, only for a route that reported itself unavailable:
      // a user interrupt must never be retried on another model.
      if (res.unavailable && !res.interrupted) {
        const backup = fallbackFor(effective, selection)
        if (backup !== undefined) {
          const retried = await runPlan(backup)
          // An interrupt is an outcome of *this* call: adopt it instead of
          // reporting the primary's earlier unavailability. An abort that lands
          // during the backup's own prepareCall also surfaces as unavailable.
          if (!retried.unavailable || retried.interrupted) {
            if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
            usedSelection = backup
            res = retried
          }
        }
      }

      if (res.interrupted) {
        return {
          plan: 'Orchestrator planning was interrupted by a new user message. Read the new message first.',
          provider: usedSelection.provider,
          model: usedSelection.model,
          interrupted: true,
        }
      }
      if (res.unavailable) {
        return {
          plan: `Orchestrator unavailable: ${res.failure}. Proceed carefully using your own plan and note this in your final reply.`,
          provider: usedSelection.provider,
          model: usedSelection.model,
          unavailable: true,
        }
      }

      const plan = clip(res.text || '(empty plan returned)', outputMaxChars)
      state.plan = clip(plan, 4000)
      state.errorStreak = 0
      patchSessionOrchestration(rootId, {
        ...(typeof res.text !== 'string' || res.text.trim().length === 0
          ? {}
          : {
              plan: {
                text: clip(plan, 8000),
                at: Date.now(),
                provider: usedSelection.provider,
                model: usedSelection.model,
              },
            }),
        reviewGate: state.reviewGate,
        usage: { ...state.usage },
      })
      res.publishLive?.({
        status: 'done',
        summary: clip(plan.split('\n').find(l => l.trim().length > 0) ?? 'Plan ready', 120),
      })

      const usage = formatCallUsage(res.usage)
      const spend = usageLine(state.usage)
      return {
        plan,
        provider: usedSelection.provider,
        model: usedSelection.model,
        ...(usage === undefined ? {} : { usage }),
        ...(spend === undefined ? {} : { spend }),
        ...(noteLines(fallback, res).length === 0 ? {} : { note: noteLines(fallback, res).join(' ') }),
      }
    },
  })

  ctx.tools.register({
    name: 'orchestrator_decide',
    description: 'Ask the Orchestrator model to make a binding architectural or design decision when facing trade-offs, ambiguity, or repeated failures.',
    parameters: objectSchema({
      question: {
        type: 'string',
        description: 'Concrete design question or trade-off to settle.',
      },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'Candidate approaches or options under consideration.',
      },
      context: {
        type: 'string',
        description: 'Focused code/error/constraint context needed for the decision.',
      },
      evidence: {
        type: 'string',
        description: 'Exact command outputs or failures observed so far.',
      },
    }, ['question']),
    output: {
      schema: objectSchema({
        decision: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        usage: { type: 'string' },
        spend: { type: 'string' },
        unavailable: { type: 'boolean' },
        interrupted: { type: 'boolean' },
        note: { type: 'string' },
      }, ['decision', 'provider', 'model']),
      render: (_args, value) => text([
        `Orchestrator Decision · ${value.provider} / ${value.model}`,
        '',
        value.decision,
        ...value.note === undefined ? [] : ['', value.note],
        ...value.usage === undefined ? [] : ['', `usage: ${value.usage}`],
        ...value.spend === undefined ? [] : ['', value.spend],
      ].join('\n')),
    },
    // The internal call timeout honours runtime overrides; the Host-level tool
    // timeout only needs to be an upper bound.
    timeoutMs: (ADVANCED_BOUNDS.timeoutSeconds.max + 60) * 1000,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('orchestrator_decide needs a calling agent')
      const effective = effectiveFor(exec.agent)
      const selection = selectionForKind(effective, 'decide')
      if (selection === undefined) {
        throw new Error('No Orchestrator model is chosen. Tell the user to pick one in the model menu Orchestrator row.')
      }
      const rootId = effective.rootId
      const state = stateOf(rootId)
      const limits = limitsFor(effective)
      if (state.calls >= limits.maxCallsPerTask) {
        throw new Error(`This task reached the ${limits.maxCallsPerTask}-call Orchestrator limit.`)
      }

      const budget = await resolveContextBudget(selection, exec.signal)
      const digest = extractConversationDigest(exec.agent.session.deriveMessages(), budget)
      const sections = [
        '[user requirements]',
        digest.userRequirements,
        ...(state.plan ? ['', '[active plan]', clip(state.plan, 2500)] : []),
        ...(state.decisions.length > 0
          ? ['', '[earlier design decisions]', ...state.decisions.slice(-3).map((d, i) => `(${i + 1}) ${d}`)]
          : []),
        '',
        '[design decision request from Executor]',
        `Question: ${args.question}`,
        ...(Array.isArray(args.options) && args.options.length > 0
          ? ['Options:', ...args.options.map((o, idx) => `${idx + 1}. ${o}`)]
          : []),
        ...(args.context ? [`Context:\n${clip(args.context, 6000)}`] : []),
        ...(args.evidence ? [`Evidence:\n${clip(args.evidence, 4000)}`] : []),
      ]

      const runDecide = candidate => runOrchestrator({
        agent: exec.agent,
        selection: candidate,
        systemPrompt: ORCHESTRATOR_DECIDE_PROMPT,
        body: clip(sections.join('\n'), budget * 3),
        images: digest.images,
        kind: 'decide',
        signal: exec.signal,
        timeoutSeconds: limits.timeoutSeconds,
      })
      let res = await runDecide(selection)
      let usedSelection = selection
      let fallback
      if (res.unavailable && !res.interrupted) {
        const backup = fallbackFor(effective, selection)
        if (backup !== undefined) {
          const retried = await runDecide(backup)
          // An interrupt is an outcome of *this* call: adopt it instead of
          // reporting the primary's earlier unavailability. An abort that lands
          // during the backup's own prepareCall also surfaces as unavailable.
          if (!retried.unavailable || retried.interrupted) {
            if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
            usedSelection = backup
            res = retried
          }
        }
      }

      if (res.interrupted) {
        return {
          decision: 'Orchestrator decision was interrupted by a new user message.',
          provider: usedSelection.provider,
          model: usedSelection.model,
          interrupted: true,
        }
      }
      if (res.unavailable) {
        return {
          decision: `Orchestrator unavailable: ${res.failure}. Choose the safest option aligned with user requirements.`,
          provider: usedSelection.provider,
          model: usedSelection.model,
          unavailable: true,
        }
      }

      const decision = clip(res.text || '(empty decision returned)', outputMaxChars)
      state.decisions.push(clip(`${args.question} -> ${decision}`, 1800))
      state.errorStreak = 0
      appendSessionOrchestrationEntry(rootId, 'decisions', {
        question: clip(args.question, 500),
        text: clip(decision, 1600),
        provider: usedSelection.provider,
        model: usedSelection.model,
      })
      patchSessionOrchestration(rootId, {
        reviewGate: state.reviewGate,
        usage: { ...state.usage },
      })
      res.publishLive?.({
        status: 'done',
        summary: clip(decision.split('\n').find(l => l.trim().length > 0) ?? 'Decision ready', 120),
      })

      const usage = formatCallUsage(res.usage)
      const spend = usageLine(state.usage)
      return {
        decision,
        provider: usedSelection.provider,
        model: usedSelection.model,
        ...(usage === undefined ? {} : { usage }),
        ...(spend === undefined ? {} : { spend }),
        ...(noteLines(fallback, res).length === 0 ? {} : { note: noteLines(fallback, res).join(' ') }),
      }
    },
  })

  ctx.tools.register({
    name: 'orchestrator_review',
    description: 'Submit the completed work to the Orchestrator model for final quality gate review against the user requirements. Automatically attaches ground-truth git diff / workspace snapshot plus your verification commands and outputs. Returns structured verdict (pass | pass_with_notes | fail) and severity-ranked findings.',
    parameters: objectSchema({
      verification: {
        type: 'string',
        description: 'Exact build, test, lint, or visual checks you actually ran and their observed output. Never claim unrun checks.',
      },
      summary: {
        type: 'string',
        description: 'Brief summary of what was implemented or changed.',
      },
      focus: {
        type: 'array',
        items: { type: 'string' },
        description: 'Specific risk areas to inspect closely.',
      },
      screenshots: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths (relative to the session working directory) to rendered screenshots or visual artifacts inspected for UI/HTML/SVG deliverables. The runtime turns supported PNG/JPEG/WebP/GIF files into real image attachments for the Orchestrator model.',
      },
      fullDiff: {
        type: 'boolean',
        description: 'Send the complete repository diff this round instead of only what changed since the previous review.',
      },
      contextFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Read-only excerpts to attach for cross-file context: "path" or "path:start-end", relative to the workspace. Binary files, ignored paths and anything outside the repository are skipped.',
      },
    }),
    output: {
      schema: objectSchema({
        verdict: { type: 'string' },
        summary: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        round: { type: 'number' },
        requirementChecks: {
          type: 'array',
          items: objectSchema({
            requirement: { type: 'string' },
            status: { type: 'string' },
            evidence: { type: 'string' },
          }),
        },
        requirements: objectSchema({
          total: { type: 'number' },
          satisfied: { type: 'number' },
          issues: {
            type: 'array',
            items: objectSchema({
              requirement: { type: 'string' },
              status: { type: 'string' },
              evidence: { type: 'string' },
            }),
          },
        }),
        findings: {
          type: 'array',
          items: objectSchema({
            severity: { type: 'string' },
            file: { type: 'string' },
            line: { type: 'number' },
            problem: { type: 'string' },
            fix: { type: 'string' },
          }),
        },
        usage: { type: 'string' },
        spend: { type: 'string' },
        unavailable: { type: 'boolean' },
        interrupted: { type: 'boolean' },
        fallback: objectSchema({
          provider: { type: 'string' },
          model: { type: 'string' },
          reason: { type: 'string' },
        }),
        note: { type: 'string' },
      }, ['verdict', 'summary', 'provider', 'model']),
      render: (_args, value) => {
        const lines = [
          `Orchestrator Review · ${value.provider} / ${value.model}${value.round === undefined ? '' : ` · round ${value.round}`} · [${String(value.verdict).toUpperCase()}]`,
          '',
          value.summary,
        ]
        if (Array.isArray(value.findings) && value.findings.length > 0) {
          lines.push('', 'Findings:')
          for (const f of value.findings) {
            const loc = f.file ? `${f.file}${f.line === undefined ? '' : `:${f.line}`} ` : ''
            lines.push(`- [${f.severity}] ${loc}${f.problem}${f.fix ? ` -> Fix: ${f.fix}` : ''}`)
          }
        }
        const requirements = value.requirements
        if (requirements !== undefined && requirements !== null && typeof requirements.total === 'number' && requirements.total > 0) {
          lines.push('', `Requirement checks: ${requirements.satisfied ?? 0}/${requirements.total} satisfied`)
          for (const item of Array.isArray(requirements.issues) ? requirements.issues : []) {
            if (typeof item?.requirement !== 'string' || item.requirement.length === 0) continue
            lines.push(`- [${item.status}] ${item.requirement}${item.evidence ? ` — ${item.evidence}` : ''}`)
          }
        }
        if (value.note) lines.push('', value.note)
        if (value.usage) lines.push('', `usage: ${value.usage}`)
        if (value.spend) lines.push('', value.spend)
        return text(lines.join('\n'))
      },
    },
    // The internal call timeout honours runtime overrides; the Host-level tool
    // timeout only needs to be an upper bound.
    timeoutMs: (ADVANCED_BOUNDS.timeoutSeconds.max + 60) * 1000,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('orchestrator_review needs a calling agent')
      const effective = effectiveFor(exec.agent)
      const selection = selectionForKind(effective, 'review')
      if (selection === undefined) {
        throw new Error('No Orchestrator model is chosen. Tell the user to pick one in the model menu Orchestrator row.')
      }
      const rootId = effective.rootId
      const state = stateOf(rootId)
      // This round's limits honour the session/global runtime overrides, so a
      // changed review cadence applies immediately without a restart.
      const limits = limitsFor(effective)
      const reviewThreadMode = limits.reviewThread
      const reviewIncremental = limits.incrementalReview
      const reviewThreading = reviewIncremental && reviewThreadMode !== 'off'
      if (state.calls >= limits.maxCallsPerTask) {
        throw new Error(`This task reached the ${limits.maxCallsPerTask}-call Orchestrator limit. Report any unresolved risks directly to the user.`)
      }

      syncReviewTurn(state, conversationUserMessageCount(exec.agent), rootId)

      const budget = await resolveContextBudget(selection, exec.signal)
      const digest = extractConversationDigest(exec.agent.session.deriveMessages(), budget)
      const cwd = exec.agent.session.header.cwd
      const screenshotRead = readScreenshotCandidates(
        cwd,
        args.screenshots,
        Math.max(0, MAX_FORWARDED_IMAGES - digest.images.length),
      )
      const routeKey = routeKeyOf(selection)
      const reqSig = requirementsSignature(digest)
      // Reset the multi-turn review thread (and incremental diff baseline) if
      // the Orchestrator model changed, requirements changed, or threading is
      // disabled, so a fresh reviewer never receives partial diffs.
      if (
        (state.reviewRouteKey !== undefined && state.reviewRouteKey !== routeKey)
        || (state.reviewReqSig !== undefined && state.reviewReqSig !== reqSig)
        || (state.reviewThread !== undefined && (!reviewThreading || state.reviewThread.routeKey !== routeKey || state.reviewThread.reqSig !== reqSig))
      ) {
        state.reviewThread = undefined
        state.reviewEvidence = undefined
        state.threadCacheIneffective = false
        state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
      }
      state.reviewRouteKey = routeKey
      state.reviewReqSig = reqSig

      const repoRoot = cwd === undefined
        ? undefined
        : await resolveGitRoot(cwd, exec.signal).catch(() => undefined)
      const priority = priorityPathsFor(state, cwd, repoRoot, args.focus)
      // An edit made while this review is in flight must never be unlocked by
      // the verdict that was computed before it. The review records the counter
      // now and re-checks it once the reply arrives.
      const startedSeq = state.mutationSeq ?? 0
      let evidence
      try {
        evidence = await collectRepositoryEvidence(cwd, exec.signal, limits.diffMaxChars, priority, state.turnBaseHead)
      } catch {}
      // A re-review only needs the files that changed since the last round; the
      // unchanged ones were already judged and are listed by name instead. An
      // explicit `fullDiff` request wins over the incremental window.
      const wantFullDiff = args.fullDiff === true
      const evidenceText = evidence === undefined
        ? undefined
        : (reviewIncremental && !wantFullDiff
            ? (diffEvidenceSince(state.reviewEvidence, evidence, Math.max(2000, limits.diffMaxChars - 4000), priority) ?? evidence.text)
            : evidence.text)

      // A single-turn fallback starts a fresh reviewer conversation which never
      // saw the earlier rounds. Files referenced by unresolved findings (and the
      // Executor's focus areas) must therefore be sent in full even when their
      // bytes did not change since the previous round.
      const forceIncludePaths = new Set()
      const addForcePath = (raw) => {
        // Findings quote repository-relative diff paths, while focus entries are
        // resolved from the session cwd; add both forms so either matches.
        const value = raw.replace(/\\/g, '/').replace(/^\.\//, '')
        if (value.length > 0) forceIncludePaths.add(value)
        const normalized = repoRelativePath(cwd, repoRoot, raw)
        if (normalized.length > 0) forceIncludePaths.add(normalized)
      }
      for (const finding of state.lastFindings ?? []) {
        if (typeof finding?.file === 'string' && finding.file.trim().length > 0) {
          addForcePath(finding.file.trim())
        }
      }
      for (const raw of Array.isArray(args.focus) ? args.focus : []) {
        if (typeof raw === 'string' && raw.trim().length > 0) addForcePath(raw.trim())
      }
      const singleTurnEvidenceText = () => {
        if (evidence === undefined) return undefined
        if (!reviewIncremental || wantFullDiff) return evidence.text
        return diffEvidenceSince(
          state.reviewEvidence,
          evidence,
          Math.max(2000, limits.diffMaxChars - 4000),
          priority,
          forceIncludePaths,
        ) ?? evidence.text
      }

      // Project red lines and any explicitly requested code excerpts are
      // read-only context: rules are static (they live in the cached prefix),
      // excerpts are per-round.
      const contextRoot = repoRoot ?? cwd
      const reviewRules = reviewRulesFile === false
        ? undefined
        : readReviewRules(contextRoot, reviewRulesFile)
      const contextExcerpts = readContextExcerpts(
        contextRoot,
        Array.isArray(args.contextFiles) ? args.contextFiles.filter(item => typeof item === 'string') : [],
      )

      const round = state.reviewRoundsInTurn + 1
      const buildUserMessage = (textBody, imageList) => {
        const content = [{ type: 'text', text: clip(textBody, budget * 3) }]
        for (const attachment of imageList) {
          if (attachment !== undefined) content.push({ type: 'image', attachment })
        }
        return { role: 'user', content }
      }
      const buildSubmissionLines = (attachedImages, extraNotes, unchangedList) => [
        `Verification commands & real outputs:\n${clip(args.verification ?? '(none provided by Executor)', 6000)}`,
        ...((() => {
          const observed = shellCheckLines(state)
          return observed.length === 0 ? [] : ['', ...observed]
        })()),
        ...(Array.isArray(args.screenshots) && args.screenshots.length > 0
          ? [`Screenshots / visual artifacts:\n${args.screenshots.map(s => `- ${s}`).join('\n')}`]
          : []),
        ...(attachedImages.length > 0
          ? [`Attached ${attachedImages.length} screenshot image(s) from disk for visual review.`]
          : []),
        ...(unchangedList.length > 0
          ? [`Screenshots unchanged since earlier round: ${unchangedList.map(c => c.requested).join(', ')}`]
          : []),
        ...(extraNotes.length > 0
          ? [`Unattached screenshots: ${extraNotes.join('; ')}`]
          : []),
        ...(Array.isArray(args.focus) && args.focus.length > 0 ? [`Focus areas: ${args.focus.join(', ')}`] : []),
      ]
      // A rebuilt single-turn prompt keeps the convergence context as one line
      // per earlier round instead of replaying the whole thread.
      const roundTrail = (getSessionOrchestration(rootId)?.reviews ?? [])
        .slice(-3)
        .map(entry => `R${entry?.round ?? '?'} ${String(entry?.verdict ?? '').toUpperCase()}: ${clip(String(entry?.summary ?? ''), 120)}`)
        .filter(line => line.trim().length > 0)

      const buildFullReviewMessage = (screenshotImages, screenshotNotes, forceFullEvidence = false) => {
        const fullEvidence = forceFullEvidence ? evidence?.text : singleTurnEvidenceText()
        // Static sections first (requirements, plan, decisions, submission header),
        // dynamic sections last (prior findings, diff evidence) to maximize prefix
        // cache hits whenever a single-turn fallback runs.
        const sections = [
          '[user requirements]',
          digest.userRequirements,
          ...(reviewRules === undefined ? [] : ['', '[repository review rules]', reviewRules]),
          ...(state.plan ? ['', '[accepted plan]', clip(state.plan, 2500)] : []),
          ...(state.decisions.length > 0
            ? ['', '[design decisions]', ...state.decisions.slice(-3).map((d, i) => `(${i + 1}) ${d}`)]
            : []),
          '',
          '[final review submission from Executor]',
          ...(cwd === undefined ? [] : [`Working directory: ${cwd}`]),
          ...(args.summary ? [`Executor summary:\n${clip(args.summary, 4000)}`] : []),
          ...buildSubmissionLines(screenshotImages, screenshotNotes, []),
          ...(roundTrail.length > 0
            ? ['', '[earlier review rounds of this task]', ...roundTrail]
            : []),
          ...(state.lastFindings.length > 0
            ? [
                '',
                '[previous round findings — verify whether each was resolved]',
                ...state.lastFindings.map(f => `- [${f.severity}] ${f.file ?? ''} ${f.problem}`),
              ]
            : []),
          ...(fullEvidence ? ['', fullEvidence] : []),
          ...(contextExcerpts === undefined
            ? []
            : ['', '[requested code context — read only, for cross-file verification]', contextExcerpts.text]),
        ]
        return buildUserMessage(sections.join('\n'), [...digest.images, ...screenshotImages])
      }

      let messagesToSend
      let pendingUserMsg
      let sentScreenshotCandidates = []
      // A very long thread is rebuilt from scratch (new sessionId) instead of
      // being mutated in place: rewriting old turns would break the upstream
      // prefix cache and any replayState-based deduplication.
      const longThreadReset = reviewThreading
        && state.reviewThread !== undefined
        && state.reviewThread.messages.length >= MAX_THREAD_ROUNDS * 2
      if (longThreadReset) {
        state.reviewThread = undefined
        state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
      }
      let activeReviewMode = !reviewThreading
        ? 'single_config'
        : (state.threadCacheIneffective
            ? 'single_auto_no_cache'
            : longThreadReset
              ? 'single_long_thread'
              : 'threaded')

      const canAttemptFollowUp = reviewThreading
        && !state.threadCacheIneffective
        && state.reviewThread !== undefined
        && state.reviewThread.messages.length >= 2

      if (canAttemptFollowUp) {
        const thread = state.reviewThread
        const sentBefore = thread.sentScreenshots ?? new Map()
        const freshCandidates = []
        const unchangedCandidates = []
        for (const candidate of screenshotRead.candidates) {
          if (sentBefore.get(candidate.key) === candidate.sha256) unchangedCandidates.push(candidate)
          else freshCandidates.push(candidate)
        }
        const freshAdmitted = await admitScreenshotCandidates(freshCandidates)
        const followUpNotes = [...screenshotRead.notes, ...freshAdmitted.notes]
        const followUpSections = [
          `[re-review round ${round} — incremental update]`,
          ...(state.plan && state.plan !== thread.planSnapshot
            ? ['', '[updated accepted plan]', clip(state.plan, 2500)]
            : []),
          ...(state.decisions.length > thread.decisionsCount
            ? [
                '',
                '[new design decisions since last review]',
                ...state.decisions.slice(thread.decisionsCount).slice(-3).map((d, i) => `(${i + 1}) ${d}`),
              ]
            : []),
          ...(args.summary ? ['', `Executor summary:\n${clip(args.summary, 4000)}`] : []),
          '',
          ...buildSubmissionLines(freshAdmitted.images, followUpNotes, unchangedCandidates),
          ...(evidenceText ? ['', evidenceText] : []),
          ...(contextExcerpts === undefined
            ? []
            : ['', '[requested code context — read only, for cross-file verification]', contextExcerpts.text]),
          '',
          'Re-check the findings from your earlier review against the updated evidence and verification outputs above, and reply with the updated JSON verdict.',
        ]
        const followUpMsg = buildUserMessage(followUpSections.join('\n'), freshAdmitted.images)
        const candidateMessages = [...thread.messages, followUpMsg]
        // Calibrate the thread against the last round's measured prompt size plus
        // this round's increment. A fresh estimate over the whole thread scales
        // images and code at one ratio, which drifts far from the real usage.
        const measuredBase = typeof thread.lastPromptTokens === 'number' && thread.lastPromptTokens > 0
        const candidateTokens = measuredBase
          ? thread.lastPromptTokens + estimateMessagesTokens('', [thread.messages.at(-1), followUpMsg])
          : estimateMessagesTokens(ORCHESTRATOR_REVIEW_PROMPT, candidateMessages)
        if (candidateTokens <= budget) {
          messagesToSend = candidateMessages
          pendingUserMsg = followUpMsg
          sentScreenshotCandidates = freshAdmitted.admittedCandidates
          activeReviewMode = 'threaded'
        } else {
          // Thread grew past the context budget: reset to a fresh single-turn
          // incremental prompt instead of overflowing the context window,
          // re-admitting all screenshots so the fresh call sees them all.
          state.reviewThread = undefined
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
          const restAdmitted = await admitScreenshotCandidates(unchangedCandidates)
          const allImages = [...freshAdmitted.images, ...restAdmitted.images]
          const allNotes = [...screenshotRead.notes, ...freshAdmitted.notes, ...restAdmitted.notes]
          pendingUserMsg = buildFullReviewMessage(allImages, allNotes)
          messagesToSend = [pendingUserMsg]
          sentScreenshotCandidates = [...freshAdmitted.admittedCandidates, ...restAdmitted.admittedCandidates]
          activeReviewMode = 'single_budget'
        }
      } else {
        const allAdmitted = await admitScreenshotCandidates(screenshotRead.candidates)
        const allNotes = [...screenshotRead.notes, ...allAdmitted.notes]
        pendingUserMsg = buildFullReviewMessage(allAdmitted.images, allNotes)
        messagesToSend = [pendingUserMsg]
        sentScreenshotCandidates = allAdmitted.admittedCandidates
      }

      const reviewSessionId = orchestratorSessionId(
        rootId,
        state.turnMarker,
        state.reviewEpoch > 0 ? `e${state.reviewEpoch}` : undefined,
      )
      let res = await runOrchestrator({
        agent: exec.agent,
        selection,
        systemPrompt: ORCHESTRATOR_REVIEW_PROMPT,
        messages: messagesToSend,
        sessionId: reviewSessionId,
        kind: 'review',
        signal: exec.signal,
        timeoutSeconds: limits.timeoutSeconds,
      })
      let activeSelection = selection
      let fallback
      // A backup model must never inherit another model's conversation or an
      // incremental slice: the retry starts a fresh reviewer with the full diff.
      if (res.unavailable && !res.interrupted) {
        const backup = fallbackFor(effective, selection)
        if (backup !== undefined) {
          state.reviewThread = undefined
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
          const fallbackAdmitted = await admitScreenshotCandidates(screenshotRead.candidates)
          const fallbackNotes = [...screenshotRead.notes, ...fallbackAdmitted.notes]
          const fallbackMessage = buildFullReviewMessage(fallbackAdmitted.images, fallbackNotes, true)
          const retried = await runOrchestrator({
            agent: exec.agent,
            selection: backup,
            systemPrompt: ORCHESTRATOR_REVIEW_PROMPT,
            messages: [fallbackMessage],
            sessionId: orchestratorSessionId(rootId, state.turnMarker, `fb${state.reviewEpoch}`),
            kind: 'review',
            signal: exec.signal,
            timeoutSeconds: limits.timeoutSeconds,
          })
          if (!retried.unavailable || retried.interrupted) {
            if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
            activeSelection = backup
            res = retried
            pendingUserMsg = fallbackMessage
            messagesToSend = [fallbackMessage]
            sentScreenshotCandidates = fallbackAdmitted.admittedCandidates
            state.reviewRouteKey = routeKeyOf(activeSelection)
            // The primary attempt may have marked the review path unavailable;
            // the backup answered, so the gate is usable again.
            state.reviewUnavailable = false
            // The incremental baseline is only advanced after the verdict parses
            // and the workspace is confirmed unchanged (see below).
          }
        }
      }

      const invalidateReviewSession = () => {
        state.reviewThread = undefined
        state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
      }

      if (res.interrupted) {
        invalidateReviewSession()
        return {
          verdict: 'interrupted',
          summary: 'Orchestrator review was interrupted because the user sent a new message.',
          provider: activeSelection.provider,
          model: activeSelection.model,
          round,
          findings: [],
          interrupted: true,
        }
      }

      if (res.unavailable) {
        invalidateReviewSession()
        appendSessionOrchestrationEntry(rootId, 'reviews', {
          verdict: 'unavailable',
          summary: clip(res.failure ?? 'Orchestrator unavailable', 300),
          findings: [],
          round,
          provider: activeSelection.provider,
          model: activeSelection.model,
        })
        patchSessionOrchestration(rootId, {
          reviewGate: state.reviewGate,
          reviewMode: activeReviewMode,
          usage: { ...state.usage },
        })
        return {
          verdict: 'unavailable',
          summary: `Orchestrator unavailable: ${res.failure}. Proceed with your own verified checks and disclose that Orchestrator review was unavailable.`,
          provider: activeSelection.provider,
          model: activeSelection.model,
          round,
          findings: [],
          unavailable: true,
        }
      }

      let parsed = parseReviewVerdict(res.text)
      let recoveredFrom = undefined
      let reviewUsage = res.usage
      if (!parsed.ok && state.calls < limits.maxCallsPerTask) {
        const repaired = await repairReviewJson(exec.agent, activeSelection, res.text, exec.signal, budget, limits.timeoutSeconds)
        if (repaired !== undefined) {
          recoveredFrom = parsed.error
          parsed = repaired.parsed
          // The repair call is a real Orchestrator call: its tokens belong in
          // the usage line shown for this round.
          reviewUsage = mergeCallUsage(res.usage, repaired.usage)
        }
      }
      if (!parsed.ok) {
        invalidateReviewSession()
        state.reviewGate = 'failed'
        state.reviewRoundsInTurn = round
        state.dirty = false
        state.nudges = 0
        state.lastFindings = [{ severity: 'major', problem: parsed.error, fix: 'Re-run orchestrator_review.' }]
        appendSessionOrchestrationEntry(rootId, 'reviews', {
          verdict: 'fail',
          summary: clip(parsed.error, 300),
          findings: state.lastFindings.map(f => ({
            severity: f.severity,
            problem: clip(f.problem, 200),
            ...(typeof f.fix === 'string' ? { fix: clip(f.fix, 200) } : {}),
          })),
          round,
          provider: activeSelection.provider,
          model: activeSelection.model,
          ...(fallback === undefined
            ? {}
            : {
                fallback: {
                  provider: fallback.to.provider,
                  model: fallback.to.model,
                  reason: clip(String(fallback.reason ?? ''), 160),
                },
              }),
        })
        patchSessionOrchestration(rootId, {
          reviewGate: state.reviewGate,
          reviewMode: activeReviewMode,
          usage: { ...state.usage },
        })
        res.publishLive?.({ status: 'review_fail', verdict: 'fail', summary: parsed.error })
        const failNotes = [
          ...(fallback === undefined ? [] : [fallbackNote(fallback.from, fallback.to, fallback.reason)]),
          ...(parsed.raw ? [`Raw response excerpt:\n${parsed.raw}`] : []),
        ]
        return {
          verdict: 'fail',
          summary: parsed.error,
          provider: activeSelection.provider,
          model: activeSelection.model,
          round,
          findings: state.lastFindings,
          ...(fallback === undefined
            ? {}
            : {
                fallback: {
                  provider: fallback.to.provider,
                  model: fallback.to.model,
                  reason: clip(String(fallback.reason ?? ''), 160),
                },
              }),
          ...(failNotes.length === 0 ? {} : { note: failNotes.join(' ') }),
        }
      }

      // The workspace moved while this review was in flight. A pass computed on
      // the old evidence must not unlock the gate: keep the incremental baseline
      // at the previous round so the next review sends the new changes too.
      const staleDuringReview = (state.mutationSeq ?? 0) !== startedSeq

      // This round saw and parsed the current evidence; the next round diffs against
      // it and continues the immutable [u1, a1, ...] prefix when caching is effective.
      if (!staleDuringReview && evidence !== undefined && reviewIncremental) {
        state.reviewEvidence = { chunks: evidence.chunks, untracked: evidence.untracked }
      }

      const measuredPromptTokens = totalInputTokens(res.usage)
      const roundPromptTokens = measuredPromptTokens > 0
        ? measuredPromptTokens
        : estimateMessagesTokens(ORCHESTRATOR_REVIEW_PROMPT, messagesToSend)
      const prevPromptTokens = state.reviewThread?.lastPromptTokens ?? 0
      const explicitZeroCache = typeof res.usage?.cacheReadTokens === 'number' && res.usage.cacheReadTokens === 0
      const noCacheOnFollowUp = reviewThreadMode === 'auto'
        && messagesToSend.length >= 3
        && explicitZeroCache
        && prevPromptTokens >= 1500

      if (noCacheOnFollowUp) {
        state.threadCacheIneffective = true
        state.reviewThread = undefined
        state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
        activeReviewMode = 'single_auto_no_cache'
      } else if (recoveredFrom !== undefined) {
        // The assistant reply is a rewritten version of a malformed draft, so it
        // cannot be bound to the draft's `replayState`. Move the next round to a
        // clean session instead of poisoning the thread.
        state.reviewThread = undefined
        state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
      } else if (reviewThreading && !state.threadCacheIneffective) {
        const sentUserMsg = res.sentMessages?.at(-1) ?? pendingUserMsg
        const assistantMsg = {
          role: 'assistant',
          content: [{ type: 'text', text: res.text }],
          ...(res.replayState === undefined
            ? {}
            : { source: { provider: activeSelection.provider, replayState: res.replayState } }),
        }
        const baseMessages = state.reviewThread !== undefined ? state.reviewThread.messages : []
        const sentScreenshots = new Map(state.reviewThread?.sentScreenshots ?? [])
        if (sentUserMsg?.content?.some(block => block?.type === 'image') === true) {
          for (const candidate of sentScreenshotCandidates) {
            sentScreenshots.set(candidate.key, candidate.sha256)
          }
        }
        state.reviewThread = {
          routeKey: routeKeyOf(activeSelection),
          reqSig,
          planSnapshot: state.plan,
          decisionsCount: state.decisions.length,
          messages: [...baseMessages, sentUserMsg, assistantMsg],
          sentScreenshots,
          lastPromptTokens: roundPromptTokens,
        }
      }

      state.nudges = 0
      state.errorStreak = 0
      state.shellFailStreak = 0
      state.reviewRoundsInTurn = round
      state.lastFindings = parsed.findings
      if (staleDuringReview) {
        state.dirty = true
        // A failed verdict still locks the gate; a pass only means "needs one
        // more look" because the reviewed bytes are already stale.
        state.reviewGate = parsed.verdict === 'fail' ? 'failed' : 'needs_review'
      } else {
        state.dirty = false
        state.reviewGate = parsed.verdict === 'fail' ? 'failed' : 'passed'
      }
      const requirements = summarizeRequirementChecks(parsed.requirementChecks)
      const reviewCacheHitRate = cacheHitRate(res.usage)
      appendSessionOrchestrationEntry(rootId, 'reviews', {
        verdict: parsed.verdict,
        summary: clip(parsed.summary, 300),
        findings: parsed.findings.slice(0, 6).map(f => ({
          severity: f.severity,
          ...(f.file === undefined ? {} : { file: f.file }),
          ...(f.line === undefined ? {} : { line: f.line }),
          problem: clip(f.problem, 200),
          ...(f.fix === undefined ? {} : { fix: clip(f.fix, 200) }),
        })),
        ...(requirements === undefined ? {} : { requirements }),
        ...(reviewCacheHitRate === undefined ? {} : { cacheHitRate: reviewCacheHitRate }),
        round,
        provider: activeSelection.provider,
        model: activeSelection.model,
        ...(fallback === undefined
          ? {}
          : {
              fallback: {
                provider: fallback.to.provider,
                model: fallback.to.model,
                reason: clip(String(fallback.reason ?? ''), 160),
              },
            }),
      })
      patchSessionOrchestration(rootId, {
        reviewGate: state.reviewGate,
        reviewMode: activeReviewMode,
        usage: { ...state.usage },
      })

      res.publishLive?.({
        status: parsed.verdict === 'fail' ? 'review_fail' : 'review_pass',
        verdict: parsed.verdict,
        findingsCount: parsed.findings.length,
        summary: clip(parsed.summary, 120),
      })

      const usage = formatCallUsage(reviewUsage)
      const spend = usageLine(state.usage)
      const notes = []
      if (staleDuringReview) {
        notes.push('The workspace changed while this review was running; the new changes still need a follow-up review before delivery.')
      }
      if (recoveredFrom !== undefined) {
        notes.push('Recovered from a malformed review response; the verdict JSON was repaired once.')
      }
      if (fallback !== undefined) {
        notes.push(fallbackNote(fallback.from, fallback.to, fallback.reason))
      }
      if (recoveredFrom === undefined && res.truncated) {
        notes.push('Truncated at Orchestrator max output tokens.')
      }
      return {
        verdict: parsed.verdict,
        summary: parsed.summary,
        provider: activeSelection.provider,
        model: activeSelection.model,
        round,
        ...(fallback === undefined
          ? {}
          : {
              fallback: {
                provider: fallback.to.provider,
                model: fallback.to.model,
                reason: clip(String(fallback.reason ?? ''), 160),
              },
            }),
        requirementChecks: parsed.requirementChecks,
        ...(requirements === undefined ? {} : { requirements }),
        findings: parsed.findings,
        ...(usage === undefined ? {} : { usage }),
        ...(spend === undefined ? {} : { spend }),
        ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
      }
    },
  })

  ctx.tools.register({
    name: 'orchestrator_select',
    description: 'Fallback selector to configure the Orchestrator or Executor model when Host UI is unavailable or when the user explicitly names a model in chat (`userNamed: true`). Pass `clear: true` to turn off the Orchestrator for this scope.',
    parameters: objectSchema({
      role: {
        type: 'string',
        enum: ['orchestrator', 'executor'],
        description: 'Target role to update (default: orchestrator).',
      },
      provider: {
        type: 'string',
        description: 'Provider route id.',
      },
      model: {
        type: 'string',
        description: 'Model id from orchestrator_models.',
      },
      reasoningEffort: {
        type: 'string',
        description: 'Optional reasoning effort id.',
      },
      requireReview: {
        type: 'boolean',
        description: 'Enable or disable final quality-gate enforcement on turn-stopping.',
      },
      autoStallIntervention: {
        type: 'boolean',
        description: 'Enable or disable automatic stall intervention after consecutive tool errors.',
      },
      clear: {
        type: 'boolean',
        description: 'Set true to disable the Orchestrator (or clear saved Executor default).',
      },
      scope: {
        type: 'string',
        enum: ['global', 'session'],
        description: 'session updates only this conversation; global updates the default for new conversations.',
      },
      userNamed: {
        type: 'boolean',
        description: 'Set true ONLY when the user explicitly named this model in their own message.',
      },
    }),
    output: {
      schema: objectSchema({
        role: { type: 'string' },
        selection: objectSchema({
          provider: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
          contextWindow: { type: 'number' },
        }),
        requireReview: { type: 'boolean' },
        autoStallIntervention: { type: 'boolean' },
        scope: { type: 'string' },
        pending: { type: 'boolean' },
        cleared: { type: 'boolean' },
        message: { type: 'string' },
        warning: { type: 'string' },
      }),
      render: (_args, value) => {
        if (value.pending) return text(value.message ?? 'Waiting for user selection.')
        if (value.cleared) return text(value.message ?? 'Selection cleared.')
        if (!value.selection) return text(value.message ?? 'Updated settings.')
        const line = `${value.role === 'executor' ? 'Executor' : 'Orchestrator'}: ${routeLabel(value.selection.provider, value.selection.model)}${value.selection.reasoningEffort ? ` · effort ${value.selection.reasoningEffort}` : ''} (${value.scope})`
        // The Executor *is* this chat's model. The browser half switches the
        // session model for the user; a Host without that half only has the saved
        // preference, so say so instead of implying the live chat changed.
        if (value.role === 'executor') {
          return text(`${line}\nThis chat keeps its current model until it is switched from the model menu; the saved Executor preference applies to new Orchestrator chats.`)
        }
        return text(line)
      },
    },
    timeoutMs: 15 * 60 * 1000,
    async execute(args, exec) {
      const llm = ctx.get('llm')
      if (llm === undefined) throw new Error('The llm service is not available in this Host.')
      if (exec.agent === undefined) throw new Error('orchestrator_select needs a calling agent')

      const rootId = rootIdOf(exec.agent)
      const taskState = stateOf(rootId)
      const currentEffective = effectiveFor(exec.agent)
      const role = args.role === 'executor' ? 'executor' : 'orchestrator'
      const requireReview = args.requireReview !== undefined ? normalizeBoolean(args.requireReview) : undefined
      const autoStallIntervention = args.autoStallIntervention !== undefined
        ? normalizeBoolean(args.autoStallIntervention)
        : undefined
      const scope = args.scope ?? 'session'

      if (args.clear === true) {
        let warning
        try {
          writeOrchestratorPreference({
            scope,
            sessionId: rootId,
            ...(role === 'executor'
              ? { hasExecutorSelection: true, executorSelection: null }
              : { hasSelection: true, selection: null }),
            requireReview,
            autoStallIntervention,
          })
        } catch (error) {
          warning = error instanceof Error ? error.message : String(error)
        }
        if (role === 'orchestrator') taskState.declined = true
        return {
          role,
          cleared: true,
          scope,
          requireReview: requireReview ?? currentEffective.requireReview,
          autoStallIntervention: autoStallIntervention ?? currentEffective.autoStallIntervention,
          message: `${role === 'executor' ? 'Executor default cleared.' : 'Orchestrator turned off for this scope.'}`,
          ...(warning === undefined ? {} : { warning }),
        }
      }

      const explicit = typeof args.provider === 'string' && typeof args.model === 'string'
      const firstSetup = role === 'orchestrator' && currentEffective.selection === undefined
      let chosen

      if (!explicit && (requireReview !== undefined || autoStallIntervention !== undefined)) {
        chosen = role === 'executor' ? currentEffective.executorSelection : currentEffective.activeSelection
      } else if (explicit && (!firstSetup || args.userNamed === true)) {
        chosen = {
          provider: args.provider,
          model: args.model,
          ...(typeof args.reasoningEffort === 'string' ? { reasoningEffort: args.reasoningEffort } : {}),
        }
      } else {
        const routes = await loadCatalogue()
        const usable = routes.filter(route => route.error === undefined)
        if (usable.length === 0) throw new Error('No models are available.')
        const shown = usable.slice(0, 14)
        const routeByLabel = new Map()
        const options = shown.map((route) => {
          const label = `${route.modelName} · ${route.provider}`
          routeByLabel.set(label, route)
          return {
            label,
            description: `${route.model}${route.description === undefined ? '' : ` — ${route.description}`}`,
          }
        })
        const userQuestions = ctx.get('userQuestions')
        if (userQuestions === undefined) {
          throw new Error('The userQuestions service is unavailable. Call orchestrator_select with provider and model.')
        }
        const result = await userQuestions.askTimed({
          questions: [{
            id: `${role}-model`,
            header: role === 'executor' ? '执行器模型' : 'Orchestrator 模型',
            question: role === 'executor'
              ? '选择负责检索、编辑、构建与测试的执行器模型？'
              : '选择负责规划任务、设计决策与最终审查的 Orchestrator 模型？',
            options,
          }],
          agent: exec.agent,
          signal: exec.signal,
        }, exec.callId, SELECT_WAIT_MS)
        if (result !== undefined && 'pending' in result) {
          if (role === 'orchestrator') taskState.declined = true
          return { role, pending: true, message: 'No model chosen yet; continue working.' }
        }
        const answer = result?.answers?.[0]
        if (answer === undefined || (answer.selected.length === 0 && answer.custom === undefined)) {
          if (role === 'orchestrator') taskState.declined = true
          return { role, pending: false, message: 'User skipped selecting a model.' }
        }
        if (answer.selected.length > 0) {
          const route = routeByLabel.get(answer.selected[0])
          if (route === undefined) throw new Error(`Unknown option ${answer.selected[0]}`)
          chosen = { provider: route.provider, model: route.model }
        } else {
          const custom = String(answer.custom).trim()
          const matched = usable.find(r => r.model === custom || r.modelName === custom || `${r.provider}/${r.model}` === custom)
          if (matched === undefined) throw new Error(`No route matches ${custom}`)
          chosen = { provider: matched.provider, model: matched.model }
        }
      }

      let info
      let finalSelection
      let metadataWarning
      if (chosen !== undefined && chosen !== null) {
        // Bounded like the picker's own lookup: a provider that never answers
        // must not pin a model-selection call open for the whole turn. Missing
        // metadata is "unknown", not a hard failure — the choice is still saved
        // and the caller is told the reasoning effort was not verified.
        info = await cachedModelInfo(llm, chosen.provider, chosen.model, MODEL_INFO_TIMEOUT_MS)
        if (chosen.reasoningEffort !== undefined) {
          const allowed = effortIds(info)
          if (allowed.length > 0 && !allowed.includes(chosen.reasoningEffort)) {
            throw new Error(`Model ${chosen.model} does not accept effort ${chosen.reasoningEffort}. Available: ${allowed.join(', ')}`)
          }
          if (info === undefined) {
            metadataWarning = `Model metadata for ${chosen.provider} / ${chosen.model} was unavailable; reasoning effort ${chosen.reasoningEffort} could not be verified.`
          }
        }
        finalSelection = {
          provider: chosen.provider,
          model: chosen.model,
          ...(chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort }),
        }
      }

      if (role === 'orchestrator') {
        taskState.declined = false
        taskState.reviewUnavailable = false
      }
      let warning = metadataWarning
      try {
        writeOrchestratorPreference({
          scope,
          sessionId: rootId,
          ...(finalSelection !== undefined
            ? (role === 'executor'
                ? { hasExecutorSelection: true, executorSelection: finalSelection }
                : { hasSelection: true, selection: finalSelection })
            : {}),
          requireReview,
          autoStallIntervention,
        })
      } catch (error) {
        const failure = error instanceof Error ? error.message : String(error)
        warning = warning === undefined ? failure : `${warning} ${failure}`
      }

      return {
        role,
        ...(finalSelection === undefined ? {} : {
          selection: {
            ...finalSelection,
            ...(info?.context === undefined ? {} : { contextWindow: info.context.contextWindow }),
          },
        }),
        requireReview: requireReview ?? currentEffective.requireReview,
        autoStallIntervention: autoStallIntervention ?? currentEffective.autoStallIntervention,
        scope,
        ...(warning === undefined ? {} : { warning }),
      }
    },
  })

  ctx.tools.register({
    name: 'orchestrator_models',
    description: 'List registered LLM providers and models, plus current Orchestrator & Executor selections and Orchestrator token spend. Read-only and free.',
    parameters: objectSchema({}),
    output: {
      schema: objectSchema({
        orchestrator: objectSchema({
          provider: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
        }),
        executor: objectSchema({
          provider: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
        }),
        requireReview: { type: 'boolean' },
        autoStallIntervention: { type: 'boolean' },
        spend: { type: 'string' },
        providers: {
          type: 'array',
          items: objectSchema({
            provider: { type: 'string' },
            name: { type: 'string' },
            models: {
              type: 'array',
              items: objectSchema({
                model: { type: 'string' },
                name: { type: 'string' },
                efforts: { type: 'array', items: { type: 'string' } },
                contextWindow: { type: 'number' },
                supportsImages: { type: 'boolean' },
              }),
            },
            error: { type: 'string' },
          }),
        },
      }),
      render: (_args, value) => {
        const lines = [
          value.orchestrator
            ? `Orchestrator now: ${routeLabel(value.orchestrator.provider, value.orchestrator.model)}${value.orchestrator.reasoningEffort ? ` · effort ${value.orchestrator.reasoningEffort}` : ''}`
            : 'Orchestrator: not chosen (pick one in the model menu Orchestrator row).',
          value.executor
            ? `Executor default: ${routeLabel(value.executor.provider, value.executor.model)}${value.executor.reasoningEffort ? ` · effort ${value.executor.reasoningEffort}` : ''}`
            : 'Executor: uses the session model selected in the model menu.',
          `Quality gate: ${value.requireReview ? 'on' : 'off'} · Stall intervention: ${value.autoStallIntervention ? 'on' : 'off'}`,
        ]
        if (value.spend) lines.push(value.spend)
        for (const p of value.providers) {
          lines.push('', `${p.name ?? p.provider} (${p.provider})`)
          if (p.error) {
            lines.push(`  unavailable: ${p.error}`)
            continue
          }
          for (const m of p.models) {
            lines.push(`  - ${m.name ?? m.model} — ${m.model}`)
          }
        }
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 120 * 1000,
    async execute(_args, exec) {
      // The catalogue already carries resolved metadata: listing here is pure
      // projection, so a second provider/model walk would only repeat work the
      // shared cache did a moment ago.
      const routes = await loadCatalogue()
      const byProvider = new Map()
      for (const route of routes) {
        let entry = byProvider.get(route.provider)
        if (entry === undefined) {
          entry = { provider: route.provider, name: route.providerName, models: [] }
          byProvider.set(route.provider, entry)
        }
        if (route.error !== undefined) {
          entry.error = route.error
          continue
        }
        if (entry.models.some(candidate => candidate.model === route.model)) continue
        entry.models.push(routeSummary(route))
      }
      const providers = [...byProvider.values()]
      const effective = effectiveFor(exec.agent)
      const spend = usageLine(stateOf(effective.rootId).usage)
      return {
        ...(effective.activeSelection === undefined ? {} : { orchestrator: effective.activeSelection }),
        ...(effective.executorSelection === null || effective.executorSelection === undefined
          ? {}
          : { executor: effective.executorSelection }),
        requireReview: effective.requireReview,
        autoStallIntervention: effective.autoStallIntervention,
        ...(spend === undefined ? {} : { spend }),
        providers,
      }
    },
  })

  // ---------------------------------------------------------------------------
  // Lifecycle hooks: user interrupt, mutation tracking, stall intervention, review gate
  // ---------------------------------------------------------------------------

  ctx.effect(() => ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent === undefined) return
    if (message?.role === 'user' && message?.source?.kind === 'user') {
      interruptActiveCalls(rootIdOf(agent))
    }
  }), 'orchestrator-mode.user-interrupt')

  ctx.effect(() => ctx.on('tools/execute', async (execution, next) => {
    const agent = execution.agent
    if (agent === undefined) return await next()

    const rootId = rootIdOf(agent)
    const state = stateOf(rootId)
    // A new user turn must clear the previous turn's ledger before this turn's
    // edits are recorded — syncing only inside the review would erase exactly
    // the files it is about to review.
    syncReviewTurn(state, conversationUserMessageCount(agent), rootId)

    if (NON_WORK_TOOLS.has(execution.name)) {
      return await next()
    }

    const isWrite = FILE_MUTATING_TOOLS.has(execution.name)
    const isShell = SHELL_TOOLS.has(execution.name)
    const cwd = agent.session?.header?.cwd
    // `subagent`, `workflow` and third-party MCP tools are not known writers,
    // but they may still modify the workspace. Sample the fingerprint around
    // them exactly like a shell call instead of assuming the worst.
    const isUnknown = !isWrite && !isShell && !READ_TOOLS.has(execution.name)

    // Remember where HEAD stood before this turn mutates anything, so a review
    // still sees work the Executor committed before submitting.
    if (cwd !== undefined) {
      await captureTurnBaseHead(state, cwd, execution.signal).catch(() => {})
    }

    // Sample around every shell/unknown call, even in an already dirty
    // workspace: skipping the comparison made each read-only command bump the
    // mutation counter, which in turn marked earlier passing checks `stale`.
    const sampleBefore = (isShell || isUnknown) && cwd !== undefined
    const before = sampleBefore ? await workspaceFingerprint(cwd, execution.signal).catch(() => undefined) : undefined

    const startedAt = Date.now()
    const result = await next()

    // Record every shell command with the workspace counter it ran against, so
    // the review can tell a check that still describes the workspace from one
    // that predates the last edit. `check.seq` is refreshed below when this
    // very command is the one that changed files.
    const check = isShell
      ? noteRecentCheck(state, shellCommandOf(execution), {
          isError: result?.isError === true,
          text: toolResultTextOf(result),
        }, Date.now() - startedAt)
      : undefined

    if (result?.isError === true) {
      state.errorStreak += 1
      // A failing shell command independent of source edits is the classic
      // "edit → run test → fail → edit again" loop; `errorStreak` alone misses it
      // because every successful edit resets it.
      if (isShell) state.shellFailStreak = (state.shellFailStreak ?? 0) + 1
      return result
    }
    state.errorStreak = 0
    if (isShell) state.shellFailStreak = 0

    if (!isWrite && READ_TOOLS.has(execution.name)) {
      return result
    }

    const markWorkspaceDirty = () => {
      state.dirty = true
      state.mutationSeq = (state.mutationSeq ?? 0) + 1
      // A formatter or coverage run may rewrite files as a side effect: the
      // check itself is not stale relative to its own write, only to later ones.
      if (check !== undefined) check.seq = state.mutationSeq
      state.reviewUnavailable = false
      state.reviewGate = 'needs_review'
      if (getSessionOrchestration(rootId)?.reviewGate !== state.reviewGate) {
        patchSessionOrchestration(rootId, { reviewGate: state.reviewGate })
      }
    }

    if (isWrite) {
      const repoRoot = cwd === undefined
        ? undefined
        : await resolveGitRoot(cwd, execution.signal).catch(() => undefined)
      // 0.2.3 renamed ToolExecution#args to #arguments; read both so a review
      // keeps seeing which files the turn touched on either release line.
      noteTouchedFiles(state, cwd, repoRoot, writtenPathsOf(execution.arguments ?? execution.args))
      markWorkspaceDirty()
      return result
    }

    if ((isShell || isUnknown) && cwd !== undefined) {
      if (before === undefined) {
        markWorkspaceDirty()
        return result
      }
      const after = await workspaceFingerprint(cwd, execution.signal).catch(() => undefined)
      if (after !== undefined && after === before) return result
      markWorkspaceDirty()
      return result
    }

    markWorkspaceDirty()
    return result
  }), 'orchestrator-mode.change-tracker')

  ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter') return decision
    const agent = payload?.agent
    if (agent === undefined || agent.session?.header?.parentSession !== undefined) return decision
    if (payload.signal?.aborted) return decision

    try {
      const effective = effectiveFor(agent)
      if (!effective.autoStallIntervention) return decision
      const selection = selectionForKind(effective, 'stall')
      if (selection === undefined) return decision

      const limits = limitsFor(effective)
      const state = stateOf(effective.rootId)
      if (state.declined || state.calls >= limits.maxCallsPerTask) return decision
      // Tool failures cover "anything failed twice". A separate shell streak
      // catches the edit→test→fail loop, whose successful edits would otherwise
      // keep resetting `errorStreak`.
      const shellLoop = (state.shellFailStreak ?? 0) >= SHELL_FAIL_STREAK_TRIGGER
      if (state.errorStreak < ERROR_STREAK_TRIGGER && !shellLoop) return decision

      const stallTrigger = shellLoop
        ? `${state.shellFailStreak} consecutive shell command failures (edit → run test → fail loop)`
        : `${state.errorStreak} consecutive tool failures`
      state.errorStreak = 0
      state.shellFailStreak = 0
      const budget = await resolveContextBudget(selection, payload.signal)
      const digest = extractConversationDigest(agent.session.deriveMessages(), budget)
      const recentToolErrors = Array.isArray(digest.recentToolErrors) ? digest.recentToolErrors : []
      const sections = [
        '[user requirements]',
        digest.userRequirements,
        ...(state.plan ? ['', '[active plan]', clip(state.plan, 2000)] : []),
        '',
        `[automatic stall check at step ${payload.step}: ${stallTrigger} detected]`,
        ...(recentToolErrors.length > 0 ? ['[recent tool failures]', ...recentToolErrors] : []),
        ...(digest.recentAssistant ? ['', `Executor last message:\n${digest.recentAssistant}`] : []),
        '',
        'Reply NO_CONCERNS if the Executor is already recovering cleanly; otherwise give concrete root-cause guidance.',
      ]

      const runStall = candidate => runOrchestrator({
        agent,
        selection: candidate,
        systemPrompt: ORCHESTRATOR_STALL_PROMPT,
        body: clip(sections.join('\n'), budget * 3),
        images: digest.images,
        kind: 'stall',
        signal: payload.signal,
        step: payload.step,
        timeoutSeconds: limits.timeoutSeconds,
      })
      let res = await runStall(selection)
      let activeSelection = selection
      let fallback
      if (res.unavailable && !res.interrupted) {
        const backup = fallbackFor(effective, selection)
        if (backup !== undefined) {
          const retried = await runStall(backup)
          // An interrupt is an outcome of *this* call: adopt it instead of
          // reporting the primary's earlier unavailability. An abort that lands
          // during the backup's own prepareCall also surfaces as unavailable.
          if (!retried.unavailable || retried.interrupted) {
            if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
            activeSelection = backup
            res = retried
          }
        }
      }

      if (res.interrupted || res.unavailable || isNoConcerns(res.text) || res.text.length === 0) {
        if (!res.interrupted && !res.unavailable && isNoConcerns(res.text)) {
          res.publishLive?.({ status: 'no_concerns', step: payload.step })
        }
        return decision
      }

      const guidance = clip(res.text, outputMaxChars)
      res.publishLive?.({
        status: 'done',
        summary: clip(guidance.split('\n').find(l => l.trim().length > 0) ?? 'Guidance ready', 120),
      })
      // Keep the automatic intervention in the panel's design-decision list so
      // the user can review what the Orchestrator said without scrolling the
      // transcript back to a notice message.
      appendSessionOrchestrationEntry(effective.rootId, 'decisions', {
        kind: 'stall',
        step: payload.step,
        text: clip(guidance, 600),
        provider: activeSelection.provider,
        model: activeSelection.model,
      })
      const disclosure = fallback === undefined ? '' : `\n\n${fallbackNote(fallback.from, fallback.to, fallback.reason)}`
      const notice = createNoticeMessage(
        `[Orchestrator stall intervention — step ${payload.step} (${routeLabel(activeSelection.provider, activeSelection.model)})]\n\n${guidance}${disclosure}`,
        `Orchestrator 卡点介入 (第${payload.step}步) · ${activeSelection.model}`,
      )
      return {
        ...decision,
        messages: [...(decision.messages ?? []), notice],
      }
    } catch {
      return decision
    }
  }), 'orchestrator-mode.stall-intervention')

  ctx.effect(() => ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    if (agent === undefined || agent.session?.header?.parentSession !== undefined) return
    const effective = effectiveFor(agent)
    if (!effective.requireReview) return
    const selection = effective.activeSelection
    if (selection === undefined) return
    const limits = limitsFor(effective)
    const state = stateOf(effective.rootId)
    if (state.declined || state.reviewUnavailable || state.calls >= limits.maxCallsPerTask) return

    // A new turn resets the review budget. Prefer the user-message count (Tool
    // calls have no turn number); fall back to the turn id when unavailable.
    const marker = conversationUserMessageCount(agent)
      ?? (typeof turn === 'number' ? `turn:${turn}` : undefined)
    syncReviewTurn(state, marker, effective.rootId)

    if (state.reviewGate === 'failed') {
      if (state.reviewRoundsInTurn >= limits.maxReviewRounds) {
        // Keep the release visible in the panel as its own state: hiding it as
        // 'clean' made the panel fall back to "needs review" for a gate that
        // was actually released after the retry cap.
        state.reviewGate = 'exhausted'
        state.dirty = false
        patchSessionOrchestration(effective.rootId, { reviewGate: state.reviewGate })
        agent.steer(createNoticeMessage(
          `Orchestrator review failed ${limits.maxReviewRounds} times in a row. Stop automatic retries and honestly report the remaining unresolved findings and trade-offs to the user.`,
          `Orchestrator 连续 ${limits.maxReviewRounds} 轮未通过，请向用户如实汇报分歧`,
        ))
        return
      }
      if (state.nudges >= maxNudges + limits.maxReviewRounds) return
      state.nudges += 1
      const unresolved = state.lastFindings
        .filter(f => f.severity === 'blocker' || f.severity === 'major')
        .map(f => `- [${f.severity}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} ` : ''}${f.problem}${f.fix ? ` (Fix: ${f.fix})` : ''}`)
        .join('\n')
      agent.steer(createNoticeMessage(
        `Orchestrator quality gate is still LOCKED because the last review failed.\n\nUnresolved findings:\n${unresolved || '(see previous review)'}\n\nFix these issues, re-run verification checks, and call \`orchestrator_review\` again before finishing.`,
        '质量闸门未通过：请修复 blocker/major 问题后重新调用 orchestrator_review',
      ))
      return
    }

    if (state.reviewGate === 'needs_review' || state.dirty) {
      if (state.nudges >= maxNudges) return
      state.nudges += 1
      state.dirty = false
      agent.steer(createNoticeMessage(
        'Before closing this turn: the workspace changed and has not passed `orchestrator_review`. Run your build/test verification checks and call `orchestrator_review` with the real command outputs in `verification`.',
        '质量闸门提醒：工作区已修改，交付前请先调用 orchestrator_review 审查',
      ))
    }
  }), 'orchestrator-mode.quality-gate')
}
