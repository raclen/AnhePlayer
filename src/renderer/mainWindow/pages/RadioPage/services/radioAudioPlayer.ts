import Hls from 'hls.js';
import { atom, getDefaultStore, useAtomValue } from 'jotai';
import { PlayerState } from '@common/constant';
import { chooseHlsPlayback } from '@common/hlsPlayback';
import type { IRadioStation, IRadioStream } from '@common/radioBrowser';
import { forgetStationStreams, resolveStationStreams } from '@infra/radio/streams';
import requestForwarder from '@infra/requestForwarder/renderer';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { playerStateAtom, store as musicStore } from '@renderer/mainWindow/core/trackPlayer/store';
import { addToRadioHistory } from './radioHistory';

export type RadioPlaybackState = 'idle' | 'buffering' | 'playing' | 'paused' | 'error';

const store = getDefaultStore();
const STARTUP_BUDGET_MS = 14_000;
const LINE_TIMEOUT_MS = 6500;
const STALL_TIMEOUT_MS = 7500;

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
const radioPlaybackStateAtom = atom<RadioPlaybackState>('idle');
const radioVolumeAtom = atom(readVolume());

export function useRadioCurrentStation() {
    return useAtomValue(radioCurrentStationAtom);
}

export function useRadioPlaybackState() {
    return useAtomValue(radioPlaybackStateAtom);
}

export function useRadioVolume() {
    return useAtomValue(radioVolumeAtom);
}

interface IRadioSession {
    station: IRadioStation;
    controller: AbortController;
    streams: IRadioStream[];
    nextStream: number;
    hasPlayed: boolean;
    paused: boolean;
    recoveryUsed: boolean;
}

/** 电台有独立的媒体实例，不改变音乐队列；换台与退出均使旧回调失效。 */
class RadioAudioPlayer {
    private session?: IRadioSession;
    private attempt?: { audio: HTMLAudioElement; dispose: () => void; clearStall: () => void };

    async play(station: IRadioStation): Promise<void> {
        this.cancelSession();
        const session: IRadioSession = {
            station,
            controller: new AbortController(),
            streams: [],
            nextStream: 0,
            hasPlayed: false,
            paused: false,
            recoveryUsed: false,
        };
        this.session = session;
        store.set(radioCurrentStationAtom, station);
        store.set(radioPlaybackStateAtom, 'buffering');

        const deadline = performance.now() + STARTUP_BUDGET_MS;
        try {
            const { signal } = session.controller;
            session.streams = await resolveStationStreams(station, signal);
            signal.throwIfAborted();
            this.pauseMusic();
            await this.tryStreams(session, deadline);
        } catch {
            if (this.session !== session) return;
            this.failSession(session);
            throw new Error('电台连接失败');
        }
    }

    togglePlayPause(): void {
        const state = store.get(radioPlaybackStateAtom);
        const session = this.session;
        const attempt = this.attempt;
        const audio = attempt?.audio;
        if (state === 'playing' && session && attempt) {
            session.paused = true;
            attempt.clearStall();
            attempt.audio.pause();
            store.set(radioPlaybackStateAtom, 'paused');
        } else if (state === 'paused' && session && audio) {
            session.paused = false;
            this.pauseMusic();
            if (audio.ended || audio.error) {
                void this.recoverSession(session);
            } else {
                audio.play().catch(() => {
                    if (this.session === session && this.attempt === attempt && !session.paused) {
                        void this.recoverSession(session);
                    }
                });
            }
        } else if (state !== 'buffering') {
            const station = store.get(radioCurrentStationAtom);
            if (station) void this.play(station).catch(() => {});
        }
    }

    stop(): void {
        this.cancelSession();
        store.set(radioPlaybackStateAtom, 'idle');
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

    private async tryStreams(session: IRadioSession, deadline: number): Promise<void> {
        const { signal } = session.controller;
        while (session.nextStream < session.streams.length) {
            signal.throwIfAborted();
            const timeout = Math.min(LINE_TIMEOUT_MS, deadline - performance.now());
            if (timeout < 750) break;
            const stream = session.streams[session.nextStream++];
            try {
                await this.playStream(session, stream, timeout);
                return;
            } catch {
                // 旧回调不可销毁新会话的音频实例。
                signal.throwIfAborted();
                this.releaseAttempt();
            }
        }
        throw new Error('没有可用的电台线路');
    }

    private playStream(
        session: IRadioSession,
        stream: IRadioStream,
        timeout: number,
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            const audio = new Audio();
            audio.preload = 'none';
            audio.volume = store.get(radioVolumeAtom);
            const { signal } = session.controller;
            let hls: Hls | undefined;
            let didPlay = false;
            let failed = false;
            let stallTimer: ReturnType<typeof setTimeout> | undefined;
            const isCurrent = () =>
                this.session === session && this.attempt?.audio === audio && !signal.aborted;
            const onAbort = () => reject(signal.reason);
            const clearStall = () => {
                clearTimeout(stallTimer);
                stallTimer = undefined;
            };
            const failedLine = () => {
                if (!isCurrent() || session.paused || failed) return;
                failed = true;
                if (didPlay) void this.recoverSession(session);
                else reject(new Error('电台线路未能起播'));
            };
            const startTimer = setTimeout(failedLine, timeout);
            this.attempt = {
                audio,
                clearStall,
                dispose: () => {
                    clearTimeout(startTimer);
                    clearStall();
                    signal.removeEventListener('abort', onAbort);
                    audio.onplaying =
                        audio.onwaiting =
                        audio.onpause =
                        audio.onerror =
                        audio.onended =
                            null;
                    hls?.destroy();
                    audio.pause();
                    audio.removeAttribute('src');
                    audio.load();
                },
            };
            signal.addEventListener('abort', onAbort, { once: true });

            audio.onplaying = () => {
                if (!isCurrent() || session.paused || failed) return;
                didPlay = true;
                clearTimeout(startTimer);
                clearStall();
                store.set(radioPlaybackStateAtom, 'playing');
                if (!session.hasPlayed) {
                    session.hasPlayed = true;
                    void addToRadioHistory(session.station).catch(() => {});
                }
                resolve();
            };
            audio.onwaiting = () => {
                if (!didPlay || !isCurrent() || session.paused || failed) return;
                store.set(radioPlaybackStateAtom, 'buffering');
                stallTimer ??= setTimeout(failedLine, STALL_TIMEOUT_MS);
            };
            audio.onpause = () => {
                if (
                    !didPlay ||
                    !isCurrent() ||
                    failed ||
                    audio.ended ||
                    audio.error ||
                    !audio.paused
                )
                    return;
                session.paused = true;
                clearStall();
                store.set(radioPlaybackStateAtom, 'paused');
            };
            audio.onerror = failedLine;
            audio.onended = failedLine;

            const startAudio = () => {
                if (isCurrent() && !failed) void audio.play().catch(failedLine);
            };
            const hlsRoute = stream.isHls ? chooseHlsPlayback(audio, Hls.isSupported()) : null;
            if (hlsRoute === 'unsupported') {
                failedLine();
            } else if (hlsRoute === 'mse') {
                hls = new Hls({ enableWorker: true });
                hls.once(Hls.Events.MANIFEST_PARSED, startAudio);
                hls.on(Hls.Events.ERROR, (_event, data) => {
                    if (data.fatal) failedLine();
                });
                hls.attachMedia(audio);
                hls.loadSource(stream.url);
            } else if (hlsRoute === 'native') {
                audio.src = stream.url;
                startAudio();
            } else if (requestForwarder.isReady()) {
                audio.src = requestForwarder.buildProxyUrl(stream.url, undefined, true);
                startAudio();
            } else {
                // 转发服务不可用时不改用绕过 publicOnly 校验的直连。
                failedLine();
            }
        });
    }

    private async recoverSession(session: IRadioSession): Promise<void> {
        if (this.session !== session) return;
        if (session.recoveryUsed) {
            this.failSession(session);
            return;
        }
        session.recoveryUsed = true;
        this.releaseAttempt();
        store.set(radioPlaybackStateAtom, 'buffering');
        const deadline = performance.now() + STARTUP_BUDGET_MS;
        try {
            if (session.nextStream >= session.streams.length) {
                await forgetStationStreams(session.station);
                session.streams = await resolveStationStreams(
                    session.station,
                    session.controller.signal,
                );
                session.nextStream = 0;
            }
            await this.tryStreams(session, deadline);
        } catch {
            if (this.session === session) this.failSession(session);
        }
    }

    private pauseMusic(): void {
        if (musicStore.get(playerStateAtom) === PlayerState.Playing) trackPlayer.pause();
    }

    private releaseAttempt(): void {
        const attempt = this.attempt;
        this.attempt = undefined;
        attempt?.dispose();
    }

    private cancelSession(): void {
        this.session?.controller.abort();
        this.session = undefined;
        this.releaseAttempt();
    }

    private failSession(session: IRadioSession): void {
        void forgetStationStreams(session.station).catch(() => {});
        this.cancelSession();
        store.set(radioPlaybackStateAtom, 'error');
    }
}

export const radioAudioPlayer = new RadioAudioPlayer();
