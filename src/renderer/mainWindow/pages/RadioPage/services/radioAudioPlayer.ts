import Hls from 'hls.js';
import { atom, getDefaultStore, useAtomValue } from 'jotai';
import { nanoid } from 'nanoid';
import { LogLevel, PlayerState } from '@common/constant';
import { chooseHlsPlayback } from '@common/hlsPlayback';
import { canUseMp3Mse, isMp3RadioStream } from '@common/mp3Stream';
import {
    DOMESTIC_RADIO_PLATFORM,
    RADIO_BROWSER_PLATFORM,
    type IRadioStation,
    type IRadioStream,
} from '@common/radioBrowser';
import { getDomesticProgramChannelId, isQingtingStreamUrl } from '@infra/radio/domesticCatalog';
import { createForwardedHlsLoader } from '@infra/radio/hlsForwarder';
import { observeHlsRadioTitle } from '@infra/radio/hlsTitles';
import { startMp3MseStream, type Mp3MseStreamHandle } from '@infra/radio/mp3Mse';
import {
    RadioPlaybackError,
    tryRadioLines,
    type RadioPlaybackFailure,
} from '@infra/radio/playbackAttempts';
import {
    observeQingtingPrograms,
    type IQingtingProgramWindow,
} from '@infra/radio/qingtingPrograms';
import { forgetStationStreams, resolveStationStreams } from '@infra/radio/streams';
import requestForwarder from '@infra/requestForwarder/renderer';
import { tauriListen } from '@infra/tauriBridge/ipc';
import { addToRadioHistory } from './radioHistory';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { logPlayback, summarizeSource } from '@renderer/mainWindow/core/trackPlayer/diagnostics';
import { playerStateAtom, store as musicStore } from '@renderer/mainWindow/core/trackPlayer/store';

export type RadioPlaybackState = 'idle' | 'buffering' | 'playing' | 'paused' | 'error';

const store = getDefaultStore();
const STARTUP_BUDGET_MS = 14_000;
const DOMESTIC_STARTUP_BUDGET_MS = 22_000;
const LINE_TIMEOUT_MS = 6500;
const MP3_LINE_TIMEOUT_MS = 12_000;
const QINGTING_MP3_TIMEOUT_MS = 18_000;
const QINGTING_HLS_TIMEOUT_MS = 15_000;
const DOMESTIC_HEDGE_MS = 2200;
const INTERNATIONAL_HEDGE_MS = 3500;
const STALL_TIMEOUT_MS = 7500;
const MSE_STALL_TIMEOUT_MS = 15_000;

function readVolume(): number {
    try {
        const value = Number(localStorage.getItem('radio.volume') ?? 1);
        if (Number.isFinite(value)) return Math.max(0, Math.min(1, value));
    } catch {
        // 存储不可用时使用默认音量。
    }
    return 1;
}

const radioCurrentStationAtom = atom(null as IRadioStation | null);
const radioPlaybackAtom = atom<{ state: RadioPlaybackState; failure?: RadioPlaybackFailure }>({
    state: 'idle',
});
const radioVolumeAtom = atom(readVolume());
type RadioBroadcast = IQingtingProgramWindow & { streamTitle: string };
const radioBroadcastAtom = atom(null as RadioBroadcast | null);

export function useRadioCurrentStation() {
    return useAtomValue(radioCurrentStationAtom);
}

export function useRadioPlayback() {
    return useAtomValue(radioPlaybackAtom);
}

export function useRadioVolume() {
    return useAtomValue(radioVolumeAtom);
}

export function useRadioBroadcast() {
    return useAtomValue(radioBroadcastAtom);
}

interface IRadioSession {
    station: IRadioStation;
    controller: AbortController;
    serial: number;
    startedAt: number;
    /** 整个会话共用的起播截止时间，恢复线路时不能重新获得完整预算。 */
    deadline: number;
    /** 是否已经成功起播；成功后掉线恢复应使用新的恢复预算。 */
    started: boolean;
    alternates: IRadioStream[];
    paused: boolean;
    recoveryUsed: boolean;
}

interface IAudioAttempt {
    audio: HTMLAudioElement;
    ready: Promise<void>;
    streamTitle: string;
    programChannelId?: string;
    dispose(): void;
    clearStall(): void;
}

function publishState(state: RadioPlaybackState, failure?: RadioPlaybackFailure) {
    const previous = store.get(radioPlaybackAtom);
    if (previous.state !== state || previous.failure !== failure) {
        store.set(radioPlaybackAtom, { state, failure });
    }
}

function startupDeadline(station: IRadioStation) {
    return (
        performance.now() +
        (station.platform === DOMESTIC_RADIO_PLATFORM
            ? DOMESTIC_STARTUP_BUDGET_MS
            : STARTUP_BUDGET_MS)
    );
}

function failureOf(error: unknown): RadioPlaybackFailure {
    if (error instanceof RadioPlaybackError) return error.reason;
    return error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'lookup';
}

/** 电台有独立的媒体实例，不改变音乐队列；换台与退出均使旧回调失效。 */
class RadioAudioPlayer {
    private session?: IRadioSession;
    private attempt?: IAudioAttempt;
    private serial = 0;
    private readonly icyTitleHandlers = new Map<string, (title: string) => void>();
    private stopObservingPrograms?: () => void;
    private programs: IQingtingProgramWindow = {};

    constructor() {
        // 在点台前注册；监听失败不等待、不影响起播。
        void tauriListen<{ token: string; title: string }>('radio-icy-title', (event) => {
            if (typeof event?.title === 'string')
                this.icyTitleHandlers.get(event.token)?.(event.title);
        });
    }

    async play(station: IRadioStation): Promise<boolean> {
        this.cancelSession();
        const session: IRadioSession = {
            station,
            controller: new AbortController(),
            serial: ++this.serial,
            startedAt: performance.now(),
            deadline: startupDeadline(station),
            started: false,
            alternates: [],
            paused: false,
            recoveryUsed: false,
        };
        this.session = session;
        publishState('buffering');
        store.set(radioCurrentStationAtom, station);

        try {
            return await this.startStreams(
                session,
                await this.resolveStreams(session),
                session.deadline,
            );
        } catch (error) {
            if (this.session === session) this.failSession(session, failureOf(error));
            return false;
        }
    }

    togglePlayPause(): void {
        const { state } = store.get(radioPlaybackAtom);
        const session = this.session;
        const attempt = this.attempt;
        const audio = attempt?.audio;
        if (state === 'playing' && session && attempt) {
            session.paused = true;
            attempt.clearStall();
            attempt.audio.pause();
            publishState('paused');
        } else if (state === 'paused' && session && audio) {
            session.paused = false;
            this.pauseMusic();
            if (audio.ended || audio.error) {
                void this.recoverSession(session, 'network');
            } else {
                audio.play().catch(() => {
                    if (this.session === session && this.attempt === attempt && !session.paused) {
                        void this.recoverSession(session, 'unreadable');
                    }
                });
            }
        } else if (state !== 'buffering') {
            const station = store.get(radioCurrentStationAtom);
            if (station) void this.play(station);
        }
    }

    stop(): void {
        this.cancelSession();
        publishState('idle');
        store.set(radioCurrentStationAtom, null);
    }

    setVolume(value: number): void {
        const volume = Math.max(0, Math.min(1, value));
        if (this.attempt) this.attempt.audio.volume = volume;
        store.set(radioVolumeAtom, volume);
        try {
            localStorage.setItem('radio.volume', String(volume));
        } catch {
            // 存储失败不影响当次音量。
        }
    }

    private async resolveStreams(session: IRadioSession): Promise<IRadioStream[]> {
        const began = performance.now();
        const { signal } = session.controller;
        try {
            const streams = await resolveStationStreams(session.station, signal);
            signal.throwIfAborted();
            if (!streams.length) throw new RadioPlaybackError('unavailable');
            logPlayback('radio-resolved', {
                radioSession: session.serial,
                platform: session.station.platform,
                elapsedMs: Math.round(performance.now() - began),
                lineCount: streams.length,
            });
            return streams;
        } catch (error) {
            if (!signal.aborted) {
                logPlayback(
                    'radio-resolve-failed',
                    {
                        radioSession: session.serial,
                        platform: session.station.platform,
                        elapsedMs: Math.round(performance.now() - began),
                        reason: failureOf(error),
                    },
                    LogLevel.Warn,
                );
            }
            throw error;
        }
    }

    private async startStreams(session: IRadioSession, streams: IRadioStream[], deadline: number) {
        const { signal } = session.controller;
        const domestic = session.station.platform === DOMESTIC_RADIO_PLATFORM;
        const { attempt, alternates } = await tryRadioLines(
            streams,
            (stream, timeout) => this.startLine(session, stream, timeout),
            {
                signal,
                deadline,
                hedgeMs: domestic ? DOMESTIC_HEDGE_MS : INTERNATIONAL_HEDGE_MS,
                lineTimeoutMs: (stream) => {
                    if (stream.isHls && isQingtingStreamUrl(stream.url)) {
                        return QINGTING_HLS_TIMEOUT_MS;
                    }
                    if (
                        !stream.isHls &&
                        isMp3RadioStream(
                            stream.url,
                            stream.isHls,
                            session.station.radioBrowser.codec,
                        )
                    ) {
                        return domestic && isQingtingStreamUrl(stream.url)
                            ? QINGTING_MP3_TIMEOUT_MS
                            : MP3_LINE_TIMEOUT_MS;
                    }
                    return LINE_TIMEOUT_MS;
                },
            },
        );
        if (this.session !== session || signal.aborted) {
            attempt.dispose();
            return false;
        }
        session.alternates = alternates;
        this.attempt = attempt;
        // 备用线路准备期间静音，只在真正起播后接管音乐输出。
        this.pauseMusic();
        attempt.audio.volume = store.get(radioVolumeAtom);
        attempt.audio.muted = false;
        session.started = true;
        this.publishBroadcast(attempt);
        if (attempt.programChannelId) {
            this.stopObservingPrograms = observeQingtingPrograms(
                attempt.programChannelId,
                (window) => {
                    if (this.attempt !== attempt) return;
                    this.programs = window;
                    this.publishBroadcast(attempt);
                },
            );
        }
        publishState('playing');
        // 只有实际起播成功才写入收听历史；失败和缓冲都不污染历史。
        void addToRadioHistory(session.station);
        return true;
    }

    private startLine(
        session: IRadioSession,
        stream: IRadioStream,
        timeout: number,
    ): IAudioAttempt {
        const audio = new Audio();
        audio.preload = 'none';
        audio.muted = true;
        let hls: Hls | undefined;
        let mse: Mp3MseStreamHandle | undefined;
        let started = false;
        let disposed = false;
        let failed = false;
        let mseFallbackUsed = false;
        let stopObservingTitle: (() => void) | undefined;
        let stallTimer: ReturnType<typeof setTimeout> | undefined;
        let resolveReady: () => void;
        let rejectReady: (error: RadioPlaybackError) => void;
        const ready = new Promise<void>((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
        });
        const began = performance.now();
        // 所有远程 HLS 都经 forwarder 的 publicOnly 校验，避免国际电台清单/分片被 CORS 拦截。
        const proxiedHls = stream.isHls;
        const useMp3Mse =
            !stream.isHls &&
            isMp3RadioStream(stream.url, stream.isHls, session.station.radioBrowser.codec) &&
            canUseMp3Mse();
        const stallTimeoutMs = useMp3Mse ? MSE_STALL_TIMEOUT_MS : STALL_TIMEOUT_MS;
        const logFields = {
            radioSession: session.serial,
            source: summarizeSource(stream.url),
            isHls: stream.isHls,
            route: useMp3Mse ? 'mse-mp3' : stream.isHls ? 'hls' : 'html-audio',
        };
        const isCurrent = () => this.session === session && !disposed && !failed;
        const isActive = () => this.attempt === attempt;
        const acceptTitle = (title: string) => {
            if (!isCurrent() || title === attempt.streamTitle) return;
            attempt.streamTitle = title;
            if (isActive()) this.publishBroadcast(attempt);
        };
        const progressiveUrl = () => {
            // MSE 回退到原生 Audio 时，旧连接的迟到标题不能覆盖新连接。
            stopObservingTitle?.();
            acceptTitle('');
            const token = nanoid(24);
            this.icyTitleHandlers.set(token, acceptTitle);
            stopObservingTitle = () => this.icyTitleHandlers.delete(token);
            return requestForwarder.buildProxyUrl(stream.url, undefined, true, undefined, {
                icyToken: token,
                followRedirects: session.station.platform === RADIO_BROWSER_PLATFORM,
            });
        };
        const clearStall = () => {
            clearTimeout(stallTimer);
            stallTimer = undefined;
        };
        const failedLine = (reason: RadioPlaybackFailure, status?: number) => {
            if (!isCurrent() || session.paused) return;
            failed = true;
            logPlayback(
                'radio-line-failed',
                {
                    ...logFields,
                    reason,
                    status,
                    elapsedMs: Math.round(performance.now() - began),
                    sessionElapsedMs: Math.round(performance.now() - session.startedAt),
                },
                LogLevel.Warn,
            );
            if (isActive()) void this.recoverSession(session, reason);
            else rejectReady(new RadioPlaybackError(reason));
        };
        const startTimer = setTimeout(() => failedLine('timeout'), timeout);
        const attempt: IAudioAttempt = {
            audio,
            ready,
            streamTitle: '',
            programChannelId:
                session.station.platform === DOMESTIC_RADIO_PLATFORM
                    ? getDomesticProgramChannelId(String(session.station.id), stream)
                    : undefined,
            clearStall,
            dispose: () => {
                if (disposed) return;
                disposed = true;
                clearTimeout(startTimer);
                clearStall();
                stopObservingTitle?.();
                rejectReady(new RadioPlaybackError('network'));
                audio.onplaying =
                    audio.onwaiting =
                    audio.onpause =
                    audio.onerror =
                    audio.onended =
                        null;
                hls?.destroy();
                mse?.dispose();
                audio.pause();
                audio.removeAttribute('src');
                audio.load();
            },
        };

        audio.onplaying = () => {
            if (!isCurrent() || session.paused) return;
            clearStall();
            if (!started) {
                started = true;
                clearTimeout(startTimer);
                logPlayback('radio-line-playing', {
                    ...logFields,
                    elapsedMs: Math.round(performance.now() - began),
                    sessionElapsedMs: Math.round(performance.now() - session.startedAt),
                });
                resolveReady();
            } else if (isActive()) {
                publishState('playing');
            }
        };
        audio.onwaiting = () => {
            if (!isCurrent() || !isActive() || session.paused) return;
            publishState('buffering');
            stallTimer ??= setTimeout(() => failedLine('timeout'), stallTimeoutMs);
        };
        audio.onpause = () => {
            if (!isCurrent() || !isActive() || audio.ended || audio.error || !audio.paused) return;
            session.paused = true;
            clearStall();
            publishState('paused');
        };
        audio.onerror = () => failedLine(audio.error?.code === 2 ? 'network' : 'unreadable');
        audio.onended = () => failedLine('network');

        const startAudio = () => {
            if (!isCurrent() || session.paused) return;
            void audio.play().catch(() => failedLine('unreadable'));
        };
        const startHtmlAudio = () => {
            if (!isCurrent()) return;
            if (!requestForwarder.isReady()) {
                failedLine('unreadable');
                return;
            }
            audio.src = progressiveUrl();
            startAudio();
        };
        const fallbackFromMse = (reason: RadioPlaybackFailure, status?: number) => {
            // 首次 append 前失败才回退；已起播后的中断交给统一的换线/恢复逻辑。
            if (!isCurrent() || started || mseFallbackUsed) {
                failedLine(reason, status);
                return;
            }
            mseFallbackUsed = true;
            logPlayback(
                'radio-mse-fallback',
                {
                    ...logFields,
                    reason,
                    status,
                    elapsedMs: Math.round(performance.now() - began),
                    sessionElapsedMs: Math.round(performance.now() - session.startedAt),
                },
                LogLevel.Warn,
            );
            mse?.dispose();
            mse = undefined;
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
            startHtmlAudio();
        };
        try {
            const hlsRoute = stream.isHls ? chooseHlsPlayback(audio, Hls.isSupported()) : null;
            if (hlsRoute && hlsRoute !== 'unsupported') {
                try {
                    stopObservingTitle = observeHlsRadioTitle(audio, acceptTitle);
                } catch {
                    // 不能监听元数据轨时仍正常起播。
                }
            }
            if (hlsRoute === 'unsupported') {
                failedLine('unreadable');
            } else if (hlsRoute === 'mse') {
                if (proxiedHls && !requestForwarder.isReady()) {
                    failedLine('unreadable');
                    return attempt;
                }
                hls = new Hls({
                    enableWorker: true,
                    // 电台是直播，靠近直播边缘起播，避免默认 3 个分片带来过长等待。
                    liveSyncDurationCount: 2,
                    ...(proxiedHls && {
                        loader: createForwardedHlsLoader(Hls.DefaultConfig.loader, (url) =>
                            requestForwarder.isReady()
                                ? requestForwarder.buildProxyUrl(url, undefined, true)
                                : null,
                        ),
                    }),
                });
                hls.once(Hls.Events.MANIFEST_PARSED, startAudio);
                hls.on(Hls.Events.ERROR, (_event, data) => {
                    if (!data.fatal) return;
                    const status = data.response?.code;
                    const reason =
                        status === 404 || status === 410
                            ? 'unavailable'
                            : data.details.toLowerCase().endsWith('timeout') || status === 504
                              ? 'timeout'
                              : data.type === Hls.ErrorTypes.NETWORK_ERROR && status
                                ? 'network'
                                : 'unreadable';
                    failedLine(reason, status);
                });
                hls.attachMedia(audio);
                hls.loadSource(stream.url);
            } else if (hlsRoute === 'native') {
                audio.src = stream.url;
                startAudio();
            } else if (useMp3Mse) {
                if (!requestForwarder.isReady()) {
                    failedLine('unreadable');
                } else {
                    mse = startMp3MseStream({
                        audio,
                        url: progressiveUrl(),
                        onFirstAppend: startAudio,
                        onError: fallbackFromMse,
                        onDiagnostic: (event, fields) =>
                            logPlayback(`radio-mse-${event}`, {
                                ...logFields,
                                sessionElapsedMs: Math.round(performance.now() - session.startedAt),
                                ...fields,
                            }),
                    });
                }
            } else if (requestForwarder.isReady()) {
                startHtmlAudio();
            } else {
                // 转发服务不可用时不改用绕过 publicOnly 校验的直连。
                failedLine('unreadable');
            }
        } catch {
            failedLine('unreadable');
        }
        return attempt;
    }

    private async recoverSession(
        session: IRadioSession,
        reason: RadioPlaybackFailure,
    ): Promise<void> {
        if (this.session !== session) return;
        if (session.recoveryUsed) {
            this.failSession(session, reason);
            return;
        }
        session.recoveryUsed = true;
        this.releaseAttempt();
        publishState('buffering');
        const deadline = session.started ? startupDeadline(session.station) : session.deadline;
        if (!session.started && session.deadline <= performance.now()) {
            this.failSession(session, 'timeout');
            return;
        }
        try {
            let streams = session.alternates;
            if (!streams.length) {
                await forgetStationStreams(session.station);
                streams = await this.resolveStreams(session);
            }
            await this.startStreams(session, streams, deadline);
        } catch (error) {
            if (this.session === session) this.failSession(session, failureOf(error));
        }
    }

    private pauseMusic(): void {
        if (musicStore.get(playerStateAtom) === PlayerState.Playing) trackPlayer.pause();
    }

    private publishBroadcast({ streamTitle }: IAudioAttempt) {
        store.set(radioBroadcastAtom, { streamTitle, ...this.programs });
    }

    private releaseAttempt(): void {
        const attempt = this.attempt;
        this.attempt = undefined;
        this.stopObservingPrograms?.();
        this.stopObservingPrograms = undefined;
        this.programs = {};
        store.set(radioBroadcastAtom, null);
        attempt?.dispose();
    }

    private cancelSession(): void {
        this.session?.controller.abort();
        this.session = undefined;
        this.releaseAttempt();
    }

    private failSession(session: IRadioSession, reason: RadioPlaybackFailure): void {
        void forgetStationStreams(session.station).catch(() => {});
        this.cancelSession();
        publishState('error', reason);
    }
}

export const radioAudioPlayer = new RadioAudioPlayer();
