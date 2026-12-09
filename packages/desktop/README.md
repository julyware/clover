# Clover Desktop

The Clover desktop app. It bundles the Clover web UI and the local server into a single native application, so no separate CLI or browser setup is needed.

[简体中文](README.zh.md)

The desktop app is distributed as installers on the project's GitHub Releases page, not as an npm package.

## Download and install

Download the installer for your platform from GitHub Releases and run it:

| Platform | Installer |
|---|---|
| Windows x64 | `.msi` / NSIS `-setup.exe` |
| macOS Apple Silicon | `.dmg` |
| macOS Intel | `.dmg` |
| Linux x64 | `.AppImage` / `.deb` / `.rpm` |

> Installers are currently unsigned. On macOS, Gatekeeper may block the app; on Windows, SmartScreen may show a warning. You may need to allow the app manually.

## What to expect

- The window is shown only after the UI has finished loading, so startup does not flash an empty or black frame.
- Window size, position and maximized state are remembered between sessions (stored in `~/.clover/desktop-window.json`). If the remembered position no longer fits your displays, the default size is used.
- Auto-update is not enabled yet. To upgrade, download the new installer from GitHub Releases and install it manually.

## Documentation

- [Clover overview](../../README.md)
- [CLI (`@julyware/clover-cli`)](../server-rust/README.md)
