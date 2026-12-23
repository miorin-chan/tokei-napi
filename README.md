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

## Development

Requires Rust (1.71+), Cargo, and Node.js 22.18+.

```sh
pnpm install
npm test
npm run check
```

See [DESIGN.md](DESIGN.md) for scope and acceptance criteria.
