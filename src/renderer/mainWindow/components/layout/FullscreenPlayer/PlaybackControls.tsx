// ============================================================================
// PlaybackControls — 全屏播放器控制面板
// ============================================================================
//
// 封面下方的播放控制区域，从上到下两行：
//   1. 播控行：❤️ (左) / 上一首·播放暂停·下一首 (中) / 播放模式 (右)
//   2. 进度行：当前时间 / 进度条(slim) / 总时长
//
// FullscreenProgressBar 独立 memo 子组件，隔离 useProgress 高频更新。

import { memo } from 'react';
import { SkipBack, SkipForward } from 'lucide-react';
import { isRadioMedia } from '@common/radioBrowser';
import formatDuration from '@common/formatDuration';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { useTranslation } from 'react-i18next';
import { FavoriteButton } from '../../business/FavoriteButton';
import { PlaybackToggleButton } from '../../business/PlaybackToggleButton';
import {
    useCurrentMusic,
    useRepeatMode,
    useProgress,
} from '@renderer/mainWindow/core/trackPlayer/hooks';
import { REPEAT_MODE_MAP } from '@renderer/common/repeatModeMap';
import { ProgressBar } from '../../ui/ProgressBar';
import { useProgressDrag } from '@renderer/mainWindow/hooks/useProgressDrag';

// ─── FullscreenProgressBar — 隔离高频 progressAtom 更新 ───

const FullscreenProgressBar = memo(function FullscreenProgressBar() {
    const { t } = useTranslation();
    const currentMusic = useCurrentMusic();
    const progress = useProgress();
    const isLive = isRadioMedia(currentMusic);
    const { displayValue, displayTime, handleChange, handleDragStart, handleDragEnd } =
        useProgressDrag(progress);

    return (
        <div className="l-fullscreen-player__progress">
            <span className="l-fullscreen-player__time">
                {isLive ? t('radio.live') : formatDuration(displayTime)}
            </span>
            <ProgressBar
                value={isLive ? 0 : displayValue}
                variant="slim"
                interactive={!isLive}
                onChange={handleChange}
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
            />
            <span className="l-fullscreen-player__time">
                {isLive ? '' : formatDuration(progress.duration)}
            </span>
        </div>
    );
});

// ─── PlaybackControls ───

/**
 * PlaybackControls — 布局子组件
 *
 * 全屏播放器封面下方控制面板。
 * 播控行（❤️ · 播控 · 播放模式）→ 进度条行，两行垂直排列。
 */
const PlaybackControls = memo(function PlaybackControls() {
    const { t } = useTranslation();
    const currentMusic = useCurrentMusic();
    const repeatMode = useRepeatMode();

    const hasMusic = currentMusic != null;
    const isLive = isRadioMedia(currentMusic);

    const { Icon: RepeatIcon, tipKey: repeatTipKey } = REPEAT_MODE_MAP[repeatMode];

    return (
        <div className="l-fullscreen-player__controls">
            {/* 播控行：❤️ / ◁◁ / ▶ / ▷▷ / 🔁 */}
            <div className="l-fullscreen-player__playback">
                {hasMusic && <FavoriteButton musicItem={currentMusic} size="md" />}
                <button
                    className="l-fullscreen-player__ctrl-btn"
                    type="button"
                    title={t('playback.previous')}
                    aria-label={t('playback.previous')}
                    onClick={() => trackPlayer.skipToPrev()}
                >
                    <SkipBack size={22} fill="currentColor" />
                </button>
                <PlaybackToggleButton
                    className="l-fullscreen-player__ctrl-btn l-fullscreen-player__ctrl-btn--play"
                    iconSize={28}
                    bufferingStatusClassName="l-fullscreen-player__buffering-status"
                />
                <button
                    className="l-fullscreen-player__ctrl-btn"
                    type="button"
                    title={t('playback.next')}
                    aria-label={t('playback.next')}
                    onClick={() => trackPlayer.skipToNext()}
                >
                    <SkipForward size={22} fill="currentColor" />
                </button>
                {!isLive && (
                    <button
                        className="l-fullscreen-player__ctrl-btn"
                        type="button"
                        title={t(repeatTipKey)}
                        aria-label={t(repeatTipKey)}
                        onClick={() => trackPlayer.toggleRepeatMode()}
                    >
                        <RepeatIcon size={18} />
                    </button>
                )}
            </div>

            {/* 进度条行 */}
            <FullscreenProgressBar />
        </div>
    );
});

export default PlaybackControls;
