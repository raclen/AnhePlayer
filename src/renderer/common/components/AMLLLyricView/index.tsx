import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { LyricPlayer, type LyricPlayerRef } from '@applemusic-like-lyrics/react';
import type { LyricLine, LyricLineMouseEvent } from '@applemusic-like-lyrics/core';
import { lyricFrameInterval } from '@common/lyricEffects';
import '@applemusic-like-lyrics/core/style.css';
import './index.scss';

interface AMLLLyricViewProps {
    lines: LyricLine[];
    playing: boolean;
    /** 已统一歌词文件 offset 与用户偏移的毫秒时间。 */
    getCurrentTime: () => number;
    onLineClick?: (event: LyricLineMouseEvent) => void;
    style?: CSSProperties;
    className?: string;
    label: string;
}

/** 仅挂载的歌词区逐帧读取时钟，动画由 AMLL 原生引擎负责，不触发 React 高频渲染。 */
const AMLLLyricView = memo(function AMLLLyricView({
    lines,
    playing,
    getCurrentTime,
    onLineClick,
    style,
    className,
    label,
}: AMLLLyricViewProps) {
    const playerRef = useRef<LyricPlayerRef>(null);
    const getTimeRef = useRef(getCurrentTime);
    getTimeRef.current = getCurrentTime;
    // React 绑定只接收固定初始值；持续时钟统一由下面的 rAF 推送，避免旧 render 样本触发回退 seek。
    const [initialTime] = useState(() => Math.round(getCurrentTime()));
    const [reducedMotion, setReducedMotion] = useState(
        () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );

    useEffect(() => {
        const query = window.matchMedia('(prefers-reduced-motion: reduce)');
        const update = () => setReducedMotion(query.matches);
        query.addEventListener('change', update);
        return () => query.removeEventListener('change', update);
    }, []);

    // 刷新歌词或切换翻译导致引擎重建时，在绘制前对齐真实时钟。
    useLayoutEffect(() => {
        playerRef.current?.lyricPlayer?.setCurrentTime(Math.round(getTimeRef.current()));
    }, [lines]);

    useEffect(() => {
        let frame = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let previousFrame = 0;
        let disposed = false;
        const interval = lyricFrameInterval(playing, reducedMotion);
        const stop = () => {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
            previousFrame = 0;
        };
        const schedule = () => {
            if (disposed || document.hidden) return;
            frame = requestAnimationFrame(update);
        };
        const update = (now: number) => {
            if (disposed || document.hidden) return;
            const player = playerRef.current?.lyricPlayer;
            if (player) {
                const time = getTimeRef.current();
                if (Number.isFinite(time)) player.setCurrentTime(Math.round(time));
                player.update(previousFrame ? Math.min(now - previousFrame, 100) : 0);
                previousFrame = now;
            }
            // rAF 只负责实际绘制；等待阶段用定时器，不在 60/144Hz 屏幕上空跑。
            timer = setTimeout(schedule, Math.max(0, interval - (performance.now() - now)));
        };
        const onVisibilityChange = () => {
            stop();
            schedule();
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        schedule();
        return () => {
            disposed = true;
            stop();
            document.removeEventListener('visibilitychange', onVisibilityChange);
        };
    }, [playing, reducedMotion]);

    return (
        <LyricPlayer
            ref={playerRef}
            className={className ? `amll-lyric-view ${className}` : 'amll-lyric-view'}
            style={style}
            role="region"
            aria-label={label}
            disabled
            lyricLines={lines}
            currentTime={initialTime}
            playing={playing}
            enableSpring={!reducedMotion}
            enableScale={!reducedMotion}
            enableBlur={false}
            alignPosition={0.45}
            wordFadeWidth={0.5}
            onLyricLineClick={onLineClick}
        />
    );
});

export default AMLLLyricView;
