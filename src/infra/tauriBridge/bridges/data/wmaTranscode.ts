/**
 * 本地 WMA 转码（PC 端）。
 *
 * WebView 不能直接解码 WMA。首次播放本地 `.wma`（Standard / Pro / Lossless）时，
 * 由原生组件解码成 FLAC 写入缓存，再用 asset 协议播放缓存文件；之后直接命中缓存。
 *
 * 纯逻辑与注入依赖分离：调用方注入 `invoke` / `toAssetUrl`，便于非 UI 测试。
 * 失败一律抛出带原生错误码的 `WmaPlaybackError`——上层据此给出明确原因，
 * 且本地曲目不参与在线同名换源。
 */
import { extOf, fileUrlToPath, isAbsolutePath } from './pathUtils';

export const WMA_EXT = '.wma';

/** 原生输出格式（与 native/wma/include/anhe_wma.h 一致）。 */
export enum WmaKind {
    Flac = 1,
    Wav = 2,
}

/** 原生错误码（与 anhe_wma.h 一致；-1 表示本次构建未接入原生组件）。 */
export enum WmaCode {
    Ok = 0,
    Invalid = 1,
    Unsupported = 2,
    Protected = 3,
    Io = 4,
    TooLarge = 5,
    Cancelled = 6,
    Unavailable = -1,
    Timeout = -3,
}

export interface IWmaProbeResult {
    durationMs?: number;
    sampleRate?: number;
    channels?: number;
    bitsPerSample?: number;
    codec?: number;
    title?: string | null;
    artist?: string | null;
    album?: string | null;
}

/** 与 local_parse_meta 对齐的元数据形状（duration 单位为秒）。 */
export interface IWmaAudioMeta {
    title?: string;
    artist?: string;
    album?: string;
    duration?: number;
}

export interface IWmaTranscodeDeps {
    invoke<T>(command: string, args: Record<string, unknown>): Promise<T>;
    toAssetUrl(path: string): string;
}

export class WmaPlaybackError extends Error {
    readonly name = 'WmaPlaybackError';

    constructor(
        readonly code: number,
        message?: string,
    ) {
        super(message ?? `wma-${code}`);
    }
}

export function isWmaPath(pathOrUrl: string | null | undefined): boolean {
    return !!pathOrUrl && extOf(String(pathOrUrl)) === WMA_EXT;
}

/** 从本地曲目对象解析磁盘路径（localPath 优先，其次 file URL）。 */
export function resolveLocalPathOf(
    item: { localPath?: unknown; url?: unknown } | null | undefined,
): string | null {
    if (!item) return null;
    if (typeof item.localPath === 'string' && item.localPath) return item.localPath;
    const url = item.url;
    if (typeof url === 'string' && url) {
        try {
            const path = fileUrlToPath(url);
            if (isAbsolutePath(path)) return path;
        } catch {
            /* 不是本地 file URL */
        }
    }
    return null;
}

export function isLocalWmaItem(
    item: { localPath?: unknown; url?: unknown } | null | undefined,
): boolean {
    const path = resolveLocalPathOf(item);
    return !!path && isWmaPath(path);
}

/** 原生错误码 → i18n key（命名空间 local_music）。 */
export function wmaErrorMessageKey(code: number): string {
    switch (code) {
        case WmaCode.Unsupported:
            return 'local_music.wma_unsupported';
        case WmaCode.Protected:
            return 'local_music.wma_protected';
        case WmaCode.Io:
            return 'local_music.wma_io_error';
        case WmaCode.TooLarge:
            return 'local_music.wma_too_large';
        case WmaCode.Cancelled:
            return 'local_music.wma_cancelled';
        case WmaCode.Unavailable:
            return 'local_music.wma_unavailable';
        case WmaCode.Timeout:
            return 'local_music.wma_timeout';
        case WmaCode.Invalid:
        default:
            return 'local_music.wma_invalid';
    }
}

/** Tauri 的 `Err` 载荷或原生错误对象 → 带错误码的播放异常。 */
export function toWmaPlaybackError(error: unknown): WmaPlaybackError {
    if (error instanceof WmaPlaybackError) return error;
    if (typeof error === 'object' && error !== null) {
        const candidate = error as { code?: unknown; message?: unknown };
        if (typeof candidate.code === 'number') {
            return new WmaPlaybackError(
                candidate.code,
                typeof candidate.message === 'string' ? candidate.message : undefined,
            );
        }
    }
    return new WmaPlaybackError(WmaCode.Io, typeof error === 'string' ? error : undefined);
}

export function isWmaPlaybackError(error: unknown): error is WmaPlaybackError {
    if (error instanceof WmaPlaybackError) return true;
    if (typeof error !== 'object' || error === null) return false;
    const candidate = error as { name?: unknown; code?: unknown };
    return candidate.name === 'WmaPlaybackError' && typeof candidate.code === 'number';
}

/** 把原生探测结果转换成曲库元数据；空字符串不覆盖已有值。 */
export function wmaProbeToAudioMeta(probe: IWmaProbeResult | null | undefined): IWmaAudioMeta {
    if (!probe || typeof probe !== 'object') return {};
    const text = (value: unknown) =>
        typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const meta: IWmaAudioMeta = {};
    const title = text(probe.title);
    const artist = text(probe.artist);
    const album = text(probe.album);
    if (title) meta.title = title;
    if (artist) meta.artist = artist;
    if (album) meta.album = album;
    if (typeof probe.durationMs === 'number' && probe.durationMs > 0) {
        meta.duration = probe.durationMs / 1000;
    }
    return meta;
}

/** 探测 .wma 元数据；失败返回空对象，由调用方保留原有兜底值。 */
export async function probeWmaMeta(
    filePath: string,
    invoke: IWmaTranscodeDeps['invoke'],
): Promise<IWmaAudioMeta> {
    try {
        const probe = await invoke<IWmaProbeResult | null>('wma_probe', { filePath });
        return wmaProbeToAudioMeta(probe);
    } catch {
        return {};
    }
}

/**
 * 首播转码为 FLAC 缓存并返回 asset URL。
 *
 * `taskId` 用于取消：切换歌曲/暂停时调用 `wma_cancel`，原生在检查点返回 CANCELLED。
 */
export async function prepareWmaSource(
    localPath: string,
    options: {
        taskId: string;
        deps: IWmaTranscodeDeps;
        kind?: number;
        signal?: AbortSignal;
    },
): Promise<{ url: string; cachePath: string; release: () => void }> {
    const { taskId, deps, kind = WmaKind.Flac, signal } = options;
    if (signal?.aborted) throw new WmaPlaybackError(WmaCode.Cancelled);

    return new Promise((resolve, reject) => {
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            void deps.invoke('wma_release', { taskId }).catch(() => {});
        };
        const cancel = () => {
            void deps.invoke('wma_cancel', { taskId }).catch(() => {});
            reject(new WmaPlaybackError(WmaCode.Cancelled));
        };
        signal?.addEventListener('abort', cancel, { once: true });
        void deps
            .invoke<string>('wma_prepare', { filePath: localPath, kind, taskId })
            .then(
                (cachePath) => {
                    if (signal?.aborted) {
                        // IPC 可能已完成但回包晚于取消；不能留下无人读取的缓存租约。
                        release();
                        return;
                    }
                    try {
                        if (!cachePath || typeof cachePath !== 'string')
                            throw new WmaPlaybackError(WmaCode.Io);
                        resolve({ url: deps.toAssetUrl(cachePath), cachePath, release });
                    } catch (error) {
                        release();
                        reject(toWmaPlaybackError(error));
                    }
                },
                (error) => reject(toWmaPlaybackError(error)),
            )
            .finally(() => signal?.removeEventListener('abort', cancel));
    });
}
