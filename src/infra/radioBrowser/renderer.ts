import {
    RADIO_BROWSER_PLATFORM,
    type IRadioBrowserMusicItem,
    type IRadioStream,
    isRadioStationId,
    isSafeRadioRemoteUrl,
    normalizeRadioCountryCode,
} from '@common/radioBrowser';
import { requestRadioJson } from '@infra/radio/request';
import { loadRadioDirectory, type IRadioDirectoryLoadOptions } from './directoryCache';
import {
    normalizeRadioBrowserMirror,
    RADIO_BROWSER_PRIMARY_MIRRORS,
    raceRadioBrowserMirrors,
} from './mirrors';

const DISCOVERY_BASES = [...RADIO_BROWSER_PRIMARY_MIRRORS, 'https://all.api.radio-browser.info'];
const CACHE_KEY = 'radioBrowser.lastServer';
const CACHE_TTL = 24 * 60 * 60 * 1000;
const DISCOVERY_TTL = 60 * 60 * 1000;
const DISCOVERY_RETRY_MS = 2 * 60 * 1000;
const STREAM_TTL = 5 * 60 * 1000;
const MAX_STREAM_CACHE = 512;
const EXPLORE_LIMIT = 100;
const SEARCH_PAGE_SIZE = 40;
const MAX_SEARCH_OFFSET = 8000;
// 旧国际目录的快照排除了国内台，不可复用。
const GLOBAL_DIRECTORY_CACHE_PREFIX = 'global:';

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
    partial?: boolean;
}

class RadioBrowserRequestError extends Error {}

let preferredServer: ICachedServer | undefined;
let discoveredMirrors: string[] = [];
let discoverAfter = 0;
let discoveryPending = false;
let facetsPromise: Promise<IRadioBrowserFacets> | null = null;
const streamCache = new Map<string, { streams: IRadioStream[]; expiresAt: number }>();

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

function getCachedServer(): string | null {
    if (preferredServer && preferredServer.expiresAt > Date.now()) return preferredServer.baseUrl;
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        const cached = JSON.parse(raw) as Partial<ICachedServer>;
        const baseUrl = normalizeRadioBrowserMirror(cached.baseUrl);
        if (
            !baseUrl ||
            typeof cached.expiresAt !== 'number' ||
            !Number.isFinite(cached.expiresAt) ||
            cached.expiresAt <= Date.now()
        ) {
            localStorage.removeItem(CACHE_KEY);
            return null;
        }
        return baseUrl;
    } catch {
        return null;
    }
}

function rememberServer(baseUrl: string): void {
    if (preferredServer?.baseUrl === baseUrl && preferredServer.expiresAt > Date.now()) return;
    preferredServer = { baseUrl, expiresAt: Date.now() + CACHE_TTL };
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(preferredServer));
    } catch {
        // localStorage 不可用时仅保留内存缓存。
    }
}

function discoverServersInBackground(): void {
    if (discoveryPending || Date.now() < discoverAfter) return;
    discoveryPending = true;
    void raceRadioBrowserMirrors(
        DISCOVERY_BASES,
        async (base, signal, timeoutMs) => {
            const { data } = await requestRadioJson<IRadioBrowserServer[]>(`${base}/json/servers`, {
                signal,
                timeoutMs,
                browser: true,
            });
            const names = Array.isArray(data)
                ? [
                      ...new Set(
                          data.flatMap((server) => {
                              const mirror = normalizeRadioBrowserMirror(server?.name);
                              return mirror ? [mirror] : [];
                          }),
                      ),
                  ].slice(0, 8)
                : [];
            if (!names.length) throw new RadioBrowserRequestError('电台目录节点响应无效');
            return names;
        },
        { timeoutMs: 4000 },
    )
        .then(
            (mirrors) => {
                discoveredMirrors = mirrors;
                discoverAfter = Date.now() + DISCOVERY_TTL;
            },
            () => {
                discoverAfter = Date.now() + DISCOVERY_RETRY_MS;
            },
        )
        .finally(() => {
            discoveryPending = false;
        });
}

async function requestJson<T>(
    path: string,
    validate: (data: T) => void,
    signal?: AbortSignal,
): Promise<IRadioResponse<T>> {
    signal?.throwIfAborted();
    const cached = getCachedServer();
    const [primary, fallback] = RADIO_BROWSER_PRIMARY_MIRRORS;
    const candidates = [
        ...new Set([cached ?? primary, ...discoveredMirrors, primary, fallback]),
    ].slice(0, 4);
    const response = raceRadioBrowserMirrors(
        candidates,
        async (base, attemptSignal, timeoutMs) => {
            const result = await requestRadioJson<T>(`${base}${path}`, {
                signal: attemptSignal,
                timeoutMs,
                browser: true,
            });
            validate(result.data);
            return { base, result };
        },
        { signal },
    );
    discoverServersInBackground();
    const { base, result } = await response;
    rememberServer(base);
    return result;
}

function validateStationRows(rows: IRadioBrowserStation[]): void {
    if (
        !Array.isArray(rows) ||
        (rows.length > 0 && !rows.some((row) => isRadioStationId(row?.stationuuid)))
    ) {
        throw new RadioBrowserRequestError('Invalid station list');
    }
}

function getStreams(station: IRadioBrowserStation): IRadioStream[] {
    if (Number(station.lastcheckok) !== 1) return [];
    const urls = [
        ...new Set(
            [station.url_resolved, station.url].map(normalizeText).filter(isSafeRadioRemoteUrl),
        ),
    ];
    return urls.map((url, index) => {
        const target = new URL(url);
        return {
            url,
            isHls:
                target.pathname.toLowerCase().endsWith('.m3u8') ||
                target.searchParams.get('format')?.toLowerCase() === 'm3u8' ||
                target.searchParams.get('type')?.toLowerCase() === 'hls' ||
                (index === 0 && Number(station.hls) === 1),
        };
    });
}

function rememberStreams(id: string, streams: IRadioStream[], canCache: boolean) {
    streamCache.delete(id);
    if (!canCache) return;
    streamCache.set(id, { streams, expiresAt: Date.now() + STREAM_TTL });
    if (streamCache.size > MAX_STREAM_CACHE) {
        const oldest = streamCache.keys().next();
        if (!oldest.done) streamCache.delete(oldest.value);
    }
}

export function invalidateRadioStreams(stationId: string): void {
    streamCache.delete(stationId.toLowerCase());
}

export async function resolveRadioStreams(
    stationId: string,
    signal?: AbortSignal,
): Promise<IRadioStream[]> {
    signal?.throwIfAborted();
    if (!isRadioStationId(stationId)) throw new RadioBrowserRequestError('Invalid station ID');
    const id = stationId.toLowerCase();
    const cached = streamCache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.streams;
    const playableRow = (row: IRadioBrowserStation) =>
        normalizeText(row?.stationuuid).toLowerCase() === id && getStreams(row).length > 0;
    const { data, canCache } = await requestJson(
        `/json/stations/byuuid/${id}`,
        (rows: IRadioBrowserStation[]) => {
            validateStationRows(rows);
            if (!rows.some(playableRow)) {
                throw new RadioBrowserRequestError('No playable radio stream');
            }
        },
        signal,
    );
    const row = data.find(playableRow);
    if (!row) throw new RadioBrowserRequestError('No playable radio stream');
    const streams = getStreams(row);
    rememberStreams(id, streams, canCache);
    return streams;
}

function mapStation(
    station: IRadioBrowserStation,
    canCache: boolean,
): IRadioBrowserMusicItem | null {
    if (!isRadioStationId(station?.stationuuid)) return null;
    const streams = getStreams(station);
    if (!streams.length) return null;

    const id = station.stationuuid.toLowerCase();
    const title = normalizeText(station.name).slice(0, 160);
    if (!title) return null;
    rememberStreams(id, streams, canCache);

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
        countrycode: normalizeRadioCountryCode(filters.countryCode),
        language: filters.language?.trim().toLowerCase(),
        tag: filters.tag?.trim().toLowerCase(),
        bitrateMin: filters.bitrateMin,
        bitrateMax: filters.bitrateMax,
        ...extra,
    });
}

export function getExploreStations(
    filters: IRadioStationFilters,
    options?: IRadioDirectoryLoadOptions,
) {
    const path = buildStationSearchPath(filters, {
        order: 'clickcount',
        reverse: 'true',
        limit: EXPLORE_LIMIT,
    });
    return loadRadioDirectory(
        { key: `${GLOBAL_DIRECTORY_CACHE_PREFIX}${path}`, limit: EXPLORE_LIMIT },
        async () => {
            const { data: rows, canCache } = await requestJson(path, validateStationRows);
            return {
                page: { data: mapStations(rows, EXPLORE_LIMIT, canCache), nextOffset: null },
                canCache,
            };
        },
        options,
    );
}

function mapStations(
    rows: IRadioBrowserStation[],
    limit: number,
    canCache: boolean,
): IRadioBrowserMusicItem[] {
    const stations = new Map<string, IRadioBrowserMusicItem>();
    for (const row of rows.slice(0, limit)) {
        const station = mapStation(row, canCache);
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
        { key: `${GLOBAL_DIRECTORY_CACHE_PREFIX}${path}`, limit: SEARCH_PAGE_SIZE, nextOffset },
        async () => {
            const { data: rows, canCache } = await requestJson(path, validateStationRows);
            return {
                page: {
                    data: mapStations(rows, SEARCH_PAGE_SIZE, canCache),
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
    const validate = (rows: IRadioBrowserFacetRecord[]) => {
        if (!Array.isArray(rows)) throw new RadioBrowserRequestError('电台筛选响应无效');
    };
    const results = await Promise.allSettled([
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/countries', {
                order: 'stationcount',
                reverse: 'true',
                hidebroken: 'true',
            }),
            validate,
        ),
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/languages', {
                order: 'stationcount',
                reverse: 'true',
                hidebroken: 'true',
            }),
            validate,
        ),
    ]);

    if (results.every((result) => result.status === 'rejected')) {
        throw new RadioBrowserRequestError('Unable to load Radio Browser facets');
    }

    const valueOrEmpty = (
        result: PromiseSettledResult<IRadioResponse<IRadioBrowserFacetRecord[]>>,
    ) => (result.status === 'fulfilled' ? result.value.data : []);

    return {
        countries: mapFacets(valueOrEmpty(results[0]), 'iso_3166_1', 250).filter((country) =>
            normalizeRadioCountryCode(country.value),
        ),
        languages: mapFacets(valueOrEmpty(results[1]), 'name', 100),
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
