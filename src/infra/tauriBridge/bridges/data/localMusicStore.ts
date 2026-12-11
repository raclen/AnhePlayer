/**
 * data 层：localMusic 的 Tauri/JS 实现
 *
 * 存储：<userData>/anhe-player-data/local-music.json
 * - 增量扫描：Rust local_scan_dir 递归发现 → 与曲库 diff（mtime + size）→
 *   Rust local_parse_meta 解析新增/变更文件 → 写库；仅在扫描确定完整的范围内
 *   删除磁盘缺失文件的记录（读取失败/深度截断的目录保留，失败扫描不当空列表）
 * - 扫描串行队列（全局同一时刻最多一个 scanFolder）
 * - 下载反查：命中 mediaMeta.download_path 时复用原始 platform + id
 * - 启动后 60s 空闲静默 rescan
 *
 * deleteItems 仅移除曲库记录，不移动或删除磁盘文件
 * （Tauri 无回收站 API）。
 */
import { nanoid } from 'nanoid';
import { INTERNAL_SLIM_KEY, LOCAL_PLUGIN_NAME, SUPPORTED_AUDIO_EXTS } from '@common/constant';
import { CONTEXT_BRIDGE_KEY as APP_CONFIG_KEY } from '@infra/appConfig/common/constant';
import type {
    ILocalMusicItem,
    IScanFolder,
    IScanProgress,
    IScanResult,
} from '@appTypes/infra/localMusic';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import { JsonFileStore } from './jsonFile';
import { mediaMetaStore } from './mediaMetaStore';
import { musicSheetStore } from './musicSheetStore';
import { diffScannedFolder, parseScanDirResponse } from './localMusicScan';
import { needsLocalMetadataEncodingRepair } from './localTagEncoding';
import { baseNameNoExt, dirnameOf, fileUrlFromPath, pathKey } from './pathUtils';
import { isWmaPath, probeWmaMeta } from './wmaTranscode';
import { getUserDataFile } from './tauriFs';
import { tauriInvoke } from '../../ipc';

const WMA_METADATA_VERSION = 1;
/** 本地标签解析结构版本；低于当前版本的旧记录会在增量扫描时重读标签。 */
export const LOCAL_META_SCHEMA_VERSION = 2;

interface ILocalMusicData {
    folders: IScanFolder[];
    items: ILocalMusicItem[];
}

const META_PLACEHOLDERS = new Set([
    '<unknown>',
    'unknown',
    'unknown artist',
    'unknown album',
    'unknown title',
    '未知',
    '未知歌手',
    '未知专辑',
    '未知艺术家',
    'n/a',
    'null',
]);

function isMetaPlaceholder(value: string | null | undefined): boolean {
    if (!value) return true;
    const normalized = value.trim().toLowerCase();
    return !normalized || META_PLACEHOLDERS.has(normalized);
}

function cleanMetaText(value: string | null | undefined): string | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    return isMetaPlaceholder(trimmed) ? undefined : trimmed;
}

/** 下载文件名默认是「标题 - 歌手」；仅在无内嵌标题/歌手时温和拆分。 */
function splitFileStemMeta(stem: string): { title: string; artist?: string } {
    const match = stem.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (!match) return { title: stem };
    const title = match[1].trim();
    const artist = match[2].trim();
    if (!title || !artist || isMetaPlaceholder(title) || isMetaPlaceholder(artist)) {
        return { title: stem };
    }
    return { title, artist };
}

function createDefaultData(): ILocalMusicData {
    return { folders: [], items: [] };
}

/** 路径稳定哈希（FNV-1a 双通道，替代 md5 作为纯本地歌曲 id） */
function hashPath(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x2166136b;
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

interface IRustAudioMeta {
    title?: string | null;
    artist?: string | null;
    album?: string | null;
    albumArtist?: string | null;
    year?: string | null;
    track?: number | null;
    disc?: number | null;
    genre?: string | null;
    duration?: number | null;
}

type LibraryChangedListener = () => void;
type ScanProgressListener = (progress: IScanProgress) => void;

class LocalMusicStore {
    private file = new JsonFileStore<ILocalMusicData>(
        () => getUserDataFile('anhe-player-data/local-music.json'),
        createDefaultData,
    );

    private config: IAppConfig = {};
    private initialized = false;

    private libraryListeners = new Set<LibraryChangedListener>();
    private scanProgressListeners = new Set<ScanProgressListener>();

    private scanning = false;
    private scanQueue: Array<{
        folderId: string;
        folderPath: string;
        resolve: (result: IScanResult) => void;
        reject: (error: unknown) => void;
    }> = [];

    // ─── 基础设施 ───

    private async init(): Promise<ILocalMusicData> {
        const data = await this.file.load();
        if (!this.initialized) {
            this.initialized = true;
            await this.refreshConfig();
            // 启动后 60s 空闲静默 rescan
            setTimeout(() => {
                void this.idleRescan();
            }, 60_000);
        }
        return data;
    }

    private async refreshConfig(): Promise<IAppConfig> {
        try {
            const appConfigMod = (window as any)[APP_CONFIG_KEY];
            if (appConfigMod?.syncConfig) {
                const next = await appConfigMod.syncConfig();
                if (next && typeof next === 'object') this.config = next;
            }
        } catch {
            /* 保留旧值 */
        }
        return this.config;
    }

    public onLibraryChanged(cb: LibraryChangedListener): () => void {
        this.libraryListeners.add(cb);
        return () => {
            this.libraryListeners.delete(cb);
        };
    }

    public onScanProgress(cb: ScanProgressListener): () => void {
        this.scanProgressListeners.add(cb);
        return () => {
            this.scanProgressListeners.delete(cb);
        };
    }

    private broadcastLibraryChanged(): void {
        for (const listener of [...this.libraryListeners]) {
            try {
                listener();
            } catch (e) {
                console.error('[localMusic] library listener error:', e);
            }
        }
    }

    private broadcastScanProgress(progress: IScanProgress): void {
        for (const listener of [...this.scanProgressListeners]) {
            try {
                listener(progress);
            } catch (e) {
                console.error('[localMusic] scan progress listener error:', e);
            }
        }
    }

    // ─── IPC 契约方法 ───

    /** 全量歌曲（IMusicItem[]，供 renderer 缓存） */
    public async getAllMusicItems(): Promise<IMusic.IMusicItem[]> {
        const data = await this.init();
        return [...data.items]
            .sort((a, b) => a.title.localeCompare(b.title))
            .map((row) => this.toMusicItem(row));
    }

    public async getScanFolders(): Promise<IScanFolder[]> {
        const data = await this.init();
        return [...data.folders].sort((a, b) => a.createdAt - b.createdAt);
    }

    /** 同步扫描文件夹列表并触发扫描 */
    public async syncScanFolders(folderPaths: string[]): Promise<IScanResult> {
        await this.refreshConfig();
        const data = await this.init();

        const inputMap = new Map<string, string>();
        for (const fp of folderPaths) {
            inputMap.set(pathKey(fp), fp);
        }
        const existingMap = new Map(data.folders.map((f) => [pathKey(f.folderPath), f]));

        // diff：新增 / 移除
        const toAdd: string[] = [];
        for (const [key, fp] of inputMap) {
            if (!existingMap.has(key)) toAdd.push(fp);
        }
        const toRemove = [...existingMap.values()].filter(
            (f) => !inputMap.has(pathKey(f.folderPath)),
        );

        for (const folder of toRemove) {
            data.folders = data.folders.filter((f) => f.id !== folder.id);
            data.items = data.items.filter((i) => i.scanFolderId !== folder.id);
            // 取消队列中待扫描的同文件夹任务
            const queued = this.scanQueue.findIndex((q) => q.folderId === folder.id);
            if (queued !== -1) {
                const [removed] = this.scanQueue.splice(queued, 1);
                removed.resolve({ added: 0, updated: 0, removed: 0, unchanged: 0, elapsed: 0 });
            }
        }
        for (const fp of toAdd) {
            data.folders.push({
                id: nanoid(),
                folderPath: fp,
                lastScanAt: null,
                createdAt: Date.now(),
            });
        }
        this.file.scheduleSave();

        // 扫描全部最终文件夹（新增 + 保留）
        const total: IScanResult = { added: 0, updated: 0, removed: 0, unchanged: 0, elapsed: 0 };
        const finalFolders = [...data.folders];
        for (const folder of finalFolders) {
            const result = await this.enqueueScan(folder.id, folder.folderPath);
            total.added += result.added;
            total.updated += result.updated;
            total.removed += result.removed;
            total.unchanged += result.unchanged;
            total.elapsed += result.elapsed;
            folder.lastScanAt = Date.now();
        }
        this.file.scheduleSave();
        this.broadcastLibraryChanged();
        return total;
    }

    /** 删除本地歌曲：仅移除曲库记录（不触碰磁盘文件） */
    public async deleteItems(musicBases: IMedia.IMediaBase[]): Promise<void> {
        const data = await this.init();
        const kill = new Set(musicBases.map((b) => `${b.platform}\u0000${String(b.id)}`));
        data.items = data.items.filter(
            (item) => !kill.has(`${item.platform}\u0000${String(item.id)}`),
        );
        this.file.scheduleSave();
        this.broadcastLibraryChanged();
    }

    // ─── 扫描队列 ───

    private enqueueScan(folderId: string, folderPath: string): Promise<IScanResult> {
        return new Promise<IScanResult>((resolve, reject) => {
            this.scanQueue.push({ folderId, folderPath, resolve, reject });
            void this.drainQueue();
        });
    }

    private async drainQueue(): Promise<void> {
        if (this.scanning || this.scanQueue.length === 0) {
            return;
        }
        const next = this.scanQueue.shift()!;
        this.scanning = true;
        try {
            next.resolve(await this.scanSingleFolder(next.folderId, next.folderPath));
        } catch (error) {
            next.reject(error);
        } finally {
            this.scanning = false;
            void this.drainQueue();
        }
    }

    // ─── 核心：增量扫描 ───

    private async scanSingleFolder(folderId: string, folderPath: string): Promise<IScanResult> {
        const startTime = Date.now();
        const excludedPaths = this.config['localMusic.excludedPaths'] ?? [];

        try {
            // Phase 1: 发现文件（Rust 侧递归，不跟随符号链接）
            this.broadcastScanProgress({ phase: 'discovering', scanned: 0, total: 0 });
            // 无效/失败响应直接抛错，绝不能降级成空列表
            const scan = parseScanDirResponse(
                await tauriInvoke<unknown>('local_scan_dir', {
                    folderPath,
                    excludedPaths,
                    extensions: [...SUPPORTED_AUDIO_EXTS],
                }),
            );
            const diskFiles = scan.files;

            // Phase 2: 与曲库 diff
            this.broadcastScanProgress({ phase: 'diffing', scanned: 0, total: diskFiles.length });
            const data = await this.init();
            const dbRows = data.items.filter((i) => i.scanFolderId === folderId);
            const diff = diffScannedFolder({
                folderPath,
                diskFiles,
                incompletePaths: scan.incompletePaths,
                complete: scan.complete,
                dbRows,
            });
            const { added, changed, unchanged } = diff;
            const removed = diff.removed.map((r) => r.filePath);

            // 旧记录：标签结构升级、WMA 探测升级或疑似 Latin-1 乱码时就地重读，不改 id / 扫描归属。
            const changedKeys = new Set(changed.map(({ path }) => pathKey(path)));
            const discoveredKeys = new Set(diskFiles.map(({ path }) => pathKey(path)));
            const touchedRows: ILocalMusicItem[] = [];
            const refreshed = await this.refreshStaleMetadata(
                dbRows,
                discoveredKeys,
                changedKeys,
                touchedRows,
            );

            // Phase 3: 解析新增/变更文件并写库
            const toProcess = [...added, ...changed];
            for (let i = 0; i < toProcess.length; i++) {
                const file = toProcess[i];
                try {
                    const item = await this.parseFileMetadata(
                        file.path,
                        file.size,
                        file.mtime,
                        folderId,
                    );
                    // Windows 大小写不敏感：同一文件换大小写时原地更新，避免重复记录
                    const fileKey = pathKey(file.path);
                    const idx = data.items.findIndex((it) => pathKey(it.filePath) === fileKey);
                    if (idx >= 0) {
                        const previous = data.items[idx];
                        if (
                            previous.platform === LOCAL_PLUGIN_NAME &&
                            item.platform === previous.platform
                        ) {
                            // 更新路径拼法时保留原哈希 ID，避免旧歌单里的本地曲目引用失效。
                            item.id = previous.id;
                        }
                        data.items[idx] = item;
                    } else {
                        data.items.push(item);
                    }
                    touchedRows.push(item);
                } catch {
                    /* 跳过解析失败的文件 */
                }

                this.broadcastScanProgress({
                    phase: 'parsing',
                    scanned: i + 1,
                    total: toProcess.length,
                    current: file.path,
                });
                // 每 50 个让出事件循环并落盘
                if (i % 50 === 49) {
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    this.file.scheduleSave();
                }
            }

            // Phase 4: 删除已不存在的文件记录
            if (removed.length > 0) {
                const removedSet = new Set(removed.map((p) => pathKey(p)));
                data.items = data.items.filter(
                    (item) =>
                        item.scanFolderId !== folderId || !removedSet.has(pathKey(item.filePath)),
                );
            }

            this.file.scheduleSave();

            // 本地标签变化后同步歌单/队列里的旧 raw 快照，避免继续显示过期标题、歌手与封面。
            if (touchedRows.length > 0) {
                try {
                    await musicSheetStore.syncLocalMusicMetadata(touchedRows);
                } catch {
                    /* 快照同步失败不影响本地曲库扫描 */
                }
            }

            return {
                added: added.length,
                updated: changed.length + refreshed,
                removed: removed.length,
                unchanged: Math.max(0, unchanged - refreshed),
                elapsed: Date.now() - startTime,
            };
        } catch {
            return {
                added: 0,
                updated: 0,
                removed: 0,
                unchanged: 0,
                elapsed: Date.now() - startTime,
            };
        } finally {
            // 无论扫描成功、解析异常还是目录读取失败，都不能让前端进度停在解析阶段。
            this.broadcastScanProgress({ phase: 'done', scanned: 0, total: 0 });
        }
    }

    /** 读取 Rust 标签与 WMA 原生探测；两者都失败时抛错，由调用方决定是否保留旧记录。 */
    private async readAudioMeta(
        filePath: string,
    ): Promise<{ meta: IRustAudioMeta; wmaMetadataVersion?: number }> {
        let meta: IRustAudioMeta = {};
        let parsed = false;
        try {
            meta = (await tauriInvoke<IRustAudioMeta>('local_parse_meta', { filePath })) ?? {};
            parsed = true;
        } catch {
            /* 标签解析失败时仍可尝试 WMA 原生探测 */
        }

        let wmaMetadataVersion: number | undefined;
        if (isWmaPath(filePath)) {
            const wmaMeta = await probeWmaMeta(filePath, tauriInvoke);
            if (Object.keys(wmaMeta).length) {
                wmaMetadataVersion = WMA_METADATA_VERSION;
                meta = { ...meta, ...wmaMeta };
            }
        }

        if (!parsed && wmaMetadataVersion === undefined) {
            throw new Error('读取本地音频标签失败');
        }
        return { meta, wmaMetadataVersion };
    }

    /** 合并内嵌标签、WMA 探测与文件名兜底；previous 仅用于文件未变时的旧记录补位。 */
    private resolveMetadataValues(
        filePath: string,
        meta: IRustAudioMeta,
        previous?: ILocalMusicItem,
    ): Pick<
        ILocalMusicItem,
        | 'title'
        | 'artist'
        | 'album'
        | 'duration'
        | 'albumArtist'
        | 'year'
        | 'track'
        | 'disc'
        | 'genre'
    > {
        const base = baseNameNoExt(filePath);
        const split = splitFileStemMeta(base);
        const embeddedTitle = cleanMetaText(meta.title);
        const embeddedArtist = cleanMetaText(meta.artist);
        const embeddedAlbum = cleanMetaText(meta.album);
        const previousTitle = cleanMetaText(previous?.title);
        const previousBase = previous ? baseNameNoExt(previous.filePath).trim() : '';
        const usablePreviousTitle =
            previousTitle && previousTitle !== previousBase ? previousTitle : undefined;

        return {
            // 内嵌标签优先；无标签时才用「标题 - 歌手」文件名与旧记录兜底
            title: embeddedTitle ?? usablePreviousTitle ?? split.title ?? base,
            artist: embeddedArtist ?? split.artist ?? cleanMetaText(previous?.artist) ?? '',
            album: embeddedAlbum ?? cleanMetaText(previous?.album) ?? '',
            albumArtist: cleanMetaText(meta.albumArtist) ?? previous?.albumArtist,
            year: cleanMetaText(meta.year) ?? previous?.year,
            track: typeof meta.track === 'number' && meta.track > 0 ? meta.track : previous?.track,
            disc: typeof meta.disc === 'number' && meta.disc > 0 ? meta.disc : previous?.disc,
            genre: cleanMetaText(meta.genre) ?? previous?.genre,
            duration:
                typeof meta.duration === 'number' && meta.duration > 0
                    ? meta.duration
                    : (previous?.duration ?? null),
        };
    }

    /** 解析单个文件元数据（下载反查 → 标签解析 → 文件名兜底） */
    private async parseFileMetadata(
        filePath: string,
        fileSize: number,
        fileMtime: number,
        scanFolderId: string,
    ): Promise<ILocalMusicItem> {
        // 1. download_path 反查：命中则复用原始 platform + id
        const linked = await mediaMetaStore.getMetaByDownloadPath(filePath);
        const platform = linked?.platform ?? LOCAL_PLUGIN_NAME;
        const id = linked?.musicId ?? hashPath(filePath);

        // 2. 标签解析（失败走文件名兜底）
        let meta: IRustAudioMeta = {};
        let wmaMetadataVersion: number | undefined;
        try {
            const read = await this.readAudioMeta(filePath);
            meta = read.meta;
            wmaMetadataVersion = read.wmaMetadataVersion;
        } catch {
            /* 解析失败忽略 */
        }

        return {
            filePath,
            wmaMetadataVersion,
            metadataVersion: LOCAL_META_SCHEMA_VERSION,
            platform,
            id,
            ...this.resolveMetadataValues(filePath, meta),
            artwork: null,
            folder: dirnameOf(filePath),
            fileSize,
            fileMtime: Math.floor(fileMtime),
            scanFolderId,
            createdAt: Date.now(),
        };
    }

    /**
     * 旧记录就地升级：重读标签结构、WMA 探测版本与疑似 Latin-1 乱码；
     * 保留原 id、platform 与扫描归属，只更新展示元数据。
     */
    private async refreshStaleMetadata(
        items: ILocalMusicItem[],
        discovered: ReadonlySet<string>,
        changed: ReadonlySet<string>,
        touchedRows: ILocalMusicItem[],
    ): Promise<number> {
        let refreshed = 0;
        for (const row of items) {
            const needsSchema = row.metadataVersion !== LOCAL_META_SCHEMA_VERSION;
            const needsWma =
                row.wmaMetadataVersion !== WMA_METADATA_VERSION && isWmaPath(row.filePath);
            if (!needsSchema && !needsWma && !needsLocalMetadataEncodingRepair(row)) continue;

            const key = pathKey(row.filePath);
            if (!discovered.has(key) || changed.has(key)) continue;

            try {
                const { meta, wmaMetadataVersion } = await this.readAudioMeta(row.filePath);
                const values = this.resolveMetadataValues(row.filePath, meta, row);
                const fields = [
                    'title',
                    'artist',
                    'album',
                    'albumArtist',
                    'year',
                    'track',
                    'disc',
                    'genre',
                    'duration',
                ] as const;
                const metadataChanged = fields.some((field) => row[field] !== values[field]);

                if (
                    wmaMetadataVersion !== undefined &&
                    row.wmaMetadataVersion !== wmaMetadataVersion
                ) {
                    row.wmaMetadataVersion = wmaMetadataVersion;
                }
                row.metadataVersion = LOCAL_META_SCHEMA_VERSION;

                if (!metadataChanged) continue;
                Object.assign(row, values);
                refreshed += 1;
                touchedRows.push(row);
            } catch {
                /* 单首读取失败不影响其余条目，下次扫描继续重试 */
            }
        }
        return refreshed;
    }

    /** 将 local_music 记录转换为 IMusicItem */
    private toMusicItem(row: ILocalMusicItem): IMusic.IMusicItem {
        if (row.platform === LOCAL_PLUGIN_NAME) {
            return {
                platform: row.platform,
                id: row.id,
                title: row.title,
                artist: row.artist,
                album: row.album,
                albumArtist: row.albumArtist,
                year: row.year,
                track: row.track,
                disc: row.disc,
                genre: row.genre,
                duration: row.duration ?? undefined,
                artwork: row.artwork ?? undefined,
                url: fileUrlFromPath(row.filePath),
                localPath: row.filePath,
                folder: row.folder,
            } as IMusic.IMusicItem;
        }
        return {
            platform: row.platform,
            id: row.id,
            title: row.title,
            artist: row.artist,
            album: row.album,
            albumArtist: row.albumArtist,
            year: row.year,
            track: row.track,
            disc: row.disc,
            genre: row.genre,
            duration: row.duration ?? undefined,
            artwork: row.artwork ?? undefined,
            [INTERNAL_SLIM_KEY]: true,
            folder: row.folder,
            localPath: row.filePath,
        } as IMusic.IMusicItem;
    }

    /** 空闲 rescan：启动后 60s 扫描所有文件夹，有变化才广播 */
    private async idleRescan(): Promise<void> {
        const data = await this.init();
        const folders = [...data.folders];
        if (folders.length === 0) return;

        let hasChanges = false;
        for (const folder of folders) {
            try {
                const result = await this.enqueueScan(folder.id, folder.folderPath);
                if (result.added > 0 || result.updated > 0 || result.removed > 0) {
                    folder.lastScanAt = Date.now();
                    hasChanges = true;
                }
            } catch {
                /* 静默扫描失败不影响正常使用 */
            }
        }
        this.file.scheduleSave();
        if (hasChanges) {
            this.broadcastLibraryChanged();
        }
    }
}

export const localMusicStore = new LocalMusicStore();
