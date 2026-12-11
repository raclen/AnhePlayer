import {
    Component,
    lazy,
    memo,
    Suspense,
    useMemo,
    type CSSProperties,
    type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { isRadioMedia } from '@common/radioBrowser';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import useAMLLLyrics from './useAMLLLyrics';
import PlainLyricView from './PlainLyricView';

const AMLLLyricView = lazy(() => import('@renderer/common/components/AMLLLyricView'));

interface LyricPanelProps {
    fontScale: number;
    lineSpacing: number;
    showTranslation: boolean;
    stage?: boolean;
}

/** AMLL 加载或运行失败只降级歌词区，不影响播放与其他控件。 */
class LyricRenderBoundary extends Component<
    { children: ReactNode; fallback: ReactNode; resetKey: unknown },
    { failed: boolean }
> {
    state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    componentDidUpdate(previous: Readonly<{ resetKey: unknown }>) {
        if (this.state.failed && previous.resetKey !== this.props.resetKey) {
            this.setState({ failed: false });
        }
    }
    render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

const LyricPanel = memo(function LyricPanel({
    fontScale,
    lineSpacing,
    showTranslation,
    stage = false,
}: LyricPanelProps) {
    const { t } = useTranslation();
    const [enableEffects] = useConfigValue('lyric.enableEffects');
    const effectsEnabled = enableEffects === true;
    const { currentMusic, parser, currentLrc, lines, getCurrentTime, onLineClick, playing } =
        useAMLLLyrics(showTranslation, effectsEnabled);
    const isLive = isRadioMedia(currentMusic);
    const isEmpty = !parser?.getLyricItems().length || (stage && !parser?.hasTimedLyrics);
    const style = useMemo(
        () =>
            ({
                '--amll-lp-font-size': stage
                    ? `calc(clamp(36px, 4.4vw, 64px) * ${fontScale})`
                    : `${32 * fontScale}px`,
                '--anhe-lyric-line-spacing': lineSpacing,
            }) as CSSProperties,
        [fontScale, lineSpacing, stage],
    );
    const fallback = parser ? (
        <PlainLyricView
            parser={parser}
            currentLrc={currentLrc}
            showTranslation={showTranslation}
            fontScale={fontScale}
            lineSpacing={lineSpacing}
            stage={stage}
        />
    ) : null;

    if (isLive || isEmpty) {
        return (
            <div className="l-fullscreen-player__lyric-empty">
                <span
                    className="l-fullscreen-player__lyric-empty-text"
                    style={{ fontSize: `${22 * fontScale}px` }}
                >
                    {t(
                        isLive
                            ? 'radio.live_no_lyric'
                            : stage
                              ? 'lyric.no_synced_lyrics'
                              : 'lyric.no_lyric',
                    )}
                </span>
            </div>
        );
    }

    // 纯文本不交给播放引擎，避免 time:0 的各行被伪装成同步/逐字歌词。
    if (!effectsEnabled || !parser?.hasTimedLyrics || !lines.length) return fallback;

    return (
        <LyricRenderBoundary
            key={`${currentMusic?.platform}:${currentMusic?.id}`}
            fallback={fallback}
            resetKey={parser}
        >
            <Suspense fallback={fallback}>
                <AMLLLyricView
                    className={stage ? 'l-lyric-stage' : undefined}
                    style={style}
                    lines={lines}
                    playing={playing}
                    getCurrentTime={getCurrentTime}
                    onLineClick={onLineClick}
                    label={t(
                        stage ? 'playback.view_style_lyric_stage' : 'settings.section_name.lyric',
                    )}
                />
            </Suspense>
        </LyricRenderBoundary>
    );
});

export default LyricPanel;
