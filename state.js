/*
 * Orchestrator mode — shared durable preferences, live status, and usage ledger.
 *
 * Both the Host UI routes (`ui.js`) and the preset-scoped runtime (`index.js`)
 * read and write the exact same preference file (`$DSH_HOME/orchestrator-mode.json`)
 * and share in-memory live-status / usage registries via `Symbol.for`.
 *
 * Scope semantics:
 *   - Home / blank session (before conversation): edits write the global default.
 *   - Active conversation: edits default to that session (`sessions[sessionId]`),
 *     for example via the "Orchestrator" row in the model menu, with an option
 *     to also promote the choice to the global default.
 *   - `selection: null` explicitly means "None / Orchestrator disabled",
 *     whereas `undefined` means "not chosen yet".
 *
 * @module dsh-orchestrator-mode/state
 */

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeReviewPolicy } from './review-policy.js'
import { normalizePricing } from './pricing.js'
import { normalizeBudgetAction } from './budget.js'
import { normalizePlanPolicy, DEFAULT_PLAN_POLICY } from './plan-policy.js'
import { normalizeSecondaryReviewer } from './secondary-review.js'
import { normalizeReviewHook } from './review-hook.js'
import {
  CURRENT_SCHEMA_VERSION,
  FUTURE_STORE_FIELDS,
  MIGRATIONS,
  migrateStore,
  schemaVersionOf,
} from './state-migrations.js'

export { CURRENT_SCHEMA_VERSION, MIGRATIONS, migrateStore }

export const DEFAULT_REQUIRE_REVIEW = true
export const DEFAULT_AUTO_STALL_INTERVENTION = true
// Per-call Orchestrator timeout. Shared so the host route can tell the browser
// what the interrupt hint should say instead of hard-coding "5 minutes".
export const DEFAULT_TIMEOUT_SECONDS = 300
const MAX_PERSISTED_SESSIONS = 200

export function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

export function preferenceFilePath() {
  return join(dshHome(), 'orchestrator-mode.json')
}

// `mtimeMs` alone can repeat: two atomic renames inside the same millisecond
// leave the newer file with the same stamp as the one the cache holds, and every
// reader then serves a stale document until something else touches the path.
// Size and inode make an accidental collision effectively impossible, and the
// inode also distinguishes "replaced by a rename" from "rewritten in place".
export function preferenceStamp() {
  try {
    const stats = statSync(preferenceFilePath())
    return `${stats.mtimeMs}:${stats.size}:${stats.ino}`
  } catch {
    return ''
  }
}

export function normalizeSelection(raw) {
  if (raw === null) return null
  if (typeof raw !== 'object' || raw === undefined) return undefined
  if (typeof raw.provider !== 'string' || raw.provider.length === 0) return undefined
  if (typeof raw.model !== 'string' || raw.model.length === 0) return undefined
  return {
    provider: raw.provider,
    model: raw.model,
    ...(typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.length > 0
      ? { reasoningEffort: raw.reasoningEffort }
      : {}),
  }
}

export function normalizeBoolean(value) {
  return typeof value === 'boolean' ? value : undefined
}

/** Orchestrator call roles that may carry their own reasoning effort. */
export const ORCH_ROLE_IDS = ['plan', 'decide', 'stall', 'review']

// Runtime knobs the user may override without editing `cordis.patch.yml`.
export const MAX_PROFILES = 20
export const ADVANCED_BOUNDS = {
  maxReviewRounds: { min: 1, max: 10 },
  maxCallsPerTask: { min: 1, max: 200 },
  diffMaxChars: { min: 2_000, max: 200_000 },
  timeoutSeconds: { min: 10, max: 3_600 },
  maxTokensPerTask: { min: 1, max: 100_000_000 },
  // Cost limits are decimals in the configured currency; 0 is an active limit.
  maxCostPerTask: { min: 0, max: 1_000_000_000, decimal: true },
}

function clampInteger(value, bounds) {
  if (!Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  if (rounded < bounds.min || rounded > bounds.max) return undefined
  return rounded
}

function clampNumber(value, bounds) {
  if (!Number.isFinite(value)) return undefined
  if (value < bounds.min || value > bounds.max) return undefined
  return value
}

/**
 * Validate a runtime-override patch. Only known keys survive; an out-of-range
 * or wrong-typed value is dropped instead of silently clamped, so a typo cannot
 * quietly change the review cadence.
 */
export function normalizeAdvanced(raw) {
  if (raw === null) return null
  if (typeof raw !== 'object' || raw === undefined || Array.isArray(raw)) return undefined
  const out = {}
  for (const [key, bounds] of Object.entries(ADVANCED_BOUNDS)) {
    if (raw[key] === undefined) continue
    if (raw[key] === null) {
      out[key] = null
      continue
    }
    const value = bounds.decimal === true ? clampNumber(raw[key], bounds) : clampInteger(raw[key], bounds)
    if (value !== undefined) out[key] = value
  }
  if (raw.reviewThread !== undefined) {
    if (raw.reviewThread === null) out.reviewThread = null
    else if (raw.reviewThread === 'auto' || raw.reviewThread === 'always' || raw.reviewThread === 'off') {
      out.reviewThread = raw.reviewThread
    }
  }
  if (raw.incrementalReview !== undefined) {
    if (raw.incrementalReview === null) out.incrementalReview = null
    else if (typeof raw.incrementalReview === 'boolean') out.incrementalReview = raw.incrementalReview
  }
  if (raw.reviewPolicy !== undefined) {
    if (raw.reviewPolicy === null) out.reviewPolicy = null
    else if (raw.reviewPolicy === false) out.reviewPolicy = false
    else {
      const policy = normalizeReviewPolicy(raw.reviewPolicy)
      if (policy !== undefined) out.reviewPolicy = policy
    }
  }
  if (raw.budgetAction !== undefined) {
    if (raw.budgetAction === null) out.budgetAction = null
    else {
      const action = normalizeBudgetAction(raw.budgetAction)
      if (action !== undefined) out.budgetAction = action
    }
  }
  return out
}

/** One saved model pairing. Invalid entries are dropped rather than repaired. */
function normalizeProfileEntry(raw, index) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : ''
  const orchestrator = raw.orchestrator === null ? null : normalizeSelection(raw.orchestrator)
  const executor = raw.executor === null ? null : normalizeSelection(raw.executor)
  if (name.length === 0 || (orchestrator === undefined && executor === undefined)) return undefined
  const roleEfforts = normalizeRoleEfforts(raw.roleEfforts)
  const requireReview = normalizeBoolean(raw.requireReview)
  const autoStallIntervention = normalizeBoolean(raw.autoStallIntervention)
  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `profile-${index}`,
    name,
    ...(orchestrator === undefined ? {} : { orchestrator }),
    ...(executor === undefined ? {} : { executor }),
    ...(roleEfforts === undefined ? {} : { roleEfforts }),
    ...(requireReview === undefined ? {} : { requireReview }),
    ...(autoStallIntervention === undefined ? {} : { autoStallIntervention }),
    ...(typeof raw.createdAt === 'number' ? { createdAt: raw.createdAt } : {}),
  }
}

export function normalizeProfiles(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const entry of raw) {
    const normalized = normalizeProfileEntry(entry, out.length)
    if (normalized === undefined) continue
    if (seen.has(normalized.id)) continue
    seen.add(normalized.id)
    out.push(normalized)
    if (out.length >= MAX_PROFILES) break
  }
  return out
}

/**
 * Normalize a per-role effort map.
 *
 * `null` means "use the model's own default for every role" (an explicit
 * opt-out), `undefined` means "nothing configured here"; an object keeps only
 * the roles whose entry is a non-empty string.
 */
export function normalizeRoleEfforts(raw) {
  if (raw === null) return null
  if (typeof raw !== 'object' || raw === undefined || Array.isArray(raw)) return undefined
  const out = {}
  for (const role of ORCH_ROLE_IDS) {
    const value = raw[role]
    if (typeof value === 'string' && value.length > 0) out[role] = value
  }
  return out
}

function normalizeScopeEntry(raw) {
  if (typeof raw !== 'object' || raw === null) return undefined
  const selection = raw.selection === null ? null : normalizeSelection(raw.selection)
  const executorSelection = raw.executorSelection === null ? null : normalizeSelection(raw.executorSelection)
  const stallSelection = raw.stallSelection === null ? null : normalizeSelection(raw.stallSelection)
  const fallbackSelection = raw.fallbackSelection === null ? null : normalizeSelection(raw.fallbackSelection)
  const roleEfforts = normalizeRoleEfforts(raw.roleEfforts)
  const advanced = normalizeAdvanced(raw.advanced)
  const requireReview = normalizeBoolean(raw.requireReview)
  const autoStallIntervention = normalizeBoolean(raw.autoStallIntervention)
  if (
    selection === undefined
    && executorSelection === undefined
    && stallSelection === undefined
    && fallbackSelection === undefined
    && roleEfforts === undefined
    && advanced === undefined
    && requireReview === undefined
    && autoStallIntervention === undefined
  ) {
    return undefined
  }
  return {
    ...(selection === undefined ? {} : { selection }),
    ...(executorSelection === undefined ? {} : { executorSelection }),
    ...(stallSelection === undefined ? {} : { stallSelection }),
    ...(fallbackSelection === undefined ? {} : { fallbackSelection }),
    ...(roleEfforts === undefined ? {} : { roleEfforts }),
    ...(advanced === undefined ? {} : { advanced }),
    ...(requireReview === undefined ? {} : { requireReview }),
    ...(autoStallIntervention === undefined ? {} : { autoStallIntervention }),
    ...(typeof raw.pinnedAt === 'number' ? { pinnedAt: raw.pinnedAt } : {}),
    ...(typeof raw.updatedAt === 'number' ? { updatedAt: raw.updatedAt } : {}),
  }
}

// Every known top-level preference key. Anything else found in a document with
// a future schemaVersion is preserved through FUTURE_STORE_FIELDS (see below)
// instead of being dropped.
const KNOWN_STORE_FIELDS = new Set([
  'schemaVersion',
  'selection',
  'executorSelection',
  'stallSelection',
  'fallbackSelection',
  'roleEfforts',
  'advanced',
  'profiles',
  'requireReview',
  'autoStallIntervention',
  'pricing',
  'metrics',
  'planPolicy',
  'secondaryReviewer',
  'onReviewComplete',
  'sessions',
  'updatedAt',
])

const RECOVERY_NOTICE_KEY = Symbol.for('dsh-orchestrator-mode.store-recovery-notice')

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Normalize a parsed preference document into the in-memory store shape.
 * Existing fields keep their exact loadStore semantics; the only additions are
 * `schemaVersion` and, for documents from a future version, the unknown
 * top-level fields kept on the non-enumerable FUTURE_STORE_FIELDS slot so a
 * later `saveStore` can write them back untouched.
 */
function normalizeStoreDocument(parsed, schemaVersion, preserveUnknown = false) {
  const selection = parsed.selection === null ? null : normalizeSelection(parsed.selection)
  const executorSelection = parsed.executorSelection === null ? null : normalizeSelection(parsed.executorSelection)
  const stallSelection = parsed.stallSelection === null ? null : normalizeSelection(parsed.stallSelection)
  const fallbackSelection = parsed.fallbackSelection === null ? null : normalizeSelection(parsed.fallbackSelection)
  const roleEfforts = normalizeRoleEfforts(parsed.roleEfforts)
  const advanced = normalizeAdvanced(parsed.advanced)
  const profiles = normalizeProfiles(parsed.profiles)
  const requireReview = normalizeBoolean(parsed.requireReview)
  const autoStallIntervention = normalizeBoolean(parsed.autoStallIntervention)
  const pricing = normalizePricing(parsed.pricing)
  const metrics = normalizeBoolean(parsed.metrics)
  const planPolicy = normalizePlanPolicy(parsed.planPolicy)
  const secondaryReviewer = normalizeSecondaryReviewer(parsed.secondaryReviewer)
  const rawHook = parsed.onReviewComplete
  const onReviewComplete = rawHook === undefined || rawHook === null
    ? undefined
    : (normalizeReviewHook(rawHook) ?? rawHook)
  const sessions = {}
  if (typeof parsed.sessions === 'object' && parsed.sessions !== null && !Array.isArray(parsed.sessions)) {
    for (const [id, entry] of Object.entries(parsed.sessions)) {
      if (typeof id !== 'string' || id.length === 0) continue
      const normalized = normalizeScopeEntry(entry)
      if (normalized !== undefined) sessions[id] = normalized
    }
  }
  const store = {
    schemaVersion,
    selection,
    executorSelection,
    stallSelection,
    fallbackSelection,
    roleEfforts,
    advanced,
    requireReview,
    autoStallIntervention,
    pricing,
    metrics,
    planPolicy,
    secondaryReviewer,
    onReviewComplete,
    ...(profiles.length === 0 ? {} : { profiles }),
    sessions,
  }
  if (preserveUnknown) {
    const extras = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!KNOWN_STORE_FIELDS.has(key)) extras[key] = value
    }
    if (Object.keys(extras).length > 0) {
      Object.defineProperty(store, FUTURE_STORE_FIELDS, {
        value: extras,
        enumerable: false,
        configurable: true,
        writable: true,
      })
    }
  }
  return store
}

/** The store used when no usable preference file exists yet. */
function defaultStore() {
  return normalizeStoreDocument({}, CURRENT_SCHEMA_VERSION)
}

// The recovery notice lives on globalThis so every importer of state.js in the
// same process (Host routes, preset runtime, settings UI) sees the same notice.
function recoveryNoticeSlot() {
  if (globalThis[RECOVERY_NOTICE_KEY] === undefined) {
    globalThis[RECOVERY_NOTICE_KEY] = { notice: undefined }
  }
  return globalThis[RECOVERY_NOTICE_KEY]
}

function setStoreRecoveryNotice(notice) {
  recoveryNoticeSlot().notice = notice
}

/**
 * The most recent corrupt-preference recovery, until it is cleared.
 *
 * @returns {{ kind: 'corrupt', backupPath: string | undefined, at: number, reason: 'invalid-json' | 'invalid-root', message: string } | undefined}
 */
export function getStoreRecoveryNotice() {
  const notice = recoveryNoticeSlot().notice
  return notice === undefined ? undefined : { ...notice }
}

/** Clear the recovery notice after the settings UI has shown it once. */
export function clearStoreRecoveryNotice() {
  recoveryNoticeSlot().notice = undefined
}

/**
 * Copy the original bytes of a corrupt preference file to
 * `<preference>.corrupt-<ts>` (then `-2`, `-3`, …). Exclusive creation (`wx`)
 * guarantees an older backup is never overwritten, even when two corruptions
 * happen in the same millisecond. Returns the backup path, or undefined when
 * the backup could not be written.
 */
function backupCorruptFile(target, rawBytes, at) {
  for (let attempt = 1; attempt <= 10_000; attempt += 1) {
    const suffix = attempt === 1 ? '' : `-${attempt}`
    const candidate = `${target}.corrupt-${at}${suffix}`
    try {
      writeFileSync(candidate, rawBytes, { flag: 'wx' })
      return candidate
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      return undefined
    }
  }
  return undefined
}

/**
 * Write a complete JSON document through a randomly-named sibling temporary
 * file and an atomic rename. A failed write or rename removes the temporary
 * file and leaves the previous target untouched.
 */
function writeDocumentAtomic(target, document) {
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    renameSync(temporary, target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temporary file was never created, or the rename already consumed it.
    }
    throw error
  }
}

/**
 * Turn a corrupt preference file into a recoverable state:
 *   1. back up the original bytes (never overwriting an existing backup),
 *   2. reset the main file to a valid default document (only after a backup
 *      succeeded, so the only copy of the original is never clobbered),
 *   3. publish a recovery notice for the settings UI and keep running on defaults.
 */
function recoverCorruptStore(target, rawBytes, reason) {
  const at = Date.now()
  const backupPath = backupCorruptFile(target, rawBytes, at)
  const store = defaultStore()
  let wrote = false
  if (backupPath !== undefined) {
    try {
      writeDocumentAtomic(target, persistedDocument(store, []))
      wrote = true
    } catch {
      // The backup already holds the original bytes; keep running on defaults.
    }
  }
  const problem = reason === 'invalid-root'
    ? '偏好文件顶层不是 JSON 对象'
    : '偏好文件不是有效的 JSON'
  setStoreRecoveryNotice({
    kind: 'corrupt',
    backupPath,
    at,
    reason,
    message: backupPath === undefined
      ? `${problem}，备份原文件失败；已使用默认设置继续运行，原文件未被覆盖。`
      : `${problem}，已将原文件备份为 ${basename(backupPath)}，并恢复默认设置继续运行。`,
  })
  return { store, wrote }
}

/**
 * Read, migrate (and write back), or recover the durable preference document.
 * Returns both the store and whether the file was rewritten, so `freshStore`
 * can refresh its cache stamp without a second parse.
 */
function readStoreDocument() {
  const target = preferenceFilePath()
  let rawBytes
  try {
    rawBytes = readFileSync(target)
  } catch {
    // A missing file is not corruption: defaults, no notice, no file created.
    // Any other read failure (permissions, directory, …) also falls back to
    // defaults without touching bytes we could not inspect.
    return { store: defaultStore(), wrote: false }
  }
  let parsed
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'))
  } catch {
    return recoverCorruptStore(target, rawBytes, 'invalid-json')
  }
  if (!isPlainObject(parsed)) {
    return recoverCorruptStore(target, rawBytes, 'invalid-root')
  }
  let migration
  try {
    migration = migrateStore(parsed)
  } catch {
    // A broken migration table must never destroy a parseable document: serve
    // the known fields at their original version and leave the file alone.
    return {
      store: normalizeStoreDocument(parsed, schemaVersionOf(parsed)),
      wrote: false,
    }
  }
  if (migration.future) {
    return {
      store: normalizeStoreDocument(parsed, migration.toVersion, true),
      wrote: false,
    }
  }
  const store = normalizeStoreDocument(migration.store, migration.toVersion)
  if (!migration.migrated) return { store, wrote: false }
  let wrote = false
  try {
    // Write back the migrated raw document (every field preserved, sessions not
    // pruned); a failed write keeps the migrated store in memory for this call
    // and is retried by the next load.
    writeDocumentAtomic(target, migration.store)
    wrote = true
  } catch {
    // Ignore: callers still get the fully migrated in-memory store.
  }
  return { store, wrote }
}

/**
 * Load the durable Orchestrator configuration document.
 *
 * Legacy documents are migrated in memory and written back atomically with
 * `schemaVersion`; corrupt files are backed up and replaced by defaults while a
 * recovery notice is published (see `getStoreRecoveryNotice`).
 */
export function loadStore() {
  return readStoreDocument().store
}

// The panel polls `/state` every couple of seconds; re-reading and re-parsing the
// JSON document on every tick is wasted work. The file mtime is the invalidation
// stamp, and both halves of the plugin go through this one cache, so a write from
// the preset runtime is visible to the host route (and vice versa) immediately.
let storeCache
let storeCacheStamp

/** Load the preference document, reusing it while the file's mtime is unchanged. */
export function freshStore() {
  const stamp = preferenceStamp()
  if (storeCache === undefined || stamp !== storeCacheStamp) {
    const loaded = readStoreDocument()
    storeCache = loaded.store
    // A migration write-back or corrupt reset just replaced the file; stamp the
    // cache with the new file so the next tick does not re-read it.
    storeCacheStamp = loaded.wrote ? preferenceStamp() : stamp
  }
  return storeCache
}

/** Adopt a document a caller just wrote, without re-reading and re-parsing it. */
export function adoptStore(doc) {
  storeCache = doc
  storeCacheStamp = preferenceStamp()
  return doc
}

/**
 * Build the on-disk document from a store. Unknown top-level fields carried by
 * a future-version store are written back first, and a future `schemaVersion`
 * is kept instead of being downgraded to CURRENT_SCHEMA_VERSION.
 */
function persistedDocument(doc, entries) {
  const futureFields = isPlainObject(doc[FUTURE_STORE_FIELDS]) ? doc[FUTURE_STORE_FIELDS] : undefined
  const schemaVersion = typeof doc.schemaVersion === 'number'
    && Number.isInteger(doc.schemaVersion)
    && doc.schemaVersion > CURRENT_SCHEMA_VERSION
    ? doc.schemaVersion
    : CURRENT_SCHEMA_VERSION
  return {
    schemaVersion,
    ...(futureFields === undefined ? {} : futureFields),
    ...(doc.selection === undefined ? {} : { selection: doc.selection }),
    ...(doc.executorSelection === undefined ? {} : { executorSelection: doc.executorSelection }),
    ...(doc.stallSelection === undefined ? {} : { stallSelection: doc.stallSelection }),
    ...(doc.fallbackSelection === undefined ? {} : { fallbackSelection: doc.fallbackSelection }),
    ...(doc.roleEfforts === undefined ? {} : { roleEfforts: doc.roleEfforts }),
    ...(doc.advanced === undefined ? {} : { advanced: doc.advanced }),
    ...(Array.isArray(doc.profiles) && doc.profiles.length > 0 ? { profiles: doc.profiles } : {}),
    ...(doc.requireReview === undefined ? {} : { requireReview: doc.requireReview }),
    ...(doc.autoStallIntervention === undefined ? {} : { autoStallIntervention: doc.autoStallIntervention }),
    ...(doc.pricing === undefined ? {} : { pricing: doc.pricing }),
    ...(doc.metrics === undefined ? {} : { metrics: doc.metrics }),
    ...(doc.planPolicy === undefined ? {} : { planPolicy: doc.planPolicy }),
    ...(doc.secondaryReviewer === undefined ? {} : { secondaryReviewer: doc.secondaryReviewer }),
    ...(doc.onReviewComplete === undefined ? {} : { onReviewComplete: doc.onReviewComplete }),
    ...(entries.length === 0 ? {} : { sessions: Object.fromEntries(entries) }),
    updatedAt: Date.now(),
  }
}

/**
 * Atomically persist the configuration document, pruning old session entries.
 *
 * Returns the pruned `sessions` map that actually landed on disk, so a caller
 * can keep its in-memory document identical to the file instead of holding
 * entries the next load will never see.
 */
export function saveStore(doc) {
  // A frozen entry may only carry `pinnedAt` from an older writer; keep it ahead
  // of truly stale entries when pruning.
  const recency = entry => Math.max(entry.updatedAt ?? 0, entry.pinnedAt ?? 0)
  const entries = Object.entries(doc.sessions ?? {})
    .sort(([, a], [, b]) => recency(b) - recency(a))
    .slice(0, MAX_PERSISTED_SESSIONS)
  const payload = persistedDocument(doc, entries)
  writeDocumentAtomic(preferenceFilePath(), payload)
  return Object.fromEntries(entries)
}

/**
 * Freeze every known conversation at the model it resolves to right now.
 *
 * Called immediately before a global default changes, so the change only
 * affects conversations started afterwards. `exceptId` is the session that is
 * driving the change: it already carries its own entry and must not be pinned
 * to the value it is about to replace.
 */
function pinSessionsToCurrentGlobal(store, exceptId, roles, activeSessionIds) {
  const pinSelection = roles.selection === true && 'selection' in store && store.selection !== undefined
  const pinExecutor = roles.executorSelection === true
    && 'executorSelection' in store
    && store.executorSelection !== undefined
  if (!pinSelection && !pinExecutor) return

  // Only sessions that already carry an entry are iterated here. A conversation
  // that has been inheriting the global default but never wrote its own entry
  // (for example one that never called an Orchestrator tool) would silently be
  // re-pointed by the new default, so the caller passes the live session ids
  // it knows about as well.
  const ids = new Set(Object.keys(store.sessions ?? {}))
  if (Array.isArray(activeSessionIds)) {
    for (const id of activeSessionIds) {
      if (typeof id === 'string' && id.length > 0) ids.add(id)
    }
  }

  for (const id of ids) {
    if (id === exceptId) continue
    const entry = store.sessions?.[id]
    if (entry !== undefined && (entry === null || typeof entry !== 'object')) continue
    const target = entry ?? {}
    let touched = false
    // Only conversations that were *inheriting* the default need pinning; one
    // with its own value already keeps it.
    if (pinSelection && !('selection' in target)) {
      target.selection = store.selection
      touched = true
    }
    if (pinExecutor && !('executorSelection' in target)) {
      target.executorSelection = store.executorSelection
      touched = true
    }
    if (!touched) continue
    const now = Date.now()
    target.pinnedAt = now
    // `saveStore` prunes by this timestamp: an entry created only for a live
    // session would otherwise sort as 0 and be evicted by the very save meant
    // to freeze it once 200 historical sessions are stored.
    target.updatedAt = now
    if (entry === undefined) store.sessions[id] = target
  }
}

/** Merge advanced-override layers in precedence order (later wins per key). */
function mergeAdvanced(...layers) {
  const out = {}
  for (const layer of layers) {
    if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) continue
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) out[key] = value
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * Resolve effective Orchestrator + Executor settings for a root session id.
 * Precedence: session override > global saved preference > preset config defaults.
 *
 * `pinnedAt` marks an entry that froze its own choice when the session was
 * already under way. Such an entry keeps winning over later global-default
 * changes, which is what stops a model picked in one conversation from
 * rewriting the model another conversation is already using.
 */
export function resolveEffectiveConfig(store, sessionId, defaults = {}) {
  const sessionEntry = sessionId !== undefined ? store.sessions?.[sessionId] : undefined

  let selection
  let selectionScope = 'unset'
  if (sessionEntry !== undefined && 'selection' in sessionEntry) {
    selection = sessionEntry.selection
    selectionScope = 'session'
  } else if ('selection' in store && store.selection !== undefined) {
    selection = store.selection
    selectionScope = 'global'
  } else if (defaults.selection !== undefined) {
    selection = defaults.selection
    selectionScope = 'config'
  }

  let executorSelection
  let executorScope = 'unset'
  if (sessionEntry !== undefined && 'executorSelection' in sessionEntry) {
    executorSelection = sessionEntry.executorSelection
    executorScope = 'session'
  } else if ('executorSelection' in store && store.executorSelection !== undefined) {
    executorSelection = store.executorSelection
    executorScope = 'global'
  } else if (defaults.executorSelection !== undefined) {
    executorSelection = defaults.executorSelection
    executorScope = 'config'
  }

  // Optional main/backup model pair: the backup is only used when the main
  // route reports itself unavailable (never on a user interrupt).
  const fallbackSelection = sessionEntry !== undefined && sessionEntry.fallbackSelection !== undefined
    ? sessionEntry.fallbackSelection
    : (store.fallbackSelection !== undefined ? store.fallbackSelection : normalizeSelection(defaults.fallbackSelection))

  // Runtime overrides (review cadence, budgets, timeout) merge per key:
  // session > global > preset config defaults.
  const advanced = mergeAdvanced(
    normalizeAdvanced(defaults.advanced),
    store.advanced,
    sessionEntry?.advanced,
  )

  const requireReview = sessionEntry?.requireReview
    ?? store.requireReview
    ?? normalizeBoolean(defaults.requireReview)
    ?? DEFAULT_REQUIRE_REVIEW

  const autoStallIntervention = sessionEntry?.autoStallIntervention
    ?? store.autoStallIntervention
    ?? normalizeBoolean(defaults.autoStallIntervention)
    ?? DEFAULT_AUTO_STALL_INTERVENTION

  // Per-role reasoning efforts follow the same precedence as the other knobs.
  // `null` at the winning layer is an explicit opt-out ("use the model default").
  // `loadStore()` always materializes every key (as `undefined` when unset), so
  // a bare `in` check would make a missing preference shadow the preset config.
  const roleEfforts = normalizeRoleEfforts(
    sessionEntry !== undefined && sessionEntry.roleEfforts !== undefined
      ? sessionEntry.roleEfforts
      : (store.roleEfforts !== undefined ? store.roleEfforts : defaults.roleEfforts),
  )

  // A dedicated lightweight model for automatic stall checks; `null`/absent
  // both mean "reuse the main Orchestrator model".
  const stallSelection = sessionEntry !== undefined && sessionEntry.stallSelection !== undefined
    ? sessionEntry.stallSelection
    : (store.stallSelection !== undefined ? store.stallSelection : normalizeSelection(defaults.stallSelection))

  const pricing = normalizePricing(store.pricing !== undefined ? store.pricing : defaults.pricing)
  const metrics = store.metrics ?? normalizeBoolean(defaults.metrics) ?? false
  const planPolicy = normalizePlanPolicy(store.planPolicy !== undefined ? store.planPolicy : defaults.planPolicy) ?? DEFAULT_PLAN_POLICY
  const secondaryReviewer = normalizeSecondaryReviewer(store.secondaryReviewer !== undefined ? store.secondaryReviewer : defaults.secondaryReviewer)
  const rawHook = store.onReviewComplete !== undefined ? store.onReviewComplete : defaults.onReviewComplete
  const onReviewComplete = rawHook === undefined || rawHook === null
    ? undefined
    : (normalizeReviewHook(rawHook) ?? rawHook)

  return {
    selection,
    selectionScope,
    globalSelection: store.selection,
    executorSelection,
    executorScope,
    globalExecutorSelection: store.executorSelection,
    roleEfforts,
    globalRoleEfforts: store.roleEfforts,
    stallSelection,
    globalStallSelection: store.stallSelection,
    fallbackSelection,
    globalFallbackSelection: store.fallbackSelection,
    advanced,
    requireReview,
    autoStallIntervention,
    ...(pricing === undefined ? {} : { pricing }),
    metrics,
    planPolicy,
    ...(secondaryReviewer === undefined ? {} : { secondaryReviewer }),
    ...(onReviewComplete === undefined ? {} : { onReviewComplete }),
  }
}

/** Update global and/or session Orchestrator/Executor preferences atomically. */
export function writeOrchestratorPreference({
  scope = 'global',
  sessionId,
  alsoSetDefault = false,
  activeSessionIds,
  selection,
  hasSelection = false,
  executorSelection,
  hasExecutorSelection = false,
  stallSelection,
  hasStallSelection = false,
  fallbackSelection,
  hasFallbackSelection = false,
  roleEfforts,
  hasRoleEfforts = false,
  advanced,
  hasAdvanced = false,
  requireReview,
  autoStallIntervention,
  pinned = false,
}) {
  const store = loadStore()
  const applyPatch = (target) => {
    const next = { ...(target ?? {}) }
    if (hasSelection) next.selection = selection
    if (hasExecutorSelection) next.executorSelection = executorSelection
    if (hasStallSelection) next.stallSelection = stallSelection
    if (hasFallbackSelection) next.fallbackSelection = fallbackSelection
    if (hasRoleEfforts) next.roleEfforts = roleEfforts
    if (hasAdvanced) next.advanced = advanced
    if (requireReview !== undefined) next.requireReview = requireReview
    if (autoStallIntervention !== undefined) next.autoStallIntervention = autoStallIntervention
    if (pinned) next.pinnedAt = Date.now()
    next.updatedAt = Date.now()
    return next
  }

  if (scope === 'session' && typeof sessionId === 'string' && sessionId.length > 0) {
    store.sessions[sessionId] = applyPatch(store.sessions[sessionId])
    if (alsoSetDefault) {
      // Promoting to the default must not silently re-point conversations that
      // are already under way: freeze them at what they use right now, then move
      // the default for chats that start later.
      pinSessionsToCurrentGlobal(
        store,
        sessionId,
        { selection: hasSelection, executorSelection: hasExecutorSelection },
        activeSessionIds,
      )
      if (hasSelection) store.selection = selection
      if (hasExecutorSelection) store.executorSelection = executorSelection
      if (hasStallSelection) store.stallSelection = stallSelection
      if (hasFallbackSelection) store.fallbackSelection = fallbackSelection
      if (hasRoleEfforts) store.roleEfforts = roleEfforts
      if (hasAdvanced) store.advanced = advanced
      if (requireReview !== undefined) store.requireReview = requireReview
      if (autoStallIntervention !== undefined) store.autoStallIntervention = autoStallIntervention
    }
  } else {
    pinSessionsToCurrentGlobal(
      store,
      sessionId,
      { selection: hasSelection, executorSelection: hasExecutorSelection },
      activeSessionIds,
    )
    if (hasSelection) store.selection = selection
    if (hasExecutorSelection) store.executorSelection = executorSelection
    if (hasStallSelection) store.stallSelection = stallSelection
    if (hasFallbackSelection) store.fallbackSelection = fallbackSelection
    if (hasRoleEfforts) store.roleEfforts = roleEfforts
    if (hasAdvanced) store.advanced = advanced
    if (requireReview !== undefined) store.requireReview = requireReview
    if (autoStallIntervention !== undefined) store.autoStallIntervention = autoStallIntervention
    if (typeof sessionId === 'string' && sessionId.length > 0 && store.sessions[sessionId] !== undefined) {
      const entry = { ...store.sessions[sessionId] }
      if (hasSelection) delete entry.selection
      if (hasExecutorSelection) delete entry.executorSelection
      if (hasStallSelection) delete entry.stallSelection
      if (hasFallbackSelection) delete entry.fallbackSelection
      if (hasRoleEfforts) delete entry.roleEfforts
      if (hasAdvanced) delete entry.advanced
      if (requireReview !== undefined) delete entry.requireReview
      if (autoStallIntervention !== undefined) delete entry.autoStallIntervention
      const hasRemaining = 'selection' in entry
        || 'executorSelection' in entry
        || 'stallSelection' in entry
        || 'fallbackSelection' in entry
        || 'roleEfforts' in entry
        || 'advanced' in entry
        || entry.requireReview !== undefined
        || entry.autoStallIntervention !== undefined
      if (hasRemaining) {
        store.sessions[sessionId] = entry
      } else {
        delete store.sessions[sessionId]
      }
    }
  }

  // Adopt the document this write just produced instead of leaving every caller
  // to remember `adoptStore`: the host route and the preset runtime both write
  // here, and a missed adoption used to serve the previous document until the
  // file's stamp changed again. Pruning happens in `saveStore`, so the cache
  // adopts the pruned map that is actually on disk.
  store.sessions = saveStore(store)
  return adoptStore(store)
}

// ---------------------------------------------------------------------------
// Shared in-memory live orchestration status, usage ledger & runtime defaults
// ---------------------------------------------------------------------------

const LIVE_KEY = Symbol.for('dsh-orchestrator-mode.live-status')
const LIVE_LISTENERS_KEY = Symbol.for('dsh-orchestrator-mode.live-listeners')
const USAGE_KEY = Symbol.for('dsh-orchestrator-mode.task-usage')
const DEFAULTS_KEY = Symbol.for('dsh-orchestrator-mode.runtime-defaults')
const ORCHESTRATION_KEY = Symbol.for('dsh-orchestrator-mode.orchestration')
const MAX_TRACKED_ORCHESTRATIONS = 200
const MAX_ORCHESTRATION_ENTRIES = 12

if (globalThis[LIVE_KEY] === undefined) globalThis[LIVE_KEY] = new Map()
if (globalThis[LIVE_LISTENERS_KEY] === undefined) globalThis[LIVE_LISTENERS_KEY] = new Map()
if (globalThis[ORCHESTRATION_KEY] === undefined) globalThis[ORCHESTRATION_KEY] = new Map()

function liveMap() {
  return globalThis[LIVE_KEY]
}

function liveListenersMap() {
  return globalThis[LIVE_LISTENERS_KEY]
}

export function getLiveStatus(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  return liveMap().get(sessionId)
}

export function setLiveStatus(sessionId, status) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  const next = status === undefined ? undefined : { ...status, updatedAt: Date.now() }
  if (next === undefined) {
    liveMap().delete(sessionId)
  } else {
    liveMap().set(sessionId, next)
    if (liveMap().size > 200) {
      const oldest = liveMap().keys().next().value
      if (oldest !== undefined) liveMap().delete(oldest)
    }
  }
  const subs = liveListenersMap().get(sessionId)
  if (subs !== undefined) {
    for (const listener of subs) {
      try {
        listener(next)
      } catch {
        // Ignore broken SSE listeners.
      }
    }
  }
}

export function subscribeLiveStatus(sessionId, listener) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof listener !== 'function') {
    return () => {}
  }
  const map = liveListenersMap()
  let subs = map.get(sessionId)
  if (subs === undefined) {
    subs = new Set()
    map.set(sessionId, subs)
  }
  subs.add(listener)
  return () => {
    subs.delete(listener)
    if (subs.size === 0) map.delete(sessionId)
  }
}

export function setTaskUsage(sessionId, usage) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || usage === undefined) return
  if (globalThis[USAGE_KEY] === undefined) globalThis[USAGE_KEY] = new Map()
  const map = globalThis[USAGE_KEY]
  map.set(sessionId, { ...usage })
  if (map.size > 200) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export function getTaskUsage(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  return globalThis[USAGE_KEY]?.get(sessionId)
}

// ---------------------------------------------------------------------------
// Shared per-session orchestration record (read by the host UI's panel route)
// ---------------------------------------------------------------------------
//
// `index.js` owns the authoritative Orchestrator state (plan text, decisions,
// review verdicts, usage) but runs inside the agent preset. The host-side route
// that serves the Sidebar panel runs in `ui.js`; both modules import this file,
// so the record travels through the same `Symbol.for` global registry as the
// live status and usage ledger. A restart empties it; `ui.js` then falls back
// to deriving the same fields from the session's own event log.

function orchestrationMap() {
  return globalThis[ORCHESTRATION_KEY]
}

export function getSessionOrchestration(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  return orchestrationMap().get(sessionId)
}

/**
 * Merge one patch into a session's orchestration record.
 * Callers pass whole replacement values (`plan`, `usage`) or complete arrays.
 */
export function patchSessionOrchestration(sessionId, patch) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  if (typeof patch !== 'object' || patch === null) return undefined
  const map = orchestrationMap()
  const previous = map.get(sessionId) ?? { sessionId }
  const next = { ...previous, ...patch, sessionId, updatedAt: Date.now() }
  map.set(sessionId, next)
  if (map.size > MAX_TRACKED_ORCHESTRATIONS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined && oldest !== sessionId) map.delete(oldest)
  }
  return next
}

/** Append one trail entry (decision or review), keeping only the newest entries. */
export function appendSessionOrchestrationEntry(sessionId, key, entry) {
  if (key !== 'decisions' && key !== 'reviews') return undefined
  if (typeof entry !== 'object' || entry === null) return undefined
  const previous = getSessionOrchestration(sessionId)?.[key]
  const list = Array.isArray(previous) ? previous : []
  return patchSessionOrchestration(sessionId, {
    [key]: [...list.slice(-(MAX_ORCHESTRATION_ENTRIES - 1)), { ...entry, at: Date.now() }],
  })
}

export function clearSessionOrchestration(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  orchestrationMap().delete(sessionId)
}

export function setRuntimeDefaults(defaults) {
  globalThis[DEFAULTS_KEY] = defaults
}

export function getRuntimeDefaults() {
  return globalThis[DEFAULTS_KEY]
}

export function routeLabel(provider, model) {
  return `${provider} / ${model}`
}

// ---------------------------------------------------------------------------
// Per-task Orchestrator usage ledger (numbers only: no prompts, diffs, replies)
// ---------------------------------------------------------------------------

export function scaled(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0'
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value))
}

function nonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/** Total prompt input tokens across uncached input, cache read, and cache write. */
export function totalInputTokens(usage) {
  if (usage === undefined || usage === null) return 0
  const input = nonNegativeInt(usage.inputTokens ?? usage.input)
  const cacheRead = nonNegativeInt(usage.cacheReadTokens ?? usage.cachedTokens ?? usage.cached)
  const cacheWrite = nonNegativeInt(usage.cacheWriteTokens ?? usage.cacheWrite)
  return input + cacheRead + cacheWrite
}

/**
 * Cache hit percentage (0..100) relative to total input tokens, or `undefined`
 * when the upstream route did not report cache read tokens.
 */
export function cacheHitRate(usage) {
  if (usage === undefined || usage === null) return undefined
  const total = totalInputTokens(usage)
  if (total <= 0) return undefined
  const hasRawCacheRead = typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens)
  const cacheRead = nonNegativeInt(usage.cacheReadTokens ?? usage.cachedTokens ?? usage.cached)
  const reported = hasRawCacheRead || usage.cacheReported === true || (usage.cacheReported !== false && cacheRead > 0)
  if (!reported) return undefined
  return Math.min(100, Math.round((cacheRead / total) * 100))
}

function accumulateTokenUsage(usage, call) {
  const tokens = call.usage ?? {}
  usage.calls = (usage.calls ?? 0) + 1
  usage.input += nonNegativeInt(tokens.inputTokens)
  usage.output += nonNegativeInt(tokens.outputTokens)
  if (typeof tokens.cacheReadTokens === 'number' && Number.isFinite(tokens.cacheReadTokens)) {
    usage.cached = (usage.cached ?? 0) + nonNegativeInt(tokens.cacheReadTokens)
    usage.cacheReported = true
  }
  if (typeof tokens.cacheWriteTokens === 'number' && Number.isFinite(tokens.cacheWriteTokens)) {
    usage.cacheWrite = (usage.cacheWrite ?? 0) + nonNegativeInt(tokens.cacheWriteTokens)
  }
  usage.thinking = (usage.thinking ?? 0) + nonNegativeInt(tokens.reasoningTokens)
  usage.durationMs = (usage.durationMs ?? 0) + nonNegativeInt(call.durationMs)
}

export function recordOrchestratorUsage(usage, call) {
  if (usage === undefined || call === undefined) return usage
  accumulateTokenUsage(usage, call)
  if (call.kind === 'plan') usage.plans = (usage.plans ?? 0) + 1
  if (call.kind === 'decide' || call.kind === 'stall') usage.decisions = (usage.decisions ?? 0) + 1
  if (call.kind === 'review') usage.reviews = (usage.reviews ?? 0) + 1
  if (call.unavailable === true) usage.unavailable = (usage.unavailable ?? 0) + 1
  if (call.truncated === true) usage.truncated = (usage.truncated ?? 0) + 1
  usage.lastAt = Date.now()
  return usage
}

export function usageLine(usage) {
  if (usage === undefined || typeof usage.calls !== 'number' || usage.calls === 0) return undefined
  const totalIn = totalInputTokens(usage)
  const hit = cacheHitRate(usage)
  const cached = hit !== undefined ? ` (${hit}% cached)` : ''
  const cacheWrite = typeof usage.cacheWrite === 'number' && usage.cacheWrite > 0
    ? `, ${scaled(usage.cacheWrite)} cache-write`
    : ''
  const thinking = typeof usage.thinking === 'number' && usage.thinking > 0 ? `, ${scaled(usage.thinking)} thinking` : ''
  const elapsed = typeof usage.durationMs === 'number' && usage.durationMs > 0
    ? `, ${(usage.durationMs / 1000).toFixed(1)}s`
    : ''
  return `orchestrator so far: ${usage.calls} call(s), ${scaled(totalIn)} in${cached}${cacheWrite}, ${scaled(usage.output)} out${thinking}${elapsed}`
}

export function emptyUsage() {
  return {
    calls: 0,
    plans: 0,
    decisions: 0,
    reviews: 0,
    input: 0,
    output: 0,
    cached: 0,
    cacheWrite: 0,
    cacheReported: false,
    thinking: 0,
    durationMs: 0,
    unavailable: 0,
    truncated: 0,
  }
}

// ---------------------------------------------------------------------------
// Per-turn planner usage (structured, so the panel does not re-parse tool text)
// ---------------------------------------------------------------------------
//
// The panel used to count planner tokens by regexing `usage:` out of each
// `tool/result` render. That missed automatic stall interventions (no tool call)
// and lost cached / reasoning tokens. `index.js` now records every Orchestrator
// call against the turn it happened in, keyed by a marker that is stable while
// the turn is open, and the host route reads the matching bucket.

const TURN_USAGE_KEY = Symbol.for('dsh-orchestrator-mode.turn-usage')
const MAX_TRACKED_TURNS = 400

function turnUsageMap() {
  if (globalThis[TURN_USAGE_KEY] === undefined) globalThis[TURN_USAGE_KEY] = new Map()
  return globalThis[TURN_USAGE_KEY]
}

function usageKeyOf(sessionId, marker) {
  return `${sessionId}\u0000${String(marker)}`
}

function emptyPlannerTurnUsage() {
  return { calls: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, cacheReported: false, thinking: 0, durationMs: 0 }
}

/** Record one Orchestrator call against the current turn of a session. */
export function recordTurnPlannerUsage(sessionId, marker, call) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  if (marker === undefined || marker === null) return undefined
  if (typeof call !== 'object' || call === null) return undefined
  const map = turnUsageMap()
  const key = usageKeyOf(sessionId, marker)
  const usage = map.get(key) ?? emptyPlannerTurnUsage()
  accumulateTokenUsage(usage, call)
  map.set(key, usage)
  if (map.size > MAX_TRACKED_TURNS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined && oldest !== key) map.delete(oldest)
  }
  return usage
}

/** The planner usage recorded for one turn, or undefined when nothing ran. */
export function getTurnPlannerUsage(sessionId, marker) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  if (marker === undefined || marker === null) return undefined
  return turnUsageMap().get(usageKeyOf(sessionId, marker))
}

// ---------------------------------------------------------------------------
// Cross-half control hooks (the panel's "stop / reset / bypass" requests)
// ---------------------------------------------------------------------------
//
// The runtime owns the live per-task state (active calls, review session,
// gate); the host route owns the HTTP endpoint the browser can reach. They run
// in the same process but in different modules, and the browser half is
// optional, so the hooks live in a `Symbol.for` registry exactly like the live
// status map: presence of a hook is what tells the route the action is possible.

const CONTROLS_KEY = Symbol.for('dsh-orchestrator-mode.controls')
const MAX_CONTROL_TARGETS = 200

function controlsMap() {
  if (globalThis[CONTROLS_KEY] === undefined) globalThis[CONTROLS_KEY] = new Map()
  return globalThis[CONTROLS_KEY]
}

/**
 * Publish `{ interrupt, resetReviewSession, bypassGateOnce }` for one root
 * session. Returns a disposer; re-registering replaces the previous hooks.
 */
export function registerOrchestratorControls(rootId, controls) {
  if (typeof rootId !== 'string' || rootId.length === 0) return () => {}
  if (controls === null || typeof controls !== 'object') return () => {}
  const map = controlsMap()
  map.set(rootId, controls)
  if (map.size > MAX_CONTROL_TARGETS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined && oldest !== rootId) map.delete(oldest)
  }
  return () => {
    if (map.get(rootId) === controls) map.delete(rootId)
  }
}

/** The live controls for one root session, or undefined when none is known. */
export function getOrchestratorControls(rootId) {
  if (typeof rootId !== 'string' || rootId.length === 0) return undefined
  return controlsMap().get(rootId)
}

// ---------------------------------------------------------------------------
// Saved model pairings (profiles)
// ---------------------------------------------------------------------------

/** Saved pairings, newest first is not meaningful: the stored order is kept. */
export function readProfiles() {
  return normalizeProfiles(freshStore().profiles)
}

/**
 * Replace the stored pairing list (already normalized and capped).
 *
 * Profiles live in the same document as the selections so one save keeps the
 * whole configuration consistent; every other key is preserved.
 */
export function writeProfiles(profiles) {
  const store = loadStore()
  const normalized = normalizeProfiles(profiles)
  store.profiles = normalized.length === 0 ? undefined : normalized
  store.sessions = saveStore(store)
  return adoptStore(store).profiles ?? []
}
