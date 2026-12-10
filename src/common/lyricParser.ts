import type { LyricLine as AMLLLyricLine } from '@applemusic-like-lyrics/core';
import {
    cloneAMLLLines,
    formatLrcTimestamp,
    foldLineBreaks,
    legacyItemsToAMLL,
    parseRichSource,
    toLegacyItems,
    type AMLLRichLyricLine,
    type RichLyricFormat,
} from './amllLyric';

const metaReg = /\[(.+):(.+)\]/g;
// 同步标识要求有效的分秒（或时分秒）时间戳；不收紧传统解析器的兼容行为。
const timedLrcReg = /^\[\d+(?::[0-5]?\d){1,2}(?:\.\d+)?\]$/;

type LyricMeta = Record<string, any>;

export interface IOptions {
    musicItem?: IMusic.IMusicItem;
    translation?: string;
    /** 音译：标准行级 LRC 或纯文本 */
    romanization?: string;
    /** 结构化歌词；优先于 rawLrc */
    lines?: ILyric.ILyricLine[];
    /** 插件歌词源；显式传入时优先使用其中的 rich 字段 */
    lyricSource?: ILyric.ILyricSource;
}

/** 旧桌面窗口可用的逐字片段，时间单位为秒 */
export interface IParsedLrcWord {
    /** 开始时间 s */
    start: number;
    /** 结束时间 s */
    end?: number;
    /** 文字 */
    text: string;
}

export interface IParsedLrcItem {
    /** 时间 s */
    time: number;
    /** 歌词（原文整行） */
    lrc: string;
    /** 翻译 */
    translation?: string;
    /** 位置 */
    index: number;
    /** 结束时间 s，未知时没有 */
    end?: number;
    /** 原文逐字片段；普通行级歌词没有（不虚构逐字时刻） */
    words?: IParsedLrcWord[];
    /** 音译 */
    romanization?: string;
    /** 是否为对唱歌词行 */
    isDuet?: boolean;
    /** 是否为背景人声；背景行不会成为当前行 */
    isBG?: boolean;
    /** 演唱者标识：不透明字符串，只表示「相同 / 不同」 */
    voice?: string;
}

export default class LyricParser {
    public hasTranslation = false;
    public hasRomanization = false;

    private _musicItem?: IMusic.IMusicItem;
    private readonly _hasTimedLyrics: boolean;
    private readonly _format: RichLyricFormat | 'line-lrc' | 'plain';
    private _isRich = false;

    private meta: LyricMeta;
    private lrcItems: Array<IParsedLrcItem>;
    /** rich 原始毫秒时间轴；LRC offset 由调用方从播放进度里减掉，不在这里重复应用 */
    private _amllLines?: AMLLRichLyricLine[];
    /** 下标 i → 不晚于 i 的最后一个非背景行下标；普通歌词也全部是主行 */
    private lastMainIndex: number[] = [];

    get musicItem() {
        return this._musicItem;
    }

    /** 是否存在带有效时间戳的非空原文；纯文本回退的 time: 0 不算同步歌词。 */
    get hasTimedLyrics() {
        return this._hasTimedLyrics;
    }

    /** 是否使用了 rich 格式（TTML / YRC / QRC / KRC / 增强 LRC / 结构化 lines） */
    get isRich() {
        return this._isRich;
    }

    /** 实际采用的解析来源 */
    get format() {
        return this._format;
    }

    constructor(raw: string, options?: IOptions) {
        // init
        this._musicItem = options?.musicItem;
        const source = options?.lyricSource;
        let translation = options?.translation ?? source?.translation;
        const romanization = options?.romanization ?? source?.romanization;
        const structuredLines = options?.lines ?? source?.lines;
        let rawLyric = raw || source?.rawLrc || source?.lrc || '';

        const rich = parseRichSource(
            source,
            structuredLines,
            rawLyric,
            translation,
            romanization,
            options?.musicItem?.duration,
        );
        if (rich) {
            this._isRich = true;
            this._format = rich.format;
            this.meta = rich.metadata;
            this._amllLines = rich.lines;
            this.lrcItems = toLegacyItems(rich.lines);
            this._hasTimedLyrics = rich.hasTimedLyrics;
            this.hasTranslation = this.lrcItems.some((item) => !!item.translation);
            this.hasRomanization = this.lrcItems.some((item) => !!item.romanization);
            this.rebuildLastMainIndex();
            return;
        }

        this._format = 'plain';
        if (!rawLyric && translation) {
            rawLyric = translation;
            translation = undefined;
        }

        const { lrcItems, meta, hasTimedLyrics } = this.parseLyricImpl(rawLyric);
        this.meta = meta;
        this.lrcItems = lrcItems;
        this._hasTimedLyrics = hasTimedLyrics;
        this._format = hasTimedLyrics ? 'line-lrc' : 'plain';

        if (translation) {
            this.hasTranslation = this.mergeByTime('translation', translation);
        }
        if (romanization) {
            this.hasRomanization = this.mergeByTime('romanization', romanization);
        }
        this.rebuildLastMainIndex();
    }

    /**
     * 给 AMLL 播放器使用的歌词行（毫秒时间轴）。
     *
     * - 不应用 LRC `[offset:...]`；调用方用 `currentTime - getMeta().offset` 对齐时间轴；
     * - 普通行级歌词只有一个覆盖整行的 word，不会伪造字级时刻；
     * - 每次返回新对象，调用方修改不会污染 parser。
     */
    getAMLLLyricLines(): AMLLLyricLine[] {
        if (!this._amllLines) {
            this._amllLines = legacyItemsToAMLL(this.lrcItems, this.musicItem?.duration);
        }
        return cloneAMLLLines(this._amllLines);
    }

    /** Binary search: find the last lrcItem where time <= position, O(log n) */
    getPosition(position: number): IParsedLrcItem | null {
        position = position - (Number.isFinite(this.meta?.offset) ? this.meta.offset : 0);
        const items = this.lrcItems;

        if (!items.length || position < items[0].time) {
            return null;
        }

        let lo = 0;
        let hi = items.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (items[mid].time <= position) {
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        // 背景行不抢当前行；行的 end 不参与判断，上一行保留到下一主行开始
        const index = this.lastMainIndex[hi] ?? hi;
        return index >= 0 ? (items[index] ?? null) : null;
    }

    getLyricItems() {
        return this.lrcItems;
    }

    /** current 之后的下一个非背景行；没有 current 时返回第一个非背景行 */
    getNextItem(current?: IParsedLrcItem | null): IParsedLrcItem | null {
        let next = current ? current.index + 1 : 0;
        while (this.lrcItems[next]?.isBG) {
            ++next;
        }
        return this.lrcItems[next] ?? null;
    }

    getMeta() {
        return this.meta;
    }

    toString(options?: { withTimestamp?: boolean; type?: 'raw' | 'translation' }) {
        const { type = 'raw', withTimestamp = true } = options || {};

        if (this.isRich) {
            // 标准行级 LRC 表达不了背景人声，导出时跳过背景行，避免重新导入后抢主行
            const mainItems = this.lrcItems.filter((item) => !item.isBG);
            const items = mainItems.length ? mainItems : this.lrcItems;
            if (withTimestamp) {
                return items
                    .map((item) => {
                        const text = type === 'raw' ? item.lrc : (item.translation ?? '');
                        return `${formatLrcTimestamp(
                            Math.round(item.time * 1000),
                        )} ${foldLineBreaks(text)}`;
                    })
                    .join('\r\n');
            }
            return items
                .map((item) => foldLineBreaks(type === 'raw' ? item.lrc : (item.translation ?? '')))
                .join('\r\n');
        }

        if (withTimestamp) {
            return this.lrcItems
                .map(
                    (item) =>
                        `${this.timeToLrctime(item.time)} ${
                            type === 'raw' ? item.lrc : item.translation
                        }`,
                )
                .join('\r\n');
        } else {
            return this.lrcItems
                .map((item) => (type === 'raw' ? item.lrc : item.translation))
                .join('\r\n');
        }
    }

    /** 把译文 / 音译按时间戳配到原文行上；没有可配的行时返回 false */
    private mergeByTime(role: 'translation' | 'romanization', text: string): boolean {
        const roleItems = this.parseLyricImpl(text, true).lrcItems;
        if (roleItems.length === 0) return false;

        // Two-pointer merge: both arrays are sorted by time
        let p2 = 0;
        for (let p1 = 0; p1 < this.lrcItems.length; ++p1) {
            const lrcItem = this.lrcItems[p1];
            while (p2 < roleItems.length - 1 && roleItems[p2].time < lrcItem.time) {
                ++p2;
            }
            lrcItem[role] = roleItems[p2].time === lrcItem.time ? roleItems[p2].lrc : '';
        }
        return true;
    }

    private rebuildLastMainIndex() {
        let lastMain = -1;
        this.lastMainIndex = this.lrcItems.map((item, index) => {
            if (!item.isBG) lastMain = index;
            return lastMain;
        });
    }

    /** [xx:xx.xx] => x s */
    private parseTime(timeStr: string): number {
        let result = 0;
        const nums = timeStr.slice(1, timeStr.length - 1).split(':');
        for (let i = 0; i < nums.length; ++i) {
            result = result * 60 + +nums[i];
        }
        return result;
    }
    /** x s => [xx:xx.xx] */
    private timeToLrctime(sec: number) {
        const min = Math.floor(sec / 60);
        sec = sec - min * 60;
        const secInt = Math.floor(sec);
        const secFloat = sec - secInt;
        return `[${min.toFixed(0).padStart(2, '0')}:${secInt
            .toString()
            .padStart(2, '0')}.${secFloat.toFixed(2).slice(2)}]`;
    }

    private parseMetaImpl(metaStr: string) {
        if (metaStr === '') {
            return {};
        }
        const metaArr = metaStr.match(metaReg) ?? [];
        const meta: any = {};
        let k, v;
        for (const m of metaArr) {
            k = m.substring(1, m.indexOf(':'));
            v = m.substring(k.length + 2, m.length - 1);
            if (k === 'offset') {
                meta[k] = +v / 1000;
            } else {
                meta[k] = v;
            }
        }
        return meta;
    }

    /** @param skipMeta 不解析首个时间标签前的元数据（[ti:…]、[offset:…]），meta 返回空对象 */
    private parseLyricImpl(raw: string, skipMeta = false) {
        raw = raw.trim();

        const timeRegLocal = /\[[\d:.]+\]/g;
        const rawLrcs = raw.split(timeRegLocal);
        const rawTimes = raw.match(timeRegLocal) ?? [];
        const len = rawTimes.length;

        const meta = skipMeta ? {} : this.parseMetaImpl(rawLrcs[0].trim());

        // Use cursor instead of shift() to avoid O(n²) array re-indexing
        let cursor = 1;
        const rawLrcItems: Array<IParsedLrcItem> = [];
        let hasTimedLyrics = false;

        for (let i = 0; i < len; ++i) {
            let counter = 0;
            while (rawLrcs[cursor] === '') {
                ++counter;
                ++cursor;
            }
            const lrc = rawLrcs[cursor]?.trim() ?? '';
            for (let j = i; j < i + counter; ++j) {
                const time = this.parseTime(rawTimes[j]);
                if (lrc && timedLrcReg.test(rawTimes[j]) && Number.isFinite(time)) {
                    hasTimedLyrics = true;
                }
                rawLrcItems.push({
                    time,
                    lrc,
                    index: 0,
                });
            }
            i += counter;
            if (i < len) {
                const time = this.parseTime(rawTimes[i]);
                if (lrc && timedLrcReg.test(rawTimes[i]) && Number.isFinite(time)) {
                    hasTimedLyrics = true;
                }
                rawLrcItems.push({
                    time,
                    lrc,
                    index: 0,
                });
            }
            ++cursor;
        }

        // Sort by time, then reassign continuous indices
        rawLrcItems.sort((a, b) => a.time - b.time);
        for (let i = 0; i < rawLrcItems.length; ++i) {
            rawLrcItems[i].index = i;
        }

        let lrcItems = rawLrcItems;
        if (lrcItems.length === 0 && raw.length) {
            lrcItems = raw.split('\n').map((line, index) => ({
                time: 0,
                lrc: line,
                index,
            }));
        }

        return {
            lrcItems,
            meta,
            hasTimedLyrics,
        };
    }
}
