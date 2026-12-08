import { tauriInvoke } from '@infra/tauriBridge/ipc';

interface IRadioHttpResponse {
    statusCode: number;
    body: string;
    headers?: Record<string, string>;
}

export const MAX_RADIO_RESPONSE_BYTES = 1024 * 1024;

export class RadioRequestError extends Error {
    constructor(readonly statusCode: number) {
        super(`电台接口返回 HTTP ${statusCode}`);
    }
}

export function allowsRadioDirectoryCache(headers: Record<string, string> = {}): boolean {
    return !Object.entries(headers).some(([key, value]) => {
        const name = key.toLowerCase();
        return (
            (name === 'cache-control' || name === 'pragma') &&
            value.split(',').some((item) => {
                const directive = item.split('=', 1)[0].trim().toLowerCase();
                return (
                    directive === 'no-cache' ||
                    (name === 'cache-control' &&
                        (directive === 'no-store' || directive === 'must-revalidate'))
                );
            })
        );
    });
}

async function fetchPublicDirectory(url: string, signal: AbortSignal): Promise<IRadioHttpResponse> {
    const response = await fetch(url, {
        signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new RadioRequestError(response.status);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('电台响应为空');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let body = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > MAX_RADIO_RESPONSE_BYTES) throw new Error('电台响应超出容量');
            body += decoder.decode(value, { stream: true });
        }
    } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
    return {
        statusCode: response.status,
        body: body + decoder.decode(),
        headers: Object.fromEntries(response.headers.entries()),
    };
}

/** 原生命令也有硬截止；取消后忽略在途 IPC，不再使用旧页面或旧电台的结果。 */
export async function requestRadioJson<T>(
    url: string,
    {
        timeoutMs,
        signal,
        browser = false,
    }: { timeoutMs: number; signal?: AbortSignal; browser?: boolean },
): Promise<{ data: T; canCache: boolean }> {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
        () => controller.abort(new DOMException('电台请求超时', 'TimeoutError')),
        timeoutMs,
    );
    try {
        const native = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
        if (!native && !browser) throw new Error('国内电台需要桌面网络服务');
        const response: IRadioHttpResponse = native
            ? await new Promise((resolve, reject) => {
                  const cancelled = () => reject(controller.signal.reason);
                  controller.signal.addEventListener('abort', cancelled, { once: true });
                  tauriInvoke<IRadioHttpResponse>('radio_request', { url, timeoutMs })
                      .then(resolve, reject)
                      .finally(() => controller.signal.removeEventListener('abort', cancelled));
              })
            : await fetchPublicDirectory(url, controller.signal);
        controller.signal.throwIfAborted();
        if (
            !response ||
            typeof response.statusCode !== 'number' ||
            typeof response.body !== 'string'
        ) {
            throw new Error('电台接口响应无效');
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new RadioRequestError(response.statusCode);
        }
        return {
            data: JSON.parse(response.body) as T,
            canCache: allowsRadioDirectoryCache(response.headers),
        };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}
