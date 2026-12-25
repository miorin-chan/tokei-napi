# Agent Guidelines

Package-specific rules for `@miorin/tokei-napi`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, and `packages/AGENTS.md`.

- Read [DESIGN.md](DESIGN.md) before changing product behavior.
- After changing the Rust source (`Cargo.toml`, `build.rs`, `src/`) or the TypeScript wrapper (`ts/`),
  run `npm test` and `npm run check`.
- Use the Node-API ABI so that a single `.node` file works in system Node 22/24 and in Electron.
  When verifying a change, also run `test/tokei-napi.test.mts` with DSH Desktop's Electron (`ELECTRON_RUN_AS_NODE=1`).
- Maintain `DESIGN.md` and `README.zh.md` in Chinese, and `README.md` in English.
