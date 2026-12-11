/**
 * Tauri 桥接：pluginManager — getLyric 适配器（渲染进程版）
 *
 * 由旧版歌词适配器移植：
 * - fs（本地 .lrc 读取）→ Tauri fs_is_file / fs_read_file 命令
 * - axios（lrcUrl 抓取）→ Tauri http_request（带原生 fetch 回退）
 * - path 操作 → 共用的跨平台路径工具
 *
 * 多步获取顺序：
 * 0. 手动关联歌词 → 1. 本地同名 .ttml / .lrc/-tr / 音频内嵌歌词（有本地路径时优先）
 * 2. 自动在线匹配缓存（不得压过本地歌词） → 3. musicItem.rawLrc（非本地曲目快路径）
 * 4. 插件 getLyric → 5. lrcUrl 抓取 → 6. 自动匹配搜索
 * 富歌词字段（ttml / yrc / qrc / krc / romanization / lines）全程透传并写入关联缓存。
 */
import { isSameMedia } from '@common/mediaKey';
import type { IMediaMeta } from '@appTypes/infra/mediaMeta';
import { normalizeLyricLines } from '@infra/pluginManager/main/normalizer';
import { tauriInvoke } from '../../ipc';
import { splitPath } from '../data/pathUtils';
import { matchTrackAcrossPlugins } from './trackMatcher';

/** getLyric 适配器所需的参数 */
export interface IGetLyricParams {
    musicItem: IMusic.IMusicItem;
}

/** 调用插件方法的函数类型 */
type CallPluginMethodFn = (params: {
    hash?: string;
    platform?: string;
    method: string;
    args: any[];
}) => Promise<any>;

/** mediaMeta 依赖（异步包装，兼容同步/异步实现） */
export interface ILyricMediaMetaProvider {
    getDownloadData(
        platform: string,
        musicId: string,
    ): Promise<IMediaMeta['downloadData'] | null> | IMediaMeta['downloadData'] | null;
    getAssociatedLyric(
        platform: string,
        musicId: string,
    ): Promise<IMediaMeta['associatedLyric'] | null> | IMediaMeta['associatedLyric'] | null;
    setMeta(
        platform: string,
        musicId: string,
        patch: { associatedLyric?: IMediaMeta['associatedLyric'] },
    ): Promise<void> | void;
}

/** 曲库查询依赖：从 musicSheet 取 raw JSON 补充 localPath */
export interface ILyricMusicItemProvider {
    getRawMusicItem(
        platform: string,
        musicId: string,
    ): Promise<{ localPath?: string } | null> | { localPath?: string } | null;
}

/** getLyric 适配器的全部依赖 */
export interface IGetLyricAdapterDeps {
    callPluginMethod: CallPluginMethodFn;
    mediaMeta: ILyricMediaMetaProvider;
    musicItemProvider: ILyricMusicItemProvider;
    /** 返回支持 lyric 搜索且已启用的插件平台名列表 */
    listLyricSearchPlugins?: () => Array<{ platform: string }>;
    /** 是否启用自动匹配（lyric.autoMatch 配置） */
    isAutoMatchEnabled?: () => boolean | Promise<boolean>;
}

const LYRIC_CONTENT_FIELDS = [
    'rawLrc',
    'translation',
    'romanization',
    'ttml',
    'yrc',
    'qrc',
    'krc',
] as const;

function readLyricString(source: any, key: string): string | undefined {
    try {
        const value = source?.[key];
        return typeof value === 'string' ? value : undefined;
    } catch {
        return undefined;
    }
}

/** 只取协议内的歌词内容字段，lines 读回时重新校验一遍 */
function pickLyricSource(source: any): ILyric.ILyricSource {
    const picked: ILyric.ILyricSource = {};
    const target = picked as Record<string, unknown>;

    for (const key of LYRIC_CONTENT_FIELDS) {
        const value = readLyricString(source, key);
        if (value !== undefined) target[key] = value;
    }

    try {
        const lines = normalizeLyricLines(source?.lines);
        if (lines) picked.lines = lines;
    } catch {
        // 缓存或插件给出的 lines 无效时按没有处理
    }

    return picked;
}

function hasRichOriginal(source: ILyric.ILyricSource): boolean {
    return !!(
        source.rawLrc ||
        source.ttml ||
        source.yrc ||
        source.qrc ||
        source.krc ||
        source.lines?.length
    );
}

/**
 * 把插件返回值整理成歌词源。
 * - 有结构化 lines：原样带上所有顶层字段
 * - 有 rawLrc / ttml / yrc / qrc / krc：视为原文有效
 * - 只有翻译时沿用旧行为，把翻译提升为原文
 */
function toLyricSource(source: any, keepEmptyRawLrc = false): ILyric.ILyricSource | null {
    if (!source) return null;

    const picked = pickLyricSource(source);
    if (picked.lines?.length) return picked;
    if (hasRichOriginal(picked)) return picked;
    if (!picked.translation) return null;

    return {
        rawLrc: keepEmptyRawLrc ? (picked.rawLrc ?? picked.translation) : picked.translation,
        ...(picked.romanization !== undefined ? { romanization: picked.romanization } : {}),
    };
}

/** 写 associatedLyric 缓存时只保存歌词内容，不保存 lrc URL */
function toCachedLyric(source: ILyric.ILyricSource) {
    return {
        rawLrc: source.rawLrc,
        translation: source.translation,
        romanization: source.romanization,
        ttml: source.ttml,
        yrc: source.yrc,
        qrc: source.qrc,
        krc: source.krc,
        lines: source.lines,
    };
}

const SYNCED_LRC_TIMESTAMP_REGEX = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?]/;

function isSyncedLyricSource(source: ILyric.ILyricSource): boolean {
    if (
        source.lines?.some((line) => typeof line?.start === 'number' && Number.isFinite(line.start))
    ) {
        return true;
    }
    if (source.ttml || source.yrc || source.qrc || source.krc) {
        return true;
    }
    return typeof source.rawLrc === 'string' && SYNCED_LRC_TIMESTAMP_REGEX.test(source.rawLrc);
}

function isTtmlUrl(url: string): boolean {
    return /\.ttml(?:$|[?#])/i.test(url);
}

// ─── fs / http 工具 ───

async function isFile(filePath: string): Promise<boolean> {
    try {
        return !!(await tauriInvoke<boolean>('fs_is_file', { path: filePath }));
    } catch {
        return false;
    }
}

async function readTextFile(filePath: string): Promise<string | null> {
    try {
        const content = await tauriInvoke<string | number[] | null>('fs_read_file', {
            path: filePath,
            encoding: 'utf-8',
        });
        return typeof content === 'string' ? content : null;
    } catch {
        return null;
    }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Request timeout')), timeoutMs);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            },
        );
    });
}

/** 抓取文本（优先 Tauri http_request，回退原生 fetch） */
async function fetchText(url: string, timeoutMs = 5000): Promise<string | null> {
    const viaInvoke = async () => {
        const resp = await tauriInvoke<{ statusCode: number; body: string } | null>(
            'http_request',
            { url, options: { method: 'GET' } },
        );
        if (resp && typeof resp.body === 'string') return resp.body;
        throw new Error('Invalid http_request response');
    };
    const viaFetch = async () => {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return await resp.text();
    };

    try {
        return await withTimeout(viaInvoke(), timeoutMs);
    } catch {
        try {
            return await withTimeout(viaFetch(), timeoutMs);
        } catch {
            return null;
        }
    }
}

/** 去掉最后一个扩展名（path.parse(x).name 等价物） */
function stripExt(name: string): string {
    const i = name.lastIndexOf('.');
    return i > 0 ? name.slice(0, i) : name;
}

/**
 * 获取歌曲的本地文件路径。
 *
 * 依次尝试：
 * 1. mediaMeta 中的 downloadData.path（已下载歌曲）
 * 2. musicItem.localPath（本地扫描歌曲，完整对象时可用）
 * 3. 从 musicSheet DB 查 raw JSON 取 localPath（slim fallback）
 */
async function getLocalPath(
    musicItem: IMusic.IMusicItem,
    mediaMeta: ILyricMediaMetaProvider,
    musicItemProvider: ILyricMusicItemProvider,
    includeRawItemFallback = true,
): Promise<string | null> {
    const downloadData = await mediaMeta.getDownloadData(musicItem.platform, String(musicItem.id));
    if (downloadData?.path) return downloadData.path;

    if (musicItem.localPath) return musicItem.localPath;

    if (!includeRawItemFallback) return null;

    const rawItem = await musicItemProvider.getRawMusicItem(
        musicItem.platform,
        String(musicItem.id),
    );
    if (rawItem?.localPath) return rawItem.localPath;

    return null;
}

function hasLyricContent(source: ILyric.ILyricSource | null): source is ILyric.ILyricSource {
    return !!source && (hasRichOriginal(source) || !!source.translation);
}

/** 读取音频内嵌歌词（ID3v2 USLT / MP4 ©lyr / Vorbis UNSYNCEDLYRICS）。 */
async function readEmbeddedLyric(filePath: string): Promise<string | null> {
    try {
        const content = await tauriInvoke<string | null>('local_read_lyric', { filePath });
        return typeof content === 'string' && content.trim() ? content : null;
    } catch {
        return null;
    }
}

/**
 * getLyric 适配器（Tauri 渲染进程版）。
 * 依次尝试多种歌词获取方式。
 */
export async function getLyricAdapterWeb(
    params: IGetLyricParams,
    deps: IGetLyricAdapterDeps,
): Promise<ILyric.ILyricSource | null> {
    const { musicItem } = params;

    let rawLrc = musicItem.rawLrc;
    let lrcUrl = musicItem.lrc;
    let translation: string | undefined;
    let romanization: string | undefined;

    // ─── Step 0: 用户手动关联歌词优先；自动匹配缓存留到本地歌词之后 ───
    const associated = await deps.mediaMeta.getAssociatedLyric(
        musicItem.platform,
        String(musicItem.id),
    );
    let autoAssociated: IMediaMeta['associatedLyric'] | null = null;
    if (associated) {
        if (associated.source !== 'auto') {
            // 0a: 有缓存的歌词内容（旧 rawLrc 或新的富歌词字段），直接返回
            const cachedSource = toLyricSource(associated, true);
            if (hasLyricContent(cachedSource)) {
                return cachedSource;
            }

            // 0b: 有关联的 musicItem 但无缓存文本，调用其所属插件的 getLyric
            //     自引用保护：关联歌曲不能是自己（避免死循环）
            if (associated.musicItem && !isSameMedia(associated.musicItem, musicItem)) {
                try {
                    const linkedSource = toLyricSource(
                        await deps.callPluginMethod({
                            platform: associated.musicItem.platform,
                            method: 'getLyric',
                            args: [associated.musicItem],
                        }),
                        true,
                    );

                    if (linkedSource) {
                        // 回写缓存到 mediaMeta，明确标记为用户手动关联
                        await deps.mediaMeta.setMeta(musicItem.platform, String(musicItem.id), {
                            associatedLyric: {
                                musicItem: associated.musicItem,
                                ...toCachedLyric(linkedSource),
                                source: 'manual',
                            },
                        });

                        return linkedSource;
                    }
                } catch {
                    // 关联歌词插件调用失败，继续后续步骤
                }
            }
        } else {
            autoAssociated = associated;
        }
    }

    // ─── Step 1: 本地同名歌词与音频内嵌歌词优先 ───
    // 只要存在本地文件，就必须检查本地歌词，不能被 rawLrc 或旧自动缓存挡住。
    const localPath = await getLocalPath(musicItem, deps.mediaMeta, deps.musicItemProvider, true);
    if (localPath) {
        const { dir, base } = splitPath(localPath);
        const fileName = stripExt(base);
        const lrcPathWithoutExt = `${dir}${fileName}`;
        const lrcTranslationPathWithoutExt = `${dir}${fileName}-tr`;

        let ttml: string | undefined;
        for (const ext of ['.ttml', '.TTML']) {
            const ttmlFilePath = lrcPathWithoutExt + ext;
            if (await isFile(ttmlFilePath)) {
                ttml = (await readTextFile(ttmlFilePath)) ?? undefined;
                if (ttml) break;
            }
        }

        let sidecarRawLrc: string | undefined;
        let sidecarTranslation: string | undefined;
        for (const ext of ['.lrc', '.LRC', '.txt']) {
            const lrcFilePath = lrcPathWithoutExt + ext;
            if (await isFile(lrcFilePath)) {
                sidecarRawLrc = (await readTextFile(lrcFilePath)) ?? undefined;
                if (sidecarRawLrc) {
                    const trFilePath = lrcTranslationPathWithoutExt + ext;
                    if (await isFile(trFilePath)) {
                        sidecarTranslation = (await readTextFile(trFilePath)) ?? undefined;
                    }
                    break;
                }
            }
        }

        // TTML 有效时 parser 优先用它；同名 LRC 优先于 musicItem 自带的 rawLrc。
        const finalRawLrc = sidecarRawLrc ?? (ttml ? rawLrc : undefined);
        if (ttml || sidecarRawLrc) {
            return {
                ...(ttml ? { ttml } : {}),
                ...(finalRawLrc ? { rawLrc: finalRawLrc } : {}),
                ...(sidecarTranslation ? { translation: sidecarTranslation } : {}),
                lrc: lrcUrl,
            };
        }

        // 同目录没有 TTML/LRC 时，再读音频内嵌歌词；顺序仍高于在线缓存。
        const embeddedLyric = await readEmbeddedLyric(localPath);
        if (embeddedLyric) {
            return {
                rawLrc: embeddedLyric,
                lrc: lrcUrl,
            };
        }
    }

    // ─── Step 2: 自动在线匹配缓存只能在本地歌词缺失时兜底 ───
    if (autoAssociated) {
        const cachedSource = toLyricSource(autoAssociated, true);
        if (hasLyricContent(cachedSource)) {
            return cachedSource;
        }

        if (autoAssociated.musicItem && !isSameMedia(autoAssociated.musicItem, musicItem)) {
            try {
                const linkedSource = toLyricSource(
                    await deps.callPluginMethod({
                        platform: autoAssociated.musicItem.platform,
                        method: 'getLyric',
                        args: [autoAssociated.musicItem],
                    }),
                    true,
                );

                if (linkedSource) {
                    await deps.mediaMeta.setMeta(musicItem.platform, String(musicItem.id), {
                        associatedLyric: {
                            musicItem: autoAssociated.musicItem,
                            ...toCachedLyric(linkedSource),
                            source: 'auto',
                        },
                    });
                    return linkedSource;
                }
            } catch {
                // 自动缓存恢复失败，继续后续步骤
            }
        }
    }

    // ─── Step 3: musicItem 自身已有 rawLrc，直接返回（非本地快路径） ───
    if (rawLrc) {
        return {
            rawLrc,
            lrc: lrcUrl,
        };
    }

    // ─── Step 4: 调用插件 getLyric ───
    try {
        const lrcSource = await deps.callPluginMethod({
            platform: musicItem.platform,
            method: 'getLyric',
            args: [musicItem],
        });

        // rich-only（只有 ttml / yrc / qrc / krc / lines）也视为有效歌词源
        const pluginSource = toLyricSource(lrcSource);
        if (pluginSource) return pluginSource;

        // 插件没有给出正文时，保留 URL / 翻译 / 音译供后续步骤使用
        const pluginFields = pickLyricSource(lrcSource);
        lrcUrl = readLyricString(lrcSource, 'lrc') || lrcUrl;
        translation = pluginFields.translation;
        romanization = pluginFields.romanization;
    } catch {
        // 插件获取歌词失败，继续下一步
    }

    // ─── Step 5: 通过 lrcUrl 远程获取 ───
    if (lrcUrl) {
        const text = await fetchText(lrcUrl);
        if (text) {
            if (isTtmlUrl(lrcUrl)) {
                return {
                    ttml: text,
                    lrc: lrcUrl,
                    translation,
                    romanization,
                };
            }

            rawLrc = text;

            return {
                rawLrc,
                lrc: lrcUrl,
                translation,
                romanization,
            };
        }
    }

    // ─── Step 6: 自动匹配——跨平台精确搜索匹配歌词并缓存 ───
    const autoMatchEnabled = deps.isAutoMatchEnabled ? await deps.isAutoMatchEnabled() : false;
    if (autoMatchEnabled && musicItem.title && deps.listLyricSearchPlugins) {
        const plugins = deps.listLyricSearchPlugins();
        const matched = await matchTrackAcrossPlugins<ILyric.ILyricSource>({
            musicItem,
            plugins,
            searchType: 'lyric',
            callPluginMethod: deps.callPluginMethod,
            excludeOwnPlatform: true,
            isPreferredResult: isSyncedLyricSource,
            extract: async (candidate, platform) => {
                const lyricSource = await deps.callPluginMethod({
                    platform,
                    method: 'getLyric',
                    args: [candidate],
                });
                return toLyricSource(lyricSource);
            },
        });

        if (matched) {
            // 回写自动匹配缓存；source=auto 保证后续不会压过本地歌词
            await deps.mediaMeta.setMeta(musicItem.platform, String(musicItem.id), {
                associatedLyric: {
                    musicItem: matched.candidate,
                    ...toCachedLyric(matched.result),
                    source: 'auto',
                },
            });

            return matched.result;
        }
    }

    return null;
}
