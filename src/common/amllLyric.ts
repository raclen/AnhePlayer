/**
 * AMLL 歌词解析适配层
 *
 * rich 格式（TTML / YRC / QRC / KRC / 增强 LRC / 结构化 lines）统一转换为
 * @applemusic-like-lyrics/core 的 LyricLine 形状；普通 LRC 是否走这里由调用方判断。
 * TTML 一律交给 AMLL 官方解析器，本文件只做归一化与兜底，不重造 TTML 解析。
 */
import type {
    LyricLine as AMLLLyricLine,
    LyricWord as AMLLLyricWord,
    LyricWordBase as AMLLLyricWordBase,
} from '@applemusic-like-lyrics/core';
import { parseLrcLike, parseQrc, parseTTML, parseYrc } from '@applemusic-like-lyrics/lyric';
import type { IParsedLrcItem, IParsedLrcWord } from './lyricParser';

export type RichLyricFormat = 'ttml' | 'yrc' | 'qrc' | 'krc' | 'lrc' | 'structured';

/** AMLL LyricLine 加上我们自己的 voice 标识；AMLL 播放器会忽略这个额外字段 */
export type AMLLRichLyricLine = AMLLLyricLine & {
    voice?: string;
};

export interface RichLyricParseResult {
    format: RichLyricFormat;
    lines: AMLLRichLyricLine[];
    metadata: Record<string, any>;
    hasTimedLyrics: boolean;
}

interface ParsedRichSource {
    lines: AMLLRichLyricLine[];
    metadata: Record<string, any>;
}

interface AuxiliaryRow {
    ms: number;
    text: string;
}

interface ParsedAuxiliary {
    timed: boolean;
    rows: AuxiliaryRow[];
}

/** 普通 LRC 最后一行没有结束时间时的兜底时长 */
const LAST_LINE_FALLBACK_MS = 5_000;
/** AMLL LRC 解析器给最后一行使用的 `[999:59.999]` 上限 */
const AMLL_LRC_MAX_MS = 59_999_999;
/** 顶层译文 / 音译与 rich 行配对时允许的最大时间差 */
const AUXILIARY_MATCH_TOLERANCE_MS = 300;
/** 导出标准 LRC 时允许的最大时间戳 `[5999:59.99]` */
const MAX_EXPORT_LRC_MS = 5999 * 60_000 + 59_990;

const WORD_ANGLE_TAG = /<(?:(\d{1,3}):)?(\d{1,2})(?:[.:](\d{1,6}))?>/;
const WORD_SQUARE_AFTER_TEXT = /^\[[\d:.]+\][^\r\n[]+\[[\d:.]+\]/;
const YRC_LINE = /^\[\d+,\d+\]\(\d+,\d+,0\)/m;
const QRC_LINE = /^\[\d+,\d+\].*?\(\d+,\d+\)/m;
const KRC_LINE = /^\[\d+,\d+\][^<\r\n]*<\d+,\d+,\d+>/m;

function looksLikeTtml(text: string): boolean {
    const head = text.trimStart();
    return /^(?:<\?xml[^>]*>\s*)?<tt(?:\s|>)/i.test(head);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function toMs(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }
    return Math.max(0, Math.round(value));
}

function cloneWordBase(word: AMLLLyricWordBase): AMLLLyricWordBase {
    return {
        startTime: word.startTime,
        endTime: word.endTime,
        word: word.word,
    };
}

function cloneWord(word: AMLLLyricWord): AMLLLyricWord {
    const cloned: AMLLLyricWord = {
        startTime: word.startTime,
        endTime: word.endTime,
        word: word.word,
    };
    if (word.romanWord !== undefined) cloned.romanWord = word.romanWord;
    if (word.obscene !== undefined) cloned.obscene = word.obscene;
    if (word.ruby) cloned.ruby = word.ruby.map(cloneWordBase);
    return cloned;
}

function cloneLine(line: AMLLRichLyricLine): AMLLRichLyricLine {
    const cloned: AMLLRichLyricLine = {
        words: line.words.map(cloneWord),
        translatedLyric: line.translatedLyric,
        romanLyric: line.romanLyric,
        isBG: line.isBG,
        isDuet: line.isDuet,
        startTime: line.startTime,
        endTime: line.endTime,
    };
    if (line.voice !== undefined) cloned.voice = line.voice;
    return cloned;
}

function metadataToRecord(metadata: [string, string[]][] | undefined): Record<string, any> {
    const meta: Record<string, any> = {};
    for (const [key, values] of metadata ?? []) {
        if (!key) continue;
        if (key === 'offset') {
            const offset = Number(values?.[0]);
            if (Number.isFinite(offset)) meta.offset = offset / 1000;
            continue;
        }
        const value = values?.length === 1 ? values[0] : values;
        if (!Object.prototype.hasOwnProperty.call(meta, key)) {
            meta[key] = value;
        } else {
            const oldValue = meta[key];
            const oldList = Array.isArray(oldValue) ? oldValue : [oldValue];
            const newList = Array.isArray(value) ? value : [value];
            meta[key] = [...oldList, ...newList];
        }
    }
    return meta;
}

/**
 * 判断一段 LRC 文本是否含行内逐字时间。
 *
 * 只认 AMLL LRC 解析器支持的 `<mm:ss.xx>`，以及「行首时间 + 文本 + 方括号时间」的增强 LRC；
 * 普通多时间标签 `[00:10][00:20]文本` 中间没有文本，不会被误判。
 */
export function looksLikeWordSyncLrc(text: string): boolean {
    if (WORD_ANGLE_TAG.test(text)) return true;
    for (const line of text.split(/\r?\n/)) {
        if (WORD_SQUARE_AFTER_TEXT.test(line.trim())) return true;
    }
    return false;
}

function parseLrcSource(text: string): ParsedRichSource | null {
    const result = parseLrcLike(text, { mode: 'spl' });
    if (!result.lines.length) return null;
    return {
        lines: result.lines as AMLLRichLyricLine[],
        metadata: metadataToRecord(result.metadata),
    };
}

function parseTtmlSource(text: string): ParsedRichSource | null {
    const result = parseTTML(text);
    if (!result.lines.length) return null;
    return {
        lines: result.lines as AMLLRichLyricLine[],
        metadata: metadataToRecord(result.metadata),
    };
}

function parseYrcSource(text: string): ParsedRichSource | null {
    const lines = parseYrc(text);
    return lines.length ? { lines: lines as AMLLRichLyricLine[], metadata: {} } : null;
}

function parseQrcSource(text: string): ParsedRichSource | null {
    const lines = parseQrc(text);
    return lines.length ? { lines: lines as AMLLRichLyricLine[], metadata: {} } : null;
}

/**
 * KRC 明文逐字歌词适配。
 *
 * AMLL 1.1.0 没有 KRC 解析器，这里只把已解密的
 * `[start,duration]<offset,duration,0>text` 转成 AMLL 行；
 * 加密的 `krc1` 数据不在这里解密，直接让调用方回退普通歌词。
 */
function parseKrcSource(text: string): ParsedRichSource | null {
    if (text.trimStart().startsWith('krc1')) return null;

    const lines: AMLLRichLyricLine[] = [];
    const linePattern = /^\[(\d+),(\d+)\](.*)$/;
    const wordPattern = /[<(](\d+),(\d+),\d+[>)]/g;

    for (const rawLine of text.split(/\r?\n/)) {
        const lineMatch = rawLine.trim().match(linePattern);
        if (!lineMatch) continue;

        const lineStart = Number(lineMatch[1]);
        const lineDuration = Number(lineMatch[2]);
        const content = lineMatch[3];
        if (!Number.isFinite(lineStart) || !Number.isFinite(lineDuration)) continue;

        const parsedWords: Array<{ offset: number; duration: number; text: string }> = [];
        let cursor = 0;
        let pending: { offset: number; duration: number } | null = null;
        for (const match of content.matchAll(wordPattern)) {
            const textBefore = content.slice(cursor, match.index);
            if (pending) {
                parsedWords.push({ ...pending, text: textBefore });
            }
            pending = {
                offset: Number(match[1]),
                duration: Number(match[2]),
            };
            cursor = (match.index ?? 0) + match[0].length;
        }
        if (pending) {
            parsedWords.push({ ...pending, text: content.slice(cursor) });
        }

        const lineEnd = lineStart + lineDuration;
        let words: AMLLLyricWord[];
        if (parsedWords.length === 0) {
            words = [
                {
                    startTime: lineStart,
                    endTime: lineEnd,
                    word: content.trim(),
                },
            ];
        } else {
            const maxRawEnd = Math.max(...parsedWords.map((word) => word.offset + word.duration));
            const relativeEnd = lineStart + maxRawEnd;
            const absoluteEnd = maxRawEnd;
            const firstOffset = parsedWords[0]?.offset;
            const useAbsolute =
                (lineStart > 0 && firstOffset === lineStart) ||
                (absoluteEnd <= lineEnd + 100 && relativeEnd > lineEnd + 100);

            words = parsedWords
                .filter((word) => word.text.trim().length > 0)
                .map((word) => {
                    const startTime = useAbsolute ? word.offset : lineStart + word.offset;
                    return {
                        startTime,
                        endTime: startTime + word.duration,
                        word: word.text,
                    };
                });
        }

        if (!words.length) continue;
        const fullText = words.map((word) => word.word).join('');
        if (!fullText.trim()) continue;

        const isBG = /^[(（].*[)）]$/.test(fullText.trim());
        if (isBG) {
            words[0].word = words[0].word.replace(/^[(（]/, '');
            words[words.length - 1].word = words[words.length - 1].word.replace(/[)）]$/, '');
        }

        lines.push({
            words,
            translatedLyric: '',
            romanLyric: '',
            isBG,
            isDuet: false,
            startTime: lineStart,
            endTime: Math.max(lineEnd, ...words.map((word) => word.endTime)),
        });
    }

    return lines.length ? { lines, metadata: {} } : null;
}

function splitText(text: ILyric.ILyricText | undefined): {
    text: string;
    words: AMLLLyricWord[];
} {
    if (typeof text === 'string') {
        return { text, words: [] };
    }
    if (!Array.isArray(text)) {
        return { text: '', words: [] };
    }

    let fullText = '';
    const words: AMLLLyricWord[] = [];
    for (let i = 0; i < text.length; ++i) {
        const segment = text[i];
        if (!segment || typeof segment.text !== 'string') continue;
        const startTime = toMs(segment.start);
        if (startTime === null) continue;
        const nextStart = toMs(text[i + 1]?.start);
        const endTime = toMs(segment.end) ?? nextStart ?? startTime;
        words.push({ startTime, endTime, word: segment.text });
        fullText += segment.text;
    }
    return { text: fullText, words };
}

function parseStructuredSource(lines: ILyric.ILyricLine[]): ParsedRichSource | null {
    const result: AMLLRichLyricLine[] = [];
    let lastVoice: string | undefined;
    let lastDuet = false;

    for (const line of lines) {
        if (!line || typeof line !== 'object') continue;
        const startTime = toMs(line.start);
        if (startTime === null) continue;

        const original = splitText(line.original);
        if (!original.text.trim() && original.words.length === 0) continue;

        let isDuet = lastDuet;
        if (!line.isBackground && line.voice !== undefined) {
            if (lastVoice === undefined) {
                lastDuet = false;
            } else if (line.voice !== lastVoice) {
                lastDuet = !lastDuet;
            }
            lastVoice = line.voice;
            isDuet = lastDuet;
        }

        const words =
            original.words.length > 0
                ? original.words
                : [
                      {
                          startTime,
                          endTime: toMs(line.end) ?? startTime,
                          word: original.text,
                      },
                  ];

        const parsedLine: AMLLRichLyricLine = {
            words,
            translatedLyric: splitText(line.translation).text,
            romanLyric: splitText(line.romanization).text,
            isBG: Boolean(line.isBackground),
            isDuet,
            startTime,
            endTime: toMs(line.end) ?? startTime,
        };
        if (line.voice !== undefined) parsedLine.voice = line.voice;
        result.push(parsedLine);
    }

    return result.length ? { lines: result, metadata: {} } : null;
}

/**
 * 统一毫秒、结束时间和逐字时间。
 *
 * - 行按 startTime 排序，同一时刻主行在背景行之前；
 * - 缺失的行结束时间优先取下一行开始，其次取歌曲时长，最后给末行兜底时长；
 * - 缺失的音节结束时间优先取下一音节开始，其次取行结束；
 * - 不会把普通行拆成不存在的逐字时刻。
 */
function normalizeLines(
    input: AMLLRichLyricLine[],
    durationMs: number | undefined,
): AMLLRichLyricLine[] {
    const lines = input
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => {
            const startTime = toMs(line.startTime);
            if (startTime === null) return false;
            return Array.isArray(line.words);
        })
        .map(({ line, index }) => {
            const words = line.words
                .filter((word) => word && typeof word.word === 'string')
                .map((word) => {
                    const startTime = toMs(word.startTime);
                    if (startTime === null) return null;
                    const rawEndTime = toMs(word.endTime);
                    return {
                        ...cloneWord(word),
                        startTime,
                        // AMLL LRC 的末行会给出 [999:59.999] 上限；那不算真实音节结束时间
                        endTime:
                            rawEndTime !== null && rawEndTime < AMLL_LRC_MAX_MS
                                ? rawEndTime
                                : startTime,
                    };
                })
                .filter((word): word is AMLLLyricWord => word !== null)
                .sort((a, b) => a.startTime - b.startTime);

            const normalized: AMLLRichLyricLine = {
                words,
                translatedLyric:
                    typeof line.translatedLyric === 'string' ? line.translatedLyric : '',
                romanLyric: typeof line.romanLyric === 'string' ? line.romanLyric : '',
                isBG: Boolean(line.isBG),
                isDuet: Boolean(line.isDuet),
                startTime: toMs(line.startTime) ?? 0,
                endTime: toMs(line.endTime) ?? 0,
            };
            if (line.voice !== undefined) normalized.voice = line.voice;
            return { line: normalized, index };
        })
        .filter(({ line }) => {
            const text = line.words.map((word) => word.word).join('');
            return text.trim().length > 0;
        })
        .sort((a, b) => {
            const byTime = a.line.startTime - b.line.startTime;
            if (byTime !== 0) return byTime;
            if (a.line.isBG === b.line.isBG) return a.index - b.index;
            return a.line.isBG ? 1 : -1;
        })
        .map(({ line }) => line);

    for (let i = 0; i < lines.length; ++i) {
        const line = lines[i];
        const nextStart = lines[i + 1]?.startTime;
        let lastWordEnd: number | undefined;
        for (const word of line.words) {
            if (word.endTime >= AMLL_LRC_MAX_MS) continue;
            if (lastWordEnd === undefined || word.endTime > lastWordEnd) {
                lastWordEnd = word.endTime;
            }
        }
        let endTime = line.endTime;

        if (endTime <= line.startTime) {
            if (nextStart !== undefined && nextStart > line.startTime) {
                endTime = nextStart;
            } else if (durationMs !== undefined && durationMs > line.startTime) {
                endTime = durationMs;
            } else if (lastWordEnd !== undefined && lastWordEnd > line.startTime) {
                endTime = lastWordEnd;
            } else {
                endTime = line.startTime + LAST_LINE_FALLBACK_MS;
            }
        }

        if (i === lines.length - 1) {
            if (endTime >= AMLL_LRC_MAX_MS) {
                endTime =
                    durationMs !== undefined && durationMs > line.startTime
                        ? durationMs
                        : Math.max(
                              line.startTime + LAST_LINE_FALLBACK_MS,
                              lastWordEnd !== undefined && lastWordEnd < AMLL_LRC_MAX_MS
                                  ? lastWordEnd
                                  : 0,
                          );
            } else if (
                durationMs !== undefined &&
                line.startTime < durationMs &&
                endTime > durationMs
            ) {
                endTime = durationMs;
            }
        }

        line.endTime = Math.max(line.startTime, endTime);
        for (let j = 0; j < line.words.length; ++j) {
            const word = line.words[j];
            if (word.endTime > word.startTime) continue;
            const nextWordStart = line.words[j + 1]?.startTime;
            word.endTime =
                nextWordStart !== undefined && nextWordStart > word.startTime
                    ? nextWordStart
                    : Math.max(word.startTime + 1, line.endTime);
        }
        const finalWordEnd = line.words.length > 0 ? line.words[line.words.length - 1].endTime : 0;
        if (line.endTime < finalWordEnd) line.endTime = finalWordEnd;
    }

    return lines;
}

function lowerBound(rows: AuxiliaryRow[], target: number): number {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (rows[mid].ms < target) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

function parseAuxiliary(text: string): ParsedAuxiliary {
    try {
        const result = parseLrcLike(text, { mode: 'spl' });
        if (result.lines.length > 0) {
            const rows: AuxiliaryRow[] = [];
            for (const line of result.lines) {
                const ms = toMs(line.startTime);
                const content = line.words
                    .map((word) => word.word)
                    .join('')
                    .trim();
                if (ms === null || !content) continue;
                rows.push({ ms, text: content });
            }
            if (rows.length > 0) {
                rows.sort((a, b) => a.ms - b.ms);
                return { timed: true, rows };
            }
        }
    } catch {
        // 无效时间轴按纯文本处理
    }

    return {
        timed: false,
        rows: text.split(/\r?\n/).map((row) => ({ ms: 0, text: row.trim() })),
    };
}

function applyAuxiliaryRole(
    lines: AMLLRichLyricLine[],
    role: 'translatedLyric' | 'romanLyric',
    text: string,
): void {
    const auxiliary = parseAuxiliary(text);
    if (auxiliary.rows.length === 0) return;

    if (!auxiliary.timed) {
        let rowIndex = 0;
        for (const line of lines) {
            if (line.isBG) continue;
            if (rowIndex >= auxiliary.rows.length) break;
            const row = auxiliary.rows[rowIndex++];
            if (row.text) line[role] = row.text;
        }
        return;
    }

    const used = new Uint8Array(auxiliary.rows.length);
    for (const line of lines) {
        if (line.isBG || line[role]) continue;
        const startIndex = lowerBound(
            auxiliary.rows,
            line.startTime - AUXILIARY_MATCH_TOLERANCE_MS,
        );
        let bestIndex = -1;
        let bestDiff = Number.POSITIVE_INFINITY;
        for (let i = startIndex; i < auxiliary.rows.length; ++i) {
            const row = auxiliary.rows[i];
            if (row.ms > line.startTime + AUXILIARY_MATCH_TOLERANCE_MS) break;
            if (used[i] || !row.text) continue;
            const diff = Math.abs(row.ms - line.startTime);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestIndex = i;
            }
        }
        if (bestIndex >= 0) {
            used[bestIndex] = 1;
            line[role] = auxiliary.rows[bestIndex].text;
        }
    }
}

/** 把顶层译文 / 音译按时间（或纯文本按行序）配到 rich 主行上；行内已有该角色时不覆盖 */
function mergeAuxiliary(
    lines: AMLLRichLyricLine[],
    translation: string | undefined,
    romanization: string | undefined,
): void {
    if (isNonEmptyString(translation) && !lines.some((line) => line.translatedLyric)) {
        applyAuxiliaryRole(lines, 'translatedLyric', translation);
    }
    if (
        isNonEmptyString(romanization) &&
        !lines.some((line) => line.romanLyric || line.words.some((word) => Boolean(word.romanWord)))
    ) {
        applyAuxiliaryRole(lines, 'romanLyric', romanization);
    }
}

/**
 * 解析 rich 歌词源。
 *
 * 优先级：TTML > YRC > QRC > KRC > 结构化 lines > 行内逐字 LRC。
 * 每个候选解析失败或没有有效行时继续尝试下一个；全部失败返回 null，
 * 由 LyricParser 回退普通 LRC / 纯文本。
 */
export function parseRichSource(
    source: ILyric.ILyricSource | undefined,
    structuredLines: ILyric.ILyricLine[] | undefined,
    rawFallback: string,
    translation: string | undefined,
    romanization: string | undefined,
    durationSec: number | undefined,
): RichLyricParseResult | null {
    const durationMs =
        typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
            ? Math.round(durationSec * 1000)
            : undefined;

    const candidates: Array<{
        format: RichLyricFormat;
        parse: () => ParsedRichSource | null;
    }> = [];

    const ttml = source?.ttml;
    if (isNonEmptyString(ttml)) {
        candidates.push({ format: 'ttml', parse: () => parseTtmlSource(ttml) });
    }
    const yrc = source?.yrc;
    if (isNonEmptyString(yrc)) {
        candidates.push({ format: 'yrc', parse: () => parseYrcSource(yrc) });
    }
    const qrc = source?.qrc;
    if (isNonEmptyString(qrc)) {
        candidates.push({ format: 'qrc', parse: () => parseQrcSource(qrc) });
    }
    const krc = source?.krc;
    if (isNonEmptyString(krc)) {
        candidates.push({ format: 'krc', parse: () => parseKrcSource(krc) });
    }
    if (structuredLines?.length) {
        const lines = structuredLines;
        candidates.push({
            format: 'structured',
            parse: () => parseStructuredSource(lines),
        });
    }

    const raw = rawFallback || source?.rawLrc || source?.lrc || '';
    if (raw && looksLikeTtml(raw)) {
        candidates.push({ format: 'ttml', parse: () => parseTtmlSource(raw) });
    } else if (raw && YRC_LINE.test(raw)) {
        candidates.push({ format: 'yrc', parse: () => parseYrcSource(raw) });
    } else if (raw && KRC_LINE.test(raw)) {
        candidates.push({ format: 'krc', parse: () => parseKrcSource(raw) });
    } else if (raw && QRC_LINE.test(raw)) {
        candidates.push({ format: 'qrc', parse: () => parseQrcSource(raw) });
    }
    if (raw && looksLikeWordSyncLrc(raw)) {
        candidates.push({ format: 'lrc', parse: () => parseLrcSource(raw) });
    }

    for (const candidate of candidates) {
        try {
            const parsed = candidate.parse();
            if (!parsed?.lines.length) continue;
            const lines = normalizeLines(parsed.lines, durationMs);
            if (!lines.length) continue;
            mergeAuxiliary(lines, translation, romanization);
            return {
                format: candidate.format,
                lines,
                metadata: parsed.metadata,
                hasTimedLyrics: lines.some((line) =>
                    line.words.some((word) => word.word.trim().length > 0),
                ),
            };
        } catch {
            // 无效 rich 数据继续尝试下一种来源
        }
    }

    return null;
}

/** rich 行 → 旧桌面窗口使用的秒级 IParsedLrcItem */
export function toLegacyItems(lines: AMLLRichLyricLine[]): IParsedLrcItem[] {
    return lines.map((line, index) => {
        const words: IParsedLrcWord[] = line.words.map((word) => ({
            start: word.startTime / 1000,
            end: word.endTime / 1000,
            text: word.word,
        }));
        const wordRomanization = line.words.map((word) => word.romanWord ?? '').join('');
        const item: IParsedLrcItem = {
            time: line.startTime / 1000,
            lrc: words.map((word) => word.text).join(''),
            index,
            end: line.endTime / 1000,
            words,
            isDuet: line.isDuet,
            isBG: line.isBG,
        };
        if (line.translatedLyric) item.translation = line.translatedLyric;
        if (line.romanLyric || wordRomanization) {
            item.romanization = line.romanLyric || wordRomanization;
        }
        if (line.voice !== undefined) item.voice = line.voice;
        return item;
    });
}

/** 旧 IParsedLrcItem → AMLL 行；没有逐字字段时只生成覆盖整行的单个 word，不虚构字级时刻 */
export function legacyItemsToAMLL(
    items: readonly IParsedLrcItem[],
    durationSec: number | undefined,
): AMLLRichLyricLine[] {
    const durationMs =
        typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
            ? Math.round(durationSec * 1000)
            : undefined;

    const lines: AMLLRichLyricLine[] = items.map((item) => {
        const startTime = Math.max(0, Math.round(item.time * 1000));
        const endTime =
            item.end !== undefined ? Math.max(0, Math.round(item.end * 1000)) : startTime;
        const words: AMLLLyricWord[] =
            item.words && item.words.length > 0
                ? item.words.map((word) => ({
                      startTime: Math.max(0, Math.round(word.start * 1000)),
                      endTime: Math.max(0, Math.round((word.end ?? word.start) * 1000)),
                      word: word.text,
                  }))
                : [
                      {
                          startTime,
                          endTime,
                          word: item.lrc,
                      },
                  ];
        const line: AMLLRichLyricLine = {
            words,
            translatedLyric: item.translation ?? '',
            romanLyric: item.romanization ?? '',
            isBG: Boolean(item.isBG),
            isDuet: Boolean(item.isDuet),
            startTime,
            endTime,
        };
        if (item.voice !== undefined) line.voice = item.voice;
        return line;
    });

    return normalizeLines(lines, durationMs);
}

/**
 * 返回 AMLL 播放器可用的毫秒时间轴。
 *
 * 这里不应用 LRC `[offset:...]`：调用方应使用 `currentTime - getMeta().offset` 得到
 * 歌词时间轴上的位置，再由 AMLL 按原始毫秒行时间播放，避免 offset 被重复应用。
 */
export function cloneAMLLLines(lines: readonly AMLLRichLyricLine[]): AMLLLyricLine[] {
    return lines.map(cloneLine);
}

/** 导出标准 LRC 时间戳；毫秒进位到百分之一秒，超大值截到 `[5999:59.99]` */
export function formatLrcTimestamp(ms: number): string {
    const totalCs = Math.round(
        (Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_EXPORT_LRC_MS) : 0) / 10,
    );
    const min = Math.floor(totalCs / 6000);
    const sec = Math.floor((totalCs % 6000) / 100);
    const cs = totalCs % 100;
    const pad = (value: number) => value.toString().padStart(2, '0');
    return `[${pad(min)}:${pad(sec)}.${pad(cs)}]`;
}

/** 把行内换行折叠成空格，保证导出的每一行都还是一个 LRC 行 */
export function foldLineBreaks(text: string): string {
    return text.replace(/\s*[\r\n]+\s*/g, ' ');
}
