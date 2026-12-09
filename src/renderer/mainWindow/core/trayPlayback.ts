/**
 * 主窗口 → 系统托盘播放控制状态同步。
 *
 * 托盘菜单只广播既有 appSync 指令，真正的播放/暂停、上一首、下一首
 * 仍由 trackPlayer 处理；这里只读取 trackPlayer 的 jotai atoms，把
 * 「是否有曲目 / 是否可切歌 / 是否正在播放」同步给 Rust 菜单。
 */
import { PlayerState } from '@common/constant';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { currentMusicAtom, musicQueueAtom, playerStateAtom, store } from './trackPlayer/store';

let lastSignature = '';
let syncing = false;
let pending = false;

function syncTrayPlayback(): void {
    if (syncing) {
        pending = true;
        return;
    }
    const music = store.get(currentMusicAtom);
    const queue = store.get(musicQueueAtom);
    const state = store.get(playerStateAtom);

    const hasTrack = music != null;
    const canSkip = hasTrack && queue.length > 0;
    const isPlaying = state === PlayerState.Playing || state === PlayerState.Buffering;
    const title = music ? [music.title, music.artist].filter(Boolean).join(' - ') : '';

    // 只在真正变化时跨 IPC，避免队列/进度相关的重复渲染触发无意义调用。
    const signature = JSON.stringify([hasTrack, canSkip, isPlaying, title]);
    if (signature === lastSignature) return;
    lastSignature = signature;
    syncing = true;

    void tauriInvoke('tray_sync_playback', {
        hasTrack,
        canSkip,
        isPlaying,
        title,
    })
        .catch(() => {
            // Linux 无托盘等降级场景：菜单不存在时静默忽略，下次状态变化再试。
            lastSignature = '';
        })
        .finally(() => {
            syncing = false;
            // IPC 串行，避免较早的缓冲状态覆盖较晚的暂停/播放状态。
            if (!pending) return;
            pending = false;
            syncTrayPlayback();
        });
}

/** 在 trackPlayer.setup() 之后调用；主窗口生命周期内无需注销。 */
export function setupTrayPlayback(): void {
    if (!(window as any).__TAURI_INTERNALS__) return;

    store.sub(currentMusicAtom, syncTrayPlayback);
    store.sub(musicQueueAtom, syncTrayPlayback);
    store.sub(playerStateAtom, syncTrayPlayback);

    syncTrayPlayback();
}
