/**
 * data 层：backup 的 Tauri/JS 实现
 *
 * - 文件备份/恢复：直接读写 JSON（IBackupData v1，兼容旧版无 version 格式）
 * - WebDAV 备份/恢复/测试/自动同步：Rust webdav_* 命令（basic auth + MKCOL/PUT/GET/PROPFIND）
 * - 进度与同步状态事件：本地监听器广播
 */
import { WEBDAV_BACKUP_PATH, WEBDAV_SYNC_META_STORAGE_KEY } from '@infra/backup/common/constant';
import { parseBackupData, type IParsedBackup } from '@infra/backup/common/restoreValidation';
import { CONTEXT_BRIDGE_KEY as APP_CONFIG_KEY } from '@infra/appConfig/common/constant';
import { DEFAULT_FAVORITE_SHEET_ID } from '@infra/musicSheet/common/constant';
import { withoutRadioInBackup } from '@infra/musicSheet/common/backupSheets';
import { compositeKey } from '@common/mediaKey';
import type {
    IBackupData,
    IBackupProgress,
    IBackupResult,
    IBackupSheet,
    IWebDavSyncResult,
    IWebDavSyncStatus,
    RestoreMode,
    WebDavSyncDirection,
} from '@appTypes/infra/backup';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import { musicSheetStore } from './musicSheetStore';
import { readTextFile, writeTextFile } from './tauriFs';
import { tauriInvoke } from '../../ipc';

type BackupProgressListener = (progress: IBackupProgress) => void;
type SyncStatusListener = (status: IWebDavSyncStatus) => void;

const AUTO_SYNC_DEBOUNCE_MS = 3000;
const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;

interface IStoredSyncMeta {
    serverKey: string;
    lastSyncHash: string | null;
    lastSyncAt: number | null;
    lastDirection?: WebDavSyncDirection;
}

/** 双路 FNV-1a 哈希（用于检测歌单内容及 WebDAV 服务器配置变更） */
function hashText(raw: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= ch;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}${raw.length.toString(16)}`;
}

/** 计算歌单集合的规范化内容哈希（忽略时间戳等非内容字段） */
function computeSheetsHash(sheets: IBackupSheet[]): string {
    const canonical = sheets.map((sheet) => ({
        id: sheet.id,
        title: sheet.title,
        keys: (sheet.musicList ?? []).map((item) => compositeKey(item.platform, String(item.id))),
    }));
    return hashText(JSON.stringify(canonical));
}

/** 合并本地与远程歌单：保留双方歌单及歌曲并去重 */
function mergeBackupSheets(
    localSheets: IBackupSheet[],
    remoteSheets: IBackupSheet[],
): IBackupSheet[] {
    const merged: IBackupSheet[] = [];
    const usedRemoteIndexes = new Set<number>();

    const findMatchingRemoteIndex = (localSheet: IBackupSheet): number => {
        const byId = remoteSheets.findIndex(
            (remote, idx) => !usedRemoteIndexes.has(idx) && remote.id === localSheet.id,
        );
        if (byId >= 0) return byId;

        // 默认收藏仅按固定 ID 匹配；普通用户歌单兜底按同名匹配。
        if (localSheet.id === DEFAULT_FAVORITE_SHEET_ID) return -1;
        return remoteSheets.findIndex(
            (remote, idx) =>
                !usedRemoteIndexes.has(idx) &&
                remote.id !== DEFAULT_FAVORITE_SHEET_ID &&
                remote.title === localSheet.title,
        );
    };

    const mergeSongs = (
        primary: IMusic.IMusicItem[],
        secondary: IMusic.IMusicItem[],
    ): IMusic.IMusicItem[] => {
        const seen = new Set<string>();
        const result: IMusic.IMusicItem[] = [];
        for (const item of [...primary, ...secondary]) {
            const key = compositeKey(item.platform, String(item.id));
            if (seen.has(key)) continue;
            seen.add(key);
            result.push(item);
        }
        return result;
    };

    for (const localSheet of localSheets) {
        const remoteIdx = findMatchingRemoteIndex(localSheet);
        if (remoteIdx >= 0) {
            usedRemoteIndexes.add(remoteIdx);
            const remoteSheet = remoteSheets[remoteIdx];
            merged.push({
                id: localSheet.id,
                title: localSheet.title,
                musicList: mergeSongs(localSheet.musicList ?? [], remoteSheet.musicList ?? []),
            });
        } else {
            merged.push({
                id: localSheet.id,
                title: localSheet.title,
                musicList: [...(localSheet.musicList ?? [])],
            });
        }
    }

    remoteSheets.forEach((remoteSheet, idx) => {
        if (usedRemoteIndexes.has(idx)) return;
        merged.push({
            id: remoteSheet.id,
            title: remoteSheet.title,
            musicList: [...(remoteSheet.musicList ?? [])],
        });
    });

    return merged;
}

function readSyncMeta(): IStoredSyncMeta | null {
    try {
        const raw = localStorage.getItem(WEBDAV_SYNC_META_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as IStoredSyncMeta;
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
    } catch {
        return null;
    }
}

function writeSyncMeta(meta: IStoredSyncMeta): void {
    try {
        localStorage.setItem(WEBDAV_SYNC_META_STORAGE_KEY, JSON.stringify(meta));
    } catch {
        /* localStorage 不可用时忽略 */
    }
}

class BackupStore {
    private config: IAppConfig = {};
    private progressListeners = new Set<BackupProgressListener>();
    private syncStatusListeners = new Set<SyncStatusListener>();
    private syncStatus: IWebDavSyncStatus;
    private autoSyncInitialized = false;
    private autoSyncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    private autoSyncIntervalTimer: ReturnType<typeof setInterval> | null = null;
    private activeSyncPromise: Promise<IWebDavSyncResult> | null = null;
    private pendingResync = false;

    constructor() {
        const meta = readSyncMeta();
        this.syncStatus = {
            phase: 'idle',
            lastSyncAt: meta?.lastSyncAt ?? null,
            lastDirection: meta?.lastDirection,
        };
    }

    public onProgress(cb: BackupProgressListener): () => void {
        this.progressListeners.add(cb);
        return () => {
            this.progressListeners.delete(cb);
        };
    }

    public onSyncStatus(cb: SyncStatusListener): () => void {
        this.syncStatusListeners.add(cb);
        return () => {
            this.syncStatusListeners.delete(cb);
        };
    }

    public getSyncStatus(): IWebDavSyncStatus {
        return { ...this.syncStatus };
    }

    /** 初始化自动同步监听与启动同步（非阻塞） */
    public async initAutoSync(): Promise<void> {
        if (!this.autoSyncInitialized) {
            this.autoSyncInitialized = true;
            await this.refreshConfig();

            const appConfigMod = (window as any)[APP_CONFIG_KEY];
            appConfigMod?.onConfigUpdate?.((patch: IAppConfig) => {
                this.config = { ...this.config, ...patch };
                if (patch['backup.webdav.autoSync'] === false) {
                    this.clearDebounceTimer();
                }
            });

            musicSheetStore.onUserSheetsMutated(() => {
                this.handleLocalSheetsMutated();
            });

            document.addEventListener('visibilitychange', () => {
                if (document.hidden && this.autoSyncDebounceTimer) {
                    this.clearDebounceTimer();
                    void this.syncWebDAV();
                }
            });

            if (this.autoSyncIntervalTimer) {
                clearInterval(this.autoSyncIntervalTimer);
            }
            this.autoSyncIntervalTimer = setInterval(() => {
                if (
                    this.config['backup.webdav.autoSync'] &&
                    document.visibilityState === 'visible' &&
                    !this.activeSyncPromise &&
                    this.hasWebDavCredentials()
                ) {
                    void this.syncWebDAV();
                }
            }, AUTO_SYNC_INTERVAL_MS);
        }

        if (this.config['backup.webdav.autoSync'] && this.hasWebDavCredentials()) {
            await this.syncWebDAV();
        }
    }

    /** 与 WebDAV 远程执行双向智能同步 */
    public syncWebDAV(): Promise<IWebDavSyncResult> {
        if (this.activeSyncPromise) {
            this.pendingResync = true;
            return this.activeSyncPromise;
        }

        const run = this.performSync().finally(() => {
            this.activeSyncPromise = null;
            if (this.pendingResync) {
                this.pendingResync = false;
                if (this.config['backup.webdav.autoSync']) {
                    this.scheduleAutoSync(800);
                }
            }
        });
        this.activeSyncPromise = run;
        return run;
    }

    // ─── IPC 契约方法 ───

    public async backupToFile(filePath: string): Promise<IBackupResult> {
        try {
            const data = await this.buildBackupData();
            const ok = await writeTextFile(filePath, JSON.stringify(data));
            if (!ok) {
                return { success: false, error: '写入备份文件失败' };
            }
            const songsCount = data.musicSheets.reduce((sum, s) => sum + s.musicList.length, 0);
            return {
                success: true,
                sheetsCount: data.musicSheets.length,
                songsCount,
            };
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    public async restoreFromFile(filePath: string, mode: RestoreMode): Promise<IBackupResult> {
        try {
            const raw = await readTextFile(filePath);
            if (raw == null) {
                return { success: false, error: '读取备份文件失败' };
            }
            const data = parseBackupData(raw);
            const result = await this.importWithProgress(data, mode);
            if (result.success) {
                this.handleLocalSheetsMutated();
            }
            return result;
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    public async backupToWebDAV(): Promise<IBackupResult> {
        try {
            await this.refreshConfig();
            const creds = this.getWebDavCredentials();
            if (!creds) {
                return { success: false, error: 'webdav_data_not_complete' };
            }

            const data = await this.buildBackupData();
            await this.putBackupData(creds, data);

            const now = Date.now();
            writeSyncMeta({
                serverKey: this.computeServerKey(creds.url, creds.username),
                lastSyncHash: computeSheetsHash(data.musicSheets),
                lastSyncAt: now,
                lastDirection: 'push',
            });
            this.updateSyncStatus({ phase: 'success', lastSyncAt: now, lastDirection: 'push' });

            const songsCount = data.musicSheets.reduce((sum, s) => sum + s.musicList.length, 0);
            return {
                success: true,
                sheetsCount: data.musicSheets.length,
                songsCount,
            };
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    public async restoreFromWebDAV(mode: RestoreMode): Promise<IBackupResult> {
        try {
            await this.refreshConfig();
            const creds = this.getWebDavCredentials();
            if (!creds) {
                return { success: false, error: 'webdav_data_not_complete' };
            }

            const raw = await tauriInvoke<string | null>('webdav_get', {
                ...creds,
                path: WEBDAV_BACKUP_PATH,
            });
            if (raw == null) {
                return { success: false, error: 'webdav_backup_file_not_exist' };
            }

            const data = parseBackupData(raw);
            const result = await this.importWithProgress(data, mode);
            if (result.success) {
                const latest = await this.buildBackupData();
                const now = Date.now();
                writeSyncMeta({
                    serverKey: this.computeServerKey(creds.url, creds.username),
                    lastSyncHash: computeSheetsHash(latest.musicSheets),
                    lastSyncAt: now,
                    lastDirection: mode === 'overwrite' ? 'pull' : 'merge',
                });
                this.updateSyncStatus({
                    phase: 'success',
                    lastSyncAt: now,
                    lastDirection: mode === 'overwrite' ? 'pull' : 'merge',
                });
            }
            return result;
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    public async testWebDAV(): Promise<IBackupResult> {
        try {
            await this.refreshConfig();
            const creds = this.getWebDavCredentials();
            if (!creds) {
                return { success: false, error: 'webdav_data_not_complete' };
            }

            const ok = await tauriInvoke<boolean>('webdav_test', creds);
            if (ok) return { success: true };
            return { success: false, error: 'WebDAV 连接失败' };
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    // ─── 内部方法 ───

    private sendProgress(progress: IBackupProgress): void {
        for (const listener of [...this.progressListeners]) {
            try {
                listener(progress);
            } catch (e) {
                console.error('[backup] progress listener error:', e);
            }
        }
    }

    private updateSyncStatus(status: IWebDavSyncStatus): void {
        this.syncStatus = { ...status };
        for (const listener of [...this.syncStatusListeners]) {
            try {
                listener(this.syncStatus);
            } catch (e) {
                console.error('[backup] sync status listener error:', e);
            }
        }
    }

    private async refreshConfig(): Promise<IAppConfig> {
        try {
            const appConfigMod = (window as any)[APP_CONFIG_KEY];
            if (appConfigMod?.syncConfig) {
                const next = await appConfigMod.syncConfig();
                if (next && typeof next === 'object') {
                    // 保留已通过本地 onConfigUpdate 写入但可能尚未落盘的 WebDAV 字段
                    this.config = { ...next, ...this.config };
                }
            }
        } catch {
            /* 保留旧值 */
        }
        return this.config;
    }

    private getWebDavCredentials(): { url: string; username: string; password: string } | null {
        const url = this.config['backup.webdav.url']?.trim();
        const username = this.config['backup.webdav.username']?.trim();
        const password = this.config['backup.webdav.password'];
        if (!url || !username || !password) return null;
        return { url, username, password };
    }

    private hasWebDavCredentials(): boolean {
        return this.getWebDavCredentials() !== null;
    }

    private computeServerKey(url: string, username: string): string {
        return hashText(`${url.replace(/\/+$/, '')}\0${username}`);
    }

    private clearDebounceTimer(): void {
        if (this.autoSyncDebounceTimer) {
            clearTimeout(this.autoSyncDebounceTimer);
            this.autoSyncDebounceTimer = null;
        }
    }

    private handleLocalSheetsMutated(): void {
        if (!this.config['backup.webdav.autoSync'] || !this.hasWebDavCredentials()) {
            return;
        }
        this.scheduleAutoSync(AUTO_SYNC_DEBOUNCE_MS);
    }

    private scheduleAutoSync(delay: number): void {
        this.clearDebounceTimer();
        this.autoSyncDebounceTimer = setTimeout(() => {
            this.autoSyncDebounceTimer = null;
            if (!this.config['backup.webdav.autoSync']) return;
            void this.syncWebDAV();
        }, delay);
    }

    private async performSync(): Promise<IWebDavSyncResult> {
        this.clearDebounceTimer();
        this.updateSyncStatus({
            phase: 'syncing',
            lastSyncAt: this.syncStatus.lastSyncAt,
            lastDirection: this.syncStatus.lastDirection,
        });

        try {
            await this.refreshConfig();
            const creds = this.getWebDavCredentials();
            if (!creds) {
                this.updateSyncStatus({
                    phase: 'error',
                    lastSyncAt: this.syncStatus.lastSyncAt,
                    lastDirection: this.syncStatus.lastDirection,
                    error: 'webdav_data_not_complete',
                });
                return { success: false, error: 'webdav_data_not_complete' };
            }

            const serverKey = this.computeServerKey(creds.url, creds.username);
            const prevMeta = readSyncMeta();
            const baseHash = prevMeta?.serverKey === serverKey ? prevMeta.lastSyncHash : null;

            const raw = await tauriInvoke<string | null>('webdav_get', {
                ...creds,
                path: WEBDAV_BACKUP_PATH,
            });
            const remote = raw == null ? null : parseBackupData(raw);
            if (remote?.skippedSongsCount) {
                // 自动同步不能把有损清洗当作远端主动删除，也不能把清洗结果回写到远端。
                throw new Error(`WebDAV 备份含 ${remote.skippedSongsCount} 条无效曲目，请手动恢复`);
            }
            const remoteData = remote?.data ?? null;
            const remoteSheets = remoteData ? withoutRadioInBackup(remoteData.musicSheets) : [];
            const localData = await this.buildBackupData();
            const localHash = computeSheetsHash(localData.musicSheets);

            let finalSheets: IBackupSheet[];
            let finalHash: string;
            let direction: WebDavSyncDirection;

            if (!remoteData || (!remoteSheets.length && remoteData.musicSheets.length > 0)) {
                // 远端只剩旧电台收藏、且本地无歌曲数据时，不上传空歌单覆盖旧备份。
                const keepLegacyBackup =
                    !!remoteData &&
                    localData.musicSheets.every(
                        (sheet) =>
                            sheet.id === DEFAULT_FAVORITE_SHEET_ID && !sheet.musicList.length,
                    );
                if (!keepLegacyBackup) await this.putBackupData(creds, localData);
                finalSheets = localData.musicSheets;
                finalHash = localHash;
                direction = keepLegacyBackup ? 'noop' : 'push';
            } else {
                const remoteHash = computeSheetsHash(remoteSheets);

                if (localHash === remoteHash) {
                    finalSheets = localData.musicSheets;
                    finalHash = localHash;
                    direction = 'noop';
                } else if (baseHash && localHash === baseHash) {
                    // 本地自上次同步未变动，远端已更新：拉取远端
                    await musicSheetStore.applySyncedSheets(remoteSheets);
                    finalSheets = remoteSheets;
                    finalHash = remoteHash;
                    direction = 'pull';
                } else if (
                    baseHash &&
                    (remoteHash === baseHash ||
                        computeSheetsHash(remoteData.musicSheets) === baseHash)
                ) {
                    // 兼容还含电台条目的旧同步基线，避免把未变动的远端当作冲突。
                    await this.putBackupData(creds, localData);
                    finalSheets = localData.musicSheets;
                    finalHash = localHash;
                    direction = 'push';
                } else {
                    const localSongCount = localData.musicSheets.reduce(
                        (sum, s) => sum + (s.musicList?.length ?? 0),
                        0,
                    );
                    if (!baseHash && localData.musicSheets.length <= 1 && localSongCount === 0) {
                        // 全新空端首次开启同步：直接拉取远端
                        await musicSheetStore.applySyncedSheets(remoteSheets);
                        finalSheets = remoteSheets;
                        finalHash = remoteHash;
                        direction = 'pull';
                    } else {
                        // 首次双端都有数据或双方离线均有变更：合并两边歌单与歌曲后再回写
                        const mergedSheets = mergeBackupSheets(localData.musicSheets, remoteSheets);
                        const mergedHash = computeSheetsHash(mergedSheets);
                        if (mergedHash !== localHash) {
                            await musicSheetStore.applySyncedSheets(mergedSheets);
                        }
                        if (mergedHash !== remoteHash) {
                            await this.putBackupData(creds, {
                                version: 1,
                                createdAt: Date.now(),
                                musicSheets: mergedSheets,
                            });
                        }
                        finalSheets = mergedSheets;
                        finalHash = mergedHash;
                        direction = 'merge';
                    }
                }
            }

            const now = Date.now();
            writeSyncMeta({
                serverKey,
                lastSyncHash: finalHash,
                lastSyncAt: now,
                lastDirection: direction,
            });
            this.updateSyncStatus({
                phase: 'success',
                lastSyncAt: now,
                lastDirection: direction,
            });

            const songsCount = finalSheets.reduce((sum, s) => sum + (s.musicList?.length ?? 0), 0);
            return {
                success: true,
                direction,
                sheetsCount: finalSheets.length,
                songsCount,
            };
        } catch (e) {
            const error = e instanceof Error ? e.message : String(e);
            this.updateSyncStatus({
                phase: 'error',
                lastSyncAt: this.syncStatus.lastSyncAt,
                lastDirection: this.syncStatus.lastDirection,
                error,
            });
            return { success: false, error };
        }
    }

    private async putBackupData(
        creds: { url: string; username: string; password: string },
        data: IBackupData,
    ): Promise<void> {
        await tauriInvoke('webdav_put', {
            ...creds,
            path: WEBDAV_BACKUP_PATH,
            content: JSON.stringify(data),
        });
    }

    /** 组装备份数据（仅导出歌曲歌单） */
    private async buildBackupData(): Promise<IBackupData> {
        const sheets = await musicSheetStore.getExportableSheets();
        const musicSheets: IBackupSheet[] = [];
        for (const sheet of sheets) {
            musicSheets.push({
                id: sheet.id,
                title: sheet.title,
                musicList: await musicSheetStore.getSheetMusicRaw(sheet.id),
            });
        }
        return {
            version: 1,
            createdAt: Date.now(),
            musicSheets,
        };
    }

    private async importWithProgress(
        { data, skippedSongsCount }: IParsedBackup,
        mode: RestoreMode,
    ): Promise<IBackupResult> {
        const importResult = await musicSheetStore.importSheets(
            data.musicSheets,
            mode,
            (current, total, sheetTitle) => {
                this.sendProgress({ current, total, sheetTitle });
            },
        );
        return {
            success: true,
            sheetsCount: importResult.sheetsCount,
            songsCount: importResult.songsCount,
            ...(skippedSongsCount > 0 ? { skippedSongsCount } : {}),
        };
    }
}

export const backupStore = new BackupStore();
