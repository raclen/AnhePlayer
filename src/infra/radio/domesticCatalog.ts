import {
    DOMESTIC_RADIO_PLATFORM,
    RADIO_BROWSER_PLATFORM,
    isDomesticRadioId,
    type IRadioStation,
    type IRadioStream,
} from '@common/radioBrowser';

const NETWORK_REGION = '网络台';
// 分类顺序与 AnhePlayer Android 一致，数值是网易广播的目录分类 ID。
export const DOMESTIC_RADIO_CATEGORIES = {
    music: 1,
    traffic: 3,
    economy: 4,
    arts: 5,
    city: 6,
    sports: 7,
    bilingual: 8,
    general: 9,
    life: 10,
    travel: 11,
    folk: 12,
    dialect: -1,
    news: 2,
} as const;
type DomesticRadioCategory = keyof typeof DOMESTIC_RADIO_CATEGORIES;
export type DomesticRadioFilter = DomesticRadioCategory | 'all' | 'network';

export const DOMESTIC_RADIO_REGIONS = [
    '央广',
    '北京',
    '天津',
    '河北',
    '山西',
    '内蒙古',
    '辽宁',
    '吉林',
    '黑龙江',
    '上海',
    '江苏',
    '浙江',
    '安徽',
    '福建',
    '江西',
    '山东',
    '河南',
    '湖北',
    '湖南',
    '广东',
    '广西',
    '海南',
    '重庆',
    '四川',
    '贵州',
    '云南',
    '西藏',
    '陕西',
    '甘肃',
    '青海',
    '宁夏',
    '新疆',
    NETWORK_REGION,
];
const regions = new Set(DOMESTIC_RADIO_REGIONS);

export function normalizeDomesticRegion(value: unknown): string {
    return typeof value === 'string' && regions.has(value) ? value : '';
}

function station(
    id: string,
    title: string,
    region: string,
    tag: string,
    codec = '',
): IRadioStation {
    return {
        platform: DOMESTIC_RADIO_PLATFORM,
        id,
        title,
        artist: region,
        album: codec ? `${codec} · 64 kbps` : '',
        radioBrowser: {
            country: region,
            countryCode: 'CN',
            language: '',
            tags: [tag],
            codec,
            bitrate: codec ? 64 : 0,
            clickCount: 0,
            clickTrend: 0,
            votes: 0,
        },
    };
}

function qingtingUrl(id: string | number, host = 'lhttp.qtfm.cn') {
    return `https://${host}/live/${id}/64k.mp3`;
}

function qingtingHlsUrl(id: string | number) {
    return `https://ls-open.qingting.fm/live/${id}/64k.m3u8`;
}

interface IDomesticSeedStation {
    station: IRadioStation;
    categories: readonly DomesticRadioCategory[];
}

const presets: ReadonlyArray<IDomesticSeedStation & { urls: string[] }> = [
    {
        station: station('cn:cnr-news', '中国之声', '央广', 'news'),
        categories: ['news'],
        urls: [
            'https://satellitepull.cnr.cn/live/wxzgzs/playlist.m3u8',
            qingtingHlsUrl(15318317),
            qingtingUrl(15318317, 'lhttp.qingting.fm'),
        ],
    },
    {
        station: station('cn:cnr-music', '音乐之声', '央广', 'pop'),
        categories: ['music'],
        urls: ['https://satellitepull.cnr.cn/live/wxyyzs/playlist.m3u8'],
    },
    {
        station: station('cn:cnr-economy', '经济之声', '央广', 'news'),
        categories: ['economy'],
        urls: ['https://satellitepull.cnr.cn/live/wxjjzs/playlist.m3u8'],
    },
    {
        station: station('cn:cri-news', '环球资讯广播', '央广', 'news'),
        categories: ['news'],
        urls: ['https://sk.cri.cn/905.m3u8'],
    },
    {
        station: station('cn:gd-music', '广东音乐之声', '广东', 'pop'),
        categories: ['music'],
        urls: [
            'https://satellitepull.cnr.cn/live/wxgdyyzs/playlist.m3u8',
            qingtingHlsUrl(1260),
            qingtingUrl(1260),
            qingtingUrl(1260, 'lhttp.qingting.fm'),
        ],
    },
    {
        station: station('cn:gd-pearl', '广东珠江经济台', '广东', 'news', 'MP3'),
        categories: ['economy', 'dialect'],
        urls: [qingtingHlsUrl(1259), qingtingUrl(1259), qingtingUrl(1259, 'lhttp.qingting.fm')],
    },
];

// 对齐 Android 的蜻蜓 FM 407 目录顺序；只同步频道 ID 和展示字段，不带短效直播参数。
const networkStations: ReadonlyArray<readonly [number, string, DomesticRadioCategory?]> = [
    [20500149, '两广之声音乐台'],
    [4804, '怀集音乐之声'],
    [4915, '清晨音乐台'],
    [15318569, 'AsiaFM 亚洲粤语台'],
    [20500172, '国际新闻', 'general'],
    [20500150, '顺德音乐之声'],
    [5022107, '动听音乐台'],
    [15318341, 'AsiaFM HD音乐台'],
    [20210755, '星河音乐'],
    [5021912, 'AsiaFM 亚洲经典台'],
    [20071, 'AsiaFM 亚洲天空台'],
    [20500187, '云梦音乐台'],
    [5022405, 'AsiaFM 亚洲音乐台'],
    [20500215, '891线上音乐台'],
    [20500169, '新闻听天下', 'general'],
    [20500170, '海上财经', 'economy'],
    [20500208, 'AsiaFM 亚洲热歌台'],
    [5022379, '西江之声', 'general'],
    [20026, '郁南音乐台'],
    [20500153, 'CityFM城市音乐台'],
];

const domesticSeed: readonly IDomesticSeedStation[] = [
    ...presets,
    ...networkStations.map(([id, name, category = 'music']) => ({
        station: station(
            `qtfm:${id}`,
            name,
            NETWORK_REGION,
            category === 'music' ? 'pop' : category === 'general' ? 'mixed' : 'news',
            'MP3',
        ),
        categories: [category],
    })),
    { station: station('wyfm:7', '上海动感101', '上海', 'pop'), categories: ['music'] },
];

export const DOMESTIC_RADIO_SEED = domesticSeed.map((entry) => entry.station);

export function getDomesticSeedStations(category: DomesticRadioFilter): IRadioStation[] {
    if (category === 'all') return DOMESTIC_RADIO_SEED;
    if (category === 'network') {
        return domesticSeed
            .filter((entry) => entry.station.radioBrowser.country === NETWORK_REGION)
            .map((entry) => entry.station);
    }
    return domesticSeed
        .filter((entry) => entry.categories.includes(category))
        .map((entry) => entry.station);
}

function normalizeSearch(value: string) {
    return value.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

const LEGACY_MAINLAND_NAMES = new Set(['china', 'mainlandchina', '中国', '中国大陆', '中国内地']);

/** 只尝试迁移明确标记为国内的旧收藏，不凭台名猜测所属地区。 */
export function isLegacyDomesticRadioFavorite(station: IRadioStation): boolean {
    if (station.platform !== RADIO_BROWSER_PLATFORM) return false;
    const { countryCode, country } = station.radioBrowser;
    const code = countryCode.trim().toUpperCase();
    if (code) return code === 'CN';
    return (
        LEGACY_MAINLAND_NAMES.has(normalizeSearch(country)) || !!normalizeDomesticRegion(country)
    );
}

export type DomesticFavoriteMatch =
    | { status: 'matched'; station: IRadioStation }
    | { status: 'missing' | 'ambiguous' };

export function matchLegacyDomesticRadioFavorite(
    favorite: IRadioStation,
    catalog: readonly IRadioStation[],
): DomesticFavoriteMatch {
    if (!isLegacyDomesticRadioFavorite(favorite)) return { status: 'missing' };
    const name = normalizeSearch(favorite.title);
    if (!name) return { status: 'missing' };

    let match: IRadioStation | undefined;
    for (const station of catalog) {
        if (
            station.platform !== DOMESTIC_RADIO_PLATFORM ||
            !isDomesticRadioId(station.id) ||
            normalizeSearch(station.title) !== name
        ) {
            continue;
        }
        if (match && match.id !== station.id) return { status: 'ambiguous' };
        match ??= station;
    }
    return match ? { status: 'matched', station: match } : { status: 'missing' };
}

export function mergeDomesticStations(
    online: IRadioStation[],
    category: DomesticRadioFilter = 'all',
): IRadioStation[] {
    const ids = new Set<string>();
    const names = new Set<string>();
    return [...getDomesticSeedStations(category), ...online].filter((row) => {
        const key = `${row.radioBrowser.country}\0${normalizeSearch(row.title)}`;
        if (ids.has(row.id) || names.has(key)) return false;
        ids.add(row.id);
        names.add(key);
        return true;
    });
}

export function filterDomesticStations(stations: IRadioStation[], region: string, query = '') {
    const term = normalizeSearch(query.trim().slice(0, 120));
    return stations.filter(
        (row) =>
            (!region || row.radioBrowser.country === region) &&
            (!term ||
                normalizeSearch(row.title).includes(term) ||
                normalizeSearch(row.radioBrowser.country).includes(term)),
    );
}

export function getDomesticDirectoryCategoryId(category: DomesticRadioFilter): number | undefined {
    // 与移动版一致：双语接口返回混合结果，方言没有有效目录，均只筛选内置分类。
    if (category === 'bilingual' || category === 'dialect' || category === 'network')
        return undefined;
    return category === 'all' ? 0 : DOMESTIC_RADIO_CATEGORIES[category];
}

export function usesDomesticOnlineDirectory(
    region: string,
    category: DomesticRadioFilter = 'all',
): boolean {
    return (
        region !== '央广' &&
        region !== NETWORK_REGION &&
        getDomesticDirectoryCategoryId(category) !== undefined
    );
}

export const DOMESTIC_PAGE_LIMIT = 1000;

type DomesticCursor = [string, number];
type JsonRecord = Record<string, unknown>;

function object(value: unknown): JsonRecord | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as JsonRecord)
        : undefined;
}

function resultData(result: unknown): JsonRecord {
    const envelope = object(result);
    const data = object(envelope?.data);
    if (envelope?.code !== 200 || !data) throw new Error('国内电台响应无效');
    return data;
}

function channelId(value: unknown): string | undefined {
    const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    return typeof id === 'string' && /^[1-9]\d{0,17}$/.test(id) ? id : undefined;
}

function directoryTag(name: string): string {
    if (/资讯|新闻|经济|财经|交通|体育/.test(name)) return 'news';
    if (/音乐|动感|流行/.test(name)) return 'pop';
    return 'mixed';
}

export function parseDomesticDirectory(result: unknown): {
    stations: IRadioStation[];
    next: DomesticCursor | null;
} {
    const data = resultData(result);
    if (
        !Array.isArray(data.list) ||
        data.list.length > DOMESTIC_PAGE_LIMIT ||
        typeof data.hasMore !== 'boolean'
    ) {
        throw new Error('国内电台目录结构无效');
    }
    const stations: IRadioStation[] = [];
    for (const entry of data.list) {
        const row = object(entry);
        const id = channelId(row?.id);
        const name = typeof row?.name === 'string' ? row.name.trim().slice(0, 160) : '';
        const region =
            typeof row?.regionName === 'string' ? row.regionName : id === '619' ? '内蒙古' : '';
        // 网络台保持独立，只使用已内置的 407 快照。
        if (
            !id ||
            !name ||
            row?.source !== 'QT' ||
            !regions.has(region) ||
            region === NETWORK_REGION
        )
            continue;
        stations.push(station(`wyfm:${id}`, name, region, directoryTag(name)));
    }
    if (!data.hasMore) return { stations, next: null };
    // 上游游标取原始末条，不用过滤后的频道。
    const tail = object(data.list[data.list.length - 1]);
    const id = channelId(tail?.id);
    const score = tail?.score;
    if (!id || typeof score !== 'number' || !Number.isSafeInteger(score))
        throw new Error('国内电台目录缺少游标');
    return { stations, next: [id, score] };
}

function radioStream(url: string): IRadioStream {
    const target = new URL(url);
    return { url, isHls: target.pathname.toLowerCase().endsWith('.m3u8') };
}

/** 与取流接口共用规则，HLS 的下级清单、分片和密钥也逐条校验。 */
export function isQingtingStreamUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return (
            url.protocol === 'https:' &&
            !url.port &&
            !url.username &&
            !url.password &&
            !url.hash &&
            (url.hostname.endsWith('.qtfm.cn') || url.hostname.endsWith('.qingting.fm'))
        );
    } catch {
        return false;
    }
}

function getQingtingStreams(id: string): IRadioStream[] {
    return [qingtingHlsUrl(id), qingtingUrl(id), qingtingUrl(id, 'lhttp.qingting.fm')].map(
        radioStream,
    );
}

export function getDomesticPresetStreams(id: string): IRadioStream[] {
    const preset = presets.find((entry) => entry.station.id === id);
    if (preset) return preset.urls.map(radioStream);
    if (!isDomesticRadioId(id) || !id.startsWith('qtfm:')) return [];
    return getQingtingStreams(id.slice('qtfm:'.length));
}

export function parseDomesticStreams(result: unknown, expectedId: string): IRadioStream[] {
    const data = resultData(result);
    if (channelId(data.id) !== expectedId || typeof data.playUrl !== 'string') {
        throw new Error('国内电台地址无效');
    }
    const address = data.playUrl.trim();
    if (!isQingtingStreamUrl(address)) throw new Error('国内电台地址无效');
    const url = new URL(address);
    const providerId = channelId(data.thirdChannelId);
    const streams: IRadioStream[] = [];
    const seen = new Set<string>();
    const append = (stream: IRadioStream) => {
        if (seen.has(stream.url)) return;
        seen.add(stream.url);
        streams.push(stream);
    };
    // 蜻蜓 HLS 走独立 CDN，起播和持续吞吐都明显优于渐进式 MP3；仅在来源 ID 与路径一致时使用。
    if (
        providerId &&
        url.pathname.startsWith(`/live/${providerId}/`) &&
        !url.pathname.toLowerCase().endsWith('.m3u8')
    ) {
        append(radioStream(qingtingHlsUrl(providerId)));
    }
    append(radioStream(url.href));
    // 只在来源 ID 和实际地址一致时尝试同台公开线路，不猜测 ID，也不转抄短效参数。
    if (!providerId || !url.pathname.startsWith(`/live/${providerId}/`)) return streams;
    const alternate = getQingtingStreams(providerId);
    // 原地址是蜻蜓 MP3 时优先换域名，签名不同但路径相同不算备用线路。
    if (url.hostname === 'lhttp.qtfm.cn') alternate.reverse();
    for (const line of alternate) {
        const target = new URL(line.url);
        if (target.hostname !== url.hostname || target.pathname !== url.pathname) append(line);
    }
    return streams;
}
