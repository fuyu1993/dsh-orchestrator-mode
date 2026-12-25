/*
 * Orchestrator mode — schema versioning and ordered migrations for the durable
 * preference document (`$DSH_HOME/orchestrator-mode.json`).
 *
 * The migration layer is pure: it never touches the filesystem or the clock and
 * never mutates its input. `state.js` owns the I/O around it (atomic write-back
 * after migration, corrupt-file backup, recovery notice).
 *
 * Version history:
 *   - 0 (legacy, unversioned): v0.6.x documents (selection, executorSelection,
 *     requireReview, autoStallIntervention, sessions) and later unversioned
 *     documents that added stallSelection, fallbackSelection, roleEfforts,
 *     advanced, profiles, pricing, metrics, planPolicy, secondaryReviewer and
 *     onReviewComplete.
 *   - 1: the first stamped schema. It adds `schemaVersion` and does not rename
 *     or reinterpret any existing field.
 *
 * @module dsh-orchestrator-mode/state-migrations
 */

/** Current on-disk schema version written by every new document. */
export const CURRENT_SCHEMA_VERSION = 1

/**
 * Symbol-keyed, non-enumerable slot on a loaded store that holds top-level
 * fields written by a newer version of the plugin. `state.js` attaches it only
 * for documents with `schemaVersion > CURRENT_SCHEMA_VERSION`, and `saveStore`
 * merges it back so a newer document is never downgraded or stripped of fields
 * this version does not know about.
 */
export const FUTURE_STORE_FIELDS = Symbol.for('dsh-orchestrator-mode.future-store-fields')

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Read the schema version out of a raw preference document.
 *
 * - Missing, null or malformed (`-1`, `1.5`, `"1"`, …) versions are treated as
 *   legacy version 0 so the document is still migrated rather than discarded.
 * - Any non-negative integer is returned as-is, including versions newer than
 *   `CURRENT_SCHEMA_VERSION`; callers use that to avoid downgrading them.
 *
 * @param {unknown} raw
 * @returns {number | undefined} `undefined` when `raw` is not a plain object
 */
export function schemaVersionOf(raw) {
  if (!isPlainObject(raw)) return undefined
  const value = raw.schemaVersion
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value
  return 0
}

/**
 * Ordered migration table.
 *
 * Each entry upgrades a document from `from` to `to` (`to > from`), is sorted by
 * target version, and must be idempotent: applying `migrate` twice (or applying
 * it to an already-stamped document) yields the same document. `migrate(raw)`
 * returns a new object and must not mutate `raw` or its nested values.
 *
 * To add a schema version, append `{ from: CURRENT_SCHEMA_VERSION, to: N,
 * description, migrate }` and bump `CURRENT_SCHEMA_VERSION` to `N`.
 */
export const MIGRATIONS = Object.freeze([
  Object.freeze({
    from: 0,
    to: 1,
    description: 'Stamp legacy unversioned documents (v0.6.x–v0.9.x) as schema 1, keeping every field',
    migrate(raw) {
      // v0.6.x carried only selection/executorSelection/requireReview/
      // autoStallIntervention/sessions; v0.7.x added stallSelection/
      // fallbackSelection/roleEfforts/advanced/profiles. Schema 1 does not
      // rename or reinterpret any of them, so carrying the whole document
      // forward (including keys this version does not know) is the migration.
      return { ...raw, schemaVersion: 1 }
    },
  }),
])

function migrationFrom(version) {
  return MIGRATIONS.find(step => step.from === version)
}

/**
 * Migrate a parsed preference document to `CURRENT_SCHEMA_VERSION`.
 *
 * Documents with a future version (`schemaVersion > CURRENT_SCHEMA_VERSION`)
 * are returned unchanged (shallow-copied) with `future: true` and
 * `migrated: false`; they are never downgraded or rewritten by this layer.
 *
 * @param {unknown} raw Parsed JSON document (must be a plain object).
 * @returns {{
 *   store: Record<string, unknown>,
 *   fromVersion: number,
 *   toVersion: number,
 *   migrated: boolean,
 *   future: boolean,
 *   steps: Array<{ from: number, to: number }>,
 * }}
 * @throws {TypeError} when `raw` is not a plain object or a step returns a non-object
 * @throws {Error} when the migration table has no contiguous path to `CURRENT_SCHEMA_VERSION`
 */
export function migrateStore(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('migrateStore() expects a plain JSON object')
  }
  const fromVersion = schemaVersionOf(raw)
  if (fromVersion > CURRENT_SCHEMA_VERSION) {
    return {
      store: { ...raw },
      fromVersion,
      toVersion: fromVersion,
      migrated: false,
      future: true,
      steps: [],
    }
  }

  let store = { ...raw }
  let version = fromVersion
  const steps = []
  // A well-formed table advances at least one version per step; the bound only
  // protects against a malformed/cyclic table passed in by a future edit.
  const maxSteps = MIGRATIONS.length + 1
  for (let count = 0; version < CURRENT_SCHEMA_VERSION && count < maxSteps; count += 1) {
    const step = migrationFrom(version)
    if (step === undefined) {
      throw new Error(`No migration from schema version ${version} to ${CURRENT_SCHEMA_VERSION}`)
    }
    if (!Number.isInteger(step.to) || step.to <= version) {
      throw new Error(`Invalid migration step ${step.from} -> ${step.to}`)
    }
    const next = step.migrate(store)
    if (!isPlainObject(next)) {
      throw new TypeError(`Migration ${step.from} -> ${step.to} did not return a plain object`)
    }
    store = next
    version = step.to
    steps.push({ from: step.from, to: step.to })
  }
  if (version !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`Incomplete migration chain: stopped at schema version ${version}`)
  }
  // Guarantee the stamp matches the version we reached even if a step forgot it.
  if (store.schemaVersion !== version) store = { ...store, schemaVersion: version }
  return {
    store,
    fromVersion,
    toVersion: version,
    migrated: steps.length > 0,
    future: false,
    steps,
  }
}
