#!/usr/bin/env node
/*
 * 对照本机安装的 DSH 自检兼容性 / Check this plugin against the installed DSH.
 *
 * Orchestrator mode restates Standard's complete plugin inventory inside its
 * preset (an override replaces the whole `config`, so the list must be whole).
 * A DSH upgrade that renames a package — 0.2.3-alpha.2 turned
 * `dsh-tool-office` into `dsh-tool-document`, for instance — therefore breaks
 * this preset while the bundle itself still reports as loadable. This script
 * compares the two inventories and the declared `engines.dsh` against the
 * running installation, so the drift is caught before a release.
 *
 * Usage:
 *   node scripts/check-dsh-compat.mjs                 # auto-detect the install
 *   DSH_INSTALL_DIR=/path/to/dsh node scripts/check-dsh-compat.mjs
 *
 * Exit code 0 = compatible, 1 = drift found, 2 = no readable installation.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const DEFAULT_INSTALL = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'
const installDir = process.env.DSH_INSTALL_DIR ?? DEFAULT_INSTALL

/** One `- id:` row with the `name:` that follows it, at any nesting depth. */
function presetRows(yaml) {
  const rows = []
  let current
  for (const raw of yaml.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '')
    const id = /^(\s*)-\s+id:\s*['"]?([^\s'"]+)/.exec(line)
    if (id !== null) {
      current = { id: id[2], indent: id[1].length }
      rows.push(current)
      continue
    }
    const name = /^(\s*)name:\s*['"]?([^\s'"]+)/.exec(line)
    if (name !== null && current !== undefined && current.name === undefined && name[1].length > current.indent) {
      current.name = name[2]
    }
  }
  return rows.filter(row => row.name !== undefined)
}

/**
 * DSH plugin rows only: the preset declaration row itself differs by design, and
 * this plugin's own rows (`orchestrator-mode-api`, `orchestrator`) are additions.
 */
const inventory = rows => rows.filter(row => !row.id.startsWith('preset-') && row.name.startsWith('@deepseek-ai/'))

/** `@scope/pkg/subpath` → `pkg` (installation directories drop the scope). */
const packageRoot = name => name.split('/')[1]

/** Read the installation through the running Desktop runtime, which can open app.asar. */
function readThroughElectron(dir) {
  const script = [
    "const fs=require('node:fs'),p=require('node:path')",
    'const dir=process.argv[1], ai=p.resolve(dir,"..")',
    'const read=f=>{try{return fs.readFileSync(f,"utf8")}catch{return null}}',
    'const out={',
    '  version: JSON.parse(fs.readFileSync(p.join(dir,"package.json"),"utf8")).version,',
    '  standard: read(p.join(ai,"dsh-sdk-preset/presets/standard.patch.yml")),',
    '  toolFs: read(p.join(ai,"dsh-tool-fs/src/index.ts")),',
    '  packages: fs.readdirSync(ai),',
    '}',
    'process.stdout.write(JSON.stringify(out))',
  ].join('\n')
  const stdout = execFileSync(process.env.DSH_NODE_EXECUTABLE ?? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', ['-e', script, installDir], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}

/** Read an unpacked installation (npm, source checkout) with the plain filesystem. */
function readDirect(dir) {
  const ai = resolve(dir, '..')
  const read = file => (existsSync(file) ? readFileSync(file, 'utf8') : null)
  return {
    version: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version,
    standard: read(join(ai, 'dsh-sdk-preset/presets/standard.patch.yml')),
    toolFs: read(join(ai, 'dsh-tool-fs/src/index.ts')),
    packages: readdirSync(ai),
  }
}

if (!existsSync(installDir) && !installDir.includes('.asar')) {
  console.error(`compat: no DSH installation at ${installDir}`)
  process.exit(2)
}

let installed
try {
  installed = installDir.includes('.asar') ? readThroughElectron(installDir) : readDirect(installDir)
} catch (error) {
  console.error(`compat: cannot read the installation at ${installDir}\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
if (installed.standard === null) {
  console.error(`compat: ${installDir} ships no dsh-sdk-preset/presets/standard.patch.yml`)
  process.exit(2)
}

const problems = []
const notes = []

// 1. Inventory parity: every Standard row must exist here with the same name.
const ours = new Map(inventory(presetRows(patch)).map(row => [row.id, row.name]))
const theirs = inventory(presetRows(installed.standard))
for (const row of theirs) {
  if (!ours.has(row.id)) problems.push(`missing row \`${row.id}\` (Standard uses ${row.name})`)
  else if (ours.get(row.id) !== row.name) problems.push(`row \`${row.id}\` is ${ours.get(row.id)}, Standard uses ${row.name}`)
}
const standardIds = new Set(theirs.map(row => row.id))
for (const id of ours.keys()) {
  if (!standardIds.has(id)) problems.push(`extra row \`${id}\` (${ours.get(id)}) is not in Standard`)
}

// 2. Every referenced package must exist in the installation.
const packages = new Set(installed.packages)
for (const name of new Set(ours.values())) {
  if (!packages.has(packageRoot(name))) problems.push(`package ${name} is not installed`)
}

// 3. A config key this preset sets must still exist on the installed plugin.
if (/\bapplyPatch: false\b/.test(patch) && installed.toolFs !== null && !/\bapplyPatch\b/.test(installed.toolFs)) {
  problems.push('tool-fs no longer accepts applyPatch')
}

// 4. The declared range must cover the running release.
const range = manifest.engines?.dsh
if (typeof range !== 'string' || range.length === 0) {
  problems.push('engines.dsh is not declared')
} else {
  const caret = /^\^(\d+)\.(\d+)\./.exec(range)
  const running = /^(\d+)\.(\d+)\./.exec(installed.version)
  if (caret === null || running === null) notes.push(`could not compare engines.dsh ${range} with ${installed.version}`)
  else if (caret[1] !== running[1] || caret[2] !== running[2]) {
    problems.push(`engines.dsh ${range} does not cover the running ${installed.version}`)
  }
}

const label = `DSH ${installed.version} · ${theirs.length} Standard rows`
if (problems.length === 0) {
  console.log(`compat: OK — ${label}`)
  for (const note of notes) console.log(`  note: ${note}`)
  process.exit(0)
}
console.error(`compat: drift found — ${label}`)
for (const problem of problems) console.error(`  - ${problem}`)
for (const note of notes) console.error(`  note: ${note}`)
process.exit(1)
