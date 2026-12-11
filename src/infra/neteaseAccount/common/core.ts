/**
 * 网易云账号业务核心
 *
 * 只负责接口编排与数据映射；Cookie 的读取与 HTTP 发送由各运行时的 transport 提供，
 * 登录令牌 MUSIC_U 不经过本模块。
 */
import { buildWeapiBody } from './weapi';
import type {
    INeteaseUserProfile,
    INeteaseMediaSource,
    INeteaseLyricResult,
    INeteaseRadarResult,
    INeteasePlaylistDetail,
    INeteasePlaylistPage,
    INeteasePlaylist,
} from '@appTypes/infra/neteaseAccount';

export const NETEASE_ORIGIN = 'https://music.163.com';
export const NETEASE_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
/** 单次请求超时，超时后由调用方回退到插件音源 */
export const NETEASE_REQUEST_TIMEOUT_MS = 8000;

export interface INeteaseSession {
    /** 是否存在 MUSIC_U 登录 Cookie */
    loggedIn: boolean;
    /** __csrf Cookie，weapi 请求体需要 */
    csrf: string;
    /** 非凭据的会话版本，退出或 Cookie 变化后不再有效。 */
    sessionId?: string;
}

export interface INeteaseTransport {
    getSession(): Promise<INeteaseSession>;
    /**
     * 携带账号 Cookie 请求 music.163.com 并解析 JSON。
     * 非 2xx 或超时必须抛错，供上层区分「网络失败」与「明确未登录」。
     */
    request<T>(
        method: 'GET' | 'POST',
        pathWithQuery: string,
        body?: string,
        expectedSessionId?: string,
    ): Promise<T>;
}

// 应用音质键与插件约定一致：low=128k、standard=320k、high=无损、super=Hi-Res
const APP_TO_NETEASE_LEVEL: Record<IMusic.IQualityKey, string> = {
    low: 'standard',
    standard: 'exhigh',
    high: 'lossless',
    super: 'hires',
};

const NETEASE_LEVEL_TO_APP: Record<string, IMusic.IQualityKey> = {
    standard: 'low',
    higher: 'low',
    exhigh: 'standard',
    lossless: 'high',
    hires: 'super',
};

const PROFILE_CACHE_TTL = 30_000;
const RADAR_PLAYLIST_NAME = '私人雷达';
export const NETEASE_PLAYLIST_PAGE_SIZE = 50;

type RawSong = Record<string, any>;

interface RawPlaylistBrief {
    id?: string | number;
    name?: string;
    copywriter?: string;
    description?: string;
    picUrl?: string;
    coverImgUrl?: string;
    creator?: { nickname?: string };
    trackCount?: number;
}

type RawPlaylistDetail = RawPlaylistBrief & {
    tracks?: RawSong[];
    trackIds?: Array<{ id?: string | number }>;
};

function normalizeUrl(url?: string): string {
    if (typeof url !== 'string') return '';
    if (url.startsWith('//')) return `https:${url}`;
    if (url.startsWith('http://')) return `https://${url.slice(7)}`;
    return url.startsWith('https://') ? url : '';
}

function mapSong(item: RawSong): IMusic.IMusicItem {
    const artists = Array.isArray(item.ar)
        ? item.ar
              .map((a: any) => a.name)
              .filter(Boolean)
              .join(' / ')
        : (item.artists?.map((a: any) => a.name).join(' / ') ?? '未知歌手');

    return {
        id: String(item.id ?? ''),
        platform: 'wy',
        title: item.name ?? '未知歌曲',
        artist: artists || '未知歌手',
        album: item.al?.name ?? item.album?.name ?? '',
        artwork: normalizeUrl(item.al?.picUrl ?? item.album?.picUrl),
        duration: Math.round((item.dt ?? item.duration ?? 0) / 1000),
        reason: item.reason,
    };
}

function positiveId(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    if (typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value)) return value;
    return undefined;
}

function completePlaylist(raw: RawPlaylistBrief): INeteasePlaylist {
    const id = positiveId(raw?.id);
    if (!id) throw new Error('网易云歌单数据不完整');
    return {
        id,
        name: raw.name?.trim() || '未命名歌单',
        creator: raw.creator?.nickname ?? '',
        songCount:
            Number.isSafeInteger(raw.trackCount) && raw.trackCount >= 0
                ? raw.trackCount
                : undefined,
        artwork: normalizeUrl(raw.coverImgUrl),
    };
}

function checkCode(result: { code?: number }) {
    if (result?.code === 301 || result?.code === 401) throw new NeteaseSessionExpired();
    if (result?.code !== 200) throw new Error('网易云账号数据暂不可用');
}

export class NeteaseSessionExpired extends Error {
    constructor() {
        super('网易云账号已退出或变更，请重新加载');
    }
}

/** 把应用音质键转换为网易云 level；非法输入按标准音质处理 */
export function toNeteaseLevel(quality?: string): string {
    return APP_TO_NETEASE_LEVEL[toAppQuality(quality)];
}

function toAppQuality(quality?: string): IMusic.IQualityKey {
    return Object.prototype.hasOwnProperty.call(APP_TO_NETEASE_LEVEL, quality ?? '')
        ? (quality as IMusic.IQualityKey)
        : 'standard';
}

export function createNeteaseCore(transport: INeteaseTransport) {
    let profileCache: { sessionId: string; profile: INeteaseUserProfile; time: number } | null =
        null;
    let profileGeneration = 0;

    async function weapi<T>(
        path: string,
        data: Record<string, unknown>,
        session?: INeteaseSession,
    ): Promise<T> {
        const active = session ?? (await transport.getSession());
        const body = await buildWeapiBody({ ...data, csrf_token: active.csrf });
        return transport.request<T>('POST', path, body, active.sessionId);
    }

    async function getProfile(force = false) {
        const generation = profileGeneration;
        const session = await transport.getSession();
        if (generation !== profileGeneration) return null;
        const sessionId = session.sessionId;
        if (!session.loggedIn || !sessionId) {
            profileCache = null;
            return null;
        }
        const cached = profileCache?.sessionId === sessionId ? profileCache : null;
        if (!force && cached && Date.now() - cached.time < PROFILE_CACHE_TTL) return cached;

        type ProfileResponse = {
            code?: number;
            profile?: {
                userId?: string | number;
                nickname?: string;
                avatarUrl?: string;
                signature?: string;
                vipType?: number;
            } | null;
            account?: { id?: string | number } | null;
        };
        let result: ProfileResponse;
        try {
            result = await weapi('/weapi/w/nuser/account/get', {}, session);
            checkCode(result);
        } catch (error) {
            if (generation !== profileGeneration) return null;
            if (error instanceof NeteaseSessionExpired) {
                profileCache = null;
                return null;
            }
            // 网络失败不是退出登录；缓存只可用于同一个已确认的原生会话。
            if (cached) return cached;
            throw error;
        }
        if (generation !== profileGeneration) return null;
        const userId = positiveId(result.profile?.userId ?? result.account?.id);
        if (!userId) {
            profileCache = null;
            return null;
        }

        profileCache = {
            sessionId,
            time: Date.now(),
            profile: {
                userId,
                nickname: result.profile?.nickname?.trim() ?? '',
                avatarUrl: normalizeUrl(result.profile?.avatarUrl),
                vipType: result.profile?.vipType,
                signature: result.profile?.signature,
                accountHint: `UID: ${userId}`,
            },
        };
        return profileCache;
    }

    async function privateSession(expected: string) {
        const generation = profileGeneration;
        const session = await transport.getSession();
        const cached = profileCache;
        if (
            generation !== profileGeneration ||
            !session.loggedIn ||
            !expected ||
            session.sessionId !== expected ||
            cached?.sessionId !== expected
        ) {
            throw new NeteaseSessionExpired();
        }
        return { session, userId: cached.profile.userId };
    }

    async function getDailyRecommendSongs(expected: string): Promise<IMusic.IMusicItem[]> {
        const { session } = await privateSession(expected);
        const result = await weapi<{
            code?: number;
            data?: { dailySongs?: RawSong[] };
            recommend?: RawSong[];
        }>('/weapi/v3/discovery/recommend/songs', { offset: 0, total: true, limit: 30 }, session);
        checkCode(result);
        const rows = result.data?.dailySongs ?? result.recommend;
        if (!Array.isArray(rows)) throw new Error('网易云每日推荐数据不完整');
        return rows.filter((row) => positiveId(row?.id)).map(mapSong);
    }

    async function getUserPlaylists(
        expected: string,
        offset: number,
    ): Promise<INeteasePlaylistPage> {
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
            throw new Error('无效的网易云歌单页码');
        }
        const { session, userId } = await privateSession(expected);
        const result = await weapi<{
            code?: number;
            playlist?: RawPlaylistBrief[];
            more?: boolean;
        }>(
            '/weapi/user/playlist',
            { uid: userId, offset, limit: NETEASE_PLAYLIST_PAGE_SIZE, includeVideo: false },
            session,
        );
        checkCode(result);
        if (
            !Array.isArray(result.playlist) ||
            typeof result.more !== 'boolean' ||
            (result.more && result.playlist.length === 0)
        ) {
            throw new Error('网易云歌单数据不完整');
        }
        const entries = result.playlist.map(completePlaylist);
        return {
            items: Array.from(new Map(entries.map((item) => [item.id, item])).values()),
            nextOffset: result.more ? offset + NETEASE_PLAYLIST_PAGE_SIZE : null,
        };
    }

    async function readPlaylist(playlistId: string, count: number, session: INeteaseSession) {
        if (!positiveId(playlistId)) throw new Error('无效的网易云歌单');
        const result = await weapi<{ code?: number; playlist?: RawPlaylistDetail }>(
            '/weapi/v6/playlist/detail',
            { id: playlistId, n: count, s: 0 },
            session,
        );
        checkCode(result);
        if (positiveId(result.playlist?.id) !== playlistId || !result.playlist) {
            throw new Error('网易云歌单数据不完整');
        }
        return result.playlist;
    }

    async function getPlaylistDetail(
        expected: string,
        playlistId: string,
    ): Promise<INeteasePlaylistDetail> {
        const { session } = await privateSession(expected);
        const playlist = await readPlaylist(playlistId, 1, session);
        if (
            !Array.isArray(playlist.trackIds) ||
            (Number.isSafeInteger(playlist.trackCount) &&
                playlist.trackCount > playlist.trackIds.length)
        ) {
            throw new Error('网易云歌单曲目数据不完整');
        }
        const trackIds = playlist.trackIds.map((row) => {
            const id = positiveId(row?.id);
            if (!id) throw new Error('网易云歌单曲目数据不完整');
            return id;
        });
        return { title: playlist.name?.trim() ?? '', trackIds };
    }

    async function getPlaylistSongs(expected: string, ids: string[]): Promise<IMusic.IMusicItem[]> {
        const { session } = await privateSession(expected);
        if (ids.length > NETEASE_PLAYLIST_PAGE_SIZE || ids.some((id) => !positiveId(id))) {
            throw new Error('无效的网易云歌曲清单');
        }
        if (ids.length === 0) return [];
        const uniqueIds = [...new Set(ids)];
        // 只使用已验证的十进制 ID；组装数字 JSON，避免长 ID 经浮点转换失真。
        const result = await weapi<{ code?: number; songs?: RawSong[] }>(
            '/weapi/v3/song/detail',
            {
                c: `[${uniqueIds.map((id) => `{"id":${id}}`).join(',')}]`,
                ids: `[${uniqueIds.join(',')}]`,
            },
            session,
        );
        checkCode(result);
        if (!Array.isArray(result.songs)) throw new Error('网易云歌单曲目数据不完整');
        const songs = new Map(
            result.songs
                .filter((row) => positiveId(row?.id))
                .map((row) => [String(row.id), mapSong(row)]),
        );
        return ids.map((id) => {
            const song = songs.get(id);
            if (!song) throw new Error('网易云歌单曲目数据不完整');
            return song;
        });
    }

    async function getPrivateRadarSongs(expected: string): Promise<INeteaseRadarResult> {
        const { session } = await privateSession(expected);
        const result = await weapi<{ code?: number; recommend?: RawPlaylistBrief[] }>(
            '/weapi/v1/discovery/recommend/resource',
            {},
            session,
        );
        checkCode(result);
        if (!Array.isArray(result.recommend)) throw new Error('网易云私人雷达数据不完整');
        // 只认当前账号推荐里的雷达，不从公开目录、同名歌单或其它推荐替补。
        const radar = result.recommend.find(
            (entry) => entry?.name === RADAR_PLAYLIST_NAME && positiveId(entry.id),
        );
        const playlistId = positiveId(radar?.id);
        if (!playlistId) return { songs: [] };
        const playlist = await readPlaylist(playlistId, NETEASE_PLAYLIST_PAGE_SIZE, session);
        if (!Array.isArray(playlist.tracks)) throw new Error('网易云私人雷达数据不完整');
        return {
            playlistId,
            title: playlist.name || radar.name,
            description: playlist.description || radar.copywriter || radar.description,
            artwork: normalizeUrl(playlist.coverImgUrl || radar.picUrl || radar.coverImgUrl),
            songs: playlist.tracks.filter((row) => positiveId(row?.id)).map(mapSong),
        };
    }

    async function getMusicUrl(
        songId: string,
        quality?: string,
    ): Promise<INeteaseMediaSource | null> {
        if (!/^\d+$/.test(songId)) return null;
        const session = await transport.getSession();
        if (!session.loggedIn) return null;

        // 服务端会自动降到账号可用的最高音质（实测非会员请求 lossless/hires 均返回 exhigh），
        // 因此只请求一次，不再逐级重试
        const result = await weapi<{
            code?: number;
            data?: Array<{
                url?: string | null;
                code?: number;
                level?: string;
                freeTrialInfo?: unknown;
            }>;
        }>(
            '/weapi/song/enhance/player/url/v1',
            {
                ids: JSON.stringify([Number(songId)]),
                level: toNeteaseLevel(quality),
                encodeType: 'flac',
            },
            session,
        );

        const item = result.data?.[0];
        if (result.code !== 200 || !item || item.code !== 200 || !item.url) return null;
        // 非会员播放会员歌曲时只返回试听片段，交回插件获取完整音源
        if (item.freeTrialInfo) return null;

        return {
            url: item.url,
            quality: (item.level && NETEASE_LEVEL_TO_APP[item.level]) || toAppQuality(quality),
            headers: { Referer: `${NETEASE_ORIGIN}/`, 'User-Agent': NETEASE_UA },
        };
    }

    async function getLyric(songId: string): Promise<INeteaseLyricResult | null> {
        if (!/^\d+$/.test(songId)) return null;
        try {
            const data = await transport.request<{
                lrc?: { lyric?: string };
                tlyric?: { lyric?: string };
                yrc?: { lyric?: string };
                romalrc?: { lyric?: string };
            }>('GET', `/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1&yv=-1&rv=-1`);
            return {
                rawLrc: data.lrc?.lyric,
                translation: data.tlyric?.lyric,
                ...(data.yrc?.lyric ? { yrc: data.yrc.lyric } : {}),
                ...(data.romalrc?.lyric ? { romanization: data.romalrc.lyric } : {}),
            };
        } catch {
            return null;
        }
    }

    function clearCache() {
        profileGeneration++;
        profileCache = null;
    }

    return {
        getProfile,
        getDailyRecommendSongs,
        getPrivateRadarSongs,
        getUserPlaylists,
        getPlaylistDetail,
        getPlaylistSongs,
        getMusicUrl,
        getLyric,
        clearCache,
    };
}

export type INeteaseCore = ReturnType<typeof createNeteaseCore>;
