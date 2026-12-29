import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

/** Options controlling directory traversal and tokei counting semantics. */
export interface ScanOptions {
  readonly includeHidden?: boolean
  readonly respectIgnore?: boolean
  /** Whether ignore files in ancestor directories above `root` apply (defaults to `true`). */
  readonly respectParents?: boolean
  readonly treatDocStringsAsComments?: boolean
  readonly exclude?: readonly string[]
  readonly maxFiles?: number
}

/** Options accepted by {@link scanDirectory}, including cooperative cancellation. */
export interface ScanDirectoryOptions extends ScanOptions {
  readonly signal?: AbortSignal
}

/** Line breakdown for one embedded language block (for example fenced code inside Markdown). */
export interface EmbeddedBlobStat {
  readonly language: string
  readonly code: number
  readonly comments: number
  readonly blanks: number
}

/** Per-file lexical line statistics returned by scans and incremental parses. */
export interface FileCodeStat {
  readonly path: string
  readonly language: string
  readonly code: number
  readonly comments: number
  readonly blanks: number
  readonly blobs: readonly EmbeddedBlobStat[]
  readonly mtimeMs: number
  readonly sizeBytes: number
}

/** Result of scanning an entire workspace directory. */
export interface WorkspaceScanResult {
  readonly root: string
  readonly files: readonly FileCodeStat[]
  readonly durationMs: number
  readonly truncated: boolean
  readonly skippedUnrecognized: number
}

/** Result of incrementally reparsing known workspace-relative paths. */
export interface ParsedFileBatch {
  readonly files: readonly FileCodeStat[]
  readonly removed: readonly string[]
}

interface NativeCancellationToken {
  cancel(): void
  isCancelled(): boolean
}

interface NativeBinding {
  CancellationToken: new () => NativeCancellationToken
  scanDirectoryNative(
    root: string,
    options?: ScanOptions,
    token?: NativeCancellationToken,
  ): Promise<WorkspaceScanResult>
  parseFilesNative(
    root: string,
    relativePaths: readonly string[],
    options?: ScanOptions,
  ): Promise<ParsedFileBatch>
}

/** @internal Probe overrides for unit-testing Linux libc classification. */
export interface LinuxLibcProbes {
  readonly arch?: string
  readonly getReport?: () => unknown
  readonly readText?: (path: string) => string
  readonly fileExists?: (path: string) => boolean
}

const MUSL_DYNAMIC_LINKER_BY_ARCH: Readonly<Record<string, string>> = {
  x64: '/lib/ld-musl-x86_64.so.1',
  arm64: '/lib/ld-musl-aarch64.so.1',
  arm: '/lib/ld-musl-armhf.so.1',
  riscv64: '/lib/ld-musl-riscv64.so.1',
  s390x: '/lib/ld-musl-s390x.so.1',
  ppc64: '/lib/ld-musl-powerpc64le.so.1',
}

/** @internal Classify whether a Linux runtime uses glibc (`gnu`) or `musl`. */
export function detectLinuxLibc(probes: LinuxLibcProbes = {}): 'gnu' | 'musl' {
  const getReport = probes.getReport ?? (() => process.report?.getReport?.())
  const readText = probes.readText ?? ((path: string) => readFileSync(path, 'utf8'))
  const fileExists = probes.fileExists ?? existsSync
  const arch = probes.arch ?? process.arch

  try {
    const raw = getReport()
    const report = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
      readonly header?: { readonly glibcVersionRuntime?: unknown }
      readonly sharedObjects?: readonly unknown[]
    } | undefined
    if (typeof report?.header?.glibcVersionRuntime === 'string' && report.header.glibcVersionRuntime.length > 0) {
      return 'gnu'
    }
    if (Array.isArray(report?.sharedObjects)) {
      const objects = report.sharedObjects.filter((entry): entry is string => typeof entry === 'string')
      if (objects.some(entry => /ld-musl-|libc\.musl-/i.test(entry))) return 'musl'
      if (objects.some(entry => /libc\.so\.6|ld-linux/.test(entry))) return 'gnu'
    }
  } catch {
    // Fall through when process.report is unavailable or disabled.
  }

  try {
    const ldd = readText('/usr/bin/ldd')
    if (ldd.includes('musl')) return 'musl'
    if (/GNU (?:C Library|libc)|GLIBC|Free Software Foundation/i.test(ldd)) return 'gnu'
  } catch {
    // /usr/bin/ldd is absent on NixOS, distroless images, and minimal containers.
  }

  const muslLinker = MUSL_DYNAMIC_LINKER_BY_ARCH[arch]
  if (muslLinker !== undefined) {
    try {
      if (fileExists(muslLinker)) return 'musl'
    } catch {
      // Ignore inaccessible /lib probe.
    }
  }

  return 'gnu'
}

function platformSuffix(): string {
  const base = `${process.platform}-${process.arch}`
  return process.platform === 'linux' ? `${base}-${detectLinuxLibc()}` : base
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BINARY_NAME = `tokei-napi.${platformSuffix()}.node`
const BINARY_PATH = resolve(PACKAGE_ROOT, 'native', BINARY_NAME)

let cachedBinding: NativeBinding | undefined
let cachedLoadError: Error | undefined

function loadBinding(): NativeBinding {
  if (cachedBinding !== undefined) return cachedBinding
  if (cachedLoadError !== undefined) throw cachedLoadError
  try {
    const loaded = require(BINARY_PATH) as NativeBinding
    cachedBinding = loaded
    return loaded
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    cachedLoadError = new Error(`ERR_NATIVE_UNAVAILABLE: failed to load ${BINARY_NAME}: ${reason}`)
    throw cachedLoadError
  }
}

function makeAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function isCancellationError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('ERR_ABORTED')
}

function stripSignal(options: ScanDirectoryOptions | undefined): ScanOptions | undefined {
  if (options === undefined) return undefined
  const { signal: _signal, exclude, ...rest } = options
  return {
    ...rest,
    ...(exclude !== undefined ? { exclude: [...exclude] } : {}),
  }
}

/** Return the expected native addon filename for the current platform and architecture. */
export function nativeBinaryName(): string {
  return BINARY_NAME
}

/** Check whether the compiled native addon binary for this platform is present and loadable. */
export function isNativeAvailable(): boolean {
  if (!existsSync(BINARY_PATH)) return false
  try {
    loadBinding()
    return true
  } catch {
    return false
  }
}

/**
 * Scan a directory on the native Node-API worker pool with cooperative cancellation.
 * Throws `AbortError` when `options.signal` is aborted before or during traversal.
 */
export async function scanDirectory(
  root: string,
  options?: ScanDirectoryOptions,
): Promise<WorkspaceScanResult> {
  const binding = loadBinding()
  const signal = options?.signal
  if (signal?.aborted) throw makeAbortError()

  const token = new binding.CancellationToken()
  const onAbort = () => {
    token.cancel()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await binding.scanDirectoryNative(root, stripSignal(options), token)
    if (signal?.aborted) throw makeAbortError()
    return result
  } catch (error) {
    if (signal?.aborted || isCancellationError(error)) {
      throw makeAbortError()
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Incrementally reparse known workspace-relative paths.
 * Paths escaping `root` (including symlinks targeting outside `root`) are rejected with `ERR_PATH_OUTSIDE_ROOT`.
 */
export async function parseFiles(
  root: string,
  relativePaths: readonly string[],
  options?: ScanOptions,
): Promise<ParsedFileBatch> {
  const binding = loadBinding()
  return binding.parseFilesNative(root, [...relativePaths], options)
}
