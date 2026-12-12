/**
 * TrackPlayer — 编排层（单例，唯一对外 API）
 *
 * 协调 AudioController、PlayQueue、LyricManager 三大子模块，
 * 通过 jotai atoms 驱动 UI，通过 AppSync 同步状态到辅助窗口和 Tauri bridge。
 */
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import type { IAppState } from '@appTypes/infra/appSync';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import {
    PlayerState,
    RepeatMode,
    QUALITY_KEYS,
    LogLevel,
    LOCAL_PLUGIN_NAME,
} from '@common/constant';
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
import mediaMeta from '@infra/mediaMeta/renderer';
import localMusic from '@infra/localMusic/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import { canReuseMusicId } from '@infra/pluginManager/common/mediaUtil';
import {
    describeLxFailure,
    LxRuntimeError,
    throwIfLxCancelled,
    type LxMediaFailure,
} from '@infra/pluginManager/common/lxRuntime';
import { findMatchingMusicOnPlugin } from '@infra/tauriBridge/bridges/pluginManager/trackMatcher';
import appConfig from '@infra/appConfig/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import neteaseAccount from '@infra/neteaseAccount/renderer';
import { tauriInvoke, tauriListen } from '@infra/tauriBridge/ipc';
import { pathToAssetUrl } from '@infra/tauriBridge/bridges/fsUtil';
import {
    isWmaPath,
    isWmaPlaybackError,
    prepareWmaSource,
    resolveLocalPathOf,
    toWmaPlaybackError,
    wmaErrorMessageKey,
    WmaCode,
    WmaPlaybackError,
} from '@infra/tauriBridge/bridges/data/wmaTranscode';
import { addToRecentlyPlayed } from '../recentlyPlayed';
import appSync from '@infra/appSync/renderer/main';
import { syncKV } from '@renderer/common/kvStore';
import { REPEAT_MODE_MAP } from '@renderer/common/repeatModeMap';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import i18n from '@infra/i18n/renderer';
import LyricParser from '@common/lyricParser';
import { type IAudioController, createAudioController } from './audioController';
import {
    PLAYBACK_BUDGET_MS,
    PlaybackStartError,
    playbackTimeLeft,
    runPlaybackRecovery,
    withinPlaybackWindow,
    type PlaybackRecoveryResult,
    type PlaybackSourceJob,
    type PlaybackWindow,
} from './playbackRecovery';
import PlayQueue from './playQueue';
import LyricManager from './lyricManager';
import type { IPlayOptions, IResolvedMediaSource } from './types';
import type { AudioStreamSpec } from './streamSpec';
import { logPlayback, playbackSessionId, summarizePlaybackError } from './diagnostics';
import {
    store,
    currentMusicAtom,
    musicQueueAtom,
    playerStateAtom,
    repeatModeAtom,
    progressAtom,
    volumeAtom,
    speedAtom,
    trackQualityOverrideAtom,
    currentLyricAtom,
    playbackSourceAtom,
} from './store';

const TRACK_RESOLVE_BUDGET_MS = 8_000;
const ACCOUNT_RESOLVE_BUDGET_MS = 2_500;
const SOURCE_MATCH_TIMEOUT_MS = 4_000;
const SOURCE_RECOVERY_ATTEMPT_MS = 6_000;
const NEXT_ADDRESS_LEAD_SECONDS = 8;
const NEXT_ADDRESS_BUDGET_MS = 3_000;
const NEXT_ADDRESS_MAX_AGE_MS = 12_000;
/** 本地 WMA 首播转码独立预算：不占在线源的 8s/12s，切歌/暂停仍可取消。 */
const WMA_PREPARE_TIMEOUT_MS = 5 * 60_000;
const wmaDeps = { invoke: tauriInvoke, toAssetUrl: pathToAssetUrl };

interface TrackSource {
    media: IResolvedMediaSource;
    music: IMusic.IMusicItem;
    provider: 'downloaded' | 'plugin' | 'netease-account' | 'radio' | 'local-wma';
    hash?: string;
    alternate?: boolean;
    requestedQuality?: IMusic.IQualityKey;
    prefetchedAddress?: boolean;
    streamSpec?: AudioStreamSpec | null;
}

interface NextAddressAttempt {
    queue: readonly IMusicItemSlim[];
    fromIndex: number;
    targetIndex: number;
    quality: IMusic.IQualityKey;
    fallbackOrder: 'higher' | 'lower';
    expiresAt: number;
    controller: AbortController;
    ready?: TrackSource;
}

interface PlaybackTask extends PlaybackWindow {
    id: number;
    startedAt: number;
    controller: AbortController;
    seekPosition?: number;
    /** 切音质还在取地址时，旧线路的故障仍由正常恢复流程处理。 */
    watchingPreviousSource?: boolean;
    autoAdvanceAt?: number;
}

/** Rust local_parse_meta 的返回结构（camelCase） */
interface ILocalAudioMeta {
    title?: string | null;
    artist?: string | null;
    album?: string | null;
    albumArtist?: string | null;
    year?: string | null;
    track?: number | null;
    disc?: number | null;
    genre?: string | null;
    duration?: number | null;
}

/** 本地标签里的占位文案不算有效元数据 */
const META_PLACEHOLDERS = new Set([
    '<unknown>',
    'unknown',
    'unknown artist',
    'unknown album',
    'unknown title',
    '未知',
    '未知歌手',
    '未知专辑',
    '未知艺术家',
    'n/a',
    'null',
]);

function pickMetaText(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const trimmed = value.trim();
        if (trimmed && !META_PLACEHOLDERS.has(trimmed.toLowerCase())) return trimmed;
    }
    return undefined;
}

function pickPositiveNumber(...values: unknown[]): number | undefined {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
        if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
            const parsed = Number(value);
            if (parsed > 0) return parsed;
        }
    }
    return undefined;
}

function pickPositiveInt(...values: unknown[]): number | undefined {
    const value = pickPositiveNumber(...values);
    return value !== undefined ? Math.floor(value) : undefined;
}

/**
 * 本地文件曲目合并：内嵌标签与本地封面优先，在线 getMusicInfo 只填补空缺。
 * 下载歌曲保留原始 platform/id，避免破坏歌单、收藏与下载记录。
 */
function mergeLocalFirstInfo(
    base: IMusic.IMusicItem,
    localMeta: ILocalAudioMeta | null,
    localInfo: Partial<IMusic.IMusicItem> | null,
    onlineInfo: Partial<IMusic.IMusicItem> | null,
): IMusic.IMusicItem {
    const local = localMeta ?? {};
    const localPatch = localInfo && typeof localInfo === 'object' ? localInfo : null;
    const online = onlineInfo && typeof onlineInfo === 'object' ? onlineInfo : null;

    const merged: IMusic.IMusicItem = {
        ...base,
        title: pickMetaText(local.title, base.title, online?.title) ?? base.title ?? '',
        artist: pickMetaText(local.artist, base.artist, online?.artist) ?? base.artist ?? '',
        album: pickMetaText(local.album, base.album, online?.album) ?? base.album ?? '',
        artwork: pickMetaText(localPatch?.artwork, base.artwork, online?.artwork),
        platform: base.platform,
        id: base.id,
    };

    const duration = pickPositiveNumber(local.duration, base.duration, online?.duration);
    if (duration !== undefined) merged.duration = duration;
    const albumArtist = pickMetaText(local.albumArtist, base.albumArtist, online?.albumArtist);
    if (albumArtist !== undefined) merged.albumArtist = albumArtist;
    const year = pickMetaText(local.year, base.year, online?.year);
    if (year !== undefined) merged.year = year;
    const track = pickPositiveInt(local.track, base.track, online?.track);
    if (track !== undefined) merged.track = track;
    const disc = pickPositiveInt(local.disc, base.disc, online?.disc);
    if (disc !== undefined) merged.disc = disc;
    const genre = pickMetaText(local.genre, base.genre, online?.genre);
    if (genre !== undefined) merged.genre = genre;

    return merged;
}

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
    private playbackActionId = 0;
    private playbackTask: PlaybackTask | null = null;
    private restoreController: AbortController | null = null;
    private activeSource: TrackSource | null = null;
    private announcedSource: TrackSource | null = null;
    private historyPending = false;
    private nextAddress: NextAddressAttempt | null = null;
    /** 本地曲库重建后同步队列展示快照 */
    private disposeLocalLibraryListener: (() => void) | null = null;
    /** devicechange 监听句柄：仅在配置了非默认输出设备时挂载 */
    private deviceChangeHandler: (() => void) | null = null;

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
        const preferredQuality = this.getRequestedQuality();

        logPlayback('player-setup', {
            version: globalContext.appVersion,
            userAgent: navigator.userAgent,
            quality: preferredQuality,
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

        this.audioController.setVolume(volume);
        this.audioController.setSpeed(speed);

        // 3. 恢复播放队列（异步 IPC）
        await this.playQueue.setup();

        // 3.1 本地曲库重扫后刷新队列与当前歌曲的展示快照
        this.disposeLocalLibraryListener?.();
        this.disposeLocalLibraryListener = localMusic.onLibraryChanged(() => {
            void this.refreshLocalLibrarySnapshots();
        });

        // 3.5 恢复 Shuffle 状态（纯内存导航，需在 setup 后重建）
        if (repeatMode === RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        }

        // 4. 恢复当前歌曲（仅恢复音乐，隔离电台）
        if (savedMusic && !isRadioMedia(savedMusic)) {
            store.set(currentMusicAtom, musicItemToSlim(savedMusic));
            store.set(progressAtom, {
                currentTime: savedProgress,
                duration: savedMusic.duration || Infinity,
            });

            // 音源恢复可能触发网络请求，不能阻塞主窗口首帧；失败也不影响 UI 启动。
            void this.restoreSavedMusic(savedMusic, savedProgress, preferredQuality);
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
            if (
                'playMusic.prefetchNextAddress' in patch ||
                'playMusic.defaultQuality' in patch ||
                'playMusic.whenQualityMissing' in patch
            )
                this.cancelNextAddress();
            if ('playMusic.audioOutputDevice' in patch) {
                this.audioController
                    .setSinkId(patch['playMusic.audioOutputDevice']?.deviceId ?? '')
                    .catch(() => {});
                this.syncDeviceChangeListener();
            }
        });
        store.sub(musicQueueAtom, () => this.cancelNextAddress());

        // 9. 监听音频输出设备断开（懒挂载，见 syncDeviceChangeListener）
        this.syncDeviceChangeListener();
    }

    // ─── 播放控制 ───

    /** 播放指定位置 */
    async playIndex(
        index: number,
        options: IPlayOptions = { restartOnSameMedia: true },
    ): Promise<void> {
        if (this.playQueue.isEmpty) return;
        const queue = this.playQueue.queue;
        index = ((index % queue.length) + queue.length) % queue.length;
        const targetSlim = queue[index];
        const same = this.playQueue.getCurrentIndex() === index && this.isCurrentMusic(targetSlim);
        const restart = options.restartOnSameMedia !== false;
        const resumeAt = same && !restart ? store.get(progressAtom).currentTime : 0;
        const prefetched =
            options.autoAdvanceAt !== undefined && !same
                ? this.getReadyNextAddress(queue, index)
                : undefined;
        const task = this.beginPlaybackTask();
        task.autoAdvanceAt = options.autoAdvanceAt;
        // 明确重播 WMA 时重查源文件修订值；普通暂停/继续仍保留正在读取的租约。
        const reuse =
            same &&
            this.audioController.hasSource &&
            !(restart && this.activeSource?.provider === 'local-wma')
                ? this.activeSource
                : null;
        logPlayback('track-play-request', {
            actionId: task.id,
            platform: targetSlim.platform,
            index,
        });
        this.playQueue.setCurrentIndex(index);
        if (!same) {
            store.set(trackQualityOverrideAtom, null);
            this.historyPending = !isRadioMedia(targetSlim);
            this.announcedSource = null;
            store.set(currentMusicAtom, targetSlim);
        }
        if (!reuse) {
            this.activeSource = null;
            this.audioController.prepareTrack(targetSlim);
            store.set(playbackSourceAtom, null);
        }
        if (!same || restart) this.resetProgress();
        await this.playTrack(task, targetSlim, { reuse, resumeAt, restart, prefetched });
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
        this.cancelPlaybackTask();
        this.audioController.pause();
        // 换源等待时底层已暂停，不会再发 stateChange，仍需退出界面的缓冲状态。
        store.set(playerStateAtom, PlayerState.Paused);
    }

    resume(): void {
        if (this.playbackTask || this.audioController.playerState === PlayerState.Playing) return;
        const idx = this.playQueue.getCurrentIndex();
        if (idx >= 0) {
            void this.playIndex(idx, { restartOnSameMedia: false });
            return;
        }
        const music = store.get(currentMusicAtom);
        if (music) {
            const task = this.beginPlaybackTask();
            const reuse = this.audioController.hasSource ? this.activeSource : null;
            if (!reuse) {
                this.activeSource = null;
                this.audioController.prepareTrack(music);
            }
            void this.playTrack(task, music, {
                resumeAt: store.get(progressAtom).currentTime,
                reuse,
            });
        }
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
        if (isRadioMedia(store.get(currentMusicAtom)) || !Number.isFinite(seconds)) return;
        this.cancelNextAddress();
        if (this.playbackTask) this.playbackTask.seekPosition = Math.max(0, seconds);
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
        const current = store.get(currentMusicAtom);
        if (!current || isRadioMedia(current) || current.platform === LOCAL_PLUGIN_NAME)
            return false;
        if (this.playbackTask || !QUALITY_KEYS.includes(quality)) return false;
        const previous = this.audioController.hasSource ? this.activeSource : null;
        if (previous?.requestedQuality === quality && previous.media.quality === quality) {
            store.set(trackQualityOverrideAtom, quality);
            return true;
        }
        const wasPlaying =
            this.audioController.playerState === PlayerState.Playing ||
            this.audioController.playerState === PlayerState.Buffering;
        const loadingState = this.audioController.playerState;
        const task = this.beginPlaybackTask();
        task.watchingPreviousSource = wasPlaying && previous != null;
        let position = store.get(progressAtom).currentTime;
        let replaced = false;
        store.set(playerStateAtom, PlayerState.Buffering);
        try {
            const source = await withinPlaybackWindow(
                task,
                TRACK_RESOLVE_BUDGET_MS,
                async (stage) => {
                    const music = await this.getPlayableMusicItem(current);
                    return this.resolveTrackSource(music, quality, stage, {
                        explicitQuality: true,
                    });
                },
            );
            // 手动指定档位失败时保留原线路，不把自动降档当成切换成功。
            if (source?.media.quality !== quality || !this.isPlaybackTaskActive(task, current))
                return false;
            task.watchingPreviousSource = false;
            position = task.seekPosition ?? store.get(progressAtom).currentTime;
            replaced = true;
            if (wasPlaying) {
                // 给旧音质回滚留一点时间；解析失败时不停止原音频。
                await withinPlaybackWindow(
                    { ...task, deadline: task.deadline - 1_500 },
                    Infinity,
                    (stage) => this.startTrackSource(source, position, stage.signal),
                );
                if (!this.isPlaybackTaskActive(task, current)) return false;
                this.commitTrackSource(source, current, task);
            } else {
                this.loadTrackSource(source, position);
                store.set(playbackSourceAtom, null);
            }
            store.set(trackQualityOverrideAtom, quality);
            return true;
        } catch (error) {
            if (!this.isPlaybackTaskActive(task, current)) return false;
            if (error instanceof PlaybackStartError && error.kind === 'blocked') {
                showToast(i18n.t('playback.autoplay_blocked'), { type: 'warn' });
            }
            if (replaced) {
                const rolledBack =
                    previous &&
                    wasPlaying &&
                    (await withinPlaybackWindow(task, Infinity, (stage) =>
                        this.startTrackSource(
                            previous,
                            task.seekPosition ?? position,
                            stage.signal,
                        ),
                    ).then(
                        () => true,
                        () => false,
                    ));
                if (!this.isPlaybackTaskActive(task, current)) return false;
                if (rolledBack && previous) this.commitTrackSource(previous, current, task);
                else if (previous) {
                    this.loadTrackSource(previous, task.seekPosition ?? position);
                    this.audioController.pause();
                    store.set(playbackSourceAtom, null);
                    store.set(playerStateAtom, PlayerState.Paused);
                } else {
                    this.audioController.clearSource();
                    this.activeSource = null;
                    store.set(playbackSourceAtom, null);
                }
            }
            return false;
        } finally {
            if (this.playbackTask === task) {
                this.playbackTask = null;
                task.controller.abort();
                store.set(
                    playerStateAtom,
                    this.audioController.playerState === PlayerState.None
                        ? loadingState
                        : this.audioController.playerState,
                );
            }
        }
    }

    async readStreamSpec(signal: AbortSignal): Promise<AudioStreamSpec | null> {
        const source = this.activeSource;
        if (!source || source !== this.announcedSource || source.provider === 'radio') return null;
        if (source.streamSpec !== undefined) return source.streamSpec;
        const spec = await this.audioController.readStreamSpec(signal);
        if (signal.aborted || this.activeSource !== source || this.announcedSource !== source)
            return null;
        source.streamSpec = spec;
        return spec;
    }

    setRepeatMode(mode: RepeatMode): void {
        const prev = store.get(repeatModeAtom);
        if (mode !== prev) this.cancelNextAddress();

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

    /** 逐字歌词专用的真实媒体时间（秒），不增加全局 atom 的更新频率。 */
    getPlaybackPosition(): number {
        return this.audioController.currentTime;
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

    /** 手动更换或内嵌封面后，立即刷新当前播放曲目的封面显示 */
    updateCurrentMusicArtwork(musicItem: IMedia.IMediaBase, artwork: string): void {
        if (!this.isCurrentMusic(musicItem)) return;
        const current = store.get(currentMusicAtom);
        if (!current) return;
        this.setCurrentMusic({ ...current, artwork }, false);
    }

    async setAudioOutputDevice(deviceId?: string): Promise<void> {
        await this.audioController.setSinkId(deviceId ?? '');
    }

    /** 清空当前播放状态 */
    clearPlayback(): void {
        this.playbackActionId++;
        this.cancelPlaybackTask();
        this.audioController.reset();
        this.lyricManager.reset();
        this.activeSource = null;
        this.announcedSource = null;
        this.historyPending = false;
        store.set(currentMusicAtom, null);
        store.set(playerStateAtom, PlayerState.None);
        store.set(playbackSourceAtom, null);
        store.set(trackQualityOverrideAtom, null);
        this.resetProgress();
        syncKV.remove('player.currentMusic');
    }

    // ─── 事件绑定 ───

    private bindAudioEvents(): void {
        this.audioController.on('stateChange', (state) => {
            store.set(playerStateAtom, state);
            if (state === PlayerState.Paused) {
                syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
            }
        });

        this.audioController.on('progressed', () => {
            this.consecutiveErrors = 0;
            logPlayback('playback-progress-confirmed', {
                actionId: this.playbackActionId,
                provider: this.activeSource?.provider,
            });
        });

        this.audioController.on('timeUpdate', (progress) => {
            store.set(progressAtom, progress);
            this.lyricManager.updatePosition(progress.currentTime);
            this.maybePrepareNextAddress(progress);

            // 每 10 秒写一次 localStorage，最大丢失 10 秒进度
            const now = Date.now();
            if (now - this.lastProgressWriteTime >= this.PROGRESS_WRITE_INTERVAL) {
                syncKV.set('player.currentProgress', progress.currentTime);
                this.lastProgressWriteTime = now;
            }
        });

        this.audioController.on('ended', async () => {
            const autoAdvanceAt = performance.now();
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
                await this.playIndex(this.playQueue.getNextIndex(), { autoAdvanceAt });
            }
        });

        this.audioController.on('error', (reason, detail) => {
            logPlayback(
                'audio-error-received',
                { reason, error: summarizePlaybackError(detail) },
                LogLevel.Error,
            );
            // 起播/恢复任务自身等待媒体结果；这里只接管已交付的线路。
            const music = store.get(currentMusicAtom);
            const pending = this.playbackTask;
            if ((pending && !pending.watchingPreviousSource) || !this.activeSource || !music)
                return;
            const source = this.activeSource;
            const task = this.beginPlaybackTask(pending?.deadline);
            const error = new PlaybackStartError('media', detail);
            this.playTrack(task, music, {
                resumeAt: pending?.seekPosition ?? store.get(progressAtom).currentTime,
                failure: { error, source },
            }).catch((err) => {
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

    private beginPlaybackTask(deadline?: number): PlaybackTask {
        this.cancelPlaybackTask();
        const startedAt = performance.now();
        const controller = new AbortController();
        return (this.playbackTask = {
            id: ++this.playbackActionId,
            startedAt,
            deadline: deadline ?? startedAt + PLAYBACK_BUDGET_MS,
            controller,
            signal: controller.signal,
        });
    }

    private cancelPlaybackTask(): void {
        this.cancelNextAddress();
        const task = this.playbackTask;
        this.playbackTask = null;
        task?.controller.abort();
        this.restoreController?.abort();
        this.restoreController = null;
    }

    private isPlaybackTaskActive(task: PlaybackTask, music: IMusicItemSlim): boolean {
        return this.playbackTask === task && !task.signal.aborted && this.isCurrentMusic(music);
    }

    private getRequestedQuality(): IMusic.IQualityKey {
        return store.get(trackQualityOverrideAtom) ?? this.getDefaultQuality();
    }

    private getDefaultQuality(): IMusic.IQualityKey {
        const preferred = appConfig.getConfigByKey('playMusic.defaultQuality');
        return preferred && QUALITY_KEYS.includes(preferred) ? preferred : 'standard';
    }

    private cancelNextAddress(): void {
        this.nextAddress?.controller.abort();
        this.nextAddress = null;
    }

    private getReadyNextAddress(
        queue: readonly IMusicItemSlim[],
        index: number,
    ): TrackSource | undefined {
        const attempt = this.nextAddress;
        if (
            appConfig.getConfigByKey('playMusic.prefetchNextAddress') !== true ||
            !attempt?.ready ||
            attempt.queue !== queue ||
            attempt.fromIndex !== this.playQueue.getCurrentIndex() ||
            attempt.targetIndex !== index ||
            attempt.quality !== this.getDefaultQuality() ||
            attempt.fallbackOrder !== this.getQualityFallbackOrder() ||
            performance.now() > attempt.expiresAt
        )
            return undefined;
        return attempt.ready;
    }

    private maybePrepareNextAddress({
        currentTime,
        duration,
    }: {
        currentTime: number;
        duration: number;
    }): void {
        if (
            this.nextAddress ||
            this.playbackTask ||
            appConfig.getConfigByKey('playMusic.prefetchNextAddress') !== true ||
            store.get(repeatModeAtom) === RepeatMode.Loop ||
            this.audioController.playerState !== PlayerState.Playing ||
            !this.activeSource ||
            this.activeSource !== this.announcedSource ||
            isRadioMedia(store.get(currentMusicAtom)) ||
            !Number.isFinite(duration) ||
            !Number.isFinite(currentTime) ||
            duration <= NEXT_ADDRESS_LEAD_SECONDS ||
            currentTime >= duration ||
            duration - currentTime > NEXT_ADDRESS_LEAD_SECONDS
        )
            return;
        const queue = this.playQueue.queue;
        const fromIndex = this.playQueue.getCurrentIndex();
        const targetIndex = this.playQueue.getNextIndex();
        const track = queue[targetIndex];
        if (
            fromIndex < 0 ||
            !track ||
            isSameMedia(queue[fromIndex], track) ||
            track.platform === LOCAL_PLUGIN_NAME ||
            isRadioMedia(track) ||
            downloadManager.isDownloaded(track)
        )
            return;

        const plugin = this.getPreferredPlugin(track.platform);
        if (!plugin || plugin.platform === LOCAL_PLUGIN_NAME) return;
        const attempt: NextAddressAttempt = {
            queue,
            fromIndex,
            targetIndex,
            quality: this.getDefaultQuality(),
            fallbackOrder: this.getQualityFallbackOrder(),
            expiresAt: performance.now() + NEXT_ADDRESS_MAX_AGE_MS,
            controller: new AbortController(),
        };
        this.nextAddress = attempt;
        const window = {
            deadline: performance.now() + NEXT_ADDRESS_BUDGET_MS,
            signal: attempt.controller.signal,
        };
        // 只解析预定插件的地址，不调用账号、清理下载记录、尝试跨平台或加载音频。
        void withinPlaybackWindow(window, NEXT_ADDRESS_BUDGET_MS, async (stage) => {
            const music = await this.getPlayableMusicItem(track);
            throwIfLxCancelled(stage.signal);
            return this.resolvePluginSource(music, attempt.quality, plugin.hash, stage, {
                exactSource: true,
                retryTransient: false,
            });
        }).then(
            (source) => {
                if (
                    this.nextAddress === attempt &&
                    !attempt.controller.signal.aborted &&
                    source.hash === plugin.hash &&
                    isSameMedia(source.music, track)
                ) {
                    attempt.ready = { ...source, prefetchedAddress: true };
                }
            },
            () => {},
        );
    }

    private async playTrack(
        task: PlaybackTask,
        track: IMusicItemSlim,
        options: {
            resumeAt: number;
            reuse?: TrackSource | null;
            restart?: boolean;
            prefetched?: TrackSource;
            failure?: { error: PlaybackStartError; source: TrackSource };
        },
    ): Promise<void> {
        const behavior = appConfig.getConfigByKey('playMusic.playError') ?? 'retry_with_source';
        const requestedQuality =
            options.reuse?.requestedQuality ??
            options.failure?.source.requestedQuality ??
            this.getRequestedQuality();
        const isLive = isRadioMedia(track);
        const failedHashes = new Set<string>();
        let rawMusic: Promise<IMusic.IMusicItem> | undefined;
        let originalMusic = this.playQueue.getRawItem(track) ?? (track as IMusic.IMusicItem);
        const loadTrack = () =>
            (rawMusic ??= withinPlaybackWindow(task, 1_500, () => this.getPlayableMusicItem(track))
                .catch(() => originalMusic)
                .then((music) => (originalMusic = music)));
        let initialHash = options.reuse?.hash ?? options.failure?.source.hash;
        const canTry = (hash: string) => hash !== initialHash && !failedHashes.has(hash);
        if (!options.reuse) store.set(playerStateAtom, PlayerState.Buffering);

        // 本地 WMA 首播转码使用独立预算，不占在线音源的 8s / 12s；
        // 失败时给出明确原因并停止，不退回在线同名音源。
        const wma =
            !options.reuse && !options.failure && !isLive
                ? await this.prepareLocalWmaTrack(track, task, loadTrack)
                : ({ state: 'skip' } as const);
        const preparedWma = wma.state === 'ready' ? wma.source : null;
        if (!this.isPlaybackTaskActive(task, track) || wma.state === 'cancelled') {
            preparedWma?.media.releaseLocalCache?.();
            return;
        }
        if (wma.state === 'failed') {
            this.playbackTask = null;
            task.controller.abort();
            this.finishPlaybackFailure(task, track, behavior, {
                status: 'failed',
                error: wma.error,
            });
            return;
        }
        const isWma =
            !!preparedWma ||
            options.reuse?.provider === 'local-wma' ||
            options.failure?.source.provider === 'local-wma';
        const shouldRecover = !isLive && !isWma && behavior === 'retry_with_source';
        let preparedSourceHandedOff = false;
        if (preparedWma) {
            // 转码耗时不计入起播预算，转码完成后重新给媒体起播留足时间。
            task.deadline = performance.now() + PLAYBACK_BUDGET_MS;
        }

        const result = await runPlaybackRecovery<TrackSource>({
            window: task,
            primary: options.failure
                ? undefined
                : async (stage) => {
                      if (preparedWma) return preparedWma;
                      if (options.reuse) return options.reuse;
                      const music = await loadTrack();
                      return this.resolveTrackSource(music, requestedQuality, stage, {
                          prefetched: options.prefetched,
                          onPluginAttempt: (hash) => {
                              initialHash = hash;
                          },
                      });
                  },
            failure: options.failure,
            alternatives: shouldRecover
                ? async (stage) => {
                      const music = await loadTrack();
                      throwIfLxCancelled(stage.signal);
                      return this.alternativeSources(music, task, canTry);
                  }
                : undefined,
            refresh: shouldRecover
                ? (source, stage) => this.refreshTrackSource(source, stage, task.id)
                : undefined,
            canUse: (source) => !source.hash || canTry(source.hash),
            onYieldPrimary: () => this.activeSource ?? undefined,
            onFailure: (error, source) => {
                if (source?.hash) failedHashes.add(source.hash);
                if (source && source === this.activeSource) this.audioController.clearSource();
                if (shouldRecover) store.set(playerStateAtom, PlayerState.Buffering);
                logPlayback(
                    'playback-attempt-failed',
                    {
                        actionId: task.id,
                        elapsedMs: Math.round(performance.now() - task.startedAt),
                        remainingMs: playbackTimeLeft(task),
                        provider: source?.provider,
                        hash: source?.hash,
                        failure:
                            error instanceof PlaybackStartError
                                ? { code: error.kind, media: summarizePlaybackError(error.issue) }
                                : describeLxFailure(error),
                    },
                    LogLevel.Warn,
                );
            },
            play: (source, stage) => {
                logPlayback('track-source-attempt', {
                    actionId: task.id,
                    provider: source.provider,
                    hash: source.hash,
                    alternate: source.alternate === true,
                    elapsedMs: Math.round(performance.now() - task.startedAt),
                });
                if (source === options.reuse && this.audioController.hasSource) {
                    if (options.restart && !isLive)
                        this.audioController.seekTo(task.seekPosition ?? 0);
                    return this.audioController.playUntilProgress(stage.signal);
                }
                throwIfLxCancelled(stage.signal);
                if (source === preparedWma) preparedSourceHandedOff = true;
                return this.startTrackSource(
                    source,
                    task.seekPosition ?? options.resumeAt,
                    stage.signal,
                );
            },
        }).finally(() => {
            if (!preparedSourceHandedOff) preparedWma?.media.releaseLocalCache?.();
        });

        if (!this.isPlaybackTaskActive(task, track) || result.status === 'cancelled') return;
        this.playbackTask = null;
        task.controller.abort();
        if (result.status === 'playing') {
            result.source.requestedQuality = requestedQuality;
            this.commitTrackSource(result.source, track, task);
            if (!this.historyPending && (options.reuse || options.failure)) return;
            const music = isSameMedia(result.source.music, track)
                ? result.source.music
                : originalMusic;
            this.setCurrentMusic(music, !options.reuse && !options.failure);
            if (this.historyPending) {
                this.historyPending = false;
                void addToRecentlyPlayed(music).catch(() => {});
                void this.enrichMusicInfo(music, true).catch(() => {});
            }
            return;
        }

        if (result.status === 'blocked') {
            logPlayback('playback-autoplay-blocked', { actionId: task.id });
            store.set(playerStateAtom, PlayerState.Paused);
            showToast(i18n.t('playback.autoplay_blocked'), { type: 'warn' });
            return;
        }
        this.finishPlaybackFailure(
            task,
            track,
            behavior,
            isWma ? { status: 'failed', error: new WmaPlaybackError(WmaCode.Io) } : result,
        );
    }

    private async startTrackSource(
        source: TrackSource,
        position: number,
        signal: AbortSignal,
    ): Promise<void> {
        throwIfLxCancelled(signal);
        this.loadTrackSource(source, position);
        store.set(playerStateAtom, PlayerState.Buffering);
        return this.audioController.playUntilProgress(signal);
    }

    private loadTrackSource(source: TrackSource, position: number): void {
        this.activeSource = source;
        this.audioController.setTrackSource(source.media, source.music);
        this.audioController.setSpeed(isRadioMedia(source.music) ? 1 : store.get(speedAtom));
        if (position > 0 && !isRadioMedia(source.music)) this.audioController.seekTo(position);
    }

    private commitTrackSource(
        source: TrackSource,
        track: IMusicItemSlim,
        task: PlaybackTask,
    ): void {
        const previous = this.announcedSource;
        const sourceChanged =
            !previous ||
            previous.provider !== source.provider ||
            previous.hash !== source.hash ||
            !isSameMedia(previous.music, source.music);
        this.announcedSource = source;
        this.markPlaybackSource(source, track.platform, sourceChanged);
        logPlayback('track-playing', {
            actionId: task.id,
            provider: source.provider,
            hash: source.hash,
            alternate: source.alternate === true,
            requestedQuality: source.requestedQuality,
            quality: source.media.quality,
            elapsedMs: Math.round(performance.now() - task.startedAt),
            autoAdvanceMs:
                task.autoAdvanceAt === undefined
                    ? undefined
                    : Math.round(performance.now() - task.autoAdvanceAt),
            ...(task.autoAdvanceAt === undefined
                ? {}
                : { prefetchedAddress: source.prefetchedAddress === true }),
        });
    }

    private finishPlaybackFailure(
        task: PlaybackTask,
        track: IMusicItemSlim,
        behavior: IAppConfig['playMusic.playError'],
        result: PlaybackRecoveryResult<TrackSource>,
    ): void {
        const stage = this.activeSource ? 'media' : 'resolve';
        this.activeSource = null;
        this.audioController.clearSource();
        store.set(playbackSourceAtom, null);
        store.set(playerStateAtom, PlayerState.Paused);
        if (isRadioMedia(track)) {
            showToast(i18n.t('radio.play_failed'), { type: 'warn' });
            return;
        }
        // 本地 WMA 失败有确定原因（编码不支持、受保护、读取失败等），
        // 直接展示具体原因，不当作可换源的在线音源处理。
        if (result.status === 'failed' && isWmaPlaybackError(result.error)) {
            const wma = result.error;
            this.consecutiveErrors = 0;
            logPlayback(
                'wma-playback-blocked',
                { actionId: task.id, code: wma.code, stage },
                LogLevel.Warn,
            );
            showToast(
                i18n.t('local_music.wma_play_failed', {
                    reason: i18n.t(wmaErrorMessageKey(wma.code)),
                }) as string,
                { type: 'warn' },
            );
            return;
        }
        this.consecutiveErrors = Math.min(this.consecutiveErrors + 1, this.MAX_CONSECUTIVE_ERRORS);
        const limitReached = this.consecutiveErrors === this.MAX_CONSECUTIVE_ERRORS;
        const timedOut =
            result.status === 'timeout' ||
            (result.status === 'failed' &&
                ((result.error instanceof PlaybackStartError && result.error.kind === 'timeout') ||
                    describeLxFailure(result.error).code === 'timeout'));
        const skip = behavior !== 'pause' && this.playQueue.queue.length > 1 && !limitReached;
        logPlayback(
            skip ? 'error-skip-next' : 'error-stop',
            {
                actionId: task.id,
                behavior,
                limitReached,
                consecutiveErrors: this.consecutiveErrors,
                stage,
                timedOut,
                elapsedMs: Math.round(performance.now() - task.startedAt),
            },
            LogLevel.Warn,
        );
        if (skip) {
            void this.skipToNext();
        } else {
            showToast(i18n.t(timedOut ? 'playback.start_timeout' : 'playback.source_unavailable'), {
                type: 'warn',
            });
        }
    }

    private alternativeSources(
        music: IMusic.IMusicItem,
        task: PlaybackTask,
        canTry: (hash: string) => boolean,
    ): PlaybackSourceJob<TrackSource>[] {
        const original = pluginManager.getPluginByPlatform(music.platform);
        const sameCatalog = (plugin: IPlugin.IPluginDelegate) =>
            canReuseMusicId(music.platform, plugin, original);
        return pluginManager
            .getSortedSupportedPlugin('getMediaSource')
            .filter(
                (plugin) =>
                    plugin.platform !== LOCAL_PLUGIN_NAME &&
                    canTry(plugin.hash) &&
                    (sameCatalog(plugin) ||
                        (plugin.supportedMethod.includes('search') &&
                            (!plugin.supportedSearchType ||
                                plugin.supportedSearchType.includes('music')))),
            )
            .sort((left, right) => Number(sameCatalog(right)) - Number(sameCatalog(left)))
            .map((plugin) => async (window) => {
                if (!canTry(plugin.hash)) return null;
                const startedAt = performance.now();
                logPlayback('retry-start', {
                    actionId: task.id,
                    hash: plugin.hash,
                    sameCatalog: sameCatalog(plugin),
                });
                try {
                    const candidate = sameCatalog(plugin)
                        ? music
                        : await findMatchingMusicOnPlugin(
                              music,
                              plugin,
                              Math.min(SOURCE_MATCH_TIMEOUT_MS, playbackTimeLeft(window)),
                              (params) => pluginManager.callPluginMethod(params),
                              window.signal,
                          );
                    throwIfLxCancelled(window.signal);
                    if (!candidate) {
                        logPlayback('retry-no-match', { actionId: task.id, hash: plugin.hash });
                        return null;
                    }
                    const source = await withinPlaybackWindow(
                        window,
                        SOURCE_RECOVERY_ATTEMPT_MS,
                        (stage) =>
                            this.resolvePluginSource(candidate, 'standard', plugin.hash, stage, {
                                exactSource: true,
                            }),
                    );
                    logPlayback('retry-source-ready', {
                        actionId: task.id,
                        hash: plugin.hash,
                        elapsedMs: Math.round(performance.now() - startedAt),
                    });
                    return { ...source, alternate: true };
                } catch (error) {
                    if (!window.signal.aborted)
                        logPlayback(
                            'retry-failed',
                            {
                                actionId: task.id,
                                hash: plugin.hash,
                                failure: describeLxFailure(error),
                                elapsedMs: Math.round(performance.now() - startedAt),
                            },
                            LogLevel.Warn,
                        );
                    return null;
                }
            });
    }

    private async refreshTrackSource(
        source: TrackSource,
        window: PlaybackWindow,
        actionId: number,
    ): Promise<TrackSource | null> {
        if (
            source.provider === 'downloaded' ||
            source.provider === 'radio' ||
            source.music.platform === LOCAL_PLUGIN_NAME
        )
            return null;
        logPlayback('retry-refresh-source', {
            actionId,
            provider: source.provider,
            hash: source.hash,
        });
        const quality =
            source.media.quality ?? source.requestedQuality ?? this.getRequestedQuality();
        if (source.provider === 'netease-account') {
            const result = await neteaseAccount.getMusicUrl(String(source.music.id), quality);
            return result?.url ? { ...source, media: { ...source.media, ...result } } : null;
        }
        if (!source.hash) return null;
        const refreshed = await this.resolvePluginSource(
            source.music,
            quality,
            source.hash,
            window,
            {
                exactSource: true,
                fixedQuality: true,
            },
        );
        return { ...refreshed, alternate: source.alternate };
    }

    private async getPlayableMusicItem(musicItem: IMusicItemSlim): Promise<IMusic.IMusicItem> {
        const fullItem =
            (await musicSheet
                .getRawMusicItem(musicItem.platform, musicItem.id)
                .catch((): null => null)) ?? this.playQueue.getRawItem(musicItem);

        return fullItem ?? (musicItem as IMusic.IMusicItem);
    }

    /**
     * 记录实际播放来源，供播放栏展示。
     * 自动换源时额外弹出提示，避免用户误以为播放的是原平台歌曲。
     */
    private markPlaybackSource(
        source: TrackSource,
        originalPlatform: string,
        announce: boolean,
    ): void {
        const platform = source.media.sourcePlatform ?? source.music.platform;
        const fallback = originalPlatform !== platform;
        store.set(playbackSourceAtom, {
            platform,
            fallback,
            originalPlatform,
            requestedQuality: source.requestedQuality,
            resolvedQuality: source.media.quality,
            provider: source.provider,
            alternate: source.alternate === true,
        });
        if (!announce) return;
        if (fallback) {
            showToast(
                i18n.t('playback.source_fallback_toast', {
                    original: originalPlatform,
                    platform,
                }) as string,
                { type: 'warn', duration: 5000 },
            );
        } else if (source.alternate) {
            showToast(i18n.t('playback.source_same_catalog_toast'));
        }
    }

    /**
     * 向插件请求补充元数据（如本地歌的内嵌封面），成功时更新当前歌曲。
     * 已下载/本地文件曲目优先读取内嵌标签与本地封面，在线结果只补空。
     * 仅当仍是同一首歌时才落地，避免异步结果覆盖后切换的歌曲。
     */
    private async enrichMusicInfo(
        musicItem: IMusic.IMusicItem,
        updateHistory = false,
    ): Promise<void> {
        const actionId = this.playbackActionId;
        const localPath = await this.resolveEnrichLocalPath(musicItem);

        const onlineInfoPromise =
            musicItem.platform !== LOCAL_PLUGIN_NAME
                ? pluginManager
                      .callPluginMethod({
                          platform: musicItem.platform,
                          method: 'getMusicInfo',
                          args: [musicItem],
                      })
                      .catch((): null => null)
                : Promise.resolve(null);

        const localMetaPromise = localPath
            ? this.readLocalAudioMeta(localPath)
            : Promise.resolve(null);

        // 本地插件按 localPath 重新解析内嵌/同目录/手动封面，下载歌曲同样适用
        const localInfoPromise = localPath
            ? pluginManager
                  .callPluginMethod({
                      platform: LOCAL_PLUGIN_NAME,
                      method: 'getMusicInfo',
                      args: [{ ...musicItem, localPath }],
                  })
                  .catch((): null => null)
            : Promise.resolve(null);

        const [onlineInfo, localMeta, localInfo] = await Promise.all([
            onlineInfoPromise,
            localMetaPromise,
            localInfoPromise,
        ]);
        if (actionId !== this.playbackActionId || !this.isCurrentMusic(musicItem)) return;

        const onlinePatch =
            onlineInfo && typeof onlineInfo === 'object' && !Array.isArray(onlineInfo)
                ? (onlineInfo as Partial<IMusic.IMusicItem>)
                : null;
        const enriched = localPath
            ? mergeLocalFirstInfo(musicItem, localMeta, localInfo, onlinePatch)
            : {
                  ...musicItem,
                  ...(onlinePatch ?? {}),
                  platform: musicItem.platform,
                  id: musicItem.id,
              };
        this.setCurrentMusic(enriched, false);
        if (updateHistory && !musicItem.artwork && enriched.artwork) {
            addToRecentlyPlayed(enriched).catch(() => {});
        }
    }

    /** 解析可读的本地文件路径：本地歌曲直接取，下载歌曲回退到下载记录 / mediaMeta */
    private async resolveEnrichLocalPath(musicItem: IMusic.IMusicItem): Promise<string | null> {
        const direct = resolveLocalPathOf(musicItem);
        if (direct) return direct;
        if (musicItem.platform === LOCAL_PLUGIN_NAME) return null;

        const downloaded = downloadManager.isDownloaded({
            platform: musicItem.platform,
            id: String(musicItem.id),
        });
        if (downloaded?.path) return downloaded.path;
        try {
            const meta = await mediaMeta.getMeta(musicItem.platform, String(musicItem.id));
            const path = meta?.downloadData?.path;
            return typeof path === 'string' && path ? path : null;
        } catch {
            return null;
        }
    }

    /** 读取文件内嵌标签；失败时返回 null，由调用方保留已有展示字段 */
    private async readLocalAudioMeta(filePath: string): Promise<ILocalAudioMeta | null> {
        try {
            return (await tauriInvoke<ILocalAudioMeta>('local_parse_meta', { filePath })) ?? null;
        } catch {
            return null;
        }
    }

    /**
     * 本地曲库重扫后刷新播放队列与当前歌曲的展示快照。
     * 持久化快照由 localMusicStore 回写 musicSheetStore，这里负责内存队列与当前歌曲。
     */
    private async refreshLocalLibrarySnapshots(): Promise<void> {
        try {
            await this.playQueue.refreshFromStorage();
        } catch {
            /* 队列重载失败时保留内存快照 */
        }

        const current = store.get(currentMusicAtom);
        if (!current || isRadioMedia(current)) return;
        try {
            const allItems = await localMusic.getAllMusicItems();
            const matched = allItems.find((item) => isSameMedia(item, current));
            if (!matched) return;

            const cachedRaw = this.playQueue.getRawItem(current);
            const savedRaw = syncKV.get('player.currentMusic');
            const raw = cachedRaw ?? (savedRaw && isSameMedia(savedRaw, current) ? savedRaw : null);
            const next: IMusic.IMusicItem = {
                ...(raw ?? (current as IMusic.IMusicItem)),
                title: pickMetaText(matched.title, current.title) ?? current.title,
                artist: pickMetaText(matched.artist, current.artist) ?? current.artist,
                album: pickMetaText(matched.album, current.album) ?? current.album ?? '',
            };
            const duration = pickPositiveNumber(matched.duration, current.duration);
            if (duration !== undefined) next.duration = duration;
            for (const field of ['albumArtist', 'year', 'track', 'disc', 'genre'] as const) {
                const value = matched[field];
                if (value !== undefined && value !== null && value !== '') next[field] = value;
            }
            if (matched.artwork) next.artwork = matched.artwork;
            this.setCurrentMusic(next, false);
        } catch {
            /* 曲库读取失败不影响播放 */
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
        const controller = new AbortController();
        this.restoreController = controller;
        try {
            const window = {
                signal: controller.signal,
                deadline: performance.now() + TRACK_RESOLVE_BUDGET_MS,
            };
            const source = await withinPlaybackWindow(
                window,
                TRACK_RESOLVE_BUDGET_MS,
                async (stage) => {
                    const music =
                        (await musicSheet.getRawMusicItem(savedMusic.platform, savedMusic.id)) ??
                        savedMusic;
                    throwIfLxCancelled(stage.signal);
                    void this.lyricManager.fetchLyric(music).catch(() => {});
                    void this.enrichMusicInfo(music).catch(() => {});
                    return this.resolveTrackSource(music, quality, stage);
                },
            );
            if (source && !controller.signal.aborted && this.isCurrentMusic(savedMusic)) {
                // 启动时只预加载，不把地址就绪当作已切换或已播放。
                this.loadTrackSource(source, savedProgress);
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                logPlayback(
                    'restore-source-failed',
                    { failure: describeLxFailure(error) },
                    LogLevel.Warn,
                );
            }
        } finally {
            if (this.restoreController === controller) this.restoreController = null;
        }
    }

    /**
     * 尝试使用已下载的本地文件作为音源。
     * @returns 成功时返回 IMediaSourceResult；文件不存在或未下载时返回 null
     */
    private async tryLocalSource(
        musicItem: { platform: string; id: string },
        targetQuality: IMusic.IQualityKey | undefined,
        signal: AbortSignal,
    ): Promise<IResolvedMediaSource | null> {
        const downloaded = downloadManager.isDownloaded(musicItem);
        if (!downloaded) return null;

        // 指定了目标音质时，仅在音质匹配时使用本地文件
        if (targetQuality && downloaded.quality !== targetQuality) return null;

        // 校验文件是否仍存在（用户可能手动删除）
        const exists = await fsUtil.isFile(downloaded.path);
        throwIfLxCancelled(signal);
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

    private resolveTrackSource(
        music: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        window: PlaybackWindow,
        options: {
            explicitQuality?: boolean;
            prefetched?: TrackSource;
            onPluginAttempt?: (hash: string) => void;
        } = {},
    ): Promise<TrackSource | null> {
        // 本地 WMA 由 playTrack 的独立转码路径处理；启动恢复等在线预算内的调用
        // 不在这里触发长转码，否则会被 8s 预算取消。
        if (music.platform === LOCAL_PLUGIN_NAME && isWmaPath(resolveLocalPathOf(music) ?? '')) {
            return Promise.resolve(null);
        }
        return withinPlaybackWindow(window, TRACK_RESOLVE_BUDGET_MS, async (stage) => {
            if (isRadioMedia(music)) {
                const [stream] = await resolveStationStreams(music);
                return stream
                    ? { media: { ...stream, publicOnly: true }, music, provider: 'radio' }
                    : null;
            }
            const local = await this.tryLocalSource(
                music,
                options.explicitQuality ? quality : undefined,
                stage.signal,
            );
            if (local)
                return { media: local, music, provider: 'downloaded', requestedQuality: quality };
            if (music.platform === 'wy') {
                const account = await withinPlaybackWindow(stage, ACCOUNT_RESOLVE_BUDGET_MS, () =>
                    neteaseAccount.getMusicUrl(String(music.id), quality),
                ).catch((error: unknown): null => {
                    if (!stage.signal.aborted)
                        logPlayback(
                            'resolve-account-failed',
                            { failure: describeLxFailure(error) },
                            LogLevel.Warn,
                        );
                    return null;
                });
                if (account?.url && (!options.explicitQuality || account.quality === quality)) {
                    return {
                        media: account,
                        music,
                        provider: 'netease-account',
                        requestedQuality: quality,
                    };
                }
            }
            throwIfLxCancelled(stage.signal);
            const plugin = this.getPreferredPlugin(music.platform);
            if (!plugin) {
                throw new LxRuntimeError({ code: 'plugin-not-found' });
            }
            const prefetched = options.prefetched;
            if (
                prefetched?.hash === plugin.hash &&
                prefetched.requestedQuality === quality &&
                isSameMedia(prefetched.music, music)
            ) {
                options.onPluginAttempt?.(plugin.hash);
                return prefetched;
            }
            return this.resolvePluginSource(music, quality, plugin.hash, stage, {
                onPluginAttempt: options.onPluginAttempt,
                fixedQuality: options.explicitQuality && music.platform !== LOCAL_PLUGIN_NAME,
            });
        });
    }

    private getPreferredPlugin(platform: string): IPlugin.IPluginDelegate | undefined {
        const preferred = pluginManager.getPluginByPlatform(platform);
        const enabled = pluginManager.getSortedSupportedPlugin('getMediaSource');
        return (
            enabled.find((candidate) => candidate.hash === preferred?.hash) ??
            enabled.find((candidate) => canReuseMusicId(platform, candidate, preferred))
        );
    }

    private async resolvePluginSource(
        music: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        hash: string,
        window: PlaybackWindow,
        options: {
            exactSource?: boolean;
            fixedQuality?: boolean;
            retryTransient?: boolean;
            onPluginAttempt?: (hash: string) => void;
        } = {},
    ): Promise<TrackSource> {
        throwIfLxCancelled(window.signal);
        const budgetMs = playbackTimeLeft(window);
        if (!budgetMs) throw new PlaybackStartError('timeout');
        const startedAt = performance.now();
        let failure: LxMediaFailure | undefined;
        const result = await pluginManager.adapters.getMediaSource({
            hash,
            musicItem: music,
            quality,
            qualityOrder: options.fixedQuality ? [quality] : QUALITY_KEYS,
            qualityFallbackOrder: this.getQualityFallbackOrder(),
            retryTransient: options.retryTransient ?? !options.fixedQuality,
            exactSource: options.exactSource,
            budgetMs,
            signal: window.signal,
            onPluginAttempt: options.onPluginAttempt,
            onFailure: (detail) => {
                failure = detail;
            },
        });
        throwIfLxCancelled(window.signal);
        logPlayback('resolve-result', {
            hash,
            requestedQuality: quality,
            resolvedQuality: result?.quality,
            hasSource: !!result?.url,
            failure,
            elapsedMs: Math.round(performance.now() - startedAt),
        });
        if (!result?.url) throw new LxRuntimeError(failure ?? { code: 'no-url' });
        const { resolvedPluginHash, sourceMusic, ...media } = result;
        return {
            media,
            music: sourceMusic ?? music,
            provider: 'plugin',
            hash: resolvedPluginHash ?? hash,
            requestedQuality: quality,
        };
    }

    /**
     * 本地 WMA 首播转码：独立于在线音源预算，切歌/暂停时取消。
     * 非 WMA 本地文件返回 `skip`，走原有插件链路。
     */
    private async prepareLocalWmaTrack(
        track: IMusicItemSlim,
        task: PlaybackTask,
        loadTrack: () => Promise<IMusic.IMusicItem>,
    ): Promise<
        | { state: 'skip' }
        | { state: 'cancelled' }
        | { state: 'failed'; error: WmaPlaybackError }
        | { state: 'ready'; source: TrackSource }
    > {
        if (track.platform !== LOCAL_PLUGIN_NAME) return { state: 'skip' };
        let music: IMusic.IMusicItem;
        try {
            music = await loadTrack();
        } catch {
            return { state: 'skip' };
        }
        const localPath = resolveLocalPathOf(music);
        if (!localPath || !isWmaPath(localPath)) return { state: 'skip' };

        if (task.signal.aborted) return { state: 'cancelled' };
        const taskId = `wma:${playbackSessionId}:${task.id}`;
        const scope = new AbortController();
        const abort = () => scope.abort();
        task.controller.signal.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => scope.abort(), WMA_PREPARE_TIMEOUT_MS);
        try {
            logPlayback('wma-prepare-start', { actionId: task.id });
            const { url, release } = await prepareWmaSource(localPath, {
                taskId,
                deps: wmaDeps,
                signal: scope.signal,
            });
            if (scope.signal.aborted) {
                release();
                if (task.signal.aborted) return { state: 'cancelled' };
                return { state: 'failed', error: new WmaPlaybackError(WmaCode.Timeout) };
            }
            logPlayback('wma-prepare-ready', { actionId: task.id });
            return {
                state: 'ready',
                source: {
                    media: { url, releaseLocalCache: release },
                    music,
                    provider: 'local-wma',
                },
            };
        } catch (error) {
            if (task.controller.signal.aborted) return { state: 'cancelled' };
            return {
                state: 'failed',
                error: scope.signal.aborted
                    ? new WmaPlaybackError(WmaCode.Timeout)
                    : toWmaPlaybackError(error),
            };
        } finally {
            clearTimeout(timer);
            task.controller.signal.removeEventListener('abort', abort);
        }
    }

    /** 获取音质回退策略，'skip' 降级为 'lower' */
    private getQualityFallbackOrder(): 'higher' | 'lower' {
        const config = appConfig.getConfigByKey('playMusic.whenQualityMissing');
        return config === 'higher' ? 'higher' : 'lower';
    }

    /**
     * 按当前配置决定是否挂载 devicechange 监听。
     *
     * 只要触碰 navigator.mediaDevices（含仅注册 devicechange），Chromium 就会拉起
     * 常驻的 VideoCaptureService 进程并持有额外内存（PROJECT_RULES 1.4，实测约 8.5MB）。
     * 播放器只在用户确实选了非默认输出设备时才需要感知设备断开，因此改为懒挂载；
     * 未配置设备时原本的监听也会在内部直接 return，行为完全等价。
     */
    private syncDeviceChangeListener(): void {
        const deviceId = appConfig.getConfigByKey('playMusic.audioOutputDevice')?.deviceId;
        const shouldListen = !!deviceId && deviceId !== 'default';

        if (shouldListen && !this.deviceChangeHandler) {
            const handler: () => void = () => {
                void this.handleDeviceChange();
            };
            this.deviceChangeHandler = handler;
            navigator.mediaDevices?.addEventListener('devicechange', handler);
            return;
        }

        if (!shouldListen && this.deviceChangeHandler) {
            navigator.mediaDevices?.removeEventListener('devicechange', this.deviceChangeHandler);
            this.deviceChangeHandler = null;
        }
    }

    /** 已配置的输出设备被拔出时，按设置回落默认设备或暂停 */
    private async handleDeviceChange(): Promise<void> {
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

                const behavior = appConfig.getConfigByKey('playMusic.whenDeviceRemoved') ?? 'play';
                if (behavior === 'pause') {
                    this.pause();
                }
            }
        } catch {
            /* enumerateDevices 失败时静默忽略 */
        }
    }
}

// ─── 单例导出 ───

const trackPlayer = new TrackPlayer();
export default trackPlayer;
