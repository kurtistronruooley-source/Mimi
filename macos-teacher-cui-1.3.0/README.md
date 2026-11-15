# Teacher Cui 1.3.0 macOS 构建目录

此目录用于生成与 Windows 安装包隔离的 macOS 版本。源码仍以仓库根目录为唯一来源，不复制一份运行时代码。

## 目标

- macOS 13.0 或更高版本
- Apple Silicon：`aarch64-apple-darwin`
- Intel Mac：`x86_64-apple-darwin`
- 产物：`.app` 和 `.dmg`
- 版本：1.3.0
- 输出目录：本目录下的 `target/release/bundle/`

## 在 Mac 上构建

在仓库根目录执行：

```bash
./macos-teacher-cui-1.3.0/package.sh
```

本地构建需要 Xcode Command Line Tools、Rust、Node.js 22，以及稳定的 macOS 签名身份。脚本不会替换 `/Applications` 中已有程序，也不会自动安装或启动应用。

仓库还提供了手动 GitHub Actions 工作流 `Teacher Cui macOS 1.3.0`，可在没有本地 Mac 的情况下使用 GitHub 的 macOS runner 生成 Intel 和 Apple Silicon 两个未签名产物。工作流只上传构建产物，不读取或配置翻译 Key；首次打开未签名包可能需要右键选择“打开”。

首次运行时 macOS 可能要求屏幕录制、麦克风或辅助功能权限；系统声音和麦克风仍按应用内选择分别启用。

## 当前 Windows 工作区的限制

Windows 无法链接 Apple 的 AppKit、CoreAudio 和 ScreenCaptureKit 框架，因此本机只能准备构建目录，不能把 macOS `.app/.dmg` 伪装成交付物。请在 Mac 上运行脚本后，再对实际设备、权限提示和双音源采集做验收。
