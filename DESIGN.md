# `@miorin/tokei-napi` 产品设计

## 要解决的问题

Node.js 与 Electron 应用若通过外部 `tokei` CLI 统计工作区代码量，需要用户自行安装二进制、
承受进程启动与 `Total.children` 载荷翻倍开销，且取消流式扫描时会触发断管 panic。
本包基于 Node-API（ABI 稳定）直接封装 `tokei v15` Rust crate，以单份原生模块同时兼容系统 Node 22/24 与 Electron，
为交互式代码量工具提供可取消、可增量更新的文件级计量内核。

## 目标体验与边界

- **并行遍历与协作取消**：放弃不可取消的 `Languages::get_statistics`，
  组合 `ignore::WalkBuilder` 与单文件 `LanguageType::from_path` / `LanguageType::parse`，
  通过 `AbortSignal` 桥接 `Arc<AtomicBool>` 随时中止扫描。
- **扁平文件级统计**：输出每个文件的 `path`、`language`、`code`、`comments`、`blanks`、嵌入语言 `blobs`、
  `mtimeMs` 与 `sizeBytes`，不包含重复聚合树；口径汇总、目录建树与语义分面由上层决定。
- **增量重解析与越界防护**：在对话持续改写少量文件的智能体宿主场景下，全量重扫会随仓库规模线性放大；
  因此 `parseFiles` 是一等核心能力，仅按 `O(改动文件数)` 重解析受影响的相对路径，缺失或不可识别文件归入 `removed`，
  并按磁盘规范路径归一化文件名大小写（被取代的旧大小写或等价别名路径归入 `removed`，
  保证 `files` 与 `removed` 互斥）；任何绝对路径、`..` 段或指向根目录之外的软链接均以 `ERR_PATH_OUTSIDE_ROOT` 拒绝。
- **边界**：不提供 AST/复杂度指标，不内置文件监听或跨次持久化缓存，不面向纯浏览器 WASM。
- **跨平台分发**：通过 GitHub Actions 原生 Runner 矩阵预编译并单包分发 6 份 `.node`（零安装脚本即可开箱使用）：
  - macOS（`darwin-arm64`、`darwin-x64`）：目标基线 `minos 11.0`，
    `install_name` 固定为 `@rpath/tokei-napi.node`（不泄漏构建机路径），两架构均附带 ad-hoc 签名。
  - Windows（`win32-x64`、`win32-arm64`）：开启 `+crt-static` 静态链接 MSVC CRT（不依赖外部 `VCRUNTIME140.dll`），
    运行期动态查找宿主 Node-API 符号以同时兼容 `node.exe` 与 Electron；返回的根目录剥离 `\\?\` 扩展前缀。
  - Linux（`linux-x64-gnu`、`linux-arm64-gnu`）：基于 `ubuntu-24.04` 原生 Runner 构建（`glibc >= 2.34`），
    仅链接系统基础库；运行期按 `process.report` → `/usr/bin/ldd` → `/lib/ld-musl-<arch>.so.1` → `gnu` 顺序判定 libc，
    避免 NixOS 或 Distroless 等缺少 `/usr/bin/ldd` 的 glibc 环境误判为 `musl`。
    若需在 Alpine `musl` 上使用，可通过 `.cargo/config.toml` 的 `-crt-static` 配置从源码以 Cargo 构建。

## 成功标准

| 场景 | 可观察结果 |
| --- | --- |
| 常规工作区扫描 | 返回遵循 `.gitignore`/`.ignore`/`.tokeignore` 且跳过 `.git` 的文件级记录与嵌入代码块 `blobs`。 |
| 选项对照 | 关闭 `respectIgnore` 或开启 `includeHidden` 后，对应被忽略或隐藏文件纳入统计；关闭 `respectParents` 时仅遵循目标根自身及子目录忽略规则、不继承外层 `.gitignore`；`exclude` 按名称或路径前缀剔除。 |
| 协作取消 | 传入已中止或在扫描中中止的 `AbortSignal` 后，Promise 以 `AbortError` 拒绝且不返回半截结果。 |
| 增量与越界拒绝 | `parseFiles` 准确反映修改与删除，命中路径按磁盘真实大小写归一化且 `files`/`removed` 互斥（大小写不敏感文件系统下旧大小写输入归入 `removed`）；`../`、绝对路径及越界软链接均以 `ERR_PATH_OUTSIDE_ROOT` 拒绝；缺失或非目录根路径分别报 `ERR_ROOT_NOT_FOUND` / `ERR_NOT_DIRECTORY`。 |
| 双运行时加载与平台判定 | 同一份 `.node` 二进制在系统 Node 与 DSH Desktop Electron 中均通过完整测试集；Linux `gnu`/`musl` 判定在 `process.report` 缺失或无 `/usr/bin/ldd` 时正确区分 NixOS/Distroless glibc 与精简 `musl` 容器。 |
