# @miorin/tokei-napi

English | [中文](README.zh.md)

Node-API binding over the [`tokei`](https://github.com/XAMPPRocky/tokei) v15 Rust crate for fast,
cancellable workspace code-volume scans and incremental file parsing in Node.js and Electron.

## API

- `isNativeAvailable()`: checks whether the platform `.node` addon is built and loadable.
- `nativeBinaryName()`: returns `tokei-napi.<platform>-<arch>.node` on macOS/Windows,
  or `tokei-napi.linux-<arch>-<gnu|musl>.node` on Linux.
- `scanDirectory(root, options?)`: runs `ignore::WalkBuilder` + `tokei::LanguageType::parse`
  on the Node-API worker pool with `AbortSignal` cancellation, returning flat per-file stats and embedded `blobs`.
- `parseFiles(root, relativePaths, options?)`: incrementally reparses relative paths while rejecting escapes
  and symlinks outside `root` (`ERR_PATH_OUTSIDE_ROOT`).

## Supported platforms

Prebuilt `.node` binaries are bundled for 6 targets with no install scripts:

- macOS 11+ (`darwin-arm64`, `darwin-x64`): `@rpath` install name and ad-hoc signatures on both architectures.
- Windows (`win32-x64`, `win32-arm64`): statically linked MSVC CRT (no external `VCRUNTIME140.dll` required),
  compatible with standalone `node.exe` and Electron.
- Linux (`linux-x64-gnu`, `linux-arm64-gnu`): requires `glibc >= 2.34`.
  Linux `musl` (Alpine) is not prebuilt, and can be built from source with Cargo (`-crt-static` is configured
  in `.cargo/config.toml`).

## Development

Requires Rust (1.71+), Cargo, and Node.js 22.18+.

```sh
pnpm install
npm test
npm run check
```

See [DESIGN.md](DESIGN.md) for scope and acceptance criteria.
