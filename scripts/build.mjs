import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Resolve TypeScript from this standalone project or a consuming workspace.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const candidates = [path.join(root, 'package.json'), path.join(process.cwd(), 'package.json')]
let compiler
for (const filename of candidates) {
  try {
    compiler = createRequire(filename).resolve('typescript/bin/tsc')
    break
  }
  catch {}
}
if (!compiler)
  throw new Error('Install TypeScript in cross-host-bridge before building.')
if (process.argv.length > 2)
  throw new Error('Usage: node scripts/build.mjs')

const distDir = path.join(root, 'dist')
const cjsDir = path.join(distDir, 'cjs')
rmSync(distDir, { recursive: true, force: true })

function runTsc(args) {
  const result = spawnSync(process.execPath, [compiler, ...args], { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// 1. Emit ESM + declarations into dist/
runTsc(['-p', path.join(root, 'tsconfig.json')])

// 2. Emit CommonJS + declarations into dist/cjs/ for require() consumers (e.g. Electron main process)
runTsc([
  '-p',
  path.join(root, 'tsconfig.json'),
  '--module',
  'CommonJS',
  '--moduleResolution',
  'Node10',
  '--outDir',
  cjsDir,
])

mkdirSync(cjsDir, { recursive: true })
writeFileSync(path.join(cjsDir, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n')
