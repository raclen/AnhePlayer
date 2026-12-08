import { isDomesticRadioId, type IRadioStation, type IRadioStream } from '@common/radioBrowser';
import { requestRadioJson } from './request';
import {
    DOMESTIC_PAGE_LIMIT,
    getDomesticPresetStreams,
    mergeDomesticStations,
    parseDomesticDirectory,
    parseDomesticStream,
} from './domesticCatalog';

const BASE = 'https://music.163.com/api/voice/broadcast/channel';
const MAX_PAGES = 3;
const DIRECTORY_BUDGET_MS = 8000;

async function fetchDirectory(): Promise<IRadioStation[]> {
    const deadline = performance.now() + DIRECTORY_BUDGET_MS;
    let cursor: [string, number] = ['0', -1];
    const seen = new Set([cursor.join(':')]);
    const stations: IRadioStation[] = [];
    for (let index = 0; index < MAX_PAGES; index++) {
        const timeoutMs = Math.min(5000, Math.floor(deadline - performance.now()));
        if (timeoutMs < 500) throw new Error('国内电台目录请求超时');
        const params = new URLSearchParams({
            categoryId: '0',
            regionId: '0',
            limit: String(DOMESTIC_PAGE_LIMIT),
            lastId: cursor[0],
            score: String(cursor[1]),
        });
        const response = await requestRadioJson<unknown>(`${BASE}/list?${params}`, { timeoutMs });
        const page = parseDomesticDirectory(response.data);
        stations.push(...page.stations);
        if (!page.next) return mergeDomesticStations(stations);
        cursor = page.next;
        const key = cursor.join(':');
        if (seen.has(key)) throw new Error('国内电台目录游标重复');
        seen.add(key);
    }
    throw new Error('国内电台目录超过分页上限');
}

let pendingDirectory: Promise<IRadioStation[]> | undefined;

export function loadDomesticDirectory(): Promise<IRadioStation[]> {
    // 遵循上游 no-store；只合并并行请求，不落盘，也不在页面外长期缓存。
    return (pendingDirectory ??= fetchDirectory().finally(() => {
        pendingDirectory = undefined;
    }));
}

export async function resolveDomesticStreams(
    id: string,
    signal?: AbortSignal,
): Promise<IRadioStream[]> {
    signal?.throwIfAborted();
    const known = getDomesticPresetStreams(id);
    if (known.length) return known;
    if (!isDomesticRadioId(id) || !id.startsWith('wyfm:')) throw new Error('未知国内电台');
    const channelId = id.slice('wyfm:'.length);
    const params = new URLSearchParams({ channelId });
    const result = await requestRadioJson<unknown>(`${BASE}/currentinfo?${params}`, {
        timeoutMs: 4000,
        signal,
    });
    return [parseDomesticStream(result.data, channelId)];
}
