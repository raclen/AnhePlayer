/**
 * data 层：musicSheet 的 Tauri/JS 实现
 *
 * 存储：<userData>/anhe-player-data/music-sheet.json
 * 语义对齐 src/infra/musicSheet/main/{index,queries}.ts：
 * - insertRelation 为 INSERT OR IGNORE（重复添加被忽略，保留原排序）
 * - addMusic 采用 minOrder - n 前插（列表顶部为新歌）
 * - 派生字段 worksNum / latestArtwork 与 SQL 一致
 * - 孤儿歌曲清理延迟 5s 执行
 * - 事件语义：user 事件 renderer 已乐观更新，仅刷新 sheetsAtom；
 *   internal 事件 renderer 会拉取 musicList
 */
import { nanoid } from 'nanoid';
import { INTERNAL_SLIM_KEY } from '@common/constant';
import { compositeKey } from '@common/mediaKey';
import {
    DOMESTIC_RADIO_PLATFORM,
    RADIO_BROWSER_PLATFORM,
    isRadioMedia,
    isRadioPlatform,
    isRadioStation,
    snapshotRadioStationList,
} from '@common/radioBrowser';
import { withoutRadioInBackup } from '@infra/musicSheet/common/backupSheets';
import {
    DEFAULT_FAVORITE_SHEET_ID,
    DOWNLOADED_SHEET_ID,
    LEGACY_RADIO_FAVORITE_SHEET_ID,
    MAX_MUSIC_PER_SHEET,
    MAX_QUEUE_SIZE,
    PLAY_QUEUE_SHEET_ID,
    type IMusicSheetEvent,
} from '@infra/musicSheet/common/constant';
import type {
    ICreateSheetParams,
    ICreateSheetFromSourceParams,
    ILocalSheetDetail,
    ILocalSheetMeta,
    IMusicItemSlim,
    ISheetSourceBinding,
    IAppendMusicFromSourceParams,
    IAppendMusicFromSourceResult,
    IStarredSheetItem,
    IUpdateSheetParams,
} from '@appTypes/infra/musicSheet';
import type { IBackupSheet, RestoreMode } from '@appTypes/infra/backup';
import { mergeSyncedTrackIds } from '@infra/musicSheet/common/sourceBinding';
import { asyncKV } from '@renderer/common/kvStore';
import { JsonFileStore } from './jsonFile';
import { getUserDataFile } from './tauriFs';
import { pathKey } from './pathUtils';

// ─── 存储结构 ───

interface IStoredSheet {
    id: string;
    title: string;
    artwork: string | null;
    description: string | null;
    type: 'user' | 'system';
    folderPath: string | null;
    sortOrder: number;
    createdAt: number;
    updatedAt: number;
}

interface IStoredRelation {
    sheetId: string;
    platform: string;
    musicId: string;
    sortOrder: number;
    addedAt: number;
}

interface IStoredMusicItem {
    platform: string;
    id: string;
    title: string;
    artist: string;
    album: string;
    duration: number | null;
    artwork: string | null;
    raw: string | null;
}

/** 本地曲库扫描后回写歌单快照的最小字段集。 */
interface ILocalMetadataUpdate {
    platform: string;
    id: string;
    filePath: string;
    title: string;
    artist: string;
    album: string;
    duration: number | null;
    artwork?: string | null;
    albumArtist?: string;
    year?: string;
    track?: number;
    disc?: number;
    genre?: string;
}

interface IStoredStarred {
    platform: string;
    id: string;
    title: string | null;
    artwork: string | null;
    raw: string;
    sortOrder: number;
    starredAt: number;
}

interface IMusicSheetData {
    sheets: IStoredSheet[];
    relations: IStoredRelation[];
    items: Record<string, IStoredMusicItem>;
    starred: IStoredStarred[];
    /** 仅本机保存的歌单来源绑定，不进入备份 / WebDAV。 */
    bindings: Record<string, ISheetSourceBinding>;
}

function relKeyOf(sheetId: string, platform: string, musicId: string): string {
    return `${sheetId}\u0000${platform}\u0000${musicId}`;
}

function isLegacyRadioFavorite(relation: IStoredRelation): boolean {
    return (
        relation.sheetId === LEGACY_RADIO_FAVORITE_SHEET_ID ||
        (relation.sheetId === DEFAULT_FAVORITE_SHEET_ID && isRadioPlatform(relation.platform))
    );
}

function createDefaultData(): IMusicSheetData {
    const now = Date.now();
    return {
        sheets: [
            {
                id: DEFAULT_FAVORITE_SHEET_ID,
                title: '默认收藏',
                artwork: null,
                description: null,
                type: 'user',
                folderPath: null,
                sortOrder: -1,
                createdAt: now,
                updatedAt: now,
            },
            {
                id: PLAY_QUEUE_SHEET_ID,
                title: '播放队列',
                artwork: null,
                description: null,
                type: 'system',
                folderPath: null,
                sortOrder: -999,
                createdAt: now,
                updatedAt: now,
            },
            {
                id: DOWNLOADED_SHEET_ID,
                title: '已下载',
                artwork: null,
                description: null,
                type: 'system',
                folderPath: null,
                sortOrder: -998,
                createdAt: now,
                updatedAt: now,
            },
        ],
        relations: [],
        items: {},
        starred: [],
        bindings: {},
    };
}

type SheetEventListener = (event: IMusicSheetEvent) => void;

// ─── MusicSheetStore ───

class MusicSheetStore {
    private file = new JsonFileStore<IMusicSheetData>(
        () => getUserDataFile('anhe-player-data/music-sheet.json'),
        createDefaultData,
    );

    private ensured = false;
    private listeners = new Set<SheetEventListener>();
    private mutationListeners = new Set<() => void>();
    private orphanCleanupTimer: ReturnType<typeof setTimeout> | null = null;
    private radioFavoritesMigration?: Promise<void>;
    private pendingImport: Promise<void> | null = null;

    public migrateLegacyRadioFavorites(): Promise<void> {
        return (this.radioFavoritesMigration ??= this.moveLegacyRadioFavorites().catch(
            (error: unknown) => {
                this.radioFavoritesMigration = undefined;
                throw error;
            },
        ));
    }

    // ─── 基础设施 ───

    private async init(): Promise<IMusicSheetData> {
        for (;;) {
            if (this.pendingImport) {
                await this.pendingImport;
                continue;
            }
            await this.loadData();
            if (!this.pendingImport) return this.file.get();
        }
    }

    private async loadData(): Promise<IMusicSheetData> {
        const data = await this.file.load();
        if (!data.bindings || typeof data.bindings !== 'object') {
            data.bindings = {};
        }
        if (!this.ensured) {
            this.ensured = true;
            // 确保内置歌单存在。
            let changed = false;
            for (const def of createDefaultData().sheets) {
                if (!data.sheets.some((s) => s.id === def.id)) {
                    data.sheets.push(def);
                    changed = true;
                }
            }

            if (changed) this.file.scheduleSave();
        }
        return data;
    }

    private save(): void {
        this.file.scheduleSave();
    }

    private async moveLegacyRadioFavorites(): Promise<void> {
        const initial = await this.init();
        const relations = initial.relations.filter(isLegacyRadioFavorite);
        if (
            !relations.length &&
            !initial.sheets.some(({ id }) => id === LEGACY_RADIO_FAVORITE_SHEET_ID)
        ) {
            return;
        }

        if (relations.length && (await asyncKV.get('radioFavoritesMigrated')) !== true) {
            const [domestic, global] = await Promise.all([
                asyncKV.get('domesticRadioFavorites'),
                asyncKV.get('globalRadioFavorites'),
            ]);
            const stations = relations
                .sort((a, b) =>
                    a.sheetId === b.sheetId
                        ? a.sortOrder - b.sortOrder
                        : a.sheetId === LEGACY_RADIO_FAVORITE_SHEET_ID
                          ? -1
                          : 1,
                )
                .flatMap((relation) => {
                    const item = initial.items[compositeKey(relation.platform, relation.musicId)];
                    if (!item?.raw) return [];
                    try {
                        const station: unknown = JSON.parse(item.raw);
                        return isRadioStation(station) &&
                            station.platform === relation.platform &&
                            station.id === relation.musicId
                            ? [station]
                            : [];
                    } catch {
                        return [];
                    }
                });
            // 先原子保存两个来源的收藏与标记，再清理旧歌单；写盘失败时可重试。
            await asyncKV.setMany([
                [
                    'domesticRadioFavorites',
                    snapshotRadioStationList(
                        [...(Array.isArray(domestic) ? domestic : []), ...stations],
                        DOMESTIC_RADIO_PLATFORM,
                    ),
                ],
                [
                    'globalRadioFavorites',
                    snapshotRadioStationList(
                        [...(Array.isArray(global) ? global : []), ...stations],
                        RADIO_BROWSER_PLATFORM,
                    ),
                ],
                ['radioFavoritesMigrated', true],
            ]);
        }

        const data = await this.init();
        data.relations = data.relations.filter((relation) => !isLegacyRadioFavorite(relation));
        data.sheets = data.sheets.filter(({ id }) => id !== LEGACY_RADIO_FAVORITE_SHEET_ID);
        const retained = new Set(
            data.relations.map(({ platform, musicId }) => compositeKey(platform, musicId)),
        );
        for (const { platform, musicId } of relations) {
            const key = compositeKey(platform, musicId);
            if (!retained.has(key)) delete data.items[key];
        }
        this.save();
    }

    public onMusicSheetEvent(cb: SheetEventListener): () => void {
        this.listeners.add(cb);
        return () => {
            this.listeners.delete(cb);
        };
    }

    /** 监听用户可导出歌单的本地变更（用于 WebDAV 自动同步） */
    public onUserSheetsMutated(cb: () => void): () => void {
        this.mutationListeners.add(cb);
        return () => {
            this.mutationListeners.delete(cb);
        };
    }

    private notifyUserSheetsMutated(sheetId?: string): void {
        if (
            sheetId === PLAY_QUEUE_SHEET_ID ||
            sheetId === DOWNLOADED_SHEET_ID ||
            sheetId === LEGACY_RADIO_FAVORITE_SHEET_ID
        ) {
            return;
        }
        for (const listener of [...this.mutationListeners]) {
            try {
                listener();
            } catch (e) {
                console.error('[musicSheet] mutation listener error:', e);
            }
        }
    }

    private broadcast(event: IMusicSheetEvent): void {
        for (const listener of [...this.listeners]) {
            try {
                listener(event);
            } catch (e) {
                console.error('[musicSheet] listener error:', e);
            }
        }
    }

    /** 延迟清理不被任何歌单引用的歌曲（5s 防抖） */
    private scheduleOrphanCleanup(): void {
        if (this.orphanCleanupTimer) return;
        this.orphanCleanupTimer = setTimeout(() => {
            this.orphanCleanupTimer = null;
            if (!this.file.isLoaded()) return;
            void this.flushNow();
        }, 5000);
    }

    private async flushNow(): Promise<void> {
        const data = await this.init();
        const referenced = new Set<string>();
        for (const rel of data.relations) {
            referenced.add(compositeKey(rel.platform, rel.musicId));
        }
        for (const key of Object.keys(data.items)) {
            if (!referenced.has(key)) {
                delete data.items[key];
            }
        }
        this.save();
    }

    // ─── 数据转换 ───

    private toStoredItem(data: IMusicSheetData, item: IMusic.IMusicItem | IMusicItemSlim): void {
        const key = compositeKey(item.platform, String(item.id));
        const existing = data.items[key];
        const isSlim = !!(item as any)[INTERNAL_SLIM_KEY];
        let raw: string | null = existing?.raw ?? null;
        if (!isSlim) {
            try {
                raw = JSON.stringify(item);
            } catch {
                /* 序列化失败保留旧值 */
            }
        }
        data.items[key] = {
            platform: item.platform,
            id: String(item.id),
            title: item.title ?? '',
            artist: item.artist ?? '',
            album: item.album ?? '',
            duration: item.duration ?? null,
            // COALESCE(excluded.artwork, artwork)：新值为空时保留旧值
            artwork: item.artwork ?? existing?.artwork ?? null,
            raw,
        };
    }

    private toSlim(item: IStoredMusicItem): IMusicItemSlim {
        return {
            platform: item.platform,
            id: item.id,
            title: item.title,
            artist: item.artist,
            album: item.album,
            duration: item.duration,
            artwork: item.artwork,
            [INTERNAL_SLIM_KEY]: true,
        } as IMusicItemSlim;
    }

    private toSheetMeta(data: IMusicSheetData, sheet: IStoredSheet): ILocalSheetMeta {
        const relations = data.relations.filter(
            (r) => r.sheetId === sheet.id && !isLegacyRadioFavorite(r),
        );
        let latestArtwork: string | null = null;
        if (sheet.artwork == null) {
            let bestAddedAt = -Infinity;
            for (const rel of relations) {
                const item = data.items[compositeKey(rel.platform, rel.musicId)];
                if (item?.artwork && rel.addedAt > bestAddedAt) {
                    bestAddedAt = rel.addedAt;
                    latestArtwork = item.artwork;
                }
            }
        }
        const binding = data.bindings[sheet.id];
        return {
            id: sheet.id,
            title: sheet.title,
            artwork: sheet.artwork,
            description: sheet.description,
            type: sheet.type,
            folderPath: sheet.folderPath,
            sortOrder: sheet.sortOrder,
            createdAt: sheet.createdAt,
            updatedAt: sheet.updatedAt,
            worksNum: relations.length,
            latestArtwork,
            source: binding
                ? {
                      platform: binding.platform,
                      playlistId: binding.playlistId,
                      sourceVersion: binding.sourceVersion,
                      sourceTrackCount: binding.sourceTrackCount,
                      syncedAt: binding.syncedAt,
                  }
                : null,
        };
    }

    private slimListOf(data: IMusicSheetData, sheetId: string): IMusicItemSlim[] {
        return data.relations
            .filter((r) => r.sheetId === sheetId && !isLegacyRadioFavorite(r))
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map((r) => {
                const item = data.items[compositeKey(r.platform, r.musicId)];
                return item ? this.toSlim(item) : null;
            })
            .filter((v): v is IMusicItemSlim => v !== null);
    }

    // ─── 歌单 CRUD ───

    public async getAllSheets(): Promise<ILocalSheetMeta[]> {
        const data = await this.init();
        return data.sheets
            .filter((s) => s.type !== 'system' && s.id !== LEGACY_RADIO_FAVORITE_SHEET_ID)
            .map((s) => this.toSheetMeta(data, s))
            .sort((a, b) => a.sortOrder - b.sortOrder || b.createdAt - a.createdAt);
    }

    public async getSheetDetail(sheetId: string): Promise<ILocalSheetDetail | null> {
        if (sheetId === LEGACY_RADIO_FAVORITE_SHEET_ID) return null;
        const data = await this.init();
        const sheet = data.sheets.find((s) => s.id === sheetId);
        if (!sheet) return null;
        return {
            ...this.toSheetMeta(data, sheet),
            musicList: this.slimListOf(data, sheetId),
        };
    }

    public async createSheet(params: ICreateSheetParams): Promise<ILocalSheetMeta> {
        const data = await this.init();
        const now = Date.now();
        const sheet: IStoredSheet = {
            id: nanoid(),
            title: params.title,
            artwork: params.artwork ?? null,
            description: params.description ?? null,
            type: params.type ?? 'user',
            folderPath: params.folderPath ?? null,
            sortOrder: 0,
            createdAt: now,
            updatedAt: now,
        };
        data.sheets.push(sheet);
        this.save();
        this.broadcast({ origin: 'user' });
        this.notifyUserSheetsMutated();
        return { ...sheet, worksNum: 0, latestArtwork: null, source: null };
    }

    /**
     * 从公开目录创建歌单，并在同一次落盘里写入来源绑定。
     *
     * 只有目录读取和调用方校验都成功后才会走到这里；任何异常都不会留下
     * 空歌单或半截绑定。
     */
    public async createSheetFromSource(
        params: ICreateSheetFromSourceParams,
    ): Promise<ILocalSheetMeta> {
        const data = await this.init();
        const now = Date.now();
        const sheet: IStoredSheet = {
            id: nanoid(),
            title: params.title,
            artwork: params.artwork ?? null,
            description: params.description ?? null,
            type: 'user',
            folderPath: null,
            sortOrder: 0,
            createdAt: now,
            updatedAt: now,
        };
        data.sheets.push(sheet);

        const items = params.musicItems
            .filter((item) => item && item.platform && item.id != null && !isRadioMedia(item))
            .slice(0, MAX_MUSIC_PER_SHEET);
        this.appendSheetRelationsAtEnd(data, sheet.id, items);

        data.bindings[sheet.id] = {
            platform: 'wy',
            playlistId: String(params.binding.playlistId),
            sourceVersion: params.binding.sourceVersion ?? null,
            sourceTrackCount: params.binding.sourceTrackCount ?? null,
            syncedTrackIds: mergeSyncedTrackIds([], params.binding.syncedTrackIds),
            syncedAt: params.binding.syncedAt || now,
        };

        this.save();
        this.broadcast({ origin: 'user', sheetId: sheet.id });
        this.notifyUserSheetsMutated(sheet.id);
        return this.toSheetMeta(data, sheet);
    }

    /** 读取完整的来源绑定（包含大数组，仅在需要预览更新时调用）。 */
    public async getSheetSourceBinding(sheetId: string): Promise<ISheetSourceBinding | null> {
        const data = await this.init();
        const binding = data.bindings[sheetId];
        if (!binding) return null;
        return {
            ...binding,
            syncedTrackIds: [...binding.syncedTrackIds],
        };
    }

    public async deleteSheet(sheetId: string): Promise<void> {
        if (sheetId === DEFAULT_FAVORITE_SHEET_ID) {
            throw new Error('无法删除默认收藏歌单');
        }
        if (
            sheetId === PLAY_QUEUE_SHEET_ID ||
            sheetId === DOWNLOADED_SHEET_ID ||
            sheetId === LEGACY_RADIO_FAVORITE_SHEET_ID
        ) {
            throw new Error('无法删除系统歌单');
        }
        const data = await this.init();
        data.relations = data.relations.filter((r) => r.sheetId !== sheetId);
        data.sheets = data.sheets.filter((s) => s.id !== sheetId);
        delete data.bindings[sheetId];
        this.scheduleOrphanCleanup();
        this.save();
        this.broadcast({ origin: 'user' });
        this.notifyUserSheetsMutated();
    }

    public async updateSheet(params: IUpdateSheetParams): Promise<void> {
        const data = await this.init();
        const sheet = data.sheets.find((s) => s.id === params.id);
        if (!sheet) return;
        if (sheet.type === 'system') throw new Error('无法修改系统歌单');
        // 未提供字段或显式传 null 时，保留现有字段值
        sheet.title = params.title ?? sheet.title;
        sheet.artwork = params.artwork ?? sheet.artwork;
        sheet.description = params.description ?? sheet.description;
        sheet.sortOrder = params.sortOrder ?? sheet.sortOrder;
        sheet.updatedAt = Date.now();
        this.save();
        this.broadcast({ origin: 'user' });
        this.notifyUserSheetsMutated();
    }

    public async clearSheet(sheetId: string): Promise<void> {
        const data = await this.init();
        data.relations = data.relations.filter(
            (r) => r.sheetId !== sheetId || isLegacyRadioFavorite(r),
        );
        this.scheduleOrphanCleanup();
        this.save();
        this.broadcast({ origin: 'user', sheetId });
        this.notifyUserSheetsMutated(sheetId);
    }

    // ─── 歌曲操作 ───

    public async addMusic(
        sheetId: string,
        musicItems: Array<IMusic.IMusicItem | IMusicItemSlim>,
    ): Promise<{ added: number; truncated: number }> {
        if (sheetId === LEGACY_RADIO_FAVORITE_SHEET_ID) return { added: 0, truncated: 0 };
        const songs = musicItems.filter((item) => !isRadioMedia(item));
        if (!songs.length) return { added: 0, truncated: 0 };
        const data = await this.init();
        const currentCount = data.relations.reduce(
            (acc, r) => acc + (r.sheetId === sheetId && !isLegacyRadioFavorite(r) ? 1 : 0),
            0,
        );
        const remaining = MAX_MUSIC_PER_SHEET - currentCount;
        if (remaining <= 0) {
            throw new Error(`歌单歌曲数量已达上限（${MAX_MUSIC_PER_SHEET}）`);
        }
        const toAdd = songs.slice(0, remaining);

        const relSet = new Set(
            data.relations.map((r) => relKeyOf(r.sheetId, r.platform, r.musicId)),
        );
        // MIN(sort_order) COALESCE 0
        let minOrder = 0;
        let hasRel = false;
        for (const r of data.relations) {
            if (r.sheetId === sheetId && (!hasRel || r.sortOrder < minOrder)) {
                minOrder = r.sortOrder;
                hasRel = true;
            }
        }
        const startOrder = minOrder - toAdd.length;
        const now = Date.now();

        for (let i = 0; i < toAdd.length; i++) {
            const item = toAdd[i];
            this.toStoredItem(data, item);
            const key = relKeyOf(sheetId, item.platform, String(item.id));
            if (!relSet.has(key)) {
                relSet.add(key);
                data.relations.push({
                    sheetId,
                    platform: item.platform,
                    musicId: String(item.id),
                    sortOrder: startOrder + i,
                    addedAt: now,
                });
            }
        }

        this.save();
        this.broadcast({ origin: 'user', sheetId });
        this.notifyUserSheetsMutated(sheetId);
        return { added: toAdd.length, truncated: songs.length - toAdd.length };
    }

    /**
     * 「查看更新」确认后的唯一写入入口：只追加，不改动、不删除、不重排现有条目。
     */
    public async appendMusicFromSource(
        params: IAppendMusicFromSourceParams,
    ): Promise<IAppendMusicFromSourceResult> {
        const data = await this.init();
        const sheet = data.sheets.find((item) => item.id === params.sheetId);
        if (!sheet) throw new Error('歌单不存在或已被删除');
        if (sheet.type === 'system') throw new Error('无法修改系统歌单');

        const current = data.bindings[params.sheetId];
        if (!current || current.platform !== 'wy') {
            throw new Error('歌单来源绑定不存在');
        }
        if (current.playlistId !== params.binding.playlistId) {
            throw new Error('歌单来源绑定已变化');
        }
        if (params.expectedBinding) {
            const syncedIdsChanged =
                JSON.stringify(current.syncedTrackIds) !==
                JSON.stringify(params.expectedBinding.syncedTrackIds);
            if (current.playlistId !== params.expectedBinding.playlistId || syncedIdsChanged) {
                throw new Error('歌单来源状态已变化');
            }
        }

        const songs = params.musicItems.filter(
            (item) => item && item.platform && item.id != null && !isRadioMedia(item),
        );
        const currentCount = data.relations.reduce(
            (count, relation) =>
                count +
                (relation.sheetId === params.sheetId && !isLegacyRadioFavorite(relation) ? 1 : 0),
            0,
        );
        if (currentCount + songs.length > MAX_MUSIC_PER_SHEET) {
            throw new Error(`歌单剩余空间不足（最多 ${MAX_MUSIC_PER_SHEET} 首）`);
        }

        const result = this.appendSheetRelationsAtEnd(data, params.sheetId, songs);
        const nextBinding: ISheetSourceBinding = {
            ...current,
            sourceVersion: params.binding.sourceVersion ?? current.sourceVersion,
            sourceTrackCount: params.binding.sourceTrackCount ?? current.sourceTrackCount,
            syncedTrackIds: mergeSyncedTrackIds(
                current.syncedTrackIds,
                params.binding.syncedTrackIds,
            ),
            syncedAt: params.binding.syncedAt || Date.now(),
        };
        data.bindings[params.sheetId] = nextBinding;

        this.save();
        this.broadcast({ origin: 'user', sheetId: params.sheetId });
        this.notifyUserSheetsMutated(params.sheetId);
        return {
            added: result.added,
            skipped: result.skipped,
            source: {
                platform: nextBinding.platform,
                playlistId: nextBinding.playlistId,
                sourceVersion: nextBinding.sourceVersion,
                sourceTrackCount: nextBinding.sourceTrackCount,
                syncedAt: nextBinding.syncedAt,
            },
        };
    }

    public async removeMusic(sheetId: string, musicBases: IMedia.IMediaBase[]): Promise<void> {
        const data = await this.init();
        const kill = new Set(musicBases.map((b) => relKeyOf('', b.platform, String(b.id))));
        data.relations = data.relations.filter(
            (r) =>
                isLegacyRadioFavorite(r) ||
                !(r.sheetId === sheetId && kill.has(relKeyOf('', r.platform, r.musicId))),
        );
        this.scheduleOrphanCleanup();
        this.save();
        this.broadcast({ origin: 'user', sheetId });
        this.notifyUserSheetsMutated(sheetId);
    }

    public async removeFromAllSheets(musicBases: IMedia.IMediaBase[]): Promise<void> {
        const data = await this.init();
        const kill = new Set(musicBases.map((b) => relKeyOf('', b.platform, String(b.id))));
        data.relations = data.relations.filter(
            (r) =>
                r.sheetId === PLAY_QUEUE_SHEET_ID ||
                isLegacyRadioFavorite(r) ||
                !kill.has(relKeyOf('', r.platform, r.musicId)),
        );
        this.scheduleOrphanCleanup();
        this.save();
        this.broadcast({ origin: 'user' });
        this.notifyUserSheetsMutated();
    }

    public async updateMusicOrder(
        sheetId: string,
        orderedKeys: IMedia.IMediaBase[],
    ): Promise<void> {
        const data = await this.init();
        const orderIndex = new Map<string, number>();
        for (let i = 0; i < orderedKeys.length; i++) {
            orderIndex.set(relKeyOf('', orderedKeys[i].platform, String(orderedKeys[i].id)), i);
        }
        for (const rel of data.relations) {
            if (rel.sheetId !== sheetId) continue;
            const idx = orderIndex.get(relKeyOf('', rel.platform, rel.musicId));
            if (idx !== undefined) rel.sortOrder = idx;
        }
        this.save();
        this.notifyUserSheetsMutated(sheetId);
    }

    public async getRawMusicItem(platform: string, id: string): Promise<IMusic.IMusicItem | null> {
        const data = await this.init();
        const item = data.items[compositeKey(platform, String(id))];
        if (!item?.raw) return null;
        try {
            return JSON.parse(item.raw);
        } catch {
            return null;
        }
    }

    public async getRawMusicItems(keys: IMedia.IMediaBase[]): Promise<IMusic.IMusicItem[]> {
        const data = await this.init();
        const results: IMusic.IMusicItem[] = [];
        for (const key of keys) {
            const item = data.items[compositeKey(key.platform, String(key.id))];
            if (item?.raw) {
                try {
                    results.push(JSON.parse(item.raw));
                } catch {
                    /* 跳过损坏数据 */
                }
            }
        }
        return results;
    }

    /**
     * 本地标签重读后，把最新展示字段回写到歌单/队列里的旧 raw 快照与 slim 缓存。
     * raw 明确指向另一首文件时跳过，避免误改同 id 的在线歌曲；
     * 下载歌曲（保留原始 platform/id）即使 raw 里没有 localPath，也按键更新展示字段。
     */
    public async syncLocalMusicMetadata(rows: ILocalMetadataUpdate[]): Promise<number> {
        if (rows.length === 0) return 0;
        const data = await this.init();
        let changed = 0;

        for (const row of rows) {
            const stored = data.items[compositeKey(row.platform, String(row.id))];
            if (!stored) continue;
            let raw: IMusic.IMusicItem | null = null;
            if (stored.raw) {
                try {
                    raw = JSON.parse(stored.raw);
                } catch {
                    /* raw 损坏时只更新 slim 展示字段 */
                }
                if (raw?.localPath && pathKey(raw.localPath) !== pathKey(row.filePath)) continue;
            }

            const nextDuration = row.duration ?? raw?.duration ?? stored.duration;
            const nextArtwork = row.artwork ?? raw?.artwork ?? stored.artwork;
            const rawChanged =
                !!raw &&
                (raw.title !== row.title ||
                    raw.artist !== row.artist ||
                    raw.album !== row.album ||
                    raw.duration !== nextDuration ||
                    (nextArtwork !== undefined && raw.artwork !== nextArtwork) ||
                    raw.albumArtist !== row.albumArtist ||
                    raw.year !== row.year ||
                    raw.track !== row.track ||
                    raw.disc !== row.disc ||
                    raw.genre !== row.genre ||
                    raw.localPath !== row.filePath);
            const slimChanged =
                stored.title !== row.title ||
                stored.artist !== row.artist ||
                stored.album !== row.album ||
                stored.duration !== nextDuration ||
                (nextArtwork !== undefined && stored.artwork !== nextArtwork);
            if (!rawChanged && !slimChanged) continue;

            if (raw) {
                const nextRaw = {
                    ...raw,
                    title: row.title,
                    artist: row.artist,
                    album: row.album,
                    duration: nextDuration,
                    localPath: row.filePath,
                } as IMusic.IMusicItem & Record<string, unknown>;
                for (const field of ['albumArtist', 'year', 'track', 'disc', 'genre'] as const) {
                    if (row[field] !== undefined) {
                        nextRaw[field] = row[field];
                    }
                }
                if (row.artwork !== undefined && row.artwork !== null) {
                    nextRaw.artwork = row.artwork;
                }
                try {
                    stored.raw = JSON.stringify(nextRaw);
                } catch {
                    continue;
                }
            }
            stored.title = row.title;
            stored.artist = row.artist;
            stored.album = row.album;
            stored.duration = nextDuration ?? null;
            if (nextArtwork !== undefined && nextArtwork !== null) {
                stored.artwork = nextArtwork;
            }
            changed += 1;
        }

        if (changed > 0) {
            this.save();
            this.broadcast({ origin: 'internal' });
        }
        return changed;
    }

    // ─── 星标远程歌单 ───

    public async getStarredSheets(): Promise<IStarredSheetItem[]> {
        const data = await this.init();
        return [...data.starred].sort(
            (a, b) => a.sortOrder - b.sortOrder || b.starredAt - a.starredAt,
        );
    }

    public async starSheet(sheet: IMusic.IMusicSheetItem): Promise<void> {
        const data = await this.init();
        const id = String(sheet.id);
        const entry: IStoredStarred = {
            platform: sheet.platform,
            id,
            title: sheet.title ?? null,
            artwork: sheet.artwork ?? null,
            raw: JSON.stringify(sheet),
            sortOrder: 0,
            starredAt: Date.now(),
        };
        const idx = data.starred.findIndex(
            (s) => s.platform === entry.platform && s.id === entry.id,
        );
        if (idx >= 0) {
            data.starred[idx] = entry;
        } else {
            data.starred.push(entry);
        }
        this.save();
    }

    public async unstarSheet(platform: string, id: string): Promise<void> {
        const data = await this.init();
        data.starred = data.starred.filter(
            (s) => !(s.platform === platform && s.id === String(id)),
        );
        this.save();
    }

    public async setStarredOrder(orderedKeys: IMedia.IMediaBase[]): Promise<void> {
        const data = await this.init();
        const orderIndex = new Map<string, number>();
        for (let i = 0; i < orderedKeys.length; i++) {
            orderIndex.set(relKeyOf('', orderedKeys[i].platform, String(orderedKeys[i].id)), i);
        }
        for (const entry of data.starred) {
            const idx = orderIndex.get(relKeyOf('', entry.platform, entry.id));
            if (idx !== undefined) entry.sortOrder = idx;
        }
        this.save();
    }

    // ─── 播放队列 ───

    public async playQueueGetAll(): Promise<IMusicItemSlim[]> {
        const data = await this.init();
        return this.slimListOf(data, PLAY_QUEUE_SHEET_ID);
    }

    public async playQueueSet(items: IMusic.IMusicItem[], fromSheetId?: string): Promise<void> {
        const data = await this.init();
        data.relations = data.relations.filter((r) => r.sheetId !== PLAY_QUEUE_SHEET_ID);
        const now = Date.now();

        if (fromSheetId) {
            // 性能优化：直接从源歌单复制 relation（保留 sortOrder）
            const source = data.relations
                .filter((r) => r.sheetId === fromSheetId)
                .sort((a, b) => a.sortOrder - b.sortOrder);
            for (const rel of source) {
                data.relations.push({
                    sheetId: PLAY_QUEUE_SHEET_ID,
                    platform: rel.platform,
                    musicId: rel.musicId,
                    sortOrder: rel.sortOrder,
                    addedAt: now,
                });
            }
        } else {
            const toAdd = items.slice(0, MAX_QUEUE_SIZE);
            for (let i = 0; i < toAdd.length; i++) {
                const item = toAdd[i];
                this.toStoredItem(data, item);
                data.relations.push({
                    sheetId: PLAY_QUEUE_SHEET_ID,
                    platform: item.platform,
                    musicId: String(item.id),
                    sortOrder: i,
                    addedAt: now,
                });
            }
        }

        this.scheduleOrphanCleanup();
        this.save();
    }

    public async playQueueAdd(items: IMusic.IMusicItem[], afterIndex: number): Promise<void> {
        const data = await this.init();
        const kill = new Set(items.map((it) => relKeyOf('', it.platform, String(it.id))));

        // 1. 去重：移除队列中已存在的同名歌曲
        data.relations = data.relations.filter(
            (r) =>
                !(
                    r.sheetId === PLAY_QUEUE_SHEET_ID &&
                    kill.has(relKeyOf('', r.platform, r.musicId))
                ),
        );

        // 2. 在去重后的有序队列中定位插入点（对齐 SQL：pivot 及之后后移）
        const queue = data.relations
            .filter((r) => r.sheetId === PLAY_QUEUE_SHEET_ID)
            .sort((a, b) => a.sortOrder - b.sortOrder);
        const insertAt = Math.max(0, Math.min(afterIndex, queue.length));

        const now = Date.now();
        const newRels: IStoredRelation[] = [];
        for (const item of items) {
            this.toStoredItem(data, item);
            newRels.push({
                sheetId: PLAY_QUEUE_SHEET_ID,
                platform: item.platform,
                musicId: String(item.id),
                sortOrder: 0,
                addedAt: now,
            });
        }
        queue.splice(insertAt, 0, ...newRels);
        queue.forEach((rel, i) => {
            rel.sortOrder = i;
        });

        // 3. 合并回 relations（其他歌单数据不动）
        data.relations = [
            ...data.relations.filter((r) => r.sheetId !== PLAY_QUEUE_SHEET_ID),
            ...queue,
        ];
        this.save();
    }

    public async playQueueRemove(musicBases: IMedia.IMediaBase[]): Promise<void> {
        const data = await this.init();
        const kill = new Set(musicBases.map((b) => relKeyOf('', b.platform, String(b.id))));
        data.relations = data.relations.filter(
            (r) =>
                !(
                    r.sheetId === PLAY_QUEUE_SHEET_ID &&
                    kill.has(relKeyOf('', r.platform, r.musicId))
                ),
        );
        this.scheduleOrphanCleanup();
        this.save();
    }

    public async playQueueClear(): Promise<void> {
        const data = await this.init();
        data.relations = data.relations.filter((r) => r.sheetId !== PLAY_QUEUE_SHEET_ID);
        this.scheduleOrphanCleanup();
        this.save();
    }

    // ─── 内部 API（供 downloadStore / backupStore 消费，不对外暴露） ───

    /** 下载完成 → upsert 到 __downloaded__（internal 事件） */
    public async addMusicToDownloaded(item: IMusic.IMusicItem): Promise<void> {
        const data = await this.init();
        const key = relKeyOf(DOWNLOADED_SHEET_ID, item.platform, String(item.id));
        const exists = data.relations.some(
            (r) => relKeyOf(r.sheetId, r.platform, r.musicId) === key,
        );
        this.toStoredItem(data, item);
        if (!exists) {
            let minOrder = 0;
            let hasRel = false;
            for (const r of data.relations) {
                if (r.sheetId === DOWNLOADED_SHEET_ID && (!hasRel || r.sortOrder < minOrder)) {
                    minOrder = r.sortOrder;
                    hasRel = true;
                }
            }
            data.relations.push({
                sheetId: DOWNLOADED_SHEET_ID,
                platform: item.platform,
                musicId: String(item.id),
                sortOrder: minOrder - 1,
                addedAt: Date.now(),
            });
        }
        this.save();
        this.broadcast({ origin: 'internal', sheetId: DOWNLOADED_SHEET_ID });
    }

    /** 删除下载 → 从 __downloaded__ 移除（internal 事件） */
    public async removeFromDownloaded(platform: string, musicId: string): Promise<void> {
        const data = await this.init();
        const key = relKeyOf(DOWNLOADED_SHEET_ID, platform, String(musicId));
        data.relations = data.relations.filter(
            (r) => relKeyOf(r.sheetId, r.platform, r.musicId) !== key,
        );
        this.scheduleOrphanCleanup();
        this.save();
        this.broadcast({ origin: 'internal', sheetId: DOWNLOADED_SHEET_ID });
    }

    /** 所有可导出的歌曲歌单；电台收藏不参与备份与同步。 */
    public async getExportableSheets(): Promise<Array<{ id: string; title: string }>> {
        const data = await this.init();
        return data.sheets
            .filter((s) => s.type !== 'system' && s.id !== LEGACY_RADIO_FAVORITE_SHEET_ID)
            .map((s) => ({ id: s.id, title: s.title }));
    }

    /** 歌单内全量 raw 数据（导出用，跳过无 raw 的条目） */
    public async getSheetMusicRaw(sheetId: string): Promise<IMusic.IMusicItem[]> {
        if (sheetId === LEGACY_RADIO_FAVORITE_SHEET_ID) return [];
        const data = await this.init();
        const results: IMusic.IMusicItem[] = [];
        const relations = data.relations
            .filter((r) => r.sheetId === sheetId && !isRadioPlatform(r.platform))
            .sort((a, b) => a.sortOrder - b.sortOrder);
        for (const rel of relations) {
            const item = data.items[compositeKey(rel.platform, rel.musicId)];
            if (item?.raw) {
                try {
                    const song = JSON.parse(item.raw) as IMusic.IMusicItem;
                    if (song && !isRadioMedia(song)) results.push(song);
                } catch {
                    /* 跳过损坏数据 */
                }
            }
        }
        return results;
    }

    private resetExportableSheets(data: IMusicSheetData): void {
        const userSheets = data.sheets.filter(
            (s) =>
                s.type !== 'system' &&
                s.id !== DEFAULT_FAVORITE_SHEET_ID &&
                s.id !== LEGACY_RADIO_FAVORITE_SHEET_ID,
        );
        const killedIds = new Set(userSheets.map((s) => s.id));
        data.relations = data.relations.filter(
            (relation) =>
                isLegacyRadioFavorite(relation) ||
                (!killedIds.has(relation.sheetId) &&
                    relation.sheetId !== DEFAULT_FAVORITE_SHEET_ID),
        );
        data.sheets = data.sheets.filter((s) => !killedIds.has(s.id));
        for (const sheetId of killedIds) {
            delete data.bindings[sheetId];
        }
    }

    private resolveImportSheetId(
        data: IMusicSheetData,
        sheet: IBackupSheet,
        preserveId: boolean,
        sortOrder: number,
    ): string {
        if (sheet.id === DEFAULT_FAVORITE_SHEET_ID) return DEFAULT_FAVORITE_SHEET_ID;

        const reserved = new Set([
            DEFAULT_FAVORITE_SHEET_ID,
            PLAY_QUEUE_SHEET_ID,
            DOWNLOADED_SHEET_ID,
            LEGACY_RADIO_FAVORITE_SHEET_ID,
        ]);
        const existingIds = new Set(data.sheets.map((s) => s.id));
        const targetSheetId =
            preserveId && sheet.id && !reserved.has(sheet.id) && !existingIds.has(sheet.id)
                ? sheet.id
                : nanoid();
        const now = Date.now();
        data.sheets.push({
            id: targetSheetId,
            title: sheet.title,
            artwork: null,
            description: null,
            type: 'user',
            folderPath: null,
            sortOrder,
            createdAt: now,
            updatedAt: now,
        });
        return targetSheetId;
    }

    /**
     * 严格追加到歌单末尾：保留现有关系与 sortOrder，只跳过已存在的 platform+id。
     */
    private appendSheetRelationsAtEnd(
        data: IMusicSheetData,
        targetSheetId: string,
        musicList: IMusic.IMusicItem[],
    ): { added: number; skipped: number } {
        const relSet = new Set(
            data.relations.map((relation) =>
                relKeyOf(relation.sheetId, relation.platform, relation.musicId),
            ),
        );
        let maxOrder = -1;
        for (const relation of data.relations) {
            if (relation.sheetId === targetSheetId && relation.sortOrder > maxOrder) {
                maxOrder = relation.sortOrder;
            }
        }

        let nextOrder = maxOrder + 1;
        let added = 0;
        let skipped = 0;
        const now = Date.now();
        for (const item of musicList) {
            const key = relKeyOf(targetSheetId, item.platform, String(item.id));
            if (relSet.has(key)) {
                skipped += 1;
                continue;
            }
            this.toStoredItem(data, item);
            data.relations.push({
                sheetId: targetSheetId,
                platform: item.platform,
                musicId: String(item.id),
                sortOrder: nextOrder,
                addedAt: now,
            });
            relSet.add(key);
            nextOrder += 1;
            added += 1;
        }
        return { added, skipped };
    }

    private appendSheetRelations(
        data: IMusicSheetData,
        targetSheetId: string,
        musicList: IMusic.IMusicItem[],
    ): number {
        let maxOrder = 0;
        for (const rel of data.relations) {
            if (rel.sheetId === targetSheetId && rel.sortOrder > maxOrder) {
                maxOrder = rel.sortOrder;
            }
        }
        const relSet = new Set(
            data.relations.map((r) => relKeyOf(r.sheetId, r.platform, r.musicId)),
        );
        const now = Date.now();
        for (const item of musicList) {
            this.toStoredItem(data, item);
            const key = relKeyOf(targetSheetId, item.platform, String(item.id));
            if (!relSet.has(key)) {
                relSet.add(key);
                maxOrder += 1;
                data.relations.push({
                    sheetId: targetSheetId,
                    platform: item.platform,
                    musicId: String(item.id),
                    sortOrder: maxOrder,
                    addedAt: now,
                });
            }
        }
        return musicList.length;
    }

    /** 导入歌单，支持覆盖或追加 */
    public async importSheets(
        sheets: IBackupSheet[],
        mode: RestoreMode,
        onProgress?: (current: number, total: number, sheetTitle: string) => void,
    ): Promise<{ sheetsCount: number; songsCount: number }> {
        return this.commitImportedSheets(sheets, mode === 'overwrite', false, onProgress);
    }

    /** 应用远程同步后的完整歌单快照（保留歌单 ID 与排序，不触发回声上传） */
    public async applySyncedSheets(
        sheets: IBackupSheet[],
    ): Promise<{ sheetsCount: number; songsCount: number }> {
        return this.commitImportedSheets(sheets, true, true);
    }

    private async commitImportedSheets(
        sheets: IBackupSheet[],
        overwrite: boolean,
        preserveOrder: boolean,
        onProgress?: (current: number, total: number, sheetTitle: string) => void,
    ): Promise<{ sheetsCount: number; songsCount: number }> {
        const eligible = withoutRadioInBackup(sheets);
        if (!eligible.length && sheets.length) return { sheetsCount: 0, songsCount: 0 };

        // 准备快照期间排队其它歌单操作，避免半成品被读到，或旧防抖写覆盖恢复结果。
        const run = (this.pendingImport ?? Promise.resolve()).then(async () => {
            const current = await this.loadData();
            // 导入只增删集合、替换行，不会就地修改已有行。
            const next: IMusicSheetData = {
                ...current,
                sheets: [...current.sheets],
                relations: [...current.relations],
                items: { ...current.items },
                bindings: { ...current.bindings },
            };
            if (overwrite) this.resetExportableSheets(next);

            let songsCount = 0;
            for (const [index, sheet] of eligible.entries()) {
                if (onProgress) {
                    onProgress(index + 1, eligible.length, sheet.title);
                    await new Promise((resolve) => setTimeout(resolve, 0));
                }
                const id = this.resolveImportSheetId(
                    next,
                    sheet,
                    overwrite,
                    preserveOrder ? index : 0,
                );
                songsCount += this.appendSheetRelations(next, id, sheet.musicList);
            }

            await this.file.replaceData(next);
            this.scheduleOrphanCleanup();
            this.broadcast({ origin: 'internal' });
            return { sheetsCount: eligible.length, songsCount };
        });
        const barrier = run.then(
            () => {},
            () => {},
        );
        this.pendingImport = barrier;
        try {
            return await run;
        } finally {
            if (this.pendingImport === barrier) this.pendingImport = null;
        }
    }

    /** 供 lyricAdapter 等外部模块复用的 provider（与 IMod.getRawMusicItem 等价） */
    public getMusicItemProvider() {
        return {
            getRawMusicItem: (platform: string, id: string) => this.getRawMusicItem(platform, id),
        };
    }
}

export const musicSheetStore = new MusicSheetStore();
