import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-mode-test-'))

// Symlink creation needs extra privileges on some Windows runners. Skip only
// the affected assertion there; all other platforms still fail loudly.
function symlinkForTest(target, path, type) {
  try {
    symlinkSync(target, path, type)
    return true
  } catch (error) {
    if (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EACCES')) return false
    throw error
  }
}

const { apply, inject: rootInject, parseReviewVerdict, formatCallUsage, unquoteGitPath, diffChunkPath, prioritizeDiff } = await import('../index.js')
const {
  cacheHitRate,
  emptyUsage,
  getLiveStatus,
  getSessionOrchestration,
  getTaskUsage,
  loadStore,
  recordOrchestratorUsage,
  totalInputTokens,
  usageLine,
} = await import('../state.js')

assert.deepEqual(rootInject, [])

// 0. Unit tests for structured review verdict parsing & gate enforcement
{
  const passRes = parseReviewVerdict('```json\n{"verdict":"pass","summary":"All good","findings":[]}\n```')
  assert.equal(passRes.ok, true)
  assert.equal(passRes.verdict, 'pass')

  // Even if model wrote "pass", a blocker/major forces fail
  const forcedFail = parseReviewVerdict(JSON.stringify({
    verdict: 'pass',
    summary: 'Looks fine mostly',
    findings: [{ severity: 'major', file: 'src/a.js', line: 12, problem: 'Missing error check', fix: 'Throw on invalid id' }],
  }))
  assert.equal(forcedFail.ok, true)
  assert.equal(forcedFail.verdict, 'fail')

  // Fail without findings synthesizes a major finding so the gate stays locked
  const syntheticFail = parseReviewVerdict(JSON.stringify({ verdict: 'fail', summary: 'Broken build', findings: [] }))
  assert.equal(syntheticFail.ok, true)
  assert.equal(syntheticFail.verdict, 'fail')
  assert.equal(syntheticFail.findings.length, 1)
  assert.equal(syntheticFail.findings[0].severity, 'major')

  // Minor-only normalizes to pass_with_notes
  const notesRes = parseReviewVerdict(JSON.stringify({
    verdict: 'pass',
    summary: 'Works well',
    findings: [{ severity: 'nit', problem: 'Typo in comment' }],
  }))
  assert.equal(notesRes.ok, true)
  assert.equal(notesRes.verdict, 'pass_with_notes')

  // Invalid JSON fails safely
  const badRes = parseReviewVerdict('Looks good to me!')
  assert.equal(badRes.ok, false)

  // A fenced JSON whose problem text itself contains a fenced code block must
  // parse on the first try instead of failing and paying a JSON repair call.
  const nestedFence = parseReviewVerdict('```json\n' + JSON.stringify({
    verdict: 'pass_with_notes',
    summary: 'Mostly fine',
    findings: [{ severity: 'minor', problem: 'Use ```js\nreturn 1\n``` here' }],
  }) + '\n```')
  assert.equal(nestedFence.ok, true)
  assert.ok(nestedFence.findings[0].problem.includes('return 1'))

  // requirementChecks[].status === 'missing' locks the gate even when the model
  // claims pass/pass_with_notes and forgot to add a blocker/major finding.
  const missingGate = parseReviewVerdict(JSON.stringify({
    verdict: 'pass_with_notes',
    summary: 'Almost done',
    requirementChecks: [{ requirement: 'Add a unit test', status: 'missing', evidence: 'no test output' }],
    findings: [],
  }))
  assert.equal(missingGate.ok, true)
  assert.equal(missingGate.verdict, 'fail')
  assert.ok(missingGate.findings.some(f => f.severity === 'major' && f.problem.includes('Add a unit test')))
}

// 1. Setup mocked Host ctx
const tools = new Map()
const handlers = new Map()

let mockSupportsImages = false
// Models the mock Host reports as unavailable (quota/timeout style failure).
let failModels = new Set()
// Models whose `prepareCall` hangs until aborted (an interrupt during prepare).
let hangPrepareModels = new Set()
let nextLlmResponse = '**Goal & Constraints**\nBuild retry.\n\n**Execution Plan**\n1. Edit upload.ts\n2. Run tests'
let lastStreamOptions
// Every `prepareCall` config in call order, so per-role effort routing can be
// asserted from the real invocation path.
const prepareConfigs = []
let streamDelayMs = 0
let streamHook
const streamSessions = []
const responseQueue = []

const ctx = {
  tools: {
    register: (definition) => { tools.set(definition.name, definition) },
  },
  get(name) {
    if (name === 'systemPrompt') return { section: () => () => {} }
    if (name === 'userQuestions') {
      return {
        askTimed: async () => ({ answers: [{ id: 'orchestrator-model', selected: ['TopTier · mock'], custom: undefined }] }),
      }
    }
    if (name === 'attachments') {
      return {
        async admitPromptContent(parts) {
          return parts.map(part => part.type === 'image'
            ? {
                type: 'image',
                attachment: {
                  attachmentId: 'sha256:attached-shot',
                  mediaType: part.mediaType,
                  bytes: 120,
                  width: 12,
                  height: 10,
                },
              }
            : part)
        },
      }
    }
    if (name === 'llm') return ctx.llm
    return undefined
  },
  effect(fn) { fn(); return () => {} },
  inject(deps, fn) {
    if (deps.includes('tools')) fn(ctx)
  },
  on(event, fn) {
    if (!handlers.has(event)) handlers.set(event, [])
    handlers.get(event).push(fn)
    return () => {}
  },
}

ctx.llm = {
  listProviders: () => [{ id: 'mock', name: 'Mock' }],
  listModels: async () => [
    { id: 'top-tier', name: 'TopTier', inputModalities: ['text', 'image'] },
    { id: 'fast-exec', name: 'FastExec' },
  ],
  resolveModelInfo: async (provider, model) => ({
    provider,
    id: model,
    name: model,
    context: { contextWindow: 64000 },
    inputModalities: model === 'top-tier' ? ['text', 'image'] : ['text'],
    reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
  }),
  prepareCall: async (config, signal) => {
    prepareConfigs.push({ ...config })
    if (failModels.has(config.model)) throw new Error(`model ${config.model} is unavailable`)
    if (hangPrepareModels.has(config.model)) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 4000)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('aborted'))
        }, { once: true })
      })
    }
    return {
      config: { ...config, reasoningEffort: config.reasoningEffort ?? 'high' },
      context: { contextWindow: 64000 },
    inputModalities: mockSupportsImages ? ['text', 'image'] : ['text'],
    stream: async function* (options) {
      lastStreamOptions = options
      streamSessions.push(options.sessionId)
      if (typeof streamHook === 'function') {
        const hook = streamHook
        streamHook = undefined
        await hook(options)
      }
      if (streamDelayMs > 0) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, streamDelayMs)
          options.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      const responseText = responseQueue.length > 0 ? responseQueue.shift() : nextLlmResponse
      yield { type: 'text-delta', index: 0, text: responseText }
      yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 60, cacheReadTokens: 100 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  },
}

apply(ctx, { maxReviewRounds: 3, diffMaxChars: 4000 })

for (const toolName of ['orchestrator_plan', 'orchestrator_decide', 'orchestrator_review', 'orchestrator_select', 'orchestrator_models']) {
  assert.ok(tools.has(toolName), `missing tool ${toolName}`)
}

// Create a real temp git repo for ground-truth diff & fingerprint checks
const repoDir = mkdtempSync(join(tmpdir(), 'orch-repo-'))
execFileSync('git', ['init'], { cwd: repoDir })
execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
writeFileSync(join(repoDir, 'app.js'), 'export const add = (a, b) => a + b\n', 'utf8')
execFileSync('git', ['add', '.'], { cwd: repoDir })
execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

const sampleImage = { attachmentId: 'sha256:1234', mediaType: 'image/png', width: 50, height: 50, bytes: 200 }

const agent = {
  id: 'session-orch-1',
  steered: [],
  steer(msg) { this.steered.push(msg) },
  session: {
    header: { id: 'session-orch-1', cwd: repoDir },
    deriveMessages: () => ([
      { role: 'system', content: [{ type: 'text', text: 'System prompt' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Add subtract(a, b) to app.js and test it.' },
          { type: 'image', attachment: sampleImage },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading app.js now.' },
          { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"app.js"}' },
        ],
      },
      {
        role: 'tool',
        source: { callId: 'c1' },
        content: [{ type: 'text', text: 'HUGE_FILE_DUMP_SHOULD_NOT_BE_REPLAYED_IN_FULL' }],
      },
    ]),
  },
}

// 1z. A model picked in one conversation must not re-point another conversation.
// Switching models in a fresh chat used to write the *global* default, so
// returning to an older chat showed the newer chat's model instead of its own.
{
  const { writeOrchestratorPreference, resolveEffectiveConfig, freshStore } = await import('../state.js')
  const OLD = 'session-scope-old'
  const NEW = 'session-scope-new'

  // Both conversations carry their own pick; neither may see the other's.
  writeOrchestratorPreference({
    scope: 'session', sessionId: OLD, hasSelection: true,
    selection: { provider: 'p', model: 'old-model' },
  })
  writeOrchestratorPreference({
    scope: 'session', sessionId: NEW, hasSelection: true,
    selection: { provider: 'p', model: 'new-model' },
  })
  assert.equal(resolveEffectiveConfig(freshStore(), OLD).selection.model, 'old-model',
    'the older conversation keeps its own model')
  assert.equal(resolveEffectiveConfig(freshStore(), NEW).selection.model, 'new-model')

  // Promoting a choice to the default freezes conversations that were inheriting
  // it, so only chats started afterwards pick up the new default.
  const INHERIT = 'session-scope-inherit'
  const FRESH = 'session-scope-fresh'
  writeOrchestratorPreference({
    scope: 'session', sessionId: INHERIT, hasSelection: true,
    selection: { provider: 'p', model: 'inherited-model' },
  })
  writeOrchestratorPreference({
    scope: 'session', sessionId: FRESH, hasSelection: true, alsoSetDefault: true,
    selection: { provider: 'p', model: 'promoted-model' },
  })
  assert.equal(resolveEffectiveConfig(freshStore(), INHERIT).selection.model, 'inherited-model',
    'an in-flight conversation is not re-pointed by a default change')
  assert.equal(resolveEffectiveConfig(freshStore(), 'session-scope-later').selection.model, 'promoted-model',
    'conversations started afterwards inherit the new default')

  // The pure-inheritance case: a conversation that never picked a model of its
  // own inherits the global default, and a later default change must freeze it
  // at the value it was actually using rather than silently re-pointing it.
  const INHERITING = 'session-scope-inheriting'
  writeOrchestratorPreference({ scope: 'session', sessionId: INHERITING, requireReview: true })
  assert.equal(resolveEffectiveConfig(freshStore(), INHERITING).selectionScope, 'global',
    'an unpicked conversation inherits the global default')
  writeOrchestratorPreference({
    scope: 'session', sessionId: 'session-scope-promoter', hasSelection: true, alsoSetDefault: true,
    selection: { provider: 'p', model: 'next-default' },
  })
  const frozen = resolveEffectiveConfig(freshStore(), INHERITING)
  assert.equal(frozen.selection.model, 'promoted-model',
    'the inheriting conversation is frozen at the default it was using')
  assert.equal(frozen.selectionScope, 'session', 'the frozen value is stored as a session entry')
  assert.equal(loadStore().sessions[INHERITING].pinnedAt !== undefined, true, 'the entry records why it froze')
}

// 2. Select Orchestrator & Executor via orchestrator_select
const selOrch = await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  reasoningEffort: 'high',
  scope: 'session',
  userNamed: true,
}, { agent, callId: 'sel-1' })
assert.equal(selOrch.selection.model, 'top-tier')
assert.equal(selOrch.scope, 'session')

const selExec = await tools.get('orchestrator_select').execute({
  role: 'executor',
  provider: 'mock',
  model: 'fast-exec',
  reasoningEffort: 'low',
  scope: 'global',
  userNamed: true,
}, { agent, callId: 'sel-2' })
assert.equal(selExec.selection.model, 'fast-exec')
assert.equal(loadStore().executorSelection.model, 'fast-exec')

// 3. orchestrator_models reports both selections
const modelsInfo = await tools.get('orchestrator_models').execute({}, { agent })
assert.equal(modelsInfo.orchestrator.model, 'top-tier')
assert.equal(modelsInfo.executor.model, 'fast-exec')

// 4. orchestrator_plan sends compact digest (preserves user requirements, omits raw tool dump) + forwards images when supported
mockSupportsImages = true
const planOut = await tools.get('orchestrator_plan').execute({
  summary: 'app.js exports add(a, b).',
  relevantFiles: ['app.js'],
  openQuestions: ['Keep named export?'],
}, { agent })
assert.equal(planOut.model, 'top-tier')
assert.ok(planOut.plan.includes('Execution Plan'))
const bodySent = lastStreamOptions.messages[0].content[0].text
assert.ok(bodySent.includes('Add subtract(a, b) to app.js'))
assert.ok(!bodySent.includes('HUGE_FILE_DUMP_SHOULD_NOT_BE_REPLAYED_IN_FULL'))
assert.equal(lastStreamOptions.messages[0].content.some(c => c.type === 'image'), true)

// 5. orchestrator_decide updates decisions
nextLlmResponse = 'Keep named export `subtract` alongside `add`.'
const decideOut = await tools.get('orchestrator_decide').execute({
  question: 'Named export vs default export?',
  options: ['Named export', 'Default export'],
}, { agent })
assert.ok(decideOut.decision.includes('Keep named export'))

// 6. Read-only shell call must NOT dirty workspace or trigger review gate
const runToolExec = handlers.get('tools/execute')[0]
const runTurnStopping = handlers.get('agent/turn-stopping')[0]

await runToolExec({ agent, name: 'bash', arguments: {} }, async () => ({ isError: false }))
await runTurnStopping({ agent, turn: 1 })
assert.equal(agent.steered.length, 0)

// 7. File mutation marks workspace dirty -> turn-stopping steers with plugin:orchestrator-mode notice
writeFileSync(join(repoDir, 'app.js'), 'export const add = (a, b) => a + b\nexport const subtract = (a, b) => a - b\n', 'utf8')
// A 0.2.x execution object still carries `args`; 0.3 renamed the field to
// `arguments`. Both must record the touched file, so this legacy shape stays.
await runToolExec({ agent, name: 'edit', args: {} }, async () => ({ isError: false }))
await runTurnStopping({ agent, turn: 1 })
assert.equal(agent.steered.length, 1)
assert.equal(agent.steered[0].source.kind, 'plugin:orchestrator-mode')
assert.equal(agent.steered[0].source.form, 'notice')

// 8. orchestrator_review returning FAIL keeps quality gate locked across turn-stopping
nextLlmResponse = JSON.stringify({
  verdict: 'fail',
  summary: 'Missing unit test for subtract.',
  requirementChecks: [{ requirement: 'test it', status: 'missing', evidence: 'no test output' }],
  findings: [{ severity: 'major', file: 'app.js', problem: 'No test covers subtract', fix: 'Add test and run node --test' }],
})
const failReview = await tools.get('orchestrator_review').execute({
  summary: 'Added subtract',
  verification: 'none yet',
}, { agent })
assert.equal(failReview.verdict, 'fail')
assert.ok(lastStreamOptions.messages[0].content[0].text.includes('export const subtract'))

await runTurnStopping({ agent, turn: 1 })
assert.equal(agent.steered.length, 2)
assert.ok(agent.steered[1].content[0].text.includes('No test covers subtract'))

// 9. orchestrator_review returning PASS unlocks gate
nextLlmResponse = JSON.stringify({
  verdict: 'pass',
  summary: 'All requirements satisfied and tested.',
  requirementChecks: [{ requirement: 'subtract + test', status: 'satisfied', evidence: 'node --test passed' }],
  findings: [],
})
const passReview = await tools.get('orchestrator_review').execute({
  summary: 'Added subtract and test',
  verification: 'node --test -> 2 passed',
}, { agent })
assert.equal(passReview.verdict, 'pass')
assert.equal(passReview.usage, '300 in / 60 out (33% cached)')
assert.equal(lastStreamOptions.sessionId, 'session-orch-1#orch-r1')
assert.equal(lastStreamOptions.messages.length, 3, 're-review continues the multi-turn review thread')
assert.equal(lastStreamOptions.messages[0].role, 'user')
assert.equal(lastStreamOptions.messages[1].role, 'assistant')
assert.equal(lastStreamOptions.messages[2].role, 'user')
assert.ok(!lastStreamOptions.messages[2].content[0].text.includes('[user requirements]'), 'follow-up u2 omits duplicated requirements')
assert.ok(!lastStreamOptions.messages[2].content.some(c => c.type === 'image'), 'follow-up u2 does not re-attach digest images')
assert.equal(getLiveStatus('session-orch-1').status, 'review_pass')

await runTurnStopping({ agent, turn: 1 })
assert.equal(agent.steered.length, 2) // no additional steer!

// 10. Stall intervention on 2 consecutive tool failures
const runPreStep = handlers.get('agent/pre-step')[0]
await runToolExec({ agent, name: 'bash' }, async () => ({ isError: true }))
await runToolExec({ agent, name: 'bash' }, async () => ({ isError: true }))
nextLlmResponse = 'Check the export name in app.js before re-running.'
const preStepDecision = await runPreStep({ agent, step: 5 }, async () => ({ kind: 'enter', messages: [] }))
assert.equal(preStepDecision.messages.length, 1)
assert.equal(preStepDecision.messages[0].source.kind, 'plugin:orchestrator-mode')
assert.equal(preStepDecision.messages[0].source.form, 'notice')

// 11. User message interrupts in-flight Orchestrator call
streamDelayMs = 5000
const onInbox = handlers.get('agent/inbox/inserted')[0]
const pendingPlan = tools.get('orchestrator_plan').execute({ summary: 'slow call' }, { agent })
setTimeout(() => {
  onInbox({ agent, message: { role: 'user', source: { kind: 'user' } } })
}, 30)
const interrupted = await pendingPlan
assert.equal(interrupted.interrupted, true)
streamDelayMs = 0

// 12. Task usage ledger tracked accurately
const usage = getTaskUsage('session-orch-1')
assert.ok(usage.calls >= 4)
assert.ok(usage.input > 0)

// 13. Non-git workspace mutation detection
const nonGitDir = mkdtempSync(join(tmpdir(), 'orch-nongit-'))
writeFileSync(join(nonGitDir, 'notes.txt'), 'v1', 'utf8')
const nonGitAgent = {
  id: 'session-nongit',
  steered: [],
  steer(msg) { this.steered.push(msg) },
  session: { header: { id: 'session-nongit', cwd: nonGitDir }, deriveMessages: () => [] },
}
await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  scope: 'session',
  userNamed: true,
}, { agent: nonGitAgent, callId: 'ng-sel' })
await runToolExec({ agent: nonGitAgent, name: 'bash' }, async () => ({ isError: false }))
await runTurnStopping({ agent: nonGitAgent, turn: 1 })
assert.equal(nonGitAgent.steered.length, 0) // read-only bash did not change fs snapshot

await runToolExec({ agent: nonGitAgent, name: 'bash' }, async () => {
  writeFileSync(join(nonGitDir, 'notes.txt'), 'v2-changed', 'utf8')
  return { isError: false }
})
await runTurnStopping({ agent: nonGitAgent, turn: 1 })
assert.equal(nonGitAgent.steered.length, 1) // fs snapshot detected file change!

// 14. Untracked new files reach the reviewer as source, not just a path
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'New file reviewed.', findings: [] })
writeFileSync(join(repoDir, 'brand-new.js'), 'export const NEW_FILE_MARKER = 42\n', 'utf8')
await tools.get('orchestrator_review').execute({
  summary: 'Added brand-new.js',
  verification: 'node --test',
}, { agent })
const untrackedMsg = lastStreamOptions.messages.at(-1)
const untrackedBody = untrackedMsg.content[0].text
assert.ok(untrackedBody.includes('+++ b/brand-new.js'), 'untracked file header present')
assert.ok(untrackedBody.includes('NEW_FILE_MARKER'), 'untracked file content present')

// 15. An unborn repository (no first commit) still sends its staged diff
const unbornDir = mkdtempSync(join(tmpdir(), 'orch-unborn-'))
execFileSync('git', ['init'], { cwd: unbornDir })
writeFileSync(join(unbornDir, 'staged.js'), 'export const STAGED_MARKER = 7\n', 'utf8')
execFileSync('git', ['add', '.'], { cwd: unbornDir })
const unbornAgent = {
  id: 'session-unborn',
  steered: [],
  steer(msg) { this.steered.push(msg) },
  session: {
    header: { id: 'session-unborn', cwd: unbornDir },
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Commit the first file' }] }],
  },
}
await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  scope: 'session',
  userNamed: true,
}, { agent: unbornAgent, callId: 'unborn-sel' })
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Staged first commit reviewed.', findings: [] })
await tools.get('orchestrator_review').execute({ summary: 'stage', verification: 'git status' }, { agent: unbornAgent })
const unbornBody = lastStreamOptions.messages[0].content[0].text
assert.ok(unbornBody.includes('STAGED_MARKER'), 'staged content of an unborn repository is sent')

// 15b. v0.6.4 #7: in an unborn repository one file can be staged and then
// modified again, so its diff appears twice. Both halves must be kept, or the
// next incremental review compares against the wrong baseline and misses the
// working-tree change.
const unbornBothDir = mkdtempSync(join(tmpdir(), 'orch-unborn-both-'))
execFileSync('git', ['init'], { cwd: unbornBothDir })
writeFileSync(join(unbornBothDir, 'both.js'), 'export const STAGED_HALF = "v1"\n', 'utf8')
execFileSync('git', ['add', '.'], { cwd: unbornBothDir })
writeFileSync(join(unbornBothDir, 'both.js'), 'export const WORK_HALF = "v2"\n', 'utf8')
const unbornBothAgent = {
  id: 'session-unborn-both',
  steered: [],
  steer(message) { this.steered.push(message) },
  session: {
    header: { id: 'session-unborn-both', cwd: unbornBothDir },
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'First commit with both halves' }] }],
  },
}
await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  scope: 'session',
  userNamed: true,
}, { agent: unbornBothAgent, callId: 'unborn-both-sel' })
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Both halves reviewed.', findings: [] })
await tools.get('orchestrator_review').execute({ summary: 'both halves', verification: 'git status' }, { agent: unbornBothAgent })
const unbornBothBody = lastStreamOptions.messages[0].content[0].text
assert.ok(unbornBothBody.includes('STAGED_HALF'), 'the staged half of the same file is sent')
assert.ok(unbornBothBody.includes('WORK_HALF'), 'the working half of the same file is sent')

// Only the working tree changes; the staged content stays byte-identical.
writeFileSync(join(unbornBothDir, 'both.js'), 'export const WORK_HALF = "v3"\n', 'utf8')
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Working change reviewed.', findings: [] })
await tools.get('orchestrator_review').execute({ summary: 'working change', verification: 'git status' }, { agent: unbornBothAgent })
const unbornBothSecond = lastStreamOptions.messages.at(-1).content[0].text
assert.ok(unbornBothSecond.includes('since the previous review round'), 'the second review is incremental')
assert.ok(unbornBothSecond.includes('WORK_HALF = "v3"'), 'the changed working half is detected after staging the same file')

// 16. Screenshots become real image attachments; unsafe paths degrade to a note
writeFileSync(join(repoDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]))
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Visual review done.', findings: [] })
await tools.get('orchestrator_review').execute({
  summary: 'UI work',
  verification: 'render check',
  screenshots: ['shot.png', '../outside.png'],
}, { agent })
const screenshotContent = lastStreamOptions.messages.at(-1).content
assert.ok(
  screenshotContent.some(part => part.type === 'image' && part.attachment?.attachmentId === 'sha256:attached-shot'),
  'screenshot becomes a durable image attachment',
)
const screenshotBody = screenshotContent[0].text
assert.ok(screenshotBody.includes('Attached 1 screenshot image(s)'))
assert.ok(screenshotBody.includes('outside the working directory'))

// 16b. v0.6.4 #9: a symlink inside the workspace that points at an image
// outside it must not bypass the directory boundary.
const outsideShotDir = mkdtempSync(join(tmpdir(), 'orch-outside-shot-'))
writeFileSync(join(outsideShotDir, 'external.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]))
if (symlinkForTest(join(outsideShotDir, 'external.png'), join(repoDir, 'linked-shot.png'))) {
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Symlink refused.', findings: [] })
  await tools.get('orchestrator_review').execute({
    summary: 'Symlinked shot',
    verification: 'render check',
    screenshots: ['linked-shot.png'],
  }, { agent })
  const symlinkReview = lastStreamOptions.messages.at(-1)
  const symlinkText = symlinkReview.content[0].text
  assert.ok(symlinkText.includes('linked-shot.png (outside the working directory)'), 'a symlink escaping the workspace is refused')
  assert.equal(symlinkReview.content.some(part => part.type === 'image'), false, 'no image from outside the workspace is attached')
}

// 17. A new user message resets the per-turn review budget
const turnMessages = [{ role: 'user', content: [{ type: 'text', text: 'First task' }] }]
const turnAgent = {
  id: 'session-turns',
  steered: [],
  steer(msg) { this.steered.push(msg) },
  session: { header: { id: 'session-turns', cwd: repoDir }, deriveMessages: () => turnMessages },
}
await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  scope: 'session',
  userNamed: true,
}, { agent: turnAgent, callId: 'turn-sel' })
nextLlmResponse = JSON.stringify({
  verdict: 'fail',
  summary: 'Not yet.',
  findings: [{ severity: 'major', problem: 'Missing edge case' }],
})
const firstTurnReview = await tools.get('orchestrator_review').execute(
  { summary: 'wip', verification: 'none' },
  { agent: turnAgent },
)
assert.equal(firstTurnReview.round, 1)
turnMessages.push({ role: 'user', content: [{ type: 'text', text: 'Also handle the empty input' }] })
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Done.', findings: [] })
const secondTurnReview = await tools.get('orchestrator_review').execute(
  { summary: 'done', verification: 'node --test' },
  { agent: turnAgent },
)
assert.equal(secondTurnReview.round, 1, 'a new turn restarts the review round counter')

// 18. Stall diagnosis names every failing tool instead of only the last error
const stallMessages = [
  { role: 'user', content: [{ type: 'text', text: 'Fix the failing build' }] },
  { role: 'assistant', content: [{ type: 'tool-call', id: 'e1', name: 'bash', arguments: '{}' }] },
  { role: 'tool', toolCallId: 'e1', isError: true, content: [{ type: 'text', text: 'FIRST_FAILURE_DETAIL' }] },
  { role: 'assistant', content: [{ type: 'tool-call', id: 'e2', name: 'grep', arguments: '{}' }] },
  { role: 'tool', toolCallId: 'e2', isError: true, content: [{ type: 'text', text: 'SECOND_FAILURE_DETAIL' }] },
]
const stallAgent = {
  id: 'session-stall',
  steered: [],
  steer(msg) { this.steered.push(msg) },
  session: { header: { id: 'session-stall', cwd: repoDir }, deriveMessages: () => stallMessages },
}
await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  scope: 'session',
  userNamed: true,
}, { agent: stallAgent, callId: 'stall-sel' })
await runToolExec({ agent: stallAgent, name: 'read' }, async () => ({ isError: true }))
await runToolExec({ agent: stallAgent, name: 'read' }, async () => ({ isError: true }))
nextLlmResponse = 'Inspect the failing command before retrying.'
const stallDecision = await runPreStep({ agent: stallAgent, step: 4 }, async () => ({ kind: 'enter', messages: [] }))
assert.equal(stallDecision.messages.length, 1)
const stallBody = lastStreamOptions.messages[0].content[0].text
assert.ok(stallBody.includes('[bash error]'), 'first failing tool is named')
assert.ok(stallBody.includes('[grep error]'), 'second failing tool is named')
assert.ok(
  stallBody.includes('FIRST_FAILURE_DETAIL') && stallBody.includes('SECOND_FAILURE_DETAIL'),
  'both consecutive failures are sent',
)

// 19. Orchestrator model metadata is resolved once per model through the shared
// cache, and the model listing reuses the same bounded resolution path.
const { cachedModelInfo, mapWithConcurrency } = await import('../model-catalogue.js')
const infoCalls = []
const infoLlm = {
  resolveModelInfo: async (provider, model) => {
    infoCalls.push(`${provider}/${model}`)
    return await ctx.llm.resolveModelInfo(provider, model)
  },
}
const firstInfo = await cachedModelInfo(infoLlm, 'mock-cache', 'probe-model')
assert.equal(firstInfo.context.contextWindow, 64000)
await cachedModelInfo(infoLlm, 'mock-cache', 'probe-model')
assert.equal(infoCalls.length, 1, 'the cached metadata is reused')

infoCalls.length = 0
const resolved = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (value) => {
  await cachedModelInfo(infoLlm, 'mock-cache', 'probe-model')
  return value
})
assert.deepEqual(resolved, [1, 2, 3, 4, 5, 6, 7, 8], 'order is preserved')
assert.equal(infoCalls.length, 0, 'the concurrency pool also reads the cache')

const modelsListing = await tools.get('orchestrator_models').execute({}, { agent })
assert.ok(modelsListing.providers.some(provider => provider.models.some(model => model.model === 'top-tier')))

// 20. The review diff budget keeps focus areas and files edited this turn
const budgetRepo = mkdtempSync(join(tmpdir(), 'orch-budget-'))
execFileSync('git', ['init'], { cwd: budgetRepo })
execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: budgetRepo })
execFileSync('git', ['config', 'user.name', 'Test'], { cwd: budgetRepo })
writeFileSync(join(budgetRepo, 'aaa-unrelated.js'), 'export const BASE_A = 1\n', 'utf8')
writeFileSync(join(budgetRepo, 'zzz-touched.js'), 'export const BASE_Z = 1\n', 'utf8')
execFileSync('git', ['add', '.'], { cwd: budgetRepo })
execFileSync('git', ['commit', '-m', 'init'], { cwd: budgetRepo })
writeFileSync(join(budgetRepo, 'aaa-unrelated.js'), `// ${'A'.repeat(4000)}\nexport const BASE_A = 2\n`, 'utf8')
writeFileSync(join(budgetRepo, 'zzz-touched.js'), `// ${'Z'.repeat(1500)}\nexport const TOUCHED_MARKER = 2\n`, 'utf8')

const budgetMessages = [{ role: 'user', content: [{ type: 'text', text: 'Update both files' }] }]
const budgetAgent = {
  id: 'session-budget',
  steered: [],
  steer(msg) { this.steered.push(msg) },
  session: {
    header: { id: 'session-budget', cwd: budgetRepo },
    deriveMessages: () => budgetMessages,
  },
}
await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  scope: 'session',
  userNamed: true,
}, { agent: budgetAgent, callId: 'budget-sel' })

nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Focus reviewed.', findings: [] })
await tools.get('orchestrator_review').execute({
  summary: 'focus review',
  verification: 'none',
  focus: ['zzz-touched.js'],
}, { agent: budgetAgent })
const focusBody = lastStreamOptions.messages[0].content[0].text
assert.ok(focusBody.includes('TOUCHED_MARKER'), 'a focus file stays inside the diff budget')
assert.ok(!focusBody.includes('A'.repeat(200)), 'an unrelated pre-existing change is trimmed')

// The same protection follows a file the Executor actually edited this turn:
// a re-review sends only what changed, and the edited file still wins the budget.
writeFileSync(join(budgetRepo, 'aaa-unrelated.js'), `// ${'A'.repeat(4000)}\nexport const BASE_A = 3\n`, 'utf8')
writeFileSync(join(budgetRepo, 'zzz-touched.js'), `// ${'Z'.repeat(1500)}\nexport const TOUCHED_MARKER = 3\n`, 'utf8')
await runToolExec(
  { agent: budgetAgent, name: 'edit', arguments: { file_path: 'zzz-touched.js' } },
  async () => ({ isError: false }),
)
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Edited file reviewed.', findings: [] })
await tools.get('orchestrator_review').execute({ summary: 'touched review', verification: 'none' }, { agent: budgetAgent })
const touchedBody = lastStreamOptions.messages.at(-1).content[0].text
assert.equal(lastStreamOptions.messages.length, 3, 're-review sends [u1, a1, u2]')
assert.ok(touchedBody.includes('since the previous review round'), 'a re-review sends incremental evidence')
assert.ok(touchedBody.includes('TOUCHED_MARKER'), 'a file edited this turn stays inside the diff budget')
assert.ok(!touchedBody.includes('A'.repeat(200)), 'an unchanged-by-priority file is trimmed on re-review')

// With nothing changed at all, the re-review skips the diff entirely.
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Nothing changed.', findings: [] })
await tools.get('orchestrator_review').execute({ summary: 'no-op review', verification: 'none' }, { agent: budgetAgent })
const unchangedBody = lastStreamOptions.messages.at(-1).content[0].text
assert.equal(lastStreamOptions.messages.length, 5, 'third review sends [u1, a1, u2, a2, u3]')
assert.ok(unchangedBody.includes('byte-identical'), 'an unchanged re-review sends no diff')

// 20b. A new turn clears the ledger, yet an edit made before the first review
// of that turn still counts as "edited this turn".
budgetMessages.push({ role: 'user', content: [{ type: 'text', text: 'Now adjust zzz once more' }] })
writeFileSync(join(budgetRepo, 'aaa-unrelated.js'), `// ${'A'.repeat(4000)}\nexport const BASE_A = 4\n`, 'utf8')
writeFileSync(join(budgetRepo, 'zzz-touched.js'), `// ${'Z'.repeat(1500)}\nexport const TOUCHED_MARKER = 4\n`, 'utf8')
await runToolExec(
  { agent: budgetAgent, name: 'edit', arguments: { file_path: 'zzz-touched.js' } },
  async () => ({ isError: false }),
)
nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Second turn reviewed.', findings: [] })
await tools.get('orchestrator_review').execute({ summary: 'second turn', verification: 'none' }, { agent: budgetAgent })
const secondTurnBody = lastStreamOptions.messages[0].content[0].text
assert.ok(secondTurnBody.includes('TOUCHED_MARKER'), 'an edit before the first review of a turn keeps its priority')

// 21. A malformed review reply is repaired once instead of failing the gate
const repairAgent = {
  id: 'session-repair',
  steered: [],
  steer(msg) { this.steered.push(msg) },
  session: {
    header: { id: 'session-repair', cwd: repoDir },
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Ship the change' }] }],
  },
}
await tools.get('orchestrator_select').execute({
  role: 'orchestrator',
  provider: 'mock',
  model: 'top-tier',
  scope: 'session',
  userNamed: true,
}, { agent: repairAgent, callId: 'repair-sel' })

responseQueue.push('Looks good to me!', JSON.stringify({ verdict: 'pass', summary: 'Repaired verdict.', findings: [] }))
const repaired = await tools.get('orchestrator_review').execute(
  { summary: 'repair me', verification: 'none' },
  { agent: repairAgent },
)
assert.equal(repaired.verdict, 'pass')
assert.equal(repaired.summary, 'Repaired verdict.')
assert.ok(repaired.note.includes('malformed'), 'the repair is disclosed in the result')
assert.equal(repaired.usage, '600 in / 120 out (33% cached)', 'the usage line includes the repair call overhead')
const repairBody = lastStreamOptions.messages[0].content[0].text
assert.ok(repairBody.includes('draft review output to convert'), 'the repair sends the draft excerpt')
assert.ok(!repairBody.includes('repository evidence'), 'the repair does not replay the diff')
assert.equal(lastStreamOptions.sessionId, 'session-repair#orch-r1-repair-1', 'repair uses an isolated sessionId')

// A repair that also fails still locks the gate.
const sessionsBeforeFailedRepair = streamSessions.length
responseQueue.push('still not json', 'no json here either')
const unrepaired = await tools.get('orchestrator_review').execute(
  { summary: 'repair fails', verification: 'none' },
  { agent: repairAgent },
)
assert.equal(unrepaired.verdict, 'fail')
assert.equal(streamSessions[sessionsBeforeFailedRepair], 'session-repair#orch-r1-e1',
  'a recovered reply moves the next round to a clean review session')

// 22. The preset restates Standard's complete inventory, so an accidental edit to
// that list is a behaviour change: the snapshot in test/standard-plugins.json is
// the reference, and adding or dropping a plugin must update it deliberately.
// (The snapshot is committed rather than read from a sibling checkout so the
// suite stays self-contained on CI.)
const orchPatch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const extractPluginNames = (yamlText) => [...new Set(
  [...yamlText.matchAll(/name:\s*['"]?(@deepseek-ai\/[^'"\s]+)['"]?/g)].map(m => m[1]),
)]
const orchStdPlugins = extractPluginNames(orchPatch)
const snapshot = JSON.parse(readFileSync(new URL('./standard-plugins.json', import.meta.url), 'utf8'))
assert.deepEqual(orchStdPlugins, snapshot, 'Standard preset inventory changed; update test/standard-plugins.json if deliberate')

// 23. The Orchestrator runtime is mounted inside the preset, never at Host level,
// so no other mode gains these tools or lifecycle hooks.
assert.ok(
  /\n\s+- id: orchestrator\n\s+name: '@fuyu1993\/dsh-orchestrator-mode'/.test(orchPatch),
  'the orchestrator row must sit inside the preset, not beside it',
)

// 24. Shared system prompt prefix across plan, decide, and review + multi-turn
// thread preservation, model-switch reset, budget overflow fallback, and static-first ordering.
{
  const capturedCalls = []
  const cacheTools = new Map()
  const cacheCtx = {
    tools: { register: def => cacheTools.set(def.name, def) },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {} }
      if (name === 'llm') return cacheLlm
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(cacheCtx) },
    on() { return () => {} },
  }
  let nextCacheUsage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0 }
  let nextContextWindow = 64000
  let nextReplayState
  const cacheResponses = []
  const cacheLlm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [
      { id: 'model-a', name: 'ModelA' },
      { id: 'model-b', name: 'ModelB' },
      { id: 'model-small', name: 'ModelSmall' },
    ],
    resolveModelInfo: async (_p, m) => ({
      provider: 'mock',
      id: m,
      name: m,
      context: { contextWindow: nextContextWindow },
      inputModalities: ['text'],
    }),
    prepareCall: async (config) => ({
      config,
      context: { contextWindow: nextContextWindow },
      inputModalities: ['text'],
      stream: async function* (options) {
        capturedCalls.push({
          system: options.system,
          sessionId: options.sessionId,
          messages: structuredClone(options.messages),
        })
        const textOut = cacheResponses.shift() ?? JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] })
        yield { type: 'text-delta', index: 0, text: textOut }
        yield { type: 'usage', usage: nextCacheUsage }
        yield {
          type: 'finish',
          reason: { kind: 'stop' },
          ...(nextReplayState === undefined ? {} : { replayState: nextReplayState }),
        }
      },
    }),
  }

  apply(cacheCtx, { maxReviewRounds: 4, diffMaxChars: 4000 })

  const cacheRepo = mkdtempSync(join(tmpdir(), 'orch-cache-'))
  execFileSync('git', ['init'], { cwd: cacheRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cacheRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: cacheRepo })
  writeFileSync(join(cacheRepo, 'main.js'), 'export const v = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: cacheRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: cacheRepo })
  writeFileSync(join(cacheRepo, 'main.js'), 'export const v = 2\n', 'utf8')

  const cacheMessages = [{ role: 'user', content: [{ type: 'text', text: 'Implement v2 cleanly' }] }]
  const cacheAgent = {
    id: 'session-cache-1',
    steered: [],
    steer(msg) { this.steered.push(msg) },
    session: { header: { id: 'session-cache-1', cwd: cacheRepo }, deriveMessages: () => cacheMessages },
  }

  await cacheTools.get('orchestrator_select').execute({
    role: 'orchestrator',
    provider: 'mock',
    model: 'model-a',
    scope: 'session',
    userNamed: true,
  }, { agent: cacheAgent, callId: 'c-sel-1' })

  cacheResponses.push('**Goal & Constraints**\nUpdate main.js')
  await cacheTools.get('orchestrator_plan').execute({ summary: 'init' }, { agent: cacheAgent })
  cacheResponses.push('Keep v exported.')
  await cacheTools.get('orchestrator_decide').execute({ question: 'Export style?' }, { agent: cacheAgent })

  // Round 1 review: fail (with replayState emitted on finish, like dsh-agy-link)
  nextCacheUsage = { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 0 }
  nextReplayState = { response: { conversationId: 'conv-agy-1' } }
  cacheResponses.push(JSON.stringify({
    verdict: 'fail',
    summary: 'Need v3',
    findings: [{ severity: 'major', file: 'main.js', problem: 'Use 3' }],
  }))
  const r1 = await cacheTools.get('orchestrator_review').execute({ summary: 'v2', verification: 'none' }, { agent: cacheAgent })
  assert.equal(r1.usage, '1200 in / 80 out (0% cached)')

  // Plan, decide, and review share the same core system prompt prefix while keeping
  // one-shot plan/decide sessionIds isolated from the review thread.
  const planSys = capturedCalls[0].system
  const decideSys = capturedCalls[1].system
  const reviewSys = capturedCalls[2].system
  const sharedPrefix = planSys.split('\n\n[Role:')[0]
  assert.ok(sharedPrefix.length > 100)
  assert.equal(decideSys.split('\n\n[Role:')[0], sharedPrefix)
  assert.equal(reviewSys.split('\n\n[Role:')[0], sharedPrefix)
  assert.equal(capturedCalls[0].sessionId, 'session-cache-1#orch-r1-plan-0')
  assert.equal(capturedCalls[1].sessionId, 'session-cache-1#orch-r1-decide-1')
  assert.equal(capturedCalls[2].sessionId, 'session-cache-1#orch-r1')

  // Round 2 review: pass, preserving byte-identical [u1, a1] prefix and replayState source
  writeFileSync(join(cacheRepo, 'main.js'), 'export const v = 3\n', 'utf8')
  nextCacheUsage = { inputTokens: 1400, outputTokens: 50, cacheReadTokens: 1190 }
  cacheResponses.push(JSON.stringify({ verdict: 'pass', summary: 'Looks good', findings: [] }))
  const r2 = await cacheTools.get('orchestrator_review').execute({ summary: 'v3', verification: 'ok' }, { agent: cacheAgent })
  assert.equal(r2.usage, '2590 in / 50 out (46% cached)')
  assert.equal(capturedCalls[3].sessionId, 'session-cache-1#orch-r1')
  assert.equal(capturedCalls[3].messages.length, 3)
  assert.deepEqual(capturedCalls[3].messages[0], capturedCalls[2].messages[0], 'u1 stays byte-identical across review rounds')
  assert.deepEqual(
    capturedCalls[3].messages[1].source,
    { provider: 'mock', replayState: { response: { conversationId: 'conv-agy-1' } } },
    'assistant reply carries replayState source for upstream session-binding deduplication',
  )
  assert.ok(capturedCalls[3].messages[2].content[0].text.includes('export const v = 3'))
  nextReplayState = undefined

  // Switching the Orchestrator model mid-turn resets reviewThread + reviewEvidence
  // so the new model sees the full diff instead of an incremental snippet.
  await cacheTools.get('orchestrator_select').execute({
    role: 'orchestrator',
    provider: 'mock',
    model: 'model-b',
    scope: 'session',
    userNamed: true,
  }, { agent: cacheAgent, callId: 'c-sel-2' })
  cacheResponses.push(JSON.stringify({ verdict: 'pass', summary: 'Fresh model reviewed full diff', findings: [] }))
  await cacheTools.get('orchestrator_review').execute({ summary: 'verify with model-b', verification: 'ok' }, { agent: cacheAgent })
  assert.equal(capturedCalls[4].messages.length, 1, 'model switch resets multi-turn thread')
  assert.equal(capturedCalls[4].sessionId, 'session-cache-1#orch-r1-e1')
  assert.ok(capturedCalls[4].messages[0].content[0].text.includes('[repository evidence collected by runtime]'), 'model switch sends full repo diff')

  // Budget overflow falls back to single-turn incremental prompt with static sections before lastFindings
  nextContextWindow = 10000 // budget = max(8000, floor((10000 - 8000)*0.72)) = 8000 tokens
  const hugeSummary = 'F'.repeat(35000) // > 8000 tokens once stored in a1
  cacheResponses.push(JSON.stringify({
    verdict: 'fail',
    summary: hugeSummary,
    findings: [{ severity: 'major', file: 'main.js', problem: 'Overflow finding' }],
  }))
  const overflowAgent = {
    id: 'session-overflow',
    steered: [],
    steer(msg) { this.steered.push(msg) },
    session: { header: { id: 'session-overflow', cwd: cacheRepo }, deriveMessages: () => cacheMessages },
  }
  await cacheTools.get('orchestrator_select').execute({
    role: 'orchestrator',
    provider: 'mock',
    model: 'model-small',
    scope: 'session',
    userNamed: true,
  }, { agent: overflowAgent, callId: 'ov-sel' })
  await cacheTools.get('orchestrator_review').execute({ summary: 'first', verification: 'none' }, { agent: overflowAgent })
  cacheResponses.push(JSON.stringify({ verdict: 'pass', summary: 'Recovered via single-turn fallback', findings: [] }))
  await cacheTools.get('orchestrator_review').execute({ summary: 'second', verification: 'ok' }, { agent: overflowAgent })
  const overflowCall = capturedCalls.at(-1)
  assert.equal(overflowCall.messages.length, 1, 'overflow falls back to single-turn')
  assert.equal(overflowCall.sessionId, 'session-overflow#orch-r1-e1')
  const overflowText = overflowCall.messages[0].content[0].text
  const reqIdx = overflowText.indexOf('[user requirements]')
  const subIdx = overflowText.indexOf('[final review submission from Executor]')
  const findIdx = overflowText.indexOf('[previous round findings')
  assert.ok(reqIdx >= 0 && subIdx > reqIdx && findIdx > subIdx, 'static sections precede previous round findings in single-turn fallback')
}

// 25. v0.5.1 #1: Total input & cache hit rate include cacheReadTokens and cacheWriteTokens,
// and missing cacheReadTokens never fabricates "0% cached".
{
  assert.equal(
    formatCallUsage({ inputTokens: 100, cacheReadTokens: 100, outputTokens: 20 }),
    '200 in / 20 out (50% cached)',
  )
  assert.equal(
    formatCallUsage({ inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 200, outputTokens: 20 }),
    '400 in / 20 out (25% cached, 200 cache-write)',
  )
  assert.equal(
    formatCallUsage({ inputTokens: 100, outputTokens: 20 }),
    '100 in / 20 out',
  )
  assert.equal(
    formatCallUsage({ inputTokens: 100, cacheReadTokens: 0, outputTokens: 20 }),
    '100 in / 20 out (0% cached)',
  )

  const ledger = emptyUsage()
  recordOrchestratorUsage(ledger, {
    kind: 'review',
    usage: { inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 200, outputTokens: 20 },
    durationMs: 500,
  })
  assert.equal(totalInputTokens(ledger), 400)
  assert.equal(cacheHitRate(ledger), 25)
  assert.equal(ledger.cacheWrite, 200)
  assert.equal(ledger.cacheReported, true)
  const line = usageLine(ledger)
  assert.ok(line.includes('400 in (25% cached), 200 cache-write, 20 out'), `unexpected usageLine: ${line}`)

  const unreported = emptyUsage()
  recordOrchestratorUsage(unreported, {
    kind: 'plan',
    usage: { inputTokens: 150, outputTokens: 30 },
    durationMs: 200,
  })
  assert.equal(unreported.cacheReported, false)
  assert.equal(cacheHitRate(unreported), undefined)
  assert.ok(!usageLine(unreported).includes('% cached'))
}

// 26. v0.5.1 #2: Follow-up screenshot deduplication by SHA-256 before attachment admission
{
  const shotTools = new Map()
  let admitCallCount = 0
  let lastAdmittedCount = 0
  const shotCalls = []
  let shotContextWindow = 64000
  const shotLlm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'vision', name: 'Vision', inputModalities: ['text', 'image'] }],
    resolveModelInfo: async () => ({
      provider: 'mock',
      id: 'vision',
      name: 'Vision',
      context: { contextWindow: shotContextWindow },
      inputModalities: ['text', 'image'],
    }),
    prepareCall: async (config) => ({
      config,
      context: { contextWindow: shotContextWindow },
      inputModalities: ['text', 'image'],
      stream: async function* (options) {
        shotCalls.push(structuredClone(options.messages))
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdict: 'fail', summary: 'Check shots', findings: [{ severity: 'major', problem: 'Adjust layout' }] }) }
        yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 40, cacheReadTokens: 200 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const shotCtx = {
    tools: { register: def => shotTools.set(def.name, def) },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {} }
      if (name === 'llm') return shotLlm
      if (name === 'attachments') {
        return {
          async admitPromptContent(parts) {
            admitCallCount += 1
            lastAdmittedCount = parts.length
            return parts.map((p, idx) => ({
              type: 'image',
              attachment: { attachmentId: `sha256:shot-${admitCallCount}-${idx}`, mediaType: p.mediaType, bytes: 100 },
            }))
          },
        }
      }
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(shotCtx) },
    on() { return () => {} },
  }
  apply(shotCtx, { maxReviewRounds: 5, reviewThread: 'always' })

  const shotRepo = mkdtempSync(join(tmpdir(), 'orch-shots-'))
  execFileSync('git', ['init'], { cwd: shotRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: shotRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: shotRepo })
  writeFileSync(join(shotRepo, 'index.html'), '<h1>v1</h1>\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: shotRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: shotRepo })
  const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  writeFileSync(join(shotRepo, 'shot-a.png'), Buffer.from([...pngHeader, 1, 2, 3, 4]))
  writeFileSync(join(shotRepo, 'shot-b.png'), Buffer.from([...pngHeader, 5, 6, 7, 8]))

  const shotAgent = {
    id: 'session-shot-dedup',
    steered: [],
    steer(msg) { this.steered.push(msg) },
    session: {
      header: { id: 'session-shot-dedup', cwd: shotRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Verify UI shots' }] }],
    },
  }
  await shotTools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'vision', scope: 'session', userNamed: true,
  }, { agent: shotAgent, callId: 'shot-sel' })

  // Round 1: both screenshots admitted and attached
  await shotTools.get('orchestrator_review').execute({
    summary: 'r1', verification: 'ok', screenshots: ['shot-a.png', 'shot-b.png'],
  }, { agent: shotAgent })
  assert.equal(admitCallCount, 1)
  assert.equal(lastAdmittedCount, 2)
  assert.equal(shotCalls[0][0].content.filter(b => b.type === 'image').length, 2)

  // Round 2 & 3 with identical screenshots: zero admitPromptContent calls, no image blocks, text notes unchanged
  await shotTools.get('orchestrator_review').execute({
    summary: 'r2', verification: 'ok', screenshots: ['shot-a.png', 'shot-b.png'],
  }, { agent: shotAgent })
  assert.equal(admitCallCount, 1, 'round 2 does not re-admit identical screenshots')
  const r2User = shotCalls[1].at(-1)
  assert.equal(r2User.content.some(b => b.type === 'image'), false)
  assert.ok(r2User.content[0].text.includes('Screenshots unchanged since earlier round:'))

  await shotTools.get('orchestrator_review').execute({
    summary: 'r3', verification: 'ok', screenshots: ['shot-a.png', 'shot-b.png'],
  }, { agent: shotAgent })
  assert.equal(admitCallCount, 1, 'round 3 does not re-admit identical screenshots')
  assert.equal(shotCalls[2].at(-1).content.some(b => b.type === 'image'), false)

  // Round 4: replace shot-b.png -> ONLY shot-b.png is admitted and attached
  writeFileSync(join(shotRepo, 'shot-b.png'), Buffer.from([...pngHeader, 99, 98, 97, 96]))
  await shotTools.get('orchestrator_review').execute({
    summary: 'r4', verification: 'ok', screenshots: ['shot-a.png', 'shot-b.png'],
  }, { agent: shotAgent })
  assert.equal(admitCallCount, 2, 'only changed screenshot triggers admission')
  assert.equal(lastAdmittedCount, 1)
  const r4User = shotCalls[3].at(-1)
  assert.equal(r4User.content.filter(b => b.type === 'image').length, 1)
  assert.ok(r4User.content[0].text.includes('shot-a.png'))

  // Budget overflow fallback re-attaches all screenshots in single-turn prompt
  shotContextWindow = 1000 // forces budget fallback on next follow-up (budget = max(8000, ...)? wait: 8000 min, so make long summary)
  // Actually resolveContextBudget has floor 8000; test overflow using a large diff or summary via a dedicated small-budget case
}

// 26b. Budget overflow fallback with unchanged screenshots re-admits all screenshots
{
  const ovTools = new Map()
  let admitCalls = 0
  let lastAdmitted = 0
  const ovCalls = []
  const ovLlm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'vision-small', name: 'VisionSmall', inputModalities: ['text', 'image'] }],
    resolveModelInfo: async () => ({
      provider: 'mock', id: 'vision-small', name: 'VisionSmall', context: { contextWindow: 10000 }, inputModalities: ['text', 'image'],
    }),
    prepareCall: async (config) => ({
      config,
      context: { contextWindow: 10000 },
      inputModalities: ['text', 'image'],
      stream: async function* (options) {
        ovCalls.push(structuredClone(options.messages))
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdict: 'fail', summary: 'S'.repeat(35000), findings: [{ severity: 'major', problem: 'Big' }] }) }
        yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 40, cacheReadTokens: 100 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const ovCtx = {
    tools: { register: def => ovTools.set(def.name, def) },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {} }
      if (name === 'llm') return ovLlm
      if (name === 'attachments') {
        return {
          async admitPromptContent(parts) {
            admitCalls += 1
            lastAdmitted = parts.length
            return parts.map((p, i) => ({ type: 'image', attachment: { attachmentId: `ov-${admitCalls}-${i}`, mediaType: p.mediaType } }))
          },
        }
      }
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(ovCtx) },
    on() { return () => {} },
  }
  apply(ovCtx, { reviewThread: 'always' })
  const ovRepo = mkdtempSync(join(tmpdir(), 'orch-shot-ov-'))
  execFileSync('git', ['init'], { cwd: ovRepo })
  writeFileSync(join(ovRepo, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]))
  const ovAgent = {
    id: 'session-shot-ov',
    steered: [],
    steer() {},
    session: { header: { id: 'session-shot-ov', cwd: ovRepo }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'UI' }] }] },
  }
  await ovTools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'vision-small', scope: 'session', userNamed: true,
  }, { agent: ovAgent, callId: 'ov-s-sel' })
  await ovTools.get('orchestrator_review').execute({ summary: 'r1', verification: 'ok', screenshots: ['shot.png'] }, { agent: ovAgent })
  assert.equal(admitCalls, 1)
  await ovTools.get('orchestrator_review').execute({ summary: 'r2', verification: 'ok', screenshots: ['shot.png'] }, { agent: ovAgent })
  assert.equal(admitCalls, 2, 'budget overflow re-admits unchanged screenshots for single-turn call')
  assert.equal(lastAdmitted, 1)
  assert.equal(ovCalls[1].length, 1)
  assert.equal(ovCalls[1][0].content.filter(b => b.type === 'image').length, 1)
  assert.equal(getSessionOrchestration('session-shot-ov')?.reviewMode, 'single_budget')
}

// 27. v0.5.1 #3: Adaptive single-turn fallback on no-cache routes + threshold/undefined protection
{
  const runAutoCase = async ({ reviewThread, usages }) => {
    const tTools = new Map()
    const calls = []
    let callIdx = 0
    const tLlm = {
      listProviders: () => [{ id: 'mock', name: 'Mock' }],
      listModels: async () => [{ id: 'm', name: 'M' }],
      resolveModelInfo: async () => ({ provider: 'mock', id: 'm', name: 'M', context: { contextWindow: 64000 }, inputModalities: ['text'] }),
      prepareCall: async (config) => ({
        config,
        context: { contextWindow: 64000 },
        inputModalities: ['text'],
        stream: async function* (options) {
          calls.push({ sessionId: options.sessionId, messages: structuredClone(options.messages) })
          const u = usages[Math.min(callIdx, usages.length - 1)]
          callIdx += 1
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdict: 'fail', summary: 'retry', findings: [{ severity: 'major', problem: 'fix' }] }) }
          if (u !== undefined) yield { type: 'usage', usage: u }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    }
    const tCtx = {
      tools: { register: def => tTools.set(def.name, def) },
      get(name) {
        if (name === 'systemPrompt') return { section: () => () => {} }
        if (name === 'llm') return tLlm
        return undefined
      },
      effect(fn) { fn(); return () => {} },
      inject(deps, fn) { if (deps.includes('tools')) fn(tCtx) },
      on() { return () => {} },
    }
    apply(tCtx, { reviewThread, maxReviewRounds: 5 })
    const dir = mkdtempSync(join(tmpdir(), 'orch-auto-'))
    execFileSync('git', ['init'], { cwd: dir })
    const sid = `session-auto-${Math.random()}`
    const ag = {
      id: sid,
      steered: [],
      steer() {},
      session: { header: { id: sid, cwd: dir }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Task' }] }] },
    }
    await tTools.get('orchestrator_select').execute({
      role: 'orchestrator', provider: 'mock', model: 'm', scope: 'session', userNamed: true,
    }, { agent: ag, callId: 'sel' })
    for (let i = 0; i < 3; i += 1) {
      writeFileSync(join(dir, 'f.js'), `export const r = ${i}\n`)
      await tTools.get('orchestrator_review').execute({ summary: `round ${i + 1}`, verification: 'ok' }, { agent: ag })
    }
    return { calls, orch: getSessionOrchestration(sid) }
  }

  // auto + >=1500 first round + round 2 cacheReadTokens: 0 -> round 3 drops to single-turn with new sessionId
  const autoFallback = await runAutoCase({
    reviewThread: 'auto',
    usages: [
      { inputTokens: 1600, outputTokens: 40, cacheReadTokens: 0 },
      { inputTokens: 2000, outputTokens: 40, cacheReadTokens: 0 },
      { inputTokens: 1800, outputTokens: 40, cacheReadTokens: 0 },
    ],
  })
  assert.equal(autoFallback.calls[1].messages.length, 3)
  assert.equal(autoFallback.calls[2].messages.length, 1, 'round 3 switches back to single-turn')
  assert.notEqual(autoFallback.calls[2].sessionId, autoFallback.calls[1].sessionId)
  assert.equal(autoFallback.orch.reviewMode, 'single_auto_no_cache')

  // auto + round 2 cacheReadTokens === undefined -> stays multi-turn
  const unreportedCase = await runAutoCase({
    reviewThread: 'auto',
    usages: [
      { inputTokens: 1600, outputTokens: 40 },
      { inputTokens: 2000, outputTokens: 40 },
      { inputTokens: 2400, outputTokens: 40 },
    ],
  })
  assert.equal(unreportedCase.calls[2].messages.length, 5, 'undefined cacheReadTokens stays multi-turn')
  assert.equal(unreportedCase.orch.reviewMode, 'threaded')

  // auto + first round < 1500 tokens + round 2 cacheReadTokens: 0 -> stays multi-turn
  const smallFirstCase = await runAutoCase({
    reviewThread: 'auto',
    usages: [
      { inputTokens: 900, outputTokens: 40, cacheReadTokens: 0 },
      { inputTokens: 1200, outputTokens: 40, cacheReadTokens: 0 },
      { inputTokens: 1500, outputTokens: 40, cacheReadTokens: 0 },
    ],
  })
  assert.equal(smallFirstCase.calls[2].messages.length, 5, 'sub-1500 first round does not trigger fallback')

  // auto + round 2 cacheReadTokens > 0 -> stays multi-turn
  const cachedCase = await runAutoCase({
    reviewThread: 'auto',
    usages: [
      { inputTokens: 1600, outputTokens: 40, cacheReadTokens: 0 },
      { inputTokens: 400, outputTokens: 40, cacheReadTokens: 1600 },
      { inputTokens: 400, outputTokens: 40, cacheReadTokens: 2000 },
    ],
  })
  assert.equal(cachedCase.calls[2].messages.length, 5)

  // 'off' -> always single-turn
  const offCase = await runAutoCase({
    reviewThread: 'off',
    usages: [{ inputTokens: 1600, outputTokens: 40, cacheReadTokens: 100 }],
  })
  assert.equal(offCase.calls[1].messages.length, 1)
  assert.equal(offCase.orch.reviewMode, 'single_config')

  // 'always' -> stays multi-turn even with 0 cache
  const alwaysCase = await runAutoCase({
    reviewThread: 'always',
    usages: [
      { inputTokens: 1600, outputTokens: 40, cacheReadTokens: 0 },
      { inputTokens: 2000, outputTokens: 40, cacheReadTokens: 0 },
      { inputTokens: 2400, outputTokens: 40, cacheReadTokens: 0 },
    ],
  })
  assert.equal(alwaysCase.calls[2].messages.length, 5)
}

// 28. v0.5.1 #4: Chinese & space paths in unquoteGitPath, diffChunkPath, prioritizeDiff, untracked & incremental review
{
  assert.equal(
    unquoteGitPath('"docs/\\344\\275\\277\\347\\224\\250\\350\\257\\264\\346\\230\\216.md"'),
    'docs/使用说明.md',
  )
  assert.equal(
    diffChunkPath('diff --git "a/docs/\\344\\275\\277\\347\\224\\250\\350\\257\\264\\346\\230\\216.md" "b/docs/\\344\\275\\277\\347\\224\\250\\350\\257\\264\\346\\230\\216.md"\nindex 1..2 100644\n--- "a/docs/\\344\\275\\277\\347\\224\\250\\350\\257\\264\\346\\230\\216.md"\n+++ "b/docs/\\344\\275\\277\\347\\224\\250\\350\\257\\264\\346\\230\\216.md"\n@@ -1 +1 @@\n-a\n+b'),
    'docs/使用说明.md',
  )
  assert.equal(
    diffChunkPath('diff --git a/src/my module.js b/src/my module.js\nindex 1..2 100644\n--- a/src/my module.js\n+++ b/src/my module.js\n@@ -1 +1 @@\n-1\n+2'),
    'src/my module.js',
  )
  assert.equal(
    diffChunkPath('diff --git a/a b/c.js b/a b/c.js\nnew file mode 100644'),
    'a b/c.js',
  )

  const quotedNoise = `diff --git a/aaa-noise.js b/aaa-noise.js\n--- a/aaa-noise.js\n+++ b/aaa-noise.js\n@@ -1 +1 @@\n+${'X'.repeat(2000)}`
  const quotedTarget = 'diff --git "a/docs/\\344\\275\\277\\347\\224\\250.md" "b/docs/\\344\\275\\277\\347\\224\\250.md"\n--- "a/docs/\\344\\275\\277\\347\\224\\250.md"\n+++ "b/docs/\\344\\275\\277\\347\\224\\250.md"\n@@ -1 +1 @@\n+ZH_MARKER'
  const prioRes = prioritizeDiff(`${quotedNoise}\n${quotedTarget}`, 500, new Set(['docs/使用.md']))
  assert.ok(prioRes.diff.includes('ZH_MARKER'), 'quoted Chinese focus path wins diff budget')
  assert.ok(prioRes.omittedPaths.has('aaa-noise.js'))

  // Real git repo with Chinese & space paths for tracked diff, untracked new files & incremental review
  const zhRepo = mkdtempSync(join(tmpdir(), 'orch-zh-'))
  execFileSync('git', ['init'], { cwd: zhRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: zhRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: zhRepo })
  execFileSync('mkdir', ['-p', join(zhRepo, 'docs'), join(zhRepo, 'src')])
  writeFileSync(join(zhRepo, 'docs/说明.md'), '初始\n', 'utf8')
  writeFileSync(join(zhRepo, 'src/my module.js'), 'export const x = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: zhRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: zhRepo })
  writeFileSync(join(zhRepo, 'docs/说明.md'), '已修改中文内容\n', 'utf8')
  writeFileSync(join(zhRepo, 'src/my module.js'), 'export const x = 2\n', 'utf8')
  writeFileSync(join(zhRepo, 'docs/新文档.md'), 'UNTRACKED_ZH_CONTENT\n', 'utf8')

  const zhAgent = {
    id: 'session-zh',
    steered: [],
    steer() {},
    session: { header: { id: 'session-zh', cwd: zhRepo }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Check zh files' }] }] },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: zhAgent, callId: 'zh-sel' })
  nextLlmResponse = JSON.stringify({ verdict: 'fail', summary: 'Check again', findings: [{ severity: 'major', problem: 'Need v2' }] })
  await tools.get('orchestrator_review').execute({ summary: 'zh r1', verification: 'ok' }, { agent: zhAgent })
  const zhBody1 = lastStreamOptions.messages[0].content[0].text
  assert.ok(zhBody1.includes('UNTRACKED_ZH_CONTENT'), 'untracked Chinese file content is read')
  assert.ok(zhBody1.includes('已修改中文内容'), 'tracked Chinese diff is included')
  assert.ok(zhBody1.includes('export const x = 2'), 'space path diff is included')

  // Modify only the space-path file on round 2: incremental review lists docs/说明.md as unchanged
  writeFileSync(join(zhRepo, 'src/my module.js'), 'export const x = 3\n', 'utf8')
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Good', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'zh r2', verification: 'ok' }, { agent: zhAgent })
  const zhBody2 = lastStreamOptions.messages.at(-1).content[0].text
  assert.ok(zhBody2.includes('Unchanged since the previous review'), 'incremental review tracks unchanged Chinese file')
  assert.ok(zhBody2.includes('docs/说明.md'), 'unchanged Chinese file is named properly')
  assert.ok(zhBody2.includes('export const x = 3'), 'modified space-path file diff is sent')
}

// 29. v0.5.1 #6: Dirty reviewSessionId isolation after invalid JSON + repair failure, unavailable, and interrupt
{
  const dirtyAgent = {
    id: 'session-dirty-id',
    steered: [],
    steer() {},
    session: { header: { id: 'session-dirty-id', cwd: repoDir }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Ship' }] }] },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: dirtyAgent, callId: 'dirty-sel' })

  responseQueue.push('not json at all', 'still invalid json')
  const failParse = await tools.get('orchestrator_review').execute({ summary: 'r1', verification: 'ok' }, { agent: dirtyAgent })
  assert.equal(failParse.verdict, 'fail')
  // Repair call ran after main review; main review sessionId was captured before repair, let's check next round's sessionId!
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Clean', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'r2', verification: 'ok' }, { agent: dirtyAgent })
  assert.equal(lastStreamOptions.sessionId, 'session-dirty-id#orch-r1-e1', 'failed parse + repair increments reviewEpoch for clean retry sessionId')
}

// 30. v0.5.1 #7 & #8: real-time reviewGate sync + plan/stall unavailable does not skip quality gate
{
  const gateTools = new Map()
  const gateHandlers = new Map()
  let failPlan = false
  let failReview = false
  const gateLlm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'long-probe', name: 'LongProbe' }],
    resolveModelInfo: async () => ({ provider: 'mock', id: 'long-probe', name: 'LongProbe', context: { contextWindow: 64000 }, inputModalities: ['text'] }),
    prepareCall: async (config) => ({
      config,
      context: { contextWindow: 64000 },
      inputModalities: ['text'],
      stream: async function* () {
        if (failPlan || failReview) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream timeout' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }) }
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const gateCtx = {
    tools: { register: def => gateTools.set(def.name, def) },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {} }
      if (name === 'llm') return gateLlm
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(gateCtx) },
    on(ev, fn) {
      if (!gateHandlers.has(ev)) gateHandlers.set(ev, [])
      gateHandlers.get(ev).push(fn)
      return () => {}
    },
  }
  apply(gateCtx, { maxReviewRounds: 1 })
  const gateAgent = {
    id: 'session-gate-sync',
    steered: [],
    steer(m) { this.steered.push(m) },
    session: { header: { id: 'session-gate-sync', cwd: repoDir }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Work' }] }] },
  }
  await gateTools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'm', scope: 'session', userNamed: true,
  }, { agent: gateAgent, callId: 'g-sel' })

  const gExec = gateHandlers.get('tools/execute')[0]
  const gStop = gateHandlers.get('agent/turn-stopping')[0]

  // #8: plan unavailable must NOT skip quality gate when files change afterwards
  failPlan = true
  const planFail = await gateTools.get('orchestrator_plan').execute({ summary: 'init' }, { agent: gateAgent })
  assert.equal(planFail.unavailable, true)
  failPlan = false
  await gExec({ agent: gateAgent, name: 'edit', arguments: { file_path: 'app.js' } }, async () => ({ isError: false }))
  assert.equal(getSessionOrchestration('session-gate-sync')?.reviewGate, 'needs_review', 'tools/execute syncs reviewGate immediately')
  await gStop({ agent: gateAgent, turn: 1 })
  assert.equal(gateAgent.steered.length, 1, 'early plan unavailable does not bypass turn-stopping quality gate')

  // #7: review passes -> edit again -> reviewGate immediately flips to needs_review
  await gateTools.get('orchestrator_review').execute({ summary: 'pass', verification: 'ok' }, { agent: gateAgent })
  assert.equal(getSessionOrchestration('session-gate-sync')?.reviewGate, 'passed')
  await gExec({ agent: gateAgent, name: 'edit', arguments: { file_path: 'app.js' } }, async () => ({ isError: false }))
  assert.equal(getSessionOrchestration('session-gate-sync')?.reviewGate, 'needs_review')

  // #8: review itself unavailable allows turn-stopping to proceed, until next edit resets reviewUnavailable
  failReview = true
  const revUnavail = await gateTools.get('orchestrator_review').execute({ summary: 'fail', verification: 'ok' }, { agent: gateAgent })
  assert.equal(revUnavail.unavailable, true)
  failReview = false
  await gStop({ agent: gateAgent, turn: 1 })
  assert.equal(gateAgent.steered.length, 1, 'review unavailable allows turn-stopping to proceed')
  await gExec({ agent: gateAgent, name: 'edit', arguments: { file_path: 'app.js' } }, async () => ({ isError: false }))
  await gStop({ agent: gateAgent, turn: 1 })
  assert.equal(gateAgent.steered.length, 2, 'new edit resets reviewUnavailable and re-enables gate')
}

// 31. v0.6.0 #9: review evidence covers work committed during the turn
// (normal repo, and an unborn repo whose first commit happens inside the turn).
{
  const commitRepo = mkdtempSync(join(tmpdir(), 'orch-commit-'))
  execFileSync('git', ['init'], { cwd: commitRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: commitRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: commitRepo })
  writeFileSync(join(commitRepo, 'base.js'), 'export const BASE = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: commitRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: commitRepo })

  const commitAgent = {
    id: 'session-commit',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-commit', cwd: commitRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Commit the change' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: commitAgent, callId: 'commit-sel' })

  // The first work tool captures HEAD, then the Executor edits and commits.
  await runToolExec({ agent: commitAgent, name: 'edit', arguments: { file_path: 'base.js' } }, async () => {
    writeFileSync(join(commitRepo, 'base.js'), 'export const BASE = 2\nexport const COMMITTED_MARKER = 7\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: commitRepo })
    execFileSync('git', ['commit', '-m', 'feat: committed work'], { cwd: commitRepo })
    return { isError: false }
  })
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: commitRepo }).toString().trim(), '', 'the commit leaves a clean working tree')

  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Committed work reviewed.', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'commit', verification: 'git status' }, { agent: commitAgent })
  const committedBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(committedBody.includes('COMMITTED_MARKER'), 'work committed during the turn still reaches the reviewer')
  assert.ok(committedBody.includes('Commits made during this task:'), 'the commit log is included')
  assert.ok(committedBody.includes('feat: committed work'), 'the commit subject is included')
  assert.ok(committedBody.includes('Evidence baseline:'), 'the evidence states its baseline')

  // Unborn repo: the first commit happens inside the turn, so review diffs the empty tree.
  const unbornTurnDir = mkdtempSync(join(tmpdir(), 'orch-unborn-turn-'))
  execFileSync('git', ['init'], { cwd: unbornTurnDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: unbornTurnDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: unbornTurnDir })
  const unbornTurnAgent = {
    id: 'session-unborn-turn',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-unborn-turn', cwd: unbornTurnDir },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'First commit' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: unbornTurnAgent, callId: 'ub-sel' })
  await runToolExec({ agent: unbornTurnAgent, name: 'edit', arguments: { file_path: 'first.js' } }, async () => {
    writeFileSync(join(unbornTurnDir, 'first.js'), 'export const FIRST_COMMIT_MARKER = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: unbornTurnDir })
    execFileSync('git', ['commit', '-m', 'feat: first commit'], { cwd: unbornTurnDir })
    return { isError: false }
  })
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'First commit reviewed.', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'first commit', verification: 'git log' }, { agent: unbornTurnAgent })
  const unbornTurnBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(unbornTurnBody.includes('FIRST_COMMIT_MARKER'), "an unborn repository's first commit is reviewed")
  assert.ok(unbornTurnBody.includes('empty tree'), 'the unborn baseline is the empty tree')
}

// 32. v0.6.0 #10: an edit → failing-test loop still triggers stall intervention
{
  const loopAgent = {
    id: 'session-loop',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-loop', cwd: repoDir },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Fix the failing tests' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: loopAgent, callId: 'loop-sel' })

  for (let round = 0; round < 3; round += 1) {
    await runToolExec({ agent: loopAgent, name: 'edit', arguments: { file_path: 'app.js' } }, async () => ({ isError: false }))
    await runToolExec({ agent: loopAgent, name: 'bash' }, async () => ({ isError: true }))
  }
  nextLlmResponse = 'Your test imports a stale fixture; inspect it before editing again.'
  const loopDecision = await runPreStep({ agent: loopAgent, step: 8 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(loopDecision.messages.length, 1, 'edit → failing shell loop triggers stall intervention')
  const loopBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(loopBody.includes('shell command failures'), 'the stall prompt names the shell failure loop')

  // A successful shell call resets the shell streak, so two more failures do not trigger.
  await runToolExec({ agent: loopAgent, name: 'bash' }, async () => ({ isError: false }))
  await runToolExec({ agent: loopAgent, name: 'edit', arguments: { file_path: 'app.js' } }, async () => ({ isError: false }))
  await runToolExec({ agent: loopAgent, name: 'bash' }, async () => ({ isError: true }))
  nextLlmResponse = 'No concerns.'
  const quietDecision = await runPreStep({ agent: loopAgent, step: 9 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(quietDecision.messages?.length ?? 0, 0, 'a successful shell call resets the streak')
}

// 33. v0.6.0 #11: requirementChecks are summarized in the result, render and shared record
{
  const reqAgent = {
    id: 'session-req',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-req', cwd: repoDir },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Add subtract and a test' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: reqAgent, callId: 'req-sel' })
  nextLlmResponse = JSON.stringify({
    verdict: 'fail',
    summary: 'Test is missing.',
    requirementChecks: [
      { requirement: 'Add subtract()', status: 'satisfied', evidence: 'app.js:2' },
      { requirement: 'Add a unit test', status: 'missing', evidence: 'no test output' },
      { requirement: 'Keep the named export', status: 'partial', evidence: 'only the default export exists' },
    ],
    findings: [{ severity: 'major', file: 'app.js', problem: 'No test covers subtract' }],
  })
  const reqReview = await tools.get('orchestrator_review').execute({ summary: 'wip', verification: 'none' }, { agent: reqAgent })
  assert.equal(reqReview.requirementChecks.length, 3, 'the full checklist stays in the tool result')
  assert.equal(reqReview.requirements.total, 3)
  assert.equal(reqReview.requirements.satisfied, 1)
  assert.deepEqual(reqReview.requirements.issues.map(item => item.status), ['missing', 'partial'])

  const reqRecord = getSessionOrchestration('session-req')?.reviews?.at(-1)
  assert.equal(reqRecord.requirements.total, 3, 'the shared record carries the compact overview')
  assert.equal(reqRecord.requirements.satisfied, 1)
  assert.equal(reqRecord.requirements.issues.length, 2)

  const rendered = tools.get('orchestrator_review').output.render({}, reqReview)
  const renderedText = rendered[0].text
  assert.ok(renderedText.includes('Requirement checks: 1/3 satisfied'))
  assert.ok(renderedText.includes('- [missing] Add a unit test — no test output'))
  assert.ok(renderedText.includes('- [partial] Keep the named export'))
}


// 34. v0.6.1 #14: the preference store is cached by mtime, and concurrent model
// metadata lookups share one in-flight request.
{
  const { adoptStore, freshStore, loadStore, writeOrchestratorPreference } = await import('../state.js')
  const first = freshStore()
  assert.equal(freshStore(), first, 'an unchanged preference file is not re-read')
  const written = writeOrchestratorPreference({
    scope: 'global',
    hasSelection: true,
    selection: { provider: 'mock', model: 'store-probe' },
  })
  assert.equal(adoptStore(written), written)
  assert.equal(freshStore(), written, 'a write is adopted without re-reading the file')
  assert.equal(loadStore().selection.model, 'store-probe')

  let resolveCalls = 0
  const slowLlm = {
    resolveModelInfo: async () => {
      resolveCalls += 1
      await new Promise(resolve => setTimeout(resolve, 20))
      return { context: { contextWindow: 4096 } }
    },
  }
  const [one, two] = await Promise.all([
    cachedModelInfo(slowLlm, 'probe-provider', 'probe-model'),
    cachedModelInfo(slowLlm, 'probe-provider', 'probe-model'),
  ])
  assert.equal(resolveCalls, 1, 'concurrent lookups share one in-flight request')
  assert.equal(one, two)
  assert.equal(one.context.contextWindow, 4096)
}

// 35. v0.6.1 #15: the evidence diff stat is computed in memory from the diff text
{
  const { formatDiffStat } = await import('../evidence.js')
  const stat = formatDiffStat('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1,2 @@\n-old\n+new\n+extra\n')
  assert.equal(stat.added, 2)
  assert.equal(stat.removed, 1)
  assert.equal(stat.files, 1)
  assert.ok(stat.text.includes('a.js | +2 -1'))

  const statRepo = mkdtempSync(join(tmpdir(), 'orch-stat-'))
  execFileSync('git', ['init'], { cwd: statRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: statRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: statRepo })
  writeFileSync(join(statRepo, 'stat.js'), 'export const ONE = 1\nexport const TWO = 2\nexport const THREE = 3\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: statRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: statRepo })
  writeFileSync(join(statRepo, 'stat.js'), 'export const ONE = 1\nexport const TWO = 22\nexport const THREE = 3\nexport const FOUR = 4\n', 'utf8')

  const statAgent = {
    id: 'session-stat',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-stat', cwd: statRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Change stat.js' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: statAgent, callId: 'stat-sel' })
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Stat reviewed.', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'stat', verification: 'none' }, { agent: statAgent })
  const statBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(statBody.includes('Diff stat: +2 -1 across 1 file(s)'), 'the stat is computed from the diff text')
  assert.ok(statBody.includes('stat.js | +2 -1'), 'per-file counts are listed')
}

// 36. v0.6.1 #13: a rewrite of an already-untracked file flips the fingerprint,
// while a read-only command leaves it untouched.
{
  const fpRepo = mkdtempSync(join(tmpdir(), 'orch-fp-'))
  execFileSync('git', ['init'], { cwd: fpRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fpRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fpRepo })
  writeFileSync(join(fpRepo, 'tracked.js'), 'export const V = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: fpRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: fpRepo })
  writeFileSync(join(fpRepo, 'untracked.js'), 'export const U = 1\n', 'utf8')

  const fpAgent = {
    id: 'session-fp',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-fp', cwd: fpRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Touch the untracked file' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: fpAgent, callId: 'fp-sel' })

  await runToolExec({ agent: fpAgent, name: 'bash' }, async () => ({ isError: false }))
  await runTurnStopping({ agent: fpAgent, turn: 1 })
  assert.equal(fpAgent.steered.length, 0, 'a read-only shell call does not dirty the workspace')

  await runToolExec({ agent: fpAgent, name: 'bash' }, async () => {
    writeFileSync(join(fpRepo, 'untracked.js'), 'export const U = 2\n', 'utf8')
    return { isError: false }
  })
  await runTurnStopping({ agent: fpAgent, turn: 1 })
  assert.equal(fpAgent.steered.length, 1, 'rewriting an already-untracked file is detected')
}

// 37. v0.6.1 #16: the thread budget is calibrated by the last round's real usage
{
  const budgetTools = new Map()
  const budgetCalls = []
  let contextWindow = 10000 // budget = max(8000, floor((10000 - 8000) * 0.72)) = 8000
  let firstUsage = { inputTokens: 9000, outputTokens: 40, cacheReadTokens: 0 }
  const budgetLlm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'budget-probe', name: 'BudgetProbe' }],
    resolveModelInfo: async () => ({ provider: 'mock', id: 'budget-probe', name: 'BudgetProbe', context: { contextWindow }, inputModalities: ['text'] }),
    prepareCall: async (config) => ({
      config,
      context: { contextWindow },
      inputModalities: ['text'],
      stream: async function* (options) {
        budgetCalls.push(structuredClone(options.messages))
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdict: 'fail', summary: 'again', findings: [{ severity: 'major', problem: 'x' }] }) }
        yield { type: 'usage', usage: firstUsage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const budgetCtx = {
    tools: { register: def => budgetTools.set(def.name, def) },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {} }
      if (name === 'llm') return budgetLlm
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(budgetCtx) },
    on() { return () => {} },
  }
  apply(budgetCtx, { reviewThread: 'always' })
  const budgetRepo = mkdtempSync(join(tmpdir(), 'orch-budget-real-'))
  execFileSync('git', ['init'], { cwd: budgetRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: budgetRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: budgetRepo })
  writeFileSync(join(budgetRepo, 'main.js'), 'export const V = 0\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: budgetRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: budgetRepo })
  const budgetAgent2 = {
    id: 'session-budget-real',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-budget-real', cwd: budgetRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Iterate' }] }],
    },
  }
  await budgetTools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'budget-probe', scope: 'session', userNamed: true,
  }, { agent: budgetAgent2, callId: 'br-sel' })
  writeFileSync(join(budgetRepo, 'main.js'), 'export const V = 1\n', 'utf8')
  await budgetTools.get('orchestrator_review').execute({ summary: 'r1', verification: 'ok' }, { agent: budgetAgent2 })
  assert.equal(budgetCalls[0].length, 1, 'the first review is single-turn')
  writeFileSync(join(budgetRepo, 'main.js'), 'export const V = 2\n', 'utf8')
  await budgetTools.get('orchestrator_review').execute({ summary: 'r2', verification: 'ok' }, { agent: budgetAgent2 })
  assert.equal(budgetCalls[1].length, 1, 'a measured prompt over the budget falls back to single-turn even though the text estimate fits')
  assert.equal(getSessionOrchestration('session-budget-real')?.reviewMode, 'single_budget')
}

// 38. v0.6.1 #17: a thread beyond the safe round limit is rebuilt around a new session
{
  const longTools = new Map()
  const longCalls = []
  const longLlm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'long-probe', name: 'LongProbe' }],
    resolveModelInfo: async () => ({ provider: 'mock', id: 'long-probe', name: 'LongProbe', context: { contextWindow: 64000 }, inputModalities: ['text'] }),
    prepareCall: async (config) => ({
      config,
      context: { contextWindow: 64000 },
      inputModalities: ['text'],
      stream: async function* (options) {
        longCalls.push({ sessionId: options.sessionId, messages: structuredClone(options.messages) })
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdict: 'fail', summary: 'still failing', findings: [{ severity: 'major', problem: 'x' }] }) }
        yield { type: 'usage', usage: { inputTokens: 800, outputTokens: 40, cacheReadTokens: 700 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const longCtx = {
    tools: { register: def => longTools.set(def.name, def) },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {} }
      if (name === 'llm') return longLlm
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(longCtx) },
    on() { return () => {} },
  }
  apply(longCtx, { reviewThread: 'always' })
  const longRepo = mkdtempSync(join(tmpdir(), 'orch-longthread-'))
  execFileSync('git', ['init'], { cwd: longRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: longRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: longRepo })
  writeFileSync(join(longRepo, 'long.js'), 'export const N = 0\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: longRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: longRepo })
  const longAgent = {
    id: 'session-longthread',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-longthread', cwd: longRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Keep fixing' }] }],
    },
  }
  await longTools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'long-probe', scope: 'session', userNamed: true,
  }, { agent: longAgent, callId: 'lt-sel' })
  for (let round = 1; round <= 7; round += 1) {
    writeFileSync(join(longRepo, 'long.js'), `export const N = ${round}\n`, 'utf8')
    await longTools.get('orchestrator_review').execute({ summary: `round ${round}`, verification: 'ok' }, { agent: longAgent })
  }
  assert.equal(longCalls[5].messages.length, 11, 'six rounds fit the thread')
  assert.equal(longCalls[6].messages.length, 1, 'the seventh round rebuilds a single-turn prompt')
  assert.equal(longCalls[6].sessionId, 'session-longthread#orch-r1-e1', 'the rebuild moves to a fresh sessionId')
  assert.equal(getSessionOrchestration('session-longthread')?.reviewMode, 'single_long_thread')
  assert.ok(longCalls[6].messages[0].content[0].text.includes('[earlier review rounds of this task]'), 'the rebuilt prompt keeps a one-line history')
}

// 39. v0.6.1 #18: the extracted modules are standalone and unit-testable
{
  const evidence = await import('../evidence.js')
  const verdicts = await import('../review-verdict.js')
  assert.equal(evidence.unquoteGitPath('"docs/\\344\\275\\277.md"'), 'docs/使.md')
  assert.deepEqual(evidence.statusPathsOf(' M docs/使用.md\n?? src/my module.js\nR  old.js -> new.js\n'), [
    'docs/使用.md',
    'src/my module.js',
    'new.js',
  ])
  assert.equal(verdicts.parseReviewVerdict('nope').ok, false)
  assert.equal(verdicts.summarizeRequirementChecks([
    { requirement: 'a', status: 'satisfied', evidence: 'x' },
    { requirement: 'b', status: 'missing', evidence: 'y' },
  ]).satisfied, 1)
  assert.ok(verdicts.ORCHESTRATOR_REVIEW_PROMPT.includes('FINAL QUALITY GATE'))

  // v0.6.4 #2: `..foo.js` is a legal filename, not a path escaping the base.
  assert.equal(evidence.isInsideRelative('..foo.js'), true)
  assert.equal(evidence.isInsideRelative('src/..foo.js'), true)
  assert.equal(evidence.isInsideRelative('../escape.js'), false)
  assert.equal(evidence.isInsideRelative('..\\escape.js'), false, 'a Windows-style escape is rejected on any host')
  assert.equal(evidence.isInsideRelative('..'), false)

  // `git rev-parse --show-toplevel` returns a canonical path; a symlinked cwd
  // must still normalize to a repository-relative path (including new files).
  const canonicalRoot = mkdtempSync(join(tmpdir(), 'orch-canonical-'))
  mkdirSync(join(canonicalRoot, 'packages/web/src'), { recursive: true })
  const linkParent = mkdtempSync(join(tmpdir(), 'orch-link-'))
  const linkedCwd = join(linkParent, 'web-link')
  if (symlinkForTest(join(canonicalRoot, 'packages/web'), linkedCwd, process.platform === 'win32' ? 'junction' : 'dir')) {
    assert.equal(
      evidence.repoRelativePath(linkedCwd, canonicalRoot, 'src/app.js'),
      'packages/web/src/app.js',
      'a symlinked cwd still resolves against the canonical repository root',
    )
    assert.equal(
      evidence.repoRelativePath(linkedCwd, canonicalRoot, 'src/not-written-yet.js'),
      'packages/web/src/not-written-yet.js',
      'a file that does not exist yet is normalized through its canonical parent',
    )
  }
}

// 40. v0.6.4 #2: git paths are resolved against the repository root, so a
// session started in a monorepo subdirectory still sees its untracked files.
{
  const monoRepo = mkdtempSync(join(tmpdir(), 'orch-mono-'))
  execFileSync('git', ['init'], { cwd: monoRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: monoRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: monoRepo })
  mkdirSync(join(monoRepo, 'packages/web/src'), { recursive: true })
  writeFileSync(join(monoRepo, 'packages/web/src/app.js'), 'export const MONO_TRACKED = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: monoRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: monoRepo })

  const webDir = join(monoRepo, 'packages/web')
  writeFileSync(join(webDir, 'src/app.js'), 'export const MONO_TRACKED = 2\n', 'utf8')
  writeFileSync(join(webDir, 'src/new-file.js'), 'export const MONO_UNTRACKED = 3\n', 'utf8')
  writeFileSync(join(webDir, '..foo.js'), 'export const MONO_DOTS_NAME = 4\n', 'utf8')

  const monoAgent = {
    id: 'session-mono',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-mono', cwd: webDir },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Update the web package' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: monoAgent, callId: 'mono-sel' })
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Monorepo reviewed.', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'monorepo', verification: 'git status' }, { agent: monoAgent })
  const monoBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(monoBody.includes('MONO_UNTRACKED'), 'an untracked file in a monorepo subdirectory is read')
  assert.ok(monoBody.includes('MONO_DOTS_NAME'), 'a legal ..foo name inside the repo is not rejected')
  assert.ok(monoBody.includes('MONO_TRACKED = 2'), 'a tracked change in a monorepo subdirectory is sent')
  assert.ok(monoBody.includes('packages/web/src/app.js'), 'changed paths stay repo-relative')

  // Rewriting an already-untracked file in the subdirectory must flip the
  // fingerprint; joining cwd + repo-relative path silently hashed :missing.
  await runToolExec({ agent: monoAgent, name: 'bash' }, async () => {
    writeFileSync(join(webDir, 'src/new-file.js'), 'export const MONO_UNTRACKED = 5\n', 'utf8')
    return { isError: false }
  })
  await runTurnStopping({ agent: monoAgent, turn: 1 })
  assert.equal(monoAgent.steered.length, 1, 'a rewritten untracked subdirectory file is detected')
}

// 41. v0.6.4 #1: a conversation that never picked its own model is frozen the
// first time it actually runs through the Orchestrator, so a default promoted
// elsewhere cannot silently re-point it later.
{
  const { freshStore, resolveEffectiveConfig, writeOrchestratorPreference } = await import('../state.js')
  const inheritedAgent = {
    id: 'session-inherit-probe',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-inherit-probe', cwd: repoDir },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Inherit the default' }] }],
    },
  }
  const inheritedBefore = resolveEffectiveConfig(freshStore(), 'session-inherit-probe')
  assert.equal(inheritedBefore.selectionScope, 'global', 'the probe starts on the global default')
  await tools.get('orchestrator_models').execute({}, { agent: inheritedAgent })
  const pinnedEntry = freshStore().sessions['session-inherit-probe']
  assert.ok(pinnedEntry, 'the first Orchestrator call creates a session entry')
  assert.equal(pinnedEntry.selection.model, inheritedBefore.selection.model)
  assert.equal(pinnedEntry.executorSelection.model, 'fast-exec', 'the inherited Executor default is frozen too')
  assert.equal(typeof pinnedEntry.pinnedAt, 'number', 'the frozen entry records pinnedAt')

  writeOrchestratorPreference({
    scope: 'session',
    sessionId: 'session-inherit-promoter',
    hasSelection: true,
    alsoSetDefault: true,
    selection: { provider: 'mock', model: 'promoted-probe' },
  })
  assert.equal(
    resolveEffectiveConfig(freshStore(), 'session-inherit-probe').selection.model,
    inheritedBefore.selection.model,
    'the in-flight conversation keeps the model it was actually using',
  )
  assert.equal(
    resolveEffectiveConfig(freshStore(), 'session-inherit-new').selection.model,
    'promoted-probe',
    'a conversation started afterwards inherits the new default',
  )
}

// 42. v0.6.4 #4: read-only extension tools and a read-only subagent/workflow
// call keep the gate clean; an unknown tool that actually changes a file dirties it.
{
  const extRepo = mkdtempSync(join(tmpdir(), 'orch-ext-tools-'))
  execFileSync('git', ['init'], { cwd: extRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: extRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: extRepo })
  writeFileSync(join(extRepo, 'base.js'), 'export const BASE = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: extRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: extRepo })

  const extAgent = {
    id: 'session-ext-tools',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-ext-tools', cwd: extRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Explain the code' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: extAgent, callId: 'ext-sel' })

  await runToolExec({ agent: extAgent, name: 'present' }, async () => ({ isError: false }))
  await runTurnStopping({ agent: extAgent, turn: 1 })
  assert.equal(extAgent.steered.length, 0, 'a read-only host tool does not dirty the workspace')
  assert.notEqual(getSessionOrchestration('session-ext-tools')?.reviewGate, 'needs_review')

  await runToolExec({ agent: extAgent, name: 'mcp__demo__inspect' }, async () => ({ isError: false }))
  await runTurnStopping({ agent: extAgent, turn: 1 })
  assert.equal(extAgent.steered.length, 0, 'an unknown tool that changes nothing does not dirty the workspace')
  assert.notEqual(getSessionOrchestration('session-ext-tools')?.reviewGate, 'needs_review')

  await runToolExec({ agent: extAgent, name: 'mcp__demo__mutate' }, async () => {
    writeFileSync(join(extRepo, 'mcp-output.txt'), 'written by an unknown tool\n', 'utf8')
    return { isError: false }
  })
  assert.equal(getSessionOrchestration('session-ext-tools')?.reviewGate, 'needs_review',
    'an unknown tool that writes a file flips the gate')
  await runTurnStopping({ agent: extAgent, turn: 1 })
  assert.equal(extAgent.steered.length, 1, 'the changed workspace is reported before delivery')
}

// 43. v0.6.4 #3: hitting maxReviewRounds releases the gate as its own
// 'exhausted' state, and a new user turn resets it to 'clean'.
{
  const exhaustedRepo = mkdtempSync(join(tmpdir(), 'orch-exhausted-'))
  execFileSync('git', ['init'], { cwd: exhaustedRepo })
  const exhaustedMessages = [{ role: 'user', content: [{ type: 'text', text: 'Keep trying' }] }]
  const exhaustedAgent = {
    id: 'session-exhausted',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-exhausted', cwd: exhaustedRepo },
      deriveMessages: () => exhaustedMessages,
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: exhaustedAgent, callId: 'exhausted-sel' })
  const failResponse = JSON.stringify({
    verdict: 'fail',
    summary: 'Still broken',
    findings: [{ severity: 'major', problem: 'Unresolved issue' }],
  })
  for (let round = 1; round <= 3; round += 1) {
    nextLlmResponse = failResponse
    await tools.get('orchestrator_review').execute({ summary: `round ${round}`, verification: 'none' }, { agent: exhaustedAgent })
    await runTurnStopping({ agent: exhaustedAgent, turn: 1 })
  }
  assert.equal(getSessionOrchestration('session-exhausted')?.reviewGate, 'exhausted',
    'the retry cap is published as its own exhausted state')
  assert.ok(exhaustedAgent.steered.at(-1).content[0].text.includes('failed 3 times in a row'))

  exhaustedMessages.push({ role: 'user', content: [{ type: 'text', text: 'New instruction' }] })
  await runTurnStopping({ agent: exhaustedAgent, turn: 2 })
  assert.equal(getSessionOrchestration('session-exhausted')?.reviewGate, 'clean',
    'a new user turn resets the released gate')
  assert.equal(exhaustedAgent.steered.length, 3, 'the reset turn does not steer again')
}

// 44. v0.6.4 #5: an edit that lands while the review is in flight cannot be
// unlocked by the stale pass that only saw the previous bytes.
{
  const staleRepo = mkdtempSync(join(tmpdir(), 'orch-stale-'))
  execFileSync('git', ['init'], { cwd: staleRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: staleRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: staleRepo })
  writeFileSync(join(staleRepo, 'app.js'), 'export const V = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: staleRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: staleRepo })

  const staleAgent = {
    id: 'session-stale-review',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-stale-review', cwd: staleRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Ship it' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: staleAgent, callId: 'stale-sel' })
  await runToolExec({ agent: staleAgent, name: 'edit', arguments: { file_path: 'app.js' } }, async () => {
    writeFileSync(join(staleRepo, 'app.js'), 'export const V = 2\n', 'utf8')
    return { isError: false }
  })

  let editedDuringReview = false
  streamHook = async () => {
    await runToolExec({ agent: staleAgent, name: 'edit', arguments: { file_path: 'app.js' } }, async () => {
      writeFileSync(join(staleRepo, 'app.js'), 'export const V = 3 // MID_REVIEW_EDIT\n', 'utf8')
      return { isError: false }
    })
    editedDuringReview = true
  }
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Looks good.', findings: [] })
  const staleReview = await tools.get('orchestrator_review').execute({ summary: 'v2', verification: 'ok' }, { agent: staleAgent })
  assert.equal(editedDuringReview, true)
  assert.equal(staleReview.verdict, 'pass')
  assert.ok(staleReview.note.includes('changed while this review was running'), 'the stale pass is disclosed')
  assert.equal(getSessionOrchestration('session-stale-review')?.reviewGate, 'needs_review',
    'a stale pass does not unlock the gate')
  await runTurnStopping({ agent: staleAgent, turn: 1 })
  assert.equal(staleAgent.steered.length, 1, 'the unreviewed edit is reported before delivery')

  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Now reviewed.', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'v3', verification: 'ok' }, { agent: staleAgent })
  const staleFollowUp = lastStreamOptions.messages.at(-1).content[0].text
  assert.ok(staleFollowUp.includes('MID_REVIEW_EDIT'), 'the next review sends the change made during the previous one')
  assert.equal(getSessionOrchestration('session-stale-review')?.reviewGate, 'passed')
}

// 45. v0.6.4 #8: a single-turn re-review re-sends the diff of files referenced
// by unresolved findings (and of focus areas) even when their bytes did not
// change since the previous round.
{
  const noThreadTools = new Map()
  const noThreadCalls = []
  const noThreadLlm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'single-turn', name: 'SingleTurn' }],
    resolveModelInfo: async () => ({
      provider: 'mock',
      id: 'single-turn',
      name: 'SingleTurn',
      context: { contextWindow: 64000 },
      inputModalities: ['text'],
    }),
    prepareCall: async (config) => ({
      config,
      context: { contextWindow: 64000 },
      inputModalities: ['text'],
      stream: async function* (options) {
        noThreadCalls.push(structuredClone(options.messages))
        const reply = noThreadCalls.length === 1
          ? {
              verdict: 'fail',
              summary: 'Main still needs work',
              findings: [{ severity: 'major', file: 'main.js', problem: 'MAIN_FINDING_OPEN' }],
            }
          : { verdict: 'pass', summary: 'Both re-checked', findings: [] }
        yield { type: 'text-delta', index: 0, text: JSON.stringify(reply) }
        yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 40, cacheReadTokens: 0 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const noThreadCtx = {
    tools: { register: def => noThreadTools.set(def.name, def) },
    get(name) {
      if (name === 'systemPrompt') return { section: () => () => {} }
      if (name === 'llm') return noThreadLlm
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(noThreadCtx) },
    on() { return () => {} },
  }
  apply(noThreadCtx, { reviewThread: 'off', diffMaxChars: 4000 })
  const singleTurnRepo = mkdtempSync(join(tmpdir(), 'orch-single-turn-'))
  execFileSync('git', ['init'], { cwd: singleTurnRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: singleTurnRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: singleTurnRepo })
  writeFileSync(join(singleTurnRepo, 'main.js'), 'export const MAIN = 1\n', 'utf8')
  writeFileSync(join(singleTurnRepo, 'other.js'), 'export const OTHER = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: singleTurnRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: singleTurnRepo })
  writeFileSync(join(singleTurnRepo, 'main.js'), 'export const MAIN = 2 // MAIN_STILL_OPEN\n', 'utf8')
  writeFileSync(join(singleTurnRepo, 'other.js'), 'export const OTHER = 2 // FOCUS_RECHECK\n', 'utf8')
  const singleTurnAgent = {
    id: 'session-single-turn',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-single-turn', cwd: singleTurnRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Fix main and other' }] }],
    },
  }
  await noThreadTools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'single-turn', scope: 'session', userNamed: true,
  }, { agent: singleTurnAgent, callId: 'single-turn-sel' })
  await noThreadTools.get('orchestrator_review').execute({ summary: 'r1', verification: 'none' }, { agent: singleTurnAgent })
  await noThreadTools.get('orchestrator_review').execute({
    summary: 'r2',
    verification: 'none',
    focus: ['other.js'],
  }, { agent: singleTurnAgent })
  assert.equal(noThreadCalls[1].length, 1, 'the second round is a fresh single-turn prompt')
  const singleTurnSecond = noThreadCalls[1][0].content[0].text
  assert.ok(!singleTurnSecond.includes('byte-identical'), 'the re-review does not skip the diff')
  assert.ok(singleTurnSecond.includes('MAIN_STILL_OPEN'),
    'the file behind an unresolved major finding is sent even though its bytes did not change')
  assert.ok(singleTurnSecond.includes('FOCUS_RECHECK'),
    'a focus area is sent even though its bytes did not change')
}

// 46. v0.6.4 #1: the entry created for a live inheriting conversation must
// survive `saveStore`'s 200-session pruning — otherwise the very save that
// freezes it evicts it and the conversation is re-pointed after all.
{
  const { loadStore, saveStore, writeOrchestratorPreference } = await import('../state.js')
  const seededAt = Date.now() - 60_000
  const bulkStore = {
    selection: { provider: 'mock', model: 'base-default' },
    sessions: {},
  }
  for (let index = 0; index < 200; index += 1) {
    bulkStore.sessions[`bulk-session-${index}`] = {
      selection: { provider: 'mock', model: `bulk-${index}` },
      updatedAt: seededAt + index,
    }
  }
  saveStore(bulkStore)

  writeOrchestratorPreference({
    scope: 'session',
    sessionId: 'bulk-promoter',
    hasSelection: true,
    alsoSetDefault: true,
    selection: { provider: 'mock', model: 'new-default' },
    activeSessionIds: ['bulk-live-inheriting'],
  })

  const capped = loadStore()
  const frozen = capped.sessions['bulk-live-inheriting']
  assert.ok(frozen, 'the frozen live session survives pruning at the 200-entry cap')
  assert.equal(frozen.selection.model, 'base-default', 'it keeps the model it was inheriting')
  assert.equal(typeof frozen.pinnedAt, 'number')
  assert.equal(capped.sessions['bulk-promoter'].selection.model, 'new-default', 'the promoter entry is kept')
  assert.equal(capped.selection.model, 'new-default')
}

// 47. v0.6.6 #10: a preference write adopts itself, the stamp cannot collide
// inside one millisecond, and both halves describe providers through one helper.
{
  const { statSync } = await import('node:fs')
  const { describeAllProviders } = await import('../model-catalogue.js')
  const { freshStore, preferenceStamp, writeOrchestratorPreference } = await import('../state.js')

  const first = writeOrchestratorPreference({
    scope: 'global',
    hasSelection: true,
    selection: { provider: 'mock', model: 'adopt-probe-1' },
  })
  assert.equal(freshStore(), first, 'the write is adopted without a second read of the file')
  const second = writeOrchestratorPreference({
    scope: 'global',
    hasSelection: true,
    selection: { provider: 'mock', model: 'adopt-probe-2' },
  })
  assert.equal(freshStore(), second)
  assert.equal(freshStore().selection.model, 'adopt-probe-2', 'two writes in the same millisecond cannot be missed')
  assert.equal(loadStore().selection.model, 'adopt-probe-2')
  // mtime alone repeats when two atomic renames land in one millisecond; size and
  // inode make the stamp usable as a cache key.
  assert.match(preferenceStamp(), /^[\d.]+:\d+:\d+$/)

  if (process.platform !== 'win32') {
    const catalogueMode = statSync(new URL('../model-catalogue.js', import.meta.url)).mode & 0o777
    assert.equal(catalogueMode.toString(8), '644', 'shared helper is readable like the other sources')
  } else {
    // Windows has no POSIX mode bits (stat reports 0o666); only readability is meaningful.
    assert.ok((statSync(new URL('../model-catalogue.js', import.meta.url)).mode & 0o444) !== 0)
  }

  let active = 0
  let maxActive = 0
  const listed = []
  const slowLlm = {
    listProviders: () => [{ id: 'p1', name: 'P1' }, { id: 'p2' }, { id: 'broken' }],
    listModels: async (providerId) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 15))
      if (providerId === 'broken') throw new Error('missing credential')
      active -= 1
      return [{ id: `${providerId}-model` }]
    },
    resolveModelInfo: async (provider, model) => ({ provider, id: model, context: { contextWindow: 32000 } }),
  }
  const described = await describeAllProviders(slowLlm, {
    onModelsListed: (providerId, models) => listed.push(`${providerId}:${models.length}`),
  })
  assert.deepEqual(described.map(entry => entry.provider.id), ['p1', 'p2', 'broken'], 'source order is preserved')
  assert.ok(maxActive >= 2, 'providers are listed concurrently')
  assert.equal(described[2].error, 'missing credential', 'one broken provider does not empty the catalogue')
  assert.equal(described[2].described.length, 0)
  assert.equal(described[0].described[0].info.context.contextWindow, 32000)
  assert.deepEqual(listed.sort(), ['p1:1', 'p2:1'])

  // A metadata lookup that never answers must not hold the model pick open.
  const hangLlm = {
    listProviders: () => [{ id: 'hang-provider' }],
    listModels: async () => [{ id: 'hang-model' }],
    resolveModelInfo: () => new Promise(() => {}),
  }
  const previousLlm = ctx.llm
  ctx.llm = hangLlm
  const hangAgent = {
    id: 'session-hang',
    steer() {},
    session: { header: { id: 'session-hang' }, deriveMessages: () => [] },
  }
  const startedAt = Date.now()
  // The lookup's timeout timer is unref'd, so an otherwise idle test process
  // would exit before it fires; a keep-alive interval stands in for the Host's
  // live event loop.
  const keepAlive = setInterval(() => {}, 25)
  try {
    const out = await tools.get('orchestrator_select').execute({
      role: 'orchestrator',
      provider: 'hang-provider',
      model: 'hang-model',
      reasoningEffort: 'high',
      scope: 'session',
      userNamed: true,
    }, { agent: hangAgent, callId: 'hang-select' })
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 3500, `a hanging resolveModelInfo is bounded by the timeout (${elapsed}ms)`)
    assert.equal(out.selection.model, 'hang-model', 'the choice is still saved')
    assert.ok(String(out.warning ?? '').includes('could not be verified'), 'the skipped effort check is reported')
    assert.equal(loadStore().sessions['session-hang'].selection.model, 'hang-model')
  } finally {
    clearInterval(keepAlive)
    ctx.llm = previousLlm
  }
}

// 48. v0.6.6 #12: a large change keeps a focus file's head, the stat counts every
// file, and oversized untracked files are reported apart from quota truncation.
{
  const { formatDiffStat, readUntrackedEvidence } = await import('../evidence.js')
  const chunkOf = (name, body) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${body}\n`
  const firstFocus = chunkOf('focus-a.js', `+${'A'.repeat(1200)}`)
  const secondFocus = chunkOf('focus-b.js', `+${'B'.repeat(1400)}`)
  const priority = new Set(['focus-a.js', 'focus-b.js'])

  const sliced = prioritizeDiff(`${firstFocus}${secondFocus}`, 2500, priority)
  assert.ok(sliced.diff.includes('AAAA'), 'the first focus file is kept whole')
  assert.ok(sliced.diff.includes('BBBB'), 'the second focus file keeps its head instead of vanishing')
  assert.ok(sliced.diff.includes('truncated'), 'the head slice is marked as cut')
  assert.ok(sliced.omittedPaths.has('focus-b.js'), 'a sliced file still counts as unreviewed next round')
  assert.ok(!sliced.omittedPaths.has('focus-a.js'))
  assert.ok(sliced.diff.length <= 2600, `the slice stays near the budget (${sliced.diff.length})`)

  const tooTight = prioritizeDiff(`${firstFocus}${secondFocus}`, 1500, priority)
  assert.ok(!tooTight.diff.includes('BBBB'), 'below the slice threshold the file is omitted whole')
  assert.ok(tooTight.omittedPaths.has('focus-b.js'))

  // 205 files: the rendered listing is capped, the totals are not
  const many = Array.from({ length: 205 }, (_, index) => chunkOf(`bulk-${index}.js`, '-old\n+new')).join('')
  const stat = formatDiffStat(many)
  assert.equal(stat.files, 205)
  assert.equal(stat.added, 205)
  assert.equal(stat.removed, 205)
  assert.ok(stat.text.includes('…(+5 more file(s))'))
  assert.equal(stat.text.split('\n').filter(line => line.includes(' | ')).length, 200)

  const untrackedRepo = mkdtempSync(join(tmpdir(), 'orch-untracked-'))
  writeFileSync(join(untrackedRepo, 'huge-new.js'), 'x'.repeat(100 * 1024), 'utf8')
  writeFileSync(join(untrackedRepo, 'small-new.js'), 'export const SMALL = 1\n', 'utf8')
  const untracked = readUntrackedEvidence(untrackedRepo, '?? huge-new.js\n?? small-new.js\n', 4000)
  assert.deepEqual([...untracked.blocks.keys()], ['small-new.js'])
  assert.deepEqual(untracked.tooLarge.map(item => item.split(' ')[0]), ['huge-new.js'])
  assert.ok(untracked.text.includes('skipped (too large)'))
  assert.ok(!untracked.text.includes('more untracked file(s) omitted'), 'a too-large file is not a quota omission')

  const onlyHuge = readUntrackedEvidence(untrackedRepo, '?? huge-new.js\n', 4000)
  assert.equal(onlyHuge.blocks.size, 0)
  assert.ok(onlyHuge.text.includes('too large'), 'an annotation-only result is still reported')
}

// 49. v0.6.6 #10: concurrent catalogue consumers share one in-flight build, so a
// plan and a listing in the same turn pay for one provider walk, not two.
{
  const fresh = await import('../index.js?single-flight=1')
  const freshTools = new Map()
  let listCalls = 0
  const sharedLlm = {
    listProviders: () => [{ id: 'sf', name: 'SF' }],
    listModels: async () => {
      listCalls += 1
      await new Promise(resolve => setTimeout(resolve, 15))
      return [{ id: 'sf-model', name: 'SFModel' }]
    },
    resolveModelInfo: async (provider, model) => ({ provider, id: model, context: { contextWindow: 1000 } }),
  }
  const freshCtx = {
    tools: { register: definition => freshTools.set(definition.name, definition) },
    get(name) {
      return name === 'llm' ? sharedLlm : undefined
    },
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(freshCtx) },
    on() { return () => {} },
  }
  fresh.apply(freshCtx, {})
  const listing = freshTools.get('orchestrator_models')
  assert.ok(listing, 'the second instance registers its tools')
  const agent = {
    id: 'session-single-flight',
    steer() {},
    session: { header: { id: 'session-single-flight' }, deriveMessages: () => [] },
  }
  const [one, two] = await Promise.all([
    listing.execute({}, { agent }),
    listing.execute({}, { agent }),
  ])
  assert.equal(listCalls, 1, 'two concurrent listings share one provider walk')
  assert.ok(one.providers[0].models.some(model => model.model === 'sf-model'))
  assert.deepEqual(two.providers, one.providers)
}

// 50. v0.7.0 #14: the runtime cites the shell checks it actually observed under
// the Executor's verification text, and a check older than the last edit is stale.
{
  const checksRepo = mkdtempSync(join(tmpdir(), 'orch-checks-'))
  execFileSync('git', ['init'], { cwd: checksRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: checksRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: checksRepo })
  writeFileSync(join(checksRepo, 'checked.js'), 'export const VALUE = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: checksRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: checksRepo })

  const checkAgent = {
    id: 'session-checks',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-checks', cwd: checksRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Verify VALUE' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: checkAgent, callId: 'checks-sel' })

  const runShell = (command) => runToolExec(
    { agent: checkAgent, name: 'bash', arguments: { command } },
    async () => ({ isError: false, content: [{ type: 'text', text: `PASS 12 tests for ${command}` }] }),
  )
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Checked.', findings: [] })

  await runShell('npm test')
  await tools.get('orchestrator_review').execute({ summary: 'first', verification: 'ran npm test' }, { agent: checkAgent })
  const firstBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(firstBody.includes('[runtime-observed shell checks]'), 'the review carries the observed checks block')
  assert.ok(firstBody.includes('npm test · ok'), 'the command and its exit status are cited')
  assert.ok(firstBody.includes('· fresh'), 'a check newer than the last edit is fresh')
  assert.ok(firstBody.includes('PASS 12 tests'), 'the output tail is attached')

  // An edit after the check makes every earlier check stale.
  writeFileSync(join(checksRepo, 'checked.js'), 'export const VALUE = 2\n', 'utf8')
  await runToolExec({ agent: checkAgent, name: 'edit', arguments: { file_path: join(checksRepo, 'checked.js') } }, async () => ({ isError: false }))
  await tools.get('orchestrator_review').execute({ summary: 'second', verification: 'ran npm test' }, { agent: checkAgent })
  const secondBody = lastStreamOptions.messages.at(-1).content[0].text
  assert.ok(secondBody.includes('stale (workspace changed after it ran)'), 'a check that predates the edit is stale')
  assert.ok(!secondBody.includes('npm test · ok · ' + '0ms · fresh'), 'the stale check is not reported as fresh')

  // Re-running the check after the edit restores freshness.
  await runShell('npm test -- --run')
  await tools.get('orchestrator_review').execute({ summary: 'third', verification: 'reran tests' }, { agent: checkAgent })
  const thirdBody = lastStreamOptions.messages.at(-1).content[0].text
  const thirdLines = thirdBody.split('\n').filter(line => line.startsWith('- npm test -- --run'))
  assert.equal(thirdLines.length, 1)
  assert.ok(thirdLines[0].includes('fresh'), 'the re-run check is fresh again')

  // A read-only shell command in an already dirty workspace must not bump the
  // mutation counter: doing so marked earlier passing checks stale.
  writeFileSync(join(checksRepo, 'checked.js'), 'export const VALUE = 3\n', 'utf8')
  await runToolExec({ agent: checkAgent, name: 'edit', arguments: { file_path: join(checksRepo, 'checked.js') } }, async () => ({ isError: false }))
  await runShell('npm test -- --verify')
  await runShell('git status --porcelain')
  await tools.get('orchestrator_review').execute({ summary: 'fifth', verification: 'tested after the edit' }, { agent: checkAgent })
  const fifthBody = lastStreamOptions.messages.at(-1).content[0].text
  const stillFresh = fifthBody.split('\n').filter(line => line.startsWith('- npm test -- --verify'))
  assert.equal(stillFresh.length, 1)
  assert.ok(stillFresh[0].includes('fresh'), 'a read-only shell call does not stale earlier checks')
}

// 51. v0.7.0 #15: per-role efforts and the lightweight stall model
{
  const { writeOrchestratorPreference } = await import('../state.js')
  const rolesRepo = mkdtempSync(join(tmpdir(), 'orch-roles-'))
  execFileSync('git', ['init'], { cwd: rolesRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: rolesRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: rolesRepo })
  writeFileSync(join(rolesRepo, 'roles.js'), 'export const ONE = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: rolesRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: rolesRepo })

  const roleAgent = {
    id: 'session-roles',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-roles', cwd: rolesRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Apply the role split' }] }],
    },
  }
  writeOrchestratorPreference({
    scope: 'session',
    sessionId: 'session-roles',
    hasSelection: true,
    selection: { provider: 'mock', model: 'top-tier', reasoningEffort: 'high' },
    hasRoleEfforts: true,
    roleEfforts: { review: 'low', stall: 'low' },
    hasStallSelection: true,
    stallSelection: { provider: 'mock', model: 'fast-exec' },
  })

  prepareConfigs.length = 0
  nextLlmResponse = '**Plan**\n1. do it'
  await tools.get('orchestrator_plan').execute({ summary: 'plan' }, { agent: roleAgent })
  assert.equal(prepareConfigs.at(-1).reasoningEffort, 'high', 'an unconfigured role keeps the main effort')

  nextLlmResponse = 'Keep the named export.'
  await tools.get('orchestrator_decide').execute({ question: 'Which export?' }, { agent: roleAgent })
  assert.equal(prepareConfigs.at(-1).reasoningEffort, 'high', 'decide also falls back while unconfigured')

  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Roles ok.', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'roles', verification: 'none' }, { agent: roleAgent })
  assert.equal(prepareConfigs.at(-1).reasoningEffort, 'low', 'review uses its own effort')

  // Two failing shell commands trigger the automatic stall check, which runs on
  // the lighter dedicated model with its own effort.
  await runToolExec({ agent: roleAgent, name: 'bash', arguments: { command: 'false' } }, async () => ({ isError: true }))
  await runToolExec({ agent: roleAgent, name: 'bash', arguments: { command: 'false' } }, async () => ({ isError: true }))
  nextLlmResponse = 'Re-check the failing assertion before editing again.'
  prepareConfigs.length = 0
  await runPreStep({ agent: roleAgent, step: 9 }, async () => ({ kind: 'enter' }))
  const stallConfig = prepareConfigs.at(-1)
  assert.equal(stallConfig.provider, 'mock')
  assert.equal(stallConfig.model, 'fast-exec', 'the stall check runs on the dedicated lighter model')
  assert.equal(stallConfig.reasoningEffort, 'low')
}

// 52. v0.7.0 #16: the runtime publishes stop / reset / bypass hooks the panel uses
{
  const { getOrchestratorControls } = await import('../state.js')
  const ctlRepo = mkdtempSync(join(tmpdir(), 'orch-controls-'))
  execFileSync('git', ['init'], { cwd: ctlRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ctlRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ctlRepo })
  writeFileSync(join(ctlRepo, 'ctl.js'), 'export const N = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: ctlRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ctlRepo })

  const ctlAgent = {
    id: 'session-controls',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-controls', cwd: ctlRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Control me' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: ctlAgent, callId: 'ctl-sel' })

  const controls = getOrchestratorControls('session-controls')
  assert.ok(controls, 'the conversation exposes live controls')

  const epochOne = controls.resetReviewSession()
  const epochTwo = controls.resetReviewSession()
  assert.equal(typeof epochOne, 'number')
  assert.equal(epochTwo, epochOne + 1, 'resetting the review session advances the epoch')

  writeFileSync(join(ctlRepo, 'ctl.js'), 'export const N = 2\n', 'utf8')
  await runToolExec({ agent: ctlAgent, name: 'edit', arguments: { file_path: join(ctlRepo, 'ctl.js') } }, async () => ({ isError: false }))
  assert.equal(getSessionOrchestration('session-controls').reviewGate, 'needs_review')
  assert.equal(controls.bypassGateOnce(), true)
  assert.equal(getSessionOrchestration('session-controls').reviewGate, 'clean', 'the gate is released once')
  await runTurnStopping({ agent: ctlAgent, turn: 1 })
  assert.equal(ctlAgent.steered.length, 0, 'a released gate no longer nudges the Executor')

  // An in-flight review is interrupted without ending the conversation. The
  // review collects git evidence first, so wait for the stream itself to start.
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'slow', findings: [] })
  streamDelayMs = 4000
  let markStreamStarted
  const streamStarted = new Promise((resolve) => { markStreamStarted = resolve })
  streamHook = async () => { markStreamStarted() }
  const pending = tools.get('orchestrator_review').execute({ summary: 'slow', verification: 'none' }, { agent: ctlAgent })
  await streamStarted
  assert.equal(controls.interrupt(), true, 'an active Orchestrator call is reported as interrupted')
  const interrupted = await pending
  streamDelayMs = 0
  assert.equal(interrupted.verdict, 'interrupted')
}

// 53. v0.7.0 #17: repository rules, forced full diff, and context excerpts
{
  const { relative } = await import('node:path')
  const rulesRepo = mkdtempSync(join(tmpdir(), 'orch-rules-'))
  execFileSync('git', ['init'], { cwd: rulesRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: rulesRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: rulesRepo })
  mkdirSync(join(rulesRepo, '.dsh'), { recursive: true })
  writeFileSync(join(rulesRepo, '.dsh', 'orchestrator-review.md'), '- Never use `eval`.\n- Keep every export named.\n', 'utf8')
  writeFileSync(join(rulesRepo, 'lib.js'), 'export const A = 1\nexport const B = 2\nexport const C = 3\n', 'utf8')
  writeFileSync(join(rulesRepo, 'other.js'), 'export const OTHER = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: rulesRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: rulesRepo })

  const outsideDir = mkdtempSync(join(tmpdir(), 'orch-outside-'))
  writeFileSync(join(outsideDir, 'secret.js'), 'export const SECRET = 1\n', 'utf8')
  const outsideSpec = relative(rulesRepo, join(outsideDir, 'secret.js'))
  writeFileSync(join(rulesRepo, 'logo.png'), 'not-really-a-png', 'utf8')
  // A plain .txt symlink that resolves into `.git`: the raw path looks fine, the
  // real location must still be filtered.
  const gitLinkAvailable = symlinkForTest(join(rulesRepo, '.git', 'config'), join(rulesRepo, 'git-link.txt'))

  const rulesAgent = {
    id: 'session-rules',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-rules', cwd: rulesRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Add numbers' }] }],
    },
  }
  await tools.get('orchestrator_select').execute({
    role: 'orchestrator', provider: 'mock', model: 'top-tier', scope: 'session', userNamed: true,
  }, { agent: rulesAgent, callId: 'rules-sel' })
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Rules applied.', findings: [] })

  writeFileSync(join(rulesRepo, 'lib.js'), 'export const A = 1\nexport const B = 20\nexport const C = 3\n', 'utf8')
  writeFileSync(join(rulesRepo, 'other.js'), 'export const OTHER = 2\n', 'utf8')
  await tools.get('orchestrator_review').execute({ summary: 'first', verification: 'none' }, { agent: rulesAgent })
  const firstBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(firstBody.includes('[repository review rules]'), 'the repository rules section is attached')
  assert.ok(firstBody.includes('Never use `eval`'), 'the rules text reaches the reviewer')
  assert.ok(firstBody.includes('diff --git a/other.js'), 'the first round carries every changed file')

  // Only lib.js changes: the incremental round drops other.js's diff.
  writeFileSync(join(rulesRepo, 'lib.js'), 'export const A = 2\nexport const B = 20\nexport const C = 3\n', 'utf8')
  await tools.get('orchestrator_review').execute({ summary: 'second', verification: 'none' }, { agent: rulesAgent })
  const secondBody = lastStreamOptions.messages.at(-1).content[0].text
  assert.ok(!secondBody.includes('diff --git a/other.js'), 'the incremental round omits the unchanged file')
  assert.ok(secondBody.includes('diff --git a/lib.js'))

  // fullDiff forces the complete diff back in.
  await tools.get('orchestrator_review').execute({ summary: 'third', verification: 'none', fullDiff: true }, { agent: rulesAgent })
  const thirdBody = lastStreamOptions.messages.at(-1).content[0].text
  assert.ok(thirdBody.includes('diff --git a/other.js'), 'fullDiff restores the unchanged file')

  // contextFiles attaches numbered excerpts and refuses anything outside the repo.
  await tools.get('orchestrator_review').execute({
    summary: 'fourth',
    verification: 'none',
    contextFiles: ['lib.js:2-3', outsideSpec, 'missing.js', 'logo.png', ...(gitLinkAvailable ? ['git-link.txt'] : [])],
  }, { agent: rulesAgent })
  const fourthBody = lastStreamOptions.messages.at(-1).content[0].text
  assert.ok(fourthBody.includes('[requested code context'), 'the context block is attached')
  assert.ok(fourthBody.includes('--- lib.js:2-3'), 'the requested line range is labelled')
  assert.ok(fourthBody.includes('2: export const B = 20'), 'lines keep their numbers')
  assert.ok(fourthBody.includes('outside the repository'), 'a path outside the repository is refused')
  assert.ok(fourthBody.includes('not found'), 'a missing path is reported instead of failing the review')
  assert.ok(fourthBody.includes('logo.png (binary or ignored path)'), 'a binary extension is skipped')
  if (gitLinkAvailable) {
    assert.ok(
      fourthBody.includes('git-link.txt (binary or ignored path)'),
      'a symlink resolving into an ignored directory is skipped',
    )
  }
}

// 54. v0.7.0 #15: preset-config role defaults are not shadowed by an empty store
{
  const { resolveEffectiveConfig } = await import('../state.js')
  // `loadStore()` materializes every key as `undefined`, which used to make a
  // bare `in` check treat "unset" as "explicitly configured".
  const emptyStore = {
    selection: undefined,
    executorSelection: undefined,
    stallSelection: undefined,
    roleEfforts: undefined,
    requireReview: undefined,
    autoStallIntervention: undefined,
    sessions: {},
  }
  const resolved = resolveEffectiveConfig(emptyStore, 'session-config-roles', {
    roleEfforts: { review: 'low', stall: 'low' },
    stallSelection: { provider: 'mock', model: 'fast-exec' },
  })
  assert.deepEqual(resolved.roleEfforts, { review: 'low', stall: 'low' }, 'config role efforts survive an empty store')
  assert.equal(resolved.stallSelection.model, 'fast-exec', 'config stall selection survives an empty store')

  // End to end: a second instance configured only through `apply(ctx, config)`
  // must route a review to the configured effort with nothing in the store.
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-config-home-'))
  try {
    const configured = await import('../index.js?config-roles=1')
    const configuredTools = new Map()
    const configs = []
    const configuredLlm = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (provider, model) => ({ provider, id: model, context: { contextWindow: 64000 } }),
      prepareCall: async (config) => {
        configs.push({ ...config })
        return {
          config: { ...config, reasoningEffort: config.reasoningEffort ?? 'high' },
          context: { contextWindow: 64000 },
          inputModalities: ['text'],
          stream: async function* () {
            yield { type: 'text-delta', text: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }) }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }
    const configuredCtx = {
      tools: { register: definition => configuredTools.set(definition.name, definition) },
      get: name => (name === 'llm' ? configuredLlm : undefined),
      effect(fn) { fn(); return () => {} },
      inject(deps, fn) { if (deps.includes('tools')) fn(configuredCtx) },
      on() { return () => {} },
    }
    configured.apply(configuredCtx, {
      provider: 'mock',
      model: 'top-tier',
      roleEfforts: { review: 'low' },
      stallSelection: { provider: 'mock', model: 'fast-exec' },
    })
    const configuredAgent = {
      id: 'session-config-roles',
      steer() {},
      session: { header: { id: 'session-config-roles' }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] },
    }
    await configuredTools.get('orchestrator_review').execute({ summary: 'cfg', verification: 'none' }, { agent: configuredAgent })
    assert.equal(configs.at(-1).provider, 'mock')
    assert.equal(configs.at(-1).model, 'top-tier')
    assert.equal(configs.at(-1).reasoningEffort, 'low', 'preset config roleEfforts reaches prepareCall')
  } finally {
    process.env.DSH_HOME = previousHome
  }
}

// 55. v0.7.1 #18: the backup model answers when the primary route is unavailable
{
  const { writeOrchestratorPreference, getOrchestratorControls } = await import('../state.js')
  const fbRepo = mkdtempSync(join(tmpdir(), 'orch-fallback-'))
  execFileSync('git', ['init'], { cwd: fbRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fbRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fbRepo })
  writeFileSync(join(fbRepo, 'a.js'), 'export const A = 1\n', 'utf8')
  writeFileSync(join(fbRepo, 'b.js'), 'export const B = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: fbRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: fbRepo })

  const fbAgent = {
    id: 'session-fallback',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-fallback', cwd: fbRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Prove fallback works' }] }],
    },
  }
  writeOrchestratorPreference({
    scope: 'session',
    sessionId: 'session-fallback',
    hasSelection: true,
    selection: { provider: 'mock', model: 'top-tier', reasoningEffort: 'high' },
    hasFallbackSelection: true,
    fallbackSelection: { provider: 'mock', model: 'fast-exec' },
  })

  // Planning: the primary fails at prepareCall, the backup answers.
  failModels = new Set(['top-tier'])
  prepareConfigs.length = 0
  nextLlmResponse = '**Plan from the backup model**\n1. proceed'
  const planOut = await tools.get('orchestrator_plan').execute({ summary: 'fb' }, { agent: fbAgent })
  assert.equal(planOut.model, 'fast-exec', 'the plan came from the backup model')
  assert.equal(planOut.provider, 'mock')
  assert.ok(String(planOut.note ?? '').includes('fallback'), 'the fallback disclosure rides on the result')
  assert.equal(prepareConfigs.filter(c => c.model === 'fast-exec').length, 1, 'the backup is attempted once')

  // Review, first round on the primary to establish an incremental baseline.
  failModels = new Set()
  writeFileSync(join(fbRepo, 'a.js'), 'export const A = 2\n', 'utf8')
  writeFileSync(join(fbRepo, 'b.js'), 'export const B = 2\n', 'utf8')
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Baseline reviewed.', findings: [] })
  await tools.get('orchestrator_review').execute({ summary: 'baseline', verification: 'none' }, { agent: fbAgent })

  // Second round: only a.js changed, but the primary is down, so the backup
  // must receive the complete diff on a fresh reviewer session.
  writeFileSync(join(fbRepo, 'a.js'), 'export const A = 3\n', 'utf8')
  failModels = new Set(['top-tier'])
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Backup reviewed everything.', findings: [] })
  streamSessions.length = 0
  const reviewOut = await tools.get('orchestrator_review').execute({ summary: 'fallback review', verification: 'ran npm test' }, { agent: fbAgent })
  assert.equal(reviewOut.model, 'fast-exec')
  assert.equal(reviewOut.fallback.model, 'fast-exec', 'the tool result discloses the fallback')
  assert.ok(String(reviewOut.note ?? '').includes('fallback'))
  const fallbackBody = lastStreamOptions.messages[0].content[0].text
  assert.ok(fallbackBody.includes('diff --git a/b.js'), 'the backup reviewer sees the unchanged file too (full diff)')
  assert.ok(fallbackBody.includes('diff --git a/a.js'))
  assert.ok(String(streamSessions.at(-1)).includes('-fb'), 'the backup starts a fresh reviewer session')
  const recorded = getSessionOrchestration('session-fallback').reviews.at(-1)
  assert.equal(recorded.fallback.model, 'fast-exec', 'the panel record carries the fallback')

  // A user interrupt is never retried on the backup model.
  failModels = new Set()
  const controls = getOrchestratorControls('session-fallback')
  assert.ok(controls, 'controls exist for the conversation')
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  streamHook = async () => { markStarted() }
  streamDelayMs = 4000
  const backupAttemptsBefore = prepareConfigs.filter(c => c.model === 'fast-exec').length
  const pending = tools.get('orchestrator_review').execute({ summary: 'interrupt', verification: 'none' }, { agent: fbAgent })
  await started
  controls.interrupt()
  const interrupted = await pending
  streamDelayMs = 0
  assert.equal(interrupted.verdict, 'interrupted')
  assert.equal(
    prepareConfigs.filter(c => c.model === 'fast-exec').length,
    backupAttemptsBefore,
    'an interrupted call does not fall back',
  )

  // Interrupting the *backup* run is reported as interrupted, not as the
  // primary's earlier unavailability.
  failModels = new Set(['top-tier'])
  let markBackupStream
  const backupStarted = new Promise((resolve) => { markBackupStream = resolve })
  streamHook = async () => { markBackupStream() }
  streamDelayMs = 4000
  const pendingBackup = tools.get('orchestrator_review').execute({ summary: 'interrupt backup', verification: 'none' }, { agent: fbAgent })
  await backupStarted
  controls.interrupt()
  const backupInterrupted = await pendingBackup
  streamDelayMs = 0
  assert.equal(backupInterrupted.verdict, 'interrupted', 'a backup interrupt is not reported as unavailable')
  assert.equal(backupInterrupted.interrupted, true)

  // An interrupt during the backup's own prepareCall is still an interrupt.
  failModels = new Set(['top-tier'])
  hangPrepareModels = new Set(['fast-exec'])
  const pendingHungPlan = tools.get('orchestrator_plan').execute({ summary: 'hung backup' }, { agent: fbAgent })
  await new Promise(resolve => setTimeout(resolve, 40))
  controls.interrupt()
  const hungPlan = await pendingHungPlan
  hangPrepareModels = new Set()
  assert.equal(hungPlan.interrupted, true, 'an abort during the backup prepareCall is reported as interrupted')
  assert.equal(hungPlan.unavailable, undefined, 'it is not reported as the primary being unavailable')

  // A malformed backup reply is repaired on the backup model, not the primary.
  failModels = new Set(['top-tier'])
  nextLlmResponse = 'not json at all'
  const repairAttemptsBefore = prepareConfigs.filter(c => c.model === 'fast-exec').length
  const malformed = await tools.get('orchestrator_review').execute({ summary: 'malformed', verification: 'none' }, { agent: fbAgent })
  assert.equal(malformed.verdict, 'fail')
  const repairAttempts = prepareConfigs.filter(c => c.model === 'fast-exec').length - repairAttemptsBefore
  assert.equal(repairAttempts >= 2, true, 'the JSON repair call also runs on the backup model')

  // Leave the shared mock healthy for the following blocks.
  failModels = new Set()
  hangPrepareModels = new Set()
  streamDelayMs = 0
  streamHook = undefined
}

// 56. v0.7.1 #20: a runtime override changes the next review round
{
  const { writeOrchestratorPreference, getSessionOrchestration } = await import('../state.js')
  const ovRepo = mkdtempSync(join(tmpdir(), 'orch-override-'))
  execFileSync('git', ['init'], { cwd: ovRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ovRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ovRepo })
  writeFileSync(join(ovRepo, 'ov.js'), 'export const OV = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: ovRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ovRepo })

  const ovAgent = {
    id: 'session-override',
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: 'session-override', cwd: ovRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Override the cadence' }] }],
    },
  }
  writeOrchestratorPreference({
    scope: 'session',
    sessionId: 'session-override',
    hasSelection: true,
    selection: { provider: 'mock', model: 'top-tier' },
    hasAdvanced: true,
    advanced: { maxReviewRounds: 1 },
  })

  writeFileSync(join(ovRepo, 'ov.js'), 'export const OV = 2\n', 'utf8')
  await runToolExec({ agent: ovAgent, name: 'edit', arguments: { file_path: join(ovRepo, 'ov.js') } }, async () => ({ isError: false }))
  nextLlmResponse = JSON.stringify({
    verdict: 'fail',
    summary: 'Still wrong.',
    findings: [{ severity: 'major', file: 'ov.js', problem: 'Value is wrong' }],
  })
  await tools.get('orchestrator_review').execute({ summary: 'fail', verification: 'none' }, { agent: ovAgent })
  assert.equal(getSessionOrchestration('session-override').reviewGate, 'failed')

  // The session override says one round: the very next turn-stopping releases
  // the gate instead of nudging for another attempt (the preset default is 3).
  await runTurnStopping({ agent: ovAgent, turn: 1 })
  assert.equal(
    getSessionOrchestration('session-override').reviewGate,
    'exhausted',
    'maxReviewRounds: 1 applies to the next round without a restart',
  )
  assert.ok(String(ovAgent.steered.at(-1)?.content?.[0]?.text ?? '').includes('1 times in a row'))
}

// 57. v0.7.1 #20: a runtime reviewThread override applies to the next round
{
  const { writeOrchestratorPreference, getSessionOrchestration } = await import('../state.js')
  const rtRepo = mkdtempSync(join(tmpdir(), 'orch-threadmode-'))
  execFileSync('git', ['init'], { cwd: rtRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: rtRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: rtRepo })
  writeFileSync(join(rtRepo, 'rt.js'), 'export const RT = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: rtRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: rtRepo })

  const rtAgent = {
    id: 'session-threadmode',
    steered: [],
    steer() {},
    session: {
      header: { id: 'session-threadmode', cwd: rtRepo },
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Single-turn please' }] }],
    },
  }
  writeOrchestratorPreference({
    scope: 'session',
    sessionId: 'session-threadmode',
    hasSelection: true,
    selection: { provider: 'mock', model: 'top-tier' },
    hasAdvanced: true,
    advanced: { reviewThread: 'off' },
  })

  writeFileSync(join(rtRepo, 'rt.js'), 'export const RT = 2\n', 'utf8')
  nextLlmResponse = JSON.stringify({ verdict: 'pass', summary: 'Single-turn ok.', findings: [] })
  const out = await tools.get('orchestrator_review').execute({ summary: 'rt', verification: 'none' }, { agent: rtAgent })
  assert.equal(out.verdict, 'pass')
  assert.equal(
    getSessionOrchestration('session-threadmode').reviewMode,
    'single_config',
    'reviewThread: off takes effect on the next round',
  )
}

// 58. v0.7.1 #18/#20: preset-config fallback and advanced are honoured
{
  // This block is about *config* defaults, so pin the store at the same primary
  // earlier tests would otherwise leave behind (the store wins over the preset).
  const { writeOrchestratorPreference: writeConfigPref } = await import('../state.js')
  writeConfigPref({ scope: 'global', hasSelection: true, selection: { provider: 'mock-config', model: 'primary-model' } })
  const fresh = await import('../index.js?config-fallback=1')
  const freshTools = new Map()
  const configs = []
  let configuredStreams = 0
  const configuredLlm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, context: { contextWindow: 64000 } }),
    prepareCall: async (config) => {
      configs.push({ ...config })
      if (config.model === 'primary-model') throw new Error('primary route is down')
      return {
        config: { ...config },
        context: { contextWindow: 64000 },
        inputModalities: ['text'],
        stream: async function* () {
          configuredStreams += 1
          // First successful call is the plan, the second is the review.
          const text = configuredStreams === 1
            ? '**Plan from the configured backup**'
            : JSON.stringify({ verdict: 'pass', summary: 'Configured backup reviewed.', findings: [] })
          yield { type: 'text-delta', text }
          yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const freshCtx = {
    tools: { register: definition => freshTools.set(definition.name, definition) },
    get: name => (name === 'llm' ? configuredLlm : undefined),
    effect(fn) { fn(); return () => {} },
    inject(deps, fn) { if (deps.includes('tools')) fn(freshCtx) },
    on() { return () => {} },
  }
  fresh.apply(freshCtx, {
    provider: 'mock-config',
    model: 'primary-model',
    fallbackSelection: { provider: 'mock-config', model: 'backup-model' },
    advanced: { reviewThread: 'off' },
  })
  const configuredAgent = {
    id: 'session-config-fallback',
    steer() {},
    session: { header: { id: 'session-config-fallback' }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'cfg' }] }] },
  }
  const plan = await freshTools.get('orchestrator_plan').execute({ summary: 'cfg' }, { agent: configuredAgent })
  assert.equal(plan.model, 'backup-model', 'config-level fallbackSelection applies')
  assert.ok(String(plan.note ?? '').includes('fallback'))

  const { getSessionOrchestration } = await import('../state.js')
  const review = await freshTools.get('orchestrator_review').execute({ summary: 'cfg', verification: 'none' }, { agent: configuredAgent })
  assert.equal(review.verdict, 'pass')
  assert.equal(
    getSessionOrchestration('session-config-fallback').reviewMode,
    'single_config',
    'config-level advanced.reviewThread applies',
  )
}

console.log('orchestrator-mode tests passed')
