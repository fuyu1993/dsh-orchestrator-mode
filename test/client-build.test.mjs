import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
execFileSync(process.execPath, ['scripts/build-client.mjs', '--check'], { cwd: root, stdio: 'inherit' })

// client.js is the generated artifact; every authored source module stays below
// the 60 KiB budget. This catches a future chunk growing back into a monolith.
const sourceFiles = [
  ...readdirSync(root).filter(name => name.endsWith('.js') && name !== 'client.js'),
  ...readdirSync(join(root, 'client')).filter(name => name.endsWith('.js')).map(name => `client/${name}`),
]
for (const file of sourceFiles) {
  const size = statSync(join(root, file)).size
  assert.ok(size <= 60 * 1024, `${file} is ${size} bytes; source modules must stay within 60 KiB`)
}

console.log('orchestrator-mode client build check passed')
