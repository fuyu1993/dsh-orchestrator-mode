/*
 * Orchestrator mode — path-scoped repository review rules (v0.9.1 #18).
 *
 * Backwards compatible with the single `.dsh/orchestrator-review.md` file (read
 * as one global rule) and adds `.dsh/review-rules/*.md`, where each file may
 * declare `paths:` (glob list) and `priority:` in YAML frontmatter. Only the
 * rules whose globs intersect this round's changed paths are rendered, ordered
 * by priority (descending) then file name, inside the same 4000-character
 * budget as before. The order is fully deterministic, so an unchanged hit set
 * produces byte-identical prompt text from one round to the next.
 *
 * Supported frontmatter subset (no external YAML dependency):
 *   ---
 *   paths:
 *     - web/**
 *     - shared/**
 *   priority: 10
 *   ---
 * plus `paths: [web/**, docs/**]`, and single-line `paths: web/**` (optionally
 * comma separated). Unknown keys are ignored. Any malformed frontmatter makes
 * `parseReviewRuleFile` return `undefined`; `readReviewRuleSet` turns that into
 * an `invalid-rule` warning and skips only that file.
 *
 * @module dsh-orchestrator-mode/review-rules
 */

import { closeSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { pathMatchesAny } from './review-policy.js'

// Same budget as `evidence.REVIEW_RULES_MAX_CHARS` (kept local so this module
// stays importable on its own; the unit test asserts both stay equal).
export const REVIEW_RULES_MAX_CHARS = 4000
export const REVIEW_RULES_MAX_FILES = 64
export const REVIEW_RULES_FILE_MAX_BYTES = 64 * 1024
export const DEFAULT_LEGACY_REVIEW_RULES_PATH = '.dsh/orchestrator-review.md'
export const DEFAULT_REVIEW_RULES_DIR = '.dsh/review-rules'
export const ANONYMOUS_RULE_NAME = '(anonymous)'
export const REVIEW_RULES_TRUNCATION_MARKER = '\n…[review rules truncated to budget]'

const BINARY_SNIFF_BYTES = 4096

// ---------------------------------------------------------------------------
// Frontmatter parsing (YAML subset)
// ---------------------------------------------------------------------------

function stripYamlComment(value) {
  let quote = ''
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (quote !== '') {
      out += char
      if (quote === '"' && char === '\\' && index + 1 < value.length) {
        out += value[index + 1]
        index += 1
        continue
      }
      if (char === quote) {
        if (quote === "'" && value[index + 1] === "'") {
          out += value[index + 1]
          index += 1
          continue
        }
        quote = ''
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      out += char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(value[index - 1]))) break
    out += char
  }
  return out
}

function unquoteScalar(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return { value: trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1'), quoted: true }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return { value: trimmed.slice(1, -1).replace(/''/g, "'"), quoted: true }
  }
  return { value: trimmed, quoted: false }
}

function normalizePattern(raw) {
  let pattern = String(raw ?? '').trim().replace(/\\/g, '/')
  while (pattern.startsWith('./')) pattern = pattern.slice(2)
  return pattern.replace(/^\/+/, '')
}

function splitInlineList(inner) {
  const items = []
  let current = ''
  let quote = ''
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]
    if (quote !== '') {
      if (quote === '"' && char === '\\' && index + 1 < inner.length) {
        current += inner[index + 1]
        index += 1
        continue
      }
      if (char === quote) {
        if (quote === "'" && inner[index + 1] === "'") {
          current += "'"
          index += 1
          continue
        }
        quote = ''
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '[' || char === ']' || char === '{' || char === '}') return undefined
    if (char === ',') {
      items.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  if (quote !== '') return undefined
  items.push(current.trim())
  return items.filter(item => item.length > 0)
}

/** Parse the YAML subset allowed in frontmatter. Returns undefined when invalid. */
function parseFrontmatterBlock(block) {
  const lines = block.split('\n')
  const result = { paths: [], priority: 0 }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue
    if (/^[ \t]/.test(line)) return undefined // stray indentation / nested mapping
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(.*)$/.exec(line)
    if (match === null) return undefined
    const key = match[1]
    const rawValue = stripYamlComment(match[2]).trim()

    if (key === 'paths') {
      if (rawValue.length === 0) {
        // Block sequence, either indented or at column 0 (both valid YAML).
        // Every item of one list must share the same indentation; a nested
        // sequence or a dedented stray item is not part of the supported subset.
        const items = []
        let itemIndent
        while (index + 1 < lines.length) {
          const next = lines[index + 1]
          if (/^[ \t]*(?:#.*)?$/.test(next)) {
            index += 1
            continue
          }
          const itemMatch = /^[ \t]*-[ \t]*(.*)$/.exec(next)
          if (itemMatch === null) break
          const indent = /^[ \t]*/.exec(next)[0].length
          if (itemIndent === undefined) itemIndent = indent
          else if (indent !== itemIndent) break
          const itemRaw = stripYamlComment(itemMatch[1]).trim()
          const itemScalar = unquoteScalar(itemRaw)
          if (!itemScalar.quoted && (itemScalar.value.startsWith('"') || itemScalar.value.startsWith("'"))) return undefined
          const item = itemScalar.value.trim()
          if (item.startsWith('[') || item.startsWith('{')) return undefined
          if (item.length > 0) items.push(normalizePattern(item))
          index += 1
        }
        result.paths = items.filter(item => item.length > 0)
      } else if (rawValue === '[]' || rawValue === '~' || /^null$/i.test(rawValue)) {
        result.paths = []
      } else if (rawValue.startsWith('[')) {
        if (!rawValue.endsWith(']')) return undefined
        const items = splitInlineList(rawValue.slice(1, -1))
        if (items === undefined) return undefined
        result.paths = items.map(normalizePattern).filter(item => item.length > 0)
      } else if (rawValue.startsWith('{')) {
        return undefined
      } else {
        const scalar = unquoteScalar(rawValue)
        if (!scalar.quoted && (scalar.value.startsWith('"') || scalar.value.startsWith("'"))) return undefined
        if (!scalar.quoted && scalar.value.startsWith('- ')) return undefined
        const parts = scalar.quoted ? [scalar.value] : scalar.value.split(',')
        result.paths = parts.map(normalizePattern).filter(item => item.length > 0)
      }
    } else if (key === 'priority') {
      if (rawValue.length === 0 || rawValue === '~' || /^null$/i.test(rawValue)) {
        result.priority = 0
      } else {
        const scalar = unquoteScalar(rawValue)
        if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(scalar.value)) return undefined
        const value = Number(scalar.value)
        if (!Number.isFinite(value)) return undefined
        result.priority = value
      }
    } else {
      // Unknown keys are ignored, together with any indented nested block.
      while (index + 1 < lines.length && /^[ \t]+\S/.test(lines[index + 1])) index += 1
    }
  }
  return result
}

function normalizeRuleName(filename) {
  if (typeof filename !== 'string') return ANONYMOUS_RULE_NAME
  let name = filename.trim().replace(/\\/g, '/')
  while (name.startsWith('./')) name = name.slice(2)
  name = name.replace(/^\/+/, '')
  return name.length > 0 ? name : ANONYMOUS_RULE_NAME
}

/**
 * Parse one review-rule file.
 *
 * - `name` is `options.filename` normalized to forward slashes (leading `./`
 *   and `/` removed); `ANONYMOUS_RULE_NAME` when no filename is given. The
 *   filename is only an identifier: it is what gets rendered and sorted on.
 * - No frontmatter: the whole trimmed file is a global rule
 *   (`paths: []`, `priority: 0`). A leading `---` line always means frontmatter;
 *   an unclosed block, a malformed line, an invalid `priority` or a missing
 *   body returns `undefined` (invalid rule). Unknown keys are ignored.
 * - `body` is trimmed and uses `\n` line endings; a leading BOM is stripped.
 *
 * @param {string|Uint8Array} text
 * @param {{filename?: string}} [options]
 * @returns {{name:string, paths:string[], priority:number, body:string}|undefined}
 */
export function parseReviewRuleFile(text, options = {}) {
  let raw
  if (typeof text === 'string') raw = text
  else if (text instanceof Uint8Array) raw = Buffer.from(text).toString('utf8')
  else return undefined
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (normalized.trim().length === 0) return undefined

  const filename = options !== null && typeof options === 'object' ? options.filename : undefined
  const name = normalizeRuleName(filename)
  const lines = normalized.split('\n')
  let paths = []
  let priority = 0
  let body
  if (lines[0].trimEnd() === '---') {
    let closeIndex = -1
    for (let index = 1; index < lines.length; index += 1) {
      const trimmedLine = lines[index].trimEnd()
      if (trimmedLine === '---' || trimmedLine === '...') {
        closeIndex = index
        break
      }
    }
    if (closeIndex < 0) return undefined
    const parsed = parseFrontmatterBlock(lines.slice(1, closeIndex).join('\n'))
    if (parsed === undefined) return undefined
    paths = parsed.paths
    priority = parsed.priority
    body = lines.slice(closeIndex + 1).join('\n').trim()
  } else {
    body = normalized.trim()
  }
  if (body.length === 0) return undefined
  return { name, paths, priority, body }
}

// ---------------------------------------------------------------------------
// Selection and deterministic rendering
// ---------------------------------------------------------------------------

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Return the rules that apply to `changedPaths`: a rule without `paths` (or
 * with an empty list) is global and always applies; a scoped rule applies iff
 * at least one changed path matches at least one of its globs (same `**`/`*`/`?`
 * semantics as `reviewPolicy`, including case-insensitive matching and bare
 * patterns matching a basename at any depth). Input order is preserved.
 *
 * @param {Array<{paths?: string[]}>} rules parsed rules
 * @param {string[]} [changedPaths] repository-relative changed paths
 */
export function selectReviewRules(rules, changedPaths) {
  if (!Array.isArray(rules)) return []
  const paths = Array.isArray(changedPaths)
    ? changedPaths.filter(path => typeof path === 'string' && path.trim().length > 0)
    : []
  const selected = []
  for (const rule of rules) {
    if (rule === null || typeof rule !== 'object') continue
    const globs = Array.isArray(rule.paths)
      ? rule.paths.filter(pattern => typeof pattern === 'string' && pattern.trim().length > 0)
      : []
    if (globs.length === 0) {
      selected.push(rule)
      continue
    }
    let matched = false
    for (const path of paths) {
      if (pathMatchesAny(path, globs)) {
        matched = true
        break
      }
    }
    if (matched) selected.push(rule)
  }
  return selected
}

function sliceWithoutSplittingSurrogate(text, limit) {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  let end = limit
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1 // don't leave half an emoji
  return text.slice(0, end)
}

/**
 * Render selected rules inside `maxChars`.
 *
 * Order: `priority` descending, then `name` ascending, then `body` ascending
 * (so equal-priority rules are independent of input order and stable across
 * rounds). Each rule is rendered as `### <name>\n<body>`, joined by a blank
 * line. Rules are added whole while they fit; the first rule that does not fit
 * is included truncated (its body cut to the remaining budget followed by
 * `REVIEW_RULES_TRUNCATION_MARKER`) when at least one body character still fits,
 * and lower-priority rules are omitted. When that rule cannot be included even
 * partially, the marker follows the last included rule if the budget still has
 * room for it. `text.length` never exceeds `maxChars`.
 *
 * Returns `{ text, files, omitted, truncated }`:
 * - `files`: names that appear in `text` (including a truncated last rule), in
 *   output order;
 * - `omitted`: names of rules not represented in `text` at all;
 * - `truncated`: whether anything was cut or omitted.
 *
 * @param {Array<{name?: string, body?: string, priority?: number}>} selectedRules
 * @param {number} [maxChars]
 */
export function renderReviewRules(selectedRules, maxChars = REVIEW_RULES_MAX_CHARS) {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : REVIEW_RULES_MAX_CHARS
  const rules = []
  if (Array.isArray(selectedRules)) {
    for (const rule of selectedRules) {
      if (rule === null || typeof rule !== 'object') continue
      const body = typeof rule.body === 'string' ? rule.body.replace(/\r\n?/g, '\n').trim() : ''
      if (body.length === 0) continue
      rules.push({
        name: typeof rule.name === 'string' && rule.name.trim().length > 0 ? rule.name.trim() : ANONYMOUS_RULE_NAME,
        priority: Number.isFinite(rule.priority) ? rule.priority : 0,
        body,
      })
    }
  }
  rules.sort((a, b) => (b.priority - a.priority) || compareStrings(a.name, b.name) || compareStrings(a.body, b.body))

  const files = []
  const omitted = []
  let text = ''
  let truncated = false
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    const separator = text.length > 0 ? '\n\n' : ''
    const header = `### ${rule.name}\n`
    const block = `${header}${rule.body}`
    const remaining = limit - text.length - separator.length
    if (remaining >= block.length) {
      text += `${separator}${block}`
      files.push(rule.name)
      continue
    }
    let firstOmitted = index
    const tail = REVIEW_RULES_TRUNCATION_MARKER
    if (remaining >= header.length + tail.length + 1) {
      const room = remaining - header.length - tail.length
      text += `${separator}${header}${sliceWithoutSplittingSurrogate(rule.body, room)}${tail}`
      files.push(rule.name)
      firstOmitted = index + 1
    } else if (text.length > 0 && limit - text.length >= tail.length) {
      // Nothing more fits, but there is room to say that rules were dropped.
      text += tail
    }
    for (let rest = firstOmitted; rest < rules.length; rest += 1) omitted.push(rules[rest].name)
    truncated = true
    break
  }
  return { text, files, omitted, truncated }
}

// ---------------------------------------------------------------------------
// Filesystem helper: legacy file + `.dsh/review-rules/*.md`
// ---------------------------------------------------------------------------

// Same canonicalization policy as evidence.js: `realpathSync.native` returns
// the on-disk spelling on case-insensitive filesystems, so boundary checks
// compare both sides consistently.
function canonicalRealpath(path) {
  return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path)
}

// Equivalent of `evidence.isInsideRelative` (not exported from there).
function isInsideRelative(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')
}

function isMissingError(error) {
  return error !== null && typeof error === 'object' && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** Display name relative to the repository root (forward slashes). */
function displayNameFor(rootReal, candidate) {
  const relLogical = relative(rootReal, candidate)
  if (isInsideRelative(relLogical)) return relLogical.replace(/\\/g, '/')
  // The caller may have resolved the path through a symlinked workspace (for
  // example macOS `/var` -> `/private/var`): canonicalize before giving up.
  try {
    const relReal = relative(rootReal, canonicalRealpath(candidate))
    if (isInsideRelative(relReal)) return relReal.replace(/\\/g, '/')
  } catch {}
  return basename(candidate) || String(candidate)
}

/**
 * Read at most `maxFileBytes + 1` bytes (so a file that grew after `stat` can
 * never be loaded whole). Returns `{ text }`, `{ empty: true }` or `{ reason }`
 * (never throws).
 */
function readBoundedText(fileReal, maxFileBytes) {
  let fd
  try {
    fd = openSync(fileReal, 'r')
    const buffer = Buffer.alloc(maxFileBytes + 1)
    let total = 0
    while (total < buffer.length) {
      let count
      try {
        count = readSync(fd, buffer, total, buffer.length - total, null)
      } catch {
        return { reason: 'unreadable' }
      }
      if (count <= 0) break
      total += count
    }
    if (total > maxFileBytes) return { reason: 'too-large' }
    if (total === 0) return { empty: true }
    const bytes = buffer.subarray(0, total)
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { reason: 'binary' }
    return { text: bytes.toString('utf8') }
  } catch (error) {
    if (isMissingError(error)) return { empty: true } // vanished between stat and open
    return { reason: 'unreadable' }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

function emptyRuleSet() {
  return { text: '', files: [], omitted: [], truncated: false, warnings: [], effective: [] }
}

/**
 * Read the repository's review rules and render the ones effective for
 * `changedPaths`.
 *
 * Sources, in this order:
 * 1. the legacy single file (`legacyPath`, default `.dsh/orchestrator-review.md`):
 *    when it exists and is non-empty its full trimmed text becomes one global
 *    rule named after the path (frontmatter is NOT parsed there — a legacy file
 *    is always global, exactly like before);
 * 2. direct `*.md` files inside `rulesDir` (default `.dsh/review-rules`), sorted
 *    by file name. No recursion, symlink entries are skipped (`symlink`
 *    warning), every candidate must resolve inside the repository root via
 *    `realpath`, and each file is capped at `maxFileBytes` (default 64 KiB)
 *    with at most `maxFiles` (default 64) regular `.md` files considered.
 *
 * Nothing here throws: missing directories are silent; unreadable, binary,
 * oversized, escaping or invalid rule files are skipped with a warning
 * `{ file, reason }` where reason is one of `unreadable`, `binary`,
 * `too-large`, `outside-root`, `symlink`, `invalid-rule`, `not-a-file`,
 * `not-a-directory`, `too-many-files`.
 *
 * Returns `{ text, files, omitted, truncated, warnings, effective }`:
 * - `text` / `files` / `omitted` / `truncated` semantics are those of
 *   `renderReviewRules` (`files` = names present in `text`);
 * - `effective`: every rule that matched `changedPaths`, in render order
 *   (`files` followed by `omitted`);
 * - `warnings`: `{ file, reason }[]`, deterministic order (legacy first, then
 *   directory entries sorted by name).
 * No rule at all yields `{ text: '', files: [], omitted: [], truncated: false,
 * warnings: [], effective: [] }`.
 *
 * @param {string} rootDir repository root
 * @param {object} [options]
 * @param {string|false} [options.legacyPath]
 * @param {string|false} [options.rulesDir]
 * @param {string[]} [options.changedPaths]
 * @param {number} [options.maxChars]
 * @param {number} [options.maxFiles]
 * @param {number} [options.maxFileBytes]
 */
export function readReviewRuleSet(rootDir, options = {}) {
  const out = emptyRuleSet()
  try {
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0) return out
    const config = options !== null && typeof options === 'object' ? options : {}
    const legacyPath = config.legacyPath === undefined ? DEFAULT_LEGACY_REVIEW_RULES_PATH : config.legacyPath
    const rulesDir = config.rulesDir === undefined ? DEFAULT_REVIEW_RULES_DIR : config.rulesDir
    const changedPaths = Array.isArray(config.changedPaths)
      ? config.changedPaths.filter(path => typeof path === 'string' && path.trim().length > 0)
      : []
    const maxChars = config.maxChars === undefined ? REVIEW_RULES_MAX_CHARS : config.maxChars
    const maxFiles = Number.isInteger(config.maxFiles) && config.maxFiles >= 0
      ? config.maxFiles
      : REVIEW_RULES_MAX_FILES
    const maxFileBytes = Number.isInteger(config.maxFileBytes) && config.maxFileBytes > 0
      ? config.maxFileBytes
      : REVIEW_RULES_FILE_MAX_BYTES

    let rootReal
    try {
      rootReal = canonicalRealpath(resolve(rootDir))
      if (!statSync(rootReal).isDirectory()) return out
    } catch {
      return out
    }

    const rules = []
    const warnings = []

    // --- 1. Legacy single file: always one global rule, raw text. -----------
    if (typeof legacyPath === 'string' && legacyPath.trim().length > 0) {
      const candidate = isAbsolute(legacyPath) ? legacyPath : resolve(rootReal, legacyPath)
      const display = displayNameFor(rootReal, candidate)
      let exists = true
      try {
        lstatSync(candidate)
      } catch (error) {
        exists = false
        if (!isMissingError(error)) warnings.push({ file: display, reason: 'unreadable' })
      }
      if (exists) {
        let real
        try {
          real = canonicalRealpath(candidate)
        } catch {
          real = undefined
          warnings.push({ file: display, reason: 'unreadable' })
        }
        if (real !== undefined) {
          if (!isInsideRelative(relative(rootReal, real))) {
            warnings.push({ file: display, reason: 'outside-root' })
          } else {
            let stats
            try {
              stats = statSync(real)
            } catch {
              stats = undefined
              warnings.push({ file: display, reason: 'unreadable' })
            }
            if (stats !== undefined) {
              if (!stats.isFile()) {
                warnings.push({ file: display, reason: 'not-a-file' })
              } else {
                const read = readBoundedText(real, maxFileBytes)
                if (read.reason !== undefined) {
                  warnings.push({ file: display, reason: read.reason })
                } else if (read.empty !== true) {
                  const text = read.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
                  if (text.length > 0) rules.push({ name: display, paths: [], priority: 0, body: text })
                }
              }
            }
          }
        }
      }
    }

    // --- 2. `.dsh/review-rules/*.md`: direct regular files only. ------------
    if (typeof rulesDir === 'string' && rulesDir.trim().length > 0) {
      const dirCandidate = isAbsolute(rulesDir) ? rulesDir : resolve(rootReal, rulesDir)
      const dirDisplay = displayNameFor(rootReal, dirCandidate)
      let dirExists = true
      try {
        lstatSync(dirCandidate)
      } catch (error) {
        dirExists = false
        if (!isMissingError(error)) warnings.push({ file: dirDisplay, reason: 'unreadable' })
      }
      if (dirExists) {
        let dirReal
        try {
          dirReal = canonicalRealpath(dirCandidate)
        } catch {
          dirReal = undefined
          warnings.push({ file: dirDisplay, reason: 'unreadable' })
        }
        if (dirReal !== undefined) {
          if (!isInsideRelative(relative(rootReal, dirReal))) {
            warnings.push({ file: dirDisplay, reason: 'outside-root' })
          } else {
            let dirStats
            try {
              dirStats = statSync(dirReal)
            } catch {
              dirStats = undefined
              warnings.push({ file: dirDisplay, reason: 'unreadable' })
            }
            if (dirStats !== undefined) {
              if (!dirStats.isDirectory()) {
                warnings.push({ file: dirDisplay, reason: 'not-a-directory' })
              } else {
                let entries
                try {
                  entries = readdirSync(dirReal, { withFileTypes: true })
                } catch {
                  entries = undefined
                  warnings.push({ file: dirDisplay, reason: 'unreadable' })
                }
                if (entries !== undefined) {
                  entries.sort((a, b) => compareStrings(a.name, b.name))
                  let considered = 0
                  let tooMany = false
                  for (const entry of entries) {
                    if (typeof entry.name !== 'string' || !/\.md$/i.test(entry.name)) continue
                    const entryPath = join(dirReal, entry.name)
                    const display = displayNameFor(rootReal, entryPath)
                    let entryLstat
                    try {
                      entryLstat = lstatSync(entryPath)
                    } catch {
                      warnings.push({ file: display, reason: 'unreadable' })
                      continue
                    }
                    if (entryLstat.isSymbolicLink()) {
                      warnings.push({ file: display, reason: 'symlink' })
                      continue
                    }
                    if (!entryLstat.isFile()) continue // directories (no recursion), sockets, ...
                    if (considered >= maxFiles) {
                      if (!tooMany) {
                        warnings.push({ file: dirDisplay, reason: 'too-many-files' })
                        tooMany = true
                      }
                      break
                    }
                    considered += 1
                    let entryReal
                    try {
                      entryReal = canonicalRealpath(entryPath)
                    } catch {
                      warnings.push({ file: display, reason: 'unreadable' })
                      continue
                    }
                    if (!isInsideRelative(relative(rootReal, entryReal))) {
                      warnings.push({ file: display, reason: 'outside-root' })
                      continue
                    }
                    let entryStats
                    try {
                      entryStats = statSync(entryReal)
                    } catch {
                      warnings.push({ file: display, reason: 'unreadable' })
                      continue
                    }
                    if (!entryStats.isFile()) continue
                    const read = readBoundedText(entryReal, maxFileBytes)
                    if (read.reason !== undefined) {
                      warnings.push({ file: display, reason: read.reason })
                      continue
                    }
                    if (read.empty === true || read.text.trim().length === 0) continue
                    const rule = parseReviewRuleFile(read.text, { filename: display })
                    if (rule === undefined) {
                      warnings.push({ file: display, reason: 'invalid-rule' })
                      continue
                    }
                    rules.push(rule)
                  }
                }
              }
            }
          }
        }
      }
    }

    const selected = selectReviewRules(rules, changedPaths)
    const rendered = renderReviewRules(selected, maxChars)
    return {
      text: rendered.text,
      files: rendered.files,
      omitted: rendered.omitted,
      truncated: rendered.truncated,
      warnings,
      effective: [...rendered.files, ...rendered.omitted],
    }
  } catch {
    return out
  }
}
