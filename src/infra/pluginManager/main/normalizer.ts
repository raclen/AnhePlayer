/**
 * pluginManager — 方法标准化器
 *
 * 为每个插件方法定义 beforeCall（输入清洗）、afterCall（输出标准化）、defaultResult（默认返回值）。
 * 替代多处 switch/if 分支，实现统一的调用前后处理。
 */

import { cleanMediaInput, resetMediaItem, resetMediaItems } from '../common/mediaUtil';

/**
 * 方法标准化器定义。
 * - beforeCall: 在调用插件方法前对参数进行清洗/转换。接收原始 args 数组，返回新 args。
 * - afterCall: 在调用插件方法后对返回值进行标准化。接收原始返回值、平台名及原始调用参数。
 * - defaultResult: 当插件未实现该方法时的默认返回值工厂。接收原始调用参数。
 */
interface IMethodNormalizer {
    beforeCall?: (args: any[]) => any[];
    afterCall?: (result: any, platform: string, args: any[]) => any;
    defaultResult?: (args: any[]) => any;
}

// ─── 歌词源标准化 ───

/** getLyric 返回值里按字符串透传的歌词内容字段 */
const LYRIC_CONTENT_FIELDS = [
    'rawLrc',
    'translation',
    'romanization',
    'ttml',
    'yrc',
    'qrc',
    'krc',
] as const;

/** 结构化歌词的体量上限，超出后按降级规则处理，避免异常插件拖垮宿主 */
const MAX_LYRIC_LINES = 3000;
const MAX_LYRIC_SEGMENTS = 300;
const MAX_LYRIC_TEXT_LENGTH = 300_000;
const MAX_LINE_TEXT_LENGTH = 1_000;
const MAX_LYRIC_TOTAL_SEGMENTS = 20_000;
const MAX_LYRIC_VOICE_LENGTH = 100;

interface ILyricBudget {
    segments: number;
    chars: number;
}

function safeLyricArrayLength(array: unknown[], max: number): number | undefined {
    const length: unknown = array.length;
    return typeof length === 'number' && Number.isInteger(length) && length >= 0 && length <= max
        ? length
        : undefined;
}

function toLyricMs(value: number): number {
    return Math.round(value) + 0;
}

function isLyricStart(value: unknown): value is number {
    return typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function isLyricEnd(value: unknown, start: number): value is number {
    return typeof value === 'number' && value >= start && value <= Number.MAX_SAFE_INTEGER;
}

/**
 * 校验一段文本（原文 / 译文 / 音译共用）。
 * 片段时间不合规时降级为整行字符串，没有可显示文字时返回 undefined。
 */
function normalizeLyricText(
    value: unknown,
    lineStart: number,
    lineEnd: number | undefined,
    budget: ILyricBudget,
): ILyric.ILyricText | undefined {
    if (typeof value === 'string') {
        if (value.length > MAX_LINE_TEXT_LENGTH || !value.trim()) return undefined;
        budget.chars += value.length;
        return value;
    }
    if (!Array.isArray(value)) return undefined;
    const count = safeLyricArrayLength(value, MAX_LYRIC_SEGMENTS);
    if (count === undefined) return undefined;

    const segments: ILyric.ILyricSegment[] = [];
    let plain = '';
    let timed = budget.segments <= MAX_LYRIC_TOTAL_SEGMENTS;
    let prevStart = lineStart;

    for (let i = 0; i < count; ++i) {
        const raw = value[i];
        const segText: unknown = raw?.text;
        if (typeof segText !== 'string') return undefined;
        if (segText === '') continue;
        plain += segText;
        if (plain.length > MAX_LINE_TEXT_LENGTH) return undefined;
        if (!timed) continue;

        const segStart: unknown = raw.start;
        if (
            !isLyricStart(segStart) ||
            segStart < prevStart ||
            (lineEnd !== undefined && segStart > lineEnd)
        ) {
            timed = false;
            continue;
        }
        prevStart = segStart;

        const segment: ILyric.ILyricSegment = { start: toLyricMs(segStart), text: segText };
        const segEnd: unknown = raw.end;
        if (isLyricEnd(segEnd, segStart)) segment.end = toLyricMs(segEnd);
        segments.push(segment);
    }

    if (!plain.trim()) return undefined;
    budget.chars += plain.length;
    if (!timed) return plain;
    budget.segments += segments.length;
    return segments;
}

function lyricTextToPlainText(text: ILyric.ILyricText): string {
    return typeof text === 'string' ? text : text.map((segment) => segment.text).join('');
}

function normalizeLyricLine(raw: any, budget: ILyricBudget): ILyric.ILyricLine | undefined {
    if (!raw || typeof raw !== 'object') return undefined;

    const start: unknown = raw.start;
    if (!isLyricStart(start)) return undefined;
    const rawEnd: unknown = raw.end;
    const end: number | undefined = isLyricEnd(rawEnd, start) ? rawEnd : undefined;

    const original = normalizeLyricText(raw.original, start, end, budget);
    if (original === undefined) return undefined;

    const line: ILyric.ILyricLine = { start: toLyricMs(start), original };
    if (end !== undefined) line.end = toLyricMs(end);

    const translation = normalizeLyricText(raw.translation, start, end, budget);
    if (translation !== undefined) line.translation = translation;
    const romanization = normalizeLyricText(raw.romanization, start, end, budget);
    if (romanization !== undefined) line.romanization = romanization;

    const voice: unknown = raw.voice;
    if (typeof voice === 'string' && voice && voice.length <= MAX_LYRIC_VOICE_LENGTH) {
        line.voice = voice;
    }
    if (raw.isBackground === true) line.isBackground = true;

    return line;
}

/**
 * 校验并降级结构化歌词 lines。
 *
 * 片段不合法时降级为整行字符串；行不合法时丢弃；返回 undefined 表示放弃 lines，
 * 调用方继续走 rawLrc / translation / romanization 的旧路径。
 */
export function normalizeLyricLines(lines: unknown): ILyric.ILyricLine[] | undefined {
    if (!Array.isArray(lines)) return undefined;
    const count = safeLyricArrayLength(lines, MAX_LYRIC_LINES);
    if (count === undefined) return undefined;

    const budget: ILyricBudget = { segments: 0, chars: 0 };
    const result: ILyric.ILyricLine[] = [];
    for (let i = 0; i < count; ++i) {
        const line = normalizeLyricLine(lines[i], budget);
        if (line) result.push(line);
        if (budget.chars > MAX_LYRIC_TEXT_LENGTH) return undefined;
    }
    if (result.length === 0) return undefined;

    // 全部是背景行时没有任何一行能成为当前行，统一按普通行处理
    if (result.every((line) => line.isBackground)) {
        for (const line of result) delete line.isBackground;
    }

    // 片段总数超预算时只保留行级时间，所有文本降级为字符串
    if (budget.segments > MAX_LYRIC_TOTAL_SEGMENTS) {
        for (const line of result) {
            line.original = lyricTextToPlainText(line.original);
            if (line.translation !== undefined) {
                line.translation = lyricTextToPlainText(line.translation);
            }
            if (line.romanization !== undefined) {
                line.romanization = lyricTextToPlainText(line.romanization);
            }
        }
    }

    // start 相同时主行排在背景行前面；同 start 的主行之间保持插件给的顺序
    return result.sort(
        (a, b) => a.start - b.start || (a.isBackground ? 1 : 0) - (b.isBackground ? 1 : 0),
    );
}

/**
 * 标准化 getLyric 的返回值。
 *
 * 只保留协议字段：字符串字段必须真的是字符串；lines 经过校验降级。
 * 插件 rich-only（只有 ttml / yrc / qrc / krc / lines）时也返回有效对象。
 */
function normalizeLyricSource(result: any): Record<string, unknown> {
    const output: Record<string, unknown> = {};

    for (const key of LYRIC_CONTENT_FIELDS) {
        try {
            const value = result[key];
            if (typeof value === 'string') output[key] = value;
        } catch {
            // 单个字段读取失败不影响其他字段
        }
    }

    try {
        const lrc = result.lrc;
        if (typeof lrc === 'string') output.lrc = lrc;
    } catch {
        // lrc 读取失败按没有处理
    }

    try {
        const lines = normalizeLyricLines(result.lines);
        if (lines) output.lines = lines;
    } catch {
        // lines 读取或校验失败时按没有结构化歌词处理
    }

    return output;
}

/**
 * 各插件方法的标准化器注册表。
 * 未注册的方法将直接透传。
 */
export const methodNormalizers: Partial<
    Record<keyof IPlugin.IPluginInstanceMethods, IMethodNormalizer>
> = {
    // ─── search ───
    search: {
        afterCall(result, platform) {
            if (!result) return { isEnd: true, data: [] };
            return {
                isEnd: result.isEnd ?? true,
                data: resetMediaItems(result.data, platform),
            };
        },
        defaultResult: () => ({ isEnd: true, data: [] }),
    },

    // ─── getMediaSource ───
    getMediaSource: {
        beforeCall(args) {
            // args: [musicItem, quality]
            return [cleanMediaInput(args[0]), args[1]];
        },
        afterCall(result, _platform, args) {
            // 插件返回但无 url 时返回 null，
            // 表示此音质不可用，adapter 层据此跳过重试直接尝试下一音质。
            const url = result?.url ?? (args[0] as any)?.qualities?.[args[1]]?.url;
            if (!url) {
                return null;
            }
            return {
                url,
                headers: result?.headers,
                userAgent: result?.headers?.['user-agent'],
                quality: result?.quality ?? args[1],
            };
        },
        defaultResult(args) {
            // 插件未实现时，返回 musicItem 自身的 qualities URL 或 url
            const musicItem = args[0];
            const quality = args[1] as IMusic.IQualityKey;
            const url =
                (musicItem?.qualities as Record<string, { url?: string }> | undefined)?.[quality]
                    ?.url ?? musicItem?.url;

            if (!url) return null;
            return { url, quality };
        },
    },

    // ─── getMusicInfo ───
    getMusicInfo: {
        beforeCall(args) {
            return [cleanMediaInput(args[0])];
        },
        afterCall(result, platform) {
            return resetMediaItem(result, platform);
        },
        defaultResult: () => null,
    },

    // ─── getLyric ───
    getLyric: {
        beforeCall(args) {
            return [cleanMediaInput(args[0])];
        },
        afterCall(result) {
            if (!result) return null;
            // 翻译提升逻辑统一在 getLyricAdapter 中处理，此处做字段透传与结构化歌词校验
            return normalizeLyricSource(result);
        },
        defaultResult: () => null,
    },

    // ─── getAlbumInfo ───
    getAlbumInfo: {
        beforeCall(args) {
            // args: [albumItem, page]
            return [cleanMediaInput(args[0]), args[1]];
        },
        afterCall(result, platform, args) {
            if (!result) throw new Error();

            const albumItem = args[0] as IAlbum.IAlbumItem;
            const page = args[1] as number;

            // resetMediaItem + 设置 album 字段
            result?.musicList?.forEach((_: any) => {
                resetMediaItem(_, platform);
                _.album = albumItem.title;
            });

            if (page <= 1) {
                // 合并信息
                return {
                    albumItem: { ...albumItem, ...(result?.albumItem ?? {}) },
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            } else {
                return {
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            }
        },
        defaultResult(args) {
            // 插件未实现时，返回 albumItem 自身的 musicList
            const albumItem = args[0] as IAlbum.IAlbumItem;
            return {
                isEnd: true,
                albumItem,
                musicList: (albumItem?.musicList ?? []).map((it: any) =>
                    resetMediaItem(it, albumItem.platform),
                ),
            };
        },
    },

    // ─── getMusicSheetInfo ───
    getMusicSheetInfo: {
        beforeCall(args) {
            return [cleanMediaInput(args[0]), args[1]];
        },
        afterCall(result, platform, args) {
            if (!result) throw new Error();

            const sheetItem = args[0] as IMusic.IMusicSheetItem;
            const page = args[1] as number;

            result?.musicList?.forEach((_: any) => {
                resetMediaItem(_, platform);
            });

            if (page <= 1) {
                return {
                    sheetItem: { ...sheetItem, ...(result?.sheetItem ?? {}) },
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            } else {
                return {
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            }
        },
        defaultResult(args) {
            const sheetItem = args[0] as IMusic.IMusicSheetItem;
            return {
                sheetItem,
                musicList: sheetItem?.musicList ?? [],
                isEnd: true,
            };
        },
    },

    // ─── getArtistWorks ───
    getArtistWorks: {
        beforeCall(args) {
            // args: [artistItem, page, type]
            return [cleanMediaInput(args[0]), args[1], args[2]];
        },
        afterCall(result, platform) {
            if (!result) return { isEnd: true, data: [] };
            return {
                isEnd: result.isEnd ?? true,
                data: resetMediaItems(result.data, platform),
            };
        },
        defaultResult: () => ({ isEnd: true, data: [] }),
    },

    // ─── importMusicSheet ───
    importMusicSheet: {
        afterCall(result, platform) {
            return resetMediaItems(result, platform);
        },
        defaultResult: () => [],
    },

    // ─── importMusicItem ───
    importMusicItem: {
        afterCall(result, platform) {
            return resetMediaItem(result, platform);
        },
        defaultResult: () => null,
    },

    // ─── getTopLists ───
    // 旧版不对 getTopLists 结果做 resetMediaItem，保持一致
    getTopLists: {
        afterCall(result) {
            if (!result || !Array.isArray(result)) return [];
            return result;
        },
        defaultResult: () => [],
    },

    // ─── getTopListDetail ───
    getTopListDetail: {
        afterCall(result, platform) {
            if (!result) return { isEnd: true, musicList: [] };

            if (result.musicList) {
                result.musicList = resetMediaItems(result.musicList, platform);
            }
            if (result.isEnd !== false) {
                result.isEnd = true;
            }
            return result;
        },
        defaultResult: (args) => ({ isEnd: true, topListItem: args[0], musicList: [] }),
    },

    // ─── getRecommendSheetTags ───
    // 旧版不对 getRecommendSheetTags 结果做 resetMediaItem，保持一致
    getRecommendSheetTags: {
        afterCall(result) {
            if (!result) return { data: [] };
            return result;
        },
        defaultResult: () => ({ data: [] }),
    },

    // ─── getRecommendSheetsByTag ───
    getRecommendSheetsByTag: {
        afterCall(result, platform) {
            if (!result) return { isEnd: true, data: [] };
            return {
                isEnd: result.isEnd ?? true,
                data: resetMediaItems(result.data, platform),
            };
        },
        defaultResult: () => ({ isEnd: true, data: [] }),
    },

    // ─── getMusicComments ───
    getMusicComments: {
        beforeCall(args) {
            return [cleanMediaInput(args[0]), args[1]];
        },
        afterCall(result) {
            if (!result) return { isEnd: true, data: [] };
            return result;
        },
        defaultResult: () => ({ isEnd: true, data: [] }),
    },
};
