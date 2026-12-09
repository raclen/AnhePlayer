/**
 * 洛雪音源的单代回退元数据。
 *
 * 回退文件与清单都放在插件目录的隐藏子目录中，避免普通启动扫描把备份脚本
 * 当成已安装音源执行。清单只保存上一版脚本的哈希、展示信息和该版本的 meta，
 * 用户变量、启用状态、排序与音源重定向都从这里恢复。
 */

import type { IPluginMetaAll } from '@appTypes/infra/pluginManager';

export const PLUGIN_ROLLBACK_MANIFEST_VERSION = 1;
export const PLUGIN_ROLLBACK_BACKUP_EXTENSION = '.lxbackup';

export interface IPluginRollbackEntry {
    /** 上一版源文件哈希 */
    previousSourceHash: string;
    /** 上一版音源显示名 */
    previousSourceName: string;
    /** 上一版版本号（脚本未声明时为空） */
    previousVersion?: string;
    /** 备份目录内的文件名 */
    backupFileName: string;
    /** 上一版各平台实例的 meta */
    previousMeta: IPluginMetaAll;
    /** 备份创建时间 */
    createdAt: number;
}

export interface IPluginRollbackManifest {
    version: number;
    /** 当前源文件哈希 → 上一版记录 */
    entries: Record<string, IPluginRollbackEntry>;
}

export interface IPluginRollbackInfo {
    available: boolean;
    /** 可回退到的源文件哈希 */
    sourceHash?: string;
    /** 可回退到的版本号 */
    version?: string;
}

export interface IPluginMetaSource {
    hash: string;
    platform: string;
}

const SOURCE_HASH_PATTERN = /^[a-f0-9]{16,128}$/i;
const META_KEY_PATTERN = /^[a-f0-9]{16,128}:.{1,200}$/i;
const BACKUP_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,140}\.lxbackup$/i;

export function createEmptyRollbackManifest(): IPluginRollbackManifest {
    return {
        version: PLUGIN_ROLLBACK_MANIFEST_VERSION,
        entries: {},
    };
}

export function isPluginSourceHash(value: unknown): value is string {
    return typeof value === 'string' && SOURCE_HASH_PATTERN.test(value);
}

export function isSafeRollbackFileName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        BACKUP_FILE_PATTERN.test(value) &&
        !value.includes('..') &&
        !value.includes('/') &&
        !value.includes('\\')
    );
}

function clonePluginMeta(meta: IPlugin.IPluginMeta | undefined): IPlugin.IPluginMeta | undefined {
    if (!meta || typeof meta !== 'object') return undefined;

    const result: IPlugin.IPluginMeta = {};
    if (typeof meta.order === 'number' && Number.isFinite(meta.order)) {
        result.order = meta.order;
    }
    if (typeof meta.enabled === 'boolean') {
        result.enabled = meta.enabled;
    }
    if (typeof meta.sourceRedirectPlatform === 'string' || meta.sourceRedirectPlatform === null) {
        result.sourceRedirectPlatform = meta.sourceRedirectPlatform;
    }
    if (meta.userVariables && typeof meta.userVariables === 'object') {
        const variables: Record<string, string> = {};
        for (const [key, value] of Object.entries(meta.userVariables)) {
            if (typeof value === 'string') variables[key] = value;
        }
        if (Object.keys(variables).length > 0) {
            result.userVariables = variables;
        }
    }

    return result;
}

export function clonePluginMetaAll(meta: IPluginMetaAll): IPluginMetaAll {
    const result: IPluginMetaAll = {};
    for (const [hash, value] of Object.entries(meta ?? {})) {
        const cloned = clonePluginMeta(value);
        if (cloned) result[hash] = cloned;
    }
    return result;
}

function normalizeMeta(raw: unknown): IPluginMetaAll {
    const result: IPluginMetaAll = {};
    if (!raw || typeof raw !== 'object') return result;

    for (const [hash, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!META_KEY_PATTERN.test(hash) || !value || typeof value !== 'object') continue;
        const cloned = clonePluginMeta(value as IPlugin.IPluginMeta);
        if (cloned) result[hash] = cloned;
    }
    return result;
}

function normalizeEntry(raw: unknown): IPluginRollbackEntry | null {
    if (!raw || typeof raw !== 'object') return null;
    const value = raw as Partial<IPluginRollbackEntry>;
    if (
        !isPluginSourceHash(value.previousSourceHash) ||
        !isSafeRollbackFileName(value.backupFileName)
    ) {
        return null;
    }

    return {
        previousSourceHash: value.previousSourceHash,
        previousSourceName:
            typeof value.previousSourceName === 'string'
                ? value.previousSourceName.slice(0, 100)
                : '自定义音源',
        previousVersion:
            typeof value.previousVersion === 'string'
                ? value.previousVersion.slice(0, 64)
                : undefined,
        backupFileName: value.backupFileName,
        previousMeta: normalizeMeta(value.previousMeta),
        createdAt:
            typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
                ? value.createdAt
                : 0,
    };
}

export function parseRollbackManifest(raw: string | null): IPluginRollbackManifest {
    if (!raw) return createEmptyRollbackManifest();

    try {
        const parsed = JSON.parse(raw) as { entries?: unknown } | null;
        if (!parsed || typeof parsed !== 'object' || !parsed.entries) {
            return createEmptyRollbackManifest();
        }

        const entries: Record<string, IPluginRollbackEntry> = {};
        for (const [sourceHash, value] of Object.entries(
            parsed.entries as Record<string, unknown>,
        )) {
            if (!isPluginSourceHash(sourceHash)) continue;
            const entry = normalizeEntry(value);
            if (entry) entries[sourceHash] = entry;
        }

        return {
            version: PLUGIN_ROLLBACK_MANIFEST_VERSION,
            entries,
        };
    } catch {
        return createEmptyRollbackManifest();
    }
}

export function serializeRollbackManifest(manifest: IPluginRollbackManifest): string {
    return JSON.stringify({
        version: PLUGIN_ROLLBACK_MANIFEST_VERSION,
        entries: manifest.entries,
    });
}

/**
 * 写入一条新的上一版记录，同时丢弃更早的一代。
 *
 * entry.previousSourceHash 是本次被替换掉的当前版本；它自己可能还指向更早版本，
 * 该旧记录在只保留一代的规则下必须一起删除。
 */
export function withRollbackEntry(
    manifest: IPluginRollbackManifest,
    currentSourceHash: string,
    entry: IPluginRollbackEntry,
): IPluginRollbackManifest {
    const entries = { ...manifest.entries };
    delete entries[entry.previousSourceHash];
    entries[currentSourceHash] = entry;
    return {
        version: PLUGIN_ROLLBACK_MANIFEST_VERSION,
        entries,
    };
}

export function removeRollbackEntry(
    manifest: IPluginRollbackManifest,
    currentSourceHash: string,
): { manifest: IPluginRollbackManifest; entry?: IPluginRollbackEntry } {
    const entry = manifest.entries[currentSourceHash];
    if (!entry) {
        return { manifest };
    }

    const entries = { ...manifest.entries };
    delete entries[currentSourceHash];
    return {
        manifest: {
            version: PLUGIN_ROLLBACK_MANIFEST_VERSION,
            entries,
        },
        entry,
    };
}

export function extractPluginMetaForSourceGroup(
    meta: IPluginMetaAll,
    group: IPluginMetaSource[],
): IPluginMetaAll {
    const result: IPluginMetaAll = {};
    for (const item of group) {
        const cloned = clonePluginMeta(meta[item.hash]);
        if (cloned) result[item.hash] = cloned;
    }
    return result;
}

/**
 * 更新/回退后把旧 hash 的 meta 迁到新 hash。
 *
 * 同平台完整保留用户变量、启用状态、排序和音源重定向；新出现的平台没有
 * 对应用户变量，只继承整包的排序与启用状态，避免音源包排序跳变。
 */
export function migratePluginMetaForSourceGroup(
    meta: IPluginMetaAll,
    previousGroup: IPluginMetaSource[],
    nextGroup: IPluginMetaSource[],
): IPluginMetaAll {
    const result = clonePluginMetaAll(meta);
    const previousByPlatform = new Map(
        previousGroup.map((item) => [item.platform, item.hash] as const),
    );
    const fallback = previousGroup
        .map((item) => result[item.hash])
        .find((item): item is IPlugin.IPluginMeta => Boolean(item));

    for (const next of nextGroup) {
        const previousHash = previousByPlatform.get(next.platform);
        const previousMeta = previousHash ? result[previousHash] : undefined;
        if (previousMeta) {
            result[next.hash] = clonePluginMeta(previousMeta)!;
            continue;
        }

        const inherited: IPlugin.IPluginMeta = {};
        if (fallback?.order !== undefined) inherited.order = fallback.order;
        if (fallback?.enabled !== undefined) inherited.enabled = fallback.enabled;
        if (Object.keys(inherited).length > 0) {
            result[next.hash] = inherited;
        }
    }

    for (const previous of previousGroup) {
        delete result[previous.hash];
    }

    return result;
}

/**
 * 回退时优先使用备份清单里保存的上一版 meta；缺失项才从当前版本按平台继承，
 * 保证旧用户变量能回来，同时不会把当前版本的变量错误写给不存在的平台。
 */
export function restorePluginMetaForSourceGroup(
    currentMeta: IPluginMetaAll,
    currentGroup: IPluginMetaSource[],
    restoredGroup: IPluginMetaSource[],
    savedMeta: IPluginMetaAll,
    options?: { forceEnabled?: boolean },
): IPluginMetaAll {
    const result = clonePluginMetaAll(currentMeta);
    const fallback = currentGroup
        .map((item) => currentMeta[item.hash])
        .find((item): item is IPlugin.IPluginMeta => Boolean(item));

    for (const current of currentGroup) {
        delete result[current.hash];
    }

    for (const restored of restoredGroup) {
        let restoredMeta = clonePluginMeta(savedMeta[restored.hash]);
        if (!restoredMeta) {
            const current = currentGroup.find((item) => item.platform === restored.platform);
            restoredMeta = current ? clonePluginMeta(currentMeta[current.hash]) : undefined;
        }
        if (!restoredMeta) restoredMeta = {};
        if (restoredMeta.order === undefined && fallback?.order !== undefined) {
            restoredMeta.order = fallback.order;
        }
        if (restoredMeta.enabled === undefined && fallback?.enabled !== undefined) {
            restoredMeta.enabled = fallback.enabled;
        }
        if (options?.forceEnabled) {
            restoredMeta.enabled = true;
        }
        if (Object.keys(restoredMeta).length > 0) {
            result[restored.hash] = restoredMeta;
        }
    }

    return result;
}
