import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { detectLinuxLibc, isNativeAvailable, nativeBinaryName, parseFiles, scanDirectory } from '../dist/index.js'

function tempDir(t: TestContext): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'tokei-napi-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedFixture(root: string): void {
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'ignored-dir'), { recursive: true })
  mkdirSync(join(root, '.hidden-dir'), { recursive: true })
  mkdirSync(join(root, 'vendor'), { recursive: true })

  writeFileSync(join(root, '.gitignore'), 'ignored-dir/\n')
  writeFileSync(join(root, '.git', 'internal.ts'), 'export const neverCounted = 1\n')
  writeFileSync(join(root, 'ignored-dir', 'skip.ts'), 'export const ignored = 1\n')
  writeFileSync(join(root, '.hidden-dir', 'secret.ts'), 'export const hidden = 1\n')
  writeFileSync(join(root, 'vendor', 'lib.js'), 'export const vendored = 1\n')

  writeFileSync(
    join(root, 'src', 'index.ts'),
    '// header comment\nexport function add(a: number, b: number) {\n  return a + b\n}\n\n',
  )
  writeFileSync(
    join(root, 'README.md'),
    '# Fixture\n\n```json\n{\n  "ok": true\n}\n```\n',
  )
  writeFileSync(join(root, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02]))
}

test('native addon is loadable for current platform and arch', () => {
  const prefix = `tokei-napi.${process.platform}-${process.arch}`
  assert.ok(
    process.platform === 'linux'
      ? nativeBinaryName() === `${prefix}-gnu.node` || nativeBinaryName() === `${prefix}-musl.node`
      : nativeBinaryName() === `${prefix}.node`,
  )
  assert.equal(isNativeAvailable(), true)
})

test('detectLinuxLibc classifies glibc, musl, NixOS/distroless, and minimal musl environments', () => {
  const enoent = () => {
    const err = new Error('ENOENT') as NodeJS.ErrnoException
    err.code = 'ENOENT'
    throw err
  }

  assert.equal(
    detectLinuxLibc({
      getReport: () => ({ header: { glibcVersionRuntime: '2.39' } }),
      readText: enoent,
      fileExists: () => false,
    }),
    'gnu',
  )
  assert.equal(
    detectLinuxLibc({
      getReport: () => JSON.stringify({ header: { glibcVersionRuntime: '2.28' } }),
      readText: enoent,
      fileExists: () => false,
    }),
    'gnu',
  )
  assert.equal(
    detectLinuxLibc({
      getReport: () => ({ sharedObjects: ['/lib/ld-musl-x86_64.so.1'] }),
      readText: enoent,
      fileExists: () => false,
    }),
    'musl',
  )
  assert.equal(
    detectLinuxLibc({
      getReport: () => ({ sharedObjects: ['/nix/store/abc-glibc-2.40/lib/libc.so.6'] }),
      readText: enoent,
      fileExists: () => false,
    }),
    'gnu',
  )
  assert.equal(
    detectLinuxLibc({
      getReport: () => { throw new Error('disabled') },
      readText: () => 'musl libc (x86_64)',
      fileExists: () => false,
    }),
    'musl',
  )
  assert.equal(
    detectLinuxLibc({
      getReport: () => { throw new Error('disabled') },
      readText: () => 'ldd (GNU libc) 2.28',
      fileExists: () => true,
    }),
    'gnu',
  )
  // NixOS / distroless without /usr/bin/ldd or /lib/ld-musl-*.so.1 defaults to gnu.
  assert.equal(
    detectLinuxLibc({
      arch: 'x64',
      getReport: () => undefined,
      readText: enoent,
      fileExists: () => false,
    }),
    'gnu',
  )
  // Minimal musl container without /usr/bin/ldd falls back to /lib/ld-musl-<arch>.so.1.
  assert.equal(
    detectLinuxLibc({
      arch: 'arm64',
      getReport: () => undefined,
      readText: enoent,
      fileExists: path => path === '/lib/ld-musl-aarch64.so.1',
    }),
    'musl',
  )
})

test('scanDirectory counts languages, blobs, respects ignore/hidden/exclude rules', async (t) => {
  const root = tempDir(t)
  seedFixture(root)

  const defaultRes = await scanDirectory(root, { exclude: ['vendor'] })
  assert.equal(defaultRes.root, root)
  assert.equal(defaultRes.truncated, false)
  assert.ok(defaultRes.durationMs >= 0)
  const paths = defaultRes.files.map(f => f.path)
  assert.deepEqual(paths, ['README.md', 'src/index.ts'])

  const tsFile = defaultRes.files.find(f => f.path === 'src/index.ts')!
  assert.equal(tsFile.language, 'TypeScript')
  assert.equal(tsFile.code, 3)
  assert.equal(tsFile.comments, 1)
  assert.equal(tsFile.blanks, 1)
  assert.ok(tsFile.mtimeMs > 0)
  assert.ok(tsFile.sizeBytes > 0)

  const mdFile = defaultRes.files.find(f => f.path === 'README.md')!
  assert.equal(mdFile.language, 'Markdown')
  assert.deepEqual(
    mdFile.blobs.map(b => ({ language: b.language, code: b.code })),
    [{ language: 'JSON', code: 3 }],
  )

  const withHiddenAndIgnored = await scanDirectory(root, {
    includeHidden: true,
    respectIgnore: false,
    exclude: ['vendor'],
  })
  const allPaths = withHiddenAndIgnored.files.map(f => f.path)
  assert.ok(allPaths.includes('ignored-dir/skip.ts'))
  assert.ok(allPaths.includes('.hidden-dir/secret.ts'))
  assert.ok(!allPaths.includes('.git/internal.ts'))
  assert.ok(!allPaths.includes('vendor/lib.js'))

  const prefixExcluded = await scanDirectory(root, {
    respectIgnore: false,
    exclude: ['src/index.ts'],
  })
  assert.ok(!prefixExcluded.files.some(f => f.path === 'src/index.ts'))
  assert.ok(prefixExcluded.files.some(f => f.path === 'vendor/lib.js'))
})

test('scanDirectory respectParents: false isolates nested Git and Jujutsu repos from parent ignore files', async (t) => {
  const outer = tempDir(t)
  mkdirSync(join(outer, '.git'), { recursive: true })
  writeFileSync(join(outer, '.gitignore'), 'nested/**\n')
  writeFileSync(join(outer, '.ignore'), '*.js\n')
  writeFileSync(join(outer, '.tokeignore'), '*.rb\n')

  for (const [name, marker] of [['git-sub', '.git'], ['jj-sub', '.jj']] as const) {
    const sub = join(outer, 'nested', name)
    mkdirSync(join(sub, marker), { recursive: true })
    mkdirSync(join(sub, 'src'), { recursive: true })
    writeFileSync(join(sub, '.gitignore'), 'generated.ts\n')
    writeFileSync(join(sub, 'src', 'app.ts'), 'export const ok = 1\n')
    writeFileSync(join(sub, 'src', 'helper.js'), 'export const helper = 2\n')
    writeFileSync(join(sub, 'src', 'script.rb'), 'puts 3\n')
    writeFileSync(join(sub, 'generated.ts'), 'export const gen = 4\n')

    const inherited = await scanDirectory(sub, { respectIgnore: true })
    assert.deepEqual(inherited.files.map(f => f.path), ['src/app.ts'])

    const isolated = await scanDirectory(sub, { respectIgnore: true, respectParents: false })
    assert.deepEqual(isolated.files.map(f => f.path), ['src/app.ts', 'src/helper.js', 'src/script.rb'])
  }
})

test('scanDirectory rejects missing or non-directory roots and respects maxFiles', async (t) => {
  const root = tempDir(t)
  const missing = join(root, 'does-not-exist')
  await assert.rejects(() => scanDirectory(missing), /ERR_ROOT_NOT_FOUND/)

  const filePath = join(root, 'single.ts')
  writeFileSync(filePath, 'export const x = 1\n')
  await assert.rejects(() => scanDirectory(filePath), /ERR_NOT_DIRECTORY/)

  mkdirSync(join(root, 'many'))
  for (let i = 0; i < 6; i += 1) {
    writeFileSync(join(root, 'many', `f${i}.ts`), `export const n${i} = ${i}\n`)
  }
  const capped = await scanDirectory(join(root, 'many'), { maxFiles: 2 })
  assert.equal(capped.truncated, true)
  assert.ok(capped.files.length <= 2)
})

test('scanDirectory honours pre-aborted and in-flight AbortSignal cancellation', async (t) => {
  const root = tempDir(t)
  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(
    () => scanDirectory(root, { signal: preAborted.signal }),
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  )

  for (let i = 0; i < 400; i += 1) {
    writeFileSync(join(root, `m${i}.ts`), `export const v${i} = ${i}\n`)
  }
  const controller = new AbortController()
  const pending = scanDirectory(root, { signal: controller.signal })
  controller.abort()
  await assert.rejects(
    () => pending,
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  )
})

test('parseFiles updates changed files, marks deletions removed, and rejects escapes', async (t) => {
  const root = tempDir(t)
  const outside = tempDir(t)
  seedFixture(root)
  const outsideFile = join(outside, 'secret.ts')
  writeFileSync(outsideFile, 'export const secret = 42\n')
  const escapeLink = join(root, 'escape-link.ts')
  let symlinkCreated = false
  try {
    symlinkSync(outsideFile, escapeLink)
    symlinkCreated = true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw err
  }

  writeFileSync(join(root, 'src', 'index.ts'), 'export const a = 1\nexport const b = 2\n')
  writeFileSync(join(root, 'src', 'added.ts'), 'export const c = 3\n')
  unlinkSync(join(root, 'vendor', 'lib.js'))

  const batch = await parseFiles(root, ['src/index.ts', 'src/added.ts', 'vendor/lib.js', 'blob.unknownext'])
  assert.deepEqual(
    batch.files.map(f => ({ path: f.path, code: f.code })).sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: 'src/added.ts', code: 1 },
      { path: 'src/index.ts', code: 2 },
    ],
  )
  assert.deepEqual([...batch.removed].sort(), ['blob.unknownext', 'vendor/lib.js'])

  const normalizedBatch = await parseFiles(root, ['src\\index.ts', 'src/index.ts', './src/index.ts'])
  assert.deepEqual(normalizedBatch.files.map(f => f.path), ['src/index.ts'])
  assert.deepEqual(normalizedBatch.removed, [])

  const caseInsensitiveFs = existsSync(join(root, 'SRC', 'index.ts'))
  const casedBatch = await parseFiles(root, ['SRC/index.ts'])
  if (caseInsensitiveFs) {
    assert.deepEqual(casedBatch.files.map(f => f.path), ['src/index.ts'])
    assert.deepEqual(casedBatch.removed, ['SRC/index.ts'])
  } else {
    assert.deepEqual(casedBatch.files, [])
    assert.deepEqual(casedBatch.removed, ['SRC/index.ts'])
  }

  await assert.rejects(() => parseFiles(root, ['../outside.ts']), /ERR_PATH_OUTSIDE_ROOT/)
  await assert.rejects(() => parseFiles(root, ['/etc/passwd']), /ERR_PATH_OUTSIDE_ROOT/)
  if (symlinkCreated) {
    await assert.rejects(() => parseFiles(root, ['escape-link.ts']), /ERR_PATH_OUTSIDE_ROOT/)
  }
  await assert.rejects(() => parseFiles(root, ['']), /ERR_PATH_OUTSIDE_ROOT/)
})
