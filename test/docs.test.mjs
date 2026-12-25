import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { DEFAULT_PLUGIN_CONFIG } = await import('../index.js')
const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const readme = readFileSync(new URL('README.md', root), 'utf8')
const manual = readFileSync(new URL('docs/使用手册.md', root), 'utf8')
const englishManual = readFileSync(new URL('docs/USER_GUIDE.en.md', root), 'utf8')

/** Parse the first markdown table after a heading. */
function parseConfigTable(markdown, heading) {
  const start = heading instanceof RegExp ? markdown.search(heading) : markdown.indexOf(heading)
  assert.notEqual(start, -1, `heading not found: ${heading}`)
  const lines = markdown.slice(start).split('\n')
  let index = 0
  while (index < lines.length && !lines[index].startsWith('|')) index += 1
  const rows = []
  for (; index < lines.length && lines[index].startsWith('|'); index += 1) {
    const cells = lines[index].split('|').slice(1, -1).map(cell => cell.trim())
    if (cells.length < 3) continue
    if (/^[-: ]+$/.test(cells[0])) continue
    if (cells[0] === '键' || cells[0] === 'Key') continue
    rows.push({
      key: cells[0].replace(/`/g, '').trim(),
      defaultValue: cells[1],
    })
  }
  return rows
}

/**
 * Extract the language-independent numbering from a manual's headings:
 * `## N.` sections, `### N.N` subsections, and the setup `### Step N` /
 * `### 第 N 步` headings. Unnumbered subsections are counted separately so
 * wording differences between languages never matter, only structure.
 */
function headingStructure(markdown) {
  const sections = []
  const subsections = []
  let unnumbered = 0
  for (const line of markdown.split('\n')) {
    const section = /^## (\d+)\./.exec(line)
    if (section !== null) {
      sections.push(Number(section[1]))
      continue
    }
    if (!line.startsWith('### ')) continue
    const numbered = /^### (\d+(?:\.\d+)+)/.exec(line)
    if (numbered !== null) {
      subsections.push(numbered[1])
      continue
    }
    const step = /^### (?:第 (\d+) 步|Step (\d+):)/.exec(line)
    if (step !== null) {
      subsections.push(`step-${step[1] ?? step[2]}`)
      continue
    }
    unnumbered += 1
  }
  return { sections, subsections, unnumbered, subsectionCount: subsections.length + unnumbered }
}

/** Version rows from the version history table: `| `x.y.z` | ... |`. */
function parseVersionTable(markdown) {
  const start = markdown.search(/^## 12\./m)
  assert.notEqual(start, -1, 'version history section not found')
  return [...markdown.slice(start).matchAll(/^\|\s*`(\d+\.\d+\.\d+)`\s*\|/gm)].map(match => match[1])
}

function normalizeDefaultCell(cell) {
  let value = cell.trim()
  if (value === '未设置' || value === 'Not set' || value === 'Unset' || value === '' || value === '—') return undefined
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
const englishRows = parseConfigTable(englishManual, /^## 9\. .*$/m)

const readmeProblems = compareConfigTable(readmeRows, DEFAULT_PLUGIN_CONFIG)
assert.deepEqual(readmeProblems, [], `README config table drift:\n${readmeProblems.join('\n')}`)
const manualProblems = compareConfigTable(manualRows, DEFAULT_PLUGIN_CONFIG)
assert.deepEqual(manualProblems, [], `manual config table drift:\n${manualProblems.join('\n')}`)
const englishProblems = compareConfigTable(englishRows, DEFAULT_PLUGIN_CONFIG)
assert.deepEqual(englishProblems, [], `English manual config table drift:\n${englishProblems.join('\n')}`)
assert.deepEqual(
  readmeRows.map(row => row.key).sort(),
  manualRows.map(row => row.key).sort(),
  'README and the manual list the same config keys',
)
assert.deepEqual(
  englishRows.map(row => row.key).sort(),
  manualRows.map(row => row.key).sort(),
  'the English and Chinese manuals list the same config keys',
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

// The English manual is a full translation, so its numbered structure must
// match the Chinese manual heading for heading (wording may differ).
assert.ok(englishManual.trim().length > 0, 'docs/USER_GUIDE.en.md must not be empty')
const manualStructure = headingStructure(manual)
const englishStructure = headingStructure(englishManual)
assert.ok(manualStructure.sections.length > 0, 'Chinese manual has numbered sections')
assert.deepEqual(
  englishStructure.sections,
  manualStructure.sections,
  'English and Chinese manuals have the same numbered sections in the same order',
)
assert.deepEqual(
  englishStructure.subsections,
  manualStructure.subsections,
  'English and Chinese manuals have the same numbered/step subsections in the same order',
)
assert.equal(
  englishStructure.subsectionCount,
  manualStructure.subsectionCount,
  'English and Chinese manuals have the same number of ### subsections',
)
assert.equal(
  englishStructure.unnumbered,
  manualStructure.unnumbered,
  'English and Chinese manuals have the same number of unnumbered ### subsections',
)

// The English version history must cover the Chinese history plus the
// current package release (1.0.0), in the same order.
const manualVersions = parseVersionTable(manual)
const englishVersions = parseVersionTable(englishManual)
assert.ok(
  englishVersions.includes(manifest.version),
  `English version history must include ${manifest.version}`,
)
for (const version of manualVersions) {
  assert.ok(
    englishVersions.includes(version),
    `English version history must include ${version}`,
  )
}
assert.deepEqual(
  englishVersions.filter(version => manualVersions.includes(version)),
  manualVersions,
  'English version history lists every Chinese version in the same order',
)

console.log('orchestrator-mode docs consistency tests passed')
