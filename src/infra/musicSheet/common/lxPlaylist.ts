import { compositeKey } from '@common/mediaKey';

export interface LxPlaylist {
    name: string;
    musicItems: IMusic.IMusicItem[];
    skipped: number;
}

const ONLINE_SOURCES = new Set(['kw', 'kg', 'tx', 'wy', 'mg']);
const MAX_BYTES = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function identifier(value: unknown): string | number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : text(value) || undefined;
}

function remoteUrl(value: unknown): string | undefined {
    const url = text(value);
    return /^https?:\/\//i.test(url) ? url : undefined;
}

function durationSeconds(interval: string): number | undefined {
    if (!/^(?:\d+:)?\d+:[0-5]\d$/.test(interval)) return undefined;
    return interval.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

function toMusicItem(row: unknown, v2: boolean): IMusic.IMusicItem | null {
    if (!isRecord(row)) return null;
    const source = text(row.source);
    const title = text(row.name);
    const meta = v2 ? row.meta : row;
    if (!ONLINE_SOURCES.has(source) || !title || !isRecord(meta)) return null;

    // 洛雪行 id 是列表内部标识。播放器与音源使用平台曲目 ID（酷狗为 hash）。
    const songmid = identifier(v2 ? meta.songId : row.songmid);
    const hash = text(meta.hash);
    const copyrightId = identifier(meta.copyrightId);
    const id = source === 'kg' ? hash : source === 'mg' ? (copyrightId ?? songmid) : songmid;
    if (!id) return null;

    const artist = text(row.singer);
    const album = text(meta.albumName);
    const artwork = remoteUrl(v2 ? meta.picUrl : row.img);
    const interval = text(row.interval);
    const types = v2 ? meta.qualitys : row.types;
    const qualityMap = v2 ? meta._qualitys : row._types;
    return {
        platform: source,
        id: String(id),
        title,
        artist,
        album,
        artwork,
        duration: durationSeconds(interval),
        // 自定义音源的 musicUrl 请求使用洛雪 musicInfo 的扁平字段，不使用 v2 的 meta。
        source,
        name: title,
        singer: artist,
        interval,
        albumName: album,
        albumId: identifier(meta.albumId),
        img: artwork,
        songmid,
        types: Array.isArray(types) ? types : [],
        _types: isRecord(qualityMap) ? qualityMap : {},
        typeUrl: {},
        ...(source === 'kg' && { hash, albumAudioId: identifier(meta.albumAudioId) }),
        ...(source === 'kw' && { rid: String(id) }),
        ...(source === 'tx' && {
            songId: identifier(v2 ? meta.id : row.songId),
            strMediaMid: text(meta.strMediaMid),
            albumMid: text(meta.albumMid),
        }),
        ...(source === 'mg' && {
            copyrightId,
            contentId: identifier(meta.contentId),
            lrcUrl: remoteUrl(meta.lrcUrl),
            mrcUrl: remoteUrl(meta.mrcUrl),
            trcUrl: remoteUrl(meta.trcUrl),
        }),
    };
}

/** 读取本地导出的单歌单或歌单集合；不执行备份里的配置，也不向曲库写入数据。 */
export async function readLxPlaylists(file: Blob): Promise<LxPlaylist[]> {
    if (file.size > MAX_BYTES) throw new RangeError();
    const [first, second] = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    let stream = file.stream();
    if (first === 0x1f && second === 0x8b) {
        let bytes = 0;
        stream = stream.pipeThrough(new DecompressionStream('gzip')).pipeThrough(
            new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
                transform(chunk, controller) {
                    bytes += chunk.byteLength;
                    if (bytes > MAX_BYTES) throw new RangeError();
                    controller.enqueue(chunk);
                },
            }),
        );
    }
    const payload: unknown = await new Response(stream).json();
    if (!isRecord(payload)) throw new Error('Invalid LX playlist');
    const v2 = payload.type === 'playListPart_v2' || payload.type === 'playList_v2';
    let sheets: unknown[];
    if (payload.type === 'playListPart_v2' || payload.type === 'playListPart') {
        sheets = [payload.data];
    } else if (
        (payload.type === 'playList_v2' || payload.type === 'playList') &&
        Array.isArray(payload.data)
    ) {
        sheets = payload.data;
    } else {
        throw new Error('Invalid LX playlist');
    }

    return sheets.map((sheet) => {
        if (!isRecord(sheet) || !Array.isArray(sheet.list)) throw new Error('Invalid LX playlist');
        const seen = new Set<string>();
        const musicItems: IMusic.IMusicItem[] = [];
        for (const row of sheet.list) {
            const item = toMusicItem(row, v2);
            if (!item) continue;
            const key = compositeKey(item.platform, item.id);
            if (seen.has(key)) continue;
            seen.add(key);
            musicItems.push(item);
        }
        return {
            name: text(sheet.name),
            musicItems,
            skipped: sheet.list.length - musicItems.length,
        };
    });
}
