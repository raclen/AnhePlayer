import type { IBackupData, IBackupSheet } from '@appTypes/infra/backup';

export interface IParsedBackup {
    data: IBackupData;
    skippedSongsCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isMediaKey(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim() && !value.includes('\0');
}

function readId(value: unknown): string | null {
    if (isMediaKey(value)) return value;
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

function normalizeSong(value: unknown): IMusic.IMusicItem | null {
    if (!isRecord(value) || !isMediaKey(value.platform)) return null;
    const id = readId(value.id);
    if (id === null) return null;

    // 保留插件取流需要的额外字段，只清洗曲目标识和显示字段。
    const song: IMusic.IMusicItem = {
        ...value,
        id,
        platform: value.platform,
        title: typeof value.title === 'string' ? value.title : '',
        artist: typeof value.artist === 'string' ? value.artist : '',
    };
    if (typeof song.album !== 'string') delete song.album;
    if (typeof song.artwork !== 'string') delete song.artwork;
    if (typeof song.duration !== 'number' || !Number.isFinite(song.duration) || song.duration < 0) {
        delete song.duration;
    }
    return song;
}

/** 读取本项目 v1 和旧版无版本号备份；在任何歌单写入前验证完整结构。 */
export function parseBackupData(raw: string): IParsedBackup {
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data) || (data.version !== undefined && data.version !== 1)) {
        throw new Error('不支持的备份文件格式');
    }
    if (!Array.isArray(data.musicSheets)) {
        throw new Error('备份的歌单列表无效');
    }

    const musicSheets: IBackupSheet[] = [];
    const ids = new Set<string>();
    let skippedSongsCount = 0;
    for (const [index, sheet] of data.musicSheets.entries()) {
        const id = isRecord(sheet) ? readId(sheet.id) : null;
        if (
            !isRecord(sheet) ||
            id === null ||
            ids.has(id) ||
            typeof sheet.title !== 'string' ||
            !Array.isArray(sheet.musicList)
        ) {
            throw new Error(`备份中第 ${index + 1} 个歌单结构无效`);
        }

        const musicList: IMusic.IMusicItem[] = [];
        for (const item of sheet.musicList) {
            const song = normalizeSong(item);
            if (song) musicList.push(song);
            else skippedSongsCount++;
        }
        // 明确保存的空歌单合法；非空歌单全部损坏时不能当空歌单覆盖。
        if (sheet.musicList.length && !musicList.length) {
            throw new Error(`备份中第 ${index + 1} 个歌单没有可恢复的曲目`);
        }
        ids.add(id);
        musicSheets.push({ id, title: sheet.title, musicList });
    }

    return {
        data: {
            version: 1,
            createdAt:
                typeof data.createdAt === 'number' && Number.isFinite(data.createdAt)
                    ? data.createdAt
                    : Date.now(),
            musicSheets,
        },
        skippedSongsCount,
    };
}
