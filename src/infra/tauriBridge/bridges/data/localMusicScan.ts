/**
 * 本地音乐扫描的纯函数层（不碰 IPC、不读写用户曲库，便于 Node 定向测试）。
 *
 * - parseScanDirResponse：校验 Rust `local_scan_dir` 的返回；无效/失败响应必须抛错，
 *   绝不能降级成空列表，否则下一次 diff 会把整库记录当成「磁盘已删除」
 * - diffScannedFolder：计算新增/变更/未变/删除。删除只允许发生在「本次扫描确定完整」
 *   的路径范围内：不在扫描根目录下、或命中 incomplete 范围的记录一律保留
 */
import { isAbsolutePath, pathKey } from './pathUtils';

export interface IScanFileInfo {
    path: string;
    size: number;
    mtime: number;
}

export interface IScanDirResponse {
    files: IScanFileInfo[];
    /** 无法确认完整枚举的前缀范围（目录自身及其后代） */
    incompletePaths: string[];
    /** false 表示宿主未提供完整性信息（旧版本裸数组），只新增/更新、不删除 */
    complete: boolean;
}

export interface IScanDbRow {
    filePath: string;
    fileSize: number | null;
    fileMtime: number | null;
}

export interface IScanDiff<T extends IScanDbRow> {
    added: IScanFileInfo[];
    changed: IScanFileInfo[];
    unchanged: number;
    removed: T[];
}

function isFileInfo(value: unknown): value is IScanFileInfo {
    if (!value || typeof value !== 'object') return false;
    const info = value as Record<string, unknown>;
    return (
        typeof info.path === 'string' &&
        info.path.length > 0 &&
        typeof info.size === 'number' &&
        Number.isFinite(info.size) &&
        typeof info.mtime === 'number' &&
        Number.isFinite(info.mtime)
    );
}

export function parseScanDirResponse(raw: unknown): IScanDirResponse {
    if (Array.isArray(raw)) {
        // 旧宿主没有完整性信息：文件仍可用于新增/更新，但绝不能据此删除
        return { files: raw.filter(isFileInfo), incompletePaths: [], complete: false };
    }
    if (!raw || typeof raw !== 'object') {
        throw new TypeError('local_scan_dir 返回无效结果');
    }

    const files = (raw as { files?: unknown }).files;
    if (!Array.isArray(files) || !files.every(isFileInfo)) {
        throw new TypeError('local_scan_dir 返回的文件列表无效');
    }

    const incomplete = (raw as { incompletePaths?: unknown }).incompletePaths;
    if (!Array.isArray(incomplete) || !incomplete.every((p) => typeof p === 'string')) {
        throw new TypeError('local_scan_dir 返回的不完整范围无效');
    }

    return {
        files,
        incompletePaths: incomplete,
        complete: true,
    };
}

/** 归一化路径是否落在某个前缀范围内；空范围代表整次扫描不可信。 */
function within(key: string, scope: string): boolean {
    if (scope === '') return true;
    if (key === scope) return true;
    if (!key.startsWith(scope)) return false;
    // 目录边界：scope 本身以分隔符结尾，或 key 的下一个字符是分隔符
    return scope.endsWith('/') || key.charAt(scope.length) === '/';
}

export function diffScannedFolder<T extends IScanDbRow>(input: {
    folderPath: string;
    diskFiles: IScanFileInfo[];
    incompletePaths?: string[];
    complete?: boolean;
    dbRows: T[];
}): IScanDiff<T> {
    const rootKey = pathKey(input.folderPath);
    const scopes = (input.incompletePaths ?? []).map((p) => pathKey(p));
    // 根路径无效、宿主没给完整性信息、或任何范围标记为整体不完整时，都不允许删除
    const allowRemoval = input.complete !== false && isAbsolutePath(input.folderPath);

    const dbMap = new Map<string, T>();
    for (const row of input.dbRows) {
        dbMap.set(pathKey(row.filePath), row);
    }

    const added: IScanFileInfo[] = [];
    const changed: IScanFileInfo[] = [];
    const diskKeys = new Set<string>();
    let unchanged = 0;
    for (const file of input.diskFiles) {
        const key = pathKey(file.path);
        diskKeys.add(key);
        const existing = dbMap.get(key);
        if (!existing) {
            added.push(file);
        } else if (
            existing.filePath !== file.path ||
            existing.fileSize !== file.size ||
            existing.fileMtime !== Math.floor(file.mtime)
        ) {
            changed.push(file);
        } else {
            unchanged += 1;
        }
    }

    const removed: T[] = [];
    if (allowRemoval) {
        const seen = new Set<string>();
        for (const row of input.dbRows) {
            const key = pathKey(row.filePath);
            if (seen.has(key)) continue;
            seen.add(key);
            if (diskKeys.has(key)) continue;
            // 不在本次扫描根目录下：这次扫描证明不了它消失
            if (!within(key, rootKey)) continue;
            // 命中读取失败/深度截断等未知范围：保留记录，等完整扫描再判
            if (scopes.some((scope) => within(key, scope))) continue;
            removed.push(row);
        }
    }

    return { added, changed, unchanged, removed };
}
