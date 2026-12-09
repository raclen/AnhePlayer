import { memo, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { IParsedLrcItem } from '@common/lyricParser';
import { isSameMedia } from '@common/mediaKey';
import { useCurrentMusic, useLyric } from '@renderer/mainWindow/core/trackPlayer/hooks';
import './LyricStage.scss';

interface LyricStageProps {
    /** 沿用现有歌词字号缩放比例（0.8 ~ 1.3）。 */
    fontScale: number;
    showTranslation: boolean;
}

function isVisibleLine(item: IParsedLrcItem | undefined): item is IParsedLrcItem {
    return !!item && Number.isFinite(item.time) && item.time >= 0 && item.lrc.trim().length > 0;
}

const LyricStage = memo(function LyricStage({ fontScale, showTranslation }: LyricStageProps) {
    const { t } = useTranslation();
    const currentMusic = useCurrentMusic();
    const lyricState = useLyric();
    const stageRef = useRef<HTMLDivElement>(null);

    // 切歌时旧 parser 可能尚未清空，只接纳属于当前曲目的歌词。
    const parser = isSameMedia(lyricState?.parser?.musicItem, currentMusic)
        ? lyricState?.parser
        : undefined;
    const hasTimedLyrics = parser?.hasTimedLyrics ?? false;
    const lyricItems = parser?.getLyricItems();
    const currentLrc = hasTimedLyrics ? lyricState?.currentLrc : undefined;
    // currentLrc 已由 LyricManager 应用原文 offset 和用户偏移，不重复计算播放位置。
    const activeIndex =
        currentLrc && lyricItems?.[currentLrc.index] === currentLrc ? currentLrc.index : -1;
    const activeItem = lyricItems?.[activeIndex];
    const currentLine = isVisibleLine(activeItem) ? activeItem : undefined;

    // 首句前、空白间奏只预告下一条有效原文，不把它伪装成当前高亮句。
    let nextLine: IParsedLrcItem | undefined;
    if (hasTimedLyrics && lyricItems) {
        for (let index = activeIndex + 1; index < lyricItems.length; ++index) {
            const item = lyricItems[index];
            // 同一时间点只预告最后一行，与 getPosition 的实际高亮一致。
            if (isVisibleLine(item) && lyricItems[index + 1]?.time !== item.time) {
                nextLine = item;
                break;
            }
        }
    }

    const nextIndex = nextLine?.index;
    const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
    const style = { '--lyric-stage-scale': scale } as CSSProperties;

    // 极长歌词可手动滚动；换句或展示选项变化时只复位本组件的滚动位置。
    useLayoutEffect(() => {
        if (stageRef.current) stageRef.current.scrollTop = 0;
    }, [parser, activeIndex, nextIndex, showTranslation, scale]);

    return (
        <div
            ref={stageRef}
            className="l-lyric-stage"
            style={style}
            role="region"
            aria-label={t('playback.view_style_lyric_stage')}
            tabIndex={0}
        >
            <div className="l-lyric-stage__content">
                {!hasTimedLyrics ? (
                    <p className="l-lyric-stage__empty">{t('lyric.no_synced_lyrics')}</p>
                ) : (
                    <>
                        {currentLine ? (
                            <div className="l-lyric-stage__current">
                                <p className="l-lyric-stage__text">{currentLine.lrc}</p>
                                {showTranslation && currentLine.translation?.trim() ? (
                                    <p className="l-lyric-stage__translation">
                                        {currentLine.translation}
                                    </p>
                                ) : null}
                            </div>
                        ) : null}
                        {nextLine ? (
                            <div className="l-lyric-stage__next">
                                <p className="l-lyric-stage__text">{nextLine.lrc}</p>
                                {showTranslation && nextLine.translation?.trim() ? (
                                    <p className="l-lyric-stage__translation">
                                        {nextLine.translation}
                                    </p>
                                ) : null}
                            </div>
                        ) : null}
                    </>
                )}
            </div>
        </div>
    );
});

export default LyricStage;
