// ============================================================================
// FullscreenPlayer — 状态管理
// ============================================================================
//
// 与 QueueDrawer 同构的 jotai atom + 命令式 API 模式：
//   atom 定义状态 → getDefaultStore().set() → 导出命令式函数 → 组件 useAtomValue 订阅
//

import { atom, getDefaultStore } from 'jotai';
import { closeQueueDrawer } from '../QueueDrawer/queueDrawerState';

// ────────────────────────────────────────────────────────────────────────────
// Atom
// ────────────────────────────────────────────────────────────────────────────

export const fullscreenPlayerOpenAtom = atom(false);

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

const store = getDefaultStore();

/** 关闭全屏播放器 */
export function closeFullscreenPlayer(): void {
    // 切换全屏视图前同步收起播放队列，避免退回主界面时抽屉残留
    closeQueueDrawer();
    store.set(fullscreenPlayerOpenAtom, false);
}

/** 打开全屏播放器 */
export function openFullscreenPlayer(): void {
    // 进入全屏视图前收起主界面已打开的播放队列，避免遮挡新打开的详情页
    closeQueueDrawer();
    store.set(fullscreenPlayerOpenAtom, true);
}
