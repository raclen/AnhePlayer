import { useCallback, useMemo } from 'react';
import { isSameMedia } from '@common/mediaKey';
import { PlayerState } from '@common/constant';
import { prepareAnimatedLyrics } from '@common/lyricEffects';
import type { LyricLineMouseEvent } from '@applemusic-like-lyrics/core';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import {
    useCurrentMusic,
    useLyric,
    usePlayerState,
} from '@renderer/mainWindow/core/trackPlayer/hooks';

export default function useAMLLLyrics(showTranslation: boolean, effectsEnabled: boolean) {
    const currentMusic = useCurrentMusic();
    const lyricState = useLyric();
    const playerState = usePlayerState();
    const parser = isSameMedia(lyricState?.parser?.musicItem, currentMusic)
        ? lyricState?.parser
        : undefined;
    const lines = useMemo(
        () => prepareAnimatedLyrics(parser, effectsEnabled, showTranslation),
        [parser, effectsEnabled, showTranslation],
    );
    const getCurrentTime = useCallback(() => {
        const rawOffset = parser?.getMeta().offset;
        const fileOffset = Number.isFinite(rawOffset) ? Number(rawOffset) : 0;
        return (
            (trackPlayer.getPlaybackPosition() + trackPlayer.getLyricOffset() - fileOffset) * 1000
        );
    }, [parser]);
    const onLineClick = useCallback(
        (event: LyricLineMouseEvent) => {
            event.preventDefault();
            if (!parser?.hasTimedLyrics) return;
            // AMLL 会重排背景行并提前行级起点；用未变的逐字时间匹配原行，不能依赖处理后的下标。
            const clicked = event.line.getLine();
            const line = lines.find(
                (candidate) =>
                    candidate.words.length === clicked.words.length &&
                    candidate.words.every((word, index) => {
                        const other = clicked.words[index];
                        return (
                            word.startTime === other.startTime &&
                            word.endTime === other.endTime &&
                            word.word.replace(/\s+/g, ' ') === other.word
                        );
                    }),
            );
            const startTime = line?.startTime ?? clicked.words[0]?.startTime;
            if (startTime === undefined || !Number.isFinite(startTime)) return;
            // 高亮和点击跳转使用同一偏移公式，禁止再把歌词时间直接当媒体时间。
            const rawOffset = parser.getMeta().offset;
            const fileOffset = Number.isFinite(rawOffset) ? Number(rawOffset) : 0;
            trackPlayer.seekTo(
                Math.max(0, startTime / 1000 + fileOffset - trackPlayer.getLyricOffset()),
            );
        },
        [lines, parser],
    );
    return {
        currentMusic,
        parser,
        currentLrc: parser ? lyricState?.currentLrc : undefined,
        lines,
        getCurrentTime,
        onLineClick,
        playing: playerState === PlayerState.Playing,
    };
}
