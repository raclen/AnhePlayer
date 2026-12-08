import { bufferedDurationSeconds, Mp3StreamAligner, Mp3StreamError } from '@common/mp3Stream';
import type { RadioPlaybackFailure } from './playbackAttempts';

export interface Mp3MseStreamOptions {
    audio: HTMLAudioElement;
    url: string;
    onFirstAppend(): void;
    onError(reason: RadioPlaybackFailure, status?: number): void;
    onDiagnostic?(event: string, fields: Record<string, unknown>): void;
}

export interface Mp3MseStreamHandle {
    dispose(): void;
}

const STARTUP_BUFFER_SECONDS = 4;
const LIVE_BUFFER_SECONDS = 60;
const LIVE_BUFFER_KEEP_SECONDS = 30;

function abortError() {
    return new DOMException('MP3 MSE stream disposed', 'AbortError');
}

/**
 * 将直播 MP3 经本机 forwarder 拉取，按完整帧 append 到 MSE。
 * HTMLAudioElement 仍负责输出和事件；本函数只接管音源填充与直播缓冲修剪。
 */
export function startMp3MseStream({
    audio,
    url,
    onFirstAppend,
    onError,
    onDiagnostic,
}: Mp3MseStreamOptions): Mp3MseStreamHandle {
    let disposed = false;
    let failed = false;
    let firstAppendDone = false;
    let playbackStarted = false;
    let firstByteReported = false;
    let lockReported = false;
    let sourceBuffer: SourceBuffer | undefined;
    let mediaSource: MediaSource | undefined;
    let objectUrl: string | undefined;
    const controller = new AbortController();
    const aligner = new Mp3StreamAligner();
    const startedAt = performance.now();

    const report = (event: string, fields: Record<string, unknown> = {}) => {
        try {
            onDiagnostic?.(event, {
                elapsedMs: Math.round(performance.now() - startedAt),
                ...fields,
            });
        } catch {
            // 诊断失败不能影响播放。
        }
    };

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        controller.abort();
        mediaSource?.removeEventListener('sourceopen', onSourceOpen);
        sourceBuffer?.removeEventListener('error', onSourceBufferError);
        sourceBuffer = undefined;
        mediaSource = undefined;
        if (objectUrl) {
            URL.revokeObjectURL(objectUrl);
            objectUrl = undefined;
        }
    };

    const fail = (reason: RadioPlaybackFailure, status?: number) => {
        if (disposed || failed) return;
        failed = true;
        report('failed', { reason, status });
        dispose();
        onError(reason, status);
    };

    function onSourceBufferError() {
        fail('unreadable');
    }

    function waitForUpdateEnd(): Promise<void> {
        const buffer = sourceBuffer;
        if (!buffer) return Promise.reject(abortError());
        return new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                buffer.removeEventListener('updateend', onUpdateEnd);
                buffer.removeEventListener('error', onErrorEvent);
                controller.signal.removeEventListener('abort', onAbort);
            };
            const onUpdateEnd = () => {
                cleanup();
                resolve();
            };
            const onErrorEvent = () => {
                cleanup();
                reject(new Error('source-buffer-error'));
            };
            const onAbort = () => {
                cleanup();
                reject(abortError());
            };
            buffer.addEventListener('updateend', onUpdateEnd, { once: true });
            buffer.addEventListener('error', onErrorEvent, { once: true });
            controller.signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    async function appendChunk(chunk: Uint8Array<ArrayBuffer>) {
        if (disposed) throw abortError();
        const buffer = sourceBuffer;
        if (!buffer) throw abortError();
        if (buffer.updating) await waitForUpdateEnd();
        if (disposed) throw abortError();
        const updateEnd = waitForUpdateEnd();
        buffer.appendBuffer(chunk);
        await updateEnd;
    }

    async function trimBuffer() {
        if (disposed || !sourceBuffer || sourceBuffer.updating) return;
        const buffered = sourceBuffer.buffered;
        if (!buffered.length) return;
        const start = buffered.start(0);
        const end = buffered.end(buffered.length - 1);
        if (end - start <= LIVE_BUFFER_SECONDS) return;
        const removeEnd = Math.min(
            end - 1,
            Math.max(start, audio.currentTime - LIVE_BUFFER_KEEP_SECONDS),
        );
        if (removeEnd <= start) return;
        const updateEnd = waitForUpdateEnd();
        sourceBuffer.remove(start, removeEnd);
        await updateEnd;
    }

    function waitForResume(): Promise<void> {
        if (disposed || !audio.paused) return Promise.resolve();
        return new Promise<void>((resolve) => {
            const finish = () => {
                audio.removeEventListener('playing', onStateChange);
                audio.removeEventListener('play', onStateChange);
                controller.signal.removeEventListener('abort', finish);
                resolve();
            };
            const onStateChange = () => {
                if (!audio.paused) finish();
            };
            audio.addEventListener('playing', onStateChange);
            audio.addEventListener('play', onStateChange);
            if (!audio.paused) {
                finish();
                return;
            }
            controller.signal.addEventListener('abort', finish, { once: true });
        });
    }

    async function fillFromNetwork() {
        const buffer = sourceBuffer;
        if (!buffer) throw abortError();
        const response = await fetch(url, {
            signal: controller.signal,
            cache: 'no-store',
            credentials: 'omit',
        });
        report('response', { status: response.status });
        if (!response.ok) {
            const status = response.status;
            const reason: RadioPlaybackFailure =
                status === 404 || status === 410
                    ? 'unavailable'
                    : status === 408 || status === 504
                      ? 'timeout'
                      : 'network';
            fail(reason, status);
            return;
        }
        const reader = response.body?.getReader();
        if (!reader) {
            fail('unreadable');
            return;
        }

        while (!disposed) {
            if (playbackStarted && audio.paused) {
                await waitForResume();
                if (disposed) return;
            }
            const { done, value } = await reader.read();
            if (disposed) return;
            if (done) {
                fail('network');
                return;
            }
            if (!firstByteReported) {
                firstByteReported = true;
                report('first-byte', { bytes: value.byteLength });
            }
            const chunks = aligner.push(value);
            if (chunks.length && !lockReported) {
                lockReported = true;
                report('locked', {
                    skippedBytes: aligner.skippedBytes,
                    outputBytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
                });
            }
            for (const chunk of chunks) {
                await appendChunk(chunk);
                if (!firstAppendDone) {
                    firstAppendDone = true;
                    report('first-append', { bytes: chunk.byteLength });
                }
                if (!playbackStarted) {
                    const bufferedSeconds = bufferedDurationSeconds(buffer.buffered);
                    if (bufferedSeconds < STARTUP_BUFFER_SECONDS) continue;
                    playbackStarted = true;
                    report('startup-ready', {
                        bufferedSeconds: Math.round(bufferedSeconds * 10) / 10,
                        startupBufferSeconds: STARTUP_BUFFER_SECONDS,
                    });
                    onFirstAppend();
                }
                await trimBuffer();
            }
        }
    }

    async function onSourceOpen() {
        if (disposed) return;
        try {
            const source = mediaSource;
            if (!source) return;
            source.removeEventListener('sourceopen', onSourceOpen);
            sourceBuffer = source.addSourceBuffer('audio/mpeg');
            sourceBuffer.mode = 'sequence';
            try {
                source.duration = Infinity;
            } catch {
                // 某些 WebView 版本不允许显式设置无限时长，sequence 模式仍可工作。
            }
            sourceBuffer.addEventListener('error', onSourceBufferError, { once: true });
            await fillFromNetwork();
        } catch (error) {
            if (disposed) return;
            if (error instanceof Mp3StreamError) {
                fail('unreadable');
            } else if (error instanceof DOMException && error.name === 'QuotaExceededError') {
                fail('unreadable');
            } else if (error instanceof DOMException && error.name === 'AbortError') {
                return;
            } else {
                fail('network');
            }
        }
    }

    try {
        mediaSource = new MediaSource();
        objectUrl = URL.createObjectURL(mediaSource);
        audio.preload = 'auto';
        mediaSource.addEventListener('sourceopen', onSourceOpen, { once: true });
        audio.src = objectUrl;
    } catch {
        fail('unreadable');
    }

    return { dispose };
}
