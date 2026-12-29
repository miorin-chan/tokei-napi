# @miorin/tokei-napi

[English](README.md) | 中文

基于 Node-API（ABI 稳定）封装 [`tokei`](https://github.com/XAMPPRocky/tokei) v15 Rust crate，
为 Node.js 与 Electron 提供可协作取消的并行目录扫描与增量单文件解析能力。

## 接口

- `isNativeAvailable()`：检查当前平台的 `.node` 原生模块是否存在且可加载。
- `nativeBinaryName()`：macOS/Windows 返回 `tokei-napi.<platform>-<arch>.node`，
  Linux 返回 `tokei-napi.linux-<arch>-<gnu|musl>.node`。
- `scanDirectory(root, options?)`：在 Node-API 线程池组合 `ignore::WalkBuilder` 与单文件 `LanguageType::parse`，
  支持 `AbortSignal` 取消，返回扁平文件级统计与嵌入代码块 `blobs`。
- `parseFiles(root, relativePaths, options?)`：按相对路径增量重解析；缺失或不可识别文件归入 `removed`，
  拒绝越界路径与仓外软链接（`ERR_PATH_OUTSIDE_ROOT`）。

## 支持平台

包内直接附带 6 份预编译 `.node` 二进制，无需安装脚本：

- macOS 11+（`darwin-arm64`、`darwin-x64`）：使用 `@rpath` install name，两架构均附带 ad-hoc 签名。
- Windows（`win32-x64`、`win32-arm64`）：静态链接 MSVC CRT（不依赖外部 `VCRUNTIME140.dll`），
  同时兼容独立 `node.exe` 与 Electron。
- Linux（`linux-x64-gnu`、`linux-arm64-gnu`）：要求 `glibc >= 2.34`。
  Linux `musl`（Alpine）暂不提供预编译产物，可通过 Cargo 从源码构建（`.cargo/config.toml` 已配置 `-crt-static`）。

## 开发

需要 Rust（1.71+）、Cargo 与 Node.js 22.18+。

```sh
pnpm install
npm test
npm run check
```

范围与验收标准见 [DESIGN.md](DESIGN.md)。
