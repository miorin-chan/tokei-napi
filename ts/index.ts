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

function detectLinuxLibc(): 'gnu' | 'musl' {
  const report = process.report?.getReport?.() as {
    readonly header?: { readonly glibcVersionRuntime?: string }
  } | undefined
  if (report?.header?.glibcVersionRuntime) return 'gnu'
  try {
    return readFileSync('/usr/bin/ldd', 'utf8').includes('musl') ? 'musl' : 'gnu'
  } catch {
    return 'musl'
  }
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
