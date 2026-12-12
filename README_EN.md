> [!WARNING]
> **This repository has been archived and no longer accepts issues or pull requests.** Desktop development has moved to the new main repository [raclen/AnhePlayer-Desktop](https://github.com/raclen/AnhePlayer-Desktop). Please go there to report issues, submit pull requests, and get the latest releases. This repository is kept read-only for historical reference.

<div align="center">

<img src="./res/logo.svg" width="96" height="96" alt="AnhePlayer logo" />

# AnhePlayer

A Windows music player for your local library, LX Music playlists, online music sources and radio stations.

English | [简体中文](./README.md) | [Android app](https://github.com/raclen/AnhePlayer-Mobile)

[![License](https://img.shields.io/github/license/raclen/AnhePlayer?style=flat&color=blue)](./LICENSE)
[![Version](https://img.shields.io/github/package-json/v/raclen/AnhePlayer?style=flat&color=orange)](./package.json)
[![Release](https://img.shields.io/github/v/release/raclen/AnhePlayer?style=flat&color=green)](https://anhe-player.loc.cc)
[![Downloads](https://img.shields.io/github/downloads/raclen/AnhePlayer/total?style=flat&color=brightgreen)](https://anhe-player.loc.cc)
[![Stars](https://img.shields.io/github/stars/raclen/AnhePlayer?style=flat&color=yellow)](https://github.com/raclen/AnhePlayer/stargazers)

</div>

## Overview

Play music from your PC with its embedded artwork and lyrics. Playlists and listening history are stored locally; backups can be saved to a file or to your own WebDAV server.

The desktop app uses **Tauri v2 and Rust**. LX source scripts run in a Web Worker sandbox. The interface is in Simplified Chinese; menu labels below include the text you will see in the app.

<img width="1022" height="692" alt="AnhePlayer desktop interface" src="https://img.meituan.net/content/1a7c6bc9cfc1c3f7dfa9a95d2a194cf0337799.png" />

## Download

Download the **Windows 10 / 11 (x64)** installer from the [official website](https://anhe-player.loc.cc). Choose either the `.exe` or the `.msi`; both install the same player. The current release does not include a portable ZIP.

Already installed? Open **Settings → About → Check for updates** (设置 → 关于 → 检查更新). The app verifies the downloaded update's signature before you choose to install and restart.

## Features

| Feature                | What you can do                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library and lyrics     | Scan folders and browse by song, artist, album or directory. Read embedded artwork and lyrics, search for lyrics, adjust their timing or show them in a separate desktop window.                                                                                                                                                                              |
| Online discovery       | Enable a source to search the platforms it supports: Kugou, NetEase, QQ Music, Kuwo, Migu or Qishui. Qishui song searches support pagination. Kugou, NetEase and QQ Music also have charts and popular playlists. Sign in to NetEase for daily picks, Private Radar and Personal FM.                                                                          |
| Playlists              | Create, rename, favorite and search playlists. Import an LX playlist file or a playlist link from a supported platform.                                                                                                                                                                                                                                       |
| Playback and downloads | Queue a track to play next, shuffle or repeat, change speed or select an output device. After 15 seconds with no progress, the player follows your setting: try another source, skip or pause. On switching sources it tries to resume where playback stopped. Set the download directory, quality, number of simultaneous downloads and file naming pattern. |
| Radio                  | Explore stations on a globe or in the nebula view, or search by name. Search returns up to 40 stations per page; use **加载更多电台** to see more. Save favorites, revisit listening history or filter by region, language and bitrate.                                                                                                                       |
| Startup and appearance | In **设置 → 定制 → 启动页**, choose Favorites (default), Local Music, Recently Played, Charts, Popular Playlists, NetEase Recommendations or Radio. The choice applies on the next launch, not when restoring from the tray. You can also change themes, rename the sidebar or hide the NetEase and Radio entries.                                            |
| Backup and migration   | Back up to a local file or WebDAV, restore from a backup or import data from an older version.                                                                                                                                                                                                                                                                |

## Import a playlist

You don't need a source script or a platform account to import an LX playlist file. To play the online tracks afterwards, enable a source that supports their platforms.

1. In LX Music, export a **playlist**, not settings or a full backup. In AnhePlayer, click **导入歌单** next to **创建的歌单** in the sidebar and select **洛雪歌单文件（.lxmc / .json）**.
2. Open the file. If it contains several playlists, choose one. Supported online tracks keep their order and original platforms; duplicate, invalid or unsupported entries are skipped.
3. Add the tracks to an existing playlist or create one using the exported name. This imports track information, not audio files. If you have a share link instead, select its platform from the same import menu.

## Sources and troubleshooting

- **Install or switch sources:** Open **插件管理 → 安装插件** and select a local LX `.js` file or an HTTP(S) link to one. You can keep several source packs installed. Turning on a pack's switch makes it active and turns the others off; no reinstall is needed.
- **A song appears but will not play:** The app does not bundle a song playback source. A catalog result does not guarantee a stream or a particular audio quality. In the plugin manager, click **检测** to check each platform; hover over a platform badge to see why a check failed.
- **Playback stops:** Open **设置 → 关于 → 日志与错误排查** to inspect, copy or export logs for playback, buffering, source changes and network errors. Logs stay on your PC unless you share them.
- **Network proxy:** The app connects directly by default and does not inherit the Windows proxy. To use an HTTP proxy, configure it under **设置 → 网络** and restart for web requests to use it. Optional credentials are supported; the app does not change system settings.

## Theme Packs

AnhePlayer includes light and pure black themes. You can also install a theme pack from the theme marketplace.

A theme pack can be a folder or a `.mftheme` archive:

```text
my-theme/
├── config.json
├── index.css
├── preview.png
└── iframes/
    └── app.html
```

Example `config.json`:

```jsonc
{
    "name": "Theme name",
    "preview": "#000000",
    "description": "Theme description",
    "author": "Author",
    "authorUrl": "https://example.com",
    "version": "1.0.0",
    "srcUrl": "https://example.com/theme.mftheme",
    "thumb": "@/thumb.png",
    "blurHash": "LEHV6nWB2yk8pyo...",
    "iframe": {
        "app": "@/iframes/app.html",
    },
}
```

Use `@/` to reference the theme pack root directory. For the full list of supported theme variables, see the built-in light theme:

[`res/builtin-themes/light/index.css`](./res/builtin-themes/light/index.css)

Curated themes currently available in the marketplace:

- `柔雾白昼`: Figma-inspired light theme
- `极夜流光`: Figma-inspired dark theme
- `Silk Motion`: more Apple Music-like
- `Pulse Grid`: more Linear / Raycast-like
- `Hype Wave`: more trend-driven music product styling

## Development

### Requirements

| Dependency | Version | Note                                                                                                                   |
| ---------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| Node.js    | 22      | Frontend & build runtime                                                                                               |
| pnpm       | 9+      | Package manager                                                                                                        |
| Rust       | stable  | Required for Tauri development and builds; on Windows, install Visual Studio C++ Build Tools and the WebView2 Runtime. |

> For comprehensive architecture design and migration details, please refer to the [Tauri Migration & Architecture Guide](./TAURI_MIGRATION_GUIDE.md).

### Quick Start

```bash
git clone https://github.com/raclen/AnhePlayer.git
cd AnhePlayer
pnpm install

# Start the Tauri v2 development environment
pnpm tauri:dev

```

### Commands

| Command            | Description                                      |
| ------------------ | ------------------------------------------------ |
| `pnpm tauri:dev`   | **Start Tauri v2 dev mode** (Vite + Rust core)   |
| `pnpm tauri:build` | **Build Tauri v2 lightweight package** (MSI/EXE) |
| `pnpm run lint`    | Run lint checks                                  |
| `pnpm run format`  | Format code                                      |

## Release

GitHub Actions builds Windows desktop installers:

- [`Tauri Build & Release`](./.github/workflows/tauri-build.yml): builds Windows (x86_64) installers and uploads to Releases

## Contributing

Issues and pull requests are welcome. Please read the [Contributing Guide](./CONTRIBUTING.md) before starting development.

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=raclen/AnhePlayer&type=Date)](https://star-history.com/#raclen/AnhePlayer&Date)

## License

This project is open-sourced under the [AGPL-3.0-only](./LICENSE) license. Please comply with the license when using, modifying, distributing, or republishing this project.
