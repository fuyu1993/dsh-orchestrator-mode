/*
 * Orchestrator mode — repository evidence helpers.
 *
 * Pure-ish text and filesystem helpers shared by the review path: Git path
 * decoding, the tiered diff budget, in-memory diff stats, untracked-file reading,
 * incremental re-review evidence and the workspace fingerprint primitives. They
 * live here (not in `index.js`) so the behaviour has one home and can be unit
 * tested without mounting the whole preset.
 *
 * @module dsh-orchestrator-mode/evidence
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

// `realpathSync` keeps the caller's letter case on case-insensitive filesystems;
// the native variant returns the on-disk spelling so both sides of a boundary
// comparison agree (macOS and Windows).
function canonicalRealpath(path) {
  return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path)
}

export const UNTRACKED_MAX_FILES = 12
export const UNTRACKED_FILE_MAX_BYTES = 24 * 1024
export const UNTRACKED_SNIFF_BYTES = 4096
export const FINGERPRINT_INLINE_MAX_BYTES = 64 * 1024
export const FINGERPRINT_MAX_PATHS = 200
// Below this much leftover budget a focus file's head slice is too short to be
// worth showing; the file is then omitted whole as before.
export const URGENT_SLICE_MIN_CHARS = 800
// Room reserved for `clip`'s `…[truncated N chars]` marker when slicing.
const CLIP_MARKER_RESERVE = 64
// The per-file stat list stops growing here, but the totals keep counting.
export const DIFF_STAT_MAX_ROWS = 200
// Repository review rules (`reviewRulesFile`) and requested code excerpts are
// both read-only context for the reviewer, each with its own budget.
export const REVIEW_RULES_MAX_CHARS = 4000
export const CONTEXT_EXCERPT_MAX_CHARS = 8000
export const CONTEXT_EXCERPT_MAX_FILES = 8
export const CONTEXT_EXCERPT_MAX_LINES = 400

/** Extensions no reviewer should ever receive as untracked source text. */
export const BINARY_FILE_RE = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|exe|dll|so|dylib|node|wasm|mp3|mp4|mov|avi|mkv|wav|flac|woff2?|ttf|otf|eot|class|pyc|o|a|dmg|iso|db|sqlite3?|parquet|avro)$/i

export const LOW_PRIORITY_DIFF_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$|\.(?:min\.js|min\.css|map|snap)$/i
export const UNTRACKED_NOISE_RE = /(?:^|\/)(?:\.git|\.idea|\.vscode|\.DS_Store|node_modules|coverage|\.nyc_output|dist|build|out|target|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.turbo|\.parcel-cache|\.next|\.nuxt)(?:\/|$)/i

// Files whose contents must never leave the workspace inside review evidence:
// dotenv files, private keys, credential stores and common service-account files.
export const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.env[^/]*|(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube)(?:\/.*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx)|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|\.npmrc|\.netrc|\.git-credentials|\.htpasswd|credentials[^/]*|.*secret[^/]*\.(?:json|ya?ml|toml|ini|conf|txt)|.*\.(?:secret|secrets))$/i

// Glob patterns in `sensitivePaths` are matched against the normalized
// repository-relative path. Compiled patterns are cached because every diff
// chunk and every requested context file goes through this check.
const SENSITIVE_GLOB_CACHE = new Map()

function globToRegExp(pattern) {
  const normalized = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  let source = ''
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        index += 1
        if (normalized[index + 1] === '/') {
          index += 1
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else {
      source += /[\\^$+?.()|[\]{}]/.test(char) ? `\\${char}` : char
    }
  }
  return new RegExp(`^${source}$`, 'i')
}

/** Whether a repository-relative path is sensitive by built-in rule or extra glob. */
export function isSensitivePath(path, extraPatterns = []) {
  const normalized = String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized.length === 0) return false
  if (SENSITIVE_PATH_RE.test(normalized)) return true
  if (!Array.isArray(extraPatterns)) return false
  for (const raw of extraPatterns) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue
    const pattern = raw.trim().replace(/\\/g, '/')
    let compiled = SENSITIVE_GLOB_CACHE.get(pattern)
    if (compiled === undefined) {
      // A glob without a slash matches the basename at any depth, like .gitignore.
      const scoped = pattern.includes('/') ? pattern : `**/${pattern}`
      compiled = globToRegExp(scoped)
      SENSITIVE_GLOB_CACHE.set(pattern, compiled)
    }
    if (compiled.test(normalized)) return true
  }
  return false
}

/**
 * Replace credential-shaped text with `«redacted:<kind>»`.
 *
 * The rules deliberately err on the side of caution for provider-issued keys,
 * PEM blocks and quoted assignments to secret-like names. The return value is
 * `{ text, count }`; callers decide whether to disclose the count.
 */
export function redactSecrets(input) {
  let text = typeof input === 'string' ? input : String(input ?? '')
  let count = 0
  const rules = [
    ['private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g],
    // A truncated key (for example a diff cut before the END line) still has
    // its base64 body on the following lines; consume those lines too.
    ['private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\r?\n[+\- ]?[A-Za-z0-9+/=]{16,})*/g],
    ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g],
    ['openai-key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g],
    ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
    ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
    ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
    ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
    ['stripe-key', /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g],
    ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
    ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g],
  ]
  for (const [kind, pattern] of rules) {
    text = text.replace(pattern, () => {
      count += 1
      return `«redacted:${kind}»`
    })
  }
  // Accept prefixed variable names (`DB_PASSWORD`, `MY_SECRET`) and a quoted
  // JSON key (`"api_key": "..."`) before the colon.
  const assignment = /([A-Za-z0-9_.-]*(?:secret|token|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token)['"]?\s*[:=]\s*)(['"])(?!«redacted:)([^'"]{16,})\2/gi
  text = text.replace(assignment, (match, prefix, quote, value) => {
    count += 1
    return `${prefix}${quote}«redacted:secret-assignment»${quote}`
  })
  return { text, count }
}

/**
 * Whether a `path.relative(base, target)` result stays inside `base`.
 *
 * A plain `startsWith('..')` also rejects legitimate names such as `..foo.js`,
 * and an empty result only happens when the target *is* the base directory.
 */
export function isInsideRelative(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false
  if (isAbsolute(rel)) return false
  // Check both separators: the host may be POSIX while a tool supplied a
  // Windows-style path (or vice versa).
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')
}

/**
 * `realpathSync`, falling back to the canonical parent for a file that does not
 * exist yet (for example a path just about to be written by the Executor).
 */
function canonicalPathOf(path) {
  try {
    return canonicalRealpath(path)
  } catch {
    try {
      return join(canonicalRealpath(dirname(path)), basename(path))
    } catch {
      return path
    }
  }
}

/**
 * Resolve a caller-supplied path against the session cwd, then express it
 * relative to the repository root (the base `git status` uses).
 *
 * `cwd` is the resolution base because the Executor passes paths relative to
 * what it sees, while `git status` and `git diff` always print paths relative to
 * the repository root. Both bases are canonicalized first: `git rev-parse
 * --show-toplevel` returns a real path, so a symlinked workspace cwd would
 * otherwise produce `../..` and silently lose its repository-relative form.
 */
export function repoRelativePath(cwd, repoRoot, raw) {
  let normalized = raw
  if (typeof cwd === 'string' && cwd.length > 0) {
    try {
      const canonicalCwd = canonicalPathOf(cwd)
      const absolute = canonicalPathOf(isAbsolute(raw) ? raw : resolve(canonicalCwd, raw))
      const base = canonicalPathOf(
        typeof repoRoot === 'string' && repoRoot.length > 0 ? repoRoot : canonicalCwd,
      )
      const rel = relative(base, absolute)
      if (isInsideRelative(rel)) {
        normalized = rel
      } else {
        const relCwd = relative(canonicalCwd, absolute)
        if (isInsideRelative(relCwd)) normalized = relCwd
      }
    } catch {
      // Keep the raw path when it cannot be resolved.
    }
  }
  return normalized.replace(/\\/g, '/')
}

/** Clip a string to `limit` characters, marking how much was dropped. */
export function clip(value, limit) {
  const string = typeof value === 'string' ? value : String(value ?? '')
  return string.length > limit ? `${string.slice(0, limit)}\n…[truncated ${string.length - limit} chars]` : string
}

/** Undo git's `core.quotePath` C-style quoting for one porcelain or diff path. */
export function unquoteGitPath(value) {
  const raw = String(value ?? '').trim()
  if (!(raw.startsWith('"') && raw.endsWith('"')) || raw.length < 2) return raw
  const inner = raw.slice(1, -1)
  const bytes = []
  for (let index = 0; index < inner.length; index += 1) {
    const current = inner[index]
    if (current !== '\\') {
      bytes.push(...Buffer.from(current, 'utf8'))
      continue
    }
    const next = inner[index + 1]
    index += 1
    if (next === 'n') bytes.push(0x0a)
    else if (next === 't') bytes.push(0x09)
    else if (next === 'r') bytes.push(0x0d)
    else if (next === 'b') bytes.push(0x08)
    else if (next === 'f') bytes.push(0x0c)
    else if (next === 'a') bytes.push(0x07)
    else if (next === 'v') bytes.push(0x0b)
    else if (next === '\\' || next === '"') bytes.push(next.charCodeAt(0))
    else if (next !== undefined && /[0-7]/.test(next)) {
      let octal = next
      while (octal.length < 3 && index + 1 < inner.length && /[0-7]/.test(inner[index + 1])) {
        octal += inner[index + 1]
        index += 1
      }
      bytes.push(Number.parseInt(octal, 8))
    } else if (next !== undefined) {
      bytes.push(...Buffer.from(next, 'utf8'))
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Whether one repository path is a focus area or was edited this turn. */
export function pathMatchesPriority(path, priority) {
  if (priority === undefined || priority.size === 0) return false
  if (priority.has(path)) return true
  const base = path.split('/').pop()
  for (const candidate of priority) {
    if (candidate === path || candidate === base) return true
    if (candidate.endsWith(`/${path}`) || path.endsWith(`/${candidate}`)) return true
    // A bare basename focus (`app.js`) should match any directory.
    if (!candidate.includes('/') && base === candidate) return true
  }
  return false
}

/** The repository path a `diff --git` chunk belongs to (handles quoted & space paths). */
export function diffChunkPath(chunk) {
  const unquoteToken = token => (token.startsWith('"') && token.endsWith('"') ? unquoteGitPath(token) : token)
  const lines = String(chunk ?? '').split('\n')
  let minusPath
  for (let index = 1; index < Math.min(lines.length, 8); index += 1) {
    const line = lines[index]
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim()
      if (raw !== '/dev/null') {
        const path = unquoteToken(raw)
        if (path.startsWith('b/')) return path.slice(2)
      }
    } else if (line.startsWith('--- ') && minusPath === undefined) {
      const raw = line.slice(4).trim()
      if (raw !== '/dev/null') {
        const path = unquoteToken(raw)
        if (path.startsWith('a/')) minusPath = path.slice(2)
      }
    }
  }
  if (minusPath !== undefined) return minusPath

  const header = lines[0] ?? ''
  if (!header.startsWith('diff --git ')) return ''
  const rest = header.slice('diff --git '.length).trim()
  if (rest.length === 0) return ''

  if (rest.endsWith('"')) {
    let index = 0
    if (rest[0] === '"') {
      index = 1
      while (index < rest.length) {
        if (rest[index] === '\\') { index += 2; continue }
        if (rest[index] === '"') { index += 1; break }
        index += 1
      }
    } else {
      const quotedAt = rest.indexOf(' "b/')
      if (quotedAt >= 0) index = quotedAt
    }
    const second = rest.slice(index).trim()
    if (second.startsWith('"') && second.endsWith('"')) {
      const path = unquoteGitPath(second)
      if (path.startsWith('b/')) return path.slice(2)
    }
  }

  const half = (rest.length - 1) / 2
  if (Number.isInteger(half) && rest[half] === ' ') {
    const left = rest.slice(0, half)
    const right = rest.slice(half + 1)
    if (left.startsWith('a/') && right.startsWith('b/') && left.slice(2) === right.slice(2)) {
      return right.slice(2)
    }
  }

  const match = header.match(/^diff --git a\/.+ b\/(.+)$/)
  return match?.[1] ?? ''
}

/**
 * Keep the diff inside the character budget, in three tiers: paths the
 * Executor named as focus areas or actually edited this turn, then ordinary
 * changes, then lockfiles and build output. Without the first tier an
 * unrelated pre-existing change could consume the whole review window.
 *
 * A focus file that does not fit whole is still worth its head: when at least
 * `URGENT_SLICE_MIN_CHARS` of budget is left, the beginning of that chunk is
 * kept so the reviewer sees what the Executor was working on, while the file
 * stays in `omittedPaths` (so the next incremental round treats it as unreviewed).
 */
export function prioritizeDiff(diffText, charBudget, priority, options = {}) {
  const chunks = diffText.split(/^(?=diff --git )/m).filter(chunk => chunk.length > 0)
  const withheld = []
  let allowed = chunks
  if (options.redactSecrets !== false) {
    allowed = []
    for (const chunk of chunks) {
      const path = diffChunkPath(chunk)
      if (path.length > 0 && isSensitivePath(path, options.sensitivePaths)) withheld.push(path)
      else allowed.push(chunk)
    }
  }
  const withheldPaths = new Set(withheld)
  const withheldNote = withheld.length === 0
    ? ''
    : `\n…[sensitive path withheld: ${clip(withheld.map(path => `${path} (sensitive path, withheld)`).join(', '), 500)}]`
  const allowedText = allowed.join('')
  if (allowedText.length <= charBudget) {
    return {
      diff: `${allowedText}${withheldNote}`,
      omitted: [],
      omittedPaths: new Set(),
      withheld,
      withheldPaths,
    }
  }
  const urgent = []
  const primary = []
  const secondary = []
  for (const chunk of allowed) {
    const path = diffChunkPath(chunk)
    if (pathMatchesPriority(path, priority)) urgent.push(chunk)
    else if (LOW_PRIORITY_DIFF_RE.test(path)) secondary.push(chunk)
    else primary.push(chunk)
  }
  const kept = []
  const omitted = []
  const omittedPaths = new Set()
  const ordered = [
    ...urgent.map(chunk => ({ chunk, focus: true })),
    ...primary.map(chunk => ({ chunk, focus: false })),
    ...secondary.map(chunk => ({ chunk, focus: false })),
  ]
  let used = 0
  for (const { chunk, focus } of ordered) {
    if (used + chunk.length <= charBudget) {
      kept.push(chunk)
      used += chunk.length
      continue
    }
    const remaining = charBudget - used
    if (kept.length === 0) {
      kept.push(clip(chunk, charBudget))
      used = charBudget
    } else if (focus && remaining >= URGENT_SLICE_MIN_CHARS) {
      const separator = kept[kept.length - 1].endsWith('\n') ? '' : '\n'
      // `clip` appends `…[truncated N chars]`; reserving room for that marker
      // keeps the slice inside the budget it was fitted into.
      const room = remaining - separator.length - CLIP_MARKER_RESERVE
      if (room > 0) {
        kept.push(`${separator}${clip(chunk, room)}`)
        used = charBudget
      }
    }
    const header = chunk.split('\n', 1)[0] ?? ''
    omitted.push(header.replace(/^diff --git /, ''))
    const path = diffChunkPath(chunk)
    if (path.length > 0) omittedPaths.add(path)
  }
  const suffix = omitted.length === 0 ? '' : `\n…[diff clipped to budget; omitted: ${clip(omitted.join(', '), 500)}]`
  return { diff: `${kept.join('')}${suffix}${withheldNote}`, omitted, omittedPaths, withheld, withheldPaths }
}

/**
 * Compact per-file `+N -M` stats counted from the diff text itself, so a review
 * no longer pays a second `git diff --stat` pass over the working tree.
 *
 * The rendered list is capped at `DIFF_STAT_MAX_ROWS` rows, but the totals keep
 * counting every file: a 205-file change must still say `205 file(s)` and a
 * silent `break` used to report 200 as if that were the real size.
 */
export function formatDiffStat(diffText) {
  const text = String(diffText ?? '')
  if (text.trim().length === 0) return undefined
  const rows = []
  let added = 0
  let removed = 0
  let files = 0
  for (const chunk of text.split(/^(?=diff --git )/m)) {
    if (chunk.length === 0) continue
    const path = diffChunkPath(chunk)
    if (path.length === 0) continue
    let plus = 0
    let minus = 0
    for (const line of chunk.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) plus += 1
      else if (line.startsWith('-') && !line.startsWith('---')) minus += 1
    }
    added += plus
    removed += minus
    files += 1
    if (rows.length < DIFF_STAT_MAX_ROWS) rows.push(`${path} | +${plus} -${minus}`)
  }
  if (rows.length === 0) return undefined
  const hidden = files - rows.length
  const listing = hidden > 0 ? `${rows.join('\n')}\n…(+${hidden} more file(s))` : rows.join('\n')
  return { text: listing, added, removed, files }
}

/**
 * Repo-relative paths `git status` reports as changed, tracked or untracked.
 * A rename line lists both names as `old -> new`; the new one is what changed.
 */
export function statusPathsOf(status) {
  const paths = []
  for (const line of String(status ?? '').split('\n')) {
    if (line.length < 4) continue
    let rest = line.slice(3)
    const arrow = rest.indexOf(' -> ')
    if (arrow >= 0) rest = rest.slice(arrow + 4)
    const path = unquoteGitPath(rest.trim())
    if (path.length === 0) continue
    if (UNTRACKED_NOISE_RE.test(path)) continue
    paths.push(path)
  }
  return paths
}

/**
 * Mix one dirty/untracked file into the workspace hash.
 *
 * A file that is already dirty keeps its porcelain line when its content is
 * rewritten by a formatter or build step, so the status text alone cannot see
 * it: small files are hashed, large ones fall back to size + mtime to avoid
 * reading megabytes on every read-only tool call.
 */
export function mixFileFingerprint(hash, cwd, path) {
  try {
    const stats = statSync(join(cwd, path))
    if (!stats.isFile()) {
      hash.update(`\0${path}:missing`)
      return
    }
    if (stats.size <= FINGERPRINT_INLINE_MAX_BYTES) {
      hash.update(`\0${path}:${stats.size}:`)
      hash.update(readFileSync(join(cwd, path)))
    } else {
      hash.update(`\0${path}:${stats.size}:${Math.trunc(stats.mtimeMs)}`)
    }
  } catch {
    hash.update(`\0${path}:missing`)
  }
}

/**
 * New files never appear in `git diff`, so a review of a task that only adds
 * files saw a list of paths and no source. Read the text of the untracked
 * files (bounded in count, size and remaining character budget) and hand it
 * over as one synthetic diff section.
 */
export function readUntrackedEvidence(cwd, status, charBudget, priority, options = {}) {
  if (charBudget <= 0) return undefined
  const paths = []
  const sensitive = []
  for (const line of status.split('\n')) {
    if (!/^\?\?\s/.test(line)) continue
    const path = unquoteGitPath(line.slice(3))
    if (path.length === 0) continue
    if (UNTRACKED_NOISE_RE.test(path)) continue
    if (BINARY_FILE_RE.test(path)) continue
    if (options.redactSecrets !== false && isSensitivePath(path, options.sensitivePaths)) {
      sensitive.push(path)
      continue
    }
    paths.push(path)
  }
  if (paths.length === 0 && sensitive.length === 0) return undefined
  // Review focus areas and files edited this turn go first even when untracked.
  if (priority !== undefined && priority.size > 0) {
    const rank = path => (pathMatchesPriority(path, priority) ? 0 : 1)
    paths.sort((a, b) => rank(a) - rank(b))
  }

  const blocks = new Map()
  // Skipped because the file itself is too big, not because the budget ran out:
  // reporting both as "omitted" hid a large new file behind a quota message.
  const tooLarge = []
  let used = 0
  for (const path of paths.slice(0, UNTRACKED_MAX_FILES)) {
    let buffer
    try {
      const stats = statSync(join(cwd, path))
      if (!stats.isFile() || stats.size === 0) continue
      if (stats.size > UNTRACKED_FILE_MAX_BYTES * 4) {
        tooLarge.push(`${path} (${Math.ceil(stats.size / 1024)}KB)`)
        continue
      }
      buffer = readFileSync(join(cwd, path))
    } catch {
      continue
    }
    if (buffer.subarray(0, UNTRACKED_SNIFF_BYTES).includes(0)) continue
    const header = `--- /dev/null\n+++ b/${path}`
    const remaining = charBudget - used
    if (remaining < header.length + 120) break
    const body = clip(buffer.toString('utf8'), Math.min(UNTRACKED_FILE_MAX_BYTES, remaining - header.length - 1))
    const block = `${header}\n${body}`
    blocks.set(path, block)
    used += block.length + 1
    if (used >= charBudget) break
  }
  if (blocks.size === 0 && tooLarge.length === 0 && sensitive.length === 0) return undefined
  const omitted = Math.max(0, paths.length - blocks.size - tooLarge.length)
  const notes = [
    ...(tooLarge.length === 0
      ? []
      : [`…[${tooLarge.length} untracked file(s) skipped (too large): ${clip(tooLarge.join(', '), 500)}]`]),
    ...(omitted > 0 ? [`…[${omitted} more untracked file(s) omitted]`] : []),
    ...(sensitive.length === 0
      ? []
      : [`…[sensitive path withheld: ${clip(sensitive.map(path => `${path} (sensitive path, withheld)`).join(', '), 500)}]`]),
  ]
  return {
    text: `${[...blocks.values()].join('\n')}${notes.length === 0 ? '' : `${blocks.size === 0 ? '' : '\n'}${notes.join('\n')}`}`,
    blocks,
    tooLarge,
    withheld: sensitive,
  }
}

/**
 * Evidence for a re-review: only the files whose diff changed since the last
 * review, plus an explicit list of the files that stayed identical. The
 * Orchestrator already judged the unchanged code in the previous round, so
 * resending it only burns tokens — which matters most for providers that do
 * not reuse a conversation (and therefore never report cache hits).
 */
export function diffEvidenceSince(previous, current, charBudget, priority, forceIncludePaths) {
  if (previous === undefined || previous === null) return undefined
  const forced = forceIncludePaths instanceof Set ? forceIncludePaths : new Set()
  const changed = []
  const added = []
  const unchanged = []
  for (const [path, chunk] of current.chunks) {
    const before = previous.chunks.get(path)
    if (before === chunk) {
      // A file referenced by an unresolved finding (or a focus area) must stay
      // visible to a fresh single-turn reviewer even when it has not changed
      // since the previous round.
      if (pathMatchesPriority(path, forced)) changed.push(chunk)
      else unchanged.push(path)
    }
    else if (before === undefined) added.push(chunk)
    else changed.push(chunk)
  }
  const removed = [...previous.chunks.keys()].filter(path => !current.chunks.has(path))
  const changedUntracked = []
  const unchangedUntracked = []
  for (const [path, block] of current.untracked) {
    if (previous.untracked.get(path) === block) {
      if (pathMatchesPriority(path, forced)) changedUntracked.push(block)
      else unchangedUntracked.push(path)
    } else {
      changedUntracked.push(block)
    }
  }
  const removedUntracked = [...previous.untracked.keys()].filter(path => !current.untracked.has(path))
  const currentWithheld = Array.isArray(current.withheld) ? current.withheld : []

  if (changed.length === 0 && added.length === 0 && removed.length === 0
    && changedUntracked.length === 0 && removedUntracked.length === 0 && currentWithheld.length === 0) {
    return [
      '[repository evidence for this re-review]',
      'The working-tree diff is byte-identical to the previous review round; nothing changed since then.',
      'Re-check the previous findings against the verification output above before deciding the verdict.',
    ].join('\n')
  }

  const sections = ['[repository evidence since the previous review round]']
  if (currentWithheld.length > 0) {
    sections.push(
      `Sensitive paths withheld from content (not included in diff evidence; review their changes manually): ${clip(currentWithheld.map(path => `${path} (sensitive path, withheld)`).join(', '), 1500)}`,
    )
  }
  if (unchanged.length > 0) {
    sections.push(`Unchanged since the previous review (already judged; do not review again): ${clip(unchanged.slice(0, 60).join(', '), 1500)}${unchanged.length > 60 ? ` …(+${unchanged.length - 60})` : ''}`)
  }
  if (unchangedUntracked.length > 0) {
    sections.push(`Unchanged new files: ${clip(unchangedUntracked.slice(0, 60).join(', '), 1000)}`)
  }
  if (removed.length > 0) sections.push(`Removed since the previous review: ${clip(removed.slice(0, 60).join(', '), 1000)}`)
  if (removedUntracked.length > 0) sections.push(`Removed new files: ${clip(removedUntracked.slice(0, 60).join(', '), 1000)}`)
  const addedPaths = added.map(chunk => diffChunkPath(chunk)).filter(path => path.length > 0)
  if (addedPaths.length > 0) sections.push(`New files: ${clip(addedPaths.join(', '), 1000)}`)

  const diffText = [...added, ...changed].join('')
  if (diffText.trim().length > 0) {
    const rendered = diffText.length <= charBudget
      ? diffText
      : prioritizeDiff(diffText, charBudget, priority).diff
    sections.push('', '```diff', clip(rendered.trim(), Math.max(1000, charBudget)), '```')
  }
  if (changedUntracked.length > 0) {
    const untrackedBudget = Math.max(1000, charBudget - Math.min(diffText.length, charBudget))
    sections.push(
      '',
      'New file contents to re-check (changed, or referenced by unresolved findings):',
      '```diff',
      clip(changedUntracked.join('\n'), untrackedBudget),
      '```',
    )
  }
  return sections.join('\n')
}

/**
 * Read the repository's review rules file (`.dsh/orchestrator-review.md` by
 * default), bounded in size and confined to the repository.
 *
 * The rules are project red lines the reviewer should always apply, so they
 * travel in the static prefix of the review prompt. Anything that resolves
 * outside the repository, is missing, or looks binary is ignored rather than
 * failing the review.
 */
export function readReviewRules(rootDir, relativePath = '.dsh/orchestrator-review.md', maxChars = REVIEW_RULES_MAX_CHARS) {
  if (rootDir === undefined || rootDir === null) return undefined
  if (relativePath === false || typeof relativePath !== 'string' || relativePath.length === 0) return undefined
  try {
    const rootReal = canonicalRealpath(rootDir)
    const fileReal = canonicalRealpath(resolve(rootReal, relativePath))
    if (!isInsideRelative(relative(rootReal, fileReal))) return undefined
    const stats = statSync(fileReal)
    if (!stats.isFile() || stats.size === 0) return undefined
    const text = readFileSync(fileReal, 'utf8')
    if (text.slice(0, 4096).includes('\u0000')) return undefined
    const trimmed = text.trim()
    if (trimmed.length === 0) return undefined
    return clip(trimmed, maxChars)
  } catch {
    return undefined
  }
}

/** Parse `path` or `path:start-end` into `{ path, start?, end? }`. */
export function parseContextSpec(raw) {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value.length === 0) return undefined
  const ranged = /^(.*):(\d+)-(\d+)$/.exec(value)
  if (ranged === null) return { path: value }
  const start = Number(ranged[2])
  const end = Number(ranged[3])
  if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end < start) return undefined
  return { path: ranged[1], start, end }
}

/** Ask Git whether a normalized repository-relative path is ignored. */
function isGitIgnored(rootReal, relPath) {
  try {
    execFileSync('git', ['-c', 'core.quotepath=false', 'check-ignore', '--quiet', '--', relPath], {
      cwd: rootReal,
      stdio: 'ignore',
      timeout: 5000,
    })
    return true
  } catch {
    return false
  }
}

/**
 * Read only the requested files (`contextFiles`) as numbered-line excerpts.
 *
 * A reviewer without filesystem tools cannot judge a cross-file contract from
 * a three-line hunk, so the Executor may attach a bounded, read-only excerpt.
 * Paths are realpath-checked against the repository root, binary/ignored files
 * are skipped, and the whole block shares one character budget.
 */
export function readContextExcerpts(rootDir, specs, charBudget = CONTEXT_EXCERPT_MAX_CHARS, options = {}) {
  if (rootDir === undefined || rootDir === null || charBudget <= 0) return undefined
  if (!Array.isArray(specs) || specs.length === 0) return undefined
  const protect = options.redactSecrets !== false
  const blocks = []
  const included = []
  const skipped = []
  let used = 0
  for (const raw of specs.slice(0, CONTEXT_EXCERPT_MAX_FILES)) {
    const spec = parseContextSpec(raw)
    if (spec === undefined) {
      skipped.push(`${String(raw)} (invalid spec)`)
      continue
    }
    if (BINARY_FILE_RE.test(spec.path) || UNTRACKED_NOISE_RE.test(spec.path)) {
      skipped.push(`${spec.path} (binary or ignored path)`)
      continue
    }
    if (protect && isSensitivePath(spec.path, options.sensitivePaths)) {
      skipped.push(`${spec.path} (sensitive path, withheld)`)
      continue
    }
    let lines
    try {
      const rootReal = canonicalRealpath(rootDir)
      const fileReal = canonicalRealpath(resolve(rootReal, spec.path))
      const rel = relative(rootReal, fileReal)
      if (!isInsideRelative(rel)) {
        skipped.push(`${spec.path} (outside the repository)`)
        continue
      }
      // The raw path may look harmless while a symlink resolves into `.git` or
      // `node_modules`; re-check the real location before reading it. The noise
      // regex is written with `/`, so normalize a Windows `path.relative()`.
      const normalizedRel = rel.replace(/\\/g, '/')
      if (BINARY_FILE_RE.test(normalizedRel) || UNTRACKED_NOISE_RE.test(normalizedRel)) {
        skipped.push(`${spec.path} (binary or ignored path)`)
        continue
      }
      if (protect && isSensitivePath(normalizedRel, options.sensitivePaths)) {
        skipped.push(`${spec.path} (sensitive path, withheld)`)
        continue
      }
      if (protect && options.checkIgnored !== false && isGitIgnored(rootReal, normalizedRel)) {
        skipped.push(`${spec.path} (git-ignored, withheld)`)
        continue
      }
      const stats = statSync(fileReal)
      if (!stats.isFile() || stats.size === 0) {
        skipped.push(`${spec.path} (not a readable file)`)
        continue
      }
      const text = readFileSync(fileReal, 'utf8')
      if (text.slice(0, 4096).includes('\u0000')) {
        skipped.push(`${spec.path} (binary)`)
        continue
      }
      lines = text.split(/\r?\n/)
    } catch {
      skipped.push(`${spec.path} (not found)`)
      continue
    }
    const start = spec.start ?? 1
    if (start > lines.length) {
      skipped.push(`${spec.path} (line range beyond the file)`)
      continue
    }
    const end = Math.min(spec.end ?? lines.length, lines.length, start + CONTEXT_EXCERPT_MAX_LINES - 1)
    const header = `--- ${spec.path}${spec.start === undefined ? '' : `:${start}-${end}`}`
    const remaining = charBudget - used
    if (remaining < header.length + 80) {
      skipped.push(`${spec.path} (no budget left)`)
      break
    }
    const body = []
    let bodyUsed = 0
    for (let index = start; index <= end; index += 1) {
      const line = `${index}: ${lines[index - 1] ?? ''}`
      if (bodyUsed + line.length + 1 > remaining - header.length - 1) break
      body.push(line)
      bodyUsed += line.length + 1
    }
    if (body.length === 0) {
      skipped.push(`${spec.path} (no budget left)`)
      continue
    }
    blocks.push(`${header}\n${body.join('\n')}`)
    used += header.length + 1 + bodyUsed + 1
    included.push({ path: spec.path, start, end: start + body.length - 1 })
    if (used >= charBudget) break
  }
  if (blocks.length === 0 && skipped.length === 0) return undefined
  const notes = skipped.length === 0 ? '' : `\n…[not attached: ${clip(skipped.join(', '), 400)}]`
  return {
    text: `${blocks.join('\n')}${notes}`,
    included,
    skipped,
  }
}
