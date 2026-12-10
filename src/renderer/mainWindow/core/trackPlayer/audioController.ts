/**
 * AudioController — IAudioController 接口 + WebAudioController 实现
 *
 * 底层音频播放抽象，面向接口编程。
 * 当前实现：WebAudioController（HTMLAudioElement + HLS）
 * 未来扩展：MpvAudioController 等
 */
import EventEmitter from 'eventemitter3';
import Hls from 'hls.js';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import { PlayerState, ErrorReason, LogLevel } from '@common/constant';
import { chooseHlsPlayback } from '@common/hlsPlayback';
import requestForwarder from '@infra/requestForwarder/renderer';
import { isWindowsHost } from '@infra/tauriBridge/bridges/data/pathUtils';
import { LxRuntimeError } from '@infra/pluginManager/common/lxRuntime';
import { PlaybackStartError, type PlaybackMediaIssue } from './playbackRecovery';
import type { IResolvedMediaSource } from './types';
import { probeAudioStreamSpec, type AudioStreamSpec } from './streamSpec';
import {
    logPlayback,
    playbackSessionId,
    summarizeSource,
    summarizePlaybackError,
} from './diagnostics';

// ─── 事件类型 ───

export interface IAudioControllerEvents {
    /** 播放状态变化 */
    stateChange: (state: PlayerState) => void;
    /** 播放进度更新 */
    timeUpdate: (progress: { currentTime: number; duration: number }) => void;
    /** 播放结束 */
    ended: () => void;
    /** 播放错误 */
    error: (reason: ErrorReason, detail: PlaybackMediaIssue) => void;
    /** 媒体首播，与 URL 解析、canplay 分开。 */
    started: () => void;
    /** 首次确认播放时间推进，拖动进度不算。 */
    progressed: () => void;
    blocked: () => void;
    /** 音量变化 */
    volumeChange: (volume: number) => void;
    /** 速度变化 */
    speedChange: (speed: number) => void;
}

// ─── 接口定义 ───

/** 音频控制器接口 — 所有实现必须遵守 */
export interface IAudioController extends EventEmitter<IAudioControllerEvents> {
    /** 预准备（设置 MediaSession metadata，清空旧音源） */
    prepareTrack(musicItem: IMusicItemSlim): void;
    /** 设置音源并可选自动播放 */
    setTrackSource(source: IResolvedMediaSource, musicItem: IMusic.IMusicItem): void;
    /** 必须收到 playing 且播放时间推进，才能确认当前线路可用。 */
    playUntilProgress(signal: AbortSignal): Promise<void>;
    readStreamSpec(signal: AbortSignal): Promise<AudioStreamSpec | null>;
    clearSource(): void;
    pause(): void;
    seekTo(seconds: number): void;
    reset(): void;
    destroy(): void;

    setVolume(volume: number): void;
    setSpeed(speed: number): void;
    setSinkId(deviceId: string): Promise<void>;

    readonly playerState: PlayerState;
    readonly currentTime: number;
    readonly hasSource: boolean;
}

// ─── WebAudioController 实现 ───

class WebAudioController extends EventEmitter<IAudioControllerEvents> implements IAudioController {
    private audio: HTMLAudioElement;
    private hls: Hls | null = null;
    private _playerState: PlayerState = PlayerState.None;
    private _sourceId = 0; // fetch 竞态守卫
    private playRequestId = 0;
    private sourceFetch: AbortController | null = null;
    private releaseLocalCache: (() => void) | undefined;
    private streamProbeUrl: string | null = null;
    private _currentBlobUrl: string | null = null; // 追踪 blob URL 防止内存泄漏
    private playRequested = false;
    private sourceFailed = false;
    private observedPlaying = false;
    private confirmedProgress = false;
    private pendingSeek: number | null = null;
    private progressTimer: ReturnType<typeof setInterval> | null = null;
    private lastPlaybackTime = 0;
    private lastProgressAt = 0;
    private lastHeartbeatAt = 0;
    private sourceAssignedAt = 0;
    private diagnosticPlatform?: string;
    private diagnosticSource: ReturnType<typeof summarizeSource> | null = null;
    private readonly START_PROGRESS_TIMEOUT = 2_000;
    private readonly STALL_TIMEOUT = 12_000;

    get playerState(): PlayerState {
        return this._playerState;
    }

    /** 歌词逐帧读取真实媒体时钟，避免按 timeupdate 间隔猜测逐字位置。 */
    get currentTime(): number {
        return this.pendingSeek ?? this.audio.currentTime;
    }

    get hasSource(): boolean {
        return !this.sourceFailed && !!this.audio.src && this.audio.src !== location.href;
    }

    constructor() {
        super();
        this.audio = new Audio();
        this.audio.preload = 'auto';
        this.audio.controls = false;
        this.bindEvents();
    }

    prepareTrack(musicItem: IMusicItemSlim): void {
        this.diagnosticPlatform = musicItem.platform;
        this.diagnosticSource = null;
        this.logAudio('prepare-track');
        if (isWindowsHost() && navigator.mediaSession && typeof MediaMetadata === 'function') {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: musicItem.title,
                artist: musicItem.artist,
                album: musicItem.album ?? undefined,
                artwork: musicItem.artwork ? [{ src: musicItem.artwork }] : undefined,
            });
        }
        this.clearSource();
        this.setPlayerState(PlayerState.None);
        this.setMediaSessionState('none');
    }

    setTrackSource(source: IResolvedMediaSource, musicItem: IMusic.IMusicItem): void {
        this.clearSource();
        this.releaseLocalCache = source.releaseLocalCache;
        const sourceId = this._sourceId;
        this.diagnosticPlatform = musicItem.platform;
        this.diagnosticSource = summarizeSource(source.url);
        this.sourceAssignedAt = performance.now();
        this.lastHeartbeatAt = this.sourceAssignedAt;
        this.logAudio('source-assigned', {
            quality: source.quality,
            isHls: this.isHls(source),
            hasHeaders: !!source.headers || !!source.userAgent,
        });
        // 从 URL 的 userinfo 部分提取 Basic Auth（如 http://user:pass@host/...）
        const { cleanUrl: url, authHeader } = this.extractBasicAuth(source.url!);
        let headers = this.buildHeaders(source);
        if (authHeader) {
            if (!headers) headers = {};
            headers['Authorization'] = authHeader;
        }

        // HLS 支持
        if (this.isHls(source)) {
            const route = chooseHlsPlayback(this.audio, Hls.isSupported(), !!headers);
            if (route === 'mse') {
                this.initHls(() => {
                    if (this._sourceId !== sourceId || !this.playRequested) return;
                    this.playAudio();
                });
                if (headers) {
                    // HLS 请求由 hls.js 直连；相对分片必须保持原始清单 URL 作为解析基址。
                    this.hls!.config.xhrSetup = (xhr: XMLHttpRequest) => {
                        for (const [key, value] of Object.entries(headers)) {
                            xhr.setRequestHeader(key, value);
                        }
                    };
                }
                this.logAudio('source-route', { route: 'hls', hasHeaders: !!headers });
                this.hls!.loadSource(url);
            } else if (route === 'native') {
                // 保留原清单 URL，避免分片相对路径解析到本地转发服务。
                this.logAudio('source-route', { route: 'hls-native' });
                this.audio.src = url;
            } else {
                this.sourceFailed = true;
                throw new PlaybackStartError('media', { kind: 'unsupported-resource' });
            }
            return;
        }

        // 远程非 HLS：通过代理服务器播放，代理负责附加 headers 和跟随重定向。
        if (requestForwarder.isProxyRequired(url)) {
            const proxyUrl = requestForwarder.buildProxyUrl(
                url,
                headers ?? undefined,
                source.publicOnly === true,
                `${playbackSessionId}:${sourceId}`,
            );
            if (proxyUrl !== url) {
                this.logAudio('source-route', { route: 'forwarder', hasHeaders: !!headers });
                if (!source.publicOnly)
                    this.streamProbeUrl = requestForwarder.buildProxyUrl(url, headers ?? undefined);
                this.audio.src = proxyUrl;
                return;
            }

            if (!headers) {
                this.logAudio('source-route', { route: 'direct', forwarderReady: false });
                this.audio.src = url;
                return;
            }

            // 代理不可用且需要 headers 时，降级到 fetch。
            this.logAudio('source-route', { route: 'fetch-blob', forwarderReady: false });
            const controller = new AbortController();
            this.sourceFetch = controller;
            fetch(url, { method: 'GET', headers, signal: controller.signal })
                .then((res) => {
                    if (this._sourceId === sourceId) {
                        this.logAudio('fetch-response', { status: res.status });
                    }
                    if (!res.ok) {
                        throw new PlaybackStartError('media', {
                            kind: 'fetch-error',
                            status: res.status,
                            network: res.status >= 500,
                        });
                    }
                    return res.blob();
                })
                .then((blob) => {
                    // 竞态守卫：fetch 期间可能已切歌
                    if (this._sourceId !== sourceId || this.sourceFailed) return;
                    this.logAudio('fetch-complete', { bytes: blob.size });
                    this._currentBlobUrl = URL.createObjectURL(blob);
                    this.audio.src = this._currentBlobUrl;
                    if (this.playRequested) this.playAudio();
                })
                .catch((err) => {
                    if (this._sourceId !== sourceId || controller.signal.aborted) return;
                    const issue =
                        err instanceof PlaybackStartError && err.issue
                            ? err.issue
                            : { kind: 'fetch-error' as const, network: true };
                    this.failPlayback(ErrorReason.EmptyResource, issue);
                })
                .finally(() => {
                    if (this.sourceFetch === controller) this.sourceFetch = null;
                });
            return;
        }

        this.logAudio('source-route', { route: 'direct' });
        this.audio.src = url;
    }

    playUntilProgress(signal: AbortSignal): Promise<void> {
        if (signal.aborted) return Promise.reject(new LxRuntimeError({ code: 'cancelled' }));
        if (
            this.playRequested &&
            this._playerState === PlayerState.Playing &&
            !this.audio.paused &&
            this.confirmedProgress
        ) {
            return Promise.resolve();
        }
        if (this.sourceFailed)
            return Promise.reject(new PlaybackStartError('media', { kind: 'media-error' }));
        return new Promise((resolve, reject) => {
            const sourceId = this._sourceId;
            let confirmTimer: ReturnType<typeof setTimeout> | undefined;
            const dispose = () => {
                if (confirmTimer !== undefined) clearTimeout(confirmTimer);
                this.off('started', started);
                this.off('progressed', confirmed);
                this.off('error', failed);
                this.off('blocked', blocked);
                signal.removeEventListener('abort', cancel);
            };
            const started = () => {
                if (this.confirmedProgress) {
                    confirmed();
                    return;
                }
                if (confirmTimer !== undefined) return;
                const requestId = this.playRequestId;
                confirmTimer = setTimeout(() => {
                    if (
                        this._sourceId === sourceId &&
                        this.playRequestId === requestId &&
                        this.playRequested &&
                        !this.confirmedProgress &&
                        !this.audio.seeking &&
                        this.pendingSeek === null
                    ) {
                        this.failPlayback(ErrorReason.EmptyResource, {
                            kind: 'startup-no-progress',
                        });
                    }
                }, this.START_PROGRESS_TIMEOUT);
            };
            const confirmed = () => {
                dispose();
                resolve();
            };
            const failed: IAudioControllerEvents['error'] = (_reason, issue) => {
                dispose();
                reject(new PlaybackStartError('media', issue));
            };
            const blocked = () => {
                dispose();
                reject(new PlaybackStartError('blocked'));
            };
            const cancel = () => {
                dispose();
                if (this._sourceId === sourceId) this.clearSource();
                reject(new LxRuntimeError({ code: 'cancelled' }));
            };
            this.on('started', started);
            this.on('progressed', confirmed);
            this.on('error', failed);
            this.on('blocked', blocked);
            signal.addEventListener('abort', cancel, { once: true });
            if (this.observedPlaying && this.playRequested && !this.confirmedProgress) started();
            try {
                this.play();
            } catch (error) {
                dispose();
                this.clearSource();
                reject(error);
            }
        });
    }

    pause(): void {
        this.logAudio('pause-request');
        this.playRequestId++;
        this.playRequested = false;
        this.stopProgressWatch();
        this.audio.pause();
        this.setPlayerState(PlayerState.Paused);
        this.setMediaSessionState('paused');
    }

    async readStreamSpec(signal: AbortSignal): Promise<AudioStreamSpec | null> {
        if (!this.streamProbeUrl || !this.confirmedProgress) return null;
        const sourceId = this._sourceId;
        const spec = await probeAudioStreamSpec(this.streamProbeUrl, signal);
        return sourceId === this._sourceId ? spec : null;
    }

    seekTo(seconds: number): void {
        if (!isFinite(seconds)) return;
        this.logAudio('seek-request', { targetTime: seconds });
        // 换源后 metadata 尚未到达，先保存进度，避免续播位置丢失。
        this.pendingSeek = Math.max(0, seconds);
        this.applyPendingSeek();
        this.markPlaybackProgress();
    }

    setVolume(volume: number): void {
        this.audio.volume = Math.max(0, Math.min(1, volume));
    }

    setSpeed(speed: number): void {
        this.audio.defaultPlaybackRate = speed;
        this.audio.playbackRate = speed;
    }

    setSinkId(deviceId: string): Promise<void> {
        if (typeof this.audio.setSinkId !== 'function') return Promise.resolve();
        return this.audio.setSinkId(deviceId);
    }

    clearSource(): void {
        const hadMedia = this.audio.hasAttribute('src');
        this._sourceId++;
        this.playRequestId++;
        this.playRequested = false;
        this.sourceFailed = false;
        this.observedPlaying = false;
        this.confirmedProgress = false;
        this.pendingSeek = null;
        this.stopProgressWatch();
        this.sourceFetch?.abort();
        this.sourceFetch = null;
        this.streamProbeUrl = null;
        this.destroyHls();
        this.revokeBlobUrl();
        this.audio.pause();
        if (hadMedia || this.audio.hasAttribute('src')) {
            this.audio.removeAttribute('src');
            // 停止旧地址的请求和待派发的媒体事件，再交给下一条线路。
            this.audio.load();
        }
        this.releaseLocalCache?.();
        this.releaseLocalCache = undefined;
        this.setPlayerState(PlayerState.Paused);
        this.setMediaSessionState('paused');
    }

    reset(): void {
        this.logAudio('reset');
        this.clearSource();
        this.setPlayerState(PlayerState.None);
        if (isWindowsHost() && navigator.mediaSession) navigator.mediaSession.metadata = null;
        this.setMediaSessionState('none');
    }

    destroy(): void {
        this.destroyHls();
        this.reset();
        this.removeAllListeners();
    }

    private setMediaSessionState(state: MediaSessionPlaybackState): void {
        if (isWindowsHost() && navigator.mediaSession) navigator.mediaSession.playbackState = state;
    }

    // ─── Private Methods ───

    private play(): void {
        this.logAudio('play-request');
        if (this.sourceFailed) return;
        if (!this.playRequested) {
            this.playRequestId++;
            this.playRequested = true;
            this.observedPlaying = false;
            this.confirmedProgress = false;
            this.startProgressWatch();
        }
        if (this.audio.paused || this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
            this.setPlayerState(PlayerState.Buffering);
        }
        if (this.hasSource) this.playAudio();
    }

    private bindEvents(): void {
        // 高频 timeupdate 不逐条写入；使用 30 秒心跳保留停止前的健康状态。
        for (const event of [
            'loadstart',
            'loadedmetadata',
            'loadeddata',
            'canplay',
            'playing',
            'pause',
            'waiting',
            'stalled',
            'seeking',
            'seeked',
            'ended',
            'abort',
            'emptied',
            'error',
        ]) {
            this.audio.addEventListener(event, () => this.logAudio(`media-${event}`));
        }
        this.audio.onplaying = () => {
            if (!this.playRequested || this.sourceFailed || this.audio.paused) return;
            if (!this.observedPlaying) this.markPlaybackProgress();
            this.observedPlaying = true;
            if (this.confirmedProgress) this.setPlayingState();
            this.emit('started');
        };

        this.audio.onpause = () => {
            if (
                !this.playRequested ||
                !this.observedPlaying ||
                !this.hasSource ||
                !this.audio.paused ||
                this.audio.ended
            )
                return;
            this.playRequestId++;
            this.playRequested = false;
            this.stopProgressWatch();
            this.setPlayerState(PlayerState.Paused);
            this.setMediaSessionState('paused');
        };

        this.audio.onwaiting = () => {
            if (this.playRequested) this.setPlayerState(PlayerState.Buffering);
        };
        this.audio.onstalled = () => {
            // stalled 也会在预加载或仍有足够缓冲时出现，不能立即判为音源失效。
            if (this.playRequested && this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
                this.setPlayerState(PlayerState.Buffering);
            }
        };
        this.audio.onseeking = () => this.markPlaybackProgress();
        this.audio.onseeked = () => this.markPlaybackProgress();
        this.audio.onloadedmetadata = () => this.applyPendingSeek();

        this.audio.onerror = () => {
            const code = this.audio.error?.code;
            if (!code || code === 1) return;
            this.failPlayback(ErrorReason.EmptyResource, {
                kind: 'media-error',
                code,
                network: code === 2,
            });
        };

        this.audio.ontimeupdate = () => {
            if (this.pendingSeek !== null || !this.hasSource) return;
            this.observeProgress();
            this.emit('timeUpdate', {
                currentTime: this.audio.currentTime,
                duration: this.audio.duration,
            });
        };

        this.audio.onended = () => {
            if (
                this.sourceFailed ||
                !this.playRequested ||
                !this.observedPlaying ||
                !this.audio.ended
            )
                return;
            const wasConfirmed = this.confirmedProgress;
            if (!wasConfirmed) this.observeProgress(true);
            if (!this.confirmedProgress) {
                this.failPlayback(ErrorReason.EmptyResource, { kind: 'startup-no-progress' });
                return;
            }
            this.playRequested = false;
            this.stopProgressWatch();
            this.setPlayerState(PlayerState.Paused);
            this.setMediaSessionState('paused');
            if (wasConfirmed) {
                this.emit('ended');
            } else {
                // 极短音频可能到 ended 才有第一段进度，先让本次起播确认，再自动切歌。
                const sourceId = this._sourceId;
                const requestId = this.playRequestId;
                setTimeout(() => {
                    if (
                        this._sourceId === sourceId &&
                        this.playRequestId === requestId &&
                        this.audio.ended
                    )
                        this.emit('ended');
                }, 0);
            }
        };

        this.audio.onvolumechange = () => {
            this.emit('volumeChange', this.audio.volume);
        };

        this.audio.onratechange = () => {
            this.emit('speedChange', this.audio.playbackRate);
        };
    }

    private setPlayerState(state: PlayerState): void {
        if (this._playerState !== state) {
            this.logAudio('state-change', { from: this._playerState, to: state });
            this._playerState = state;
            this.emit('stateChange', state);
        }
    }

    private setPlayingState(): void {
        this.setPlayerState(PlayerState.Playing);
        this.setMediaSessionState('playing');
    }

    private playAudio(): void {
        const sourceId = this._sourceId;
        const requestId = this.playRequestId;
        this.audio.play().catch((error: DOMException) => {
            if (
                this._sourceId !== sourceId ||
                this.playRequestId !== requestId ||
                !this.playRequested
            )
                return;
            this.logAudio('play-rejected', { error: summarizePlaybackError(error) }, LogLevel.Warn);
            // 切源/暂停导致的取消不是音源错误；自动播放限制也不能通过换源解决。
            if (error.name === 'AbortError') return;
            if (error.name === 'NotAllowedError') {
                this.pause();
                this.emit('blocked');
                return;
            }
            this.failPlayback(ErrorReason.EmptyResource, {
                kind: 'play-rejected',
                name: error.name,
            });
        });
    }

    private applyPendingSeek(): void {
        if (this.pendingSeek === null || this.audio.readyState === HTMLMediaElement.HAVE_NOTHING)
            return;
        this.audio.currentTime = Math.min(this.pendingSeek, this.audio.duration || Infinity);
        this.markPlaybackProgress();
        this.logAudio('seek-applied', { targetTime: this.pendingSeek });
        this.pendingSeek = null;
    }

    private markPlaybackProgress(): void {
        this.lastPlaybackTime = this.audio.currentTime;
        this.lastProgressAt = performance.now();
    }

    private observeProgress(atEnd = false): void {
        if (
            !this.playRequested ||
            (!atEnd && this.audio.paused) ||
            this.audio.seeking ||
            this.pendingSeek !== null
        )
            return;
        const delta = this.audio.currentTime - this.lastPlaybackTime;
        if (Math.abs(delta) <= 0.01) return;
        this.markPlaybackProgress();
        if (delta > 0 && this.observedPlaying && !this.confirmedProgress) {
            this.confirmedProgress = true;
            if (!atEnd) this.setPlayingState();
            this.emit('progressed');
        }
    }

    private startProgressWatch(): void {
        this.stopProgressWatch();
        this.markPlaybackProgress();
        const sourceId = this._sourceId;
        this.progressTimer = setInterval(() => {
            if (this._sourceId !== sourceId || !this.playRequested) return;
            if (performance.now() - this.lastHeartbeatAt >= 30_000) {
                this.lastHeartbeatAt = performance.now();
                this.logAudio('heartbeat');
            }
            this.observeProgress();
            // timeupdate 在卡住时仍可能触发，必须检查播放位置是否真的推进。
            if (
                this.confirmedProgress &&
                performance.now() - this.lastProgressAt >= this.STALL_TIMEOUT
            ) {
                this.failPlayback(ErrorReason.EmptyResource, { kind: 'playback-stalled' });
            }
        }, 1000);
    }

    private stopProgressWatch(): void {
        if (this.progressTimer !== null) {
            clearInterval(this.progressTimer);
            this.progressTimer = null;
        }
    }

    private failPlayback(reason: ErrorReason, detail: PlaybackMediaIssue): void {
        if (this.sourceFailed) return;
        const requested = this.playRequested;
        // 暂停前记录，避免内部 pause 覆盖失败瞬间的状态；不保存原始异常与 HLS data。
        this.logAudio(
            'playback-failed',
            { reason, error: summarizePlaybackError(detail) },
            LogLevel.Error,
        );
        this.sourceFailed = true;
        this.playRequested = false;
        this.stopProgressWatch();
        this.audio.pause();
        this.setPlayerState(PlayerState.Paused);
        this.setMediaSessionState('paused');
        if (requested) this.emit('error', reason, detail);
    }

    private logAudio(
        event: string,
        fields: Record<string, unknown> = {},
        level = LogLevel.Info,
    ): void {
        // 所有字段均显式选取；不读取 audio.src/currentSrc、MediaError.message 或 headers。
        const ranges = (value: TimeRanges) =>
            Array.from({ length: Math.min(value.length, 8) }, (_, index) => [
                Math.round(value.start(index) * 1000) / 1000,
                Math.round(value.end(index) * 1000) / 1000,
            ]);
        logPlayback(
            event,
            {
                diagnosticId: `${playbackSessionId}:${this._sourceId}`,
                platform: this.diagnosticPlatform,
                source: this.diagnosticSource,
                elapsedMs: this.sourceAssignedAt
                    ? Math.round(performance.now() - this.sourceAssignedAt)
                    : 0,
                currentTime: this.audio.currentTime,
                duration: Number.isFinite(this.audio.duration) ? this.audio.duration : null,
                state: this._playerState,
                playRequested: this.playRequested,
                paused: this.audio.paused,
                ended: this.audio.ended,
                seeking: this.audio.seeking,
                pendingSeek: this.pendingSeek,
                readyState: this.audio.readyState,
                networkState: this.audio.networkState,
                mediaErrorCode: this.audio.error?.code,
                buffered: ranges(this.audio.buffered),
                seekable: ranges(this.audio.seekable),
                noProgressMs: this.playRequested
                    ? Math.round(performance.now() - this.lastProgressAt)
                    : 0,
                playbackRate: this.audio.playbackRate,
                online: navigator.onLine,
                visibility: document.visibilityState,
                ...fields,
            },
            level,
        );
    }

    // ─── HLS ───

    private initHls(onReady?: () => void): void {
        this.destroyHls();
        this.hls = new Hls();
        this.hls.attachMedia(this.audio);

        if (onReady) {
            this.hls.once(Hls.Events.MANIFEST_PARSED, onReady);
        }

        const sourceId = this._sourceId;
        this.hls.on(Hls.Events.ERROR, (_event: any, data: any) => {
            if (this._sourceId === sourceId) {
                this.logAudio('hls-error', { error: summarizePlaybackError(data) }, LogLevel.Warn);
            }
            if (this._sourceId === sourceId && data.fatal) {
                this.failPlayback(ErrorReason.EmptyResource, {
                    kind: 'hls-error',
                    type: data.type,
                    details: data.details,
                    status:
                        typeof data.response?.code === 'number' ? data.response.code : undefined,
                    network: data.type === Hls.ErrorTypes.NETWORK_ERROR,
                });
            }
        });
    }

    private destroyHls(): void {
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
    }

    private isHls(source: IResolvedMediaSource): boolean {
        if (source.isHls === true) return true;
        const url = source.url ?? '';
        try {
            const pathname = new URL(url).pathname;
            return pathname.toLowerCase().endsWith('.m3u8');
        } catch {
            return url.includes('.m3u8');
        }
    }

    private revokeBlobUrl(): void {
        if (this._currentBlobUrl) {
            URL.revokeObjectURL(this._currentBlobUrl);
            this._currentBlobUrl = null;
        }
    }

    /** 从 URL 的 userinfo 部分提取 Basic Auth 凭证 */
    private extractBasicAuth(url: string): { cleanUrl: string; authHeader?: string } {
        try {
            const parsed = new URL(url);
            if (parsed.username) {
                const auth =
                    'Basic ' +
                    btoa(
                        decodeURIComponent(parsed.username) +
                            ':' +
                            decodeURIComponent(parsed.password),
                    );
                parsed.username = '';
                parsed.password = '';
                return { cleanUrl: parsed.href, authHeader: auth };
            }
        } catch {
            /* not a valid URL, skip */
        }
        return { cleanUrl: url };
    }

    private buildHeaders(source: IResolvedMediaSource): Record<string, string> | null {
        const headers: Record<string, string> = {};
        if (source.headers) {
            Object.assign(headers, source.headers);
        }
        if (source.userAgent) {
            headers['User-Agent'] = source.userAgent;
        }
        return Object.keys(headers).length > 0 ? headers : null;
    }
}

// ─── 工厂模式 ───

export type AudioControllerFactory = () => IAudioController;

const controllerFactories: Record<string, AudioControllerFactory> = {
    'web-audio': () => new WebAudioController(),
    // 未来：
    // 'mpv': () => new MpvAudioController(),
};

export function createAudioController(type = 'web-audio'): IAudioController {
    const factory = controllerFactories[type];
    if (!factory) throw new Error(`Unknown audio controller: ${type}`);
    return factory();
}
