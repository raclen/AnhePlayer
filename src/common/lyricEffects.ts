import type { LyricLine } from '@applemusic-like-lyrics/core';

interface AnimatedLyricSource {
    hasTimedLyrics: boolean;
    getAMLLLyricLines(): LyricLine[];
}

/** 动效限为 30fps；暂停或系统要求减少动画时降到 10fps，仍可同步拖动进度/歌词偏移。 */
export function lyricFrameInterval(playing: boolean, reducedMotion: boolean): number {
    return 1000 / (playing && !reducedMotion ? 30 : 10);
}

/** 只有显式开启才创建逐字渲染数据，关闭/缺省不复制完整的逐字时间轴。 */
export function prepareAnimatedLyrics(
    source: AnimatedLyricSource | undefined,
    enabled: unknown,
    showTranslation: boolean,
): LyricLine[] {
    if (enabled !== true || !source?.hasTimedLyrics) return [];
    const lines = source.getAMLLLyricLines();
    return showTranslation ? lines : lines.map((line) => ({ ...line, translatedLyric: '' }));
}
