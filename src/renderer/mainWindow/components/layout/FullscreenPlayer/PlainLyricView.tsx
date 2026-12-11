import { memo, useCallback, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react';
import type LyricParser from '@common/lyricParser';
import type { IParsedLrcItem } from '@common/lyricParser';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import './PlainLyricView.scss';

interface PlainLyricViewProps {
    parser: LyricParser;
    currentLrc?: IParsedLrcItem;
    showTranslation: boolean;
    fontScale: number;
    lineSpacing: number;
    stage: boolean;
}

/** 低开销逐行渲染：只随当前句更新，不创建逐字 DOM、弹簧或动画帧循环。 */
const PlainLyricView = memo(function PlainLyricView({
    parser,
    currentLrc,
    showTranslation,
    fontScale,
    lineSpacing,
    stage,
}: PlainLyricViewProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const userScrollUntil = useRef(0);
    const items = useMemo(
        () => parser.getLyricItems().filter((item) => !item.isBG && item.lrc.trim()),
        [parser],
    );
    const current = currentLrc && items.includes(currentLrc) ? currentLrc : undefined;
    const activeIndex = parser.hasTimedLyrics ? current?.index : undefined;
    const next = items.find(
        (item) =>
            item.index > (activeIndex ?? -1) &&
            parser.getLyricItems()[item.index + 1]?.time !== item.time,
    );
    const visibleItems = stage
        ? [current, next].filter((item): item is IParsedLrcItem => !!item)
        : items;

    useLayoutEffect(() => {
        userScrollUntil.current = 0;
        if (containerRef.current) containerRef.current.scrollTop = 0;
    }, [parser]);

    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        if (stage) {
            container.scrollTop = 0;
            return;
        }
        if (activeIndex === undefined || Date.now() < userScrollUntil.current) return;
        const line = container.querySelector<HTMLElement>(`[data-lyric-index="${activeIndex}"]`);
        if (line)
            container.scrollTop =
                line.offsetTop - container.clientHeight / 2 + line.clientHeight / 2;
    }, [parser, activeIndex, stage, showTranslation, fontScale, lineSpacing]);

    const handleClick = useCallback(
        (item: IParsedLrcItem) => {
            if (!parser.hasTimedLyrics) return;
            userScrollUntil.current = 0;
            const rawOffset = parser.getMeta().offset;
            const fileOffset = Number.isFinite(rawOffset) ? Number(rawOffset) : 0;
            trackPlayer.seekTo(Math.max(0, item.time + fileOffset - trackPlayer.getLyricOffset()));
        },
        [parser],
    );

    return (
        <div
            ref={containerRef}
            className={stage ? 'plain-lyric-view plain-lyric-view--stage' : 'plain-lyric-view'}
            style={
                {
                    fontSize: stage
                        ? `calc(clamp(36px, 4.4vw, 64px) * ${fontScale})`
                        : `${22 * fontScale}px`,
                    '--anhe-lyric-line-spacing': lineSpacing,
                } as CSSProperties
            }
            onWheel={() => {
                userScrollUntil.current = Date.now() + 4000;
            }}
        >
            <div className="plain-lyric-view__content">
                {visibleItems.map((item) => (
                    <button
                        key={item.index}
                        type="button"
                        data-lyric-index={item.index}
                        className={
                            item.index === activeIndex
                                ? 'plain-lyric-view__line is-active'
                                : 'plain-lyric-view__line'
                        }
                        disabled={!parser.hasTimedLyrics}
                        onClick={() => handleClick(item)}
                        onKeyDown={(event) => {
                            if (event.key === ' ' || event.key === 'Enter') event.stopPropagation();
                        }}
                    >
                        <span className="plain-lyric-view__text">{item.lrc}</span>
                        {showTranslation && item.translation ? (
                            <span className="plain-lyric-view__translation">
                                {item.translation}
                            </span>
                        ) : null}
                    </button>
                ))}
            </div>
            {!stage ? <div className="plain-lyric-view__spacer" /> : null}
        </div>
    );
});

export default PlainLyricView;
