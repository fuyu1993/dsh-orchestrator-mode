import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

const {
  CURRENT_SCHEMA_VERSION,
  MIGRATIONS,
  clearStoreRecoveryNotice,
  freshStore,
  getStoreRecoveryNotice,
  loadStore,
  migrateStore,
  saveStore,
  writeOrchestratorPreference,
  writeProfiles,
} = await import('../state.js')

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

// A realistic unversioned v0.6.x preference file: only the original fields.
const V06_SAMPLE = {
  selection: { provider: 'acme', model: 'orch-v06', reasoningEffort: 'high' },
  executorSelection: { provider: 'acme', model: 'exec-v06', reasoningEffort: 'low' },
  requireReview: false,
  autoStallIntervention: false,
  sessions: {
    'legacy-session': {
      selection: { provider: 'acme', model: 'orch-session' },
      executorSelection: { provider: 'acme', model: 'exec-session' },
      requireReview: true,
      autoStallIntervention: true,
      pinnedAt: 1700000000000,
      updatedAt: 1700000000001,
    },
  },
}

// A realistic unversioned v0.7.x preference file: every field added by then,
// plus the preferences that were already writable without a schema version.
const V07_SAMPLE = {
  selection: { provider: 'acme', model: 'orch-v07', reasoningEffort: 'high' },
  executorSelection: { provider: 'acme', model: 'exec-v07' },
  stallSelection: { provider: 'acme', model: 'stall-v07' },
  fallbackSelection: { provider: 'acme', model: 'fallback-v07', reasoningEffort: 'medium' },
  roleEfforts: { plan: 'high', decide: 'medium', stall: 'low', review: 'high' },
  advanced: {
    maxReviewRounds: 3,
    maxCallsPerTask: 40,
    diffMaxChars: 50000,
    timeoutSeconds: 600,
    maxTokensPerTask: 500000,
    maxCostPerTask: 2.5,
    reviewThread: 'always',
    incrementalReview: true,
    budgetAction: 'ask',
  },
  profiles: [
    {
      id: 'pair-1',
      name: 'Deep review',
      orchestrator: { provider: 'acme', model: 'orch-v07' },
      executor: { provider: 'acme', model: 'exec-v07' },
      roleEfforts: { review: 'high' },
      requireReview: true,
      autoStallIntervention: false,
      createdAt: 1700000000000,
    },
  ],
  requireReview: true,
  autoStallIntervention: true,
  pricing: {
    'acme/orch-v07': { input: 1.5, output: 6, cacheRead: 0.3, cacheWrite: 1.5, currency: 'USD' },
  },
  metrics: true,
  planPolicy: 'always',
  secondaryReviewer: { provider: 'acme', model: 'second-opinion', reasoningEffort: 'high', when: 'always' },
  onReviewComplete: { command: ['git', 'notes', 'add', '-F', '-'], timeoutSeconds: 12 },
  sessions: {
    'v07-session': {
      selection: { provider: 'acme', model: 'session-orch' },
      executorSelection: { provider: 'acme', model: 'session-exec' },
      stallSelection: { provider: 'acme', model: 'session-stall' },
      fallbackSelection: { provider: 'acme', model: 'session-fallback' },
      roleEfforts: { review: 'low' },
      advanced: { maxReviewRounds: 2, reviewThread: 'off' },
      requireReview: false,
      autoStallIntervention: false,
      pinnedAt: 1700000000100,
      updatedAt: 1700000000200,
    },
  },
  updatedAt: 1700000000300,
}

const originalHome = process.env.DSH_HOME
const homes = []
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'orch-migrations-'))
  homes.push(dir)
  return dir
}
function useHome(dir) {
  process.env.DSH_HOME = dir
}
function preferencePath(dir) {
  return join(dir, 'orchestrator-mode.json')
}
function readPreference(dir) {
  return JSON.parse(readFileSync(preferencePath(dir), 'utf8'))
}
function corruptBackups(dir) {
  return readdirSync(dir)
    .filter(name => name.startsWith('orchestrator-mode.json.corrupt-'))
    .sort()
}
function tempFiles(dir) {
  return readdirSync(dir).filter(name => name.endsWith('.tmp'))
}

beforeEach(() => {
  clearStoreRecoveryNotice()
})

after(() => {
  clearStoreRecoveryNotice()
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
  for (const dir of homes) rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Pure migration layer
// ---------------------------------------------------------------------------

test('the migration table is ordered, contiguous from 0 and ends at CURRENT_SCHEMA_VERSION', () => {
  assert.equal(Number.isInteger(CURRENT_SCHEMA_VERSION), true)
  assert.ok(CURRENT_SCHEMA_VERSION >= 1)
  assert.ok(MIGRATIONS.length >= 1)
  let version = 0
  for (const step of MIGRATIONS) {
    assert.equal(step.from, version, 'each step starts where the previous one ended')
    assert.ok(step.to > step.from, 'steps always move forward')
    assert.equal(typeof step.migrate, 'function')
    version = step.to
  }
  assert.equal(version, CURRENT_SCHEMA_VERSION)
})

test('migrateStore upgrades a v0.6.x sample, preserves every field and is idempotent', () => {
  const raw = structuredClone(V06_SAMPLE)
  const result = migrateStore(raw)
  assert.equal(result.fromVersion, 0)
  assert.equal(result.toVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(result.migrated, true)
  assert.equal(result.future, false)
  assert.deepEqual(result.steps, MIGRATIONS.map(({ from, to }) => ({ from, to })))
  assert.equal(result.store.schemaVersion, CURRENT_SCHEMA_VERSION)
  for (const key of ['selection', 'executorSelection', 'requireReview', 'autoStallIntervention', 'sessions']) {
    assert.deepEqual(result.store[key], raw[key], `v0.6 field ${key} survives migration`)
  }
  assert.equal('schemaVersion' in raw, false, 'migrateStore does not mutate its input')

  const again = migrateStore(result.store)
  assert.equal(again.migrated, false)
  assert.equal(again.fromVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(again.toVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(again.steps, [])
  assert.deepEqual(again.store, result.store)

  const rerun = migrateStore(raw)
  assert.deepEqual(rerun.store, result.store, 'migrating the same legacy input twice yields the same document')
  const step = MIGRATIONS[0]
  assert.deepEqual(
    step.migrate(step.migrate(raw)),
    step.migrate(raw),
    'the migration step itself is idempotent',
  )
})

test('migrateStore upgrades a v0.7.x sample without losing any field', () => {
  const raw = structuredClone(V07_SAMPLE)
  const result = migrateStore(raw)
  assert.equal(result.fromVersion, 0)
  assert.equal(result.toVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(result.migrated, true)
  assert.equal(result.store.schemaVersion, CURRENT_SCHEMA_VERSION)
  for (const key of Object.keys(raw)) {
    assert.deepEqual(result.store[key], raw[key], `v0.7 field ${key} survives migration`)
  }
  assert.deepEqual(migrateStore(result.store).store, result.store, 'a migrated document is a migration no-op')
})

test('migrateStore never downgrades a future schema version', () => {
  const futureVersion = CURRENT_SCHEMA_VERSION + 5
  const raw = {
    schemaVersion: futureVersion,
    selection: { provider: 'acme', model: 'future-orch' },
    futureOnly: { flag: true },
    futureList: [1, 2, 3],
  }
  const result = migrateStore(raw)
  assert.equal(result.fromVersion, futureVersion)
  assert.equal(result.toVersion, futureVersion)
  assert.equal(result.migrated, false)
  assert.equal(result.future, true)
  assert.deepEqual(result.steps, [])
  assert.deepEqual(result.store, raw)
  assert.notEqual(result.store, raw, 'the future document is copied, not returned by reference')
})

test('invalid schemaVersion markers are treated as legacy version 0', () => {
  for (const bad of [-1, 1.5, '1', null, true]) {
    const raw = { schemaVersion: bad, selection: { provider: 'acme', model: 'm' } }
    const result = migrateStore(raw)
    assert.equal(result.fromVersion, 0, `schemaVersion ${JSON.stringify(bad)} falls back to 0`)
    assert.equal(result.toVersion, CURRENT_SCHEMA_VERSION)
    assert.equal(result.store.schemaVersion, CURRENT_SCHEMA_VERSION)
    assert.deepEqual(result.store.selection, raw.selection)
  }
  assert.throws(() => migrateStore(null), TypeError)
  assert.throws(() => migrateStore([]), TypeError)
  assert.throws(() => migrateStore('not an object'), TypeError)
})

// ---------------------------------------------------------------------------
// Reading legacy files: migration + atomic write-back
// ---------------------------------------------------------------------------

test('loadStore migrates a v0.6.x file and writes the versioned document back', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  writeFileSync(target, JSON.stringify(V06_SAMPLE), 'utf8')

  const store = loadStore()
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(store.selection, V06_SAMPLE.selection)
  assert.deepEqual(store.executorSelection, V06_SAMPLE.executorSelection)
  assert.equal(store.requireReview, false)
  assert.equal(store.autoStallIntervention, false)
  assert.deepEqual(store.sessions, V06_SAMPLE.sessions)
  assert.equal(getStoreRecoveryNotice(), undefined, 'a legacy migration is not corruption')

  const persisted = readPreference(dir)
  assert.equal(persisted.schemaVersion, CURRENT_SCHEMA_VERSION)
  for (const key of Object.keys(V06_SAMPLE)) {
    assert.deepEqual(persisted[key], V06_SAMPLE[key], `persisted v0.6 field ${key} survives migration`)
  }
  assert.deepEqual(corruptBackups(dir), [], 'no corrupt backup is created for a valid legacy file')
  assert.deepEqual(tempFiles(dir), [], 'no temporary file remains after the atomic write-back')

  const bytesAfterMigration = readFileSync(target)
  const again = loadStore()
  assert.deepEqual(again, store)
  assert.deepEqual(readFileSync(target), bytesAfterMigration, 'a current-version file is not rewritten on every load')
})

test('loadStore migrates a v0.7.x file, preserving known preferences and writing them back', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  writeFileSync(target, JSON.stringify(V07_SAMPLE, null, 2), 'utf8')

  const store = loadStore()
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(store.selection, V07_SAMPLE.selection)
  assert.deepEqual(store.executorSelection, V07_SAMPLE.executorSelection)
  assert.deepEqual(store.stallSelection, V07_SAMPLE.stallSelection)
  assert.deepEqual(store.fallbackSelection, V07_SAMPLE.fallbackSelection)
  assert.deepEqual(store.roleEfforts, V07_SAMPLE.roleEfforts)
  assert.deepEqual(store.advanced, V07_SAMPLE.advanced)
  assert.deepEqual(store.profiles, V07_SAMPLE.profiles)
  assert.equal(store.requireReview, true)
  assert.equal(store.autoStallIntervention, true)
  assert.deepEqual(store.pricing, V07_SAMPLE.pricing)
  assert.equal(store.metrics, true)
  assert.equal(store.planPolicy, 'always')
  assert.deepEqual(store.secondaryReviewer, V07_SAMPLE.secondaryReviewer)
  assert.deepEqual(store.onReviewComplete, V07_SAMPLE.onReviewComplete)
  assert.deepEqual(store.sessions, V07_SAMPLE.sessions)

  const persisted = readPreference(dir)
  assert.equal(persisted.schemaVersion, CURRENT_SCHEMA_VERSION)
  for (const key of Object.keys(V07_SAMPLE)) {
    assert.deepEqual(persisted[key], V07_SAMPLE[key], `persisted v0.7 field ${key} survives migration`)
  }
  assert.equal(getStoreRecoveryNotice(), undefined)
  assert.deepEqual(corruptBackups(dir), [])
})

test('freshStore performs the migration write-back once and keeps its cache stamp', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  writeFileSync(target, JSON.stringify(V06_SAMPLE), 'utf8')

  const first = freshStore()
  assert.equal(first.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(first.selection, V06_SAMPLE.selection)
  assert.equal(readPreference(dir).schemaVersion, CURRENT_SCHEMA_VERSION)

  const bytes = readFileSync(target)
  assert.equal(freshStore(), first, 'the post-write-back stamp matches the cached store')
  assert.deepEqual(readFileSync(target), bytes, 'a cache hit does not rewrite the file again')
  assert.equal(loadStore().schemaVersion, CURRENT_SCHEMA_VERSION)
})

test('invalid fields are still dropped from the loaded store after migration', () => {
  const dir = tempHome()
  useHome(dir)
  writeFileSync(preferencePath(dir), JSON.stringify({
    selection: { provider: '', model: 'bad' },
    requireReview: 'yes',
    sessions: {
      bad: { requireReview: 'nope' },
      good: { requireReview: true },
    },
  }), 'utf8')

  const store = loadStore()
  assert.equal(store.selection, undefined)
  assert.equal(store.requireReview, undefined)
  assert.deepEqual(Object.keys(store.sessions), ['good'])
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(readPreference(dir).schemaVersion, CURRENT_SCHEMA_VERSION)
})

// ---------------------------------------------------------------------------
// Corrupt-file recovery and the notice API
// ---------------------------------------------------------------------------

test('corrupt JSON is backed up byte-for-byte, reset to defaults and reported until cleared', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  const original = Buffer.from('{"selection":{"provider":"p","model":"m"},\n "broken": [1, 2,', 'utf8')
  writeFileSync(target, original)

  const store = loadStore()
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(store.selection, undefined)
  assert.equal(store.requireReview, undefined)
  assert.deepEqual(store.sessions, {})

  const backups = corruptBackups(dir)
  assert.equal(backups.length, 1)
  const backupPath = join(dir, backups[0])
  assert.match(backups[0], /^orchestrator-mode\.json\.corrupt-\d+$/)
  assert.deepEqual(readFileSync(backupPath), original, 'the backup keeps the exact original bytes')

  const notice = getStoreRecoveryNotice()
  assert.equal(notice.kind, 'corrupt')
  assert.equal(notice.backupPath, backupPath)
  assert.equal(notice.reason, 'invalid-json')
  assert.equal(typeof notice.at, 'number')
  assert.ok(notice.message.includes(backups[0]), 'the message names the backup file')
  notice.backupPath = '/tampered'
  assert.equal(getStoreRecoveryNotice().backupPath, backupPath, 'the getter returns a copy of the notice')

  const reset = readPreference(dir)
  assert.equal(reset.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(reset.selection, undefined)
  assert.equal(typeof reset.updatedAt, 'number')
  assert.equal(existsSync(target), true)
  assert.deepEqual(tempFiles(dir), [], 'the reset is atomic and leaves no temporary file')

  clearStoreRecoveryNotice()
  assert.equal(getStoreRecoveryNotice(), undefined)

  // The main file is valid now: loading again returns defaults without creating
  // another backup or a new notice.
  const again = loadStore()
  assert.equal(again.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(again.sessions, {})
  assert.equal(getStoreRecoveryNotice(), undefined)
  assert.deepEqual(corruptBackups(dir), backups, 're-reading does not create or overwrite a backup')
  assert.deepEqual(readFileSync(backupPath), original)
})

test('non-UTF-8 corrupt bytes are backed up byte-for-byte', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  const original = Buffer.from([0x7b, 0xff, 0xfe, 0x00, 0x7d])
  writeFileSync(target, original)

  const store = loadStore()
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(store.sessions, {})
  const backups = corruptBackups(dir)
  assert.equal(backups.length, 1)
  assert.deepEqual(readFileSync(join(dir, backups[0])), original)
  assert.equal(getStoreRecoveryNotice().reason, 'invalid-json')
})

test('a non-object JSON root is treated as corruption for every JSON type', () => {
  for (const [label, text] of [
    ['null', 'null'],
    ['array', '[{"selection":{"provider":"p","model":"m"}}]'],
    ['string', '"just a string"'],
    ['number', '42'],
    ['boolean', 'true'],
  ]) {
    clearStoreRecoveryNotice()
    const dir = tempHome()
    useHome(dir)
    const target = preferencePath(dir)
    const original = Buffer.from(text, 'utf8')
    writeFileSync(target, original)

    const store = loadStore()
    assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION, `${label}: the default store is versioned`)
    assert.deepEqual(store.sessions, {}, `${label}: the default store has empty sessions`)
    assert.equal(store.selection, undefined, `${label}: no fields leak from the corrupt root`)

    const backups = corruptBackups(dir)
    assert.equal(backups.length, 1, `${label}: one backup is created`)
    assert.deepEqual(readFileSync(join(dir, backups[0])), original, `${label}: the backup is byte-exact`)

    const notice = getStoreRecoveryNotice()
    assert.equal(notice.kind, 'corrupt')
    assert.equal(notice.reason, 'invalid-root')
    assert.equal(notice.backupPath, join(dir, backups[0]))

    const reset = readPreference(dir)
    assert.equal(reset.schemaVersion, CURRENT_SCHEMA_VERSION, `${label}: the main file is reset to a valid default`)
  }
})

test('repeated corruption in the same millisecond never overwrites an earlier backup', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  const fixedNow = Date.now()
  const realNow = Date.now
  Date.now = () => fixedNow
  try {
    const firstBytes = Buffer.from('{ first corrupt', 'utf8')
    writeFileSync(target, firstBytes)
    loadStore()
    clearStoreRecoveryNotice()

    const secondBytes = Buffer.from('{ second corrupt', 'utf8')
    writeFileSync(target, secondBytes)
    loadStore()

    const backups = corruptBackups(dir)
    assert.deepEqual(backups, [
      `orchestrator-mode.json.corrupt-${fixedNow}`,
      `orchestrator-mode.json.corrupt-${fixedNow}-2`,
    ])
    assert.deepEqual(readFileSync(join(dir, backups[0])), firstBytes)
    assert.deepEqual(readFileSync(join(dir, backups[1])), secondBytes)
    assert.equal(getStoreRecoveryNotice().backupPath, join(dir, backups[1]))
  } finally {
    Date.now = realNow
  }
})

test('the recovery notice is shared across separate imports of state.js', async () => {
  const dir = tempHome()
  useHome(dir)
  writeFileSync(preferencePath(dir), '{ corrupt', 'utf8')
  loadStore()
  const other = await import('../state.js?recovery-notice-observer=1')
  assert.equal(other.getStoreRecoveryNotice().backupPath, getStoreRecoveryNotice().backupPath)
  other.clearStoreRecoveryNotice()
  assert.equal(getStoreRecoveryNotice(), undefined)
})

test('a missing preference file returns defaults without a notice or file creation', () => {
  const dir = tempHome()
  useHome(dir)

  const store = loadStore()
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(store.selection, undefined)
  assert.deepEqual(store.sessions, {})
  assert.equal(getStoreRecoveryNotice(), undefined)
  assert.deepEqual(readdirSync(dir), [], 'loadStore does not create the preference file')

  const fresh = freshStore()
  assert.equal(fresh.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(readdirSync(dir), [], 'freshStore does not create the preference file')
  assert.equal(getStoreRecoveryNotice(), undefined)
})

test('an empty file still loads as defaults and is backed up as corrupt', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  writeFileSync(target, '')

  const store = loadStore()
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(store.sessions, {})
  const backups = corruptBackups(dir)
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(dir, backups[0])).length, 0)
  assert.equal(getStoreRecoveryNotice().reason, 'invalid-json')
  assert.equal(readPreference(dir).schemaVersion, CURRENT_SCHEMA_VERSION)
})

// ---------------------------------------------------------------------------
// Writing: schemaVersion, preserved fields, atomicity
// ---------------------------------------------------------------------------

test('saveStore writes schemaVersion and keeps every known preference field', () => {
  const dir = tempHome()
  useHome(dir)
  const doc = { ...structuredClone(V07_SAMPLE), schemaVersion: CURRENT_SCHEMA_VERSION }
  const sessions = saveStore(doc)
  assert.deepEqual(Object.keys(sessions).sort(), Object.keys(V07_SAMPLE.sessions).sort())

  const persisted = readPreference(dir)
  assert.equal(persisted.schemaVersion, CURRENT_SCHEMA_VERSION)
  for (const key of Object.keys(V07_SAMPLE)) {
    if (key === 'updatedAt') continue
    assert.deepEqual(persisted[key], V07_SAMPLE[key], `saveStore keeps ${key}`)
  }
  assert.equal(typeof persisted.updatedAt, 'number')
  assert.deepEqual(tempFiles(dir), [], 'no temporary file remains after a successful save')

  const loaded = loadStore()
  assert.equal(loaded.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(loaded.selection, V07_SAMPLE.selection)
  assert.deepEqual(loaded.pricing, V07_SAMPLE.pricing)
  assert.equal(loaded.metrics, V07_SAMPLE.metrics)
  assert.equal(loaded.planPolicy, V07_SAMPLE.planPolicy)
  assert.deepEqual(loaded.secondaryReviewer, V07_SAMPLE.secondaryReviewer)
  assert.deepEqual(loaded.onReviewComplete, V07_SAMPLE.onReviewComplete)
  assert.deepEqual(loaded.profiles, V07_SAMPLE.profiles)
  assert.deepEqual(loaded.sessions, V07_SAMPLE.sessions)
})

test('writeOrchestratorPreference and writeProfiles keep schemaVersion and unrelated preferences', () => {
  const dir = tempHome()
  useHome(dir)
  writeFileSync(preferencePath(dir), JSON.stringify(V07_SAMPLE), 'utf8')

  writeOrchestratorPreference({
    scope: 'global',
    hasSelection: true,
    selection: { provider: 'acme', model: 'new-orchestrator' },
  })
  let persisted = readPreference(dir)
  assert.equal(persisted.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(persisted.selection, { provider: 'acme', model: 'new-orchestrator' })
  for (const key of [
    'executorSelection', 'stallSelection', 'fallbackSelection', 'roleEfforts', 'advanced',
    'profiles', 'requireReview', 'autoStallIntervention', 'pricing', 'metrics', 'planPolicy',
    'secondaryReviewer', 'onReviewComplete',
  ]) {
    assert.deepEqual(persisted[key], V07_SAMPLE[key], `${key} survives writeOrchestratorPreference`)
  }

  const written = writeProfiles([
    {
      name: 'Pair A',
      orchestrator: { provider: 'acme', model: 'orch-a' },
      executor: { provider: 'acme', model: 'exec-a' },
    },
  ])
  assert.equal(written.length, 1)
  assert.equal(written[0].name, 'Pair A')
  persisted = readPreference(dir)
  assert.equal(persisted.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(persisted.profiles.length, 1)
  assert.equal(persisted.profiles[0].name, 'Pair A')
  for (const key of ['selection', 'executorSelection', 'pricing', 'metrics', 'planPolicy', 'secondaryReviewer', 'onReviewComplete']) {
    const expected = key === 'selection' ? { provider: 'acme', model: 'new-orchestrator' } : V07_SAMPLE[key]
    assert.deepEqual(persisted[key], expected, `${key} survives writeProfiles`)
  }
  assert.equal(getStoreRecoveryNotice(), undefined, 'normal preference writes publish no recovery notice')
})

test('a future-version document is served conservatively and never downgraded on save', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  const futureVersion = CURRENT_SCHEMA_VERSION + 7
  const future = {
    schemaVersion: futureVersion,
    selection: { provider: 'acme', model: 'future-orch' },
    sessions: {
      'future-session': {
        selection: { provider: 'acme', model: 'future-session-model' },
        updatedAt: 1700000000000,
      },
    },
    futureOnly: { feature: 'new' },
    futureList: [1, 2, 3],
    updatedAt: 1700000000100,
  }
  const bytes = Buffer.from(JSON.stringify(future, null, 2), 'utf8')
  writeFileSync(target, bytes)

  const loaded = loadStore()
  assert.equal(loaded.schemaVersion, futureVersion)
  assert.deepEqual(loaded.selection, future.selection)
  assert.deepEqual(loaded.sessions['future-session'].selection, future.sessions['future-session'].selection)
  assert.deepEqual(readFileSync(target), bytes, 'loading a future version does not rewrite the file')
  assert.equal(getStoreRecoveryNotice(), undefined)

  const fresh = freshStore()
  assert.equal(fresh.schemaVersion, futureVersion)
  assert.deepEqual(readFileSync(target), bytes, 'freshStore does not downgrade the file either')

  saveStore(loaded)
  const persisted = readPreference(dir)
  assert.equal(persisted.schemaVersion, futureVersion, 'saveStore keeps a future schemaVersion')
  assert.deepEqual(persisted.selection, future.selection)
  assert.deepEqual(persisted.futureOnly, future.futureOnly, 'unknown future fields survive a save')
  assert.deepEqual(persisted.futureList, future.futureList)
  assert.equal(loadStore().schemaVersion, futureVersion)

  writeOrchestratorPreference({
    scope: 'global',
    hasSelection: true,
    selection: { provider: 'acme', model: 'changed' },
  })
  const afterWrite = readPreference(dir)
  assert.equal(afterWrite.schemaVersion, futureVersion)
  assert.deepEqual(afterWrite.futureOnly, future.futureOnly)
  assert.deepEqual(afterWrite.selection, { provider: 'acme', model: 'changed' })
})

test('saveStore still prunes sessions while keeping schemaVersion', () => {
  const dir = tempHome()
  useHome(dir)
  const sessions = {}
  for (let index = 0; index < 205; index += 1) {
    sessions[`s-${index}`] = {
      selection: { provider: 'acme', model: `m-${index}` },
      updatedAt: index,
    }
  }
  const kept = saveStore({ schemaVersion: CURRENT_SCHEMA_VERSION, sessions })
  assert.equal(Object.keys(kept).length, 200)
  const persisted = readPreference(dir)
  assert.equal(persisted.schemaVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(Object.keys(persisted.sessions).length, 200)
  assert.ok(persisted.sessions['s-204'])
  assert.equal(persisted.sessions['s-0'], undefined)
})

test('a failed atomic write leaves the previous document intact and removes its temporary file', () => {
  const dir = tempHome()
  useHome(dir)
  saveStore({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    selection: { provider: 'acme', model: 'before' },
    sessions: {},
  })
  const target = preferencePath(dir)
  const before = readFileSync(target)

  assert.throws(() => saveStore({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    selection: { provider: 'acme', model: 'after' },
    pricing: { 'acme/model': { input: 1n, output: 2n } },
    sessions: {},
  }), TypeError)
  assert.deepEqual(readFileSync(target), before, 'the target is not partially overwritten')
  assert.deepEqual(tempFiles(dir), [], 'the temporary file is cleaned up')
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).selection.model, 'before')
})

test('a failed rename cleans up the temporary file and leaves the target untouched', () => {
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  mkdirSync(target)
  writeFileSync(join(target, 'keep.txt'), 'keep', 'utf8')

  assert.throws(() => saveStore({ schemaVersion: CURRENT_SCHEMA_VERSION, sessions: {} }))
  assert.deepEqual(readdirSync(target), ['keep.txt'], 'the target path is untouched')
  assert.deepEqual(tempFiles(dir), [], 'the temporary file is cleaned up after a failed rename')
})

test('a read-only preference directory leaves the original bytes untouched', t => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    t.skip('directory permissions do not block writes for this platform/user')
    return
  }
  const dir = tempHome()
  useHome(dir)
  saveStore({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    selection: { provider: 'acme', model: 'keep' },
    sessions: {},
  })
  const target = preferencePath(dir)
  const before = readFileSync(target)
  chmodSync(dir, 0o500)
  try {
    assert.throws(() => saveStore({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      selection: { provider: 'acme', model: 'lost' },
      sessions: {},
    }))
    assert.deepEqual(readFileSync(target), before, 'the original target is untouched when the temp file cannot be written')
    assert.deepEqual(tempFiles(dir), [], 'no temporary file is left behind')
  } finally {
    chmodSync(dir, 0o700)
  }
})

test('when the corrupt backup cannot be written, the original is preserved and the notice explains it', t => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    t.skip('directory permissions do not block writes for this platform/user')
    return
  }
  const dir = tempHome()
  useHome(dir)
  const target = preferencePath(dir)
  const original = Buffer.from('{ definitely not json', 'utf8')
  writeFileSync(target, original)
  chmodSync(dir, 0o500)
  try {
    const store = loadStore()
    assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION)
    assert.deepEqual(store.sessions, {})
    assert.deepEqual(readFileSync(target), original, 'the unbacked-up original is never overwritten')
    assert.deepEqual(corruptBackups(dir), [], 'no backup file could be created in the read-only directory')
    const notice = getStoreRecoveryNotice()
    assert.equal(notice.kind, 'corrupt')
    assert.equal(notice.backupPath, undefined)
    assert.ok(notice.message.includes('备份原文件失败'))
  } finally {
    chmodSync(dir, 0o700)
  }
})
