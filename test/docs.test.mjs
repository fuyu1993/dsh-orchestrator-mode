import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { DEFAULT_PLUGIN_CONFIG } = await import('../index.js')
const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const readme = readFileSync(new URL('README.md', root), 'utf8')
const manual = readFileSync(new URL('docs/使用手册.md', root), 'utf8')

/** Parse the first markdown table after a heading. */
function parseConfigTable(markdown, heading) {
  const start = markdown.indexOf(heading)
  assert.notEqual(start, -1, `heading not found: ${heading}`)
  const lines = markdown.slice(start).split('\n')
  let index = 0
  while (index < lines.length && !lines[index].startsWith('|')) index += 1
  const rows = []
  for (; index < lines.length && lines[index].startsWith('|'); index += 1) {
    const cells = lines[index].split('|').slice(1, -1).map(cell => cell.trim())
    if (cells.length < 3) continue
    if (/^[-: ]+$/.test(cells[0])) continue
    if (cells[0] === '键') continue
    rows.push({
      key: cells[0].replace(/`/g, '').trim(),
      defaultValue: cells[1],
    })
  }
  return rows
}

function normalizeDefaultCell(cell) {
  let value = cell.trim()
  if (value === '未设置' || value === '' || value === '—') return undefined
  if (value.startsWith('`') && value.endsWith('`')) value = value.slice(1, -1)
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    value = value.slice(1, -1)
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

/** Return readable problems; an empty list means the table matches the runtime defaults. */
function compareConfigTable(rows, defaults) {
  const problems = []
  const byKey = new Map(rows.map(row => [row.key, row]))
  for (const [key, expected] of Object.entries(defaults)) {
    const row = byKey.get(key)
    if (row === undefined) {
      problems.push(`config table is missing key ${key}`)
      continue
    }
    const actual = normalizeDefaultCell(row.defaultValue)
    if (!Object.is(actual, expected)) {
      problems.push(`config table default for ${key} is ${row.defaultValue}, runtime default is ${String(expected)}`)
    }
  }
  for (const row of rows) {
    if (!(row.key in defaults)) problems.push(`config table has undocumented key ${row.key}`)
  }
  return problems
}

const readmeRows = parseConfigTable(readme, '## 持久化与配置项')
const manualRows = parseConfigTable(manual, '## 9. 配置项')

const readmeProblems = compareConfigTable(readmeRows, DEFAULT_PLUGIN_CONFIG)
assert.deepEqual(readmeProblems, [], `README config table drift:\n${readmeProblems.join('\n')}`)
const manualProblems = compareConfigTable(manualRows, DEFAULT_PLUGIN_CONFIG)
assert.deepEqual(manualProblems, [], `manual config table drift:\n${manualProblems.join('\n')}`)
assert.deepEqual(
  readmeRows.map(row => row.key).sort(),
  manualRows.map(row => row.key).sort(),
  'README and the manual list the same config keys',
)

// Deleting one README row must be reported with the missing key's name. This
// guards the acceptance criterion for the docs consistency check itself.
const missingKeyProblems = compareConfigTable(
  readmeRows.filter(row => row.key !== 'maxCallsPerTask'),
  DEFAULT_PLUGIN_CONFIG,
)
assert.ok(missingKeyProblems.some(problem => problem.includes('missing key maxCallsPerTask')))

// The manual's version table must include the current package version.
assert.ok(
  manual.includes(`| \`${manifest.version}\` |`),
  `manual version table must include ${manifest.version}`,
)

console.log('orchestrator-mode docs consistency tests passed')
