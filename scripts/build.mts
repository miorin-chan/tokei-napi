import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeBinaryName } from '../ts/index.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CHECK = process.argv.includes('--check')
const SKIP_NATIVE = process.argv.includes('--skip-native')
const targetIdx = process.argv.indexOf('--target')
const TARGET = targetIdx === -1 ? undefined : process.argv[targetIdx + 1]
if (targetIdx !== -1 && (!TARGET || TARGET.startsWith('-'))) {
  console.error('--target requires a Rust target triple')
  process.exit(1)
}

const TARGET_SUFFIX: Readonly<Record<string, string>> = {
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-apple-darwin': 'darwin-x64',
  'x86_64-pc-windows-msvc': 'win32-x64',
  'aarch64-pc-windows-msvc': 'win32-arm64',
  'x86_64-unknown-linux-gnu': 'linux-x64-gnu',
  'aarch64-unknown-linux-gnu': 'linux-arm64-gnu',
  'x86_64-unknown-linux-musl': 'linux-x64-musl',
  'aarch64-unknown-linux-musl': 'linux-arm64-musl',
}

function dylibName(target?: string): string {
  if (target ? target.includes('apple-darwin') : process.platform === 'darwin') return 'libtokei_napi.dylib'
  if (target ? target.includes('windows') : process.platform === 'win32') return 'tokei_napi.dll'
  return 'libtokei_napi.so'
}

const binaryName = TARGET === undefined
  ? nativeBinaryName()
  : (TARGET_SUFFIX[TARGET] ? `tokei-napi.${TARGET_SUFFIX[TARGET]}.node` : undefined)
if (binaryName === undefined) {
  console.error(`unsupported --target: ${TARGET}`)
  process.exit(1)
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
const nativeOut = resolve(nativeDir, binaryName)
const cargoOut = TARGET !== undefined
  ? resolve(ROOT, 'target', TARGET, 'release', dylibName(TARGET))
  : resolve(ROOT, 'target', 'release', dylibName())
const rustSources = [
  resolve(ROOT, '.cargo'),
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
  if (!SKIP_NATIVE) {
    if (!existsSync(nativeOut) || statSync(nativeOut).mtimeMs < newestMtime(rustSources)) {
      console.error(`${nativeOut} is missing or stale; run \`npm run build\`.`)
      stale = true
    } else {
      console.log(`native addon is up to date (${nativeOut}).`)
    }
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

if (!SKIP_NATIVE) {
  const needCargo = !existsSync(nativeOut) || statSync(nativeOut).mtimeMs < newestMtime(rustSources)
  if (needCargo) {
    const cargoArgs = ['build', '--release', '--manifest-path', resolve(ROOT, 'Cargo.toml')]
    if (TARGET !== undefined) cargoArgs.push('--target', TARGET)
    const isDarwinTarget = TARGET ? TARGET.includes('apple-darwin') : process.platform === 'darwin'
    const cargoEnv = isDarwinTarget
      ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET || '11.0' }
      : process.env
    const cargo = spawnSync('cargo', cargoArgs, { cwd: ROOT, env: cargoEnv, stdio: 'inherit' })
    if (cargo.error !== undefined) throw cargo.error
    if (cargo.status !== 0) process.exit(cargo.status ?? 1)
    if (!existsSync(cargoOut)) {
      console.error(`expected compiled library at ${cargoOut}`)
      process.exit(1)
    }
    mkdirSync(nativeDir, { recursive: true })
    copyFileSync(cargoOut, nativeOut)
    if (process.platform === 'darwin' && isDarwinTarget) {
      const sign = spawnSync('codesign', ['--force', '--sign', '-', nativeOut], { stdio: 'inherit' })
      if (sign.error !== undefined) throw sign.error
      if (sign.status !== 0) process.exit(sign.status ?? 1)
    }
    console.log(`wrote ${nativeOut}`)
  } else {
    console.log(`native addon is already fresh (${nativeOut})`)
  }
}

const tscEntry = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const tsc = spawnSync(process.execPath, [tscEntry, '-p', resolve(ROOT, 'tsconfig.build.json')], {
  cwd: ROOT,
  stdio: 'inherit',
})
if (tsc.error !== undefined) throw tsc.error
if (tsc.status !== 0) process.exit(tsc.status ?? 1)
console.log('wrote dist/index.js and dist/index.d.ts')
