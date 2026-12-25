/*
 * Orchestrator mode — review-hook.js
 *
 * Pure-ish helpers behind the v0.9.1 local review-complete hook (#19): validate
 * the `onReviewComplete` preference, build the redacted conclusion JSON payload,
 * and run the configured argv in the repository root without a shell, feeding
 * that payload on stdin. Hook failures never throw and never affect the gate;
 * callers only append the returned one-line `warning` to the tool result.
 *
 * @module dsh-orchestrator-mode/review-hook
 */

import { execFile } from 'node:child_process'
import { redactSecrets } from './evidence.js'

export const DEFAULT_REVIEW_HOOK_TIMEOUT_SECONDS = 10
export const MAX_REVIEW_HOOK_TIMEOUT_SECONDS = 120
export const REVIEW_HOOK_MAX_OUTPUT_BYTES = 1024 * 1024
export const REVIEW_HOOK_MAX_FINDINGS = 20
export const REVIEW_HOOK_SCHEMA_VERSION = 1

const MAX_SUMMARY_CHARS = 1000
const MAX_FINDING_TEXT_CHARS = 600
const MAX_FINDING_FILE_CHARS = 300
const MAX_FINDING_ID_CHARS = 80
const MAX_SHORT_TEXT_CHARS = 160
const MAX_VERDICT_CHARS = 32
const MAX_USAGE_TEXT_CHARS = 400
const MAX_FINDING_SOURCES = 4
const MAX_WARNING_CHARS = 400
const MAX_WARNING_DETAIL_CHARS = 200

const REVIEW_SEVERITIES = Object.freeze(['blocker', 'major', 'minor', 'nit'])
const SEVERITY_RANK = Object.freeze({ blocker: 0, major: 1, minor: 2, nit: 3 })
// Only these numeric usage fields are copied into the hook payload; anything
// else on the input (internal state, timestamps, arbitrary preferences) is
// dropped rather than serialized.
const USAGE_NUMBER_FIELDS = Object.freeze([
  'calls', 'plans', 'decisions', 'reviews',
  'input', 'output', 'cached', 'cacheWrite', 'thinking', 'durationMs',
  'unavailable', 'truncated',
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens',
  'totalTokens', 'cost', 'costUsd',
])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clipText(value, limit) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1))}…` : text
}

/** Redact first (so a clipped tail can never expose part of a secret), then clip. */
function sanitizeText(value, limit) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length === 0) return ''
  return clipText(redactSecrets(trimmed).text, limit)
}

/**
 * Validate the optional `onReviewComplete` preference.
 *
 * - `undefined` / `null` → `{ configured: false, ok: true }` (not configured).
 * - Any other non-object → `{ configured: true, ok: false, error }`.
 * - `command` must be a non-empty array of non-empty strings (whitespace-only
 *   entries are rejected, surrounding whitespace is preserved as literal argv),
 *   with no NUL characters. A single command string, empty array or sparse array
 *   is rejected.
 * - `timeoutSeconds` defaults to 10 and must be a finite number in
 *   `(0, MAX_REVIEW_HOOK_TIMEOUT_SECONDS]` (120). Strings are not coerced.
 *
 * @param {unknown} raw
 * @returns {{ configured: false, ok: true } | { configured: true, ok: true, hook: { command: string[], timeoutSeconds: number } } | { configured: true, ok: false, error: string }}
 */
export function validateReviewHook(raw) {
  if (raw === undefined || raw === null) return { configured: false, ok: true }
  if (!isRecord(raw)) {
    return { configured: true, ok: false, error: 'onReviewComplete 必须是一个对象，形如 { command: string[], timeoutSeconds?: number }。' }
  }
  if (!Array.isArray(raw.command) || raw.command.length === 0) {
    return { configured: true, ok: false, error: 'onReviewComplete.command 必须是非空字符串数组（不能把整条命令写成单个字符串或空数组）。' }
  }
  const command = []
  for (let index = 0; index < raw.command.length; index += 1) {
    const argument = raw.command[index]
    if (typeof argument !== 'string' || argument.trim().length === 0) {
      return { configured: true, ok: false, error: `onReviewComplete.command[${index}] 必须是非空字符串。` }
    }
    if (argument.includes('\0')) {
      return { configured: true, ok: false, error: `onReviewComplete.command[${index}] 不能包含 NUL 字符。` }
    }
    command.push(argument)
  }
  let timeoutSeconds = DEFAULT_REVIEW_HOOK_TIMEOUT_SECONDS
  if (raw.timeoutSeconds !== undefined) {
    if (typeof raw.timeoutSeconds !== 'number' || !Number.isFinite(raw.timeoutSeconds)
      || raw.timeoutSeconds <= 0 || raw.timeoutSeconds > MAX_REVIEW_HOOK_TIMEOUT_SECONDS) {
      return {
        configured: true,
        ok: false,
        error: `onReviewComplete.timeoutSeconds 必须是大于 0 且不超过 ${MAX_REVIEW_HOOK_TIMEOUT_SECONDS} 的有限数（秒）。`,
      }
    }
    timeoutSeconds = raw.timeoutSeconds
  }
  return { configured: true, ok: true, hook: { command, timeoutSeconds } }
}

/**
 * Normalize a valid `onReviewComplete` preference. Returns `undefined` for
 * both "not configured" and invalid input; use `validateReviewHook(raw)` when
 * the caller needs to tell them apart (for example to add a configuration
 * warning to the tool result).
 *
 * @param {unknown} raw
 * @returns {{ command: string[], timeoutSeconds: number } | undefined}
 */
export function normalizeReviewHook(raw) {
  const result = validateReviewHook(raw)
  return result.ok && result.configured ? result.hook : undefined
}

function sanitizeFinding(finding) {
  if (!isRecord(finding)) return undefined
  const rawSeverity = typeof finding.severity === 'string' ? finding.severity.trim().toLowerCase() : ''
  const out = { severity: REVIEW_SEVERITIES.includes(rawSeverity) ? rawSeverity : 'major' }
  const id = sanitizeText(finding.id, MAX_FINDING_ID_CHARS)
  if (id.length > 0) out.id = id
  const file = sanitizeText(finding.file, MAX_FINDING_FILE_CHARS)
  if (file.length > 0) out.file = file
  if (typeof finding.line === 'number' && Number.isFinite(finding.line)) out.line = Math.round(finding.line)
  out.problem = sanitizeText(finding.problem ?? finding.message, MAX_FINDING_TEXT_CHARS)
  const fix = sanitizeText(finding.fix, MAX_FINDING_TEXT_CHARS)
  if (fix.length > 0) out.fix = fix
  const source = sanitizeText(finding.source, MAX_VERDICT_CHARS)
  if (source.length > 0) out.source = source
  if (Array.isArray(finding.sources)) {
    const sources = []
    for (const item of finding.sources) {
      if (sources.length >= MAX_FINDING_SOURCES) break
      const label = sanitizeText(item, MAX_VERDICT_CHARS)
      if (label.length > 0 && !sources.includes(label)) sources.push(label)
    }
    if (sources.length > 0) out.sources = sources
  }
  if (finding.synthetic === true) out.synthetic = true
  return out
}

function sanitizeUsage(value) {
  if (typeof value === 'string') {
    const text = sanitizeText(value, MAX_USAGE_TEXT_CHARS)
    return text.length > 0 ? text : null
  }
  if (!isRecord(value)) return null
  const out = {}
  for (const field of USAGE_NUMBER_FIELDS) {
    const raw = value[field]
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) out[field] = raw
  }
  if (typeof value.cacheReported === 'boolean') out.cacheReported = value.cacheReported
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Build the redacted conclusion JSON object passed to the local hook on stdin.
 *
 * Whitelist only: `schemaVersion`, `verdict`, `summary`, `provider`, `model`,
 * `round`, `reviewTier`, `findings`, `findingCount`, `usage`, and optionally
 * `spend`. Internal review/runtime fields (replayState, reviewEpoch,
 * reviewThread, reviewRouteKey, reviewReqSig, turnBaseHead, mutationSeq,
 * forSession, liveness, live, …), raw diffs, prompts and context never enter the
 * result even when present on the input.
 *
 * - Every emitted string goes through `redactSecrets` while the object is being
 *   built, then is clipped. The serialized JSON itself is not regex-redacted
 *   afterwards, so the returned plain object is always JSON-safe; a
 *   `JSON.parse(JSON.stringify(payload))` round-trips with the same structure.
 * - Findings are copied with only `id`, `severity`, `file`, `line`, `problem`,
 *   `fix`, `source`, `sources` and `synthetic`; at most
 *   `REVIEW_HOOK_MAX_FINDINGS` (20) are kept, most severe first, while
 *   `findingCount` records the total. Problem/fix are clipped to 600 chars,
 *   summary to 1000, ids/paths/models to short bounds.
 * - `usage` accepts either the formatted usage string or a usage object; for an
 *   object only whitelisted non-negative finite numbers (plus `cacheReported`)
 *   are copied. Unknown usage is `null`.
 * - Missing input fields become `verdict: 'unknown'`, empty strings, `round: 0`,
 *   `findings: []`, `usage: null` so the schema stays stable. Non-object input
 *   yields that same empty shape instead of throwing.
 *
 * @param {unknown} input final (possibly merged) review result
 * @returns {object} plain object ready for `JSON.stringify`
 */
export function sanitizeReviewHookPayload(input) {
  const review = isRecord(input) ? input : {}
  const sanitized = []
  for (const finding of Array.isArray(review.findings) ? review.findings : []) {
    const next = sanitizeFinding(finding)
    if (next !== undefined) sanitized.push(next)
  }
  // Stable sort: blockers/majors first so the bounded list keeps the findings
  // that matter most; ties keep the reviewer's order.
  sanitized.sort((left, right) => SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity])
  const findingCount = sanitized.length
  const round = typeof review.round === 'number' && Number.isFinite(review.round)
    ? Math.max(0, Math.round(review.round))
    : 0
  const payload = {
    schemaVersion: REVIEW_HOOK_SCHEMA_VERSION,
    verdict: sanitizeText(review.verdict, MAX_VERDICT_CHARS) || 'unknown',
    summary: sanitizeText(review.summary, MAX_SUMMARY_CHARS),
    provider: sanitizeText(review.provider, MAX_SHORT_TEXT_CHARS),
    model: sanitizeText(review.model, MAX_SHORT_TEXT_CHARS),
    round,
    reviewTier: sanitizeText(review.reviewTier ?? review.tier, MAX_VERDICT_CHARS * 2),
    findings: sanitized.slice(0, REVIEW_HOOK_MAX_FINDINGS),
    findingCount,
    usage: sanitizeUsage(review.usage),
  }
  const spend = sanitizeText(review.spend, MAX_USAGE_TEXT_CHARS)
  if (spend.length > 0) payload.spend = spend
  return payload
}

/** Alias with the "build" verb used by the road map. */
export const buildReviewHookPayload = sanitizeReviewHookPayload

/** Collapse any warning to a single redacted, clipped line safe for tool results. */
function oneLine(value, limit = MAX_WARNING_CHARS) {
  const cleaned = redactSecrets(String(value ?? '')).text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clipText(cleaned, limit)
}

function firstNonEmptyLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

function failure(warning, extra = {}) {
  return { ok: false, configured: true, ...extra, warning: oneLine(warning, MAX_WARNING_CHARS) }
}

/**
 * Run the local `onReviewComplete` hook without ever throwing.
 *
 * The command is launched with `execFile(file, args, { cwd, shell: false, … })`
 * — the argv array is passed verbatim, so shell metacharacters in arguments are
 * ordinary characters. `JSON.stringify(payload)` is written to stdin and stdin
 * is ended; stdout/stderr are collected (1 MiB cap each, enforced by
 * execFile's maxBuffer). A timeout kills the child (SIGTERM, then SIGKILL after
 * one second) and is reported. `cwd` is required and passed through untouched:
 * the caller must supply the repository root. The payload is serialized as
 * given — build it with `buildReviewHookPayload`/`sanitizeReviewHookPayload`
 * so only redacted conclusion data is sent.
 *
 * Result shapes:
 * - not configured: `{ ok: true, configured: false, skipped: true, stdout: '', stderr: '' }`
 * - success: `{ ok: true, configured: true, exitCode: 0, stdout, stderr, durationMs, timedOut: false }`
 * - invalid config / spawn error / non-zero exit / timeout / maxBuffer /
 *   serialization error: `{ ok: false, configured: true, warning: '一行摘要…', … }`
 *   (exec failures also carry stdout, stderr, durationMs, timedOut and
 *   exitCode/errorCode when known). `warning` is the only field the caller
 *   needs to surface; the hook never changes the review verdict or gate.
 *
 * `execFileImpl` is an optional test seam matching Node's `execFile` callback
 * signature `(file, args, options, callback) => ChildProcess`.
 *
 * @param {{ hook?: unknown, cwd?: string, payload?: unknown, execFileImpl?: Function }} [options]
 * @returns {Promise<{ ok: boolean, configured: boolean, warning?: string, stdout: string, stderr: string, skipped?: boolean, exitCode?: number | null, signal?: string | null, errorCode?: string, timedOut?: boolean, durationMs?: number }>}
 */
export async function runReviewHook({ hook, cwd, payload, execFileImpl } = {}) {
  try {
    const validation = validateReviewHook(hook)
    if (!validation.configured) {
      return { ok: true, configured: false, skipped: true, stdout: '', stderr: '' }
    }
    if (!validation.ok) {
      return failure(`onReviewComplete 配置无效：${validation.error}`, { stdout: '', stderr: '' })
    }
    const normalized = validation.hook
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return failure('onReviewComplete 未执行：缺少有效的仓库根目录（cwd）。', { stdout: '', stderr: '' })
    }
    if (!isRecord(payload)) {
      return failure('onReviewComplete 未执行：payload 必须是脱敏结论 JSON 对象。', { stdout: '', stderr: '' })
    }
    let stdinJson
    try {
      stdinJson = JSON.stringify(payload)
    } catch (error) {
      return failure(`onReviewComplete 未执行：payload 无法序列化为 JSON（${error instanceof Error ? error.message : String(error)}）。`, { stdout: '', stderr: '' })
    }
    if (typeof stdinJson !== 'string') {
      return failure('onReviewComplete 未执行：payload 无法序列化为 JSON。', { stdout: '', stderr: '' })
    }

    const launch = typeof execFileImpl === 'function' ? execFileImpl : execFile
    const startedAt = Date.now()
    const timeoutMs = normalized.timeoutSeconds * 1000
    const outcome = await new Promise((resolve) => {
      let settled = false
      let timedOut = false
      let timeoutTimer
      let killTimer
      let child
      const finish = (value) => {
        if (settled) return
        settled = true
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        if (killTimer !== undefined) clearTimeout(killTimer)
        resolve(value)
      }
      const exeName = oneLine(normalized.command[0], 80)
      try {
        child = launch(normalized.command[0], normalized.command.slice(1), {
          cwd,
          shell: false,
          encoding: 'utf8',
          maxBuffer: REVIEW_HOOK_MAX_OUTPUT_BYTES,
          windowsHide: true,
        }, (error, stdout, stderr) => {
          try {
            const durationMs = Date.now() - startedAt
            const captured = {
              stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
              stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
              durationMs,
              timedOut,
            }
            if (timedOut) {
              finish(failure(`onReviewComplete 超时（${normalized.timeoutSeconds}s 上限）：本地钩子已被终止。`, captured))
              return
            }
            if (error !== null && error !== undefined) {
              const code = error.code
              if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
                finish(failure(`onReviewComplete 输出超过 ${REVIEW_HOOK_MAX_OUTPUT_BYTES} 字节上限：本地钩子已被终止。`, {
                  ...captured,
                  exitCode: null,
                }))
                return
              }
              if (typeof code === 'string') {
                finish(failure(
                  `onReviewComplete 失败：无法执行「${exeName}」（${code}${code === 'ENOENT' ? '，命令不存在或不在 PATH 中' : ''}）。`,
                  { ...captured, exitCode: null, errorCode: code },
                ))
                return
              }
              if (error.killed === true) {
                finish(failure(`onReviewComplete 失败：本地钩子被信号 ${oneLine(error.signal ?? '未知信号', 40)} 终止。`, {
                  ...captured,
                  exitCode: null,
                  signal: typeof error.signal === 'string' ? error.signal : null,
                }))
                return
              }
              const exitCode = typeof code === 'number'
                ? code
                : (typeof error.status === 'number' ? error.status : null)
              const detail = oneLine(firstNonEmptyLine(captured.stderr), MAX_WARNING_DETAIL_CHARS)
              finish(failure(
                `onReviewComplete 失败：退出码 ${exitCode === null ? '未知' : exitCode}${detail.length > 0 ? `：${detail}` : '。'}`,
                {
                  ...captured,
                  exitCode,
                  ...(typeof error.signal === 'string' ? { signal: error.signal } : {}),
                },
              ))
              return
            }
            finish({ ok: true, configured: true, exitCode: 0, ...captured })
          } catch (callbackError) {
            finish(failure(
              `onReviewComplete 失败：处理本地钩子结果时出错（${callbackError instanceof Error ? callbackError.message : String(callbackError)}）。`,
              { stdout: '', stderr: '' },
            ))
          }
        })
      } catch (error) {
        finish(failure(
          `onReviewComplete 失败：无法启动本地钩子「${exeName}」（${error instanceof Error ? error.message : String(error)}）。`,
          { stdout: '', stderr: '' },
        ))
        return
      }
      if (settled) return
      try {
        const stdin = child !== null && child !== undefined ? child.stdin : undefined
        if (stdin !== null && stdin !== undefined) {
          // A command may exit without reading stdin (EPIPE); that alone must
          // not become an uncaught stream error. Exit status decides success.
          stdin.on('error', () => {})
          stdin.end(stdinJson, 'utf8')
        }
      } catch {
        // Writing stdin failed; the child's exit status or ENOENT still decides.
      }
      timeoutTimer = setTimeout(() => {
        const exited = child !== null && child !== undefined
          && (typeof child.exitCode === 'number' || typeof child.signalCode === 'string')
        if (exited) return
        timedOut = true
        killTimer = setTimeout(() => {
          try {
            if (child !== null && child !== undefined && typeof child.kill === 'function') child.kill('SIGKILL')
          } catch {
            // The process is already gone.
          }
        }, 1000)
        try {
          if (child !== null && child !== undefined && typeof child.kill === 'function') child.kill('SIGTERM')
        } catch {
          // kill() raced with a natural exit; the callback still settles us.
        }
      }, timeoutMs)
    })
    return outcome
  } catch (error) {
    return failure(`onReviewComplete 失败：${error instanceof Error ? error.message : String(error)}`, { stdout: '', stderr: '' })
  }
}
