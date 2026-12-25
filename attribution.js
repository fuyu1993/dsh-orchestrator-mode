/*
 * Orchestrator mode — file-level attribution for subagent/workflow calls.
 *
 * A subagent call runs far from the Executor loop; sampling a lightweight
 * file-signature map before and after the tool execution lets the review say
 * which files that subagent touched without trusting its own report. Only
 * relative paths and content hashes are kept in memory; file contents never
 * enter the ledger.
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { UNTRACKED_NOISE_RE } from './evidence.js'

export const ATTRIBUTION_MAX_FILES = 2000
export const ATTRIBUTION_HASH_MAX_BYTES = 256 * 1024
export const ATTRIBUTION_PATH_LIMIT = 200
const TASK_MAX_CHARS = 160

function shortText(value, max = TASK_MAX_CHARS) {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return undefined
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function parseArgs(raw) {
  let parsed = raw
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return undefined
    }
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
}

/** True for the DSH subagent/workflow tool family (including fork/control variants). */
export function isAttributionTool(name) {
  const value = String(name ?? '').toLowerCase()
  return value.includes('subagent') || value.includes('workflow')
}

/** Stable identity and short human-readable task for one subagent/workflow call. */
export function describeSubagentCall(execution, index = 0) {
  const args = parseArgs(execution?.arguments ?? execution?.args) ?? {}
  const idCandidate = args.subagentId ?? args.subagent_id ?? args.agentId ?? args.agent_id
    ?? args.id ?? args.task_id ?? args.name ?? execution?.callId ?? execution?.id
  const subagentId = typeof idCandidate === 'string' && idCandidate.trim().length > 0
    ? idCandidate.trim().slice(0, 80)
    : `subagent-${index + 1}`
  const task = shortText(args.description ?? args.task ?? args.prompt ?? args.message
    ?? args.instructions ?? args.name ?? 'subagent task')
  return {
    subagentId,
    ...(task === undefined ? {} : { task }),
    ...(typeof execution?.name === 'string' ? { tool: execution.name } : {}),
  }
}

/**
 * Lightweight file-signature map: relative path -> content hash for small text
 * files, or size+mtime for large/binary files. Failures return ok:false so a
 * caller never mistakes an unreadable tree for "nothing changed".
 */
export function captureFileSignatures(cwd, { maxFiles = ATTRIBUTION_MAX_FILES, maxHashBytes = ATTRIBUTION_HASH_MAX_BYTES } = {}) {
  const files = new Map()
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, files }
  let count = 0
  let failed = false
  const walk = (dir) => {
    if (failed) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      failed = true
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (failed) return
      const full = join(dir, entry.name)
      const rel = relative(cwd, full).replace(/\\/g, '/')
      if (rel.length === 0 || rel.startsWith('..')) continue
      if (UNTRACKED_NOISE_RE.test(rel)) continue
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      count += 1
      if (count > maxFiles) {
        failed = true
        return
      }
      try {
        const stats = statSync(full)
        if (!stats.isFile()) continue
        let signature = `${stats.size}:${Math.trunc(stats.mtimeMs)}`
        if (stats.size <= maxHashBytes) {
          const buffer = readFileSync(full)
          signature = `${stats.size}:${createHash('sha256').update(buffer).digest('hex')}`
        }
        files.set(rel, signature)
      } catch {
        // A file disappearing during the scan is simply absent from this snapshot.
      }
    }
  }
  walk(resolve(cwd))
  return { ok: !failed, files }
}

/** Paths added, removed or changed between two signature snapshots. */
export function diffFileSignatures(before, after) {
  if (before?.ok !== true || after?.ok !== true) return []
  const paths = new Set([...before.files.keys(), ...after.files.keys()])
  const changed = []
  for (const path of paths) {
    if (before.files.get(path) !== after.files.get(path)) changed.push(path)
  }
  return changed.sort()
}

/** Append one call's paths to the in-memory attribution ledger (bounded). */
export function mergeAttribution(ledger, entry) {
  const list = Array.isArray(ledger) ? ledger.map(item => ({ ...item, paths: [...(item?.paths ?? [])] })) : []
  const paths = [...new Set((Array.isArray(entry?.paths) ? entry.paths : []).filter(path => typeof path === 'string'))]
  if (paths.length === 0) return list
  const existing = list.find(item => item.subagentId === entry.subagentId && (item.tool ?? '') === (entry.tool ?? ''))
  if (existing !== undefined) {
    existing.paths = [...new Set([...existing.paths, ...paths])].slice(-ATTRIBUTION_PATH_LIMIT)
    if (existing.task === undefined && entry.task !== undefined) existing.task = entry.task
    return list
  }
  list.push({
    ...(typeof entry.subagentId === 'string' ? { subagentId: entry.subagentId } : {}),
    ...(typeof entry.task === 'string' && entry.task.length > 0 ? { task: entry.task } : {}),
    ...(typeof entry.tool === 'string' ? { tool: entry.tool } : {}),
    paths: paths.slice(-ATTRIBUTION_PATH_LIMIT),
    at: Date.now(),
  })
  return list.slice(-12)
}

/**
 * Render the `[change attribution]` evidence block. Paths without a matching
 * subagent attribution are explicitly labelled as Executor changes.
 */
export function formatAttributionSection(attributions, changedPaths, { maxPaths = 60 } = {}) {
  const owners = new Map()
  for (const entry of Array.isArray(attributions) ? attributions : []) {
    if (entry === null || typeof entry !== 'object') continue
    for (const path of Array.isArray(entry.paths) ? entry.paths : []) {
      if (typeof path === 'string' && path.length > 0 && !owners.has(path)) owners.set(path, entry)
    }
  }
  const paths = [...new Set((Array.isArray(changedPaths) ? changedPaths : []).filter(path => typeof path === 'string'))].sort()
  const visible = paths.length > 0 ? paths : [...owners.keys()].sort()
  if (visible.length === 0) return ''
  const lines = ['[change attribution]', 'Files → source (Executor or the subagent/workflow call that touched them):']
  for (const path of visible.slice(0, maxPaths)) {
    const owner = owners.get(path)
    if (owner === undefined) {
      lines.push(`- ${path} → 执行器`)
    } else {
      const task = typeof owner.task === 'string' && owner.task.length > 0 ? ` — ${owner.task}` : ''
      lines.push(`- ${path} → 子代理 #${owner.subagentId}${task}`)
    }
  }
  if (visible.length > maxPaths) lines.push(`…(+${visible.length - maxPaths} more path(s))`)
  return lines.join('\n')
}
