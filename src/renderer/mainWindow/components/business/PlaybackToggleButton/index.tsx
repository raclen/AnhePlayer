import type { KeyboardEvent } from 'react';
import { LoaderCircle, Pause, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PlayerState } from '@common/constant';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { usePlayerState } from '@renderer/mainWindow/core/trackPlayer/hooks';
import './index.scss';

interface PlaybackToggleButtonProps {
    className: string;
    iconSize: number;
    bufferingStatusClassName?: string;
}

function handleActivationKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (
        (event.key !== ' ' && event.key !== 'Enter') ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
    ) {
        return;
    }
    // 普通按键由按钮处理，不再冒泡到主窗口的播放快捷键。
    event.stopPropagation();
    if (event.repeat) event.preventDefault();
}

export function PlaybackToggleButton({
    className,
    iconSize,
    bufferingStatusClassName,
}: PlaybackToggleButtonProps) {
    const { t } = useTranslation();
    const state = usePlayerState();
    const isBuffering = state === PlayerState.Buffering;
    const isPlaying = state === PlayerState.Playing;
    const actionLabel = t(
        isBuffering
            ? 'playback.cancel_pending_playback'
            : isPlaying
              ? 'playback.pause'
              : 'playback.play',
    );
    const bufferingHint = isBuffering ? t('playback.buffering') : '';

    return (
        <>
            <button
                className={className}
                type="button"
                title={bufferingHint || actionLabel}
                aria-label={actionLabel}
                onKeyDown={handleActivationKey}
                onClick={() => {
                    // 点击尚显示的播放图标时只尝试继续，不能反过来取消已发起的请求。
                    if (isPlaying || isBuffering) trackPlayer.pause();
                    else trackPlayer.resume();
                }}
            >
                {isBuffering ? (
                    <span className="playback-toggle-btn__spinner" aria-hidden="true">
                        <LoaderCircle size={iconSize} />
                    </span>
                ) : isPlaying ? (
                    <Pause size={iconSize} fill="currentColor" aria-hidden="true" />
                ) : (
                    // 播放三角形视觉居中补偿 2px
                    <Play
                        size={iconSize}
                        fill="currentColor"
                        style={{ marginLeft: 2 }}
                        aria-hidden="true"
                    />
                )}
            </button>
            {bufferingStatusClassName && (
                <span className={bufferingStatusClassName} role="status">
                    {bufferingHint}
                </span>
            )}
        </>
    );
}
