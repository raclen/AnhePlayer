export const RADIO_BROWSER_PLATFORM = 'radio-browser';
export const DOMESTIC_RADIO_PLATFORM = 'radio-domestic';
export type RadioPlatform = typeof RADIO_BROWSER_PLATFORM | typeof DOMESTIC_RADIO_PLATFORM;

export type RadioMode = 'domestic' | 'international';
export const DEFAULT_RADIO_MODE: RadioMode = 'international';

export function normalizeRadioMode(value: unknown): RadioMode {
    return value === 'domestic' || value === 'international' ? value : DEFAULT_RADIO_MODE;
}

export function normalizeRadioCountryCode(value: unknown): string {
    const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
    return /^[A-Z]{2}$/.test(code) ? code : '';
}

export interface IRadioBitrateFilter {
    key: string;
    label: string;
    min?: number;
    max?: number;
}

export const RADIO_BITRATE_FILTERS: IRadioBitrateFilter[] = [
    { key: 'all', label: '全部', min: undefined, max: undefined },
    { key: '128', label: '≥ 128 kbps', min: 128, max: undefined },
    { key: '192', label: '≥ 192 kbps', min: 192, max: undefined },
    { key: '320', label: '320 kbps', min: 320, max: 320 },
];

export interface IRadioBrowserMetadata {
    country: string;
    countryCode: string;
    language: string;
    tags: string[];
    codec: string;
    bitrate: number;
    geoLat?: number;
    geoLong?: number;
    clickCount: number;
    clickTrend: number;
    votes: number;
}

export interface IRadioStation extends IMusic.IMusicItem {
    platform: RadioPlatform;
    // 保留已收藏与历史记录的字段名；这里仅存频道展示元数据。
    radioBrowser: IRadioBrowserMetadata;
}

export interface IRadioBrowserMusicItem extends IRadioStation {
    platform: typeof RADIO_BROWSER_PLATFORM;
}

export interface IRadioStream {
    url: string;
    isHls: boolean;
    /** 仅供当次播放查询节目单，不进入频道目录、收藏和历史。 */
    qingtingChannelId?: string;
}

export function isRadioStationId(value: unknown): value is string {
    return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
}

export function isDomesticRadioId(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^(?:(?:wyfm|qtfm):[1-9]\d{0,17}|cn:(?:cnr-news|cnr-music|cnr-economy|cri-news|gd-music|gd-pearl))$/.test(
            value,
        )
    );
}

export function isRadioStation(value: unknown): value is IRadioStation {
    const station = value as Partial<IRadioStation> | null;
    const metadata = station?.radioBrowser;
    return (
        (station?.platform === RADIO_BROWSER_PLATFORM
            ? isRadioStationId(station.id)
            : station?.platform === DOMESTIC_RADIO_PLATFORM && isDomesticRadioId(station.id)) &&
        typeof station.title === 'string' &&
        !!station.title &&
        typeof station.artist === 'string' &&
        typeof station.album === 'string' &&
        !!metadata &&
        [metadata.country, metadata.countryCode, metadata.language, metadata.codec].every(
            (field) => typeof field === 'string',
        ) &&
        Array.isArray(metadata.tags) &&
        metadata.tags.every((tag) => typeof tag === 'string') &&
        [metadata.bitrate, metadata.clickCount, metadata.clickTrend, metadata.votes].every(
            Number.isFinite,
        ) &&
        (metadata.geoLat === undefined ||
            (Number.isFinite(metadata.geoLat) && Math.abs(metadata.geoLat) <= 90)) &&
        (metadata.geoLong === undefined ||
            (Number.isFinite(metadata.geoLong) && Math.abs(metadata.geoLong) <= 180))
    );
}

export function isRadioDirectoryStation(value: unknown): value is IRadioBrowserMusicItem {
    return isRadioStation(value) && value.platform === RADIO_BROWSER_PLATFORM;
}

export function snapshotRadioStation(station: IRadioStation): IRadioStation {
    const {
        country,
        countryCode,
        language,
        tags,
        codec,
        bitrate,
        geoLat,
        geoLong,
        clickCount,
        clickTrend,
        votes,
    } = station.radioBrowser;
    return {
        platform: station.platform,
        id: station.id,
        title: station.title,
        artist: station.artist,
        album: station.album,
        radioBrowser: {
            country,
            countryCode,
            language,
            tags: [...tags],
            codec,
            bitrate,
            geoLat,
            geoLong,
            clickCount,
            clickTrend,
            votes,
        },
    };
}

export function snapshotRadioStationList(
    value: unknown,
    platform: RadioPlatform,
    limit = Infinity,
): IRadioStation[] {
    if (!Array.isArray(value)) return [];
    const stations = new Map<string, IRadioStation>();
    for (const item of value) {
        if (stations.size >= limit) break;
        if (isRadioStation(item) && item.platform === platform && !stations.has(item.id)) {
            stations.set(item.id, snapshotRadioStation(item));
        }
    }
    return [...stations.values()];
}

export function isRadioPlatform(value: unknown): value is RadioPlatform {
    return value === RADIO_BROWSER_PLATFORM || value === DOMESTIC_RADIO_PLATFORM;
}

export function isRadioMedia(
    item: Pick<IMedia.IMediaBase, 'platform'> | null | undefined,
): boolean {
    return isRadioPlatform(item?.platform);
}

function isPrivateIpv4(hostname: string): boolean {
    const parts = hostname.split('.');
    if (parts.length !== 4) return false;

    const octets = parts.map(Number);
    if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;

    const [a, b, c] = octets;
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0 && c === 0) ||
        (a === 192 && b === 0 && c === 2) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        (a === 198 && b === 51 && c === 100) ||
        (a === 203 && b === 0 && c === 113) ||
        a >= 224
    );
}

function isPrivateIpv6(hostname: string): boolean {
    const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host.includes(':')) return false;
    if (host === '::' || host === '::1' || host.startsWith('::ffff:')) return true;

    const first = host.split(':', 1)[0];
    if (
        first.startsWith('fc') ||
        first.startsWith('fd') ||
        first.startsWith('fec') ||
        first.startsWith('fed') ||
        first.startsWith('fee') ||
        first.startsWith('fef')
    ) {
        return true;
    }
    if (/^fe[89ab]/.test(first) || first.startsWith('ff')) return true;

    return false;
}

/**
 * 校验公共电台远程资源地址。该检查只负责阻断显式本地地址；DNS 与重定向仍由底层请求层处理。
 */
export function isSafeRadioRemoteUrl(value: unknown): value is string {
    if (typeof value !== 'string' || value.length === 0) return false;

    try {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
        if (url.username || url.password) return false;

        const hostname = url.hostname.replace(/\.$/, '').toLowerCase();
        if (
            !hostname ||
            hostname === 'localhost' ||
            hostname.endsWith('.localhost') ||
            hostname.endsWith('.local') ||
            hostname.endsWith('.localdomain')
        ) {
            return false;
        }

        return !isPrivateIpv4(hostname) && !isPrivateIpv6(hostname);
    } catch {
        return false;
    }
}
