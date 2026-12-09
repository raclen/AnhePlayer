/**
 * TrackPlayer — 编排层（单例，唯一对外 API）
 *
 * 协调 AudioController、PlayQueue、LyricManager 三大子模块，
 * 通过 jotai atoms 驱动 UI，通过 AppSync 同步状态到辅助窗口和 Tauri bridge。
 */
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import type { IAppState } from '@appTypes/infra/appSync';
import { PlayerState, RepeatMode, QUALITY_KEYS, LogLevel } from '@common/constant';
import { isSameMedia } from '@common/mediaKey';
import musicItemToSlim from '@common/musicItemToSlim';
import delay from '@common/delay';
import throttle from '@common/throttle';
import { isRadioMedia, isRadioPlatform, type IRadioStation } from '@common/radioBrowser';
import {
    isRadioFavorite,
    loadRadioFavorites,
    subscribeRadioFavoriteChange,
    toggleRadioFavorite,
} from '@infra/radio/favorites';
import { resolveStationStreams } from '@infra/radio/streams';
import musicSheet from '@infra/musicSheet/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import { canReuseMusicId } from '@infra/pluginManager/common/mediaUtil';
import {
    describeLxFailure,
    withLxTimeout,
    type LxMediaFailure,
} from '@infra/pluginManager/common/lxRuntime';
import { findMatchingMusicOnPlugin } from '@infra/tauriBridge/bridges/pluginManager/trackMatcher';
import appConfig from '@infra/appConfig/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import neteaseAccount from '@infra/neteaseAccount/renderer';
import { tauriInvoke, tauriListen } from '@infra/tauriBridge/ipc';
import { addToRecentlyPlayed } from '../recentlyPlayed';
import appSync from '@infra/appSync/renderer/main';
import { syncKV } from '@renderer/common/kvStore';
import { REPEAT_MODE_MAP } from '@renderer/common/repeatModeMap';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import i18n from '@infra/i18n/renderer';
import LyricParser from '@common/lyricParser';
import { type IAudioController, createAudioController } from './audioController';
import PlayQueue from './playQueue';
import LyricManager from './lyricManager';
import type { IPlayOptions, IResolvedMediaSource } from './types';
import {
    logPlayback,
    summarizeMusic,
    summarizePlaybackError,
    summarizeSource,
} from './diagnostics';
import {
    store,
    currentMusicAtom,
    playerStateAtom,
    repeatModeAtom,
    progressAtom,
    volumeAtom,
    speedAtom,
    qualityAtom,
    currentLyricAtom,
    playbackSourceAtom,
} from './store';

const TRACK_RESOLVE_BUDGET_MS = 8_000;
const PLAYBACK_START_BUDGET_MS = 12_000;
const SOURCE_RECOVERY_BUDGET_MS = 12_000;
const SOURCE_MATCH_TIMEOUT_MS = 4_000;
const SOURCE_RECOVERY_ATTEMPT_MS = 6_000;

// ─── AppSync 桥接 ───

/**
 * 订阅 store → appSync 桥接。
 * 注意：这些 subscriptions 故意不清理——主窗口生命周期 === 应用生命周期，
 * store.sub 返回的 unsub 函数不需要调用。
 */
function setupAppSyncBridge(): void {
    // 计算当前歌曲是否已收藏
    const getIsFavorite = () => {
        const music = store.get(currentMusicAtom);
        if (!music) return false;
        return isRadioMedia(music) ? isRadioFavorite(music) : musicSheet.isFavoriteMusic(music);
    };

    store.sub(currentMusicAtom, () => {
        const musicItem = store.get(currentMusicAtom);
        const platform = musicItem?.platform;
        if (isRadioPlatform(platform)) void loadRadioFavorites(platform);
        appSync.syncAppState({
            musicItem,
            isFavorite: getIsFavorite(),
        });
    });
    store.sub(playerStateAtom, () => {
        appSync.syncAppState({ playerState: store.get(playerStateAtom) });
    });
    store.sub(repeatModeAtom, () => {
        appSync.syncAppState({ repeatMode: store.get(repeatModeAtom) });
    });
    // 歌词行变化时只推送当前行；全量歌词仅在 parser 引用变化（切歌/刷新/清空）时推送一次
    let lastLyricParser: LyricParser | null | undefined;
    store.sub(currentLyricAtom, () => {
        const lyric = store.get(currentLyricAtom);
        const parser = lyric?.parser ?? null;
        const patch: Partial<IAppState> = {
            currentLrc: lyric?.currentLrc ?? null,
        };
        if (parser !== lastLyricParser) {
            lastLyricParser = parser;
            patch.fullLyric = parser ? parser.getLyricItems() : null;
        }
        appSync.syncAppState(patch);
    });

    // 收藏状态变化时同步
    musicSheet.subscribeFavoriteChange(() => {
        appSync.syncAppState({ isFavorite: getIsFavorite() });
    });
    subscribeRadioFavoriteChange(() => {
        appSync.syncAppState({ isFavorite: getIsFavorite() });
    });

    // 进度同步节流 1s——辅助窗口不需要实时精度
    const throttledProgressSync = throttle(
        (progress: { currentTime: number; duration: number }) => {
            appSync.syncAppState({ progress });
        },
        1000,
    );
    store.sub(progressAtom, () => {
        throttledProgressSync(store.get(progressAtom));
    });

    // 获取当前完整状态快照
    const getCurrentState = (): Partial<IAppState> => ({
        musicItem: store.get(currentMusicAtom),
        playerState: store.get(playerStateAtom),
        repeatMode: store.get(repeatModeAtom),
        progress: store.get(progressAtom),
        currentLrc: store.get(currentLyricAtom)?.currentLrc ?? null,
        fullLyric: store.get(currentLyricAtom)?.parser?.getLyricItems() ?? null,
        isFavorite: getIsFavorite(),
    });

    // 初始同步：store.sub 仅监听后续变化，此处补推一次当前状态
    appSync.syncAppState(getCurrentState());

    // 辅助窗口新订阅时（或启动早于本函数执行），由 provider 定向补发全量快照
    appSync.setSnapshotProvider(getCurrentState);
}

// ─── TrackPlayer ───

class TrackPlayer {
    private audioController!: IAudioController;
    private playQueue!: PlayQueue;
    private lyricManager!: LyricManager;

    // 进度持久化节流
    private lastProgressWriteTime = 0;
    private readonly PROGRESS_WRITE_INTERVAL = 10_000; // 10s

    // 连续播放错误计数
    private consecutiveErrors = 0;
    private readonly MAX_CONSECUTIVE_ERRORS = 3;
    private sourceRetryMusicKey = '';
    private sourceRetryTriedHashes = new Set<string>();
    private playbackActionId = 0; // 手动暂停/切歌使异步换源结果失效
    private playbackStartTimer: ReturnType<typeof setTimeout> | null = null;
    private playbackStartDeadlineAt = 0;

    // ─── 启动恢复 ───

    async setup(): Promise<void> {
        // 1. 创建子模块
        this.audioController = createAudioController('web-audio');
        this.playQueue = new PlayQueue();
        this.lyricManager = new LyricManager();

        // 2. 恢复持久化状态（localStorage 同步读取，首帧可用）
        const volume = syncKV.get('player.volume') ?? 1;
        const speed = syncKV.get('player.speed') ?? 1;
        const repeatMode = syncKV.get('player.repeatMode') ?? RepeatMode.Queue;
        const savedMusic = syncKV.get('player.currentMusic');
        const savedProgress = syncKV.get('player.currentProgress') ?? 0;
        const savedQuality = syncKV.get('player.currentQuality') ?? 'standard';
        const validQuality: IMusic.IQualityKey = QUALITY_KEYS.includes(savedQuality as any)
            ? (savedQuality as IMusic.IQualityKey)
            : 'standard';

        logPlayback('player-setup', {
            version: globalContext.appVersion,
            userAgent: navigator.userAgent,
            quality: validQuality,
            speed,
            repeatMode,
            playErrorPolicy: appConfig.getConfigByKey('playMusic.playError') ?? 'retry_with_source',
        });
        window.addEventListener('online', () => logPlayback('network-online'));
        window.addEventListener('offline', () => logPlayback('network-offline', {}, LogLevel.Warn));
        document.addEventListener('visibilitychange', () =>
            logPlayback('visibility-change', {
                visibility: document.visibilityState,
            }),
        );

        store.set(volumeAtom, volume);
        store.set(speedAtom, speed);
        store.set(repeatModeAtom, repeatMode);
        store.set(qualityAtom, validQuality);

        this.audioController.setVolume(volume);
        this.audioController.setSpeed(speed);

        // 3. 恢复播放队列（异步 IPC）
        await this.playQueue.setup();

        // 3.5 恢复 Shuffle 状态（纯内存导航，需在 setup 后重建）
        if (repeatMode === RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        }

        // 4. 恢复当前歌曲（仅恢复音乐，隔离电台）
        if (savedMusic && !isRadioMedia(savedMusic)) {
            store.set(currentMusicAtom, musicItemToSlim(savedMusic));

            // 音源恢复可能触发网络请求，不能阻塞主窗口首帧；失败也不影响 UI 启动。
            void this.restoreSavedMusic(savedMusic, savedProgress, validQuality);
        } else if (savedMusic && isRadioMedia(savedMusic)) {
            syncKV.remove('player.currentMusic');
            store.set(currentMusicAtom, null);
        }

        // 5. 绑定事件
        this.bindAudioEvents();
        this.bindAppSyncCommands();
        setupAppSyncBridge();
        this.bindMediaSession();

        // 6. beforeunload 兜底
        window.addEventListener('beforeunload', () => {
            syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
        });

        // 7. 恢复音频输出设备
        const device = appConfig.getConfigByKey('playMusic.audioOutputDevice');
        if (device?.deviceId) {
            this.audioController.setSinkId(device.deviceId).catch(() => {});
        }

        // 8. 监听配置变化
        appConfig.onConfigUpdated((patch) => {
            if ('playMusic.audioOutputDevice' in patch) {
                this.audioController
                    .setSinkId(patch['playMusic.audioOutputDevice']?.deviceId ?? '')
                    .catch(() => {});
            }
        });

        // 9. 监听音频输出设备断开
        navigator.mediaDevices?.addEventListener('devicechange', async () => {
            try {
                const savedDevice = appConfig.getConfigByKey('playMusic.audioOutputDevice');
                if (!savedDevice?.deviceId || savedDevice.deviceId === 'default') return;

                await delay(100);
                const devices = await navigator.mediaDevices.enumerateDevices();
                const stillExists = devices.some(
                    (d) => d.kind === 'audiooutput' && d.deviceId === savedDevice.deviceId,
                );

                if (!stillExists) {
                    this.audioController.setSinkId('').catch(() => {});

                    const behavior =
                        appConfig.getConfigByKey('playMusic.whenDeviceRemoved') ?? 'play';
                    if (behavior === 'pause') {
                        this.pause();
                    }
                }
            } catch {
                /* enumerateDevices 失败时静默忽略 */
            }
        });
    }

    // ─── 播放控制 ───

    /** 播放指定位置 */
    async playIndex(
        index: number,
        options: IPlayOptions = { restartOnSameMedia: true },
    ): Promise<void> {
        if (this.playQueue.isEmpty) return;
        const actionId = ++this.playbackActionId;

        const queue = this.playQueue.queue;
        index = ((index % queue.length) + queue.length) % queue.length;

        const targetSlim = queue[index];
        logPlayback('track-play-request', { actionId, music: summarizeMusic(targetSlim), index });

        // 相同歌曲处理
        if (this.playQueue.getCurrentIndex() === index && this.isCurrentMusic(targetSlim)) {
            if (this.audioController.hasSource) {
                if (options.restartOnSameMedia && !isRadioMedia(targetSlim)) {
                    this.audioController.seekTo(0);
                }
                this.audioController.play();
                return;
            }
        }

        // 切歌
        this.playQueue.setCurrentIndex(index);
        store.set(currentMusicAtom, targetSlim);
        this.audioController.prepareTrack(targetSlim);
        store.set(playerStateAtom, PlayerState.Buffering);
        this.resetProgress();
        this.armPlaybackStartWatchdog(actionId, targetSlim);

        try {
            // 从 SQLite 获取完整数据；搜索结果刚入队时持久化可能尚未完成，回退到队列内存缓存。
            const fullItem =
                (await musicSheet.getRawMusicItem(targetSlim.platform, targetSlim.id)) ??
                this.playQueue.getRawItem(targetSlim);
            const musicItem: IMusic.IMusicItem = fullItem ?? (targetSlim as IMusic.IMusicItem);

            const isLive = isRadioMedia(musicItem);

            // 电台使用受控直连源，普通歌曲优先使用已下载的本地文件。
            const quality = store.get(qualityAtom);
            const localSource = isLive ? null : await this.tryLocalSource(musicItem);
            const result =
                localSource ?? (await this.resolveMediaSourceWithinBudget(musicItem, quality));

            if (!result?.url) throw new Error('No media source');
            if (this.playbackActionId !== actionId || !this.isCurrentMusic(targetSlim)) {
                logPlayback('track-result-discarded', { actionId });
                return;
            }
            logPlayback('track-source-ready', {
                actionId,
                music: summarizeMusic(musicItem),
                quality: result.quality,
                route: localSource ? 'downloaded' : 'resolved',
                source: summarizeSource(result.url),
            });

            // 直播固定 1× 播放，但不覆盖用户保存的歌曲倍速。
            this.audioController.setSpeed(isLive ? 1 : store.get(speedAtom));
            if (!isLive && result.quality) {
                store.set(qualityAtom, result.quality);
                syncKV.set('player.currentQuality', result.quality);
            }
            this.audioController.setTrackSource(result, musicItem);
            this.markPlaybackSource(
                result.sourcePlatform ?? musicItem.platform,
                musicItem.platform,
            );
            this.audioController.play();
            this.consecutiveErrors = 0;
            this.resetSourceRetryState();

            this.setCurrentMusic(musicItem);

            if (!isLive) {
                // 记录到最近播放（异步，不阻塞播放）
                addToRecentlyPlayed(musicItem).catch(() => {});

                // 异步丰富元数据（锦上添花，失败不影响播放）
                void this.enrichMusicInfo(musicItem).catch(() => {});
            }
        } catch (e) {
            // 旧曲目的异步请求晚于新曲目失败时，不得重置后来已经开始的播放。
            if (this.playbackActionId !== actionId || !this.isCurrentMusic(targetSlim)) return;
            this.audioController.reset();
            await this.handlePlayError(targetSlim, e);
        }
    }

    /** 播放单首歌曲（如不在队列则追加到队尾） */
    async playMusic(item: IMusic.IMusicItem): Promise<void> {
        const queueIndex = this.playQueue.findIndex(item);
        if (queueIndex !== -1) {
            await this.playIndex(queueIndex);
        } else {
            this.playQueue.append([item]);
            await this.playIndex(this.playQueue.queue.length - 1);
        }
    }

    /** @deprecated 电台已完全独立于音乐播放器，保留方法签名避免外部异常 */
    async tuneRadio(_station: IRadioStation): Promise<void> {
        // no-op: radio is isolated in radioAudioPlayer
    }

    /**
     * 替换队列并播放。统一接口，不区分本地/远程歌单。
     * @param list       歌曲列表（IMusicItem 或 IMusicItemSlim）
     * @param options.startItem    起始播放歌曲
     * @param options.fromSheetId  可选性能优化提示：若来自某本地歌单，Rust 侧用 INSERT...SELECT
     */
    async playMusicWithReplaceQueue(
        list: (IMusic.IMusicItem | IMusicItemSlim)[],
        options?: { startItem?: IMedia.IMediaBase; fromSheetId?: string },
    ): Promise<void> {
        const startItem = options?.startItem;
        const startIndex = startItem ? list.findIndex((it) => isSameMedia(it, startItem)) : 0;

        this.playQueue.setQueue(list, {
            playIndex: Math.max(startIndex, 0),
            fromSheetId: options?.fromSheetId,
        });
        await this.playIndex(Math.max(startIndex, 0));
    }

    /** 手动切到下一首（与 repeatMode 无关，始终前进） */
    async skipToNext(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getNextIndex());
    }

    /** 手动切到上一首（与 repeatMode 无关，始终后退） */
    async skipToPrev(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getPrevIndex());
    }

    /** 下一首播放：将歌曲插入当前播放曲目之后 */
    addNext(items: (IMusic.IMusicItem | IMusicItemSlim)[]): void {
        this.playQueue.addNext(items);
    }

    /** 从队列中移除歌曲。若移除了当前正在播放的曲目，自动切到下一首或清空 */
    async removeMusic(targets: IMedia.IMediaBase | IMedia.IMediaBase[]): Promise<void> {
        const currentMusic = this.playQueue.getCurrentMusic();
        const currentIdx = this.playQueue.getCurrentIndex();
        const bases = Array.isArray(targets) ? targets : [targets];
        const wasCurrentRemoved =
            currentMusic != null && bases.some((t) => isSameMedia(t, currentMusic));

        this.playQueue.remove(targets);

        if (wasCurrentRemoved) {
            if (!this.playQueue.isEmpty) {
                // 有下一首：播放原位置（被删歌曲的后继者现在占据此位置）
                const nextIdx = Math.min(currentIdx, this.playQueue.queue.length - 1);
                await this.playIndex(nextIdx);
            } else {
                this.clearPlayback();
            }
        }
    }

    pause(): void {
        this.playbackActionId++;
        this.clearPlaybackStartWatchdog();
        this.audioController.pause();
        // 换源等待时底层已暂停，不会再发 stateChange，仍需退出界面的缓冲状态。
        store.set(playerStateAtom, PlayerState.Paused);
    }

    resume(): void {
        this.playbackActionId++;
        if (!this.audioController.hasSource) {
            // 无音源（如恢复失败），尝试重新加载当前曲目
            const idx = this.playQueue.getCurrentIndex();
            if (idx >= 0) {
                this.playIndex(idx, { restartOnSameMedia: true }).catch(() => {});
            }
            return;
        }
        this.audioController.play();
    }

    togglePlayPause(): void {
        if (
            this.audioController.playerState === PlayerState.Playing ||
            this.audioController.playerState === PlayerState.Buffering ||
            store.get(playerStateAtom) === PlayerState.Buffering
        ) {
            this.pause();
        } else {
            this.resume();
        }
    }

    seekTo(seconds: number): void {
        if (isRadioMedia(store.get(currentMusicAtom))) return;
        this.audioController.seekTo(seconds);
    }

    // ─── 队列代理 ───

    getPlayQueue(): PlayQueue {
        return this.playQueue;
    }

    /** 重置播放器：清空当前播放状态 + 清空队列 */
    reset(): void {
        this.clearPlayback();
        this.playQueue.clear();
    }

    // ─── 设置 ───

    setVolume(volume: number): void {
        this.audioController.setVolume(volume);
        // volumeChange 事件会自动更新 atom 和 localStorage
    }

    setSpeed(speed: number): void {
        if (isRadioMedia(store.get(currentMusicAtom))) return;
        this.audioController.setSpeed(speed);
    }

    async setQuality(quality: IMusic.IQualityKey): Promise<boolean> {
        const current = this.playQueue.getCurrentMusic();
        if (isRadioMedia(current)) return false;
        const prevQuality = store.get(qualityAtom);
        if (!current || quality === prevQuality) return true;
        const actionId = ++this.playbackActionId;

        const currentTime = store.get(progressAtom).currentTime;
        const wasPlaying =
            this.audioController.playerState === PlayerState.Playing ||
            this.audioController.playerState === PlayerState.Buffering;

        try {
            store.set(playerStateAtom, PlayerState.Buffering);

            const fullItem =
                (await musicSheet.getRawMusicItem(current.platform, current.id)) ??
                this.playQueue.getRawItem(current);
            const musicItem = fullItem ?? (current as IMusic.IMusicItem);

            // 切换音质：仅在音质匹配时使用本地文件
            const localSource = await this.tryLocalSource(musicItem, quality);
            const result =
                localSource ?? (await this.resolveMediaSourceWithinBudget(musicItem, quality));
            if (this.playbackActionId !== actionId || !this.isCurrentMusic(current)) return false;

            if (result?.url) {
                this.audioController.setTrackSource(result, musicItem);
                this.markPlaybackSource(
                    result.sourcePlatform ?? musicItem.platform,
                    musicItem.platform,
                );
                this.audioController.seekTo(currentTime);
                if (wasPlaying) this.audioController.play();
                store.set(qualityAtom, result.quality!);
                syncKV.set('player.currentQuality', result.quality!);
                return result.quality === quality;
            } else {
                // 切歌了或无结果，恢复原状态
                store.set(qualityAtom, prevQuality);
                store.set(playerStateAtom, wasPlaying ? PlayerState.Playing : PlayerState.Paused);
                return false;
            }
        } catch {
            if (this.playbackActionId !== actionId || !this.isCurrentMusic(current)) return false;
            // 切换失败，恢复原音质标记
            store.set(qualityAtom, prevQuality);
            store.set(playerStateAtom, wasPlaying ? PlayerState.Playing : PlayerState.Paused);
            return false;
        }
    }

    setRepeatMode(mode: RepeatMode): void {
        const prev = store.get(repeatModeAtom);

        if (mode === RepeatMode.Shuffle && prev !== RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        } else if (prev === RepeatMode.Shuffle && mode !== RepeatMode.Shuffle) {
            this.playQueue.exitShuffle();
        }

        store.set(repeatModeAtom, mode);
        syncKV.set('player.repeatMode', mode);
    }

    toggleRepeatMode(): void {
        const current = store.get(repeatModeAtom);
        this.setRepeatMode(REPEAT_MODE_MAP[current].next);
    }

    /** 获取用户歌词偏移（秒） */
    getLyricOffset(): number {
        return this.lyricManager.getUserOffset();
    }

    /** 设置用户歌词偏移（秒），正值提前，负值延后 */
    setLyricOffset(offset: number): void {
        this.lyricManager.setUserOffset(offset);
    }

    /** 强制重新加载当前歌曲歌词（关联/取消关联歌词后调用） */
    async refreshLyric(): Promise<void> {
        const musicItem = store.get(currentMusicAtom);
        if (!musicItem || isRadioMedia(musicItem)) return;
        await this.lyricManager.refreshLyric(musicItem as IMusic.IMusicItem);
    }

    async setAudioOutputDevice(deviceId?: string): Promise<void> {
        await this.audioController.setSinkId(deviceId ?? '');
    }

    /** 清空当前播放状态 */
    clearPlayback(): void {
        this.playbackActionId++;
        this.clearPlaybackStartWatchdog();
        this.audioController.reset();
        this.lyricManager.reset();
        this.resetSourceRetryState();
        store.set(currentMusicAtom, null);
        store.set(playerStateAtom, PlayerState.None);
        store.set(playbackSourceAtom, null);
        this.resetProgress();
        syncKV.remove('player.currentMusic');
    }

    // ─── 事件绑定 ───

    private bindAudioEvents(): void {
        this.audioController.on('stateChange', (state) => {
            store.set(playerStateAtom, state);
            if (state === PlayerState.Playing) this.clearPlaybackStartWatchdog();
            if (state === PlayerState.Paused) {
                syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
            }
        });

        this.audioController.on('timeUpdate', (progress) => {
            store.set(progressAtom, progress);
            this.lyricManager.updatePosition(progress.currentTime);

            // 每 10 秒写一次 localStorage，最大丢失 10 秒进度
            const now = Date.now();
            if (now - this.lastProgressWriteTime >= this.PROGRESS_WRITE_INTERVAL) {
                syncKV.set('player.currentProgress', progress.currentTime);
                this.lastProgressWriteTime = now;
            }
        });

        this.audioController.on('ended', async () => {
            this.resetProgress();
            if (isRadioMedia(store.get(currentMusicAtom))) {
                store.set(playerStateAtom, PlayerState.Paused);
                return;
            }
            const repeatMode = store.get(repeatModeAtom);
            if (repeatMode === RepeatMode.Loop) {
                // 自然播完 + 单曲循环 → 重播
                await this.playIndex(this.playQueue.getCurrentIndex(), {
                    restartOnSameMedia: true,
                });
            } else {
                // 自然播完 → 下一首（不用 skipToNext，因为它是手动操作语义）
                await this.playIndex(this.playQueue.getNextIndex());
            }
        });

        this.audioController.on('error', (reason, detail) => {
            logPlayback(
                'audio-error-received',
                { reason, error: summarizePlaybackError(detail) },
                LogLevel.Error,
            );
            this.handlePlayError(this.playQueue.getCurrentMusic(), detail).catch((err) => {
                logPlayback(
                    'error-handler-failed',
                    { error: summarizePlaybackError(err) },
                    LogLevel.Error,
                );
            });
        });

        this.audioController.on('volumeChange', (volume) => {
            store.set(volumeAtom, volume);
            syncKV.set('player.volume', volume);
        });

        this.audioController.on('speedChange', (speed) => {
            if (isRadioMedia(store.get(currentMusicAtom))) return;
            store.set(speedAtom, speed);
            syncKV.set('player.speed', speed);
        });
    }

    private bindAppSyncCommands(): void {
        appSync.onCommand('play/pause', () => this.togglePlayPause());
        appSync.onCommand('skip-next', () => this.skipToNext());
        appSync.onCommand('skip-previous', () => this.skipToPrev());
        appSync.onCommand('volume-up', () =>
            this.setVolume(Math.min(1, store.get(volumeAtom) + 0.05)),
        );
        appSync.onCommand('volume-down', () =>
            this.setVolume(Math.max(0, store.get(volumeAtom) - 0.05)),
        );
        appSync.onCommand('set-repeat-mode', (mode) => this.setRepeatMode(mode));
        appSync.onCommand('like/dislike', () => {
            const music = store.get(currentMusicAtom);
            if (!music) return;
            if (isRadioMedia(music)) {
                void toggleRadioFavorite(music, () => this.getPlayableMusicItem(music));
            } else if (musicSheet.isFavoriteMusic(music)) {
                musicSheet.removeMusicFromFavorite(music);
            } else {
                musicSheet.addMusicToFavorite(music);
            }
        });
    }

    private bindMediaSession(): void {
        const platform = globalThis.globalContext?.platform;
        if (platform === 'linux' || platform === 'darwin') {
            this.bindNativeMediaSession();
            return;
        }
        const session = navigator.mediaSession;
        if (typeof session?.setActionHandler !== 'function') return;

        const actions: Array<[MediaSessionAction, () => unknown]> = [
            ['nexttrack', () => this.skipToNext()],
            ['previoustrack', () => this.skipToPrev()],
            ['play', () => this.resume()],
            ['pause', () => this.pause()],
        ];
        for (const [action, handler] of actions) {
            try {
                session.setActionHandler(action, handler);
            } catch {
                // 部分 WebView 只支持部分媒体键，不影响播放器初始化。
            }
        }
    }

    private bindNativeMediaSession(): void {
        void tauriListen<{ action: string; position?: number }>(
            'desktop-media-command',
            (event) => {
                switch (event.action) {
                    case 'play':
                        this.resume();
                        break;
                    case 'pause':
                        this.pause();
                        break;
                    case 'toggle':
                        this.togglePlayPause();
                        break;
                    case 'next':
                        void this.skipToNext();
                        break;
                    case 'previous':
                        void this.skipToPrev();
                        break;
                    case 'seek':
                        if (typeof event.position === 'number' && Number.isFinite(event.position)) {
                            this.seekTo(Math.max(0, event.position));
                        }
                        break;
                }
            },
        );
        const publish = throttle(() => {
            const music = store.get(currentMusicAtom);
            const state = store.get(playerStateAtom);
            const progress = store.get(progressAtom);
            void tauriInvoke('desktop_media_update', {
                state: {
                    title: music?.title,
                    artist: music?.artist,
                    album: music?.album,
                    duration: Number.isFinite(progress.duration) ? progress.duration : null,
                    position: progress.currentTime,
                    status: !music
                        ? 'stopped'
                        : state === PlayerState.Playing
                          ? 'playing'
                          : 'paused',
                },
            }).catch(() => {});
        }, 1000);
        store.sub(currentMusicAtom, publish);
        store.sub(playerStateAtom, publish);
        store.sub(progressAtom, publish);
        publish();
    }

    // ─── 错误处理 ───

    /** 从点击播放开始计时，避免取源/首帧无限等待让界面一直转圈。 */
    private armPlaybackStartWatchdog(actionId: number, musicItem: IMusicItemSlim): void {
        this.clearPlaybackStartWatchdog();
        this.playbackStartDeadlineAt = performance.now() + PLAYBACK_START_BUDGET_MS;
        this.rearmPlaybackStartWatchdog(actionId, musicItem);
    }

    /** 换源重试沿用同一个起播截止时间，不重新获得完整超时预算。 */
    private rearmPlaybackStartWatchdog(actionId: number, musicItem: IMusicItemSlim): void {
        this.clearPlaybackStartTimer();
        // 已经成功起播或已结束的歌曲不再重新挂起播超时，避免播放中途出错时误判为起播失败。
        if (this.playbackStartDeadlineAt <= 0) return;
        const remaining = this.playbackStartDeadlineAt - performance.now();
        if (remaining <= 0) {
            this.handlePlaybackStartTimeout(actionId, musicItem);
            return;
        }
        this.playbackStartTimer = setTimeout(() => {
            this.playbackStartTimer = null;
            this.handlePlaybackStartTimeout(actionId, musicItem);
        }, remaining);
    }

    private clearPlaybackStartWatchdog(): void {
        this.clearPlaybackStartTimer();
        this.playbackStartDeadlineAt = 0;
    }

    private clearPlaybackStartTimer(): void {
        if (this.playbackStartTimer !== null) {
            clearTimeout(this.playbackStartTimer);
            this.playbackStartTimer = null;
        }
    }

    private handlePlaybackStartTimeout(actionId: number, musicItem: IMusicItemSlim): void {
        if (
            actionId !== this.playbackActionId ||
            !this.isCurrentMusic(musicItem) ||
            store.get(playerStateAtom) !== PlayerState.Buffering
        ) {
            return;
        }
        logPlayback(
            'playback-start-timeout',
            {
                actionId,
                music: summarizeMusic(musicItem),
                budgetMs: PLAYBACK_START_BUDGET_MS,
            },
            LogLevel.Warn,
        );
        this.clearPlaybackStartWatchdog();
        this.playbackActionId++;
        this.audioController.reset();
        this.consecutiveErrors = 0;
        this.resetSourceRetryState();
        store.set(playerStateAtom, PlayerState.Paused);
        showToast(i18n.t('playback.start_timeout'), { type: 'warn' });
    }

    private async handlePlayError(musicItem: IMusicItemSlim | null, error?: any): Promise<void> {
        if (!musicItem || !this.isCurrentMusic(musicItem)) return;
        const actionId = ++this.playbackActionId;
        this.rearmPlaybackStartWatchdog(actionId, musicItem);
        if (this.playbackActionId !== actionId || !this.isCurrentMusic(musicItem)) return;
        const resumeAt = store.get(progressAtom).currentTime;

        if (isRadioMedia(musicItem)) {
            this.clearPlaybackStartWatchdog();
            this.audioController.reset();
            store.set(playerStateAtom, PlayerState.Paused);
            this.consecutiveErrors = 0;
            this.resetSourceRetryState();
            showToast(i18n.t('radio.play_failed'), { type: 'warn' });
            return;
        }

        this.consecutiveErrors++;

        // 播放出错时重置音质为默认，避免因高音质源不可用导致连续失败
        store.set(qualityAtom, 'standard');
        syncKV.set('player.currentQuality', 'standard');

        const behavior = appConfig.getConfigByKey('playMusic.playError') ?? 'retry_with_source';
        const failure = describeLxFailure(error);
        logPlayback(
            'play-error-policy',
            {
                actionId,
                music: summarizeMusic(musicItem),
                error: summarizePlaybackError(error),
                failure,
                behavior,
                consecutiveErrors: this.consecutiveErrors,
                resumeAt,
                playbackSource: store.get(playbackSourceAtom),
            },
            LogLevel.Warn,
        );

        if (
            behavior === 'retry_with_source' &&
            musicItem &&
            this.consecutiveErrors < this.MAX_CONSECUTIVE_ERRORS
        ) {
            const retried = await this.retryWithAlternativeSource(musicItem, actionId, resumeAt);
            if (retried) return;
            if (this.playbackActionId !== actionId || !this.isCurrentMusic(musicItem)) return;
        }

        if (
            (behavior === 'skip' || behavior === 'retry_with_source') &&
            this.playQueue.queue.length > 1 &&
            this.consecutiveErrors < this.MAX_CONSECUTIVE_ERRORS
        ) {
            // 主路径：跳到下一首
            logPlayback('error-skip-next', { actionId, consecutiveErrors: this.consecutiveErrors });
            await delay(500);
            if (this.playbackActionId === actionId && this.isCurrentMusic(musicItem)) {
                await this.skipToNext();
            }
        } else if (this.consecutiveErrors >= this.MAX_CONSECUTIVE_ERRORS) {
            // 安全兜底：连续多次失败，停止播放避免无限循环
            logPlayback(
                'error-stop',
                { actionId, cause: 'error-limit', consecutiveErrors: this.consecutiveErrors },
                LogLevel.Warn,
            );
            store.set(playerStateAtom, PlayerState.Paused);
            this.consecutiveErrors = 0;
            this.resetSourceRetryState();
            this.clearPlaybackStartWatchdog();
        } else {
            // 单曲队列 / 非 skip 配置，暂停
            logPlayback('error-stop', { actionId, cause: 'no-recovery', behavior }, LogLevel.Warn);
            store.set(playerStateAtom, PlayerState.Paused);
            this.clearPlaybackStartWatchdog();
        }
    }

    private async retryWithAlternativeSource(
        musicItem: IMusicItemSlim,
        actionId: number,
        resumeAt: number,
    ): Promise<boolean> {
        const isActive = () => this.playbackActionId === actionId && this.isCurrentMusic(musicItem);
        if (!isActive()) return false;

        this.ensureSourceRetryState(musicItem);
        const deadline = performance.now() + SOURCE_RECOVERY_BUDGET_MS;
        const remaining = () => Math.floor(deadline - performance.now());
        const sourceMusic = await withLxTimeout(this.getPlayableMusicItem(musicItem), 1500).catch(
            () => musicItem as IMusic.IMusicItem,
        );
        if (!isActive()) return false;

        const currentPlugin = pluginManager.getPluginByPlatform(sourceMusic.platform);
        const currentHash = currentPlugin?.hash;
        if (currentHash) {
            this.sourceRetryTriedHashes.add(currentHash);
        }

        const candidates = pluginManager
            .getSortedSupportedPlugin('getMediaSource')
            .filter((plugin) => !this.sourceRetryTriedHashes.has(plugin.hash));

        logPlayback('retry-candidates', {
            actionId,
            currentHash,
            triedHashes: [...this.sourceRetryTriedHashes],
            candidates: candidates.map((plugin) => ({
                hash: plugin.hash,
                platform: plugin.platform,
            })),
            resumeAt,
        });
        if (candidates.length === 0) return false;

        store.set(playerStateAtom, PlayerState.Buffering);

        for (const plugin of candidates) {
            if (!isActive()) return false;
            if (remaining() <= 0) break;
            this.sourceRetryTriedHashes.add(plugin.hash);
            const retryStartedAt = performance.now();
            logPlayback('retry-start', { actionId, hash: plugin.hash, platform: plugin.platform });

            const samePlatform = canReuseMusicId(sourceMusic.platform, plugin, currentPlugin);
            const candidateMusic = samePlatform
                ? sourceMusic
                : await findMatchingMusicOnPlugin(
                      sourceMusic,
                      plugin,
                      Math.min(SOURCE_MATCH_TIMEOUT_MS, remaining()),
                      (params) => pluginManager.callPluginMethod(params),
                  ).catch((error: unknown): null => {
                      logPlayback(
                          'retry-search-failed',
                          {
                              actionId,
                              hash: plugin.hash,
                              failure: describeLxFailure(error),
                          },
                          LogLevel.Warn,
                      );
                      return null;
                  });
            if (!isActive()) return false;
            if (!candidateMusic) {
                logPlayback('retry-no-match', { actionId, hash: plugin.hash });
                continue;
            }
            const budgetMs = Math.min(SOURCE_RECOVERY_ATTEMPT_MS, remaining());
            if (budgetMs <= 0) break;

            try {
                const quality: IMusic.IQualityKey = 'standard';
                let failure: LxMediaFailure | undefined;
                const result = await withLxTimeout(
                    pluginManager.adapters.getMediaSource({
                        hash: plugin.hash,
                        musicItem: candidateMusic,
                        quality,
                        qualityOrder: QUALITY_KEYS,
                        qualityFallbackOrder: this.getQualityFallbackOrder(),
                        budgetMs,
                        exactSource: true,
                        onFailure: (detail) => {
                            failure = detail;
                        },
                    }),
                    budgetMs,
                );

                if (!isActive()) {
                    logPlayback('retry-cancelled', { actionId, hash: plugin.hash });
                    return false;
                }
                if (!result?.url) {
                    logPlayback(
                        'retry-empty',
                        { actionId, hash: plugin.hash, failure },
                        LogLevel.Warn,
                    );
                    continue;
                }
                if (remaining() <= 0) break;
                // 地址解析成功不等于续播成功；后续 media-playing/heartbeat 才能证明恢复。
                logPlayback('retry-source-ready', {
                    actionId,
                    hash: plugin.hash,
                    elapsedMs: Math.round(performance.now() - retryStartedAt),
                    resumeAt,
                });

                const resolvedQuality = result.quality ?? quality;
                store.set(qualityAtom, resolvedQuality);
                syncKV.set('player.currentQuality', resolvedQuality);
                this.audioController.setTrackSource(result, candidateMusic);
                this.audioController.seekTo(resumeAt);
                this.markPlaybackSource(candidateMusic.platform, sourceMusic.platform);
                this.audioController.play();
                this.consecutiveErrors = 0;
                return true;
            } catch (error) {
                logPlayback(
                    'retry-failed',
                    {
                        actionId,
                        hash: plugin.hash,
                        failure: describeLxFailure(error),
                        elapsedMs: Math.round(performance.now() - retryStartedAt),
                    },
                    LogLevel.Warn,
                );
                // 单个音源失败时继续尝试下一个已启用音源。
            }
        }

        logPlayback(
            'retry-exhausted',
            { actionId, budgetExceeded: remaining() <= 0 },
            LogLevel.Warn,
        );
        return false;
    }

    private async getPlayableMusicItem(musicItem: IMusicItemSlim): Promise<IMusic.IMusicItem> {
        const fullItem =
            (await musicSheet.getRawMusicItem(musicItem.platform, musicItem.id)) ??
            this.playQueue.getRawItem(musicItem);

        return fullItem ?? (musicItem as IMusic.IMusicItem);
    }

    private ensureSourceRetryState(musicItem: IMedia.IMediaBase): void {
        const retryKey = `${musicItem.platform}:${musicItem.id}`;
        if (this.sourceRetryMusicKey !== retryKey) {
            this.sourceRetryMusicKey = retryKey;
            this.sourceRetryTriedHashes.clear();
        }
    }

    private resetSourceRetryState(): void {
        this.sourceRetryMusicKey = '';
        this.sourceRetryTriedHashes.clear();
    }

    /**
     * 记录实际播放来源，供播放栏展示。
     * 自动换源时额外弹出提示，避免用户误以为播放的是原平台歌曲。
     */
    private markPlaybackSource(platform: string, originalPlatform?: string): void {
        const fallback = !!originalPlatform && originalPlatform !== platform;
        store.set(playbackSourceAtom, { platform, fallback, originalPlatform });
        if (fallback) {
            showToast(
                i18n.t('playback.source_fallback_toast', {
                    original: originalPlatform,
                    platform,
                }) as string,
                { type: 'warn', duration: 5000 },
            );
        }
    }

    /**
     * 向插件请求补充元数据（如本地歌的内嵌封面），成功时更新当前歌曲。
     * 仅当仍是同一首歌时才落地，避免异步结果覆盖后切换的歌曲。
     */
    private async enrichMusicInfo(musicItem: IMusic.IMusicItem): Promise<void> {
        const info = await pluginManager.callPluginMethod({
            platform: musicItem.platform,
            method: 'getMusicInfo',
            args: [musicItem],
        });
        if (!info || typeof info !== 'object' || !this.isCurrentMusic(musicItem)) return;
        const enriched = {
            ...musicItem,
            ...info,
            platform: musicItem.platform,
            id: musicItem.id,
        };
        this.setCurrentMusic(enriched, false);
        if (!musicItem.artwork && enriched.artwork) {
            addToRecentlyPlayed(enriched).catch(() => {});
        }
    }

    /**
     * 确认当前播放歌曲——更新 atom、持久化、加载歌词。
     * @param fetchLyric 默认 true；元数据更新时传 false 避免重复加载
     */
    private setCurrentMusic(musicItem: IMusic.IMusicItem, fetchLyric = true): void {
        store.set(currentMusicAtom, musicItemToSlim(musicItem));
        syncKV.set('player.currentMusic', musicItem);
        if (isRadioMedia(musicItem)) {
            this.lyricManager.reset();
        } else if (fetchLyric) {
            this.lyricManager.fetchLyric(musicItem);
        }
    }

    private resetProgress(): void {
        store.set(progressAtom, { currentTime: 0, duration: Infinity });
        syncKV.remove('player.currentProgress');
    }

    private isCurrentMusic(item: IMedia.IMediaBase | null): boolean {
        return isSameMedia(store.get(currentMusicAtom), item);
    }

    /**
     * 后台恢复上次歌曲的音源，避免网络异常时白屏等待几十秒甚至数分钟。
     * 恢复期间用户可能已手动接管播放，落地前必须再次确认，避免覆盖用户操作。
     */
    private async restoreSavedMusic(
        savedMusic: IMusic.IMusicItem,
        savedProgress: number,
        quality: IMusic.IQualityKey,
    ): Promise<void> {
        try {
            const fullItem = await musicSheet.getRawMusicItem(savedMusic.platform, savedMusic.id);
            const musicItem = fullItem ?? savedMusic;

            // 歌词不依赖音频地址，与取源并行，主界面可用后尽快展示歌词
            void this.lyricManager.fetchLyric(musicItem).catch(() => {});

            // 封面同理：重启恢复不会走 playIndex 的 getMusicInfo，需在此补一次
            void this.enrichMusicInfo(musicItem).catch(() => {});

            const localSource = await this.tryLocalSource(musicItem);
            const result =
                localSource ?? (await this.resolveMediaSourceWithinBudget(musicItem, quality));

            // 用户已接管播放（点了播放、切歌、切音质）时放弃恢复，避免重新换源并覆盖进度
            const untouched =
                !this.audioController.hasSource && store.get(playerStateAtom) === PlayerState.None;

            if (result?.url && untouched && this.isCurrentMusic(savedMusic)) {
                // 倍速使用用户当前值，而非启动时的快照
                this.audioController.setSpeed(store.get(speedAtom));
                this.audioController.setTrackSource(result, musicItem);
                this.markPlaybackSource(
                    result.sourcePlatform ?? musicItem.platform,
                    musicItem.platform,
                );
                this.audioController.seekTo(savedProgress);
                if (result.quality) {
                    store.set(qualityAtom, result.quality);
                    syncKV.set('player.currentQuality', result.quality);
                }
            }
        } catch (error) {
            logPlayback(
                'restore-source-failed',
                { music: summarizeMusic(savedMusic), error: summarizePlaybackError(error) },
                LogLevel.Warn,
            );
            // 恢复失败不阻塞启动；用户仍可在 UI 中手动重试播放。
        }
    }

    /**
     * 尝试使用已下载的本地文件作为音源。
     * @returns 成功时返回 IMediaSourceResult；文件不存在或未下载时返回 null
     */
    private async tryLocalSource(
        musicItem: { platform: string; id: string },
        targetQuality?: IMusic.IQualityKey,
    ): Promise<IResolvedMediaSource | null> {
        const downloaded = downloadManager.isDownloaded(musicItem);
        if (!downloaded) return null;

        // 指定了目标音质时，仅在音质匹配时使用本地文件
        if (targetQuality && downloaded.quality !== targetQuality) return null;

        // 校验文件是否仍存在（用户可能手动删除）
        const exists = await fsUtil.isFile(downloaded.path);
        if (!exists) {
            // 文件已被外部删除，清理下载记录（不删文件，因为已不存在）
            downloadManager
                .removeDownload(musicItem.platform, String(musicItem.id), false)
                .catch(() => {});
            return null;
        }

        return {
            // WebView2 禁止页面加载 file:// 资源，本地文件必须走 asset 协议才能播放
            url: fsUtil.pathToAssetUrl(downloaded.path),
            quality: downloaded.quality,
        };
    }

    /**
     * 解析音源：若为网易云音乐，优先尝试官方账号音源接口，失败时平滑回退插件
     */
    private resolveMediaSourceWithinBudget(
        musicItem: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
    ): Promise<IResolvedMediaSource | null> {
        return withLxTimeout(
            this.resolveMediaSource(musicItem, quality),
            TRACK_RESOLVE_BUDGET_MS,
        ).catch((error) => {
            logPlayback(
                'resolve-budget-failed',
                {
                    music: summarizeMusic(musicItem),
                    budgetMs: TRACK_RESOLVE_BUDGET_MS,
                    failure: describeLxFailure(error),
                },
                LogLevel.Warn,
            );
            throw error;
        });
    }

    private async resolveMediaSource(
        musicItem: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
    ): Promise<IResolvedMediaSource | null> {
        if (isRadioMedia(musicItem)) {
            const [stream] = await resolveStationStreams(musicItem);
            return stream ? { ...stream, publicOnly: true } : null;
        }

        const startedAt = performance.now();
        logPlayback('resolve-start', { music: summarizeMusic(musicItem), quality });
        if (musicItem.platform === 'wy') {
            try {
                const neteaseSource = await neteaseAccount.getMusicUrl(
                    String(musicItem.id),
                    quality,
                );
                if (neteaseSource?.url) {
                    logPlayback('resolve-ready', {
                        provider: 'netease-account',
                        elapsedMs: Math.round(performance.now() - startedAt),
                    });
                    return {
                        url: neteaseSource.url,
                        quality: neteaseSource.quality,
                        headers: neteaseSource.headers,
                    };
                }
                logPlayback('resolve-account-empty');
            } catch (error) {
                logPlayback(
                    'resolve-account-failed',
                    { error: summarizePlaybackError(error) },
                    LogLevel.Warn,
                );
                // 官方音源失败，降级回退到插件
            }
        }

        const hash = pluginManager.getPluginByPlatform(musicItem.platform)?.hash ?? '';
        try {
            let failure: LxMediaFailure | undefined;
            const result = await pluginManager.adapters.getMediaSource({
                hash,
                musicItem,
                quality,
                qualityOrder: QUALITY_KEYS,
                qualityFallbackOrder: this.getQualityFallbackOrder(),
                budgetMs: TRACK_RESOLVE_BUDGET_MS,
                onFailure: (detail) => {
                    failure = detail;
                },
            });
            logPlayback('resolve-result', {
                hash,
                requestedQuality: quality,
                resolvedQuality: result?.quality,
                hasSource: !!result?.url,
                failure,
                elapsedMs: Math.round(performance.now() - startedAt),
            });
            return result;
        } catch (error) {
            logPlayback(
                'resolve-failed',
                {
                    hash,
                    failure: describeLxFailure(error),
                    elapsedMs: Math.round(performance.now() - startedAt),
                },
                LogLevel.Warn,
            );
            throw error;
        }
    }

    /** 获取音质回退策略，'skip' 降级为 'lower' */
    private getQualityFallbackOrder(): 'higher' | 'lower' {
        const config = appConfig.getConfigByKey('playMusic.whenQualityMissing');
        return config === 'higher' ? 'higher' : 'lower';
    }
}

// ─── 单例导出 ───

const trackPlayer = new TrackPlayer();
export default trackPlayer;
