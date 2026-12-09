/**
 * 网易云公开歌单来源客户端
 *
 * 复用现有能力：
 * - `getMusicSheetInfo`：固定目录 provider，读取歌单元数据 / trackIds；
 * - `importMusicSheet`：已有导入接口，读取完整曲目列表。
 *
 * 安全边界：调用方只传入数字歌单 ID，绝不把用户粘贴的原始 URL 交给 provider。
 */

import pluginManager from '@infra/pluginManager/renderer';
import { checkSourceSnapshot, NETEASE_SOURCE_PLATFORM } from './common/sourceBinding';

export type NeteaseSheetSourceErrorCode =
    | 'source-not-found'
    | 'source-empty'
    | 'source-incomplete'
    | 'source-changed'
    | 'no-plugin'
    | 'sheet-missing'
    | 'binding-missing';

export class NeteaseSheetSourceError extends Error {
    constructor(
        public readonly code: NeteaseSheetSourceErrorCode,
        message?: string,
    ) {
        super(message ?? code);
        this.name = 'NeteaseSheetSourceError';
    }
}

export interface INeteaseSheetMeta {
    playlistId: string;
    title: string;
    artwork: string | null;
    description: string | null;
    updateTime: number | null;
    trackCount: number | null;
    /** 网易云返回的完整 trackIds（可能为空）。 */
    trackIds: string[];
}

export interface INeteaseSheetSnapshot {
    meta: INeteaseSheetMeta;
    musicItems: IMusic.IMusicItem[];
    expectedCount: number;
    /** 完整有序曲目列表的指纹；用于确认前二次校验。 */
    fingerprint: string;
}

function isNeteasePlugin(plugin: IPlugin.IPluginDelegate): boolean {
    return plugin.platform === 'wy' || plugin.lxSourceKey === 'wy';
}

/**
 * 从已安装插件里选择一个能读取网易云歌单的固定 provider。
 * 优先当前激活音源，其次优先 platform 为标准代码 `wy` 的实例。
 */
export function findNeteaseSheetPlugin(
    plugins: readonly IPlugin.IPluginDelegate[],
    activeSourceHash = '',
): IPlugin.IPluginDelegate | null {
    const candidates = plugins.filter(
        (plugin) =>
            isNeteasePlugin(plugin) &&
            plugin.supportedMethod?.includes('getMusicSheetInfo') &&
            plugin.supportedMethod?.includes('importMusicSheet'),
    );
    if (!candidates.length) return null;

    const active = candidates.find(
        (plugin) => plugin.hash === activeSourceHash || plugin.sourceHash === activeSourceHash,
    );
    if (active) return active;

    return (
        candidates.find((plugin) => plugin.platform === NETEASE_SOURCE_PLATFORM) ?? candidates[0]
    );
}

function normalizeItem(item: IMusic.IMusicItem): IMusic.IMusicItem | null {
    if (!item || item.id == null) return null;
    return {
        ...item,
        id: String(item.id),
        // 固定 provider 返回的平台可能来自脚本显示名，这里统一落成稳定代码。
        platform: NETEASE_SOURCE_PLATFORM,
    };
}

async function fetchNeteaseSheetMeta(
    pluginHash: string,
    playlistId: string,
): Promise<INeteaseSheetMeta> {
    let result: any;
    try {
        result = await pluginManager.callPluginMethod({
            hash: pluginHash,
            method: 'getMusicSheetInfo',
            args: [
                {
                    id: playlistId,
                    platform: NETEASE_SOURCE_PLATFORM,
                    title: '',
                },
                1,
            ],
        });
    } catch {
        throw new NeteaseSheetSourceError('source-not-found');
    }

    const sheetItem = result?.sheetItem as IMusic.IMusicSheetItem | undefined;
    if (!sheetItem || String(sheetItem.id) !== playlistId) {
        throw new NeteaseSheetSourceError('source-not-found');
    }

    const raw = (sheetItem as any).raw;
    const trackIds = Array.isArray(raw?.trackIds)
        ? raw.trackIds
              .map((entry: any) => String(entry?.id ?? entry ?? ''))
              .filter((id: string) => /^\d+$/.test(id))
        : [];
    const rawTrackCount = Number(sheetItem.worksNum ?? raw?.trackCount ?? 0);
    const rawUpdateTime = Number(raw?.updateTime ?? 0);

    return {
        playlistId,
        title: sheetItem.title ?? '',
        artwork: sheetItem.artwork ?? null,
        description: sheetItem.description ?? null,
        updateTime: Number.isFinite(rawUpdateTime) && rawUpdateTime > 0 ? rawUpdateTime : null,
        trackCount: Number.isFinite(rawTrackCount) && rawTrackCount > 0 ? rawTrackCount : null,
        trackIds,
    };
}

async function fetchNeteaseSheetTracks(
    pluginHash: string,
    playlistId: string,
): Promise<IMusic.IMusicItem[]> {
    let result: any;
    try {
        result = await pluginManager.callPluginMethod({
            hash: pluginHash,
            method: 'importMusicSheet',
            // 只传数字 ID：内置 provider 会把数字当作歌单 ID，不会请求任意 URL。
            args: [playlistId],
        });
    } catch {
        throw new NeteaseSheetSourceError('source-not-found');
    }

    return (Array.isArray(result) ? result : [])
        .map((item: IMusic.IMusicItem) => normalizeItem(item))
        .filter((item: IMusic.IMusicItem | null): item is IMusic.IMusicItem => item !== null);
}

/**
 * 读取一次网易云公开歌单快照。
 *
 * 元数据与曲目并行读取；任一失败都不会返回半截快照给写入层。
 */
export async function fetchNeteaseSheetSnapshot(
    pluginHash: string,
    playlistId: string,
): Promise<INeteaseSheetSnapshot> {
    // Worker 侧同一时间只维护一个 activeCall 上下文；这里顺序调用，
    // 避免并发请求互相覆盖、取消归属或诊断 id。
    const meta = await fetchNeteaseSheetMeta(pluginHash, playlistId);
    const musicItems = await fetchNeteaseSheetTracks(pluginHash, playlistId);

    if (musicItems.length === 0) {
        throw new NeteaseSheetSourceError('source-incomplete');
    }

    const checked = checkSourceSnapshot({
        trackIds: meta.trackIds,
        trackCount: meta.trackCount,
        musicItems,
    });
    if (checked.ok === false) {
        throw new NeteaseSheetSourceError(
            checked.reason === 'empty' ? 'source-empty' : 'source-incomplete',
        );
    }

    return {
        meta,
        musicItems,
        expectedCount: checked.expectedCount,
        fingerprint: checked.fingerprint,
    };
}
