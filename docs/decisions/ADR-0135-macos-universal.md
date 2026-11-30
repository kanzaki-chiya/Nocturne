# ADR-0135：macOS 通用桌面安装包

- 状态：已接受
- 日期：2026-11-30
- 前置：[ADR-0110](ADR-0110-macos-desktop.md) 第 1–3 节与第 8 节
- 修订：macOS 桌面端的目标架构、随附 Node、发布资产和更新清单、CI 冒烟，以及不做清单中的 Intel 与通用包

## 构建与发布

`pnpm release:build` 在 macOS 上调用 Tauri CLI 2.12.0 的 `tauri build --target universal-apple-darwin`。在 arm64 runner 上补装 Rust 的 `x86_64-apple-darwin` 目标。Tauri 将 bundle 写入 `target/universal-apple-darwin/release/bundle/`，其中 `dmg/Nocturne_<版本>_universal.dmg` 用于安装，`macos/Nocturne.app.tar.gz` 及相邻的 `.sig` 用于更新。发布脚本将更新包及其签名收集为 `Nocturne_<版本>_universal.app.tar.gz` 和 `Nocturne_<版本>_universal.app.tar.gz.sig`。没有更新私钥时，发布脚本归档 ad-hoc 签名后的应用并收集 dmg。[CLI 构建参数](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.0/crates/tauri-cli/src/build.rs#L35-L40) · [目标目录](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.0/crates/tauri-cli/src/interface/rust.rs#L1290-L1304) · [dmg 命名](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.0/crates/tauri-bundler/src/bundle/macos/dmg/mod.rs#L39-L61) · [更新包](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.0/crates/tauri-bundler/src/bundle/updater_bundle.rs#L48-L79) · [签名后缀](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.0/crates/tauri-cli/src/helpers/updater_signature.rs#L140-L147)

随附 Node 从同一官方版本下载 `darwin-arm64` 和 `darwin-x64`，分别校验归档的 SHA-256。`lipo -create` 将两个 `bin/node` 合成一个文件，`lipo -archs` 验证两个切片。缓存记录 Node 版本与合成文件的哈希，命中时也检查切片。[Node 官方校验和](https://nodejs.org/dist/v24.21.0/SHASUMS256.txt)

`tauri-plugin-updater` 2.13.1 根据编译时架构生成平台键，先尝试带 installer 后缀的键，再尝试 `{os}-{arch}`。签名构建生成 `darwin-universal.json`，发布流程校验版本、签名与 URL 后，将其中的 `darwin-aarch64` 和 `darwin-x86_64` 一次合并进 `latest.json`。两项共用同一个更新包 URL 和签名，清单中的 `windows-x86_64` 一并保留。[updater 键查找](https://github.com/tauri-apps/plugins-workspace/blob/updater-v2.13.1/plugins/updater/src/updater.rs#L701-L730) · [平台和架构映射](https://github.com/tauri-apps/plugins-workspace/blob/updater-v2.13.1/plugins/updater/src/updater.rs#L1497-L1524)

## 验收

两个 workflow 在 arm64 `macos-latest` 上遍历 `.app` 中的 Mach-O 文件，验证每个文件同时包含 `arm64` 和 `x86_64`。随后用同一个 `.app` 原生启动一次，再借助预装的 Rosetta 2 启动 x86_64 切片。两轮都按 PID 检查外壳与随附 Node 的实际架构和退出行为。这样同一个 job 可以验证同一份构建产物的两条路径，也避免依赖已有退役计划的 Intel runner。[GitHub runner 标签](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories) · [Intel runner 公告](https://github.com/actions/runner-images/issues/13045) · [macOS 26 arm64 镜像构建](https://github.com/actions/runner-images/blob/main/images/macos/templates/macOS-26.arm64.anka.pkr.hcl#L166-L174)

最低系统版本为 macOS 14.0。Intel Mac 需要是可升级到 macOS 14 Sonoma 的机型，具体机型以 Apple 官方兼容列表为准。[Apple macOS Sonoma 兼容列表](https://support.apple.com/en-us/105113)

两轮都在启动外壳前以对应架构运行随附 Node 的 `--version`，在 Apple 芯片上为 x86_64 冒烟预热 Rosetta，因为首次翻译可能超过外壳探测 Node 版本的 5 秒时限。每轮启动后最多等待 180 秒，在外壳的后代进程中查找随附 Node，跳过前端启动时的 `node --version` 探测。运行检查失败时，CI 输出 Rosetta 探测退出码、外壳进程树、外壳输出末尾和隔离目录内的诊断信息。
