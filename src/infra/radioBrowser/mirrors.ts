export const RADIO_BROWSER_PRIMARY_MIRRORS = [
    'https://de1.api.radio-browser.info',
    'https://de2.api.radio-browser.info',
];

export function normalizeRadioBrowserMirror(value: unknown): string | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    const name = value.trim();
    try {
        const url = new URL(name.includes('://') ? name : `https://${name}`);
        return url.protocol === 'https:' &&
            /^[a-z\d-]+\.api\.radio-browser\.info$/.test(url.hostname) &&
            !url.port &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash &&
            url.pathname === '/'
            ? url.origin
            : null;
    } catch {
        return null;
    }
}

/** 首选立即开始，慢请求才补发备用；快速失败立即换，最多两路同时运行。 */
export async function raceRadioBrowserMirrors<T>(
    candidates: readonly string[],
    run: (base: string, signal: AbortSignal, timeoutMs: number) => Promise<T>,
    {
        signal,
        timeoutMs = 5500,
        hedgeMs = 1300,
    }: { signal?: AbortSignal; timeoutMs?: number; hedgeMs?: number } = {},
): Promise<T> {
    signal?.throwIfAborted();
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
        let next = 0;
        let active = 0;
        let settled = false;
        let hedge: ReturnType<typeof setTimeout> | undefined;
        const budgetError = new Error('电台目录请求超时');
        let lastError: unknown = budgetError;
        const onAbort = () => finish(() => reject(signal?.reason));
        const budget = setTimeout(() => finish(() => reject(lastError)), timeoutMs);

        function finish(callback: () => void) {
            if (settled) return;
            settled = true;
            clearTimeout(hedge);
            clearTimeout(budget);
            signal?.removeEventListener('abort', onAbort);
            controller.abort();
            callback();
        }

        function launch() {
            if (settled || active >= 2 || next >= candidates.length) return;
            clearTimeout(hedge);
            const base = candidates[next++];
            const remainingMs = Math.floor(deadline - performance.now());
            if (remainingMs < 500 && active > 0) return;
            if (remainingMs < 500) {
                finish(() => reject(lastError));
                return;
            }
            active++;
            Promise.resolve()
                .then(() => {
                    controller.signal.throwIfAborted();
                    return run(base, controller.signal, remainingMs);
                })
                .then(
                    (result) => finish(() => resolve(result)),
                    (error: unknown) => {
                        active--;
                        if (settled) return;
                        lastError = error;
                        if (next < candidates.length) launch();
                        else if (!active) finish(() => reject(lastError));
                    },
                );
            if (next < candidates.length && active < 2) hedge = setTimeout(launch, hedgeMs);
        }

        if (!candidates.length) {
            finish(() => reject(new Error('没有可用的电台目录节点')));
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        launch();
    });
}
