export type RadioPlaybackFailure = 'lookup' | 'unavailable' | 'timeout' | 'unreadable' | 'network';

export class RadioPlaybackError extends Error {
    constructor(readonly reason: RadioPlaybackFailure) {
        super(reason);
    }
}

interface IRadioLineAttempt {
    ready: Promise<void>;
    dispose(): void;
}

interface IRadioAttemptOptions<Line> {
    signal: AbortSignal;
    deadline: number;
    lineTimeoutMs: (line: Line) => number;
    hedgeMs?: number;
}

const failureOrder: readonly RadioPlaybackFailure[] = [
    'timeout',
    'unavailable',
    'unreadable',
    'network',
    'lookup',
];

/** 慢才补开备用，快速失败立即换线；仅保留起播成功的实例，最多同时等两条。 */
export async function tryRadioLines<Line, Attempt extends IRadioLineAttempt>(
    lines: readonly Line[],
    start: (line: Line, timeoutMs: number) => Attempt,
    { signal, deadline, lineTimeoutMs, hedgeMs }: IRadioAttemptOptions<Line>,
): Promise<{ attempt: Attempt; alternates: Line[] }> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const active = new Map<number, Attempt>();
        const failed = new Set<number>();
        const reasons = new Set<RadioPlaybackFailure>();
        const limit = hedgeMs === undefined ? 1 : 2;
        let next = 0;
        let done = false;
        let hedge: ReturnType<typeof setTimeout> | undefined;
        const budget = setTimeout(() => fail('timeout'), Math.max(0, deadline - performance.now()));
        signal.addEventListener('abort', onAbort, { once: true });

        function finish(winner?: number) {
            done = true;
            clearTimeout(budget);
            clearTimeout(hedge);
            signal.removeEventListener('abort', onAbort);
            for (const [index, attempt] of active) {
                if (index !== winner) attempt.dispose();
            }
        }

        function onAbort() {
            finish();
            reject(signal.reason);
        }

        function fail(reason: RadioPlaybackFailure) {
            finish();
            reject(new RadioPlaybackError(reason));
        }

        function launch() {
            if (done || active.size >= limit) return;
            clearTimeout(hedge);
            while (next < lines.length) {
                const index = next++;
                const line = lines[index];
                const timeout = Math.min(lineTimeoutMs(line), deadline - performance.now());
                if (timeout < 750) {
                    reasons.add('timeout');
                    next = lines.length;
                    break;
                }
                let attempt: Attempt;
                try {
                    attempt = start(line, timeout);
                } catch (error) {
                    recordFailure(index, error);
                    continue;
                }
                active.set(index, attempt);
                void attempt.ready.then(
                    () => {
                        if (done) return;
                        finish(index);
                        resolve({
                            attempt,
                            alternates: lines.filter((_, i) => i !== index && !failed.has(i)),
                        });
                    },
                    (error: unknown) => {
                        if (done) return;
                        active.delete(index);
                        attempt.dispose();
                        recordFailure(index, error);
                        launch();
                    },
                );
                if (hedgeMs !== undefined && next < lines.length && active.size < limit) {
                    hedge = setTimeout(launch, hedgeMs);
                }
                return;
            }
            if (!active.size) fail(failureOrder.find((reason) => reasons.has(reason)) ?? 'lookup');
        }

        function recordFailure(index: number, error: unknown) {
            failed.add(index);
            reasons.add(error instanceof RadioPlaybackError ? error.reason : 'unreadable');
        }

        launch();
    });
}
