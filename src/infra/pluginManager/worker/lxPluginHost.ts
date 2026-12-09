/** 管理每份洛雪脚本的 Worker；所有 lx.request 只走应用原生 HTTP 策略。 */
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import {
    boundedTimeout,
    describeLxFailure,
    LX_HTTP_MAX_MS,
    LX_HTTP_TIMEOUT_MS,
    LX_MEDIA_ATTEMPT_MS,
    LxRuntimeError,
    normalizeLxMethod,
    readLxBuiltinMessage,
    readLxFailure,
    readLxUpdateAlert,
    throwIfLxCancelled,
    type LxFailure,
    type LxUpdateAlert,
} from '../common/lxRuntime';

interface IHostRequestPayload {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
    responseType?: string;
    timeout?: number;
    form?: Record<string, unknown>;
    formData?: Record<string, unknown>;
    binary?: number[];
}

interface IWorkerMessage {
    type: string;
    id?: string;
    reqId?: string;
    delegates?: IPlugin.IPluginDelegate[];
    result?: any;
    error?: string;
    payload?: IHostRequestPayload;
    failure?: unknown;
    notice?: unknown;
    level?: unknown;
}

interface IWaiter {
    dispose: () => void;
    deadline: number;
    allowBuiltinMessage: boolean;
    resolve: (response: IWorkerMessage) => void;
    reject: (error: LxRuntimeError) => void;
}

export interface LxWorkerDiagnostic {
    event: 'http-failed' | 'script-console' | 'callback-failed' | 'worker-error';
    level: 'debug' | 'info' | 'warn' | 'error';
    failure?: LxFailure;
}

interface LxHostHooks {
    onDiagnostic?: (entry: LxWorkerDiagnostic) => void;
    onUpdateAlert?: () => void;
}

let hostSequence = 0;

export class LxPluginHost {
    private readonly worker: Worker;
    private readonly hostId = `lx_${++hostSequence}`;
    private readonly waiters = new Map<string, IWaiter>();
    private readonly requests = new Map<string, { nativeId: string; callId?: string }>();
    private seq = 0;
    private stopped = false;
    private diagnosticWindow = 0;
    private diagnosticCount = 0;
    private updateDelivered = false;
    public updateAlert?: LxUpdateAlert;
    public delegates: IPlugin.IPluginDelegate[] = [];

    constructor(private readonly hooks: LxHostHooks = {}) {
        this.worker = new Worker(new URL('./lxWorker.ts', import.meta.url), { type: 'module' });
        this.worker.addEventListener('message', (event: MessageEvent) => this.onMessage(event));
        this.worker.addEventListener('error', (event) => {
            event.preventDefault();
            this.diagnose({
                event: 'worker-error',
                level: 'error',
                failure: { code: 'worker-unavailable' },
            });
            this.terminate('worker-unavailable');
        });
    }

    public takeUpdateAlert(): LxUpdateAlert | undefined {
        if (this.updateDelivered || !this.updateAlert) return;
        this.updateDelivered = true;
        return this.updateAlert;
    }

    private diagnose(entry: LxWorkerDiagnostic): void {
        const now = performance.now();
        if (now - this.diagnosticWindow >= 60_000) {
            this.diagnosticWindow = now;
            this.diagnosticCount = 0;
        }
        if (this.diagnosticCount++ >= 48) return;
        try {
            this.hooks.onDiagnostic?.(entry);
        } catch {
            // 日志不能影响 Worker 调用与清理。
        }
    }

    private onMessage(event: MessageEvent): void {
        if (this.stopped) return;
        const data = (event.data ?? {}) as IWorkerMessage;
        if (
            data.type === 'host_request' &&
            typeof data.reqId === 'string' &&
            /^req_\d{1,16}$/.test(data.reqId)
        ) {
            void this.forwardHttp(data.payload, data.reqId, data.id);
            return;
        }
        if (data.type === 'cancel_host_request' && data.reqId) {
            this.cancelHttp(data.reqId);
            return;
        }
        if (
            data.type === 'http_diagnostic' ||
            data.type === 'callback_diagnostic' ||
            data.type === 'script_console'
        ) {
            const failure = readLxFailure(data.failure);
            if (data.type === 'script_console') {
                const level =
                    data.level === 'debug' || data.level === 'warn' || data.level === 'error'
                        ? data.level
                        : 'info';
                this.diagnose({ event: 'script-console', level, failure });
            } else if (data.type === 'callback_diagnostic') {
                this.diagnose({
                    event: 'callback-failed',
                    level: 'warn',
                    failure: { code: 'script-callback' },
                });
            } else if (failure) {
                this.diagnose({ event: 'http-failed', level: 'warn', failure });
            }
            return;
        }
        if (data.type === 'update_alert') {
            if (!this.updateAlert) {
                this.updateAlert = readLxUpdateAlert(data.notice);
                if (this.updateAlert) this.hooks.onUpdateAlert?.();
            }
            return;
        }

        if (
            !data.id ||
            !['init_error', 'init_success', 'call_error', 'call_success'].includes(data.type)
        )
            return;
        const waiter = this.waiters.get(data.id);
        if (!waiter) return;
        this.waiters.delete(data.id);
        waiter.dispose();
        this.cancelHttpForCall(data.id);
        if (data.type === 'init_error' || data.type === 'call_error') {
            // 只传播结构化故障。现有搜索/歌单提示来自应用自己的适配器。
            const safeMessage = waiter.allowBuiltinMessage
                ? readLxBuiltinMessage(data.error)
                : undefined;
            waiter.reject(
                new LxRuntimeError(
                    readLxFailure(data.failure) ?? { code: 'script-error' },
                    safeMessage,
                ),
            );
        } else {
            waiter.resolve(data);
        }
    }

    private async forwardHttp(
        payload: IHostRequestPayload | undefined,
        reqId: string,
        callId?: string,
    ): Promise<void> {
        if (this.requests.has(reqId)) return;
        const waiter = callId ? this.waiters.get(callId) : undefined;
        const remaining = waiter
            ? Math.min(LX_HTTP_MAX_MS, Math.floor(waiter.deadline - performance.now()))
            : LX_HTTP_MAX_MS;
        const sendFailure = (failure: LxFailure) => {
            if (!this.stopped)
                this.worker.postMessage({ type: 'host_response', reqId, error: failure });
        };
        if (callId && !waiter) {
            sendFailure({ code: 'cancelled' });
            return;
        }
        if (remaining <= 0) {
            sendFailure({ code: 'timeout' });
            return;
        }
        if (!payload || typeof payload.url !== 'string') {
            sendFailure({ code: 'invalid-request' });
            return;
        }
        if (this.requests.size >= 32) {
            sendFailure({ code: 'request-limit' });
            return;
        }
        if (!(window as any).__TAURI_INTERNALS__) {
            sendFailure({ code: 'worker-unavailable' });
            return;
        }

        const nativeId = `${this.hostId}_${reqId}`;
        this.requests.set(reqId, { nativeId, callId });
        try {
            const { url, ...options } = payload;
            const res = await tauriInvoke<{
                statusCode: number;
                headers: Record<string, string>;
                body: string;
                bytes?: number[];
            } | null>('http_request', {
                url,
                requestId: nativeId,
                options: {
                    ...options,
                    method: normalizeLxMethod(options.method),
                    timeout: boundedTimeout(
                        options.timeout,
                        Math.min(remaining, LX_HTTP_TIMEOUT_MS),
                        remaining,
                    ),
                },
            });
            if (!this.requests.has(reqId) || this.stopped) return;
            if (!res || !Number.isInteger(res.statusCode)) {
                sendFailure({ code: 'invalid-response' });
                return;
            }
            this.worker.postMessage({
                type: 'host_response',
                reqId,
                result: {
                    status: res.statusCode,
                    headers: res.headers ?? {},
                    data: Array.isArray(res.bytes)
                        ? Uint8Array.from(res.bytes)
                        : this.parseBody(res.body, payload.responseType),
                },
            });
        } catch (error) {
            if (this.requests.has(reqId)) sendFailure(describeLxFailure(error, 'network'));
        } finally {
            this.requests.delete(reqId);
        }
    }

    private parseBody(text: string, responseType?: string): unknown {
        if (responseType === 'text') return text;
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    private cancelHttp(reqId: string): void {
        const request = this.requests.get(reqId);
        if (!request) return;
        this.requests.delete(reqId);
        void tauriInvoke('cancel_http_request', { requestId: request.nativeId }).catch(() => {});
    }

    private cancelHttpForCall(callId: string): void {
        for (const [reqId, request] of this.requests) {
            if (request.callId === callId) this.cancelHttp(reqId);
        }
    }

    public async initialize(code: string): Promise<IPlugin.IPluginDelegate[]> {
        const id = `init_${++this.seq}`;
        const response = await this.request({ type: 'init_plugin', id, code }, 20_000);
        this.delegates = response.delegates ?? [];
        return this.delegates;
    }

    public async callMethod(
        platform: string,
        method: string,
        args: any[],
        timeoutMs?: number,
        signal?: AbortSignal,
    ): Promise<any> {
        const id = `call_${++this.seq}`;
        // 汽水搜索的鉴权和分页歌单要发多次请求；不要把取流的等待上限套到这些目录功能上。
        const longOperation =
            (method === 'search' &&
                this.delegates.some((d) => d.platform === platform && d.lxSourceKey === 'qs')) ||
            method === 'importMusicSheet' ||
            method === 'getMusicSheetInfo';
        const cap =
            method === 'getMediaSource' ? LX_MEDIA_ATTEMPT_MS : longOperation ? 120_000 : 30_000;
        const timeout = boundedTimeout(timeoutMs, cap, cap);
        const response = await this.request(
            { type: 'call_method', id, platform, method, args, timeoutMs: timeout },
            timeout,
            signal,
        );
        return response.result;
    }

    private request(
        message: { id: string; type: string; [key: string]: unknown },
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<IWorkerMessage> {
        const { id } = message;
        if (this.stopped) return Promise.reject(new LxRuntimeError({ code: 'worker-stopped' }));
        return new Promise((resolve, reject) => {
            throwIfLxCancelled(signal);
            const dispose = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', cancel);
            };
            const stop = (code: 'timeout' | 'cancelled') => {
                if (!this.waiters.delete(id)) return;
                dispose();
                this.cancelHttpForCall(id);
                reject(new LxRuntimeError({ code }));
                try {
                    if (!this.stopped) this.worker.postMessage({ type: 'cancel_call', id });
                } catch {
                    // 等待方和有归属的原生请求已清理。
                }
            };
            const timer = setTimeout(() => stop('timeout'), timeoutMs);
            const cancel = () => stop('cancelled');
            signal?.addEventListener('abort', cancel, { once: true });
            this.waiters.set(id, {
                dispose,
                resolve,
                reject,
                deadline: performance.now() + timeoutMs,
                allowBuiltinMessage:
                    message.type === 'call_method' && message.method !== 'getMediaSource',
            });
            try {
                this.worker.postMessage(message);
            } catch {
                dispose();
                this.waiters.delete(id);
                reject(new LxRuntimeError({ code: 'invalid-request' }));
            }
        });
    }

    public terminate(cause: 'worker-stopped' | 'worker-unavailable' = 'worker-stopped'): void {
        if (this.stopped) return;
        this.stopped = true;
        for (const waiter of this.waiters.values()) {
            waiter.dispose();
            waiter.reject(new LxRuntimeError({ code: cause }));
        }
        this.waiters.clear();
        for (const reqId of this.requests.keys()) this.cancelHttp(reqId);
        this.worker.terminate();
    }
}
