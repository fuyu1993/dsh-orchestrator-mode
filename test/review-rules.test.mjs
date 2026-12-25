import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'

import { REVIEW_RULES_MAX_CHARS as EVIDENCE_REVIEW_RULES_MAX_CHARS } from '../evidence.js'
import { pathMatchesGlob } from '../review-policy.js'
import {
  ANONYMOUS_RULE_NAME,
  DEFAULT_LEGACY_REVIEW_RULES_PATH,
  DEFAULT_REVIEW_RULES_DIR,
  REVIEW_RULES_FILE_MAX_BYTES,
  REVIEW_RULES_MAX_CHARS,
  REVIEW_RULES_MAX_FILES,
  REVIEW_RULES_TRUNCATION_MARKER,
  parseReviewRuleFile,
  readReviewRuleSet,
  renderReviewRules,
  selectReviewRules,
} from '../review-rules.js'

const tempRoots = []

function makeRoot(prefix = 'dsh-review-rules-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(root)
  return root
}

function writeAt(root, relativePath, content) {
  const full = join(root, relativePath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  return full
}

function trySymlink(target, linkPath) {
  try {
    symlinkSync(target, linkPath)
    return true
  } catch {
    return false
  }
}

function rule(name, paths, priority, body = `${name} body`) {
  return { name, paths, priority, body }
}

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test('exports the 4000-char budget shared with evidence.js and safe defaults', () => {
  assert.equal(REVIEW_RULES_MAX_CHARS, 4000)
  assert.equal(REVIEW_RULES_MAX_CHARS, EVIDENCE_REVIEW_RULES_MAX_CHARS)
  assert.equal(REVIEW_RULES_MAX_FILES, 64)
  assert.equal(REVIEW_RULES_FILE_MAX_BYTES, 64 * 1024)
  assert.equal(DEFAULT_LEGACY_REVIEW_RULES_PATH, '.dsh/orchestrator-review.md')
  assert.equal(DEFAULT_REVIEW_RULES_DIR, '.dsh/review-rules')
  assert.equal(ANONYMOUS_RULE_NAME, '(anonymous)')
  assert.ok(REVIEW_RULES_TRUNCATION_MARKER.startsWith('\n'))
})

// ---------------------------------------------------------------------------
// parseReviewRuleFile
// ---------------------------------------------------------------------------

test('parses a block-list frontmatter with priority and trimmed body', () => {
  const text = [
    '---',
    'paths:',
    '  - web/**',
    '  - shared/**',
    'priority: 10',
    '---',
    '',
    '规则正文 one',
    '规则正文 two',
    '',
  ].join('\n')
  const parsed = parseReviewRuleFile(text, { filename: 'web.md' })
  assert.deepEqual(parsed, {
    name: 'web.md',
    paths: ['web/**', 'shared/**'],
    priority: 10,
    body: '规则正文 one\n规则正文 two',
  })
})

test('parses inline lists, quoted items, and single-line/ comma-separated paths', () => {
  const inline = parseReviewRuleFile('---\npaths: [web/**, docs/**]\npriority: 2\n---\nbody', { filename: 'b.md' })
  assert.deepEqual(inline.paths, ['web/**', 'docs/**'])
  assert.equal(inline.priority, 2)
  assert.equal(inline.body, 'body')
  assert.equal(inline.name, 'b.md')

  const quoted = parseReviewRuleFile('---\npaths: ["web/**", \'docs/**\'] # the scope\npriority: 3\n---\nbody')
  assert.deepEqual(quoted.paths, ['web/**', 'docs/**'])
  assert.equal(quoted.priority, 3)

  const single = parseReviewRuleFile('---\npaths: web/**\n---\nbody')
  assert.deepEqual(single.paths, ['web/**'])
  assert.equal(single.priority, 0)
  assert.equal(single.name, ANONYMOUS_RULE_NAME)

  const commaSeparated = parseReviewRuleFile('---\npaths: web/**, docs/**\n---\nbody')
  assert.deepEqual(commaSeparated.paths, ['web/**', 'docs/**'])

  const quotedScalar = parseReviewRuleFile('---\npaths: "web/**"\n---\nbody')
  assert.deepEqual(quotedScalar.paths, ['web/**'])
})

test('priority is an optional finite number (default 0) and is validated', () => {
  assert.equal(parseReviewRuleFile('---\npriority: -3\n---\nbody').priority, -3)
  assert.equal(parseReviewRuleFile('---\npriority: 2.5\n---\nbody').priority, 2.5)
  assert.equal(parseReviewRuleFile('---\npriority: "7"\n---\nbody').priority, 7)
  assert.equal(parseReviewRuleFile('---\npriority: 10 # higher first\n---\nbody').priority, 10)
  assert.equal(parseReviewRuleFile('---\npriority: null\n---\nbody').priority, 0)
  for (const bad of ['high', 'NaN', 'Infinity', '10px', '1e3', '[10]', '10 20']) {
    assert.equal(parseReviewRuleFile(`---\npriority: ${bad}\n---\nbody`), undefined, `priority: ${bad}`)
  }
})

test('missing or empty paths mean a global rule', () => {
  for (const frontmatter of [
    'priority: 4',
    'paths: []',
    'paths:',
    'paths: null',
    'paths: ~',
    'paths: ""',
    'paths: []\npriority: 4',
    'paths:\npriority: 4',
    'paths:\n  # nothing here\npriority: 4',
  ]) {
    const parsed = parseReviewRuleFile(`---\n${frontmatter}\n---\nbody`, { filename: 'g.md' })
    assert.ok(parsed !== undefined, frontmatter)
    assert.deepEqual(parsed.paths, [], frontmatter)
    assert.equal(parsed.body, 'body', frontmatter)
  }
  assert.equal(parseReviewRuleFile('---\npaths: []\npriority: 4\n---\nbody').priority, 4)
})

test('a file without frontmatter is a global rule whose body is the whole file', () => {
  const parsed = parseReviewRuleFile('\uFEFF  Leading line\r\nsecond line  \r\n\r\n', { filename: './docs/rule.md' })
  assert.deepEqual(parsed, {
    name: 'docs/rule.md',
    paths: [],
    priority: 0,
    body: 'Leading line\nsecond line',
  })
  const backslashName = parseReviewRuleFile('plain', { filename: 'rules\\web.md' })
  assert.equal(backslashName.name, 'rules/web.md')
  assert.equal(parseReviewRuleFile('plain').name, ANONYMOUS_RULE_NAME)
  const fromBuffer = parseReviewRuleFile(Buffer.from('from a buffer'))
  assert.equal(fromBuffer.name, ANONYMOUS_RULE_NAME)
  assert.equal(fromBuffer.body, 'from a buffer')
  // A body that merely starts with a non-delimiter line is left untouched.
  assert.equal(parseReviewRuleFile('--- not a delimiter\nplain').body, '--- not a delimiter\nplain')
  assert.equal(parseReviewRuleFile('--- not a delimiter\nplain').paths.length, 0)
})

test('frontmatter syntax errors and empty rules return undefined', () => {
  const invalid = [
    '---\npaths: [web/**\n---\nbody', // unclosed inline list
    '---\npaths: web/**\nbody', // unclosed frontmatter
    '---\npaths web/**\n---\nbody', // missing colon
    '---\npaths:\n    - web/**\n  oops\n---\nbody', // stray indentation
    '---\npaths:\n  - web/**\n    - nested\n---\nbody', // nested list item
    '---\npaths:\n  - [web/**]\n---\nbody', // nested inline list item
    '---\npaths: {web: "**"}\n---\nbody', // mapping instead of list
    '---\npriority: high\n---\nbody',
    '---\npaths: "unterminated\n---\nbody',
    '---\n---\n', // frontmatter without body
    '---\npaths: [web/**]\n---\n   \n', // empty body
    '', // empty file
    '   \n\t', // whitespace only
  ]
  for (const text of invalid) {
    assert.equal(parseReviewRuleFile(text, { filename: 'bad.md' }), undefined, JSON.stringify(text))
  }
  for (const raw of [undefined, null, 42, {}, ['---']]) {
    assert.equal(parseReviewRuleFile(raw), undefined, `non-text ${String(raw)}`)
  }
})

test('unknown frontmatter keys, comments and ... closing delimiter are tolerated', () => {
  const parsed = parseReviewRuleFile([
    '---',
    '# comment',
    'paths:',
    '- web/**', // a block sequence at column 0 is valid YAML
    '- "docs/**" # trailing comment',
    'priority: 5',
    'owner: platform-team',
    'meta:',
    '  nested: skipped',
    '...',
    'body line',
  ].join('\n'), { filename: 'mixed.md' })
  assert.deepEqual(parsed, {
    name: 'mixed.md',
    paths: ['web/**', 'docs/**'],
    priority: 5,
    body: 'body line',
  })
  // Empty-list items and blank lines inside a block list are skipped.
  const withBlank = parseReviewRuleFile('---\npaths:\n  - web/**\n\n  - docs/**\n  -\n---\nbody')
  assert.deepEqual(withBlank.paths, ['web/**', 'docs/**'])
})

// ---------------------------------------------------------------------------
// selectReviewRules
// ---------------------------------------------------------------------------

const SAMPLE_RULES = [
  rule('global.md', [], 0, 'GLOBAL'),
  rule('web.md', ['web/**'], 10, 'WEB'),
  rule('infra.md', ['infra/**'], 5, 'INFRA'),
  rule('docs.md', ['docs/**', '*.md'], 0, 'DOCS'),
  rule('shared.md', ['shared/**'], 0, 'SHARED'),
]

test('selectReviewRules applies path rules only when a changed path matches', () => {
  const names = (changedPaths, rules = SAMPLE_RULES) => selectReviewRules(rules, changedPaths).map(r => r.name)
  assert.deepEqual(names(['web/src/page.ts']), ['global.md', 'web.md'])
  assert.deepEqual(names(['web/src/page.ts', 'web/package.json']), ['global.md', 'web.md'])
  assert.deepEqual(names(['infra/main.tf']), ['global.md', 'infra.md'])
  assert.deepEqual(names(['shared/types.ts']), ['global.md', 'shared.md'])
  assert.deepEqual(names(['web/src/page.ts', 'infra/main.tf']), ['global.md', 'web.md', 'infra.md'], 'cross-module changes hit both sides')
  assert.deepEqual(names(['README.md']), ['global.md', 'docs.md'], 'a bare glob matches a basename at any depth')
  assert.deepEqual(names(['docs/guide/setup.md']), ['global.md', 'docs.md'])
  assert.deepEqual(names(['docs/notes.txt']), ['global.md', 'docs.md'], 'docs/** also matches non-md files under docs/')
  assert.deepEqual(names([]), ['global.md'], 'global rules always apply')
  assert.deepEqual(names(undefined), ['global.md'])
  assert.deepEqual(names(['src/app.js']), ['global.md'])
  assert.deepEqual(names(['web/src/page.ts'], SAMPLE_RULES.slice().reverse()), ['web.md', 'global.md'], 'input order is preserved')
})

test('selectReviewRules reuses reviewPolicy glob semantics for **, * and ?', () => {
  const scoped = [rule('web-ts.md', ['web/*.ts'], 0), rule('single.md', ['src/a?.js'], 0)]
  assert.deepEqual(selectReviewRules(scoped, ['web/a.ts']).map(r => r.name), ['web-ts.md'])
  assert.deepEqual(selectReviewRules(scoped, ['web/src/a.ts']), [], '* does not cross a directory boundary')
  assert.deepEqual(selectReviewRules(scoped, ['src/a1.js']).map(r => r.name), ['single.md'])
  assert.deepEqual(selectReviewRules(scoped, ['src/a12.js']), [])
  // Cross-check the behavior against review-policy.js directly.
  for (const [path, pattern] of [['web/src/a.ts', 'web/**'], ['web/src/a.ts', 'web/*.ts'], ['README.md', '*.md'], ['docs/a.md', '**/*.md']]) {
    const selected = selectReviewRules([rule('r.md', [pattern], 0)], [path]).length === 1
    assert.equal(selected, pathMatchesGlob(path, pattern), `${path} vs ${pattern}`)
  }
})

test('selectReviewRules tolerates malformed rules and changedPaths', () => {
  assert.deepEqual(selectReviewRules(undefined, ['web/a.js']), [])
  assert.deepEqual(selectReviewRules('nope', ['web/a.js']), [])
  assert.deepEqual(selectReviewRules([null, 42, {}, { paths: 'web/**' }], ['web/a.js']).length, 2, 'non-object entries are skipped; empty/non-array paths count as global')
  const mixed = [null, rule('web.md', ['web/**'], 0), undefined, { paths: ['', '  '], name: 'empty-paths.md' }]
  assert.deepEqual(selectReviewRules(mixed, ['web/a.js']).map(r => r.name), ['web.md', 'empty-paths.md'])
  assert.deepEqual(selectReviewRules(SAMPLE_RULES, 'web/a.js').map(r => r.name), ['global.md'], 'a non-array changedPaths selects only globals')
  assert.deepEqual(selectReviewRules(SAMPLE_RULES, [null, 42, '', 'web/a.js']).map(r => r.name), ['global.md', 'web.md'])
  // Original rule objects are returned unchanged (not cloned or mutated).
  assert.equal(selectReviewRules(SAMPLE_RULES, ['web/a.js'])[1], SAMPLE_RULES[1])
})

// ---------------------------------------------------------------------------
// renderReviewRules
// ---------------------------------------------------------------------------

test('render orders by priority descending then name and includes names with bodies', () => {
  const selected = [
    rule('z-global.md', [], 0, 'global body'),
    rule('b-web.md', ['web/**'], 10, 'web body'),
    rule('a-web.md', ['web/**'], 10, 'another web body'),
    rule('infra.md', ['infra/**'], 20, 'infra body'),
  ]
  const rendered = renderReviewRules(selected, 4000)
  assert.deepEqual(rendered.files, ['infra.md', 'a-web.md', 'b-web.md', 'z-global.md'])
  assert.deepEqual(rendered.omitted, [])
  assert.equal(rendered.truncated, false)
  assert.equal(rendered.text, [
    '### infra.md',
    'infra body',
    '',
    '### a-web.md',
    'another web body',
    '',
    '### b-web.md',
    'web body',
    '',
    '### z-global.md',
    'global body',
  ].join('\n'))
  assert.ok(rendered.text.indexOf('### infra.md') < rendered.text.indexOf('### a-web.md'))
  assert.ok(rendered.text.indexOf('### a-web.md') < rendered.text.indexOf('### b-web.md'))
  assert.ok(rendered.text.indexOf('### b-web.md') < rendered.text.indexOf('### z-global.md'))
})

test('render output is byte-identical for the same rule set regardless of input order', () => {
  const selected = [
    rule('web.md', ['web/**'], 10, 'web body'),
    rule('tie-b.md', ['web/**'], 0, 'tie b'),
    rule('tie-a.md', ['web/**'], 0, 'tie a'),
    rule('legacy.md', [], 0, 'legacy body'),
  ]
  const first = renderReviewRules(selected, 4000)
  const reordered = renderReviewRules([selected[3], selected[1], selected[0], selected[2]], 4000)
  const again = renderReviewRules(selected, 4000)
  assert.equal(first.text, reordered.text)
  assert.equal(first.text, again.text)
  assert.ok(Buffer.from(first.text, 'utf8').equals(Buffer.from(again.text, 'utf8')))
  assert.deepEqual(reordered, first)
  assert.deepEqual(first.files, ['web.md', 'legacy.md', 'tie-a.md', 'tie-b.md'])

  // Identical priority and name are broken by body so even that tie is order-independent.
  const twinA = renderReviewRules([rule('same.md', [], 0, 'BBB'), rule('same.md', [], 0, 'AAA')], 4000)
  const twinB = renderReviewRules([rule('same.md', [], 0, 'AAA'), rule('same.md', [], 0, 'BBB')], 4000)
  assert.equal(twinA.text, twinB.text)
  assert.ok(twinA.text.indexOf('AAA') < twinA.text.indexOf('BBB'))
})

test('render clips to the default 4000-char budget and marks the truncated rule', () => {
  const huge = rule('huge.md', [], 0, 'x'.repeat(5000))
  const rendered = renderReviewRules([huge])
  assert.equal(rendered.text.length, 4000)
  assert.equal(rendered.text.startsWith('### huge.md\nxxxx'), true)
  assert.equal(rendered.text.endsWith(REVIEW_RULES_TRUNCATION_MARKER), true)
  assert.deepEqual(rendered.files, ['huge.md'])
  assert.deepEqual(rendered.omitted, [])
  assert.equal(rendered.truncated, true)
})

test('render never exceeds maxChars, for every budget from 0 to past the full size', () => {
  const selected = [
    rule('infra.md', ['infra/**'], 20, 'infra body '.repeat(3)),
    rule('web.md', ['web/**'], 10, 'web body '.repeat(5)),
    rule('docs.md', ['docs/**'], 5, 'docs body '.repeat(2)),
    rule('global.md', [], 0, 'global body '.repeat(4)),
  ]
  const full = renderReviewRules(selected, 100_000)
  assert.equal(full.truncated, false)
  assert.deepEqual(full.omitted, [])
  const allNames = full.files
  for (let limit = 0; limit <= full.text.length + 5; limit += 1) {
    const rendered = renderReviewRules(selected, limit)
    assert.ok(rendered.text.length <= limit, `limit ${limit}: text is ${rendered.text.length} chars`)
    const represented = [...rendered.files, ...rendered.omitted]
    assert.deepEqual(represented, allNames, `limit ${limit}: every rule is either shown or omitted, in order`)
    assert.equal(rendered.truncated, rendered.omitted.length > 0 || (rendered.text.includes(REVIEW_RULES_TRUNCATION_MARKER)), `limit ${limit}`)
    if (limit >= full.text.length) assert.equal(rendered.text, full.text)
  }
  const zero = renderReviewRules(selected, 0)
  assert.deepEqual(zero, { text: '', files: [], omitted: allNames, truncated: true })
})

test('render prefers whole rules, then a truncated rule, then omits the rest', () => {
  const selected = [
    rule('a.md', [], 30, 'A'.repeat(20)),
    rule('b.md', [], 20, 'B'.repeat(120)),
    rule('c.md', [], 10, 'C'.repeat(10)),
  ]
  const aBlock = `### a.md\n${'A'.repeat(20)}`
  const bHeader = '### b.md\n'
  const tail = REVIEW_RULES_TRUNCATION_MARKER
  const bLimit = aBlock.length + 2 + bHeader.length + 12 + tail.length
  const partial = renderReviewRules(selected, bLimit)
  assert.equal(partial.text.length, bLimit)
  assert.deepEqual(partial.files, ['a.md', 'b.md'])
  assert.deepEqual(partial.omitted, ['c.md'])
  assert.ok(partial.text.startsWith(`${aBlock}\n\n${bHeader}${'B'.repeat(12)}${tail}`))
  assert.equal(partial.truncated, true)

  // Too small to show any body of b.md, but there is room for the marker after a.md.
  const markerOnlyLimit = aBlock.length + 2 + tail.length + 5
  const markerOnly = renderReviewRules(selected, markerOnlyLimit)
  assert.equal(markerOnly.text, `${aBlock}${tail}`)
  assert.deepEqual(markerOnly.files, ['a.md'])
  assert.deepEqual(markerOnly.omitted, ['b.md', 'c.md'])
  assert.equal(markerOnly.truncated, true)

  // Not even the first rule fits: text stays empty and everything is omitted.
  const tiny = renderReviewRules(selected, 5)
  assert.deepEqual(tiny, { text: '', files: [], omitted: ['a.md', 'b.md', 'c.md'], truncated: true })
})

test('render falls back to the default budget and tolerates empty or invalid input', () => {
  for (const raw of [undefined, null, 'oops', NaN, Infinity, -Infinity]) {
    const rendered = renderReviewRules([rule('huge.md', [], 0, 'x'.repeat(5000))], raw)
    assert.equal(rendered.text.length, 4000, `maxChars=${String(raw)}`)
  }
  const negative = renderReviewRules([rule('a.md', [], 0, 'body')], -10)
  assert.deepEqual(negative, { text: '', files: [], omitted: ['a.md'], truncated: true })
  for (const raw of [undefined, null, 'nope', 42, [], [null, {}, { body: '   ' }]]) {
    assert.deepEqual(renderReviewRules(raw), { text: '', files: [], omitted: [], truncated: false }, `rules=${String(raw)}`)
  }
  // A rule without a name or priority still renders with safe defaults.
  const anonymous = renderReviewRules([{ body: 'nameless body' }], 4000)
  assert.equal(anonymous.text, `### ${ANONYMOUS_RULE_NAME}\nnameless body`)
  assert.deepEqual(anonymous.files, [ANONYMOUS_RULE_NAME])
  // CRLF in a body is normalized.
  assert.equal(renderReviewRules([rule('crlf.md', [], 0, 'a\r\nb')], 4000).text, '### crlf.md\na\nb')
})

test('render never splits a surrogate pair when clipping', () => {
  const body = `${'a'.repeat(20)}😀${'b'.repeat(20)}`
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  for (let limit = 0; limit <= 90; limit += 1) {
    const rendered = renderReviewRules([rule('emoji.md', [], 0, body)], limit)
    assert.ok(rendered.text.length <= limit, `limit ${limit}`)
    assert.equal(loneSurrogate.test(rendered.text), false, `limit ${limit} split a surrogate pair`)
    if (rendered.text.length > 0) assert.equal(loneSurrogate.test(rendered.text), false)
  }
})

// ---------------------------------------------------------------------------
// readReviewRuleSet — legacy file and directory compatibility
// ---------------------------------------------------------------------------

function writeStandardRuleTree(root) {
  writeAt(root, '.dsh/orchestrator-review.md', 'LEGACY GLOBAL RULE\n')
  writeAt(root, '.dsh/review-rules/web.md', '---\npaths:\n  - web/**\npriority: 10\n---\nWEB RULE\n')
  writeAt(root, '.dsh/review-rules/infra.md', '---\npaths: [infra/**]\npriority: 20\n---\nINFRA RULE\n')
  writeAt(root, '.dsh/review-rules/shared.md', '---\npaths:\n  - shared/**\npriority: 5\n---\nSHARED RULE\n')
  writeAt(root, '.dsh/review-rules/global.md', 'GLOBAL DIR RULE\n')
}

test('readReviewRuleSet keeps the legacy file as a global rule and scopes directory rules by paths', () => {
  const root = makeRoot()
  writeStandardRuleTree(root)
  const webOnly = readReviewRuleSet(root, { changedPaths: ['web/src/page.ts'] })
  assert.deepEqual(webOnly.warnings, [])
  assert.deepEqual(webOnly.files, [
    '.dsh/review-rules/web.md',
    '.dsh/orchestrator-review.md',
    '.dsh/review-rules/global.md',
  ])
  assert.deepEqual(webOnly.effective, webOnly.files)
  assert.deepEqual(webOnly.omitted, [])
  assert.equal(webOnly.truncated, false)
  assert.equal(webOnly.text, [
    '### .dsh/review-rules/web.md',
    'WEB RULE',
    '',
    '### .dsh/orchestrator-review.md',
    'LEGACY GLOBAL RULE',
    '',
    '### .dsh/review-rules/global.md',
    'GLOBAL DIR RULE',
  ].join('\n'))
  assert.equal(webOnly.text.includes('INFRA RULE'), false)
  assert.equal(webOnly.text.includes('SHARED RULE'), false)

  const crossModule = readReviewRuleSet(root, { changedPaths: ['web/src/page.ts', 'infra/main.tf'] })
  assert.deepEqual(crossModule.files, [
    '.dsh/review-rules/infra.md',
    '.dsh/review-rules/web.md',
    '.dsh/orchestrator-review.md',
    '.dsh/review-rules/global.md',
  ])
  assert.ok(crossModule.text.includes('INFRA RULE'))
  assert.ok(crossModule.text.includes('WEB RULE'))
  assert.equal(crossModule.text.includes('SHARED RULE'), false)

  const docsOnly = readReviewRuleSet(root, { changedPaths: ['docs/guide.md'] })
  assert.deepEqual(docsOnly.files, ['.dsh/orchestrator-review.md', '.dsh/review-rules/global.md'])

  const noChanges = readReviewRuleSet(root, { changedPaths: [] })
  assert.deepEqual(noChanges.files, ['.dsh/orchestrator-review.md', '.dsh/review-rules/global.md'])
  assert.deepEqual(noChanges.effective, noChanges.files)
})

test('readReviewRuleSet is byte-identical across rounds for the same hit set', () => {
  const root = makeRoot()
  writeStandardRuleTree(root)
  const first = readReviewRuleSet(root, { changedPaths: ['web/a.ts', 'infra/main.tf'] })
  const second = readReviewRuleSet(root, { changedPaths: ['web/a.ts', 'infra/main.tf'] })
  assert.equal(first.text, second.text)
  assert.ok(Buffer.from(first.text, 'utf8').equals(Buffer.from(second.text, 'utf8')))
  assert.deepEqual(first, second)
  const reorderedPaths = readReviewRuleSet(root, { changedPaths: ['infra/main.tf', 'web/a.ts'] })
  assert.equal(reorderedPaths.text, first.text, 'path order does not change the rendered order')
})

test('readReviewRuleSet treats a legacy file as raw global markdown, even if it starts with ---', () => {
  const root = makeRoot()
  const raw = '---\npaths: [web/**]\npriority: 99\n---\nLEGACY RAW RULE\n'
  writeAt(root, '.dsh/orchestrator-review.md', raw)
  const result = readReviewRuleSet(root, { changedPaths: ['infra/main.tf'], rulesDir: false })
  assert.deepEqual(result.files, ['.dsh/orchestrator-review.md'])
  assert.deepEqual(result.warnings, [])
  assert.equal(result.text, `### .dsh/orchestrator-review.md\n${raw.trim()}`)
  assert.equal(result.text.includes('LEGACY RAW RULE'), true)
})

test('readReviewRuleSet clips a long legacy file to the shared 4000-char budget', () => {
  const root = makeRoot()
  writeAt(root, '.dsh/orchestrator-review.md', `HEAD\n${'L'.repeat(5000)}\n`)
  const result = readReviewRuleSet(root)
  assert.equal(result.text.length, 4000)
  assert.equal(result.text.startsWith('### .dsh/orchestrator-review.md\nHEAD\nLLL'), true)
  assert.equal(result.text.endsWith(REVIEW_RULES_TRUNCATION_MARKER), true)
  assert.deepEqual(result.files, ['.dsh/orchestrator-review.md'])
  assert.equal(result.truncated, true)
})

test('readReviewRuleSet supports custom legacyPath/rulesDir and disabled sources', () => {
  const root = makeRoot()
  writeAt(root, 'docs/REVIEW.md', 'CUSTOM LEGACY')
  writeAt(root, 'docs/rules/web.md', '---\npaths: [web/**]\npriority: 10\n---\nCUSTOM DIR RULE')
  writeAt(root, '.dsh/review-rules/ignored.md', 'SHOULD NOT BE READ')
  const custom = readReviewRuleSet(root, { legacyPath: 'docs/REVIEW.md', rulesDir: 'docs/rules', changedPaths: ['web/a.ts'] })
  assert.deepEqual(custom.files, ['docs/rules/web.md', 'docs/REVIEW.md'])
  assert.ok(custom.text.includes('CUSTOM DIR RULE'))
  assert.ok(custom.text.includes('CUSTOM LEGACY'))
  assert.equal(custom.text.includes('SHOULD NOT BE READ'), false)

  const noLegacy = readReviewRuleSet(root, { legacyPath: false, rulesDir: 'docs/rules', changedPaths: ['web/a.ts'] })
  assert.deepEqual(noLegacy.files, ['docs/rules/web.md'])
  const noDir = readReviewRuleSet(root, { legacyPath: 'docs/REVIEW.md', rulesDir: false, changedPaths: ['web/a.ts'] })
  assert.deepEqual(noDir.files, ['docs/REVIEW.md'])
  const nothing = readReviewRuleSet(root, { legacyPath: false, rulesDir: false })
  assert.deepEqual(nothing, { text: '', files: [], omitted: [], truncated: false, warnings: [], effective: [] })

  // A legacy file with CRLF and surrounding whitespace is normalized and trimmed.
  const crlfRoot = makeRoot()
  writeAt(crlfRoot, '.dsh/orchestrator-review.md', '\uFEFF\r\n  first rule  \r\nsecond rule\r\n\r\n')
  const crlf = readReviewRuleSet(crlfRoot, { rulesDir: false })
  assert.equal(crlf.text, '### .dsh/orchestrator-review.md\nfirst rule  \nsecond rule') // outer whitespace trimmed, inner spacing kept
})

test('readReviewRuleSet returns an empty set when no rules exist or rootDir is unusable', () => {
  const root = makeRoot()
  const empty = { text: '', files: [], omitted: [], truncated: false, warnings: [], effective: [] }
  assert.deepEqual(readReviewRuleSet(root), empty, 'missing .dsh directory is silent')
  writeAt(root, '.dsh/orchestrator-review.md', '   \n\n')
  writeAt(root, '.dsh/review-rules/empty.md', '')
  assert.deepEqual(readReviewRuleSet(root), empty, 'empty rules are silently ignored')
  assert.deepEqual(readReviewRuleSet(root), empty, 'repeated calls are stable')
  for (const bad of [undefined, null, '', '   ', 42, {}, []]) {
    assert.deepEqual(readReviewRuleSet(bad), empty, `rootDir=${String(bad)}`)
  }
  assert.deepEqual(readReviewRuleSet(join(root, 'does-not-exist')), empty)
  const fileRoot = makeRoot()
  const file = writeAt(fileRoot, 'a-file.txt', 'not a directory')
  assert.deepEqual(readReviewRuleSet(file), empty)
})

test('readReviewRuleSet reads only direct .md files: no recursion, no other extensions', () => {
  const root = makeRoot()
  writeAt(root, '.dsh/review-rules/plain.md', 'PLAIN RULE')
  writeAt(root, '.dsh/review-rules/nested/deep.md', '---\npaths: [web/**]\n---\nNESTED RULE')
  writeAt(root, '.dsh/review-rules/notes.txt', 'TXT RULE')
  writeAt(root, '.dsh/review-rules/nested.md/inside.md', 'DIRECTORY NAMED MD RULE')
  writeAt(root, '.dsh/review-rules/upper.MD', 'UPPERCASE EXT RULE')
  const result = readReviewRuleSet(root, { changedPaths: ['web/a.ts', 'docs/b.md'] })
  assert.deepEqual(result.files, ['.dsh/review-rules/plain.md', '.dsh/review-rules/upper.MD'])
  assert.deepEqual(result.warnings, [])
  assert.equal(result.text.includes('NESTED RULE'), false)
  assert.equal(result.text.includes('TXT RULE'), false)
  assert.equal(result.text.includes('DIRECTORY NAMED MD RULE'), false)
})

// ---------------------------------------------------------------------------
// readReviewRuleSet — safety boundaries, limits and warnings
// ---------------------------------------------------------------------------

test('readReviewRuleSet never escapes the root via relative paths', () => {
  const parent = makeRoot()
  writeAt(parent, 'secret.md', '---\npaths: [web/**]\n---\nOUTSIDE SECRET')
  const root = join(parent, 'repo')
  mkdirSync(root)
  const viaLegacy = readReviewRuleSet(root, { legacyPath: '../secret.md', rulesDir: false })
  assert.equal(viaLegacy.text, '')
  assert.deepEqual(viaLegacy.files, [])
  assert.ok(viaLegacy.warnings.some(w => w.reason === 'outside-root'), JSON.stringify(viaLegacy.warnings))

  const viaRulesDir = readReviewRuleSet(root, { legacyPath: false, rulesDir: '../', changedPaths: ['web/a.ts'] })
  assert.equal(viaRulesDir.text, '')
  assert.ok(viaRulesDir.warnings.some(w => w.reason === 'outside-root'), JSON.stringify(viaRulesDir.warnings))

  // Paths that resolve inside the root are still allowed (absolute or relative).
  writeAt(root, 'docs/rule.md', 'INSIDE RULE')
  const relative = readReviewRuleSet(root, { legacyPath: 'docs/rule.md', rulesDir: false })
  assert.deepEqual(relative.files, ['docs/rule.md'])
  const absolute = readReviewRuleSet(root, { legacyPath: join(root, 'docs/rule.md'), rulesDir: false })
  assert.deepEqual(absolute.files, ['docs/rule.md'])
})

test('readReviewRuleSet skips a symlinked rule file even when it points inside the root', (t) => {
  const root = makeRoot()
  writeAt(root, '.dsh/review-rules/target.md', 'TARGET RULE')
  const linkPath = join(root, '.dsh/review-rules/alias.md')
  if (!trySymlink(join(root, '.dsh/review-rules/target.md'), linkPath)) {
    t.skip('symlinks are not supported on this platform')
    return
  }
  const result = readReviewRuleSet(root, { changedPaths: ['web/a.ts'] })
  assert.deepEqual(result.files, ['.dsh/review-rules/target.md'])
  assert.deepEqual(result.warnings, [{ file: '.dsh/review-rules/alias.md', reason: 'symlink' }])
  assert.equal(result.text.includes('TARGET RULE'), true)
})

test('readReviewRuleSet never reads a directory symlink that points outside the root', (t) => {
  const outside = makeRoot('dsh-review-rules-outside-')
  writeAt(outside, 'secret.md', '---\npaths: [web/**]\n---\nOUTSIDE SECRET')
  const root = makeRoot()
  mkdirSync(join(root, '.dsh/review-rules'), { recursive: true })
  if (!trySymlink(join(outside, 'secret.md'), join(root, '.dsh/review-rules', 'escape.md'))) {
    t.skip('symlinks are not supported on this platform')
    return
  }
  const result = readReviewRuleSet(root, { changedPaths: ['web/src/a.ts'] })
  assert.equal(result.text.includes('OUTSIDE SECRET'), false)
  assert.deepEqual(result.files, [])
  assert.ok(result.warnings.some(w => w.file === '.dsh/review-rules/escape.md' && w.reason === 'symlink'), JSON.stringify(result.warnings))
  assert.equal(result.text, '')
  // Even when a global rule sits next to it, the escaping file must not leak.
  writeAt(root, '.dsh/review-rules/global.md', 'INSIDE GLOBAL')
  const withGlobal = readReviewRuleSet(root, { changedPaths: ['web/src/a.ts'] })
  assert.equal(withGlobal.text.includes('OUTSIDE SECRET'), false)
  assert.ok(withGlobal.text.includes('INSIDE GLOBAL'))
})

test('readReviewRuleSet skips a legacy symlink pointing outside the root', (t) => {
  const outside = makeRoot('dsh-review-rules-outside-')
  writeAt(outside, 'secret.md', 'OUTSIDE LEGACY SECRET')
  const root = makeRoot()
  mkdirSync(join(root, '.dsh'), { recursive: true })
  if (!trySymlink(join(outside, 'secret.md'), join(root, '.dsh/orchestrator-review.md'))) {
    t.skip('symlinks are not supported on this platform')
    return
  }
  const result = readReviewRuleSet(root, { changedPaths: ['web/a.ts'] })
  assert.equal(result.text, '')
  assert.deepEqual(result.files, [])
  assert.ok(result.warnings.some(w => w.file === '.dsh/orchestrator-review.md' && w.reason === 'outside-root'), JSON.stringify(result.warnings))
})

test('readReviewRuleSet ignores binary, oversized, empty and invalid rule files with warnings', () => {
  const root = makeRoot()
  writeAt(root, '.dsh/review-rules/ok.md', 'OK GLOBAL RULE')
  writeFileSync(join(root, '.dsh/review-rules/bin.md'), Buffer.from([0x23, 0x20, 0x00, 0x41, 0x42]))
  writeAt(root, '.dsh/review-rules/big.md', `---\npaths: [web/**]\n---\n${'x'.repeat(400)}`)
  writeAt(root, '.dsh/review-rules/invalid.md', '---\npriority: high\n---\nBROKEN RULE')
  writeAt(root, '.dsh/review-rules/empty.md', '   \n')
  const result = readReviewRuleSet(root, { changedPaths: ['web/a.ts'], maxFileBytes: 200 })
  assert.deepEqual(result.files, ['.dsh/review-rules/ok.md'])
  assert.equal(result.text, '### .dsh/review-rules/ok.md\nOK GLOBAL RULE')
  assert.deepEqual(result.warnings, [
    { file: '.dsh/review-rules/big.md', reason: 'too-large' },
    { file: '.dsh/review-rules/bin.md', reason: 'binary' },
    { file: '.dsh/review-rules/invalid.md', reason: 'invalid-rule' },
  ])
  // With the default 64 KiB cap the 400-byte rule is accepted again.
  const relaxed = readReviewRuleSet(root, { changedPaths: ['web/a.ts'] })
  assert.ok(relaxed.files.includes('.dsh/review-rules/big.md'))
  assert.equal(relaxed.warnings.some(w => w.file === '.dsh/review-rules/big.md'), false)
})

test('readReviewRuleSet caps the number of directory rule files', () => {
  const root = makeRoot()
  writeAt(root, '.dsh/orchestrator-review.md', 'LEGACY GLOBAL')
  for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) writeAt(root, `.dsh/review-rules/${name}`, `RULE ${name}`)
  const two = readReviewRuleSet(root, { maxFiles: 2 })
  assert.deepEqual(two.files, ['.dsh/orchestrator-review.md', '.dsh/review-rules/a.md', '.dsh/review-rules/b.md'])
  assert.deepEqual(two.warnings, [{ file: '.dsh/review-rules', reason: 'too-many-files' }], 'one warning names the directory')
  const zero = readReviewRuleSet(root, { maxFiles: 0 })
  assert.deepEqual(zero.files, ['.dsh/orchestrator-review.md'])
  assert.equal(zero.warnings.filter(w => w.reason === 'too-many-files').length, 1)
  const invalid = readReviewRuleSet(root, { maxFiles: -1 })
  assert.equal(invalid.files.length, 5, 'a negative cap falls back to the default')
  const all = readReviewRuleSet(root)
  assert.equal(all.files.length, 5)
})

test('readReviewRuleSet ignores unreadable rule files without throwing', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX permission bits are not enforced on Windows')
    return
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root can read mode-000 files')
    return
  }
  const root = makeRoot()
  writeAt(root, '.dsh/review-rules/ok.md', 'OK RULE')
  const locked = writeAt(root, '.dsh/review-rules/locked.md', 'LOCKED RULE')
  chmodSync(locked, 0o000)
  try {
    let readable = true
    try { readFileSync(locked) } catch { readable = false }
    if (readable) {
      t.skip('permissions do not prevent reads in this environment')
      return
    }
    const result = readReviewRuleSet(root)
    assert.deepEqual(result.files, ['.dsh/review-rules/ok.md'])
    assert.deepEqual(result.warnings, [{ file: '.dsh/review-rules/locked.md', reason: 'unreadable' }])
  } finally {
    chmodSync(locked, 0o644)
  }
})

test('readReviewRuleSet honors maxChars and reports omitted effective rules', () => {
  const root = makeRoot()
  writeAt(root, '.dsh/review-rules/a.md', `---\npriority: 20\n---\n${'A'.repeat(204)}`)
  writeAt(root, '.dsh/review-rules/b.md', '---\npriority: 10\n---\nBBBB')
  writeAt(root, '.dsh/review-rules/c.md', '---\npriority: 0\n---\nCCCC')
  const full = readReviewRuleSet(root, { changedPaths: ['web/a.ts'] })
  assert.equal(full.truncated, false)
  assert.equal(full.files.length, 3)
  const small = readReviewRuleSet(root, { changedPaths: ['web/a.ts'], maxChars: 100 })
  assert.equal(small.text.length, 100)
  assert.equal(small.text.endsWith(REVIEW_RULES_TRUNCATION_MARKER), true)
  assert.deepEqual(small.files, ['.dsh/review-rules/a.md'])
  assert.deepEqual(small.omitted, ['.dsh/review-rules/b.md', '.dsh/review-rules/c.md'])
  assert.deepEqual(small.effective, ['.dsh/review-rules/a.md', '.dsh/review-rules/b.md', '.dsh/review-rules/c.md'])
  assert.equal(small.truncated, true)
  const zero = readReviewRuleSet(root, { changedPaths: ['web/a.ts'], maxChars: 0 })
  assert.equal(zero.text, '')
  assert.deepEqual(zero.files, [])
  assert.deepEqual(zero.omitted, zero.effective)
  assert.equal(zero.effective.length, 3)
})

test('readReviewRuleSet never throws on malformed options and returns the full shape', () => {
  const root = makeRoot()
  writeAt(root, '.dsh/orchestrator-review.md', 'LEGACY RULE')
  for (const options of [
    undefined,
    null,
    42,
    'nope',
    [],
    {},
    { changedPaths: 'web/a.js', maxChars: 'oops', maxFiles: -1, maxFileBytes: 0 },
    { changedPaths: [null, 42, 'web/a.js'], maxChars: null },
    { legacyPath: 7, rulesDir: {} },
    { legacyPath: '', rulesDir: '' },
  ]) {
    const result = readReviewRuleSet(root, options)
    assert.equal(typeof result.text, 'string')
    assert.ok(Array.isArray(result.files))
    assert.ok(Array.isArray(result.omitted))
    assert.ok(Array.isArray(result.warnings))
    assert.ok(Array.isArray(result.effective))
    assert.ok(result.text.length <= REVIEW_RULES_MAX_CHARS)
    if (typeof options === 'object' && options !== null && !Array.isArray(options) && options.legacyPath === undefined) {
      assert.ok(result.text.includes('LEGACY RULE'), `legacy rule should still load: ${JSON.stringify(options)}`)
    }
  }
  // A non-array changedPaths selects globals only, as with selectReviewRules.
  const scopedRoot = makeRoot()
  writeAt(scopedRoot, '.dsh/orchestrator-review.md', 'LEGACY RULE')
  writeAt(scopedRoot, '.dsh/review-rules/web.md', '---\npaths: [web/**]\n---\nWEB RULE')
  const globalsOnly = readReviewRuleSet(scopedRoot, { changedPaths: 'web/a.js' })
  assert.deepEqual(globalsOnly.files, ['.dsh/orchestrator-review.md'])
})
