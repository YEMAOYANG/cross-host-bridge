import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Resolve the compiler from this standalone project or the consuming project.
// No install/download occurs as a side effect of building the local module.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const candidates = [path.join(process.cwd(), 'package.json'), path.join(root, 'package.json')]
let compiler
for (const filename of candidates) {
  try { compiler = createRequire(filename).resolve('typescript/bin/tsc'); break }
  catch {}
}
if (!compiler) throw new Error('Install TypeScript in cross-host-bridge or in the consuming project before building.')
if (process.argv.length > 2) throw new Error('Usage: node scripts/build.mjs')
const result = spawnSync(process.execPath, [compiler, '-p', path.join(root, 'tsconfig.json')], { stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
