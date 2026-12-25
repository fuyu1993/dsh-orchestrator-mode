#!/usr/bin/env node
/*
 * 对照本机安装的 DSH 自检兼容性 / Check this plugin against the installed DSH.
 *
 * Orchestrator mode restates Standard's complete plugin inventory inside its
 * preset (an override replaces the whole `config`, so the list must be whole).
 * A DSH upgrade that renames a package — 0.2.3-alpha.2 turned
 * `dsh-tool-office` into `dsh-tool-document`, for instance — therefore breaks
 * this preset while the bundle itself still reports as loadable. DSH 0.4 also
 * dropped the `delegation` group and retired the workflow rows, so a flat
 * package-name comparison alone would miss placement drift. This script
 * compares the package inventory, the group structure and config keys, checks
 * the `dsh.client` declaration and verifies the declared `engines.dsh` against
 * the running installation.
 *
 * Usage:
 *   node scripts/check-dsh-compat.mjs                 # auto-detect the install
 *   DSH_INSTALL_DIR=/path/to/dsh node scripts/check-dsh-compat.mjs
 *
 * Exit code 0 = compatible, 1 = drift found, 2 = no readable installation.
 */

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_INSTALL = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

/**
 * Parse the plugin rows of a preset patch, keeping the group path and the
 * config keys each row sets. YAML stays dependency-free: only the `- id:`
 * blocks, their `name:` / `group:` / `config:` properties and the keys under
 * `config:` matter for compatibility.
 */
export function parsePresetRows(yaml) {
  const rows = []
  const stack = []
  let current = null
  let configIndent = -1
  let blockIndent = -1
  for (const raw of yaml.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '')
    if (line.trim().length === 0) continue
    const indent = line.length - line.trimStart().length
    if (blockIndent >= 0) {
      if (indent > blockIndent) continue
      blockIndent = -1
    }
    const rowMatch = /^\s*-\s+id:\s*['"]?([^\s'"]+)/.exec(line)
    if (rowMatch !== null) {
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop()
      current = {
        id: rowMatch[1],
        indent,
        name: '',
        // The preset declaration row itself differs by design; keep only the
        // group ids between the preset and the plugin row.
        path: stack.map(frame => frame.id).filter(id => !id.startsWith('preset-')),
        configKeys: new Set(),
        isGroup: false,
      }
      rows.push(current)
      stack.push({ id: current.id, indent })
      configIndent = -1
      blockIndent = -1
      continue
    }
    if (current === null) continue
    const property = /^\s*([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:\s|$)/.exec(line)
    if (property !== null && indent === current.indent + 2) {
      const key = property[1]
      if (key === 'name') {
        const value = /^\s*name:\s*['"]?([^\s'"]+)/.exec(line)
        if (value !== null) {
          current.name = value[1]
          if (value[1] === 'cordis:group') current.isGroup = true
        }
      } else if (key === 'group') {
        current.isGroup = /\btrue\b/.test(line.slice(line.indexOf(':') + 1))
      } else if (key === 'config') {
        configIndent = indent
        blockIndent = -1
      }
      if (key !== 'config') configIndent = -1
      continue
    }
    if (configIndent < 0 || indent <= configIndent || current.isGroup) continue
    if (property === null) continue
    current.configKeys.add(property[1])
    const rest = line.slice(line.indexOf(':') + 1).trim()
    if (/^[|>][-+]?\s*$/.test(rest)) blockIndent = indent
  }
  return rows
}

/**
 * DSH plugin rows only: the preset declaration row itself differs by design, and
 * this plugin's own rows (`orchestrator-mode-api`, `orchestrator`) are additions.
 */
const inventoryRows = rows => rows.filter(row => !row.id.startsWith('preset-') && row.name.startsWith('@deepseek-ai/'))

/** `@scope/pkg/subpath` → `pkg` (installation directories drop the scope). */
const packageRoot = name => name.split('/')[1]

/**
 * Config keys this preset deliberately sets differently from Standard.
 * `tool-fs.applyPatch: false` drops the apply_patch tool to save prompt
 * tokens; every other plugin config key must keep matching Standard's shape.
 */
const INTENTIONAL_KEY_DIFFS = new Map([
  ['tool-fs', new Set(['applyPatch'])],
])

/**
 * Check the plugin's own `dsh.client` declaration against the shape the host
 * reads (platform, immediately, inject, external) and its `./client` export.
 */
export function validateClientDeclaration(manifest, installedPackages = []) {
  const problems = []
  const decl = manifest?.dsh?.client
  if (decl === undefined) return ['package.json has no dsh.client declaration']
  if (typeof decl !== 'object' || decl === null || Array.isArray(decl)) {
    return ['dsh.client must be an object']
  }
  if (typeof decl.platform !== 'string' || decl.platform.length === 0) {
    problems.push('dsh.client.platform must be a non-empty string')
  } else if (decl.platform !== 'web') {
    problems.push(`dsh.client.platform is ${decl.platform}; this plugin ships only the web client`)
  }
  if (decl.immediately !== undefined && typeof decl.immediately !== 'boolean') {
    problems.push('dsh.client.immediately must be a boolean')
  }
  for (const field of ['inject', 'external']) {
    if (decl[field] === undefined) continue
    if (!Array.isArray(decl[field]) || decl[field].some(value => typeof value !== 'string' || value.length === 0)) {
      problems.push(`dsh.client.${field} must be an array of non-empty strings`)
    }
  }
  const packages = new Set(installedPackages)
  if (Array.isArray(decl.inject) && packages.size > 0) {
    for (const wanted of decl.inject) {
      if (typeof wanted !== 'string' || wanted.length === 0) continue
      if (!wanted.startsWith('@deepseek-ai/') || !packages.has(packageRoot(wanted))) {
        problems.push(`dsh.client.inject names ${wanted}, which is not installed`)
      }
    }
  }
  if (manifest?.exports?.['./client'] === undefined) {
    problems.push('package.json exports has no "./client" client entry')
  }
  return problems
}

/**
 * Compare this plugin's preset and manifest with a readable DSH installation.
 * `installed` is what readDirect() / readThroughElectron() return:
 * `{ version, standard, toolFs, packages, semverSatisfies, semverCoversLine }`.
 */
export function comparePreset(manifest, patch, installed) {
  const problems = []
  const notes = []

  const oursRows = parsePresetRows(patch)
  const theirsRows = parsePresetRows(installed.standard)
  const ours = new Map(inventoryRows(oursRows).map(row => [row.id, row]))
  const theirs = new Map(inventoryRows(theirsRows).map(row => [row.id, row]))
  for (const [id, row] of theirs) {
    if (!ours.has(id)) problems.push(`missing row \`${id}\` (Standard uses ${row.name})`)
    else if (ours.get(id).name !== row.name) problems.push(`row \`${id}\` is ${ours.get(id).name}, Standard uses ${row.name}`)
  }
  for (const [id, row] of ours) {
    if (!theirs.has(id)) problems.push(`extra row \`${id}\` (${row.name}) is not in Standard`)
  }

  // 2. Group structure: a row nested under a group that Standard has flattened
  // (or vice versa) reads the same inventory but differs in the composed preset.
  for (const [id, row] of ours) {
    const target = theirs.get(id)
    if (target === undefined) continue
    const oursPath = row.path.length === 0 ? '(top level)' : row.path.join(' › ')
    const theirPath = target.path.length === 0 ? '(top level)' : target.path.join(' › ')
    if (oursPath !== theirPath) {
      problems.push(`row \`${id}\` is ${oursPath}, Standard places it ${theirPath}`)
    }
  }

  // 3. Config-key parity. Values may differ by design (persona prefix), but the
  // set of keys we set must stay equal to Standard's apart from explicit,
  // reviewed exceptions above.
  for (const [id, row] of ours) {
    const target = theirs.get(id)
    if (target === undefined) continue
    const allowed = INTENTIONAL_KEY_DIFFS.get(id) ?? new Set()
    const allKeys = new Set([...row.configKeys, ...target.configKeys])
    for (const key of allKeys) {
      if (allowed.has(key)) continue
      const mine = row.configKeys.has(key)
      const theirsHas = target.configKeys.has(key)
      if (mine && !theirsHas) problems.push(`row \`${id}\` sets config \`${key}\`, which Standard does not`)
      else if (!mine && theirsHas) problems.push(`row \`${id}\` omits Standard config \`${key}\``)
    }
  }

  // 4. Every referenced package must exist in the installation.
  const packages = new Set(installed.packages)
  for (const name of new Set([...ours.values()].map(row => row.name))) {
    if (!packages.has(packageRoot(name))) problems.push(`package ${name} is not installed`)
  }

  // 5. The long-standing deliberate override must still be accepted by tool-fs.
  if (/\bapplyPatch: false\b/.test(patch) && installed.toolFs !== null && !/\bapplyPatch\b/.test(installed.toolFs)) {
    problems.push('tool-fs no longer accepts applyPatch')
  }

  // 6. The declared range must cover the running release and the 0.4.* line.
  const range = manifest.engines?.dsh
  if (typeof range !== 'string' || range.length === 0) {
    problems.push('engines.dsh is not declared')
  } else if (installed.semverSatisfies === false) {
    problems.push(`engines.dsh ${range} does not cover the running ${installed.version}`)
  } else if (installed.semverCoversLine === false) {
    problems.push(`engines.dsh ${range} does not cover the ${/^\d+\.\d+/.exec(installed.version)?.[0] ?? 'current'}.* line`)
  } else if (installed.semverSatisfies == null || installed.semverCoversLine == null) {
    const caret = /^\^(\d+)\.(\d+)\./.exec(range)
    const running = /^(\d+)\.(\d+)\./.exec(installed.version)
    if (caret === null || running === null) notes.push(`could not compare engines.dsh ${range} with ${installed.version}`)
    else if (caret[1] !== running[1] || caret[2] !== running[2]) {
      problems.push(`engines.dsh ${range} does not cover the running ${installed.version}`)
    } else {
      notes.push(`engines.dsh ${range} matched by major.minor only; semver was unavailable`)
    }
  }

  // 7. The browser half is loaded from the manifest's dsh.client declaration.
  problems.push(...validateClientDeclaration(manifest, installed.packages))

  return { problems, notes }
}

/** Read the installation through the running Desktop runtime, which can open app.asar. */
function readThroughElectron(dir, engineRange) {
  const script = [
    "const fs=require('node:fs'),p=require('node:path')",
    'const dir=process.argv[1], ai=p.resolve(dir,"..")',
    'const read=f=>{try{return fs.readFileSync(f,"utf8")}catch{return null}}',
    'const version=JSON.parse(fs.readFileSync(p.join(dir,"package.json"),"utf8")).version',
    'let semverSatisfies=null, semverCoversLine=null',
    'try {',
    '  const semver=require(require.resolve("semver",{paths:[dir]}))',
    '  const m=/^(\\d+)\\.(\\d+)\\./.exec(version)',
    '  if (m) {',
    '    semverSatisfies=semver.satisfies(version, process.argv[2], {includePrerelease:true})',
    '    semverCoversLine=[version,`${m[1]}.${m[2]}.0`,`${m[1]}.${m[2]}.99`].every(v=>semver.satisfies(v, process.argv[2], {includePrerelease:true}))',
    '  }',
    '} catch {}',
    'const out={',
    '  version,',
    '  standard: read(p.join(ai,"dsh-sdk-preset/presets/standard.patch.yml")),',
    '  toolFs: read(p.join(ai,"dsh-tool-fs/src/index.ts")),',
    '  packages: fs.readdirSync(ai),',
    '  semverSatisfies,',
    '  semverCoversLine,',
    '}',
    'process.stdout.write(JSON.stringify(out))',
  ].join('\n')
  const stdout = execFileSync(process.env.DSH_NODE_EXECUTABLE ?? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', ['-e', script, dir, engineRange ?? ''], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}

/** Read an unpacked installation (npm, source checkout) with the plain filesystem. */
function readDirect(dir, engineRange) {
  const ai = resolve(dir, '..')
  const read = file => (existsSync(file) ? readFileSync(file, 'utf8') : null)
  const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
  let semverSatisfies = null
  let semverCoversLine = null
  try {
    const semver = createRequire(join(dir, 'package.json'))('semver')
    const m = /^(\d+)\.(\d+)\./.exec(version)
    if (m !== null) {
      semverSatisfies = semver.satisfies(version, engineRange ?? '', { includePrerelease: true })
      semverCoversLine = [version, `${m[1]}.${m[2]}.0`, `${m[1]}.${m[2]}.99`]
        .every(v => semver.satisfies(v, engineRange ?? '', { includePrerelease: true }))
    }
  } catch {}
  return {
    version,
    standard: read(join(ai, 'dsh-sdk-preset/presets/standard.patch.yml')),
    toolFs: read(join(ai, 'dsh-tool-fs/src/index.ts')),
    packages: readdirSync(ai),
    semverSatisfies,
    semverCoversLine,
  }
}

function main() {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  const installDir = process.env.DSH_INSTALL_DIR ?? DEFAULT_INSTALL
  const engineRange = manifest.engines?.dsh

  if (!existsSync(installDir) && !installDir.includes('.asar')) {
    console.error(`compat: no DSH installation at ${installDir}`)
    process.exit(2)
  }

  let installed
  try {
    installed = installDir.includes('.asar') ? readThroughElectron(installDir, engineRange) : readDirect(installDir, engineRange)
  } catch (error) {
    console.error(`compat: cannot read the installation at ${installDir}\n${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
  if (installed.standard === null) {
    console.error(`compat: ${installDir} ships no dsh-sdk-preset/presets/standard.patch.yml`)
    process.exit(2)
  }

  const { problems, notes } = comparePreset(manifest, patch, installed)
  const standardCount = inventoryRows(parsePresetRows(installed.standard)).length
  const label = `DSH ${installed.version} · ${standardCount} Standard rows`
  if (problems.length === 0) {
    console.log(`compat: OK — ${label}`)
    for (const note of notes) console.log(`  note: ${note}`)
    process.exit(0)
  }
  console.error(`compat: drift found — ${label}`)
  for (const problem of problems) console.error(`  - ${problem}`)
  for (const note of notes) console.error(`  note: ${note}`)
  process.exit(1)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
