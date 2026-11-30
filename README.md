<div align="center">

<img src="./res/logo.svg" width="96" height="96" alt="AnhePlayer Logo" />

# AnhePlayer

Windows 桌面音乐播放器：管理本地曲库、导入洛雪歌单、切换音源，也可以探索在线电台。

[English](./README_EN.md) | 简体中文 | [Android 版](https://github.com/raclen/AnhePlayer-Mobile)

[![License](https://img.shields.io/github/license/raclen/AnhePlayer?style=flat&color=blue)](./LICENSE)
[![Version](https://img.shields.io/github/package-json/v/raclen/AnhePlayer?style=flat&color=orange)](./package.json)
[![Release](https://img.shields.io/github/v/release/raclen/AnhePlayer?style=flat&color=green)](https://anhe-player.loc.cc)
[![Downloads](https://img.shields.io/github/downloads/raclen/AnhePlayer/total?style=flat&color=brightgreen)](https://anhe-player.loc.cc)
[![Stars](https://img.shields.io/github/stars/raclen/AnhePlayer?style=flat&color=yellow)](https://github.com/raclen/AnhePlayer/stargazers)

</div>

## 简介

AnhePlayer 可以直接播放电脑上的音乐，读取音频文件中的封面与歌词。歌单和播放记录保存在本机，备份时可选择本地文件或自己的 WebDAV 服务。

桌面端使用 **Tauri v2 + Rust**，洛雪音源插件在 Web Worker 沙箱中运行。

<img width="1022" height="692" alt="AnhePlayer 桌面播放器界面" src="https://img.meituan.net/content/1a7c6bc9cfc1c3f7dfa9a95d2a194cf0337799.png" />

## 下载

从 [AnhePlayer 官网](https://anhe-player.loc.cc) 下载 **Windows 10 / 11（x64）** 安装包。`.exe` 和 `.msi` 是同一播放器的两种安装方式，任选其一即可；当前正式版不提供便携压缩包。

已安装的用户可在 **设置 → 关于 → 检查更新** 下载新版，签名校验通过后再选择「安装并重启」。

## 功能模块

| 模块           | 支持能力                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地曲库与歌词 | 扫描文件夹，按歌曲、歌手、专辑或目录浏览；支持内嵌封面与歌词、歌词搜索与关联、翻译、时间偏移和独立桌面歌词窗口。                                                                             |
| 在线发现       | 启用音源后，即可在搜索页查询它支持的平台：酷狗、网易云、QQ 音乐、酷我、咪咕或汽水。汽水歌曲可翻页；酷狗、网易云、QQ 音乐另有排行榜和热门歌单。登录网易云可查看私人雷达、每日推荐和私人漫游。 |
| 歌单管理       | 创建、重命名、收藏和搜索歌单；可以从洛雪歌单文件导入，也可以选择支持的平台导入歌单链接。                                                                                                     |
| 播放与下载     | 支持播放队列、下一首播放、循环与随机、倍速和输出设备选择。播放连续 15 秒无进度时，可按设置换源重试、跳过或暂停；换源会尝试从中断位置续播。下载可设置目录、音质、并发数和文件名。             |
| 在线电台       | 在地球或星云场景中探索电台，或按名称搜索；每页最多 40 个结果，点「加载更多电台」继续。可收藏电台、查看收听历史，并按地区、语言或码率筛选。                                                   |
| 启动页与外观   | 在 **设置 → 定制 → 启动页** 选择我喜欢（默认）、本地音乐、最近播放、排行榜、热门歌单、网易云推荐或电台。下次启动生效，从托盘唤回不跳页。还可更换主题、修改侧边栏名称或隐藏网易云推荐和电台。 |
| 备份与迁移     | 将数据备份到文件或 WebDAV，或从备份恢复；支持导入旧版数据。                                                                                                                                  |

## 导入歌单

导入洛雪歌单文件不需要音源或平台账号；播放其中的在线歌曲时，才需要支持对应平台的音源。

1. 在洛雪音乐中**导出歌单**（不是设置或完整备份）。在 AnhePlayer 左侧栏「创建的歌单」标题旁点击 **导入歌单**，选择「洛雪歌单文件（.lxmc / .json）」。
2. 打开文件；如果文件里有多个歌单，先选其中一个。播放器按原顺序读取支持的在线曲目并保留各自的平台，跳过重复、无效或不支持的条目。
3. 选择已有歌单，或沿用原名新建。导入的是曲目信息，不会下载音频或复制本地音乐文件。若拿到的是平台分享链接而非文件，在同一入口选择对应平台即可。

## 音源与播放排查

- **安装与切换：** 在 **插件管理 → 安装插件** 选择本地洛雪 `.js` 脚本，或粘贴指向 `.js` 的 HTTP(S) 链接。可同时保留多个音源包；打开一个音源卡片的开关就会使用它，并关闭其他音源，无需卸载重装。
- **搜得到但播不了：** 应用不内置在线歌曲的播放音源。搜索结果不等于有可用的播放地址或音质；点插件管理页的「检测」查看各平台结果，鼠标悬停在平台标签上可看失败原因。
- **播放中断：** 在 **设置 → 关于 → 日志与错误排查** 查看、复制或导出播放、缓冲、换源和网络异常记录。日志仅保存在本机，不自动上传。
- **网络代理：** 应用默认直连，不跟随 Windows 系统代理。如需代理，在 **设置 → 网络** 填写 HTTP 代理（可带用户名和密码），重启后网页请求也会生效；不会修改系统代理。

## 主题包

AnhePlayer 支持通过主题包自定义界面外观。本地内置主题包括浅色主题和纯黑主题，主题市场里还提供了多套可直接安装的策展主题。

主题包可以是一个文件夹，也可以是 `.mftheme` 压缩包：

```text
my-theme/
├── config.json
├── index.css
├── preview.png
└── iframes/
    └── app.html
```

`config.json` 示例：

```jsonc
{
    "name": "主题名称",
    "preview": "#000000",
    "description": "主题描述",
    "author": "作者",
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

路径中的 `@/` 表示主题包根目录。完整主题变量可参考内置浅色主题：

[`res/builtin-themes/light/index.css`](./res/builtin-themes/light/index.css)

主题市场当前提供的策展主题包括：

- `柔雾白昼`：Figma 风格浅色主题
- `极夜流光`：Figma 风格深色主题
- `Silk Motion`：更偏 Apple Music 风
- `Pulse Grid`：更偏 Linear / Raycast 风
- `Hype Wave`：更偏潮流音乐产品风

## 开发

### 环境要求

| 依赖    | 版本   | 说明                                                                             |
| ------- | ------ | -------------------------------------------------------------------------------- |
| Node.js | 22     | 前端与构建环境                                                                   |
| pnpm    | 9+     | 包管理器                                                                         |
| Rust    | stable | Tauri 开发与打包；Windows 还需 Visual Studio C++ Build Tools 和 WebView2 Runtime |

> 详细的 Tauri v2 架构设计与迁移细节请参考 [Tauri 迁移与开发指南](./TAURI_MIGRATION_GUIDE.md)。

### 快速开始

```bash
git clone https://github.com/raclen/AnhePlayer.git
cd AnhePlayer
pnpm install

# 启动 Tauri v2 开发环境
pnpm tauri:dev
```

### 常用命令

| 命令               | 说明                                     |
| ------------------ | ---------------------------------------- |
| `pnpm tauri:dev`   | **Tauri v2 开发模式** (Vite + Rust 核心) |
| `pnpm tauri:build` | **构建 Tauri v2 超轻量安装包** (MSI/EXE) |
| `pnpm run lint`    | 代码检查                                 |
| `pnpm run format`  | 格式化代码                               |

## 发布

项目通过 GitHub Actions 构建 Windows 桌面安装包：

- [`Tauri Build & Release`](./.github/workflows/tauri-build.yml)：自动构建 Windows (x86_64) 安装包并发布到 Releases

## 贡献

欢迎提交 Issue 和 Pull Request。开发前请先阅读 [贡献指南](./CONTRIBUTING.md)。

## Star 趋势

[![Star History Chart](https://api.star-history.com/svg?repos=raclen/AnhePlayer&type=Date)](https://star-history.com/#raclen/AnhePlayer&Date)

## 许可证

本项目基于 [AGPL-3.0-only](./LICENSE) 协议开源。请在使用、修改、分发或二次发布时遵守许可证要求。
