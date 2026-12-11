/**
 * Tauri 桥接：pluginManager（完整实现）
 *
 * 在渲染进程中提供插件管理器能力：
 * - 插件沙箱：每个插件文件一个 Web Worker（见 worker/lxPluginHost）
 * - 插件存储于 <userData>/anhe-player-plugins/<nanoid>.js
 *   以及 <userData>/.plugin-meta.json、<userData>/.plugin-cache.json
 * - 安装/卸载/更新/批量更新、meta 持久化、默认排序、音源重定向
 * - 内置「本地」插件（bridges/pluginManager/localPlugin.ts）
 * - getMediaSource / getLyric 适配器在渲染进程直连 Worker（无 IPC 开销）
 *
 * 首帧缓存：delegates 同步镜像到 localStorage，供 getCachedPlugins() 同步读取。
 */
import { nanoid } from 'nanoid';
import { compare } from 'compare-versions';
import { LOCAL_PLUGIN_HASH } from '@common/constant';
import {
    CONTEXT_BRIDGE_KEY,
    PLUGIN_BACKUP_DIR_NAME,
    PLUGIN_DIR_NAME,
    PLUGIN_CACHE_FILE_NAME,
    PLUGIN_META_FILE_NAME,
    PLUGIN_ROLLBACK_FILE_NAME,
    PLUGIN_STAGING_DIR_NAME,
} from '@infra/pluginManager/common/constant';
import { CONTEXT_BRIDGE_KEY as META_KEY } from '@infra/mediaMeta/common/constant';
import { CONTEXT_BRIDGE_KEY as SHEET_KEY } from '@infra/musicSheet/common/constant';
import { CONTEXT_BRIDGE_KEY as APP_CONFIG_KEY } from '@infra/appConfig/common/constant';
import { methodNormalizers } from '@infra/pluginManager/main/normalizer';
import { canReuseMusicId, matchesPluginPlatform } from '@infra/pluginManager/common/mediaUtil';
import {
    getMediaSourceAdapter,
    type IGetMediaSourceAdapterParams,
} from '@infra/pluginManager/main/getMediaSourceAdapter';
import { LxPluginHost, type LxWorkerDiagnostic } from '@infra/pluginManager/worker/lxPluginHost';
import {
    boundedTimeout,
    describeLxFailure,
    LX_MEDIA_BUDGET_MS,
    LxRuntimeError,
    throwIfLxCancelled,
    withLxTimeout,
    type LxPluginUpdateNotice,
} from '@infra/pluginManager/common/lxRuntime';
import { CONTEXT_BRIDGE_KEY as LOGGER_KEY } from '@infra/logger/common/constant';
import type {
    ICallPluginMethodParams,
    IGetMediaSourceResult,
    IPluginLoadFailure,
    IPluginMetaAll,
    PluginLoadFailureReason,
} from '@appTypes/infra/pluginManager';
import { tauriInvoke } from '../ipc';
import { joinPath } from './data/pathUtils';
import { getLyricAdapterWeb } from './pluginManager/lyricAdapter';
import { findMatchingMusicOnPlugin } from './pluginManager/trackMatcher';
import localPluginDefine, { configureLocalPluginDeps } from './pluginManager/localPlugin';
import { resolveLxSourceName } from '@infra/pluginManager/common/lxSourceNameResolver';
import {
    createEmptyRollbackManifest,
    extractPluginMetaForSourceGroup,
    isSafeRollbackFileName,
    migratePluginMetaForSourceGroup,
    parseRollbackManifest,
    PLUGIN_ROLLBACK_BACKUP_EXTENSION,
    removeRollbackEntry,
    restorePluginMetaForSourceGroup,
    serializeRollbackManifest,
    withRollbackEntry,
    type IPluginRollbackEntry,
    type IPluginRollbackInfo,
    type IPluginRollbackManifest,
} from '@infra/pluginManager/common/pluginRollback';

/** localStorage 首帧缓存键 */
const PLUGIN_CACHE_STORAGE_KEY = 'anhe-player-plugin-cache';

type UpdateAlertListener = (notice: LxPluginUpdateNotice) => void;

function logLxDiagnostic(sourceHash: string, entry: LxWorkerDiagnostic): void {
    (window as any)[LOGGER_KEY]?.log({
        source: 'renderer',
        level: entry.level,
        timestamp: new Date().toISOString(),
        messages: ['[lx-plugin]', JSON.stringify({ sourceHash, ...entry })],
    });
}

// ─── fs / 哈希工具 ───

async function fsReadText(path: string): Promise<string | null> {
    try {
        const res = await tauriInvoke<string | number[] | null>('fs_read_file', {
            path,
            encoding: 'utf-8',
        });
        return typeof res === 'string' ? res : null;
    } catch {
        return null;
    }
}

async function fsWriteText(path: string, content: string): Promise<void> {
    await tauriInvoke('fs_write_file', { path, content, isBinary: false });
}

async function fsRemove(path: string): Promise<void> {
    try {
        await tauriInvoke('fs_remove', { path });
    } catch {
        /* 文件不存在时忽略 */
    }
}

async function fsRemoveStrict(path: string): Promise<void> {
    await tauriInvoke('fs_remove', { path });
}

async function fsReadDir(path: string): Promise<string[]> {
    try {
        return (await tauriInvoke<string[] | null>('fs_read_dir', { path })) ?? [];
    } catch {
        return [];
    }
}

async function fsIsFile(path: string): Promise<boolean> {
    try {
        return await tauriInvoke<boolean>('fs_is_file', { path });
    } catch {
        return false;
    }
}

async function fsRename(src: string, dest: string): Promise<void> {
    await tauriInvoke('fs_rename', { src, dest });
}

async function fsMkdir(path: string): Promise<void> {
    try {
        await tauriInvoke('fs_mkdir', { path });
    } catch {
        /* 已存在时忽略 */
    }
}

/** 计算文本的 SHA-256（WebView2 在 tauri.localhost 下为安全上下文，支持 crypto.subtle） */
async function computeHash(text: string): Promise<string> {
    try {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(digest))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
    } catch {
        // 极少数环境无 crypto.subtle 的兜底：FNV-1a 双通道（仅需会话间稳定）
        let h1 = 0x811c9dc5;
        let h2 = 0x811c9dc5 ^ 0x9e3779b9;
        for (let i = 0; i < text.length; i++) {
            const c = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
        }
        return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).repeat(2);
    }
}

/** 从插件实例提取序列化安全的 delegate（extractPluginDelegate 的同步等价物） */
function buildBuiltinDelegate(
    instance: IPlugin.IPluginInstance,
    hash: string,
): IPlugin.IPluginDelegate {
    const supportedMethod: string[] = [];
    const raw: Record<string, any> = {};
    for (const key of Object.keys(instance)) {
        const value = (instance as any)[key];
        if (typeof value === 'function') {
            supportedMethod.push(key);
        } else {
            raw[key] = value;
        }
    }
    return {
        ...JSON.parse(JSON.stringify(raw)),
        supportedMethod,
        hash,
        path: instance._path,
    };
}

/** 已加载的插件记录 */
interface ILoadedPlugin {
    /** 完整 hash：`${sourceHash}:${platform}`（内建插件即自身 hash） */
    hash: string;
    /** 源文件代码哈希。洛雪插件一个文件可生成多个实例。 */
    sourceHash: string;
    /** 洛雪插件的 Worker 宿主；内建插件为 null */
    host: LxPluginHost | null;
    /** 内建插件实例；洛雪插件为 null */
    instance: IPlugin.IPluginInstance | null;
    /** 可序列化的代理对象 */
    delegate: IPlugin.IPluginDelegate;
    /** 磁盘路径（内建插件为空串） */
    filePath: string;
}

interface IPluginParseResult {
    plugins: ILoadedPlugin[];
    reason?: PluginLoadFailureReason;
}

// ─── 服务实现 ───

class TauriPluginManagerService {
    /** hash → ILoadedPlugin */
    private plugins = new Map<string, ILoadedPlugin>();

    /** 已安装但加载失败的脚本独立于 delegate，仅在本次运行内保留。 */
    private loadFailures = new Map<string, IPluginLoadFailure>();

    /** 内建插件注册表：platform → instance */
    private builtinPlugins = new Map<string, IPlugin.IPluginInstance>();

    /** 插件 meta（排序、用户变量） */
    private pluginMeta: IPluginMetaAll = {};

    /** 插件列表变更监听器 */
    private changeListeners = new Set<(plugins: IPlugin.IPluginDelegate[]) => void>();
    private updateAlertListeners = new Set<UpdateAlertListener>();

    /** 串行化所有会改写插件文件、meta、回退清单或激活音源的路径。 */
    private mutationQueue: Promise<void> = Promise.resolve();

    /** 插件目录路径 */
    private pluginBasePath = '';

    /** 缓存文件路径 */
    private cachePath = '';

    /** meta 文件路径 */
    private metaPath = '';

    /** 上一版脚本备份目录 */
    private backupBasePath = '';

    /** 更新候选暂存目录 */
    private stagingBasePath = '';

    /** 单代回退清单路径 */
    private rollbackManifestPath = '';

    /** 单代回退清单（当前源文件哈希 → 上一版） */
    private rollbackManifest: IPluginRollbackManifest = createEmptyRollbackManifest();

    /** 异步初始化完成的 Promise */
    private pluginsReadyPromise: Promise<void>;

    constructor() {
        this.pluginsReadyPromise = this.initialize().catch((err) => {
            console.error('[PluginManager] Initialization failed:', err);
        });
    }

    public async getPluginLoadFailures(): Promise<IPluginLoadFailure[]> {
        await this.pluginsReadyPromise;
        return Array.from(this.loadFailures.values());
    }

    public async retryLoadPlugin(fileId: string): Promise<boolean> {
        return this.runMutation(async () => {
            await this.pluginsReadyPromise;
            // 只接受启动扫描实际发现的失败项，不接受任意路径，也不切换当前音源。
            if (!this.loadFailures.has(fileId)) return false;
            if (!(await this.loadInstalledPlugin(fileId))) return false;
            this.onPluginListChanged();
            return true;
        });
    }

    /**
     * 所有插件变更串行执行。
     * 队列本身吞掉失败，保证一次失败不会卡死后续卸载/设置/更新。
     */
    private runMutation<T>(task: () => Promise<T>): Promise<T> {
        const run = this.mutationQueue.then(task, task);
        this.mutationQueue = run.then<void, void>(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    // ─── 初始化 ───

    private async initialize(): Promise<void> {
        // 以 Rust 计算的真实路径为准（globalContext 默认值可能尚未被异步刷新）
        let userData = '';
        try {
            const ctx = await tauriInvoke<{ appPath?: { userData?: string } } | null>(
                'global_context_get',
            );
            userData = ctx?.appPath?.userData ?? '';
        } catch {
            /* 回退到 globalContext */
        }
        if (!userData) {
            userData = (globalThis as any).globalContext?.appPath?.userData ?? '';
        }
        if (!userData) {
            console.warn('[PluginManager] Unable to resolve userData path, skip disk loading');
            return;
        }

        this.pluginBasePath = joinPath(userData, PLUGIN_DIR_NAME);
        this.backupBasePath = joinPath(this.pluginBasePath, PLUGIN_BACKUP_DIR_NAME);
        this.stagingBasePath = joinPath(this.pluginBasePath, PLUGIN_STAGING_DIR_NAME);
        this.rollbackManifestPath = joinPath(this.backupBasePath, PLUGIN_ROLLBACK_FILE_NAME);
        this.cachePath = joinPath(userData, PLUGIN_CACHE_FILE_NAME);
        this.metaPath = joinPath(userData, PLUGIN_META_FILE_NAME);

        await fsMkdir(this.pluginBasePath);
        await fsMkdir(this.backupBasePath);
        await fsMkdir(this.stagingBasePath);

        await this.loadMeta();
        await this.loadRollbackManifest();
        await this.cleanupStagingFiles();

        // 注册内建「本地」插件，并注入封面自动匹配依赖
        configureLocalPluginDeps({
            callPluginMethod: (p) => this.callPluginMethod(p as any),
            listMusicSearchPlugins: () => this.listSearchPlugins('music'),
            isAutoMatchCoverEnabled: async () =>
                (await this.getConfigByKey('playMusic.autoMatchCover')) !== false,
            getMatchedArtwork: async (platform, musicId) => {
                const mod = (window as any)[META_KEY];
                const meta = await mod?.getMeta?.(platform, musicId);
                return typeof meta?.matchedArtwork === 'string' && meta.matchedArtwork
                    ? meta.matchedArtwork
                    : null;
            },
            getMatchedArtworkSource: async (platform, musicId) => {
                const mod = (window as any)[META_KEY];
                const meta = await mod?.getMeta?.(platform, musicId);
                return meta?.matchedArtworkSource === 'manual' ||
                    meta?.matchedArtworkSource === 'auto'
                    ? meta.matchedArtworkSource
                    : null;
            },
            saveMatchedArtwork: async (platform, musicId, artwork, source) => {
                const mod = (window as any)[META_KEY];
                await mod?.setMeta?.(platform, musicId, {
                    matchedArtwork: artwork,
                    ...(source ? { matchedArtworkSource: source } : {}),
                });
            },
            cacheMatchedArtwork: async (cacheKey, url) => {
                try {
                    const saved = await tauriInvoke<string>('local_cache_artwork_url', {
                        cacheKey,
                        url,
                    });
                    return typeof saved === 'string' && saved ? saved : null;
                } catch {
                    return null;
                }
            },
        });
        this.registerBuiltinPlugin(localPluginDefine, LOCAL_PLUGIN_HASH);

        // 迁移 1.0.19 旧布局（<userData>/plugins/*.js）到新目录
        await this.migrateLegacyPlugins(userData);

        await this.loadAllPlugins();

        // 为没有 order 的插件分配默认值，避免更新后 hash 变化导致顺序乱掉
        await this.assignDefaultOrder();

        try {
            const savedActiveHash = await this.getConfigByKey('plugin.activeSourceHash');
            if (savedActiveHash && this.getPluginsBySourceHash(savedActiveHash).length > 0) {
                (globalThis as any).__anheActiveSourceHash = savedActiveHash;
            } else {
                const firstCustom = Array.from(this.plugins.values()).find(
                    (p) => !this.isBuiltinPlugin(p),
                );
                if (firstCustom?.sourceHash) {
                    (globalThis as any).__anheActiveSourceHash = firstCustom.sourceHash;
                    await this.setConfigByKey('plugin.activeSourceHash', firstCustom.sourceHash);
                }
            }
        } catch {
            // 忽略读取历史激活哈希异常
        }

        this.updateCache();
    }

    /** 从 1.0.19 的 <userData>/plugins 目录迁移插件文件（一次性） */
    private async migrateLegacyPlugins(userData: string): Promise<void> {
        const legacyDir = joinPath(userData, 'plugins');
        const names = await fsReadDir(legacyDir);
        const jsFiles = names.filter((n) => n.toLowerCase().endsWith('.js'));
        if (!jsFiles.length) return;

        for (const name of jsFiles) {
            const legacyPath = joinPath(legacyDir, name);
            const code = await fsReadText(legacyPath);
            if (!code) {
                await fsRemove(legacyPath);
                continue;
            }
            const sourceHash = await computeHash(code);
            if (!sourceHash || this.getPluginsBySourceHash(sourceHash).length > 0) {
                await fsRemove(legacyPath);
                continue;
            }
            const newPath = joinPath(this.pluginBasePath, `${nanoid()}.js`);
            try {
                await fsWriteText(newPath, code);
                await fsRemove(legacyPath);
            } catch (err) {
                console.warn(`[PluginManager] Migrate legacy plugin failed ${name}:`, err);
            }
        }
    }

    // ─── 注册 ───

    /**
     * 注册内建插件。
     * 业务层调用此方法注册本地插件等内建插件。
     * 内建插件不从磁盘加载，hash 和 path 由调用方指定。
     */
    public registerBuiltinPlugin(instance: IPlugin.IPluginInstance, hash: string): void {
        this.builtinPlugins.set(instance.platform, instance);

        const delegate = buildBuiltinDelegate(instance, hash);
        const loaded: ILoadedPlugin = {
            hash,
            sourceHash: hash,
            host: null,
            instance,
            delegate,
            filePath: '',
        };
        this.plugins.set(hash, loaded);

        this.onPluginListChanged();
    }

    // ─── 插件加载 ───

    /** 从磁盘加载全部插件 */
    private async loadAllPlugins(): Promise<void> {
        try {
            // 只扫描插件根目录下的普通 .js 文件；备份/暂存都放在隐藏子目录，
            // 且备份文件使用 .lxbackup 扩展名，不能被启动扫描当成音源执行。
            const files = (await fsReadDir(this.pluginBasePath)).filter(
                (f) => !f.startsWith('.') && f.toLowerCase().endsWith('.js'),
            );
            for (const file of files) {
                await this.loadInstalledPlugin(file);
            }

            console.log(`[PluginManager] Loaded ${this.plugins.size} plugins`);
        } catch (err) {
            console.error('[PluginManager] Failed to load plugins:', err);
        }
    }

    private async loadInstalledPlugin(fileId: string): Promise<boolean> {
        const filePath = joinPath(this.pluginBasePath, fileId);
        const code = await fsReadText(filePath);
        let reason: PluginLoadFailureReason;

        if (code === null) {
            reason = 'read-failed';
        } else if (!code.trim()) {
            reason = 'empty-script';
        } else {
            try {
                const sourceHash = await computeHash(code);
                if (!this.getPluginsBySourceHash(sourceHash).length) {
                    const parsed = await this.parsePluginCode(code, sourceHash, filePath);
                    if (parsed.reason) {
                        this.recordLoadFailure(fileId, parsed.reason, code);
                        return false;
                    }
                    for (const loaded of parsed.plugins) {
                        if (!this.plugins.has(loaded.hash)) this.plugins.set(loaded.hash, loaded);
                    }
                }
                this.loadFailures.delete(fileId);
                return true;
            } catch {
                reason = 'initialization-failed';
            }
        }

        this.recordLoadFailure(fileId, reason, code);
        return false;
    }

    private recordLoadFailure(
        fileId: string,
        reason: PluginLoadFailureReason,
        code: string | null,
    ): void {
        const name = code ? resolveLxSourceName(code) : this.loadFailures.get(fileId)?.sourceName;
        this.loadFailures.set(fileId, {
            fileId,
            sourceName: typeof name === 'string' ? name.slice(0, 100) : undefined,
            reason,
        });
    }

    /** 解析洛雪插件代码（每文件一个 Worker 宿主） */
    private async parsePluginCode(
        code: string,
        sourceHash: string,
        filePath: string,
    ): Promise<IPluginParseResult> {
        let candidate: LxPluginHost | undefined;
        try {
            const host = new LxPluginHost({
                onDiagnostic: (entry) => logLxDiagnostic(sourceHash, entry),
                onUpdateAlert: () => this.flushUpdateAlerts(),
            });
            candidate = host;
            const rawDelegates = await host.initialize(code);
            if (!rawDelegates.length) {
                host.terminate();
                return { plugins: [], reason: 'invalid-script' };
            }

            const resolvedSourceName = resolveLxSourceName(code, filePath);

            const plugins = rawDelegates.map((raw) => {
                const platform = String(raw.platform ?? '');
                const hash = `${sourceHash}:${platform}`;
                const delegate = {
                    ...(raw as any),
                    hash,
                    path: filePath,
                    sourceHash,
                    sourceName: resolvedSourceName,
                } as IPlugin.IPluginDelegate;
                return {
                    hash,
                    sourceHash,
                    host,
                    instance: null as any,
                    delegate,
                    filePath,
                };
            });
            return { plugins };
        } catch (error) {
            candidate?.terminate();
            const failure = describeLxFailure(
                error,
                candidate ? 'script-error' : 'worker-unavailable',
            );
            logLxDiagnostic(sourceHash, {
                event: 'worker-error',
                level: 'warn',
                failure,
            });
            const reason: PluginLoadFailureReason =
                failure.code === 'timeout'
                    ? 'timeout'
                    : failure.code === 'invalid-response'
                      ? 'invalid-script'
                      : failure.code === 'worker-unavailable' || failure.code === 'worker-stopped'
                        ? 'worker-unavailable'
                        : 'initialization-failed';
            return { plugins: [], reason };
        }
    }

    // ─── 插件调用核心 ───

    /**
     * 统一的插件方法调用入口。
     * 1. 通过 hash 或 platform 查找插件实例
     * 2. beforeCall 清洗参数
     * 3. 调用插件方法（内建插件直调；洛雪插件走 Worker）
     * 4. afterCall 标准化返回值
     */
    public async callPluginMethod(params: ICallPluginMethodParams): Promise<any> {
        await this.pluginsReadyPromise;

        const { hash, platform, method, args, timeoutMs, signal } = params;
        throwIfLxCancelled(signal);

        // 支持通过 hash 或 platform 查找
        let loaded: ILoadedPlugin | undefined;
        if (hash) {
            loaded = this.plugins.get(hash);
        } else if (platform) {
            loaded = this.findPluginByPlatform(platform);
        }

        if (!loaded) {
            throw new LxRuntimeError({ code: 'plugin-not-found' });
        }

        const pluginPlatform = loaded.delegate.platform;
        const normalizer = methodNormalizers[method];

        // 检查插件是否实现了该方法
        const implemented = loaded.host
            ? loaded.delegate.supportedMethod?.includes(method)
            : typeof (loaded.instance as any)?.[method] === 'function';
        if (!implemented) {
            // 使用默认返回值（如有）
            if (normalizer?.defaultResult) {
                return normalizer.defaultResult(args);
            }
            throw new Error(
                `[PluginManager] Method ${method} not implemented by ${pluginPlatform}`,
            );
        }

        // beforeCall：清洗输入参数
        let processedArgs: any[] = [...args];
        if (normalizer?.beforeCall) {
            processedArgs = normalizer.beforeCall(processedArgs);
        }

        // 调用插件方法
        let result: any;
        if (loaded.host) {
            result = await loaded.host.callMethod(
                pluginPlatform,
                method,
                processedArgs,
                timeoutMs,
                signal,
            );
        } else {
            result = await (loaded.instance as any)[method].apply(loaded.instance, processedArgs);
        }
        throwIfLxCancelled(signal);

        // afterCall：标准化输出
        if (normalizer?.afterCall) {
            result = normalizer.afterCall(result, pluginPlatform, args);
        }

        return result;
    }

    // ─── 安装/卸载/更新 ───

    /** 安装洛雪插件：支持 URL（http/https）或本地 .js 文件 */
    public async installPlugin(urlOrPath: string): Promise<{ success: boolean; message?: string }> {
        return this.runMutation(() => this.installPluginInternal(urlOrPath));
    }

    private async installPluginInternal(
        urlOrPath: string,
    ): Promise<{ success: boolean; message?: string }> {
        await this.pluginsReadyPromise;

        if (!urlOrPath) {
            return { success: false, message: 'Empty plugin path' };
        }

        try {
            let code: string;

            if (urlOrPath.startsWith('http://') || urlOrPath.startsWith('https://')) {
                // 远程下载（添加随机参数防止缓存）
                code = await this.downloadText(this.addRandomHash(urlOrPath));
            } else {
                // 本地文件
                const content = await fsReadText(urlOrPath);
                if (content === null) {
                    return { success: false, message: 'Unable to read plugin file' };
                }
                code = content;
            }

            return await this.installCode(code, urlOrPath);
        } catch (err: any) {
            console.error('[PluginManager] Install failed:', err);
            return { success: false, message: err?.message ?? 'Unknown error' };
        }
    }

    /** 直接以代码内容安装（WebView2 拖拽无真实路径时的入口） */
    public async installPluginFromCode(
        code: string,
    ): Promise<{ success: boolean; message?: string }> {
        return this.runMutation(() => this.installPluginFromCodeInternal(code));
    }

    private async installPluginFromCodeInternal(
        code: string,
    ): Promise<{ success: boolean; message?: string }> {
        await this.pluginsReadyPromise;

        try {
            return await this.installCode(code);
        } catch (err: any) {
            console.error('[PluginManager] Install from code failed:', err);
            return { success: false, message: err?.message ?? 'Unknown error' };
        }
    }

    /** 安装核心：支持多个音源共存、同名音源更新、写盘、解析、注册 */
    private async installCode(
        code: string,
        originalUrlOrPath?: string,
    ): Promise<{ success: boolean; message?: string }> {
        const sourceHash = await computeHash(code);
        if (!sourceHash) {
            return { success: false, message: 'Empty plugin code' };
        }

        // 检查是否已安装相同哈希的插件
        if (this.getPluginsBySourceHash(sourceHash).length > 0) {
            return { success: false, message: 'Plugin already installed' };
        }

        // 写入文件
        const fileName = `${nanoid()}.js`;
        const filePath = joinPath(this.pluginBasePath, fileName);
        await fsWriteText(filePath, code);

        // 在 Worker 中执行（使用真实路径，避免重复执行）
        const { plugins: loadedPlugins } = await this.parsePluginCode(code, sourceHash, filePath);
        if (!loadedPlugins.length) {
            await fsRemove(filePath);
            return { success: false, message: 'Failed to parse plugin' };
        }

        let registered = false;
        try {
            const resolvedSourceName =
                loadedPlugins[0].delegate.sourceName ||
                resolveLxSourceName(code, originalUrlOrPath || '');
            const skipVersionCheck = await this.getConfigByKey('plugin.notCheckPluginVersion');
            const sameNamedEntries = Array.from(this.plugins.values()).filter(
                (p) => !this.isBuiltinPlugin(p) && p.delegate.sourceName === resolvedSourceName,
            );

            if (sameNamedEntries.length > 0) {
                // 同版可重新导入修正版脚本；默认禁止降级。
                const existingVersion = sameNamedEntries[0].delegate.version;
                const nextVersion = loadedPlugins[0].delegate.version;
                if (
                    !skipVersionCheck &&
                    existingVersion &&
                    nextVersion &&
                    compare(existingVersion, nextVersion, '>')
                ) {
                    return {
                        success: false,
                        message: `Existing version ${existingVersion} > ${nextVersion}`,
                    };
                }
            }

            // 先摘除旧实例并终止 Worker，再异步删文件；同名替换之间不留并发注册的间隙。
            for (const group of this.groupPluginsBySource(sameNamedEntries)) {
                await this.removeRollbackForSourceHash(group[0].sourceHash);
                void this.removePluginFile(group[0]);
                for (const loaded of group) {
                    this.plugins.delete(loaded.hash);
                }
            }
            for (const loaded of loadedPlugins) {
                this.plugins.set(loaded.hash, loaded);
            }
            registered = true;
        } finally {
            if (!registered) {
                loadedPlugins[0].host?.terminate();
                await fsRemove(filePath);
            }
        }

        // 新安装的音源默认设为当前激活音源
        (globalThis as any).__anheActiveSourceHash = sourceHash;
        try {
            await this.setConfigByKey('plugin.activeSourceHash', sourceHash);
        } catch {
            /* 忽略配置保存异常 */
        }

        this.onPluginListChanged();
        return { success: true };
    }

    /** 卸载插件或音源脚本 */
    public async uninstallPlugin(
        hashOrSourceHash: string,
    ): Promise<{ success: boolean; message?: string }> {
        return this.runMutation(() => this.uninstallPluginInternal(hashOrSourceHash));
    }

    private async uninstallPluginInternal(
        hashOrSourceHash: string,
    ): Promise<{ success: boolean; message?: string }> {
        await this.pluginsReadyPromise;

        let loaded = this.plugins.get(hashOrSourceHash);
        if (!loaded) {
            const bySource = this.getPluginsBySourceHash(hashOrSourceHash);
            if (bySource.length > 0) {
                loaded = bySource[0];
            }
        }
        if (!loaded) {
            return { success: false, message: 'Plugin not found' };
        }
        const sourceGroup = this.getPluginsBySourceHash(loaded.sourceHash);
        if (sourceGroup.some((item) => this.isBuiltinPlugin(item))) {
            return { success: false, message: 'Cannot uninstall builtin plugin' };
        }

        // 先把文件移出扫描目录；移动/删除都失败时保持当前插件不变。
        try {
            await this.retirePluginFile(loaded.filePath);
        } catch (err) {
            console.error('[PluginManager] Failed to remove plugin file:', err);
            return { success: false, message: 'Failed to remove plugin file' };
        }
        this.terminateSourceGroupHosts(sourceGroup);
        await this.removeRollbackForSourceHash(loaded.sourceHash);

        const nextMeta = { ...this.pluginMeta };
        for (const item of sourceGroup) {
            // 清除 meta
            delete nextMeta[item.hash];

            // 移除记录
            this.plugins.delete(item.hash);
        }
        this.pluginMeta = nextMeta;
        await this.writeMetaOrThrow(nextMeta).catch((err) => {
            console.error('[PluginManager] Failed to save plugin meta:', err);
        });

        // 如果卸载的是当前激活音源，自动切换到下一个可用音源
        if ((globalThis as any).__anheActiveSourceHash === loaded.sourceHash) {
            const remainingNonBuiltin = Array.from(this.plugins.values()).filter(
                (p) => !this.isBuiltinPlugin(p),
            );
            const nextActive = remainingNonBuiltin[0]?.sourceHash || '';
            (globalThis as any).__anheActiveSourceHash = nextActive;
            try {
                await this.setConfigByKey('plugin.activeSourceHash', nextActive);
            } catch {
                // 忽略异常
            }
        }

        this.onPluginListChanged();
        return { success: true };
    }

    /** 更新单个插件：先下载验证新版本，成功后再替换旧版本 */
    public async updatePlugin(hash: string): Promise<{ success: boolean; message?: string }> {
        return this.runMutation(() => this.updatePluginInternal(hash));
    }

    private async updatePluginInternal(
        hash: string,
    ): Promise<{ success: boolean; message?: string }> {
        await this.pluginsReadyPromise;

        const loaded = this.plugins.get(hash);
        if (!loaded) {
            return { success: false, message: 'Plugin not found' };
        }

        const sourceGroup = this.getPluginsBySourceHash(loaded.sourceHash);
        const srcUrl = sourceGroup.find((it) => it.delegate.srcUrl)?.delegate.srcUrl;
        if (!srcUrl) {
            return { success: false, message: 'Plugin has no srcUrl for update' };
        }

        let candidateHost: LxPluginHost | null = null;
        let candidateStagingPath: string | undefined;
        let candidateFinalPath: string | undefined;
        let newBackupPath: string | undefined;
        let committed = false;

        try {
            // 先下载并在隔离沙箱验证新版本
            const newCode = await this.downloadText(this.addRandomHash(srcUrl));
            const newSourceHash = await computeHash(newCode);

            if (!newSourceHash || newSourceHash === loaded.sourceHash) {
                return { success: false, message: 'No update available' };
            }

            const finalPath = joinPath(this.pluginBasePath, `${nanoid()}.js`);
            candidateFinalPath = finalPath;
            const { plugins: testPlugins } = await this.parsePluginCode(
                newCode,
                newSourceHash,
                finalPath,
            );
            if (!testPlugins.length) {
                return { success: false, message: 'Failed to parse new plugin version' };
            }
            candidateHost = testPlugins[0].host;

            // 版本比较（如有版本号，可通过配置跳过）
            const skipVersionCheck =
                (await this.getConfigByKey('plugin.notCheckPluginVersion')) ?? false;
            if (!skipVersionCheck) {
                for (const current of sourceGroup) {
                    const next = testPlugins.find(
                        (it) => it.delegate.platform === current.delegate.platform,
                    );
                    if (
                        current.delegate.version &&
                        next?.delegate.version &&
                        compare(current.delegate.version, next.delegate.version, '>=')
                    ) {
                        return {
                            success: false,
                            message: `Current ${current.delegate.version} >= new ${next.delegate.version}`,
                        };
                    }
                }
            }

            if (
                this.plugins.get(hash) !== loaded ||
                this.getPluginsBySourceHash(newSourceHash).length
            ) {
                return { success: false, message: 'Plugin changed while updating' };
            }

            // 候选先落盘到隐藏暂存目录，避免更新中断时被启动扫描当成已安装音源。
            await fsMkdir(this.stagingBasePath);
            const stagingPath = joinPath(this.stagingBasePath, `${nanoid()}.js`);
            candidateStagingPath = stagingPath;
            await fsWriteText(stagingPath, newCode);

            // 在切换前保存当前可用版本及其完整 meta，失败时仍可恢复。
            const snapshot = await this.createRollbackSnapshot(sourceGroup, loaded.sourceHash);
            newBackupPath = snapshot.backupPath;
            const replacedRollbackEntry = this.rollbackManifest.entries[loaded.sourceHash];
            const nextManifest = withRollbackEntry(
                this.rollbackManifest,
                newSourceHash,
                snapshot.entry,
            );

            const nextMeta = migratePluginMetaForSourceGroup(
                this.pluginMeta,
                sourceGroup.map((item) => ({
                    hash: item.hash,
                    platform: item.delegate.platform,
                })),
                testPlugins.map((item) => ({
                    hash: item.hash,
                    platform: item.delegate.platform,
                })),
            );

            await this.commitSourceGroupReplacement({
                currentGroup: sourceGroup,
                nextGroup: testPlugins,
                nextSourceHash: newSourceHash,
                nextMeta,
                nextManifest,
                candidateStagingPath: stagingPath,
                candidateFinalPath: finalPath,
                wasActive: (globalThis as any).__anheActiveSourceHash === loaded.sourceHash,
                replacedRollbackEntry,
            });

            committed = true;
            candidateHost = null;
            candidateStagingPath = undefined;
            return { success: true };
        } catch (err: any) {
            console.error('[PluginManager] Update failed:', err);
            return { success: false, message: err?.message ?? 'Unknown error' };
        } finally {
            candidateHost?.terminate();
            if (candidateStagingPath) await fsRemove(candidateStagingPath);
            if (!committed && candidateFinalPath) {
                await this.retirePluginFile(candidateFinalPath).catch(() => {});
            }
            if (!committed && newBackupPath) await fsRemove(newBackupPath);
        }
    }

    /** 查询当前音源是否保留了一代可回退版本。 */
    public async getPluginRollbackInfo(sourceHash: string): Promise<IPluginRollbackInfo> {
        await this.pluginsReadyPromise;

        const loaded = this.plugins.get(sourceHash) ?? this.getPluginsBySourceHash(sourceHash)[0];
        if (!loaded || this.isBuiltinPlugin(loaded)) {
            return { available: false };
        }

        const entry = this.rollbackManifest.entries[loaded.sourceHash];
        if (!entry || !isSafeRollbackFileName(entry.backupFileName)) {
            return { available: false };
        }

        const backupPath = joinPath(this.backupBasePath, entry.backupFileName);
        if (!(await fsIsFile(backupPath))) {
            return { available: false };
        }

        return {
            available: true,
            sourceHash: entry.previousSourceHash,
            version: entry.previousVersion,
        };
    }

    /** 回退到本地保存的上一版；不发起任何网络下载。 */
    public async rollbackPlugin(
        sourceHash: string,
    ): Promise<{ success: boolean; message?: string; version?: string }> {
        return this.runMutation(() => this.rollbackPluginInternal(sourceHash));
    }

    private async rollbackPluginInternal(
        sourceHash: string,
    ): Promise<{ success: boolean; message?: string; version?: string }> {
        await this.pluginsReadyPromise;

        const loaded = this.plugins.get(sourceHash) ?? this.getPluginsBySourceHash(sourceHash)[0];
        if (!loaded) {
            return { success: false, message: 'Plugin not found' };
        }

        const currentGroup = this.getPluginsBySourceHash(loaded.sourceHash);
        if (currentGroup.some((item) => this.isBuiltinPlugin(item))) {
            return { success: false, message: 'Cannot rollback builtin plugin' };
        }

        const entry = this.rollbackManifest.entries[loaded.sourceHash];
        if (!entry) {
            return { success: false, message: 'No previous version available' };
        }
        if (!isSafeRollbackFileName(entry.backupFileName)) {
            return { success: false, message: 'Invalid rollback backup' };
        }

        let candidateHost: LxPluginHost | null = null;
        let candidateStagingPath: string | undefined;
        let candidateFinalPath: string | undefined;
        let newBackupPath: string | undefined;
        let committed = false;

        try {
            const backupPath = joinPath(this.backupBasePath, entry.backupFileName);
            const backupCode = await fsReadText(backupPath);
            if (backupCode === null) {
                return { success: false, message: 'Rollback backup is missing' };
            }

            const restoredSourceHash = await computeHash(backupCode);
            if (restoredSourceHash !== entry.previousSourceHash) {
                return { success: false, message: 'Rollback backup checksum mismatch' };
            }
            if (this.getPluginsBySourceHash(restoredSourceHash).length > 0) {
                return { success: false, message: 'Previous version is already installed' };
            }

            // 备份脚本也必须在隔离沙箱中重新验证，损坏的备份不能替换当前版本。
            const finalPath = joinPath(this.pluginBasePath, `${nanoid()}.js`);
            candidateFinalPath = finalPath;
            const { plugins: restoredPlugins } = await this.parsePluginCode(
                backupCode,
                restoredSourceHash,
                finalPath,
            );
            if (!restoredPlugins.length) {
                return { success: false, message: 'Failed to parse rollback backup' };
            }
            candidateHost = restoredPlugins[0].host;

            await fsMkdir(this.stagingBasePath);
            const stagingPath = joinPath(this.stagingBasePath, `${nanoid()}.js`);
            candidateStagingPath = stagingPath;
            await fsWriteText(stagingPath, backupCode);

            // 回退同样保留一代：当前版本成为新的上一版，可再次切回。
            const snapshot = await this.createRollbackSnapshot(currentGroup, loaded.sourceHash);
            newBackupPath = snapshot.backupPath;
            const replacedRollbackEntry = this.rollbackManifest.entries[loaded.sourceHash];
            const nextManifest = withRollbackEntry(
                this.rollbackManifest,
                restoredSourceHash,
                snapshot.entry,
            );

            const wasActive = (globalThis as any).__anheActiveSourceHash === loaded.sourceHash;
            const nextMeta = restorePluginMetaForSourceGroup(
                this.pluginMeta,
                currentGroup.map((item) => ({
                    hash: item.hash,
                    platform: item.delegate.platform,
                })),
                restoredPlugins.map((item) => ({
                    hash: item.hash,
                    platform: item.delegate.platform,
                })),
                entry.previousMeta,
                { forceEnabled: wasActive },
            );

            await this.commitSourceGroupReplacement({
                currentGroup,
                nextGroup: restoredPlugins,
                nextSourceHash: restoredSourceHash,
                nextMeta,
                nextManifest,
                candidateStagingPath: stagingPath,
                candidateFinalPath: finalPath,
                wasActive,
                replacedRollbackEntry,
            });

            committed = true;
            candidateHost = null;
            candidateStagingPath = undefined;
            return {
                success: true,
                version:
                    restoredPlugins.find((item) => item.delegate.version)?.delegate.version ??
                    entry.previousVersion,
            };
        } catch (err: any) {
            console.error('[PluginManager] Rollback failed:', err);
            return { success: false, message: err?.message ?? 'Unknown error' };
        } finally {
            candidateHost?.terminate();
            if (candidateStagingPath) await fsRemove(candidateStagingPath);
            if (!committed && candidateFinalPath) {
                await this.retirePluginFile(candidateFinalPath).catch(() => {});
            }
            if (!committed && newBackupPath) await fsRemove(newBackupPath);
        }
    }

    /** 批量更新全部插件 */
    public async updateAllPlugins(): Promise<{ updated: number; failed: number }> {
        await this.pluginsReadyPromise;

        let updated = 0;
        let failed = 0;

        // 收集需要更新的插件（有 srcUrl 的非内建插件）
        const updatable: ILoadedPlugin[] = [];
        const seenSourceHashes = new Set<string>();
        for (const loaded of this.plugins.values()) {
            if (
                loaded.delegate.srcUrl &&
                !this.isBuiltinPlugin(loaded) &&
                !seenSourceHashes.has(loaded.sourceHash)
            ) {
                updatable.push(loaded);
                seenSourceHashes.add(loaded.sourceHash);
            }
        }

        for (const loaded of updatable) {
            const result = await this.updatePlugin(loaded.hash);
            if (result.success) {
                updated++;
            } else {
                failed++;
            }
        }

        return { updated, failed };
    }

    // ─── 歌词 / 音源适配器 ───

    /** getMediaSource 适配器（含音质回退、重试和音源重定向） */
    public async getMediaSource(
        params: IGetMediaSourceAdapterParams,
    ): Promise<IGetMediaSourceResult | null> {
        await this.pluginsReadyPromise;
        throwIfLxCancelled(params.signal);

        const deadline =
            performance.now() +
            boundedTimeout(params.budgetMs, LX_MEDIA_BUDGET_MS, LX_MEDIA_BUDGET_MS);
        let resolvedHash = params.exactSource
            ? params.hash
            : this.resolveSourceRedirectHash(params.hash);
        let musicItem = params.musicItem;
        const target = this.plugins.get(resolvedHash)?.delegate;
        const original = this.plugins.get(params.hash)?.delegate;
        if (
            resolvedHash !== params.hash &&
            target &&
            !canReuseMusicId(musicItem.platform, target, original)
        ) {
            // 未匹配到目标平台曲目时保留原平台解析，不能只改 platform 后提交原曲 ID。
            const matched = await findMatchingMusicOnPlugin(
                musicItem,
                target,
                Math.min(6_000, Math.floor(deadline - performance.now())),
                (p) => this.callPluginMethod(p),
                params.signal,
            ).catch((): null => null);
            throwIfLxCancelled(params.signal);
            if (matched) musicItem = matched;
            else resolvedHash = params.hash;
        }
        const lxQualities = this.plugins.get(resolvedHash)?.delegate.lxQualities;
        const remaining = () => Math.max(1, Math.floor(deadline - performance.now()));
        params.onPluginAttempt?.(resolvedHash);
        const result = await withLxTimeout(
            getMediaSourceAdapter(
                {
                    ...params,
                    hash: resolvedHash,
                    musicItem,
                    lxQualities,
                    budgetMs: remaining(),
                },
                (p) => this.callPluginMethod(p),
            ),
            remaining(),
            params.signal,
        );
        if (!result) return null;
        return {
            ...result,
            resolvedPluginHash: resolvedHash,
            ...(resolvedHash !== params.hash && target && musicItem !== params.musicItem
                ? { sourcePlatform: target.platform, sourceMusic: musicItem }
                : {}),
        };
    }

    /** getLyric 适配器（含本地文件、插件、lrcUrl、自动匹配多步回退） */
    public async getLyric(musicItem: IMusic.IMusicItem): Promise<ILyric.ILyricSource | null> {
        await this.pluginsReadyPromise;

        return getLyricAdapterWeb(
            { musicItem },
            {
                callPluginMethod: (p) => this.callPluginMethod(p as any),
                mediaMeta: {
                    getDownloadData: async (platform, musicId) => {
                        const mod = (window as any)[META_KEY];
                        const meta = await mod?.getMeta?.(platform, musicId);
                        return meta?.downloadData ?? null;
                    },
                    getAssociatedLyric: async (platform, musicId) => {
                        const mod = (window as any)[META_KEY];
                        const meta = await mod?.getMeta?.(platform, musicId);
                        return meta?.associatedLyric ?? null;
                    },
                    setMeta: async (platform, musicId, patch) => {
                        const mod = (window as any)[META_KEY];
                        await mod?.setMeta?.(platform, musicId, patch);
                    },
                },
                musicItemProvider: {
                    getRawMusicItem: async (platform, musicId) => {
                        const mod = (window as any)[SHEET_KEY];
                        return (await mod?.getRawMusicItem?.(platform, musicId)) ?? null;
                    },
                },
                listLyricSearchPlugins: () => this.listLyricSearchPlugins(),
                isAutoMatchEnabled: async () =>
                    (await this.getConfigByKey('lyric.autoMatch')) !== false,
            },
        );
    }

    /**
     * 解析音源重定向：检查源插件是否设置了 sourceRedirectPlatform，
     * 如果目标插件存在且支持 getMediaSource，则返回目标插件的 hash。
     * 只做一层重定向（不递归），避免循环。
     */
    private resolveSourceRedirectHash(hash: string): string {
        const meta = this.pluginMeta[hash];
        const redirectPlatform = meta?.sourceRedirectPlatform;
        if (!redirectPlatform) return hash;

        const target = this.findPluginByPlatform(redirectPlatform);
        if (!target || this.pluginMeta[target.hash]?.enabled === false) return hash;

        // 目标插件必须支持 getMediaSource
        const targetSupports = target.host
            ? target.delegate.supportedMethod?.includes('getMediaSource')
            : typeof (target.instance as any)?.getMediaSource === 'function';
        if (!targetSupports) return hash;

        // 避免重定向到自身
        if (target.hash === hash) return hash;

        return target.hash;
    }

    // ─── 查询 ───

    /** 获取所有插件的 delegate 列表 */
    public async getAllPlugins(): Promise<IPlugin.IPluginDelegate[]> {
        await this.pluginsReadyPromise;
        return this.getAllPluginDelegates();
    }

    /** 同步获取首帧缓存（localStorage 镜像），供渲染层 setup 阶段使用 */
    public getCachedPlugins(): IPlugin.IPluginDelegate[] | null {
        try {
            const raw = localStorage.getItem(PLUGIN_CACHE_STORAGE_KEY);
            if (!raw) return null;
            const data = JSON.parse(raw);
            return Array.isArray(data?.plugins) ? data.plugins : null;
        } catch {
            return null;
        }
    }

    /** 插件列表变更监听，返回注销函数 */
    public addChangeListener(cb: (plugins: IPlugin.IPluginDelegate[]) => void): () => void {
        this.changeListeners.add(cb);
        return () => {
            this.changeListeners.delete(cb);
        };
    }

    public addUpdateAlertListener(cb: UpdateAlertListener): () => void {
        this.updateAlertListeners.add(cb);
        this.flushUpdateAlerts();
        return () => this.updateAlertListeners.delete(cb);
    }

    private flushUpdateAlerts(): void {
        if (!this.updateAlertListeners.size) return;
        for (const { host, delegate } of this.plugins.values()) {
            const notice = host?.takeUpdateAlert();
            if (!notice) continue;
            const sourceName = (delegate.sourceName || '').slice(0, 100);
            for (const cb of this.updateAlertListeners) {
                try {
                    cb({ sourceName, log: notice.log });
                } catch {
                    // 更新提示不影响音源安装或播放。
                }
            }
        }
    }

    /** 通过 platform 查找插件，优先当前激活音源 */
    private findPluginByPlatform(platform: string): ILoadedPlugin | undefined {
        const activeSourceHash = (globalThis as any).__anheActiveSourceHash;
        if (activeSourceHash) {
            for (const loaded of this.plugins.values()) {
                if (
                    loaded.sourceHash === activeSourceHash &&
                    matchesPluginPlatform(loaded.delegate, platform)
                ) {
                    return loaded;
                }
            }
        }
        for (const loaded of this.plugins.values()) {
            if (
                matchesPluginPlatform(loaded.delegate, platform) &&
                this.pluginMeta[loaded.hash]?.enabled !== false
            ) {
                return loaded;
            }
        }
        for (const loaded of this.plugins.values()) {
            if (matchesPluginPlatform(loaded.delegate, platform)) {
                return loaded;
            }
        }
        return undefined;
    }

    /**
     * 列出支持 lyric 搜索且已启用的插件平台名。
     * 供 lyricAdapter 的自动匹配（Step 5）枚举候选歌词源。
     */
    private listLyricSearchPlugins(): Array<{ platform: string }> {
        return this.listSearchPlugins('lyric');
    }

    /** 列出支持指定搜索类型且已启用的插件平台名 */
    private listSearchPlugins(searchType: 'music' | 'lyric'): Array<{ platform: string }> {
        const result: Array<{ platform: string }> = [];
        for (const loaded of this.plugins.values()) {
            const { delegate, hash } = loaded;
            if (
                delegate.supportedMethod?.includes('search') &&
                delegate.supportedSearchType?.includes(searchType as any) &&
                this.pluginMeta[hash]?.enabled !== false
            ) {
                result.push({ platform: delegate.platform });
            }
        }
        return result;
    }

    /** 通过多个 platform 查找插件，并按源文件去重 */
    private findPluginsByPlatforms(platforms: string[]): ILoadedPlugin[] {
        const result = new Map<string, ILoadedPlugin>();
        for (const platform of platforms) {
            const loaded = this.findPluginByPlatform(platform);
            if (loaded) {
                result.set(loaded.hash, loaded);
            }
        }
        return Array.from(result.values());
    }

    /** 获取同一源文件生成的所有插件实例 */
    private getPluginsBySourceHash(sourceHash: string): ILoadedPlugin[] {
        return Array.from(this.plugins.values()).filter(
            (loaded) => loaded.sourceHash === sourceHash,
        );
    }

    /** 将插件按源文件分组 */
    private groupPluginsBySource(plugins: ILoadedPlugin[]): ILoadedPlugin[][] {
        const groups = new Map<string, ILoadedPlugin[]>();
        for (const plugin of plugins) {
            const group = groups.get(plugin.sourceHash) ?? [];
            group.push(...this.getPluginsBySourceHash(plugin.sourceHash));
            groups.set(plugin.sourceHash, Array.from(new Set(group)));
        }
        return Array.from(groups.values());
    }

    /** 判断是否为内建插件 */
    private isBuiltinPlugin(loaded: ILoadedPlugin): boolean {
        return this.builtinPlugins.has(loaded.delegate.platform);
    }

    // ─── Meta 管理 ───

    /** 获取全部插件 meta */
    public async getAllPluginMeta(): Promise<IPluginMetaAll> {
        await this.pluginsReadyPromise;
        return this.pluginMeta;
    }

    /** 设置插件 meta */
    public async setPluginMeta(hash: string, meta: Partial<IPlugin.IPluginMeta>): Promise<void> {
        return this.runMutation(() => this.setPluginMetaInternal(hash, meta));
    }

    private async setPluginMetaInternal(
        hash: string,
        meta: Partial<IPlugin.IPluginMeta>,
    ): Promise<void> {
        await this.pluginsReadyPromise;
        const nextMeta = {
            ...this.pluginMeta,
            [hash]: {
                ...this.pluginMeta[hash],
                ...meta,
            },
        };
        await this.writeMetaOrThrow(nextMeta);
        this.pluginMeta = nextMeta;
    }

    /** 批量设置插件 meta（单次落盘） */
    public async batchSetPluginMeta(
        updates: Array<{ hash: string; meta: Partial<IPlugin.IPluginMeta> }>,
    ): Promise<void> {
        return this.runMutation(() => this.batchSetPluginMetaInternal(updates));
    }

    private async batchSetPluginMetaInternal(
        updates: Array<{ hash: string; meta: Partial<IPlugin.IPluginMeta> }>,
    ): Promise<void> {
        await this.pluginsReadyPromise;
        const nextMeta = { ...this.pluginMeta };
        for (const { hash, meta } of updates) {
            nextMeta[hash] = {
                ...nextMeta[hash],
                ...meta,
            };
        }
        await this.writeMetaOrThrow(nextMeta);
        this.pluginMeta = nextMeta;
    }

    /** 加载 meta */
    private async loadMeta(): Promise<void> {
        try {
            const raw = await fsReadText(this.metaPath);
            this.pluginMeta = raw ? (JSON.parse(raw) ?? {}) : {};
        } catch (err) {
            console.error('[PluginManager] Failed to load plugin meta:', err);
            this.pluginMeta = {};
        }
    }

    /** 加载单代回退清单；损坏的清单按空处理，不影响正常音源加载。 */
    private async loadRollbackManifest(): Promise<void> {
        try {
            const raw = await fsReadText(this.rollbackManifestPath);
            this.rollbackManifest = parseRollbackManifest(raw);
        } catch (err) {
            console.error('[PluginManager] Failed to load rollback manifest:', err);
            this.rollbackManifest = createEmptyRollbackManifest();
        }
    }

    /** 初始化时清掉上次异常退出留下的候选文件，避免它们占空间或被误加载。 */
    private async cleanupStagingFiles(): Promise<void> {
        const files = await fsReadDir(this.stagingBasePath);
        for (const file of files) {
            if (file.startsWith('.') || !file.toLowerCase().endsWith('.js')) continue;
            await fsRemove(joinPath(this.stagingBasePath, file));
        }
    }

    /** 回退清单与插件 meta 都走 fs_write_file 的原子写；失败必须让调用方终止切换。 */
    private async saveRollbackManifestOrThrow(manifest: IPluginRollbackManifest): Promise<void> {
        await fsWriteText(this.rollbackManifestPath, serializeRollbackManifest(manifest));
    }

    private async writeMetaOrThrow(meta: IPluginMetaAll): Promise<void> {
        await fsWriteText(this.metaPath, JSON.stringify(meta));
    }

    /** 保存 meta */
    private async saveMeta(): Promise<void> {
        try {
            await this.writeMetaOrThrow(this.pluginMeta);
        } catch (err) {
            console.error('[PluginManager] Failed to save plugin meta:', err);
        }
    }

    /** 为没有 order 的插件分配默认值（按加载顺序递增） */
    private async assignDefaultOrder(): Promise<void> {
        let maxOrder = -1;
        for (const meta of Object.values(this.pluginMeta)) {
            if (meta?.order !== undefined && meta.order > maxOrder) {
                maxOrder = meta.order;
            }
        }

        let needSave = false;
        for (const loaded of this.plugins.values()) {
            if (this.pluginMeta[loaded.hash]?.order === undefined) {
                maxOrder++;
                this.pluginMeta[loaded.hash] = {
                    ...this.pluginMeta[loaded.hash],
                    order: maxOrder,
                };
                needSave = true;
            }
        }

        if (needSave) {
            await this.saveMeta();
        }
    }

    // ─── 缓存与通知 ───

    /** 获取全部 delegate（Map 插入顺序） */
    private getAllPluginDelegates(): IPlugin.IPluginDelegate[] {
        return Array.from(this.plugins.values()).map((p) => p.delegate);
    }

    /** 更新插件缓存（localStorage 同步镜像 + 磁盘文件） */
    private updateCache(): void {
        try {
            const cacheData = { plugins: this.getAllPluginDelegates() };
            const json = JSON.stringify(cacheData);

            try {
                localStorage.setItem(PLUGIN_CACHE_STORAGE_KEY, json);
            } catch {
                /* localStorage 不可用时忽略 */
            }

            if (this.cachePath) {
                fsWriteText(this.cachePath, json).catch(() => {});
            }
        } catch (err) {
            console.error('[PluginManager] Failed to update cache:', err);
        }
    }

    /** 插件列表变更时的统一处理 */
    private onPluginListChanged(): void {
        this.updateCache();
        this.flushUpdateAlerts();

        // 通知渲染层监听器
        const delegates = this.getAllPluginDelegates();
        this.changeListeners.forEach((cb) => {
            try {
                cb(delegates);
            } catch (err) {
                console.error('[PluginManager] Listener error:', err);
            }
        });
    }

    // ─── 内部工具 ───

    /** 只回滚仍属于本次操作的引用，避免覆盖其他已成功变更。 */
    private restorePluginStateIfOwned(
        expected: {
            plugins?: Map<string, ILoadedPlugin>;
            meta?: IPluginMetaAll;
            manifest?: IPluginRollbackManifest;
        },
        previous: {
            plugins: Map<string, ILoadedPlugin>;
            meta: IPluginMetaAll;
            manifest: IPluginRollbackManifest;
        },
    ): void {
        if (expected.plugins && this.plugins === expected.plugins) {
            this.plugins = previous.plugins;
        }
        if (expected.meta && this.pluginMeta === expected.meta) {
            this.pluginMeta = previous.meta;
        }
        if (expected.manifest && this.rollbackManifest === expected.manifest) {
            this.rollbackManifest = previous.manifest;
        }
    }

    /** 用新源文件实例替换当前源文件实例，生成新的 Map，避免原地改共享引用。 */
    private buildReplacedPluginMap(
        currentGroup: ILoadedPlugin[],
        nextGroup: ILoadedPlugin[],
    ): Map<string, ILoadedPlugin> {
        const nextPlugins = new Map(this.plugins);
        for (const current of currentGroup) {
            nextPlugins.delete(current.hash);
        }
        for (const next of nextGroup) {
            nextPlugins.set(next.hash, next);
        }
        return nextPlugins;
    }

    /**
     * 把旧插件文件移出扫描根目录。
     * 优先 rename 到隐藏暂存目录，rename 失败再严格删除；两者都失败才抛错。
     */
    private async retirePluginFile(filePath: string): Promise<void> {
        if (!filePath) return;

        await fsMkdir(this.stagingBasePath);
        const retiredPath = joinPath(this.stagingBasePath, `${nanoid()}.retired.js`);
        try {
            await fsRename(filePath, retiredPath);
        } catch {
            await fsRemoveStrict(filePath);
            return;
        }

        // 已经离开扫描根目录；删除失败时留给下次启动的 staging 清理。
        await fsRemove(retiredPath);
    }

    /**
     * 提交一次源文件替换。
     *
     * 候选文件、回退清单、最终 meta 都持久化后才切换内存引用；激活音源配置
     * 写入失败或旧文件无法移出扫描目录时，只回滚本次替换并恢复旧文件/旧配置。
     */
    private async commitSourceGroupReplacement(params: {
        currentGroup: ILoadedPlugin[];
        nextGroup: ILoadedPlugin[];
        nextSourceHash: string;
        nextMeta: IPluginMetaAll;
        nextManifest: IPluginRollbackManifest;
        candidateStagingPath: string;
        candidateFinalPath: string;
        wasActive: boolean;
        replacedRollbackEntry?: IPluginRollbackEntry;
    }): Promise<void> {
        const previousPlugins = this.plugins;
        const previousMeta = this.pluginMeta;
        const previousManifest = this.rollbackManifest;
        const previousActive = (globalThis as any).__anheActiveSourceHash ?? '';
        const nextPlugins = this.buildReplacedPluginMap(params.currentGroup, params.nextGroup);
        const mergedMeta = { ...previousMeta, ...params.nextMeta };
        let mergedMetaWritten = false;
        let manifestWritten = false;
        let finalMetaWritten = false;
        let configWritten = false;
        let renamed = false;
        let committed = false;

        try {
            await this.writeMetaOrThrow(mergedMeta);
            mergedMetaWritten = true;
            await this.saveRollbackManifestOrThrow(params.nextManifest);
            manifestWritten = true;
            await fsRename(params.candidateStagingPath, params.candidateFinalPath);
            renamed = true;

            this.plugins = nextPlugins;
            this.pluginMeta = params.nextMeta;
            this.rollbackManifest = params.nextManifest;

            await this.writeMetaOrThrow(params.nextMeta);
            finalMetaWritten = true;

            if (params.wasActive) {
                await this.setConfigByKeyOrThrow('plugin.activeSourceHash', params.nextSourceHash);
                configWritten = true;
                (globalThis as any).__anheActiveSourceHash = params.nextSourceHash;
            }

            // 旧文件必须先离开扫描根目录，之后才允许删除旧的 Worker 与备份记录。
            await this.retirePluginFile(params.currentGroup[0].filePath);
            committed = true;

            try {
                this.terminateSourceGroupHosts(params.currentGroup);
                await this.removeRollbackBackup(params.replacedRollbackEntry);
                this.onPluginListChanged();
            } catch (err) {
                console.error('[PluginManager] Post-commit cleanup failed:', err);
            }
        } catch (err) {
            if (!committed) {
                this.restorePluginStateIfOwned(
                    {
                        plugins: nextPlugins,
                        meta: params.nextMeta,
                        manifest: params.nextManifest,
                    },
                    {
                        plugins: previousPlugins,
                        meta: previousMeta,
                        manifest: previousManifest,
                    },
                );

                if (configWritten) {
                    try {
                        await this.setConfigByKeyOrThrow('plugin.activeSourceHash', previousActive);
                    } catch (configErr) {
                        console.error(
                            '[PluginManager] Failed to restore active source:',
                            configErr,
                        );
                    }
                    (globalThis as any).__anheActiveSourceHash = previousActive;
                }

                if (finalMetaWritten || mergedMetaWritten) {
                    await this.writeMetaOrThrow(previousMeta).catch(() => {});
                }
                if (manifestWritten) {
                    await this.saveRollbackManifestOrThrow(previousManifest).catch(() => {});
                }
                if (renamed) {
                    await this.retirePluginFile(params.candidateFinalPath).catch((cleanupErr) => {
                        console.error(
                            '[PluginManager] Failed to retire failed candidate:',
                            cleanupErr,
                        );
                    });
                }
            }
            throw err;
        }
    }

    /** 终止同一源文件生成的所有 Worker，不动文件。 */
    private terminateSourceGroupHosts(group: ILoadedPlugin[]): void {
        const hosts = new Set<LxPluginHost>();
        for (const item of group) {
            if (item.host) hosts.add(item.host);
        }
        hosts.forEach((host) => host.terminate());
    }

    /**
     * 把当前源文件与 meta 保存为上一版。
     * 备份文件使用 .lxbackup 扩展名并放在隐藏目录，启动扫描不会执行它。
     */
    private async createRollbackSnapshot(
        sourceGroup: ILoadedPlugin[],
        sourceHash: string,
    ): Promise<{ entry: IPluginRollbackEntry; backupPath: string }> {
        const sourcePath = sourceGroup.find((item) => item.filePath)?.filePath;
        if (!sourcePath) {
            throw new Error('Current plugin file is missing');
        }

        const code = await fsReadText(sourcePath);
        if (code === null) {
            throw new Error('Unable to read current plugin file');
        }
        const actualHash = await computeHash(code);
        if (actualHash !== sourceHash) {
            throw new Error('Current plugin file changed before rollback snapshot');
        }

        const backupFileName = `${sourceHash.slice(0, 16)}-${nanoid()}${PLUGIN_ROLLBACK_BACKUP_EXTENSION}`;
        const backupPath = joinPath(this.backupBasePath, backupFileName);
        await fsMkdir(this.backupBasePath);
        await fsWriteText(backupPath, code);

        const first = sourceGroup[0];
        return {
            backupPath,
            entry: {
                previousSourceHash: sourceHash,
                previousSourceName: first.delegate.sourceName || '自定义音源',
                previousVersion: first.delegate.version,
                backupFileName,
                previousMeta: extractPluginMetaForSourceGroup(
                    this.pluginMeta,
                    sourceGroup.map((item) => ({
                        hash: item.hash,
                        platform: item.delegate.platform,
                    })),
                ),
                createdAt: Date.now(),
            },
        };
    }

    /** 删除指定当前版本对应的上一版备份与清单记录。 */
    private async removeRollbackForSourceHash(sourceHash: string): Promise<void> {
        const { manifest, entry } = removeRollbackEntry(this.rollbackManifest, sourceHash);
        if (!entry) return;

        this.rollbackManifest = manifest;
        try {
            await this.saveRollbackManifestOrThrow(manifest);
        } catch (err) {
            console.error('[PluginManager] Failed to save rollback manifest:', err);
        }
        await this.removeRollbackBackup(entry);
    }

    /** 删除回退备份文件；文件名必须通过白名单校验，避免路径穿越。 */
    private async removeRollbackBackup(entry: IPluginRollbackEntry | undefined): Promise<void> {
        if (!entry || !isSafeRollbackFileName(entry.backupFileName)) return;
        await fsRemove(joinPath(this.backupBasePath, entry.backupFileName));
    }

    /** 删除插件文件 + 终止该源文件的 Worker 宿主 */
    private async removePluginFile(loaded: ILoadedPlugin): Promise<void> {
        this.terminateSourceGroupHosts(this.getPluginsBySourceHash(loaded.sourceHash));

        if (loaded.filePath) {
            try {
                await fsRemove(loaded.filePath);
            } catch (err) {
                console.error(
                    `[PluginManager] Failed to remove plugin file ${loaded.filePath}:`,
                    err,
                );
            }
        }
    }

    /** 音源下载也沿用原生网络策略，不在失败后换代理路径。 */
    private async downloadText(url: string): Promise<string> {
        const res = await tauriInvoke<{ statusCode: number; body: string } | null>('http_request', {
            url,
            options: { method: 'GET', timeout: 20_000 },
        });
        if (!res || typeof res.body !== 'string') {
            throw new LxRuntimeError({ code: 'invalid-response' });
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
            throw new LxRuntimeError(
                { code: 'http-status', status: res.statusCode },
                `HTTP ${res.statusCode}`,
            );
        }
        return res.body;
    }

    /** 在 URL 后添加随机参数，防止 CDN/浏览器缓存 */
    private addRandomHash(url: string): string {
        try {
            const urlObj = new URL(url);
            urlObj.searchParams.set('_t', Date.now().toString());
            return urlObj.toString();
        } catch {
            // 非法 URL，原样返回
            return url;
        }
    }

    /** 读取应用配置项（如 plugin.notCheckPluginVersion、lyric.autoMatch） */
    private async getConfigByKey(key: string): Promise<any> {
        try {
            const mod = (window as any)[APP_CONFIG_KEY];
            const config = await mod?.syncConfig?.();
            return config?.[key];
        } catch {
            return undefined;
        }
    }

    /** 写入应用配置项 */
    private async setConfigByKeyOrThrow(key: string, value: any): Promise<void> {
        await tauriInvoke('app_config_set', {
            config: {
                [key]: value,
            },
        });
    }

    /** 写入应用配置项（非关键路径失败只记录日志） */
    private async setConfigByKey(key: string, value: any): Promise<void> {
        try {
            await this.setConfigByKeyOrThrow(key, value);
        } catch (err) {
            console.error('[PluginManager] Failed to save app config:', err);
        }
    }

    /** 设置当前激活的音源源文件哈希 */
    public async setActiveSourceHash(sourceHash: string): Promise<void> {
        return this.runMutation(() => this.setActiveSourceHashInternal(sourceHash));
    }

    private async setActiveSourceHashInternal(sourceHash: string): Promise<void> {
        const previous = (globalThis as any).__anheActiveSourceHash ?? '';
        (globalThis as any).__anheActiveSourceHash = sourceHash;
        try {
            await this.setConfigByKeyOrThrow('plugin.activeSourceHash', sourceHash);
        } catch (err) {
            (globalThis as any).__anheActiveSourceHash = previous;
            throw err;
        }
        this.onPluginListChanged();
    }

    /** 获取当前激活的音源源文件哈希 */
    public async getActiveSourceHash(): Promise<string> {
        return (
            (globalThis as any).__anheActiveSourceHash ??
            (await this.getConfigByKey('plugin.activeSourceHash')) ??
            ''
        );
    }
}

// ─── 注册 ───

export function registerTauriPluginManagerBridge(): void {
    const service = new TauriPluginManagerService();

    const mod = {
        callPluginMethod: (params: ICallPluginMethodParams) => service.callPluginMethod(params),
        installPlugin: (urlOrPath: string) => service.installPlugin(urlOrPath),
        installPluginFromCode: (code: string) => service.installPluginFromCode(code),
        uninstallPlugin: (hash: string) => service.uninstallPlugin(hash),
        updatePlugin: (hash: string) => service.updatePlugin(hash),
        getPluginRollbackInfo: (sourceHash: string) => service.getPluginRollbackInfo(sourceHash),
        rollbackPlugin: (sourceHash: string) => service.rollbackPlugin(sourceHash),
        updateAllPlugins: () => service.updateAllPlugins(),
        getAllPlugins: () => service.getAllPlugins(),
        getPluginLoadFailures: () => service.getPluginLoadFailures(),
        retryLoadPlugin: (fileId: string) => service.retryLoadPlugin(fileId),
        setActiveSourceHash: (sourceHash: string) => service.setActiveSourceHash(sourceHash),
        getActiveSourceHash: () => service.getActiveSourceHash(),
        setPluginMeta: (hash: string, meta: Partial<IPlugin.IPluginMeta>) =>
            service.setPluginMeta(hash, meta),
        batchSetPluginMeta: (
            updates: Array<{ hash: string; meta: Partial<IPlugin.IPluginMeta> }>,
        ) => service.batchSetPluginMeta(updates),
        getAllPluginMeta: () => service.getAllPluginMeta(),
        getCachedPlugins: () => service.getCachedPlugins(),
        getLyric: (musicItem: IMusic.IMusicItem) => service.getLyric(musicItem),
        getMediaSource: (params: IGetMediaSourceAdapterParams) => service.getMediaSource(params),
        onPluginListChanged: (cb: (plugins: IPlugin.IPluginDelegate[]) => void) =>
            service.addChangeListener(cb),
        onPluginUpdateAlert: (cb: UpdateAlertListener) => service.addUpdateAlertListener(cb),
    };

    (window as any)[CONTEXT_BRIDGE_KEY] = mod;
}
