import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CHECK = process.argv.includes('--check')

function dylibName(): string {
  if (process.platform === 'darwin') return 'libtokei_napi.dylib'
  if (process.platform === 'win32') return 'tokei_napi.dll'
  return 'libtokei_napi.so'
}

function newestMtime(paths: readonly string[]): number {
  let latest = 0
  for (const target of paths) {
    if (!existsSync(target)) continue
    const stat = statSync(target)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        const sub = newestMtime([join(target, entry.name)])
        if (sub > latest) latest = sub
      }
    } else if (stat.mtimeMs > latest) {
      latest = stat.mtimeMs
    }
  }
  return latest
}

const nativeDir = resolve(ROOT, 'native')
const nativeOut = resolve(nativeDir, `tokei-napi.${process.platform}-${process.arch}.node`)
const cargoOut = resolve(ROOT, 'target', 'release', dylibName())
const rustSources = [
  resolve(ROOT, 'Cargo.toml'),
  resolve(ROOT, 'Cargo.lock'),
  resolve(ROOT, 'build.rs'),
  resolve(ROOT, 'src'),
]
const tsSources = [
  resolve(ROOT, 'tsconfig.json'),
  resolve(ROOT, 'tsconfig.build.json'),
  resolve(ROOT, 'ts'),
]
const distJs = resolve(ROOT, 'dist', 'index.js')
const distDts = resolve(ROOT, 'dist', 'index.d.ts')

if (CHECK) {
  let stale = false
  if (!existsSync(nativeOut) || statSync(nativeOut).mtimeMs < newestMtime(rustSources)) {
    console.error(`${nativeOut} is missing or stale; run \`npm run build\`.`)
    stale = true
  } else {
    console.log(`native addon is up to date (${nativeOut}).`)
  }
  if (
    !existsSync(distJs)
    || !existsSync(distDts)
    || Math.min(statSync(distJs).mtimeMs, statSync(distDts).mtimeMs) < newestMtime(tsSources)
  ) {
    console.error('dist/ artifacts are missing or stale; run `npm run build`.')
    stale = true
  } else {
    console.log('dist/ artifacts are up to date.')
  }
  if (stale) process.exit(1)
  process.exit(0)
}

const needCargo = !existsSync(nativeOut) || statSync(nativeOut).mtimeMs < newestMtime(rustSources)
if (needCargo) {
  const cargo = spawnSync('cargo', ['build', '--release', '--manifest-path', resolve(ROOT, 'Cargo.toml')], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (cargo.error !== undefined) throw cargo.error
  if (cargo.status !== 0) process.exit(cargo.status ?? 1)
  if (!existsSync(cargoOut)) {
    console.error(`expected compiled library at ${cargoOut}`)
    process.exit(1)
  }
  mkdirSync(nativeDir, { recursive: true })
  copyFileSync(cargoOut, nativeOut)
  console.log(`wrote ${nativeOut}`)
} else {
  console.log(`native addon is already fresh (${nativeOut})`)
}

const tscBin = resolve(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
const tsc = spawnSync(tscBin, ['-p', resolve(ROOT, 'tsconfig.build.json')], {
  cwd: ROOT,
  stdio: 'inherit',
})
if (tsc.error !== undefined) throw tsc.error
if (tsc.status !== 0) process.exit(tsc.status ?? 1)
console.log('wrote dist/index.js and dist/index.d.ts')
