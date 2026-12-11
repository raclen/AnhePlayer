/**
 * 跨平台曲目、歌词与封面统一精确匹配器
 *
 * 对齐 any-listen / 移动端 LxTrackMatcher 策略：
 * - 歌手缺失或为占位符时，支持按 `-` 正反拆解歌名与文件名；
 * - 对标题、多歌手归一化、版本关键词（伴奏/Live/DJ/翻唱等）与时长进行综合打分；
 * - 自动匹配跳过不可信候选，避免无关搜索结果污染本地缓存。
 */
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { throwIfLxCancelled, withLxTimeout } from '@infra/pluginManager/common/lxRuntime';
import type { ICallPluginMethodParams } from '@appTypes/infra/pluginManager';
import { toSimplifiedChinese } from './chineseScriptNormalizer';

export interface IMatchQuery {
    title: string;
    artist: string;
    keyword: string;
}

export type TrackCallPluginMethodFn = (params: {
    hash?: string;
    platform?: string;
    method: string;
    args: any[];
}) => Promise<any>;

export interface IMatchTrackParams<T> {
    musicItem: IMusic.IMusicItem;
    plugins: Array<{ platform: string }>;
    searchType: 'music' | 'lyric';
    callPluginMethod: TrackCallPluginMethodFn;
    excludeOwnPlatform?: boolean;
    extract: (candidate: IMusic.IMusicItem, platform: string) => Promise<T | null> | T | null;
    /** 可选偏好校验：满足时立即返回（如同步歌词），否则暂存兜底并继续跨平台寻找更优结果 */
    isPreferredResult?: (result: T) => boolean;
}

const IGNORED_ARTISTS = new Set([
    '<unknown>',
    'unknown',
    '未知歌手',
    '未知艺人',
    '群星',
    'various artists',
]);

const VARIANT_KEYWORDS = [
    '伴奏',
    'instrumental',
    'karaoke',
    'dj',
    'remix',
    '纯音乐',
    'live',
    '现场',
    '翻唱',
    'cover',
    'acapella',
    '清唱',
    '片段',
    '试听',
    '铃声',
];

const MULTI_SPACE_REGEX = /\s+/g;
const BRACKET_CONTENT_REGEX = /[(\uff08[\u3010][^)\uff09\]\u3011]*[)\uff09\]\u3011]/g;
const PUNCT_REGEX = /[\s'.,，&"、()（）`~\-<>|/[\]!！]/g;
const DASH_SPLIT_REGEX = /\s*[-–—]\s*/;

const MAX_QUERY_ATTEMPTS = 4;
const MAX_CANDIDATES_PER_PLUGIN = 2;
const MIN_ACCEPT_SCORE = 60;

function normalizeText(text: unknown): string {
    if (typeof text !== 'string') return '';
    return toSimplifiedChinese(text)
        .toLowerCase()
        .replace(/\u3000/g, ' ')
        .replace(MULTI_SPACE_REGEX, ' ')
        .trim();
}

function stripPunctuation(text: string): string {
    return text.replace(PUNCT_REGEX, '');
}

function stripBrackets(text: string): string {
    return text.replace(BRACKET_CONTENT_REGEX, '').replace(MULTI_SPACE_REGEX, ' ').trim();
}

function splitArtists(raw: unknown): string[] {
    if (typeof raw !== 'string') return [];
    return raw
        .split(/[/,，、&;]/g)
        .map((part) => normalizeText(part))
        .filter((part) => part.length > 0 && !IGNORED_ARTISTS.has(part));
}

function sanitizeArtist(raw: unknown): string {
    return splitArtists(raw).join(' / ');
}

function splitDashPair(text: string): [string, string] | null {
    const match = DASH_SPLIT_REGEX.exec(text);
    if (!match || match.index === undefined) return null;
    const left = text.slice(0, match.index).trim();
    const right = text.slice(match.index + match[0].length).trim();
    if (!left || !right) return null;
    return [left, right];
}

function extractFileBaseName(filePath: unknown): string {
    if (typeof filePath !== 'string' || !filePath.trim()) return '';
    const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    const base = idx >= 0 ? filePath.slice(idx + 1) : filePath;
    const dot = base.lastIndexOf('.');
    return (dot > 0 ? base.slice(0, dot) : base).trim();
}

export function toDurationSeconds(duration: unknown): number {
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
        // 兼容部分来源传入毫秒
        return duration > 36000 ? Math.round(duration / 1000) : Math.round(duration);
    }
    if (typeof duration === 'string') {
        const trimmed = duration.trim();
        if (/^\d+$/.test(trimmed)) {
            const num = Number(trimmed);
            return num > 36000 ? Math.round(num / 1000) : num;
        }
        const parts = trimmed.split(':').map((p) => Number(p));
        if (parts.every((n) => Number.isFinite(n) && n >= 0)) {
            if (parts.length === 2) return parts[0] * 60 + parts[1];
            if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        }
    }
    return -1;
}

function containsMeaningfully(haystack: string, needle: string): boolean {
    if (haystack === needle) return true;
    const shorter = haystack.length <= needle.length ? haystack : needle;
    const longer = haystack.length <= needle.length ? needle : haystack;
    if (shorter.length < 2) return false;
    return longer.includes(shorter) && shorter.length * 2 >= longer.length;
}

/** 构造有序查询候选（原始信息优先，缺歌手或带 `-` 时正反拆解文件名与标题） */
export function buildTrackMatchQueries(musicItem: {
    title?: string;
    artist?: string;
    localPath?: string;
}): IMatchQuery[] {
    const cleanTitle = typeof musicItem.title === 'string' ? musicItem.title.trim() : '';
    const cleanArtist = sanitizeArtist(musicItem.artist);
    const seen = new Set<string>();
    const queries: IMatchQuery[] = [];

    const pushQuery = (title: string, artist: string) => {
        const t = title.trim();
        const a = artist.trim();
        if (!t) return;
        const key = `${t}\u0000${a}`;
        if (seen.has(key)) return;
        seen.add(key);
        queries.push({
            title: t,
            artist: a,
            keyword: a ? `${t} ${a}` : t,
        });
    };

    if (cleanTitle) {
        pushQuery(cleanTitle, cleanArtist);
        if (!cleanArtist) {
            const dashed = splitDashPair(cleanTitle);
            if (dashed) {
                const [left, right] = dashed;
                // 先假定「歌手 - 歌名」，再试「歌名 - 歌手」
                pushQuery(right, left);
                pushQuery(left, right);
            }
        }
    }

    const fileBase = extractFileBaseName(musicItem.localPath);
    if (fileBase && fileBase !== cleanTitle) {
        const dashed = splitDashPair(fileBase);
        if (dashed) {
            const [left, right] = dashed;
            pushQuery(right, left);
            pushQuery(left, right);
        } else if (!cleanArtist) {
            pushQuery(fileBase, '');
        }
    }

    return queries.slice(0, MAX_QUERY_ATTEMPTS);
}

/** 为单条搜索候选评分；不满足基础标题门槛或严格模式下歌手失配返回 null */
export function scoreTrackCandidate(
    targetTitle: string,
    targetArtist: string,
    targetDurationSec: number,
    candidate: Pick<IMusic.IMusicItem, 'title' | 'artist' | 'duration'>,
    strict = true,
): number | null {
    const normTargetTitle = normalizeText(targetTitle);
    const normCandidateTitle = normalizeText(candidate?.title);
    if (!normTargetTitle || !normCandidateTitle) return null;

    const compactTargetTitle = stripPunctuation(normTargetTitle);
    const compactCandidateTitle = stripPunctuation(normCandidateTitle);
    const baseTargetTitle = stripBrackets(normTargetTitle);
    const baseCandidateTitle = stripBrackets(normCandidateTitle);

    let score: number;
    if (normTargetTitle === normCandidateTitle) {
        score = 100;
    } else if (compactTargetTitle && compactTargetTitle === compactCandidateTitle) {
        score = 92;
    } else if (baseTargetTitle && baseTargetTitle === baseCandidateTitle) {
        score = 75;
    } else if (containsMeaningfully(normCandidateTitle, normTargetTitle)) {
        score = 45;
    } else if (
        baseTargetTitle &&
        baseCandidateTitle &&
        containsMeaningfully(baseCandidateTitle, baseTargetTitle)
    ) {
        score = 35;
    } else {
        return null;
    }

    // 原歌名不含伴奏/Live/DJ/翻唱等版本字，而候选包含时重罚
    if (
        VARIANT_KEYWORDS.some(
            (kw) => !normTargetTitle.includes(kw) && normCandidateTitle.includes(kw),
        )
    ) {
        score -= 65;
    }

    if (targetArtist.trim()) {
        const targetTokens = splitArtists(targetArtist);
        const candidateTokens = splitArtists(candidate?.artist);
        const artistMatched =
            targetTokens.length > 0 &&
            targetTokens.some((t) =>
                candidateTokens.some((c) => c === t || c.includes(t) || t.includes(c)),
            );
        // 已知歌手时，自动匹配绝不把其它歌手的同名曲目/翻唱误匹配过来
        if (strict && targetTokens.length > 0 && !artistMatched) {
            return null;
        }
        const normTargetAll = [...targetTokens].sort().join('、');
        const normCandidateAll = [...candidateTokens].sort().join('、');
        if (normTargetAll && normTargetAll === normCandidateAll) {
            score += 55;
        } else if (artistMatched) {
            score += 45;
        } else {
            score -= 25;
        }
    }

    const candidateDuration = toDurationSeconds(candidate?.duration);
    if (targetDurationSec > 0 && candidateDuration > 0) {
        const diff = Math.abs(targetDurationSec - candidateDuration);
        if (diff <= 5) {
            score += 35;
        } else if (diff <= 10) {
            score += 15;
        } else if (diff > 20) {
            score -= 65;
        }
    }

    return score;
}

/** 对候选列表过滤并按置信度降序排列 */
export function rankTrackCandidates<
    T extends Pick<IMusic.IMusicItem, 'title' | 'artist' | 'duration'>,
>(
    items: T[],
    targetTitle: string,
    targetArtist: string,
    targetDurationSec: number,
    strict = true,
): T[] {
    if (!Array.isArray(items) || items.length === 0) return [];
    const scored: Array<{ item: T; score: number; index: number }> = [];

    items.forEach((item, index) => {
        const score = scoreTrackCandidate(
            targetTitle,
            targetArtist,
            targetDurationSec,
            item,
            strict,
        );
        if (strict) {
            if (score !== null && score >= MIN_ACCEPT_SCORE) {
                scored.push({ item, score, index });
            }
        } else {
            scored.push({ item, score: score ?? -index, index });
        }
    });

    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    return scored.map((entry) => entry.item);
}

/** 跨平台播放只使用目标目录搜索到的歌曲，不复用原平台 ID。 */
export async function findMatchingMusicOnPlugin(
    musicItem: IMusic.IMusicItem,
    plugin: IPlugin.IPluginDelegate,
    timeoutMs: number,
    callPluginMethod: (params: ICallPluginMethodParams<'search'>) => Promise<any>,
    signal?: AbortSignal,
): Promise<IMusic.IMusicItem | null> {
    throwIfLxCancelled(signal);
    if (
        timeoutMs <= 0 ||
        !plugin.supportedMethod.includes('search') ||
        (plugin.supportedSearchType && !plugin.supportedSearchType.includes('music'))
    ) {
        return null;
    }
    const [query] = buildTrackMatchQueries(musicItem);
    if (!query) return null;

    const result = await withLxTimeout(
        callPluginMethod({
            hash: plugin.hash,
            method: 'search',
            args: [query.keyword, 1, 'music'],
            timeoutMs,
            ...(signal ? { signal } : {}),
        }),
        timeoutMs,
        signal,
    );
    const items: IMusic.IMusicItem[] = Array.isArray(result?.data) ? result.data : [];
    const targetArtists = splitArtists(query.artist);
    const title = normalizeText(query.title);
    const duration = toDurationSeconds(musicItem.duration);
    const eligible = items.filter((item) => {
        if (!item?.id) return false;
        const candidateTitle = normalizeText(item.title);
        if (VARIANT_KEYWORDS.some((key) => title.includes(key) !== candidateTitle.includes(key))) {
            return false;
        }
        const artists = splitArtists(item.artist);
        if (
            targetArtists.length &&
            !targetArtists.some((artist) =>
                artists.some((candidate) => containsMeaningfully(artist, candidate)),
            )
        )
            return false;
        const candidateDuration = toDurationSeconds(item.duration);
        return (
            duration <= 0 || candidateDuration <= 0 || Math.abs(duration - candidateDuration) <= 20
        );
    });
    const ranked = rankTrackCandidates(eligible, query.title, query.artist, duration);
    const album = stripPunctuation(normalizeText(musicItem.album));
    // 保留原有宽容差；时长接近、歌名一致的条目优先选同专辑。
    const exactName = stripPunctuation(title);
    const close = ranked.filter((item) => {
        const candidateDuration = toDurationSeconds(item.duration);
        return (
            duration > 0 &&
            candidateDuration > 0 &&
            Math.abs(duration - candidateDuration) <= 5 &&
            stripPunctuation(normalizeText(item.title)) === exactName
        );
    });
    const best =
        (album && close.find((item) => stripPunctuation(normalizeText(item.album)) === album)) ||
        close[0] ||
        ranked[0];
    return best ? { ...best, id: String(best.id), platform: plugin.platform } : null;
}

/** 跨插件精确搜索并提取结果（用于歌词自动匹配与本地歌曲封面自动匹配） */
export async function matchTrackAcrossPlugins<T>(
    params: IMatchTrackParams<T>,
): Promise<{ result: T; candidate: IMusic.IMusicItem; platform: string } | null> {
    const {
        musicItem,
        plugins,
        searchType,
        callPluginMethod,
        excludeOwnPlatform = true,
        extract,
        isPreferredResult,
    } = params;

    const queries = buildTrackMatchQueries(musicItem);
    if (queries.length === 0 || plugins.length === 0) return null;

    const targetDurationSec = toDurationSeconds(musicItem.duration);
    let fallbackMatch: { result: T; candidate: IMusic.IMusicItem; platform: string } | null = null;

    for (const query of queries) {
        for (const { platform } of plugins) {
            if (platform === LOCAL_PLUGIN_NAME) continue;
            if (excludeOwnPlatform && platform === musicItem.platform) continue;

            try {
                const searchResult = await callPluginMethod({
                    platform,
                    method: 'search',
                    args: [query.keyword, 1, searchType],
                });

                const list: IMusic.IMusicItem[] = Array.isArray(searchResult?.data)
                    ? searchResult.data
                    : [];
                const ranked = rankTrackCandidates(
                    list,
                    query.title,
                    query.artist,
                    targetDurationSec,
                    true,
                ).slice(0, MAX_CANDIDATES_PER_PLUGIN);

                for (const candidate of ranked) {
                    const extracted = await extract(candidate, platform);
                    if (extracted !== null && extracted !== undefined) {
                        const hit = { result: extracted, candidate, platform };
                        if (!isPreferredResult || isPreferredResult(extracted)) {
                            return hit;
                        }
                        if (!fallbackMatch) {
                            fallbackMatch = hit;
                        }
                    }
                }
            } catch {
                // 当前插件搜索或提取失败，尝试下一个插件
            }
        }
    }

    return fallbackMatch;
}
