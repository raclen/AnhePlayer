import { tauriInvoke } from '@infra/tauriBridge/ipc';
import {
    RADIO_BROWSER_PLATFORM,
    type IRadioBrowserMusicItem,
    isRadioStationId,
    isSafeRadioRemoteUrl,
} from '@common/radioBrowser';
import {
    loadRadioDirectory,
    MAX_EXPLORE_STATIONS,
    type IRadioDirectoryLoadOptions,
} from './directoryCache';

// 发现服务器：all.api 在部分网络下直连不可达，改用实测可通的节点域名
const DISCOVERY_BASES = [
    'https://de1.api.radio-browser.info',
    'https://all.api.radio-browser.info',
];
const CACHE_KEY = 'radioBrowser.lastServer';
const CACHE_TTL = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT = 15_000;
const MAX_SERVER_ATTEMPTS = 4;
const SEARCH_PAGE_SIZE = 40;
const MAX_SEARCH_OFFSET = 8000;

interface IHttpResponse {
    statusCode: number;
    body: string;
    headers?: Record<string, string>;
}

interface IRadioResponse<T> {
    data: T;
    canCache: boolean;
}

interface ICachedServer {
    baseUrl: string;
    expiresAt: number;
}

interface IRadioBrowserServer {
    name?: unknown;
}

interface IRadioBrowserStation {
    stationuuid?: unknown;
    name?: unknown;
    url?: unknown;
    url_resolved?: unknown;
    tags?: unknown;
    country?: unknown;
    countrycode?: unknown;
    language?: unknown;
    codec?: unknown;
    bitrate?: unknown;
    hls?: unknown;
    lastcheckok?: unknown;
    geo_lat?: unknown;
    geo_long?: unknown;
    clickcount?: unknown;
    clicktrend?: unknown;
    votes?: unknown;
}

interface IRadioBrowserFacetRecord {
    name?: unknown;
    iso_3166_1?: unknown;
    stationcount?: unknown;
}

export interface IRadioStationFilters {
    query?: string;
    countryCode?: string;
    language?: string;
    tag?: string;
    bitrateMin?: number;
    bitrateMax?: number;
}

export interface IRadioFacetOption {
    value: string;
    label: string;
    count: number;
}

export interface IRadioBrowserFacets {
    countries: IRadioFacetOption[];
    languages: IRadioFacetOption[];
    tags: IRadioFacetOption[];
    partial?: boolean;
}

class RadioBrowserRequestError extends Error {
    constructor(
        message: string,
        readonly statusCode?: number,
    ) {
        super(message);
    }
}

let preferredBaseUrl = '';
let discoveryPromise: Promise<string[]> | null = null;
let facetsPromise: Promise<IRadioBrowserFacets> | null = null;

function normalizeText(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function normalizeCount(value: unknown): number {
    const count = Number(value);
    return Number.isFinite(count) && count > 0 ? count : 0;
}

function normalizeNumber(value: unknown, fallback = 0): number {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function normalizeCoordinate(value: unknown, min: number, max: number): number | undefined {
    if (value === null || value === undefined || value === '') return undefined;
    const number = Number(value);
    return Number.isFinite(number) && number >= min && number <= max ? number : undefined;
}

function normalizeApiBase(value: unknown): string | null {
    const name = normalizeText(value);
    if (!name) return null;

    try {
        const url = new URL(name.includes('://') ? name : `https://${name}`);
        const hostname = url.hostname.toLowerCase();
        if (url.protocol !== 'https:') return null;
        if (
            hostname !== 'api.radio-browser.info' &&
            !hostname.endsWith('.api.radio-browser.info')
        ) {
            return null;
        }
        return `https://${hostname}`;
    } catch {
        return null;
    }
}

function getCachedServer(): string | null {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        const cached = JSON.parse(raw) as Partial<ICachedServer>;
        const baseUrl = normalizeApiBase(cached.baseUrl);
        if (!baseUrl || typeof cached.expiresAt !== 'number' || cached.expiresAt <= Date.now()) {
            localStorage.removeItem(CACHE_KEY);
            return null;
        }
        return baseUrl;
    } catch {
        return null;
    }
}

function rememberServer(baseUrl: string): void {
    preferredBaseUrl = baseUrl;
    try {
        localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({ baseUrl, expiresAt: Date.now() + CACHE_TTL } satisfies ICachedServer),
        );
    } catch {
        // localStorage 不可用时仅保留内存缓存。
    }
}

function forgetServer(baseUrl: string): void {
    if (preferredBaseUrl === baseUrl) preferredBaseUrl = '';
    try {
        const cached = getCachedServer();
        if (cached === baseUrl) localStorage.removeItem(CACHE_KEY);
    } catch {
        // ignore
    }
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(
                    () => reject(new RadioBrowserRequestError('Radio Browser request timed out')),
                    REQUEST_TIMEOUT,
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function allowsDirectoryCache(headers: Record<string, string> = {}): boolean {
    return !Object.entries(headers).some(([key, value]) => {
        const name = key.toLowerCase();
        if (name !== 'cache-control' && name !== 'pragma') return false;
        return value
            .toLowerCase()
            .split(',')
            .some((directive) => {
                const token = directive.split('=', 1)[0].trim();
                return (
                    token === 'no-cache' ||
                    (name === 'cache-control' &&
                        (token === 'no-store' || token === 'must-revalidate'))
                );
            });
    });
}

async function requestFromBase<T>(baseUrl: string, path: string): Promise<IRadioResponse<T>> {
    const version = normalizeText((globalThis as any).globalContext?.appVersion) || 'unknown';
    const url = `${baseUrl}${path}`;
    let response: IHttpResponse;

    try {
        response = await withTimeout(
            tauriInvoke<IHttpResponse>('http_request', {
                url,
                options: {
                    method: 'GET',
                    headers: {
                        Accept: 'application/json',
                        'User-Agent': `AnhePlayer/${version} (+https://github.com/raclen/AnhePlayer)`,
                    },
                },
            }),
        );
        if (
            !response ||
            typeof response.statusCode !== 'number' ||
            typeof response.body !== 'string'
        ) {
            throw new RadioBrowserRequestError('Invalid Radio Browser response');
        }
    } catch {
        // Remote origin 调试或 Rust 网络不可用时，回退到支持 CORS 的官方接口。
        response = await withTimeout(
            fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } }).then(
                async (result) => ({
                    statusCode: result.status,
                    body: await result.text(),
                    headers: Object.fromEntries(result.headers.entries()),
                }),
            ),
        );
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new RadioBrowserRequestError(
            `Radio Browser returned ${response.statusCode}`,
            response.statusCode,
        );
    }

    try {
        return {
            data: JSON.parse(response.body) as T,
            canCache: allowsDirectoryCache(response.headers),
        };
    } catch {
        throw new RadioBrowserRequestError('Radio Browser returned invalid JSON');
    }
}

async function discoverServers(): Promise<string[]> {
    if (!discoveryPromise) {
        discoveryPromise = (async () => {
            // 逐个尝试发现域名：任一成功即用其结果，全部失败时退回候选列表本身
            for (const base of DISCOVERY_BASES) {
                try {
                    const { data: servers } = await requestFromBase<IRadioBrowserServer[]>(
                        base,
                        '/json/servers',
                    );
                    if (!Array.isArray(servers)) continue;
                    const names = Array.from(
                        new Set(
                            servers
                                .map((server) => normalizeApiBase(server?.name))
                                .filter((server): server is string => !!server),
                        ),
                    );
                    if (names.length > 0) return names;
                } catch {
                    // 换下一个发现域名
                }
            }
            return [];
        })();
    }
    return discoveryPromise;
}

async function getServerCandidates(): Promise<string[]> {
    const cachedCandidates = [preferredBaseUrl, getCachedServer()].filter(Boolean) as string[];
    if (cachedCandidates.length > 0) {
        return Array.from(new Set([...cachedCandidates, ...DISCOVERY_BASES]));
    }

    const discovered = await discoverServers();
    return Array.from(new Set([...discovered, ...DISCOVERY_BASES]));
}

async function requestJson<T>(
    path: string,
    validate?: (data: T) => void,
): Promise<IRadioResponse<T>> {
    const candidates = await getServerCandidates();
    let lastError: unknown = new RadioBrowserRequestError('No Radio Browser server available');

    for (const baseUrl of candidates.slice(0, MAX_SERVER_ATTEMPTS)) {
        try {
            const result = await requestFromBase<T>(baseUrl, path);
            validate?.(result.data);
            rememberServer(baseUrl);
            return result;
        } catch (error) {
            lastError = error;
            forgetServer(baseUrl);
            if (
                error instanceof RadioBrowserRequestError &&
                error.statusCode != null &&
                error.statusCode >= 400 &&
                error.statusCode < 500 &&
                error.statusCode !== 429
            ) {
                throw error;
            }
        }
    }

    throw lastError;
}

function validateStationRows(rows: IRadioBrowserStation[]): void {
    if (
        !Array.isArray(rows) ||
        (rows.length > 0 && !rows.some((row) => isRadioStationId(row?.stationuuid)))
    ) {
        throw new RadioBrowserRequestError('Invalid station list');
    }
}

function getStreamUrl(station: IRadioBrowserStation): string | undefined {
    if (Number(station.lastcheckok) !== 1) return undefined;
    return [station.url_resolved, station.url].map(normalizeText).find(isSafeRadioRemoteUrl);
}

export async function resolveRadioStream(
    stationId: string,
): Promise<{ url: string; isHls: boolean }> {
    if (!isRadioStationId(stationId)) throw new RadioBrowserRequestError('Invalid station ID');
    const id = stationId.toLowerCase();
    const { data } = await requestJson(`/json/stations/byuuid/${id}`, validateStationRows);
    for (const station of data) {
        if (normalizeText(station?.stationuuid).toLowerCase() !== id) continue;
        const url = getStreamUrl(station);
        if (url) return { url, isHls: Number(station.hls) === 1 };
    }
    throw new RadioBrowserRequestError('No playable radio stream');
}

function mapStation(station: IRadioBrowserStation): IRadioBrowserMusicItem | null {
    if (!isRadioStationId(station?.stationuuid) || !getStreamUrl(station)) return null;

    const id = station.stationuuid.toLowerCase();
    const title = normalizeText(station.name).slice(0, 160);
    if (!title) return null;

    const country = normalizeText(station.country).slice(0, 48);
    const countryCode = normalizeText(station.countrycode).toUpperCase().slice(0, 2);
    const language = normalizeText(station.language).slice(0, 60);
    const codec = normalizeText(station.codec).toUpperCase().slice(0, 20);
    const bitrate = normalizeCount(station.bitrate);
    const geoLat = normalizeCoordinate(station.geo_lat, -90, 90);
    const geoLong = normalizeCoordinate(station.geo_long, -180, 180);
    const tags = normalizeText(station.tags)
        .split(',')
        .map((tag) => tag.trim().slice(0, 64))
        .filter(Boolean)
        .slice(0, 24);

    const artist = [country, language].filter(Boolean).join(' · ');
    const album = [codec, bitrate > 0 ? `${bitrate} kbps` : ''].filter(Boolean).join(' · ');

    return {
        platform: RADIO_BROWSER_PLATFORM,
        id,
        title,
        artist,
        album,
        radioBrowser: {
            country,
            countryCode,
            language,
            tags,
            codec,
            bitrate,
            geoLat,
            geoLong,
            clickCount: normalizeCount(station.clickcount),
            clickTrend: normalizeNumber(station.clicktrend),
            votes: normalizeCount(station.votes),
        },
    };
}

function mapFacets(
    rows: IRadioBrowserFacetRecord[],
    valueKey: 'name' | 'iso_3166_1',
    limit: number,
): IRadioFacetOption[] {
    if (!Array.isArray(rows)) return [];

    return rows
        .map((row) => {
            const value = normalizeText(row[valueKey]);
            const name = normalizeText(row.name);
            return { value, label: name || value, count: normalizeCount(row.stationcount) };
        })
        .filter((item) => item.value && item.label && item.count > 0)
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
        .slice(0, limit);
}

function buildPath(pathname: string, params: Record<string, string | number | undefined>): string {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === '') continue;
        searchParams.set(key, String(value));
    }
    return `${pathname}?${searchParams.toString()}`;
}

function buildStationSearchPath(
    filters: IRadioStationFilters,
    extra: Record<string, string | number | undefined>,
): string {
    return buildPath('/json/stations/search', {
        hidebroken: 'true',
        name: filters.query?.trim().slice(0, 120),
        countrycode: filters.countryCode?.trim().toUpperCase(),
        language: filters.language?.trim().toLowerCase(),
        tag: filters.tag?.trim().toLowerCase(),
        bitrateMin: filters.bitrateMin,
        bitrateMax: filters.bitrateMax,
        ...extra,
    });
}

function mixExploreStations(
    randomStations: IRadioBrowserMusicItem[],
    trendingStations: IRadioBrowserMusicItem[],
    limit: number,
): IRadioBrowserMusicItem[] {
    const result: IRadioBrowserMusicItem[] = [];
    const seen = new Set<string>();
    const trendLimit = Math.min(Math.ceil(limit * 0.15), trendingStations.length);

    const push = (station: IRadioBrowserMusicItem) => {
        const key = `${station.platform}\0${station.id}`;
        if (seen.has(key) || result.length >= limit) return;
        seen.add(key);
        result.push(station);
    };

    trendingStations.slice(0, trendLimit).forEach(push);

    const groups = new Map<string, IRadioBrowserMusicItem[]>();
    for (const station of randomStations) {
        const groupKey = station.radioBrowser.countryCode || station.radioBrowser.tags[0] || 'ZZ';
        const group = groups.get(groupKey);
        if (group) group.push(station);
        else groups.set(groupKey, [station]);
    }

    const buckets = [...groups.values()].sort((a, b) => b.length - a.length);
    let round = 0;
    while (result.length < limit && buckets.some((bucket) => round < bucket.length)) {
        for (const bucket of buckets) {
            const station = bucket[round];
            if (station) push(station);
            if (result.length >= limit) break;
        }
        round++;
    }

    trendingStations.forEach(push);
    return result;
}

export function getExploreStations(
    filters: IRadioStationFilters,
    requestedLimit = MAX_EXPLORE_STATIONS,
    options?: IRadioDirectoryLoadOptions,
) {
    const limit = Math.max(200, Math.min(MAX_EXPLORE_STATIONS, Math.round(requestedLimit)));
    const randomLimit = Math.min(1000, Math.ceil(limit * 0.9));
    const trendingLimit = Math.min(220, Math.ceil(limit * 0.22));
    const randomPath = buildStationSearchPath(filters, { order: 'random', limit: randomLimit });
    const trendingPath = buildStationSearchPath(filters, {
        order: 'clicktrend',
        reverse: 'true',
        limit: trendingLimit,
    });

    return loadRadioDirectory(
        { key: JSON.stringify(['explore', limit, randomPath, trendingPath]), limit },
        async () => {
            const [random, trending] = await Promise.allSettled([
                requestJson(randomPath, validateStationRows),
                requestJson(trendingPath, validateStationRows),
            ]);
            const randomResult = random.status === 'fulfilled' ? random.value : undefined;
            const trendingResult = trending.status === 'fulfilled' ? trending.value : undefined;

            if (!randomResult && !trendingResult) {
                const fallbackLimit = Math.min(320, limit);
                const fallback = await requestJson(
                    buildStationSearchPath(filters, {
                        order: 'clickcount',
                        reverse: 'true',
                        limit: fallbackLimit,
                    }),
                    validateStationRows,
                );
                return {
                    page: {
                        data: mixExploreStations(
                            mapStations(fallback.data, fallbackLimit),
                            [],
                            limit,
                        ),
                        nextOffset: null,
                    },
                    canCache: fallback.canCache,
                    partial: true,
                };
            }

            return {
                page: {
                    data: mixExploreStations(
                        mapStations(randomResult?.data ?? [], randomLimit),
                        mapStations(trendingResult?.data ?? [], trendingLimit),
                        limit,
                    ),
                    nextOffset: null,
                },
                canCache: randomResult?.canCache !== false && trendingResult?.canCache !== false,
                partial: !randomResult || !trendingResult,
            };
        },
        options,
    );
}

function mapStations(rows: IRadioBrowserStation[], limit: number): IRadioBrowserMusicItem[] {
    const stations = new Map<string, IRadioBrowserMusicItem>();
    for (const row of rows.slice(0, limit)) {
        const station = mapStation(row);
        if (station && !stations.has(station.id)) stations.set(station.id, station);
    }
    return [...stations.values()];
}

export function searchStations(
    filters: IRadioStationFilters,
    offset: number,
    options?: IRadioDirectoryLoadOptions,
) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_SEARCH_OFFSET) {
        throw new RadioBrowserRequestError('Invalid station offset');
    }
    const path = buildStationSearchPath(filters, {
        order: 'clickcount',
        reverse: 'true',
        offset,
        limit: SEARCH_PAGE_SIZE,
    });
    const next = offset + SEARCH_PAGE_SIZE;
    const nextOffset = next <= MAX_SEARCH_OFFSET ? next : undefined;
    return loadRadioDirectory(
        { key: path, limit: SEARCH_PAGE_SIZE, nextOffset },
        async () => {
            const { data: rows, canCache } = await requestJson(path, validateStationRows);
            return {
                page: {
                    data: mapStations(rows, SEARCH_PAGE_SIZE),
                    // 翻页以服务端返回的行数为准，无效或重复条目不改变偏移。
                    nextOffset: rows.length >= SEARCH_PAGE_SIZE ? (nextOffset ?? null) : null,
                },
                canCache,
            };
        },
        options,
    );
}

async function loadFacets(): Promise<IRadioBrowserFacets> {
    const results = await Promise.allSettled([
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/countries', {
                order: 'stationcount',
                reverse: 'true',
                hidebroken: 'true',
            }),
        ),
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/languages', {
                order: 'stationcount',
                reverse: 'true',
                hidebroken: 'true',
            }),
        ),
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/tags', { order: 'stationcount', reverse: 'true', hidebroken: 'true' }),
        ),
    ]);

    if (results.every((result) => result.status === 'rejected')) {
        throw new RadioBrowserRequestError('Unable to load Radio Browser facets');
    }

    const valueOrEmpty = (
        result: PromiseSettledResult<IRadioResponse<IRadioBrowserFacetRecord[]>>,
    ) => (result.status === 'fulfilled' ? result.value.data : []);

    return {
        countries: mapFacets(valueOrEmpty(results[0]), 'iso_3166_1', 250),
        languages: mapFacets(valueOrEmpty(results[1]), 'name', 100),
        tags: mapFacets(valueOrEmpty(results[2]), 'name', 100),
        partial: results.some((result) => result.status === 'rejected'),
    };
}

export function getFacets(force = false): Promise<IRadioBrowserFacets> {
    if (force) facetsPromise = null;
    if (!facetsPromise) {
        facetsPromise = loadFacets()
            .then((result) => {
                if (result.partial) facetsPromise = null;
                return result;
            })
            .catch((error) => {
                facetsPromise = null;
                throw error;
            });
    }
    return facetsPromise;
}
