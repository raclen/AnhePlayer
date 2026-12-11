/**
 * data 层：downloadManager 的 Tauri/JS 实现
 *
 * 存储：<userData>/anhe-player-data/download-tasks.json
 * - 任务生命周期：pending → downloading → completed（完成后删除任务行，写入
 *   __downloaded__ 歌单 + mediaMeta）/ paused / error
 * - 断点续传：Rust download_file(resume=true) 读取临时文件大小
 * - 并发控制：download.concurrency 配置（默认 5）
 * - 世代号（taskGeneration）拦截 pause/remove 后的过时回调
 * - 进度事件：监听 Rust tauri-download-progress，按 200ms 节流批量转发
 *
 * - 标签写入：任务完成后异步调用 Rust write_audio_meta 嵌入封面与歌词（尽力而为，失败不阻断）
 */
import { nanoid } from 'nanoid';
import { QUALITY_KEYS, INTERNAL_SLIM_KEY } from '@common/constant';
import LyricParser from '@common/lyricParser';
import sanitizeFileName from '@common/sanitizeFileName';
import delay from '@common/delay';
import { safeParse, safeStringify } from '@common/safeSerialize';
import { CONTEXT_BRIDGE_KEY as PLUGIN_KEY } from '@infra/pluginManager/common/constant';
import { matchesPluginPlatform } from '@infra/pluginManager/common/mediaUtil';
import { CONTEXT_BRIDGE_KEY as APP_CONFIG_KEY } from '@infra/appConfig/common/constant';
import type {
    IDownloadProgress,
    IDownloadTask,
    IDownloadTaskEvent,
    IAddDownloadParams,
} from '@appTypes/infra/downloadManager';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import type { IGetMediaSourceResult } from '@appTypes/infra/pluginManager';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import { JsonFileStore } from './jsonFile';
import { mediaMetaStore } from './mediaMetaStore';
import { musicSheetStore } from './musicSheetStore';
import { joinPath, extOf, dirnameOf } from './pathUtils';
import {
    getUserDataDir,
    getUserDataFile,
    createExclusiveFile,
    readFileHead,
    removePath,
    renamePath,
    ensureDir,
} from './tauriFs';
import { tauriInvoke, tauriListen } from '../../ipc';

/** MIME → 文件扩展名映射（对齐 downloadTask.ts） */
const MIME_TO_EXT: Record<string, string> = {
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/x-m4a': '.m4a',
    'audio/aac': '.aac',
    'audio/flac': '.flac',
    'audio/x-flac': '.flac',
    'audio/ogg': '.ogg',
    'application/ogg': '.ogg',
    'audio/opus': '.opus',
    'audio/webm': '.webm',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
};

/** 支持嵌入封面/歌词的扩展名（lofty 可写 picture 与歌词字段的容器格式） */
const TAG_WRITE_EXTS = new Set(['.mp3', '.m4a', '.flac', '.ogg', '.opus']);

/** 各平台加密容器的扩展名：下载回来无法播放，也不应写入用户目录 */
const ENCRYPTED_EXT_RE =
    /\.(mflac|mflac0|mgg|mgg1|mggl|mmp4|qmcflac|qmcogg|qmc0|qmc2|qmc3|ncm|kwm|tm0|tm2|tm3)$/i;

/** 音频文件头魔数校验：拦截加密容器与错误页冒充音频 */
function looksLikeAudio(head: Uint8Array): boolean {
    if (head.length < 4) return false;
    const ascii = (start: number, end: number) =>
        String.fromCharCode(...Array.from(head.slice(start, end)));
    if (ascii(0, 3) === 'ID3') return true; // MP3（带 ID3 标签）
    if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return true; // MPEG / ADTS 帧同步
    if (ascii(0, 4) === 'fLaC') return true; // FLAC
    if (ascii(0, 4) === 'OggS') return true; // OGG / OPUS
    if (head.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return true; // WAV
    if (head.length >= 8 && ascii(4, 8) === 'ftyp') return true; // M4A / MP4
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
        return true; // WebM
    }
    return false;
}

interface IDownloadData {
    tasks: IDownloadTask[];
}

function createDefaultData(): IDownloadData {
    return { tasks: [] };
}

function cloneTask(task: IDownloadTask): IDownloadTask {
    return JSON.parse(JSON.stringify(task)) as IDownloadTask;
}

type ProgressListener = (data: { tasks: IDownloadProgress[] }) => void;
type TaskEventListener = (event: IDownloadTaskEvent) => void;

class DownloadStore {
    private file = new JsonFileStore<IDownloadData>(
        () => getUserDataFile('anhe-player-data/download-tasks.json'),
        createDefaultData,
    );

    private config: IAppConfig = {};
    private initialized = false;

    private progressListeners = new Set<ProgressListener>();
    private taskEventListeners = new Set<TaskEventListener>();

    private progressCache = new Map<string, IDownloadProgress>();
    private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
    private rustListenerReady = false;

    /** 活跃执行（taskId → Promise）：pause/remove 时等待其真正退出，避免新旧写入冲突 */
    private activeExecutions = new Map<string, Promise<void>>();
    /** 世代号：pause/remove/retry 时递增，使过时的异步回调失效 */
    private taskGeneration = new Map<string, number>();

    private pendingQueue: string[] = [];
    private runningCount = 0;

    // ─── 基础设施 ───

    private async init(): Promise<IDownloadData> {
        const data = await this.file.load();
        if (!this.initialized) {
            this.initialized = true;
            await this.refreshConfig();

            // 启动恢复：downloading/pending → paused（对齐 recoverTasks）
            const now = Date.now();
            let changed = false;
            for (const task of data.tasks) {
                if (task.status === 'downloading' || task.status === 'pending') {
                    task.status = 'paused';
                    task.updatedAt = now;
                    changed = true;
                }
            }
            if (changed) this.file.scheduleSave();

            this.ensureRustProgressListener();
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

    private getConcurrency(): number {
        const value = this.config['download.concurrency'];
        return typeof value === 'number' && value > 0 ? value : 5;
    }

    private ensureRustProgressListener(): void {
        if (this.rustListenerReady) return;
        this.rustListenerReady = true;
        tauriListen<{
            taskId: string;
            downloadedBytes: number;
            totalBytes: number | null;
            speed: number;
        }>('tauri-download-progress', (payload) => {
            if (!payload?.taskId) return;
            if (this.file.isLoaded()) {
                const task = this.file.get().tasks.find((t) => t.id === payload.taskId);
                if (task) {
                    task.downloadedBytes = payload.downloadedBytes;
                    if (payload.totalBytes != null) task.totalBytes = payload.totalBytes;
                }
            }
            this.progressCache.set(payload.taskId, {
                id: payload.taskId,
                downloadedBytes: payload.downloadedBytes,
                totalBytes: payload.totalBytes ?? 0,
                speed: payload.speed,
            });
            this.scheduleProgressBroadcast();
        }).catch(() => {});
    }

    private scheduleProgressBroadcast(): void {
        if (this.broadcastTimer) return;
        this.broadcastTimer = setTimeout(() => {
            this.broadcastTimer = null;
            if (this.progressCache.size === 0) return;
            const tasks = Array.from(this.progressCache.values());
            this.progressCache.clear();
            for (const listener of [...this.progressListeners]) {
                try {
                    listener({ tasks });
                } catch (e) {
                    console.error('[download] progress listener error:', e);
                }
            }
        }, 200);
    }

    private emitTaskEvent(event: IDownloadTaskEvent): void {
        for (const listener of [...this.taskEventListeners]) {
            try {
                listener(event);
            } catch (e) {
                console.error('[download] task event listener error:', e);
            }
        }
    }

    public onProgress(cb: ProgressListener): () => void {
        this.progressListeners.add(cb);
        return () => {
            this.progressListeners.delete(cb);
        };
    }

    public onTaskEvent(cb: TaskEventListener): () => void {
        this.taskEventListeners.add(cb);
        return () => {
            this.taskEventListeners.delete(cb);
        };
    }

    // ─── 任务添加 ───

    public async addTask(params: IAddDownloadParams): Promise<IDownloadTask> {
        await this.refreshConfig();
        const data = await this.init();
        const musicItem = params.musicItem;

        const targetQuality =
            params.quality ?? this.config['download.defaultQuality'] ?? 'standard';
        const downloadPath =
            this.config['download.path'] ||
            (globalThis as any).globalContext?.appPath?.defaultDownloadPath ||
            getUserDataDir();
        if (!downloadPath) throw new Error('无法获取下载目录，请检查下载设置');

        const platform = musicItem.platform;
        const musicId = String(musicItem.id);

        // M1: 已有活跃任务（pending/downloading/paused/error）→ 直接复用
        const existingActive = data.tasks.find(
            (t) => t.platform === platform && t.musicId === musicId && t.status !== 'completed',
        );
        if (existingActive) return cloneTask(existingActive);

        // C1: 已下载 → 拒绝重复添加
        const existingDownload = await mediaMetaStore.getDownloadData(platform, musicId);
        if (existingDownload) {
            throw new Error('该歌曲已下载');
        }

        const fileName = this.buildFileName(musicItem as IMusic.IMusicItem);
        const filePath = joinPath(downloadPath, fileName);
        const now = Date.now();
        const id = nanoid();

        const task: IDownloadTask = {
            id,
            platform,
            musicId,
            title: musicItem.title ?? '',
            artist: musicItem.artist ?? '',
            album: musicItem.album ?? '',
            quality: targetQuality,
            status: 'pending',
            filePath,
            tempPath: `${filePath}.${id}.downloading`,
            totalBytes: 0,
            downloadedBytes: 0,
            mediaSource: null,
            musicItemRaw: safeStringify(musicItem),
            error: null,
            createdAt: now,
            updatedAt: now,
        };

        data.tasks.push(task);
        this.file.scheduleSave();
        this.enqueueTask(task.id);
        this.emitTaskEvent({ task: cloneTask(task), type: 'added' });
        return cloneTask(task);
    }

    public async addTasksBatch(params: {
        musicItems: Array<IMusic.IMusicItem | IMusicItemSlim>;
        quality?: IMusic.IQualityKey;
    }): Promise<IDownloadTask[]> {
        const results = await Promise.allSettled(
            params.musicItems.map((item) =>
                this.addTask({ musicItem: item, quality: params.quality }),
            ),
        );
        return results
            .filter((r): r is PromiseFulfilledResult<IDownloadTask> => r.status === 'fulfilled')
            .map((r) => r.value);
    }

    // ─── 队列与执行 ───

    private enqueueTask(taskId: string): void {
        if (!this.pendingQueue.includes(taskId)) {
            this.pendingQueue.push(taskId);
        }
        void this.pump();
    }

    private async pump(): Promise<void> {
        const data = await this.init();
        const concurrency = this.getConcurrency();
        while (this.runningCount < concurrency && this.pendingQueue.length > 0) {
            const taskId = this.pendingQueue.shift()!;
            const task = data.tasks.find((t) => t.id === taskId);
            if (!task || task.status !== 'pending') continue;

            const generation = this.taskGeneration.get(taskId) ?? 0;
            this.runningCount += 1;
            const execution = this.runTask(task, generation)
                .catch(() => {
                    /* runTask 内部已处理错误 */
                })
                .finally(() => {
                    this.runningCount -= 1;
                    this.activeExecutions.delete(taskId);
                    void this.pump();
                });
            this.activeExecutions.set(taskId, execution);
        }
    }

    private isStale(taskId: string, generation: number): boolean {
        return (this.taskGeneration.get(taskId) ?? 0) !== generation;
    }

    private async fetchMediaSource(
        musicItem: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
    ): Promise<IGetMediaSourceResult | null> {
        const pluginMod = (window as any)[PLUGIN_KEY];
        if (!pluginMod) throw new Error('插件系统不可用');
        const plugins = (await pluginMod.getAllPlugins()) as IPlugin.IPluginDelegate[];
        const plugin = plugins.find((p) => matchesPluginPlatform(p, musicItem.platform));
        if (!plugin) throw new Error(`未找到平台插件：${musicItem.platform}`);
        return (await pluginMod.getMediaSource({
            hash: plugin.hash,
            musicItem,
            quality,
            qualityOrder: QUALITY_KEYS,
            qualityFallbackOrder: this.config['download.whenQualityMissing'] ?? 'lower',
        })) as IGetMediaSourceResult | null;
    }

    /**
     * 嵌入封面/歌词标签
     * - 封面上抛 artwork URL，由 Rust 侧直接下载（http_request 仅支持文本，二进制走不了）；
     *   封面取自 musicItem.artwork（网络 URL）；歌词优先取 rawLrc，
     *   rich-only 时用 LyricParser 转成标准行级 LRC 回退
     * - 失败仅告警，不影响已完成的下载
     */
    private async embedMetadata(
        task: IDownloadTask,
        musicItem: IMusic.IMusicItem | null,
    ): Promise<void> {
        try {
            if (!musicItem || !task.filePath) return;
            if (!TAG_WRITE_EXTS.has(extOf(task.filePath))) return;

            let lyrics: string | null = null;
            try {
                const pluginMod = (window as any)[PLUGIN_KEY];
                const lyricSource = (await pluginMod?.getLyric?.(musicItem)) as
                    | ILyric.ILyricSource
                    | null
                    | undefined;
                if (lyricSource?.rawLrc) {
                    lyrics = lyricSource.rawLrc;
                } else if (
                    lyricSource &&
                    (lyricSource.ttml ||
                        lyricSource.yrc ||
                        lyricSource.qrc ||
                        lyricSource.krc ||
                        lyricSource.lines?.length ||
                        lyricSource.translation)
                ) {
                    // rich-only 歌词不能直接丢掉；转成标准行级 LRC 后仍可写入可读回退
                    try {
                        const converted = new LyricParser('', {
                            musicItem,
                            lyricSource,
                        }).toString();
                        lyrics = converted || lyricSource.translation || null;
                    } catch (err) {
                        console.warn('[download] 富歌词转标准 LRC 失败:', err);
                        lyrics = lyricSource.translation || null;
                    }
                }
            } catch (err) {
                console.warn('[download] 获取歌词失败:', err);
            }

            const coverUrl =
                typeof musicItem.artwork === 'string' && /^https?:\/\//i.test(musicItem.artwork)
                    ? musicItem.artwork
                    : null;

            // 下载时同步写入标题/歌手/专辑等文本标签，后续本地扫描可直接读取。
            const textOf = (value: unknown): string | undefined => {
                if (typeof value === 'string' && value.trim()) return value.trim();
                if (Array.isArray(value)) {
                    const joined = value
                        .filter((item): item is string => typeof item === 'string' && !!item.trim())
                        .join(' / ');
                    return joined || undefined;
                }
                return undefined;
            };
            const positiveIntOf = (value: unknown): number | undefined => {
                const source =
                    typeof value === 'number'
                        ? value
                        : typeof value === 'string'
                          ? Number.parseInt(value, 10)
                          : Number.NaN;
                return Number.isFinite(source) && source > 0 ? Math.trunc(source) : undefined;
            };
            const title = textOf(musicItem.title) ?? textOf(task.title);
            const artist = textOf(musicItem.artist) ?? textOf(task.artist);
            const album = textOf(musicItem.album) ?? textOf(task.album);
            const year = textOf(musicItem.year) ?? textOf(musicItem.releaseDate);
            const track = positiveIntOf(musicItem.track);
            const disc = positiveIntOf(musicItem.disc);
            const genre = textOf(musicItem.genre);

            if (
                !lyrics &&
                !coverUrl &&
                !title &&
                !artist &&
                !album &&
                !year &&
                !track &&
                !disc &&
                !genre
            ) {
                return;
            }

            await tauriInvoke('write_audio_meta', {
                filePath: task.filePath,
                coverUrl,
                lyrics,
                title,
                artist,
                album,
                year,
                track,
                disc,
                genre,
            });
        } catch (err) {
            console.warn('[download] 写入封面/歌词标签失败:', err);
        }
    }

    private async runTask(task: IDownloadTask, generation: number): Promise<void> {
        await this.init();
        if (this.isStale(task.id, generation) || task.status !== 'pending') return;

        // 1. 解析完整 musicItem（slim → raw）
        let musicItem = safeParse<IMusic.IMusicItem>(task.musicItemRaw ?? '');
        if (musicItem && (musicItem as any)[INTERNAL_SLIM_KEY]) {
            const full = await musicSheetStore.getRawMusicItem(
                musicItem.platform,
                String(musicItem.id),
            );
            if (full) {
                musicItem = full;
                task.musicItemRaw = safeStringify(full);
            }
        }

        // 2. 延迟获取媒体源（任务真正开始执行时才请求；失败自动重试一次，插件可能刚装好/处于瞬时空档）
        let sourceError = '';
        if (musicItem && !task.mediaSource) {
            const requestedQuality = task.quality;
            for (let attempt = 0; attempt < 2 && !task.mediaSource; attempt += 1) {
                if (attempt > 0) await delay(800);
                if (this.isStale(task.id, generation)) return;
                try {
                    const source = await this.fetchMediaSource(musicItem, requestedQuality);
                    if (source?.url) {
                        if (source.quality && source.quality !== requestedQuality) {
                            const requestedRank = QUALITY_KEYS.indexOf(requestedQuality);
                            const actualRank = QUALITY_KEYS.indexOf(source.quality);
                            const isLower =
                                requestedRank >= 0 && actualRank >= 0 && actualRank < requestedRank;
                            if (
                                isLower &&
                                this.config['download.whenQualityMissing'] === 'strict'
                            ) {
                                // 严格模式：不接受降级，失败即报错（用户可手动重试）
                                throw new Error(
                                    `音质不可用：请求 ${requestedQuality}，插件仅返回 ${source.quality}`,
                                );
                            }
                            // 实际音质与请求不一致：旧断点可能来自另一份文件，清空后重下
                            if (task.tempPath) await removePath(task.tempPath);
                            task.downloadedBytes = 0;
                            task.totalBytes = 0;
                            task.quality = source.quality;
                        }
                        task.mediaSource = safeStringify(source);
                    } else {
                        sourceError = '插件未返回可用音源';
                    }
                } catch (err: any) {
                    sourceError = err?.message ?? String(err);
                }
            }
            if (sourceError) {
                console.warn('[download] 获取歌曲源失败:', sourceError);
            }
        }

        if (this.isStale(task.id, generation)) return;

        // 3. 无媒体源 → 标记错误
        if (!task.mediaSource) {
            task.status = 'error';
            task.error = sourceError ? `无法获取歌曲源：${sourceError}` : '无法获取歌曲源';
            task.updatedAt = Date.now();
            this.file.scheduleSave();
            this.emitTaskEvent({ task: cloneTask(task), type: 'error' });
            return;
        }

        // 4. 开始下载
        task.status = 'downloading';
        task.updatedAt = Date.now();
        this.file.scheduleSave();
        this.emitTaskEvent({ task: cloneTask(task), type: 'status-changed' });

        const baseFilePath = task.filePath ?? '';
        const source = safeParse<{
            url: string;
            headers?: Record<string, string>;
            userAgent?: string;
        }>(task.mediaSource) ?? { url: '' };

        const headers: Record<string, string> = { ...(source.headers ?? {}) };
        if (source.userAgent) headers['User-Agent'] = source.userAgent;

        try {
            // 拒绝加密容器格式的直链（下载回来无法播放，也无法写入标签）
            const urlPath = source.url.split('?')[0];
            if (ENCRYPTED_EXT_RE.test(urlPath)) {
                throw new Error('音源返回加密格式，已拒绝下载');
            }
            // 确保下载目录存在
            const parentDir = dirnameOf(task.tempPath!);
            if (parentDir) {
                await ensureDir(parentDir);
            }

            const result = await tauriInvoke<{
                contentType: string | null;
                downloadedBytes: number;
                totalBytes: number | null;
            }>('download_file', {
                taskId: task.id,
                url: source.url,
                path: task.tempPath,
                headers,
                resume: true,
            });

            if (this.isStale(task.id, generation)) return;

            // 5. 文件头校验：拒绝加密容器/错误页冒充音频；失败时清掉临时文件，重试即全量重下
            const head = await readFileHead(task.tempPath!, 64);
            if (!head || !looksLikeAudio(head)) {
                await removePath(task.tempPath!);
                task.downloadedBytes = 0;
                task.totalBytes = 0;
                throw new Error('下载内容不是有效音频（可能是加密格式或错误页）');
            }

            // 6. 扩展名推断 + 重名避让（排他占位）+ rename
            const mime = (result?.contentType ?? '').split(';')[0].trim().toLowerCase();
            const ext = MIME_TO_EXT[mime] ?? '.mp3';
            const finalPath = await this.resolveFinalPath(baseFilePath, ext);
            try {
                await renamePath(task.tempPath!, finalPath);
            } catch (err) {
                // rename 失败时释放占位文件，避免 0 字节空文件占用文件名
                await removePath(finalPath);
                throw err;
            }
            task.filePath = finalPath;

            // 7. 原子收尾
            const completed = await this.completeDownload(task, musicItem, baseFilePath);
            // 8. 嵌入封面/歌词标签（尽力而为，不阻断任务完成）
            if (completed) {
                void this.embedMetadata(task, musicItem);
            }
        } catch (err: any) {
            const message = err?.message ?? String(err);
            // 用户取消（pause/remove/retry 已处理状态），静默退出
            if (message.includes('cancelled')) return;
            if (this.isStale(task.id, generation)) return;

            // 平台直链过期：重新取址后自动重试一次（每任务仅自动恢复一次，防止死循环）
            if (/HTTP (401|403|410)\b/.test(message) && !task.expiredRetry) {
                task.expiredRetry = true;
                task.mediaSource = null;
                task.status = 'pending';
                task.error = null;
                task.updatedAt = Date.now();
                this.file.scheduleSave();
                this.emitTaskEvent({ task: cloneTask(task), type: 'status-changed' });
                this.enqueueTask(task.id);
                return;
            }

            task.status = 'error';
            task.error = message;
            task.updatedAt = Date.now();
            this.file.scheduleSave();
            this.emitTaskEvent({ task: cloneTask(task), type: 'error' });
        }
    }

    private async completeDownload(
        task: IDownloadTask,
        musicItem: IMusic.IMusicItem | null,
        baseFilePath: string,
    ): Promise<boolean> {
        const data = await this.init();
        task.status = 'completed';
        task.updatedAt = Date.now();
        try {
            // 1. 写入 __downloaded__ 歌单
            if (musicItem) {
                await musicSheetStore.addMusicToDownloaded(musicItem);
            }
            // 2. 写入 mediaMeta（下载路径 + 音质）
            await mediaMetaStore.setMeta(task.platform, task.musicId, {
                downloadData: {
                    path: task.filePath!,
                    quality: task.quality,
                },
            });
            // 3. 删除已完成任务行（不保留完成记录）
            data.tasks = data.tasks.filter((t) => t.id !== task.id);
            this.file.scheduleSave();
            this.emitTaskEvent({ task: cloneTask(task), type: 'completed' });
            return true;
        } catch (err: any) {
            // 收尾失败：清理已 rename 的孤立文件 + 恢复原始路径供重试
            if (task.filePath) await removePath(task.filePath);
            task.filePath = baseFilePath || null;
            task.status = 'error';
            task.error = `下载完成但入库失败：${err?.message ?? err}`;
            task.updatedAt = Date.now();
            this.file.scheduleSave();
            this.emitTaskEvent({ task: cloneTask(task), type: 'error' });
            return false;
        }
    }

    /** 从 Content-Type 推断扩展名，用排他创建占位避免并发任务选中同一文件互相覆盖 */
    private async resolveFinalPath(base: string, ext: string): Promise<string> {
        let candidate = base + ext;
        let suffix = 1;
        // createExclusiveFile 成功即由本任务占住该路径（0 字节占位），rename 时直接覆盖
        while (!(await createExclusiveFile(candidate))) {
            candidate = `${base} (${suffix})${ext}`;
            suffix += 1;
            if (suffix > 500) break;
        }
        return candidate;
    }

    /** 构建文件名（不含扩展名，完成后按 Content-Type 追加） */
    private buildFileName(musicItem: IMusic.IMusicItem): string {
        const artist = musicItem.artist || 'Unknown';
        const title = musicItem.title || 'Unknown';
        const format = this.config['download.filenameFormat'] ?? 'title-artist';
        const fileName =
            format === 'title-artist' ? `${title} - ${artist}` : `${artist} - ${title}`;
        return sanitizeFileName(fileName, 170);
    }

    // ─── 任务控制 ───

    public async pauseTask(taskId: string): Promise<void> {
        const data = await this.init();
        const task = data.tasks.find((t) => t.id === taskId);
        if (!task) return;
        if (task.status === 'paused') return;

        this.taskGeneration.set(taskId, (this.taskGeneration.get(taskId) ?? 0) + 1);
        this.pendingQueue = this.pendingQueue.filter((id) => id !== taskId);
        task.status = 'paused';
        task.updatedAt = Date.now();
        this.file.scheduleSave();
        this.emitTaskEvent({ task: cloneTask(task), type: 'status-changed' });

        // 中止 Rust 侧执行（500ms 内退出），等待执行真正结束再返回
        tauriInvoke('download_cancel', { taskId }).catch(() => {});
        const execution = this.activeExecutions.get(taskId);
        if (execution) {
            try {
                await execution;
            } catch {
                /* ignore */
            }
        }
    }

    public async resumeTask(taskId: string): Promise<void> {
        const data = await this.init();
        const task = data.tasks.find((t) => t.id === taskId);
        if (!task || task.status !== 'paused') return;

        // 清空 mediaSource 强制延迟到执行时重新获取
        task.mediaSource = null;
        task.expiredRetry = false;
        task.status = 'pending';
        task.error = null;
        task.updatedAt = Date.now();
        this.file.scheduleSave();
        this.enqueueTask(taskId);
        this.emitTaskEvent({ task: cloneTask(task), type: 'status-changed' });
    }

    public async retryTask(taskId: string): Promise<void> {
        const data = await this.init();
        const task = data.tasks.find((t) => t.id === taskId);
        if (!task || task.status !== 'error') return;

        // 删除旧临时文件，确保干净重试
        if (task.tempPath) {
            await removePath(task.tempPath);
        }
        task.mediaSource = null;
        task.status = 'pending';
        task.error = null;
        task.expiredRetry = false;
        task.downloadedBytes = 0;
        task.totalBytes = 0;
        task.updatedAt = Date.now();
        this.file.scheduleSave();
        this.enqueueTask(taskId);
        this.emitTaskEvent({ task: cloneTask(task), type: 'status-changed' });
    }

    public async removeTask(taskId: string): Promise<void> {
        const data = await this.init();
        const task = data.tasks.find((t) => t.id === taskId);

        this.taskGeneration.set(taskId, (this.taskGeneration.get(taskId) ?? 0) + 1);
        this.pendingQueue = this.pendingQueue.filter((id) => id !== taskId);
        tauriInvoke('download_cancel', { taskId }).catch(() => {});
        const execution = this.activeExecutions.get(taskId);
        if (execution) {
            try {
                await execution;
            } catch {
                /* ignore */
            }
        }

        if (task?.tempPath) {
            await removePath(task.tempPath);
        }
        data.tasks = data.tasks.filter((t) => t.id !== taskId);
        this.file.scheduleSave();
        if (task) {
            this.emitTaskEvent({ task: cloneTask(task), type: 'removed' });
        }
    }

    /** 删除已完成的下载（本地文件 + 歌单 + mediaMeta） */
    public async removeDownload(
        platform: string,
        musicId: string,
        deleteFile = true,
    ): Promise<void> {
        const downloadData = await mediaMetaStore.getDownloadData(platform, musicId);
        if (!downloadData) return;

        if (deleteFile) {
            await removePath(downloadData.path);
        }
        await musicSheetStore.removeFromDownloaded(platform, musicId);
        await mediaMetaStore.setMeta(platform, musicId, { downloadData: null });

        const synthetic: IDownloadTask = {
            id: '',
            platform,
            musicId,
            title: '',
            artist: '',
            album: '',
            quality: 'standard',
            status: 'completed',
            filePath: downloadData.path,
            tempPath: null,
            totalBytes: 0,
            downloadedBytes: 0,
            mediaSource: null,
            musicItemRaw: null,
            error: null,
            createdAt: 0,
            updatedAt: 0,
        };
        this.emitTaskEvent({ task: synthetic, type: 'removed' });
    }

    public async pauseAll(): Promise<void> {
        const data = await this.init();
        const ids = data.tasks
            .filter((t) => t.status === 'pending' || t.status === 'downloading')
            .map((t) => t.id);
        await Promise.all(ids.map((id) => this.pauseTask(id)));
    }

    public async resumeAll(): Promise<void> {
        const data = await this.init();
        const ids = data.tasks.filter((t) => t.status === 'paused').map((t) => t.id);
        await Promise.all(ids.map((id) => this.resumeTask(id)));
    }

    // ─── 查询 ───

    public async getTasks(
        page: number,
        pageSize: number,
    ): Promise<{ data: IDownloadTask[]; total: number }> {
        const data = await this.init();
        const sorted = [...data.tasks].sort((a, b) => b.createdAt - a.createdAt);
        const offset = (page - 1) * pageSize;
        return {
            data: sorted.slice(offset, offset + pageSize).map(cloneTask),
            total: sorted.length,
        };
    }

    public async getAllTasks(): Promise<IDownloadTask[]> {
        const data = await this.init();
        return [...data.tasks].sort((a, b) => b.createdAt - a.createdAt).map(cloneTask);
    }

    public async getAllDownloaded(): Promise<
        Array<{ platform: string; musicId: string; path: string; quality: IMusic.IQualityKey }>
    > {
        return mediaMetaStore.getAllDownloaded();
    }
}

export const downloadStore = new DownloadStore();
