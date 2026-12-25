import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Importing the script must not run its CLI half; only the exported helpers.
const { comparePreset, parsePresetRows, validateClientDeclaration } = await import('../scripts/check-dsh-compat.mjs')

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const standard = readFileSync(new URL('./fixtures/dsh-0.4-standard.patch.yml', import.meta.url), 'utf8')
const snapshot = JSON.parse(readFileSync(new URL('./standard-plugins.json', import.meta.url), 'utf8'))

// 1. The manifest declares the DSH 0.4 line and the browser half the loader reads.
assert.equal(manifest.engines.dsh, '^0.4.0-alpha.1')
assert.deepEqual(manifest.dsh.client, {
  platform: 'web',
  immediately: true,
  inject: ['@deepseek-ai/dsh-client-ui-conversation'],
})

// 2. The 0.4 Standard inventory is restated without the retired workflow rows,
// and the new progress-updates row sits after the persona, as in Standard.
const parsedPatch = parsePresetRows(patch)
const parsedStandard = parsePresetRows(standard)
assert.equal(parsedStandard.filter(row => !row.id.startsWith('preset-') && row.name.startsWith('@deepseek-ai/')).length, 29)
assert.ok(parsedStandard.some(row => row.id === 'progress-updates'))
const ids = parsedPatch.map(row => row.id)
assert.ok(ids.includes('progress-updates'), 'DSH 0.4 progress-updates row is present')
assert.ok(!ids.includes('workflow-ptc'), 'retired workflow-ptc row is gone')
assert.ok(!ids.includes('tool-workflow'), 'retired tool-workflow row is gone')
const progressRow = parsedPatch.find(row => row.id === 'progress-updates')
assert.deepEqual(progressRow.path, [], 'progress-updates is a top-level plugin row')
assert.equal(progressRow.name, '@deepseek-ai/dsh-progress-updates')
const subagent = parsedPatch.find(row => row.id === 'tool-subagent')
assert.deepEqual(subagent.path, [], 'subagents are no longer wrapped in the retired delegation group')
assert.equal(subagent.name, '@deepseek-ai/dsh-tool-subagent')
assert.deepEqual([...parsedPatch.find(row => row.id === 'tool-fs').configKeys], ['applyPatch'])

// 3. A clean 0.4 installation produces no drift.
const packages = [...new Set([
  ...snapshot.map(name => name.split('/')[1]),
  ...manifest.dsh.client.inject.map(name => name.split('/')[1]),
])]
const installed = {
  version: '0.4.0-alpha.1',
  standard,
  toolFs: 'const config = { applyPatch: true }',
  packages,
  semverSatisfies: true,
  semverCoversLine: true,
}
const clean = comparePreset(manifest, patch, installed)
assert.deepEqual(clean.problems, [], `clean compare must have no problems: ${clean.problems.join('; ')}`)
assert.deepEqual(clean.notes, [])

// 4. Inventory drift still produces the original errors.
const droppedProgress = patch.replace(/          - id: progress-updates\n            name: '@deepseek-ai\/dsh-progress-updates'\n/, '')
const drift = comparePreset(manifest, droppedProgress, installed).problems
assert.ok(drift.some(problem => problem.includes('missing row `progress-updates`')), 'missing Standard row is reported')

// 5. A group moved around a row is reported even when its id and name still match.
const minimalStandard = [
  '- insert:',
  '    - id: preset-standard',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        plugins:',
  '          - id: tool-subagent',
  "            name: '@deepseek-ai/dsh-tool-subagent'",
  '            config:',
  '              provider: spawn',
].join('\n')
const groupedPatch = [
  '- insert:',
  '    - id: preset-orchestrator',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        plugins:',
  '          - id: delegation',
  '            name: cordis:group',
  '            group: true',
  '            config:',
  '              - id: tool-subagent',
  "                name: '@deepseek-ai/dsh-tool-subagent'",
  '                config:',
  '                  provider: spawn',
].join('\n')
const minimalManifest = {
  engines: { dsh: '^0.4.0-alpha.1' },
  exports: { './client': './client.js' },
  dsh: { client: { platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-conversation'] } },
}
const structural = comparePreset(minimalManifest, groupedPatch, {
  ...installed,
  standard: minimalStandard,
  packages: ['dsh-tool-subagent', 'dsh-client-ui-conversation'],
}).problems
assert.ok(structural.some(problem => problem.includes('`tool-subagent` is delegation, Standard places it (top level)')),
  `group path drift is reported: ${structural.join('; ')}`)

// 6. Config-key drift is reported in both directions without touching the
// deliberate tool-fs applyPatch exception.
const extendedStandard = standard.replace(
  "          - id: tool-fs\n            name: '@deepseek-ai/dsh-tool-fs'\n",
  "          - id: tool-fs\n            name: '@deepseek-ai/dsh-tool-fs'\n            config:\n              somethingNew: true\n",
)
assert.notEqual(extendedStandard, standard)
const configProblems = comparePreset(manifest, patch, { ...installed, standard: extendedStandard }).problems
assert.ok(configProblems.some(problem => problem.includes('`tool-fs` omits Standard config `somethingNew`')))
assert.ok(!configProblems.some(problem => problem.includes('applyPatch')), 'deliberate applyPatch override stays allowed')
const extraConfigPatch = patch.replace(
  '              applyPatch: false\n',
  '              applyPatch: false\n              somethingElse: true\n',
)
assert.notEqual(extraConfigPatch, patch)
const extraConfigProblems = comparePreset(manifest, extraConfigPatch, installed).problems
assert.ok(extraConfigProblems.some(problem => problem.includes('`tool-fs` sets config `somethingElse`, which Standard does not')),
  'unexpected extra config key is reported')

// 7. engines.dsh coverage failure is reported.
const uncovered = comparePreset(manifest, patch, { ...installed, semverSatisfies: false }).problems
assert.ok(uncovered.some(problem => problem.includes('does not cover the running 0.4.0-alpha.1')))
const uncoveredLine = comparePreset(manifest, patch, { ...installed, semverCoversLine: false }).problems
assert.ok(uncoveredLine.some(problem => problem.includes('does not cover the 0.4.* line')))

// 8. The dsh.client declaration is checked for the shape the client loader reads.
const badClient = validateClientDeclaration({
  ...manifest,
  dsh: { ...manifest.dsh, client: { ...manifest.dsh.client, immediately: 'yes' } },
}, packages)
assert.ok(badClient.some(problem => problem.includes('dsh.client.immediately')))
const missingInject = validateClientDeclaration(manifest, ['dsh-client-ui-other'])
assert.ok(missingInject.some(problem => problem.includes('@deepseek-ai/dsh-client-ui-conversation') && problem.includes('not installed')))
assert.deepEqual(validateClientDeclaration(manifest, packages), [])

console.log('orchestrator-mode DSH 0.4 compat tests passed')
