/**
 * QQ 音乐账号 DTO 归一化
 *
 * Rust 侧优先直接返回应用现有的 IMusic / 洛雪字段；这里只做容错补齐：
 * - 统一 platform 为 tx，保证进入项目现有 tx 播放路径；
 * - 允许 QQ 原始字段名（mid / name / singer / album / interval 等）作为输入；
 * - 不复制 raw、player_info、headers、url 等未知字段，避免凭据或临时地址进入队列/日志。
 */
import type {
    IQqPlaylistItem,
    IQqPlaylistPage,
    IQqPlaylistSongs,
    IQqUserProfile,
} from '@appTypes/infra/qqAccount';

const TX_PLATFORM = 'tx';

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as UnknownRecord)
        : null;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function firstText(...values: unknown[]): string {
    for (const value of values) {
        const result = text(value);
        if (result) return result;
    }
    return '';
}

/** ID 允许数字与字符串；展示字段仍只接受字符串 */
function idText(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        const result = text(value);
        if (result) return result;
    }
    return '';
}

function normalizeUrl(value: unknown): string {
    const url = text(value);
    if (url.startsWith('//')) return `https:${url}`;
    if (url.startsWith('http://')) return `https://${url.slice(7)}`;
    return url.startsWith('https://') ? url : '';
}

function numberValue(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
    return undefined;
}

function names(value: unknown): string {
    if (Array.isArray(value)) {
        return value
            .map((entry) => {
                const record = asRecord(entry);
                return record
                    ? firstText(record.name, record.title, record.nick, record.nickname)
                    : text(entry);
            })
            .filter(Boolean)
            .join(' / ');
    }
    const record = asRecord(value);
    if (record) return firstText(record.name, record.title, record.nick, record.nickname);
    return text(value);
}

function durationSeconds(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
        // QQ 原始接口常返回毫秒；IMusic.duration 统一为秒
        return value > 3600 ? Math.round(value / 1000) : Math.round(value);
    }
    const raw = text(value);
    if (!raw) return undefined;
    if (/^\d+$/.test(raw)) {
        const number = Number(raw);
        return number > 3600 ? Math.round(number / 1000) : number;
    }
    const matched = raw.match(/^(\d+):([0-5]\d)$/);
    if (!matched) return undefined;
    return Number(matched[1]) * 60 + Number(matched[2]);
}

function isMusicItem(value: IMusic.IMusicItem | null): value is IMusic.IMusicItem {
    return value !== null;
}

export function normalizeQqProfile(value: unknown): IQqUserProfile | null {
    const root = asRecord(value);
    if (!root) return null;
    const profile = asRecord(root.profile) ?? asRecord(root.user) ?? root;
    const userId = idText(profile.userId, profile.userid, profile.uin, profile.id, root.userId);
    if (!userId) return null;
    return {
        userId,
        nickname: firstText(profile.nickname, profile.nick, profile.name),
        avatarUrl: normalizeUrl(
            firstText(profile.avatarUrl, profile.avatar, profile.pic, profile.headPic),
        ),
    };
}

export function normalizeQqSong(value: unknown): IMusic.IMusicItem | null {
    const raw = asRecord(value);
    if (!raw) return null;

    const songmid = idText(raw.songmid, raw.mid, raw.songId, raw.songid, raw.id);
    if (!songmid) return null;

    const title = firstText(raw.title, raw.name, raw.songname) || '未知歌曲';
    const artist =
        firstText(raw.artist, raw.singer) ||
        names(raw.singers ?? raw.singer ?? raw.singerList ?? raw.artistList) ||
        '未知歌手';
    const albumRecord = asRecord(raw.album);
    const album =
        firstText(raw.album, raw.albumName, raw.albumname) ||
        (albumRecord ? firstText(albumRecord.name, albumRecord.title) : '');
    const artwork = normalizeUrl(
        firstText(
            raw.artwork,
            raw.pic,
            raw.img,
            raw.albumPic,
            albumRecord?.picUrl,
            albumRecord?.img,
        ),
    );
    const duration = durationSeconds(raw.duration ?? raw.interval ?? raw.songTime ?? raw.time);
    const strMediaMid = firstText(
        raw.strMediaMid,
        raw.media_mid,
        asRecord(raw.file)?.media_mid,
        asRecord(raw.meta)?.strMediaMid,
    );
    const songId = numberValue(raw.songId ?? raw.songid);
    const albumMid = idText(raw.albumMid, raw.albummid, albumRecord?.mid);
    const interval = text(raw.interval);

    return {
        id: songmid,
        platform: TX_PLATFORM,
        title,
        artist,
        album,
        artwork,
        duration,
        source: TX_PLATFORM,
        name: title,
        singer: artist,
        albumName: album,
        img: artwork,
        songmid,
        ...(interval ? { interval } : {}),
        ...(songId != null ? { songId } : {}),
        ...(strMediaMid ? { strMediaMid } : {}),
        ...(albumMid ? { albumMid } : {}),
    };
}

function pickSongArray(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    const record = asRecord(value);
    if (!record) return [];
    for (const key of ['songs', 'tracks', 'list', 'items']) {
        if (Array.isArray(record[key])) return record[key] as unknown[];
    }
    const data = asRecord(record.data);
    if (data) return pickSongArray(data);
    return [];
}

export function normalizeQqSongs(value: unknown): IMusic.IMusicItem[] {
    return pickSongArray(value).map(normalizeQqSong).filter(isMusicItem);
}

function readNextOffset(value: unknown): number | null | undefined {
    const record = asRecord(value);
    if (!record) return undefined;
    const raw =
        'nextOffset' in record
            ? record.nextOffset
            : 'next_offset' in record
              ? record.next_offset
              : record.next;
    if (raw === null) return null;
    const parsed = numberValue(raw);
    if (parsed !== undefined) return parsed;
    if (record.hasMore === false || record.has_more === false) return null;
    return undefined;
}

export function normalizeQqPlaylistItem(value: unknown): IQqPlaylistItem | null {
    const raw = asRecord(value);
    if (!raw) return null;
    const id = idText(raw.id, raw.dissid, raw.tid, raw.dirId);
    if (!id) return null;
    const creatorRecord = asRecord(raw.creator);
    return {
        id,
        name: firstText(raw.name, raw.title, raw.dissname) || '未命名歌单',
        creator: firstText(
            raw.creator,
            raw.creatorName,
            raw.nickname,
            creatorRecord?.name,
            creatorRecord?.nickname,
        ),
        songCount: numberValue(raw.songCount ?? raw.song_count ?? raw.total ?? raw.songnum),
        artwork: normalizeUrl(firstText(raw.artwork, raw.picUrl, raw.cover, raw.imgurl, raw.logo)),
    };
}

function pickPlaylistArray(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    const record = asRecord(value);
    if (!record) return [];
    for (const key of ['items', 'playlists', 'list', 'data']) {
        if (Array.isArray(record[key])) return record[key] as unknown[];
    }
    const data = asRecord(record.data);
    if (data) {
        for (const key of ['items', 'playlists', 'list']) {
            if (Array.isArray(data[key])) return data[key] as unknown[];
        }
    }
    return [];
}

export function normalizeQqPlaylistPage(value: unknown): IQqPlaylistPage {
    const items = pickPlaylistArray(value)
        .map(normalizeQqPlaylistItem)
        .filter((item): item is IQqPlaylistItem => item !== null);
    const nextOffset = readNextOffset(value);
    return nextOffset === undefined ? { items } : { items, nextOffset };
}

export function normalizeQqPlaylistSongs(value: unknown): IQqPlaylistSongs {
    const record = asRecord(value);
    const playlist = asRecord(record?.playlist);
    const songs = normalizeQqSongs(value);
    const title =
        firstText(record?.title, record?.name, playlist?.name, playlist?.title) || undefined;
    const nextOffset = readNextOffset(value);
    return {
        ...(title ? { title } : {}),
        songs,
        ...(nextOffset === undefined ? {} : { nextOffset }),
    };
}
