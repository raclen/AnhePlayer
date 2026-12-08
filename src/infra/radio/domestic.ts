import { isDomesticRadioId, type IRadioStation, type IRadioStream } from '@common/radioBrowser';
import { requestRadioJson } from './request';
import {
    DOMESTIC_PAGE_LIMIT,
    getDomesticDirectoryCategoryId,
    getDomesticPresetStreams,
    getDomesticSeedStations,
    mergeDomesticStations,
    parseDomesticDirectory,
    parseDomesticStreams,
    type DomesticRadioFilter,
} from './domesticCatalog';

const BASE = 'https://music.163.com/api/voice/broadcast/channel';
const MAX_PAGES = 3;
const DIRECTORY_BUDGET_MS = 8000;

export interface IDomesticRadioDirectory {
    stations: IRadioStation[];
    /** 完整全国目录中的原始候选，不能用已按地区和名称去重的展示列表代替。 */
    favoriteCandidates?: IRadioStation[];
}

export async function loadDomesticDirectory(
    category: DomesticRadioFilter,
    signal: AbortSignal,
): Promise<IDomesticRadioDirectory> {
    signal.throwIfAborted();
    const categoryId = getDomesticDirectoryCategoryId(category);
    if (categoryId === undefined) return { stations: getDomesticSeedStations(category) };

    // 只按需拉取当前分类；遵循上游 no-store，不落盘。
    const deadline = performance.now() + DIRECTORY_BUDGET_MS;
    let cursor: [string, number] = ['0', -1];
    const seen = new Set([cursor.join(':')]);
    const online: IRadioStation[] = [];
    for (let index = 0; index < MAX_PAGES; index++) {
        const timeoutMs = Math.min(5000, Math.floor(deadline - performance.now()));
        if (timeoutMs < 500) throw new Error('国内电台目录请求超时');
        const params = new URLSearchParams({
            categoryId: String(categoryId),
            regionId: '0',
            limit: String(DOMESTIC_PAGE_LIMIT),
            lastId: cursor[0],
            score: String(cursor[1]),
        });
        const response = await requestRadioJson<unknown>(`${BASE}/list?${params}`, {
            timeoutMs,
            signal,
        });
        signal.throwIfAborted();
        const page = parseDomesticDirectory(response.data);
        online.push(...page.stations);
        if (!page.next) {
            return {
                stations: mergeDomesticStations(online, category),
                favoriteCandidates:
                    category === 'all' ? [...getDomesticSeedStations('all'), ...online] : undefined,
            };
        }
        cursor = page.next;
        const key = cursor.join(':');
        if (seen.has(key)) throw new Error('国内电台目录游标重复');
        seen.add(key);
    }
    throw new Error('国内电台目录超过分页上限');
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
    return parseDomesticStreams(result.data, channelId);
}
