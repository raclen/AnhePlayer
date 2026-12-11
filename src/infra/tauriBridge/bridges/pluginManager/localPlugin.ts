/**
 * Tauri 桥接：pluginManager — 内置「本地」插件（渲染进程版）
 *
 * 由 src/main/core/builtinPlugins/localPlugin.ts 移植：
 * - 扫描入库的元数据由 localMusicStore 负责（标题/歌手/专辑/时长）
 * - 封面与内嵌歌词按需向 Rust 取（local_export_cover / local_read_lyric）：
 *   扫描时逐首解析会让曲库体积与内存暴涨，且当前歌曲对象会写入 localStorage，
 *   内嵌封面最大接近 900KB（base64 后 ×1.33），必须走缓存文件 + asset URL
 * - 播放 URL 使用 Tauri asset 协议（支持大文件流式播放，避免整文件读入内存）
 * - 歌词仅透传 rawLrc，同名 .lrc 文件由 lyricAdapter Step 2 处理（优先于内嵌歌词）
 */
import { LOCAL_PLUGIN_NAME, SUPPORTED_AUDIO_EXTS } from '@common/constant';
import { tauriInvoke } from '../../ipc';
import {
    baseNameNoExt,
    extOf,
    fileUrlFromPath,
    fileUrlToPath,
    isAbsolutePath,
    joinPath,
    splitPath,
} from '../data/pathUtils';
import { pathToAssetUrl as toAssetUrl } from '../fsUtil';
import { matchTrackAcrossPlugins, type TrackCallPluginMethodFn } from './trackMatcher';

export interface ILocalPluginDeps {
    callPluginMethod: TrackCallPluginMethodFn;
    listMusicSearchPlugins: () => Array<{ platform: string }>;
    isAutoMatchCoverEnabled: () => Promise<boolean> | boolean;
    getMatchedArtwork: (platform: string, musicId: string) => Promise<string | null>;
    saveMatchedArtwork: (platform: string, musicId: string, artwork: string) => Promise<void>;
    cacheMatchedArtwork?: (cacheKey: string, url: string) => Promise<string | null>;
    isReadableFile?: (path: string) => Promise<boolean>;
}

let localPluginDeps: ILocalPluginDeps | null = null;

/** 注入本地插件的在线封面自动匹配与缓存依赖 */
export function configureLocalPluginDeps(deps: ILocalPluginDeps): void {
    localPluginDeps = deps;
}

const COVER_MISS_TTL_MS = 5 * 60 * 1000;
const missedCoverCache = new Map<string, number>();

const SIDECAR_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.JPG', '.JPEG', '.PNG', '.WEBP'];
const COMMON_COVER_NAMES = ['cover', 'Cover', 'folder', 'Folder'];

// ─── 工具 ───

/** 尽力读取 i18n（应用启动后模块已加载），失败时返回兜底文案 */
async function t(key: string, fallback: string): Promise<string> {
    try {
        const mod = await import('@infra/i18n/renderer');
        const text = mod.default.t(key);
        return text && text !== key ? text : fallback;
    } catch {
        return fallback;
    }
}

/** 解析 musicItem 的本地路径（localPath 优先，其次 file URL 或本机绝对路径） */
function resolveLocalPath(musicItem: any): string | null {
    if (musicItem?.localPath) return String(musicItem.localPath);
    const u = musicItem?.url;
    if (typeof u === 'string' && u) {
        try {
            const path = fileUrlToPath(u);
            if (isAbsolutePath(path)) return path;
        } catch {
            /* 忽略无效的本地 URL */
        }
    }
    return null;
}

/**
 * 稳定的路径哈希（FNV-1a 双通道，16 位十六进制）。
 * 使用稳定的双通道路径哈希标识本地曲目。
 */
function hashPath(p: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5 ^ 0x9e3779b9;
    for (let i = 0; i < p.length; i++) {
        const c = p.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

// ─── 内嵌封面 / 歌词 ───

/** 封面缓存文件的路径 → asset URL；失败返回 null */
async function readEmbeddedCover(filePath: string): Promise<string | null> {
    try {
        const coverPath = await tauriInvoke<string | null>('local_export_cover', { filePath });
        return coverPath ? toAssetUrl(coverPath) : null;
    } catch {
        return null;
    }
}

async function isReadableFile(filePath: string): Promise<boolean> {
    try {
        return !!(await tauriInvoke<boolean>('fs_is_file', { path: filePath }));
    } catch {
        return false;
    }
}

/** 读取同目录同名图片或通用 `cover.*` / `folder.*` 封面 */
async function readSidecarCover(filePath: string): Promise<string | null> {
    const { dir } = splitPath(filePath);
    const base = baseNameNoExt(filePath);
    if (!dir) return null;

    if (base) {
        for (const ext of SIDECAR_IMAGE_EXTS) {
            const candidate = `${dir}${base}${ext}`;
            if (await isReadableFile(candidate)) {
                return toAssetUrl(candidate);
            }
        }
    }

    for (const coverName of COMMON_COVER_NAMES) {
        for (const ext of SIDECAR_IMAGE_EXTS) {
            const candidate = `${dir}${coverName}${ext}`;
            if (await isReadableFile(candidate)) {
                return toAssetUrl(candidate);
            }
        }
    }

    return null;
}

/** 读取内嵌歌词文本；任一环节失败返回 null，交给适配器继续下一步 */
async function readEmbeddedLyric(filePath: string): Promise<string | null> {
    try {
        const text = await tauriInvoke<string | null>('local_read_lyric', { filePath });
        return typeof text === 'string' && text.trim() ? text : null;
    } catch {
        return null;
    }
}

// ─── 导入 ───

/** 解析单个本地音乐文件为曲目（标题取文件名，标签解析在扫描入库时完成） */
async function parseLocalMusicItem(filePath: string): Promise<IMusic.IMusicItem> {
    const title = baseNameNoExt(filePath) || filePath;

    return {
        id: hashPath(filePath),
        platform: LOCAL_PLUGIN_NAME,
        title,
        artist: await t('media.unknown_artist', '未知歌手'),
        album: await t('media.unknown_album', '未知专辑'),
        duration: null,
        url: fileUrlFromPath(filePath),
        localPath: filePath,
    };
}

/** 解析文件夹中所有支持格式的本地音乐文件 */
async function parseLocalMusicItemFolder(folderPath: string): Promise<IMusic.IMusicItem[]> {
    try {
        const names = await tauriInvoke<string[] | null>('fs_read_dir', { path: folderPath });
        if (!Array.isArray(names)) return [];
        const musicFiles = names.filter((name) => SUPPORTED_AUDIO_EXTS.has(extOf(name)));
        return await Promise.all(
            musicFiles.map((name) => parseLocalMusicItem(joinPath(folderPath, name))),
        );
    } catch {
        return [];
    }
}

// ─── 插件定义 ───

const localPluginDefine: IPlugin.IPluginInstance = {
    platform: LOCAL_PLUGIN_NAME,
    _path: '', // 内建插件不从磁盘加载，无需路径
    async getMediaSource(musicItem) {
        const localPath = resolveLocalPath(musicItem);
        if (!localPath) return null;
        return {
            url: toAssetUrl(localPath),
        };
    },
    async getLyric(musicItem) {
        // 同名 .lrc 文件由 lyricAdapter 的 Step 2 统一处理（优先于内嵌歌词）
        if ((musicItem as any)?.rawLrc) {
            return {
                rawLrc: (musicItem as any).rawLrc,
            };
        }
        // 回退到内嵌歌词（ID3v2 USLT / MP4 ©lyr / Vorbis UNSYNCEDLYRICS）
        const localPath = resolveLocalPath(musicItem);
        if (!localPath) return null;
        const rawLrc = await readEmbeddedLyric(localPath);
        return rawLrc ? { rawLrc } : null;
    },
    async importMusicItem(filePath) {
        return parseLocalMusicItem(filePath);
    },
    async importMusicSheet(folderPath) {
        return parseLocalMusicItemFolder(folderPath);
    },
    async getMusicInfo(musicItem) {
        // 播放时异步补封面（trackPlayer 在 setCurrentMusic 后调用）。
        // 已有 artwork 时直接返回，避免重复导出缓存文件。
        if ((musicItem as any)?.artwork) return null;
        const localPath = resolveLocalPath(musicItem);
        if (localPath) {
            const embedded = await readEmbeddedCover(localPath);
            if (embedded) return { artwork: embedded };

            const sidecar = await readSidecarCover(localPath);
            if (sidecar) return { artwork: sidecar };
        }

        const deps = localPluginDeps;
        if (!deps || !musicItem?.id) return null;
        const platform = musicItem.platform || LOCAL_PLUGIN_NAME;
        const musicId = String(musicItem.id);
        const cacheKey = localPath || `${platform}:${musicId}`;
        const checkFile = deps.isReadableFile ?? isReadableFile;

        const persistRemoteCover = async (remoteUrl: string): Promise<string> => {
            if (
                deps.cacheMatchedArtwork &&
                (remoteUrl.startsWith('http://') || remoteUrl.startsWith('https://'))
            ) {
                try {
                    const localCoverPath = await deps.cacheMatchedArtwork(cacheKey, remoteUrl);
                    if (localCoverPath) {
                        try {
                            await deps.saveMatchedArtwork(platform, musicId, localCoverPath);
                        } catch {
                            /* 持久化失败不影响本次返回 */
                        }
                        return toAssetUrl(localCoverPath);
                    }
                } catch {
                    /* 离线或下载失败时回退原 URL */
                }
            }
            try {
                await deps.saveMatchedArtwork(platform, musicId, remoteUrl);
            } catch {
                /* 持久化失败不影响本次返回 */
            }
            return remoteUrl;
        };

        let cached: string | null = null;
        try {
            cached = await deps.getMatchedArtwork(platform, musicId);
        } catch {
            cached = null;
        }
        if (cached) {
            if (isAbsolutePath(cached)) {
                if (await checkFile(cached)) {
                    return { artwork: toAssetUrl(cached) };
                }
            } else if (cached.startsWith('http://') || cached.startsWith('https://')) {
                return { artwork: await persistRemoteCover(cached) };
            } else {
                return { artwork: cached };
            }
        }

        const enabled = await deps.isAutoMatchCoverEnabled();
        if (!enabled) return null;

        const negKey = `${platform}\u0000${musicId}`;
        const missedAt = missedCoverCache.get(negKey);
        if (missedAt !== undefined && Date.now() - missedAt < COVER_MISS_TTL_MS) {
            return null;
        }

        const matched = await matchTrackAcrossPlugins<string>({
            musicItem: musicItem as IMusic.IMusicItem,
            plugins: deps.listMusicSearchPlugins(),
            searchType: 'music',
            callPluginMethod: deps.callPluginMethod,
            excludeOwnPlatform: true,
            extract: async (candidate, targetPlatform): Promise<string | null> => {
                if (typeof candidate?.artwork === 'string' && candidate.artwork.trim()) {
                    return candidate.artwork.trim();
                }
                try {
                    const info = await deps.callPluginMethod({
                        platform: targetPlatform,
                        method: 'getMusicInfo',
                        args: [candidate],
                    });
                    if (typeof info?.artwork === 'string' && info.artwork.trim()) {
                        return info.artwork.trim();
                    }
                } catch {
                    // ignore
                }
                return null;
            },
        });

        if (matched?.result) {
            missedCoverCache.delete(negKey);
            return { artwork: await persistRemoteCover(matched.result) };
        }

        missedCoverCache.set(negKey, Date.now());
        if (missedCoverCache.size > 128) {
            const oldestKey = missedCoverCache.keys().next().value;
            if (oldestKey !== undefined) missedCoverCache.delete(oldestKey);
        }
        return null;
    },
};

export default localPluginDefine;
