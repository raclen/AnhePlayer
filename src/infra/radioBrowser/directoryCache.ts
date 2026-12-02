import { isRadioDirectoryStation, type IRadioBrowserMusicItem } from '@common/radioBrowser';
import { asyncKV } from '@renderer/common/kvStore';

const STORAGE_KEY = 'radio.directory.v1';
const FRESHNESS = 15 * 60 * 1000;
const RETENTION = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 24;
const MAX_BYTES = 4 * 1024 * 1024;
export const MAX_EXPLORE_STATIONS = 1200;
const encoder = new TextEncoder();

export interface IRadioDirectoryPage {
    data: IRadioBrowserMusicItem[];
    nextOffset: number | null;
}

interface ISnapshot extends IRadioDirectoryPage {
    key: string;
    savedAt: number;
}

export interface IRadioDirectoryResult extends IRadioDirectoryPage {
    cachedAt?: number;
    refreshFailed?: boolean;
}

export interface IRadioDirectoryLoadOptions {
    force?: boolean;
    onCached?: (result: IRadioDirectoryResult) => void;
}

interface INetworkPage {
    page: IRadioDirectoryPage;
    canCache: boolean;
    partial?: boolean;
}

// 显式白名单：即使上游对象增加字段，也不落盘直播地址、原始响应或其他 URL。
const CACHE_FIELDS = [
    'key',
    'savedAt',
    'data',
    'nextOffset',
    'platform',
    'id',
    'title',
    'artist',
    'album',
    'radioBrowser',
    'country',
    'countryCode',
    'language',
    'tags',
    'codec',
    'bitrate',
    'geoLat',
    'geoLong',
    'clickCount',
    'clickTrend',
    'votes',
];
let entriesPromise: Promise<Map<string, ISnapshot>> | undefined;
const pendingRequests = new Map<string, Promise<INetworkPage>>();

function retained(savedAt: number, now: number): boolean {
    const age = now - savedAt;
    return age >= 0 && age <= RETENTION;
}

function validSnapshot(value: unknown): value is ISnapshot {
    const entry = value as Partial<ISnapshot> | null;
    return (
        typeof entry?.key === 'string' &&
        /^[\da-f]{64}$/.test(entry.key) &&
        Number.isFinite(entry.savedAt) &&
        (entry.nextOffset === null ||
            (Number.isSafeInteger(entry.nextOffset) && entry.nextOffset > 0)) &&
        Array.isArray(entry.data) &&
        entry.data.length <= MAX_EXPLORE_STATIONS &&
        entry.data.every(isRadioDirectoryStation) &&
        new Set(entry.data.map((station) => station.id)).size === entry.data.length
    );
}

function readEntries(): Promise<Map<string, ISnapshot>> {
    return (entriesPromise ??= asyncKV
        .get(STORAGE_KEY)
        .then((raw) => {
            if (
                typeof raw !== 'string' ||
                raw.length > MAX_BYTES ||
                encoder.encode(raw).length > MAX_BYTES
            ) {
                return new Map<string, ISnapshot>();
            }
            const decoded: unknown = JSON.parse(raw);
            if (!Array.isArray(decoded) || decoded.length > MAX_ENTRIES)
                return new Map<string, ISnapshot>();
            const now = Date.now();
            return new Map(
                decoded
                    .filter(validSnapshot)
                    .filter(({ savedAt }) => retained(savedAt, now))
                    .map((entry) => [entry.key, entry]),
            );
        })
        .catch(() => new Map<string, ISnapshot>()));
}

async function hashKey(requestKey: string): Promise<string | undefined> {
    try {
        const digest = await crypto.subtle.digest('SHA-256', encoder.encode(requestKey));
        return Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, '0'),
        ).join('');
    } catch {
        // 非安全上下文或存储不可用时，可继续在线浏览。
        return undefined;
    }
}

async function store(key: string, result: INetworkPage): Promise<void> {
    if (result.canCache && result.partial) return;
    const entries = await readEntries();
    const now = Date.now();
    if (result.canCache) {
        entries.set(key, { ...result.page, key, savedAt: now });
    } else if (!entries.delete(key)) {
        return;
    }

    const recent = [...entries.values()]
        .filter(({ savedAt }) => retained(savedAt, now))
        .sort((a, b) => b.savedAt - a.savedAt)
        .slice(0, MAX_ENTRIES);
    // 逐条计算字节数，同时约束内存和持久化容量。
    let remainingBytes = MAX_BYTES - 2;
    const serialized: string[] = [];
    entries.clear();
    for (const entry of recent) {
        const json = JSON.stringify(entry, CACHE_FIELDS);
        const bytes = encoder.encode(json).length + (serialized.length ? 1 : 0);
        if (bytes > remainingBytes) continue;
        serialized.push(json);
        remainingBytes -= bytes;
        entries.set(entry.key, entry);
    }
    // 同一渲染进程的写事务按创建顺序提交；存储失败不影响本次在线结果。
    await asyncKV.set(STORAGE_KEY, `[${serialized.join(',')}]`).catch(() => {});
}

export async function loadRadioDirectory(
    request: { key: string; limit: number; nextOffset?: number },
    fetchPage: () => Promise<INetworkPage>,
    { force = false, onCached }: IRadioDirectoryLoadOptions = {},
): Promise<IRadioDirectoryResult> {
    const key = await hashKey(request.key);
    const snapshot = key ? (await readEntries()).get(key) : undefined;
    const now = Date.now();
    const cached =
        snapshot &&
        snapshot.data.length <= request.limit &&
        (snapshot.nextOffset === null || snapshot.nextOffset === request.nextOffset) &&
        retained(snapshot.savedAt, now)
            ? { data: snapshot.data, nextOffset: snapshot.nextOffset, cachedAt: snapshot.savedAt }
            : undefined;
    if (cached && !force && now - cached.cachedAt < FRESHNESS) return cached;
    if (cached) onCached?.(cached);

    let pending = pendingRequests.get(request.key);
    if (!pending) {
        pending = fetchPage()
            .then(async (result) => {
                if (key) await store(key, result);
                return result;
            })
            .finally(() => pendingRequests.delete(request.key));
        pendingRequests.set(request.key, pending);
    }
    try {
        const result = await pending;
        if (cached && result.partial && result.canCache) return { ...cached, refreshFailed: true };
        return result.page;
    } catch (error) {
        if (!cached) throw error;
        return { ...cached, refreshFailed: true };
    }
}
