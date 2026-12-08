import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-mode-test-'))

const { apply, inject: rootInject, parseReviewVerdict } = await import('../index.js')
const { getLiveStatus, getTaskUsage, loadStore } = await import('../state.js')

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
}

// 1. Setup mocked Host ctx
const tools = new Map()
const handlers = new Map()

let mockSupportsImages = false
let nextLlmResponse = '**Goal & Constraints**\nBuild retry.\n\n**Execution Plan**\n1. Edit upload.ts\n2. Run tests'
let lastStreamOptions
let streamDelayMs = 0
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
  prepareCall: async (config) => ({
    config: { ...config, reasoningEffort: config.reasoningEffort ?? 'high' },
    context: { contextWindow: 64000 },
    inputModalities: mockSupportsImages ? ['text', 'image'] : ['text'],
    stream: async function* (options) {
      lastStreamOptions = options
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
  }),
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

await runToolExec({ agent, name: 'bash', args: {} }, async () => ({ isError: false }))
await runTurnStopping({ agent, turn: 1 })
assert.equal(agent.steered.length, 0)

// 7. File mutation marks workspace dirty -> turn-stopping steers with plugin:orchestrator-mode notice
writeFileSync(join(repoDir, 'app.js'), 'export const add = (a, b) => a + b\nexport const subtract = (a, b) => a - b\n', 'utf8')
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
assert.equal(passReview.usage, '200 in / 60 out (50% cached)')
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
  { agent: budgetAgent, name: 'edit', args: { file_path: 'zzz-touched.js' } },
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
  { agent: budgetAgent, name: 'edit', args: { file_path: 'zzz-touched.js' } },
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
const repairBody = lastStreamOptions.messages[0].content[0].text
assert.ok(repairBody.includes('draft review output to convert'), 'the repair sends the draft excerpt')
assert.ok(!repairBody.includes('repository evidence'), 'the repair does not replay the diff')
assert.equal(lastStreamOptions.sessionId, 'session-repair#orch-r1-repair-1', 'repair uses an isolated sessionId')

// A repair that also fails still locks the gate.
responseQueue.push('still not json', 'no json here either')
const unrepaired = await tools.get('orchestrator_review').execute(
  { summary: 'repair fails', verification: 'none' },
  { agent: repairAgent },
)
assert.equal(unrepaired.verdict, 'fail')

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
  assert.equal(r2.usage, '1400 in / 50 out (85% cached)')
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

console.log('orchestrator-mode tests passed')
