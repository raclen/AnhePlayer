export const LX_MEDIA_BUDGET_MS = 30_000;
export const LX_MEDIA_ATTEMPT_MS = 20_000;
export const LX_HTTP_TIMEOUT_MS = 15_000;
export const LX_HTTP_MAX_MS = 30_000;

const STANDARD_METHODS = new Set([
    'GET',
    'HEAD',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'OPTIONS',
    'CONNECT',
    'TRACE',
    'QUERY',
]);

const ISSUE_CODES = [
    'timeout',
    'network',
    'tls',
    'redirect',
    'invalid-method',
    'invalid-url',
    'invalid-body',
    'invalid-request',
    'response-too-large',
    'client-unavailable',
    'request-limit',
    'cancelled',
    'worker-unavailable',
    'worker-stopped',
    'plugin-not-found',
    'playlist-unavailable',
    'script-error',
    'script-callback',
    'http-status',
    'invalid-response',
    'empty-response',
    'no-url',
    'unsupported-quality',
] as const;
const CONTENT_KINDS = ['html', 'json', 'text', 'binary', 'empty'] as const;

export type LxIssueCode = (typeof ISSUE_CODES)[number];
export type LxContentKind = (typeof CONTENT_KINDS)[number];

export interface LxFailure {
    code: LxIssueCode;
    status?: number;
    content?: LxContentKind;
}

export interface LxUpdateAlert {
    log: string;
    updateUrl?: string;
}

export interface LxPluginUpdateNotice {
    sourceName: string;
    log: string;
}

export interface LxMediaFailure extends LxFailure {
    attempts: number;
    failureQuality?: IMusic.IQualityKey;
    budgetExceeded?: boolean;
}

export function normalizeLxMethod(method: unknown): string {
    const value = method ?? 'GET';
    if (typeof value !== 'string' || !value || /[^!#$%&'*+.^_`|~0-9A-Za-z-]/.test(value)) {
        throw new LxRuntimeError({ code: 'invalid-method' });
    }
    const upper = value.toUpperCase();
    return STANDARD_METHODS.has(upper) ? upper : value;
}

export function boundedTimeout(value: unknown, fallback: number, max: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.min(max, Math.ceil(value))
        : fallback;
}

export function throwIfLxCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) throw new LxRuntimeError({ code: 'cancelled' });
}

export function withLxTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<T> {
    return new Promise((resolve, reject) => {
        const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
        };
        const cancel = () => {
            finish();
            reject(new LxRuntimeError({ code: 'cancelled' }));
        };
        const timer = setTimeout(() => {
            finish();
            reject(new LxRuntimeError({ code: 'timeout' }));
        }, timeoutMs);
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
        promise.then(
            (value) => {
                finish();
                resolve(value);
            },
            (error) => {
                finish();
                reject(error);
            },
        );
    });
}

export function readLxBuiltinMessage(value: unknown): string | undefined {
    if (typeof value === 'string' && /^(?:汽水搜索|QQ (?:音乐)?歌单|QQ音乐歌单)/.test(value)) {
        return value.slice(0, 160);
    }
}

/** Worker 与原生边界只接受固定枚举和合法 HTTP 状态，不传递脚本原文或响应正文。 */
export function readLxFailure(value: unknown): LxFailure | undefined {
    if (typeof value !== 'object' || value === null) return;
    const { code, status, content } = value as Partial<LxFailure>;
    if (!code || !ISSUE_CODES.includes(code)) return;
    return {
        code,
        ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
            ? { status }
            : {}),
        ...(content && CONTENT_KINDS.includes(content) ? { content } : {}),
    };
}

export class LxRuntimeError extends Error {
    constructor(
        public readonly failure: LxFailure,
        message?: string,
    ) {
        super(message ?? (failure.code === 'script-callback' ? '洛雪音源回调失败' : failure.code));
        this.name = 'LxRuntimeError';
    }
}

/** 不回传原始异常；只在内存中提取故障类别和明确的 HTTP 状态。 */
export function describeLxFailure(
    error: unknown,
    fallback: LxIssueCode = 'script-error',
): LxFailure {
    let message = '';
    try {
        if (error instanceof LxRuntimeError)
            return readLxFailure(error.failure) ?? { code: fallback };
        const detail =
            typeof error === 'string' ? error : error instanceof Error ? error.message : '';
        if (typeof detail === 'string') message = detail.slice(0, 512).toLowerCase();
    } catch {
        // 音源抛出的异常也可能是代理对象或自定义 getter。
        return { code: fallback };
    }
    const known = ISSUE_CODES.find((code) => code === message);
    if (known) return { code: known };
    const status = /\bhttp\s+([45]\d{2})\b/.exec(message)?.[1];
    if (status) return { code: 'http-status', status: Number(status) };
    if (/timeout|timed out|超时/.test(message)) return { code: 'timeout' };
    if (/certificate|证书/.test(message)) return { code: 'tls' };
    if (/empty response|空响应/.test(message)) return { code: 'empty-response' };
    if (/not valid json|unexpected token|invalid json|不是合法 json/.test(message)) {
        return { code: 'invalid-response' };
    }
    if (/network|fetch failed|\bconnection\b|网络|连接失败/.test(message))
        return { code: 'network' };
    return { code: fallback };
}

export function isLxRetryable(failure: LxFailure): boolean {
    return (
        failure.code === 'network' ||
        (failure.code === 'http-status' && (failure.status ?? 0) >= 500)
    );
}

export function preferLxHttpFailure(failure: LxFailure, httpFailure?: LxFailure): LxFailure {
    if (!httpFailure) return failure;
    return [
        'script-error',
        'script-callback',
        'invalid-response',
        'empty-response',
        'no-url',
    ].includes(failure.code)
        ? httpFailure
        : failure;
}

export function httpResponseKind(headers: Record<string, string>, body: unknown): LxContentKind {
    if (body == null || body === '') return 'empty';
    if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return 'binary';
    if (typeof body === 'object') return 'json';
    if (
        headers['content-type']?.toLowerCase().includes('html') ||
        (typeof body === 'string' && /^\s*<(?:!doctype\s+html|html\b)/i.test(body.slice(0, 128)))
    ) {
        return 'html';
    }
    return 'text';
}

export function readLxUpdateUrl(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 1024) return;
    try {
        const url = new URL(value);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password)
            return value;
    } catch {
        // 更新链接格式不合法时只展示说明。
    }
}

export function readLxUpdateAlert(value: unknown): LxUpdateAlert | undefined {
    if (typeof value !== 'object' || value === null) return;
    const { log, updateUrl } = value as Partial<LxUpdateAlert>;
    if (typeof log !== 'string' || !log.trim()) return;
    return { log: log.slice(0, 1024), updateUrl: readLxUpdateUrl(updateUrl) };
}
