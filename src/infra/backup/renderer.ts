/**
 * backup — 渲染进程层
 *
 * 无状态，仅封装桥接 API 为类型安全的函数。
 */
import type {
    RestoreMode,
    IBackupResult,
    IBackupProgress,
    IWebDavSyncResult,
    IWebDavSyncStatus,
} from '@appTypes/infra/backup';
import { CONTEXT_BRIDGE_KEY } from './common/constant';

interface IMod {
    backupToFile(filePath: string): Promise<IBackupResult>;
    restoreFromFile(filePath: string, mode: RestoreMode): Promise<IBackupResult>;
    backupToWebDAV(): Promise<IBackupResult>;
    restoreFromWebDAV(mode: RestoreMode): Promise<IBackupResult>;
    testWebDAV(): Promise<IBackupResult>;
    syncWebDAV(): Promise<IWebDavSyncResult>;
    getSyncStatus(): IWebDavSyncStatus;
    onSyncStatus(cb: (status: IWebDavSyncStatus) => void): () => void;
    initAutoSync(): Promise<void>;
    onProgress(cb: (progress: IBackupProgress) => void): () => void;
}

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as IMod;

const backup = {
    backupToFile: mod.backupToFile.bind(mod),
    restoreFromFile: mod.restoreFromFile.bind(mod),
    backupToWebDAV: mod.backupToWebDAV.bind(mod),
    restoreFromWebDAV: mod.restoreFromWebDAV.bind(mod),
    testWebDAV: mod.testWebDAV.bind(mod),
    syncWebDAV: mod.syncWebDAV.bind(mod),
    getSyncStatus: mod.getSyncStatus.bind(mod),
    onSyncStatus: mod.onSyncStatus.bind(mod),
    initAutoSync: mod.initAutoSync.bind(mod),
    onProgress: mod.onProgress.bind(mod),
};

export default backup;
