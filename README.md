> [!WARNING]
> **本仓库已归档，不再接受 Issue 和 Pull Request。** 桌面端已迁移至新主仓库 [raclen/AnhePlayer-Desktop](https://github.com/raclen/AnhePlayer-Desktop)，请前往新仓库反馈问题、提交 PR 与获取最新版本。本仓库仅保留历史版本与记录，不再更新。

<div align="center">

<img src="./res/logo.svg" width="96" height="96" alt="AnhePlayer Logo" />

# AnhePlayer

Windows 桌面音乐播放器：管理本地曲库、导入洛雪歌单、切换音源，也可以探索在线电台。

[English](./README_EN.md) | 简体中文 | [Android 版](https://github.com/raclen/AnhePlayer-Mobile)

[![License](https://img.shields.io/github/license/raclen/AnhePlayer-Desktop?style=flat&color=blue)](./LICENSE)
[![Version](https://img.shields.io/github/package-json/v/raclen/AnhePlayer-Desktop?style=flat&color=orange)](./package.json)
[![Release](https://img.shields.io/github/v/release/raclen/AnhePlayer-Desktop?style=flat&color=green)](https://anhe-player.loc.cc)
[![Downloads](https://img.shields.io/github/downloads/raclen/AnhePlayer/total?style=flat&color=brightgreen)](https://anhe-player.loc.cc)
[![Stars](https://img.shields.io/github/stars/raclen/AnhePlayer-Desktop?style=flat&color=yellow)](https://github.com/raclen/AnhePlayer-Desktop/stargazers)

</div>

## 简介

AnhePlayer 可以直接播放电脑上的音乐，读取音频文件中的封面与歌词。歌单和播放记录保存在本机，备份时可选择本地文件或自己的 WebDAV 服务。

桌面端使用 **Tauri v2 + Rust**，洛雪音源插件在 Web Worker 沙箱中运行。

<img width="1022" height="692" alt="AnhePlayer 桌面播放器界面" src="https://img.meituan.net/content/1a7c6bc9cfc1c3f7dfa9a95d2a194cf0337799.png" />

## 下载

从 [AnhePlayer 官网](https://anhe-player.loc.cc) 下载 **Windows 10 / 11（x64）** 安装包。`.exe` 和 `.msi` 是同一播放器的两种安装方式，任选其一即可；当前正式版不提供便携压缩包。

已安装的用户可在 **设置 → 关于 → 检查更新** 下载新版，签名校验通过后再选择「安装并重启」。

### 桌面端仓库迁移

从 `v1.0.89` 过渡版起，[AnhePlayer-Desktop](https://github.com/raclen/AnhePlayer-Desktop) 成为桌面端主仓库。应用名称、用户数据标识和更新签名密钥不变。

- [原仓库的历史版本下载](https://github.com/raclen/AnhePlayer/releases) 长期保留，不删除或改名。
- 原仓库需要发布同签名的 `v1.0.89` 兼容过渡包；旧用户先从原入口升级，再由新仓库提供后续版本。不能仅把旧更新清单指向新仓库安装包。
- 新旧仓库使用同一套安装包及签名，两份 `latest.json` 分别指向各自仓库。
- [双仓库过渡版发布说明](./DESKTOP_TRANSITION_RELEASE.md) 记录发布顺序与验收门槛。这里描述的是过渡发布要求，不代表新仓库或兼容 Release 已上线。

## 功能模块

| 模块           | 支持能力                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地曲库与歌词 | 扫描文件夹，按歌曲、歌手、专辑或目录浏览；支持内嵌封面与歌词、歌词搜索与关联、翻译、时间偏移和独立桌面歌词窗口。                                                                                                                                              |
| 在线发现       | 启用音源后，即可在搜索页查询它支持的平台：酷狗、网易云、QQ 音乐、酷我、咪咕或汽水。汽水歌曲可翻页；酷狗、网易云、QQ 音乐另有不需登录的排行榜和热门歌单。                                                                                                      |
| 音乐账号       | 网易云通过官方独立窗口网页登录，显示私人雷达、每日推荐和本账号的歌单；QQ 音乐提供 QQ 扫码、微信扫码、网页登录三个官方入口，显示本账号的「猜你喜欢」以及创建或收藏的歌单。扫码未自动切换时可在官方页面手动选择。汽水账号专区暂不开放，公开搜索与播放不受影响。 |
| 歌单管理       | 创建、重命名、收藏和搜索歌单；可以从洛雪歌单文件导入，也可以选择支持的平台导入歌单链接。                                                                                                                                                                      |
| 播放与下载     | 支持播放队列、下一首播放、循环与随机、倍速和输出设备选择。播放连续 15 秒无进度时，可按设置换源重试、跳过或暂停；换源会尝试从中断位置续播。下载可设置目录、音质、并发数和文件名。                                                                              |
| 在线电台       | 在地球或星云场景中探索电台，或按名称搜索；每页最多 40 个结果，点「加载更多电台」继续。可收藏电台、查看收听历史，并按地区、语言或码率筛选。                                                                                                                    |
| 启动页与外观   | 在 **设置 → 定制 → 启动页** 选择我喜欢（默认）、本地音乐、最近播放、排行榜、热门歌单、网易云推荐或电台。下次启动生效，从托盘唤回不跳页。还可更换主题和修改侧边栏名称。                                                                                        |
| 扩展功能       | 在 **设置 → 扩展功能** 管理网易云推荐、QQ 音乐和电台的侧栏入口；QQ 音乐默认关闭。关闭入口不退出账号、不清除数据。汽水账号专区没有侧栏入口或设置开关，旧链接也不能进入；不影响已有公开搜索、播放与配置。                                                       |
| 备份与迁移     | 将数据备份到文件或 WebDAV，或从备份恢复；支持导入旧版数据。                                                                                                                                                                                                   |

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
git clone https://github.com/raclen/AnhePlayer-Desktop.git
cd AnhePlayer-Desktop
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

### 本地 WMA 组件与构建

桌面安装包内置本地 WMA 组件，不要求用户安装额外编解码器。打包或原生验证前，必须先构建对应目标的静态库，并设置 `ANHE_WMA_REQUIRED=1`；缺库时构建会直接失败，不允许生成缺少 WMA 支持的安装包。

| 平台                | 原生构建命令                           | 同平台冒烟验证命令                     | 构建环境                                     |
| ------------------- | -------------------------------------- | -------------------------------------- | -------------------------------------------- |
| Windows x64         | `bash native/wma/build.sh windows-x64` | `bash native/wma/smoke.sh windows-x64` | MSVC x64 开发环境 + MSYS2 **MSYS** 的 `make` |
| Linux amd64         | `bash native/wma/build.sh linux-x64`   | `bash native/wma/smoke.sh linux-x64`   | x64 C 编译器、`make`、`curl` 和 `xz`         |
| macOS Apple Silicon | `bash native/wma/build.sh macos-arm64` | `bash native/wma/smoke.sh macos-arm64` | ARM 构建机与 Xcode 命令行工具                |

Windows 先初始化 Visual Studio 的 x64 开发环境，再让 MSYS2 **MSYS** shell 继承该环境执行上述原生构建与冒烟命令。不要使用 MinGW shell，也不要让 GNU `link.exe` 覆盖 MSVC 链接器。Tauri / cargo 则回到已初始化 MSVC 环境的 PowerShell 执行：

```powershell
$env:ANHE_WMA_REQUIRED = '1'
pnpm tauri:build
```

Linux / macOS 同样先执行各自的原生构建与冒烟命令，再以 `ANHE_WMA_REQUIRED=1` 运行 Tauri / cargo；CI 已自动完成这些步骤。

## 发布

项目通过 GitHub Actions 构建桌面安装包，验证与发版严格分开：

- [`Tauri Build & Release`](./.github/workflows/tauri-build.yml)：仅在 `raclen/AnhePlayer-Desktop` 推送 `v*` 标签才构建 Windows x64、Linux amd64 与 macOS arm64 安装包及签名更新资产，校验成功后公开 Release；旧库标签不再自动构建或发版。`workflow_dispatch` 只验证 Windows 原生构建与编译并上传 artifact，跳过安装包打包，不创建 tag 或 Release。
- [`Linux & macOS Desktop Preview`](./.github/workflows/tauri-desktop-preview.yml)：可用 `workflow_dispatch` 验证 Linux / macOS 的 WMA 原生组件、预览安装包与启动冒烟，只上传 artifact，不发 Release；正式发版由上面的工作流调用，保留签名更新流程。
- [`Desktop Check`](./.github/workflows/desktop-check.yml)：`master` 推送、面向 `master` 的 Pull Request 或手动执行时，验证 Windows WMA 组件及非 UI 回归、类型检查和 Rust 编译，不打包、不签名、不发版。

三个平台的安装包都通过基础 Tauri 配置携带 `licenses/wma/LICENSE.LGPL-3.0`、`licenses/wma/LICENSE.GPL-3.0` 和 `licenses/wma/NOTICE.md`（相对于应用资源目录）。Windows 标签构建还执行以下命令，生成与二进制对应的源码归档，并作为同一 Release 的独立附件上传；它不进入 `latest.json`，不改变应用内更新流程：

```bash
bash native/wma/build.sh source wma-source/anhe-wma-source-ffmpeg-8.1.4.tar.xz
```

归档包含 FFmpeg 原始源码包、本地适配层、构建与冒烟脚本、测试及许可证；修改、重编译和重新链接方法见 [WMA 组件声明](./native/wma/NOTICE.md)。

## 贡献

欢迎提交 Issue 和 Pull Request。开发前请先阅读 [贡献指南](./CONTRIBUTING.md)。

## 原仓库 Star 历史

下图保留原仓库的历史统计，不代表新仓库继承了这些 Stars。

[![Star History Chart](https://api.star-history.com/svg?repos=raclen/AnhePlayer&type=Date)](https://star-history.com/#raclen/AnhePlayer&Date)

## 许可证

本项目基于 [AGPL-3.0-only](./LICENSE) 协议开源。请在使用、修改、分发或二次发布时遵守许可证要求。

播放页歌词接入 [Apple Music-like Lyrics（AMLL）](https://github.com/amll-dev/applemusic-like-lyrics) 的 React 组件与歌词解析库（AGPL-3.0-only），用于逐字高亮、弹簧换句、TTML 对唱及背景人声显示。支持同名本地 `.ttml`、插件返回的 TTML / YRC / QRC / 明文 KRC / 结构化歌词，以及普通 LRC 回退；逐字和对唱效果取决于歌词源提供的时间与人声标记。

「设置 → 歌词 → 歌词动效（AMLL）」默认关闭，开启后才加载播放页的 AMLL 渲染组件。关闭时继续显示普通逐行歌词，不运行逐字/弹簧动画循环；本地 TTML 仍可解析成逐行文本。开关即时生效并保存，低配设备建议保持关闭。
