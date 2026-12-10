// ============================================================================
// windowChrome — 主窗口外观状态同步
// ============================================================================
//
// 主窗口是透明窗口 + CSS 圆角（见 global.scss / App.scss）。
// 最大化 / 全屏时窗口铺满屏幕，圆角会在屏幕四角漏出桌面，因此监听 Rust 侧
// 在窗口尺寸变化时广播的 `main-window-chrome` 事件，把状态写到
// `html.is-maximized`，由样式层把 `--window-radius` 归零。

import { tauriListen } from '@infra/tauriBridge/ipc';

interface MainWindowChromePayload {
    maximized?: boolean;
    fullscreen?: boolean;
}

/** 订阅主窗口最大化 / 全屏状态，驱动 `html.is-maximized` */
export function setupWindowChrome(): void {
    tauriListen<MainWindowChromePayload>('main-window-chrome', (payload) => {
        const isMaximized = Boolean(payload?.maximized || payload?.fullscreen);
        document.documentElement.classList.toggle('is-maximized', isMaximized);
    }).catch((err) => {
        console.error('[windowChrome] 订阅窗口状态失败:', err);
    });
}
