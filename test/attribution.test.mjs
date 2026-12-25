import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'orch-attribution-home-'))

const { createFakeHost } = await import('./fixtures/fake-host.mjs')
const { getSessionOrchestration, patchSessionOrchestration } = await import('../state.js')
const {
  captureFileSignatures,
  diffFileSignatures,
  describeSubagentCall,
  formatAttributionSection,
  isAttributionTool,
  mergeAttribution,
} = await import('../attribution.js')

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orch-attribution-repo-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'attr@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Attr'], { cwd: dir })
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

// Pure attribution helpers: signatures, labels, formatting and merging.
{
  const before = captureFileSignatures(process.cwd())
  assert.equal(before.ok, true)
  assert.ok(before.files.size > 0)
  assert.equal(diffFileSignatures(before, before).length, 0)
  assert.equal(isAttributionTool('subagent'), true)
  assert.equal(isAttributionTool('subagent_fork'), true)
  assert.equal(isAttributionTool('workflow'), true)
  assert.equal(isAttributionTool('read'), false)
  assert.equal(describeSubagentCall({ callId: 'call-1', name: 'subagent', arguments: { description: 'Fix auth', subagentId: 's1' } }).subagentId, 's1')
  assert.equal(describeSubagentCall({ callId: 'call-1', name: 'subagent', arguments: { description: 'Fix auth' } }).subagentId, 'call-1')
  let ledger = mergeAttribution([], { subagentId: 's1', task: 'Fix auth', paths: ['a.js'] })
  ledger = mergeAttribution(ledger, { subagentId: 's2', task: 'Fix web', paths: ['b.js'] })
  const section = formatAttributionSection(ledger, ['a.js', 'b.js', 'c.js'])
  assert.ok(section.includes('[change attribution]'))
  assert.ok(section.includes('- a.js → 子代理 #s1 — Fix auth'))
  assert.ok(section.includes('- b.js → 子代理 #s2 — Fix web'))
  assert.ok(section.includes('- c.js → 执行器'))
  assert.equal(formatAttributionSection(ledger, []).includes('a.js'), true, 'falls back to attributed paths when changedPaths is absent')
}

// End-to-end: two subagent calls attribute a.js and b.js separately; a read-only
// subagent leaves the gate clean and adds no attribution.
{
  const repo = makeRepo()
  const host = createFakeHost({ cwd: repo, sessionId: 'attr-session', config: { provider: 'mock', model: 'top-tier', requireReview: false } })
  await host.runTool('subagent', { subagentId: 'read-only', description: 'Inspect only' }, { mutate: () => {} })
  assert.equal(getSessionOrchestration(host.agent.id)?.attributions, undefined)
  assert.notEqual(getSessionOrchestration(host.agent.id)?.reviewGate, 'needs_review')

  await host.runTool('subagent', { subagentId: 'sub-a', description: 'Change a' }, {
    mutate: () => writeFileSync(join(repo, 'a.js'), 'export const a = 1\n', 'utf8'),
  })
  await host.runTool('subagent', { subagentId: 'sub-b', description: 'Change b' }, {
    mutate: () => writeFileSync(join(repo, 'b.js'), 'export const b = 1\n', 'utf8'),
  })
  const record = getSessionOrchestration(host.agent.id)
  assert.equal(record.attributions.length, 2)
  assert.deepEqual(record.attributions.map(entry => entry.subagentId), ['sub-a', 'sub-b'])
  assert.deepEqual(record.attributions.map(entry => entry.paths), [['a.js'], ['b.js']])
  assert.equal(record.reviewGate, 'needs_review')

  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Attribution checked.', findings: [] }) })
  const result = await host.tools.get('orchestrator_review').execute({ summary: 'subagent work', verification: 'ok' }, { agent: host.agent, signal: new AbortController().signal })
  assert.equal(result.verdict, 'pass')
  const prompt = host.lastStreamText()
  assert.ok(prompt.includes('[change attribution]'))
  assert.ok(prompt.includes('a.js → 子代理 #sub-a — Change a'))
  assert.ok(prompt.includes('b.js → 子代理 #sub-b — Change b'))
}

// A session started in a monorepo subdirectory still attributes files anywhere
// in the repository using repo-root-relative paths.
{
  const repo = makeRepo()
  const subdir = join(repo, 'packages', 'web')
  mkdirSync(subdir, { recursive: true })
  const host = createFakeHost({ cwd: subdir, sessionId: 'attr-monorepo', config: { provider: 'mock', model: 'top-tier', requireReview: false } })
  await host.runTool('subagent', { subagentId: 'mono-sub', description: 'Cross-package change' }, {
    mutate: () => {
      mkdirSync(join(repo, 'packages', 'api'), { recursive: true })
      writeFileSync(join(repo, 'packages', 'web', 'a.js'), 'export const a = 1\n', 'utf8')
      writeFileSync(join(repo, 'packages', 'api', 'b.js'), 'export const b = 1\n', 'utf8')
    },
  })
  const record = getSessionOrchestration(host.agent.id)
  assert.deepEqual(record.attributions[0].paths, ['packages/api/b.js', 'packages/web/a.js'])
  host.enqueue({ text: JSON.stringify({ verdict: 'pass', summary: 'Monorepo attribution checked.', findings: [] }) })
  const result = await host.tools.get('orchestrator_review').execute({ summary: 'monorepo work', verification: 'ok' }, { agent: host.agent, signal: new AbortController().signal })
  assert.equal(result.verdict, 'pass')
  const prompt = host.lastStreamText()
  assert.ok(prompt.includes('- packages/web/a.js → 子代理 #mono-sub — Cross-package change'))
  assert.ok(prompt.includes('- packages/api/b.js → 子代理 #mono-sub — Cross-package change'))
}

console.log('orchestrator-mode subagent attribution tests passed')
