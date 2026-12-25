/*
 * Orchestrator mode — risk-graded review policy.
 *
 * Pure helpers deciding whether a review round is trivial (docs-only / tiny
 * diff), high-risk (sensitive path changed) or standard. The runtime uses the
 * returned effort/full-diff/budget hints; the helpers stay dependency-free so
 * they can be unit-tested and reused by the settings route.
 *
 * @module dsh-orchestrator-mode/review-policy
 */

export const DEFAULT_REVIEW_POLICY = Object.freeze({
  // How a trivial change is reviewed: 'light' (low reasoning effort) or 'skip'.
  trivial: 'light',
  docsPaths: Object.freeze(['**/*.md', 'docs/**']),
  trivialLines: 10,
  riskPaths: Object.freeze([
    '**/migrations/**',
    '**/auth/**',
    '.github/workflows/**',
    '**/*.sql',
    'Dockerfile',
  ]),
})

const GLOB_CACHE = new Map()

function normalizePath(path) {
  return String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function globToRegExp(pattern) {
  const normalized = normalizePath(pattern)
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

/** Match a repository-relative path against a glob (`**`, `*`, `?`). */
export function pathMatchesGlob(path, pattern) {
  const normalized = normalizePath(path)
  if (normalized.length === 0 || typeof pattern !== 'string' || pattern.trim().length === 0) return false
  let compiled = GLOB_CACHE.get(pattern)
  if (compiled === undefined) {
    const trimmed = pattern.trim().replace(/\\/g, '/')
    compiled = globToRegExp(trimmed.includes('/') ? trimmed : `**/${trimmed}`)
    GLOB_CACHE.set(pattern, compiled)
  }
  return compiled.test(normalized)
}

/** Whether any changed path matches any of the glob patterns. */
export function pathMatchesAny(path, patterns) {
  if (!Array.isArray(patterns)) return false
  for (const pattern of patterns) if (pathMatchesGlob(path, pattern)) return true
  return false
}

function normalizePatternList(value) {
  if (!Array.isArray(value)) return undefined
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) return undefined
    out.push(item.trim().replace(/\\/g, '/'))
  }
  return out
}

/**
 * Validate and normalize a user-supplied `reviewPolicy` object. Returns
 * `undefined` for a non-object/invalid field and a (possibly partial) object
 * for valid input. Missing fields inherit DEFAULT_REVIEW_POLICY.
 */
export function normalizeReviewPolicy(raw) {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const key of Object.keys(raw)) {
    if (!['trivial', 'docsPaths', 'trivialLines', 'riskPaths'].includes(key)) return undefined
  }
  if (raw.trivial !== undefined) {
    if (raw.trivial !== 'light' && raw.trivial !== 'skip') return undefined
    out.trivial = raw.trivial
  }
  if (raw.docsPaths !== undefined) {
    const paths = normalizePatternList(raw.docsPaths)
    if (paths === undefined) return undefined
    out.docsPaths = paths
  }
  if (raw.riskPaths !== undefined) {
    const paths = normalizePatternList(raw.riskPaths)
    if (paths === undefined) return undefined
    out.riskPaths = paths
  }
  if (raw.trivialLines !== undefined) {
    if (!Number.isInteger(raw.trivialLines) || raw.trivialLines < 0) return undefined
    out.trivialLines = raw.trivialLines
  }
  return out
}

/** Merge a partial policy over the defaults. `false` disables the policy. */
export function resolveReviewPolicy(raw) {
  if (raw === false) return false
  const normalized = normalizeReviewPolicy(raw)
  if (normalized === undefined) return { ...DEFAULT_REVIEW_POLICY }
  return { ...DEFAULT_REVIEW_POLICY, ...normalized }
}

/**
 * Classify one review round.
 *
 * @param {object} options
 * @param {string[]} [options.changedPaths] repository-relative changed paths
 * @param {number} [options.changedLines] added + removed line count
 * @param {object|false} [options.reviewPolicy]
 * @returns {{tier:'trivial'|'standard'|'high-risk', action:'skip'|'light'|'standard'|'high', label:string,
 *   reviewEffort:'low'|'high'|undefined, fullDiff:boolean, budgetMultiplier:number, reason:string}}
 */
export function evaluateReviewPolicy({ changedPaths = [], changedLines, reviewPolicy } = {}) {
  const policy = resolveReviewPolicy(reviewPolicy)
  if (policy === false) {
    return {
      tier: 'standard',
      action: 'standard',
      label: 'standard',
      reviewEffort: undefined,
      fullDiff: false,
      budgetMultiplier: 1,
      reason: 'reviewPolicy disabled',
    }
  }
  const paths = [...new Set((Array.isArray(changedPaths) ? changedPaths : []).map(normalizePath).filter(Boolean))]
  if (paths.length === 0) {
    return {
      tier: 'standard',
      action: 'standard',
      label: 'standard',
      reviewEffort: undefined,
      fullDiff: false,
      budgetMultiplier: 1,
      reason: 'no changed paths reported',
    }
  }
  if (paths.some(path => pathMatchesAny(path, policy.riskPaths))) {
    return {
      tier: 'high-risk',
      action: 'high',
      label: 'high-risk',
      reviewEffort: 'high',
      fullDiff: true,
      budgetMultiplier: 1.5,
      reason: 'risk path changed',
    }
  }
  const docsOnly = paths.every(path => pathMatchesAny(path, policy.docsPaths))
  const lines = Number.isFinite(changedLines) && changedLines >= 0 ? changedLines : undefined
  const tiny = !docsOnly && lines !== undefined && lines < policy.trivialLines
  if (docsOnly || tiny) {
    const action = policy.trivial === 'skip' ? 'skip' : 'light'
    return {
      tier: 'trivial',
      action,
      label: `trivial · ${action}`,
      reviewEffort: action === 'light' ? 'low' : undefined,
      fullDiff: false,
      budgetMultiplier: 1,
      reason: docsOnly ? 'docs-only change' : `${lines} changed lines below ${policy.trivialLines}`,
    }
  }
  return {
    tier: 'standard',
    action: 'standard',
    label: 'standard',
    reviewEffort: undefined,
    fullDiff: false,
    budgetMultiplier: 1,
    reason: 'ordinary change',
  }
}
