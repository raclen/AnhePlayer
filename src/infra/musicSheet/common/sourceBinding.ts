/**
 * 歌单来源绑定 — 纯函数
 *
 * 首版只支持网易云公开歌单。这里只做输入解析、来源指纹和「只追加」计划，
 * 不发起任何网络请求，便于非 UI 回归测试。
 */

export const NETEASE_SOURCE_PLATFORM = 'wy';

const NETEASE_HOSTS = new Set(['music.163.com', 'y.music.163.com', 'm.music.163.com']);
const PLAYLIST_ID_PATTERN = /^\d{4,}$/;

export interface IParsedNeteaseSheetLink {
    playlistId: string;
    /** 规范化后的展示地址；不会用它发起请求。 */
    canonicalUrl: string;
}

function extractFirstUrl(value: string): string | null {
    return value.match(/https?:\/\/[^\s"'<>，。；、]+/i)?.[0] ?? null;
}

function playlistIdFromHash(hash: string): string | null {
    const queryIndex = hash.indexOf('?');
    if (queryIndex < 0) return null;
    const params = new URLSearchParams(hash.slice(queryIndex + 1));
    return params.get('id') ?? params.get('playlistId');
}

/**
 * 从粘贴内容中解析网易云公开歌单 ID。
 *
 * 安全边界：
 * - 只接受网易云官方域名（精确匹配）或纯数字歌单 ID；
 * - 不接受短链接、其他站点或任意 URL，解析结果也不会被当作请求地址；
 * - 后续 provider 只使用数字 ID 走固定目录接口。
 */
export function parseNeteaseSheetInput(value: string): IParsedNeteaseSheetLink | null {
    const trimmed = value.trim();
    if (!trimmed) return null;

    if (PLAYLIST_ID_PATTERN.test(trimmed)) {
        return {
            playlistId: trimmed,
            canonicalUrl: `https://music.163.com/playlist?id=${trimmed}`,
        };
    }

    const firstUrl = extractFirstUrl(trimmed) ?? trimmed;
    let parsed: URL;
    try {
        parsed = new URL(firstUrl);
    } catch {
        return null;
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!NETEASE_HOSTS.has(parsed.hostname.toLowerCase())) return null;

    const idFromQuery = parsed.searchParams.get('id') ?? parsed.searchParams.get('playlistId');
    const idFromHash = playlistIdFromHash(parsed.hash);
    const idFromPath = parsed.pathname.match(/\/playlist(?:\/detail)?\/(\d+)/i)?.[1] ?? null;
    const playlistId = idFromQuery ?? idFromHash ?? idFromPath;

    if (!playlistId || !PLAYLIST_ID_PATTERN.test(playlistId)) return null;
    return {
        playlistId,
        canonicalUrl: `https://music.163.com/playlist?id=${playlistId}`,
    };
}

export function uniqueTrackIds(items: ReadonlyArray<{ id?: unknown }>): string[] {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of items) {
        const id = item?.id == null ? '' : String(item.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
    }
    return ids;
}

/** 合并已知曲目 ID，保留首次出现顺序并去重。 */
export function mergeSyncedTrackIds(
    previous: readonly string[],
    next: readonly string[],
): string[] {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const id of [...previous, ...next]) {
        const normalized = id == null ? '' : String(id);
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        merged.push(normalized);
    }
    return merged;
}

/**
 * 来源指纹：曲目顺序或数量变化都会得到不同结果。
 * 用于「预览后、确认前来源被修改」的二次校验。
 */
export function createSourceFingerprint(
    trackIds: readonly string[],
    trackCount: number | null | undefined,
): string {
    return `${trackCount ?? ''}\u0001${trackIds.join('\u0000')}`;
}

export type SourceSnapshotCheckResult =
    | {
          ok: true;
          expectedCount: number;
          fingerprint: string;
      }
    | {
          ok: false;
          reason: 'empty' | 'incomplete';
      };

function countByIds(ids: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const id of ids) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
}

function sameIdCounts(left: Map<string, number>, right: Map<string, number>): boolean {
    if (left.size !== right.size) return false;
    for (const [id, count] of left) {
        if (right.get(id) !== count) return false;
    }
    return true;
}

/**
 * 严格校验来源快照是否完整、且曲目列表与 trackIds 一致。
 *
 * 只要 trackCount / trackIds / 曲目列表任一维度对不上，就拒绝快照，
 * 避免把「计数不足」误判成「没有新增」。
 */
export function checkSourceSnapshot(params: {
    trackIds: readonly string[];
    trackCount: number | null;
    musicItems: readonly IMusic.IMusicItem[];
}): SourceSnapshotCheckResult {
    const { trackIds, trackCount, musicItems } = params;
    const itemIds = musicItems.map((item) => String(item.id));
    const uniqueMetaIds = [...new Set(trackIds)];
    const expectedCount = Math.max(trackCount ?? 0, trackIds.length, musicItems.length);

    if (expectedCount === 0) {
        return { ok: false, reason: 'empty' };
    }

    if (trackIds.length > 0) {
        if (expectedCount > trackIds.length || expectedCount > musicItems.length) {
            return { ok: false, reason: 'incomplete' };
        }
        if (trackCount != null && trackCount !== trackIds.length) {
            return { ok: false, reason: 'incomplete' };
        }
        if (
            itemIds.length !== trackIds.length ||
            itemIds.some((id, index) => id !== trackIds[index]) ||
            !sameIdCounts(countByIds(trackIds), countByIds(itemIds)) ||
            uniqueMetaIds.length !== new Set(itemIds).size
        ) {
            return { ok: false, reason: 'incomplete' };
        }
    } else if (expectedCount > musicItems.length) {
        return { ok: false, reason: 'incomplete' };
    }

    const fingerprintTrackIds = trackIds.length ? trackIds : uniqueTrackIds(musicItems);
    return {
        ok: true,
        expectedCount,
        fingerprint: createSourceFingerprint(fingerprintTrackIds, expectedCount),
    };
}

export function trackMediaKey(platform: string, id: string): string {
    return `${platform}\u0000${String(id)}`;
}

export interface ISheetAppendPlan {
    /** 只包含当前本地没有、且历史上从未同步过的曲目；保持来源顺序。 */
    additions: IMusic.IMusicItem[];
    /** 来源中已存在于本地歌单的曲目数。 */
    skippedLocal: number;
    /** 来源中曾经同步过、但当前不在本地（通常是被手工移除）的曲目数。 */
    skippedKnown: number;
    /** 来源自身重复、且首次出现已进入追加计划的曲目数。 */
    skippedDuplicate: number;
    /** 来源条目的总数。 */
    sourceCount: number;
}

/**
 * 计算「只追加」计划。
 *
 * 规则：
 * - 不改动、不重排本地已有条目；
 * - 本地已有的 platform+id 不重复追加；
 * - 曾经同步过的 ID 不再追加，避免把用户手工删除的歌曲复活；
 * - 来源重复项只保留首次出现（本地存储以 platform+id 为关系键）。
 */
export function planSheetAppend(params: {
    sourceItems: readonly IMusic.IMusicItem[];
    syncedTrackIds: readonly string[];
    localKeys: ReadonlySet<string>;
}): ISheetAppendPlan {
    const knownIds = new Set(params.syncedTrackIds.map((id) => String(id)));
    const plannedKeys = new Set(params.localKeys);
    const additions: IMusic.IMusicItem[] = [];
    let skippedLocal = 0;
    let skippedKnown = 0;
    let skippedDuplicate = 0;

    for (const item of params.sourceItems) {
        const id = item?.id == null ? '' : String(item.id);
        const platform = item?.platform ? String(item.platform) : NETEASE_SOURCE_PLATFORM;
        if (!id) continue;

        const key = trackMediaKey(platform, id);
        if (params.localKeys.has(key)) {
            skippedLocal += 1;
            continue;
        }
        if (knownIds.has(id)) {
            skippedKnown += 1;
            continue;
        }
        if (plannedKeys.has(key)) {
            skippedDuplicate += 1;
            continue;
        }

        plannedKeys.add(key);
        additions.push(item);
    }

    return {
        additions,
        skippedLocal,
        skippedKnown,
        skippedDuplicate,
        sourceCount: params.sourceItems.length,
    };
}
