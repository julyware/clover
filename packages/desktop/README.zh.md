# Clover 桌面应用

Clover 桌面应用，把 Web 界面与本地服务打包成一个原生应用，无需单独安装 CLI 或配置浏览器。

[English](README.md)

桌面应用以安装包形式在项目的 GitHub Releases 页面分发，不通过 npm 发布。

## 下载与安装

从 GitHub Releases 下载对应平台的安装包并运行：

| 平台 | 安装包 |
|---|---|
| Windows x64 | `.msi` / NSIS `-setup.exe` |
| macOS Apple Silicon | `.dmg` |
| macOS Intel | `.dmg` |
| Linux x64 | `.AppImage` / `.deb` / `.rpm` |

> 目前安装包未签名：macOS 可能被 Gatekeeper 拦截，Windows 可能弹出 SmartScreen 警告，需要手动允许运行。

## 使用说明

- 窗口会在界面加载完成后才显示，启动时不会出现空白或黑色闪屏。
- 窗口尺寸、位置与最大化状态会在下次启动时记住（保存在 `~/.clover/desktop-window.json`）；若记住的位置已不在当前显示器范围内，则使用默认尺寸。
- 自动更新尚未启用。升级时请从 GitHub Releases 下载新安装包手动安装。

## 文档

- [Clover 总览](../../README.zh.md)
- [命令行（`@julyware/clover-cli`）](../server-rust/README.zh.md)
