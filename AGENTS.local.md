# AGENTS.local

补充 [AGENTS.md](AGENTS.md)，记录 `@miorin/tokei-napi` 的本地约定。

- 产品设计入口见 [DESIGN.md](DESIGN.md)。
- 更改 Rust 源码（`Cargo.toml`、`build.rs`、`src/`）或 TS 封装（`ts/`）后运行 `npm test` 与 `npm run check`。
- 用 Node-API ABI 保持单份 `.node` 同时兼容系统 Node 22/24 与 Electron 运行时；
  验证改动时一并用 DSH Desktop Electron (`ELECTRON_RUN_AS_NODE=1`) 跑 `test/tokei-napi.test.mts`。
- 中文维护 `DESIGN.md` 与 `README.zh.md`，英文维护 `README.md`。
