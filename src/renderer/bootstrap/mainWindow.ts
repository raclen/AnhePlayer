/**
 * 主窗口 Renderer 初始化
 *
 * 按依赖顺序 setup 所有主窗口需要的 infra 模块。
 *
 * 初始化顺序:
 *   1. appConfig（最先，其他模块可能依赖配置）
 *   2. 并行: i18n + themepack + requestForwarder + pluginManager
 *   3. shortCut（依赖 appConfig + appSync）
 */
import './global.scss';

import appConfig from '@infra/appConfig/renderer';
import i18n from '@infra/i18n/renderer';
import themePack from '@infra/themepack/renderer';
import requestForwarder from '@infra/requestForwarder/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import shortCut from '@infra/shortCut/renderer';
import appSync from '@infra/appSync/renderer/main';
import musicSheet from '@infra/musicSheet/renderer';
import mediaMeta from '@infra/mediaMeta/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import localMusic from '@infra/localMusic/renderer';
import { RADIO_BROWSER_PLATFORM } from '@common/radioBrowser';
import { loadRadioFavorites } from '@infra/radio/favorites';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { runPostBootstrapTasks } from './postBootstrap';
import { setupCommandHandlers } from '@renderer/mainWindow/core/commandHandlers';
import { setupDesktopLyricController } from '@renderer/mainWindow/core/desktopLyricController';
import { setupTrayPlayback } from '@renderer/mainWindow/core/trayPlayback';
import { setupWindowChrome } from '@renderer/mainWindow/core/windowChrome';
import { syncKV } from '@renderer/common/kvStore';
import { setupAppearance } from '@renderer/common/appearance';
import { logPlayback } from '@renderer/mainWindow/core/trackPlayer/diagnostics';

// TODO(v1.1.0): Remove this function and its call in bootstrapMainWindow
function migrateLegacyKVKeys(): void {
    const legacy = localStorage.getItem('currentMusic');
    if (legacy === null) return;

    if (syncKV.get('player.currentMusic') === null) {
        try {
            syncKV.set('player.currentMusic', JSON.parse(legacy));
        } catch {
            // 旧数据格式异常，丢弃
        }
    }

    localStorage.removeItem('currentMusic');
}

export default async function bootstrapMainWindow(): Promise<void> {
    // Phase 0: 窗口外观状态（最大化 / 全屏时关闭圆角），越早订阅越好
    setupWindowChrome();

    // Phase 1: appConfig 必须最先初始化
    await appConfig.setup();

    // Phase 1.2: 外观降级开关（减少模糊），越早应用越好，避免首帧闪一次模糊
    setupAppearance({ appConfig });

    // Phase 1.5: 旧版 localStorage key 迁移（同步，须在 trackPlayer.setup 之前）
    // TODO(v1.1.0): Remove this call
    migrateLegacyKVKeys();

    // Phase 2: 无相互依赖的模块并行初始化
    await Promise.all([
        i18n.setup(),
        themePack.setup(),
        requestForwarder.setup(),
        pluginManager.setup(),
        musicSheet.setup(),
        mediaMeta.setup(),
        downloadManager.setup(),
        localMusic.setup(),
    ]);

    // Phase 3: 依赖 appConfig + appSync 的模块
    shortCut.setup({
        appConfig,
        appSync,
    });

    // Phase 3.5: 桌面歌词窗口控制器（只依赖 appConfig + systemUtil，越早越好）
    setupDesktopLyricController();

    // Phase 4: trackPlayer 依赖 pluginManager + musicSheet（恢复状态时需要获取音源）
    await trackPlayer.setup();

    // Phase 4.5: 托盘播放控制只读 trackPlayer 状态，复用既有 appSync 指令。
    setupTrayPlayback();

    // Phase 5: 非播放器相关的 command handler
    setupCommandHandlers();
    logPlayback('desktop-ready');

    // Phase 6: 后台迁移旧电台收藏与检查更新，不阻塞 UI。
    void loadRadioFavorites(RADIO_BROWSER_PLATFORM);
    runPostBootstrapTasks();
}
