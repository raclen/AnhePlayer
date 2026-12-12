// ============================================================================
// FullscreenPlayer — 全屏播放详情页
// ============================================================================

import { useState, useEffect, useCallback, useRef, memo } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { ChevronDown, MoreHorizontal, Languages, ListMusic } from 'lucide-react';
import { DesktopLyric } from '@renderer/common/icons';
import { atom } from 'jotai';
import { useAtomValue } from 'jotai/react';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import { isSameMedia } from '@common/mediaKey';
import { isRadioMedia } from '@common/radioBrowser';
import { transition as motionTransition } from '@common/motionTokens';
import { useCurrentMusic } from '@renderer/mainWindow/core/trackPlayer/hooks';
import { currentLyricAtom, currentMusicAtom } from '@renderer/mainWindow/core/trackPlayer/store';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { syncKV, type PlayerViewStyle } from '@renderer/common/kvStore';
import {
    queueDrawerOpenAtom,
    toggleQueueDrawer,
    closeQueueDrawer,
} from '../QueueDrawer/queueDrawerState';
import { fullscreenPlayerOpenAtom, closeFullscreenPlayer } from './fullscreenPlayerState';
import { useLyricLayoutScale } from './useLyricLayoutScale';
import LyricPanel from './LyricPanel';
import LyricStage from './LyricStage';
import LyricSettingsPopover from './LyricSettingsPopover';
import PlaybackControls from './PlaybackControls';
import PlayerArtwork from './PlayerArtwork';
import PlayerStylePicker from './PlayerStylePicker';
import './index.scss';

// ─── 动画配置 ───

const overlayVariants = {
    hidden: { y: '100%', opacity: 0 },
    visible: { y: 0, opacity: 1 },
};

// 布局只关心当前曲目是否有翻译，歌词逐行变化由各自面板订阅。
const hasLyricTranslationAtom = atom((get) => {
    const parser = get(currentLyricAtom)?.parser;
    return !!parser?.hasTranslation && isSameMedia(parser.musicItem, get(currentMusicAtom));
});

/**
 * FullscreenPlayer — 布局组件
 *
 * 全屏覆盖层，展示当前播放歌曲的封面、歌词。
 * 从底部滑入，Escape 或点击 Header 返回按钮关闭。
 */
const FullscreenPlayer = memo(function FullscreenPlayer() {
    const open = useAtomValue(fullscreenPlayerOpenAtom);
    const queueOpen = useAtomValue(queueDrawerOpenAtom);
    const currentMusic = useCurrentMusic();
    const isLive = isRadioMedia(currentMusic);
    const { t } = useTranslation();

    const [viewStyle, setViewStyle] = useState<PlayerViewStyle>(() => {
        const saved = syncKV.get('player.viewStyle');
        return saved === 'vinyl' || saved === 'lyric-stage' ? saved : 'classic';
    });
    const canSelectStyle = currentMusic != null && !isLive;
    const activeStyle = canSelectStyle ? viewStyle : 'classic';
    const isLyricStage = activeStyle === 'lyric-stage';

    const handleStyleChange = useCallback((style: PlayerViewStyle) => {
        setViewStyle(style);
        syncKV.set('player.viewStyle', style);
    }, []);

    // 歌词设置状态
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [fontScale, setFontScale] = useLyricLayoutScale('fontSize');
    const [lineSpacing, setLineSpacing] = useLyricLayoutScale('lineSpacing');
    const [showTranslation, setShowTranslation] = useState(
        () => syncKV.get('player.showLyricTranslation') ?? true,
    );

    // Escape 关闭（播放列表抽屉打开时让抽屉优先响应 Escape）
    useEffect(() => {
        if (!open || queueOpen) return;
        const handler = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !e.defaultPrevented) {
                e.stopPropagation();
                closeFullscreenPlayer();
            }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [open, queueOpen]);

    // 关闭时收起设置面板
    useEffect(() => {
        if (!open || isLive) {
            setSettingsOpen(false);
        }
    }, [open, isLive]);

    /** 翻译开关变化 — 持久化到 SyncKV */
    const handleShowTranslationChange = useCallback((show: boolean) => {
        setShowTranslation(show);
        syncKV.set('player.showLyricTranslation', show);
    }, []);

    /** 关闭设置面板 */
    const handleSettingsClose = useCallback(() => {
        setSettingsOpen(false);
    }, []);

    const settingsTriggerRef = useRef<HTMLButtonElement>(null);

    const artworkSrc = currentMusic?.artwork;

    // 歌词状态（翻译可用性）
    const hasTranslation = useAtomValue(hasLyricTranslationAtom);

    // 桌面歌词状态
    const [desktopLyricEnabled, setDesktopLyricEnabled] = useConfigValue(
        'lyric.enableDesktopLyric',
    );

    const handleDesktopLyricToggle = useCallback(() => {
        setDesktopLyricEnabled(!desktopLyricEnabled);
    }, [desktopLyricEnabled, setDesktopLyricEnabled]);

    const handleTranslationToggle = useCallback(() => {
        handleShowTranslationChange(!showTranslation);
    }, [showTranslation, handleShowTranslationChange]);

    const handleQueueToggle = useCallback(() => {
        setSettingsOpen(false);
        toggleQueueDrawer();
    }, []);

    const handleSettingsToggle = useCallback(() => {
        closeQueueDrawer();
        setSettingsOpen((prev) => !prev);
    }, []);

    return createPortal(
        <AnimatePresence>
            {open && (
                <motion.div
                    className={cn(
                        'l-fullscreen-player',
                        activeStyle !== 'classic' && `l-fullscreen-player--${activeStyle}`,
                    )}
                    variants={overlayVariants}
                    initial="hidden"
                    animate="visible"
                    exit="hidden"
                    transition={motionTransition.slow}
                >
                    {/* ── 动态模糊背景 ── */}
                    <div className="l-fullscreen-player__bg">
                        {artworkSrc && (
                            <img
                                className="l-fullscreen-player__bg-img"
                                src={artworkSrc}
                                alt=""
                                draggable={false}
                            />
                        )}
                        <div className="l-fullscreen-player__bg-overlay" />
                    </div>

                    {/* ── Header ── */}
                    <div className="l-fullscreen-player__header">
                        <div className="l-fullscreen-player__drag-region" data-tauri-drag-region />
                        <button
                            type="button"
                            className="l-fullscreen-player__close-btn"
                            onClick={closeFullscreenPlayer}
                            title={t('common.collapse')}
                            aria-label={t('playback.collapse_player_detail')}
                        >
                            <ChevronDown size={32} />
                        </button>
                        {canSelectStyle && (
                            <PlayerStylePicker value={viewStyle} onChange={handleStyleChange} />
                        )}
                    </div>

                    {/* 同一套播控留在原节点，风格只改变封面、歌词与布局。 */}
                    <div className="l-fullscreen-player__body">
                        <div className="l-fullscreen-player__artwork-wrapper">
                            <PlayerArtwork
                                artwork={artworkSrc}
                                title={currentMusic?.title ?? ''}
                                vinyl={activeStyle === 'vinyl'}
                            />

                            {/* 播放控制面板 */}
                            <PlaybackControls />
                        </div>

                        {/* 右: 歌词区域 */}
                        <div className="l-fullscreen-player__right">
                            {/* 歌曲信息 */}
                            <div className="l-fullscreen-player__song-info">
                                <h2
                                    className="l-fullscreen-player__song-title"
                                    title={isLyricStage ? currentMusic?.title : undefined}
                                >
                                    {currentMusic?.title ?? t('playback.not_playing')}
                                </h2>
                                <p className="l-fullscreen-player__song-artist">
                                    {currentMusic?.artist && (
                                        <>
                                            {currentMusic.artist}
                                            {currentMusic.album && (
                                                <>
                                                    <span className="l-fullscreen-player__dot">
                                                        •
                                                    </span>
                                                    {currentMusic.album}
                                                </>
                                            )}
                                        </>
                                    )}
                                </p>
                            </div>

                            {/* 歌词面板 */}
                            <div className="l-fullscreen-player__lyric-container">
                                {isLyricStage ? (
                                    <LyricStage
                                        fontScale={fontScale}
                                        lineSpacing={lineSpacing}
                                        showTranslation={showTranslation}
                                    />
                                ) : (
                                    <LyricPanel
                                        fontScale={fontScale}
                                        lineSpacing={lineSpacing}
                                        showTranslation={showTranslation}
                                    />
                                )}

                                {/* 右下角工具栏：翻译 / 桌面歌词 / 播放列表 / 设置 */}
                                <div className="l-fullscreen-player__settings-anchor">
                                    {!isLive && (
                                        <>
                                            <button
                                                className={cn(
                                                    'l-fullscreen-player__tool-btn',
                                                    showTranslation &&
                                                        hasTranslation &&
                                                        'is-active',
                                                    !hasTranslation && 'is-disabled',
                                                )}
                                                type="button"
                                                title={
                                                    !hasTranslation
                                                        ? t('lyric.no_translation')
                                                        : showTranslation
                                                          ? t('lyric.hide_translation')
                                                          : t('lyric.show_translation')
                                                }
                                                aria-label={t('lyric.translation')}
                                                aria-pressed={showTranslation && hasTranslation}
                                                disabled={!hasTranslation}
                                                onClick={handleTranslationToggle}
                                            >
                                                <Languages size={16} />
                                            </button>
                                            <button
                                                className={cn(
                                                    'l-fullscreen-player__tool-btn',
                                                    desktopLyricEnabled && 'is-active',
                                                )}
                                                type="button"
                                                title={
                                                    desktopLyricEnabled
                                                        ? t('lyric.close_desktop')
                                                        : t('lyric.open_desktop')
                                                }
                                                aria-label={t('playback.desktop_lyric')}
                                                aria-pressed={!!desktopLyricEnabled}
                                                onClick={handleDesktopLyricToggle}
                                            >
                                                <DesktopLyric size={16} />
                                            </button>
                                        </>
                                    )}
                                    <button
                                        className={cn(
                                            'l-fullscreen-player__tool-btn',
                                            queueOpen && 'is-active',
                                        )}
                                        data-click-outside-ignore
                                        type="button"
                                        title={t('playback.show_queue')}
                                        aria-label={t('playback.show_queue')}
                                        aria-pressed={queueOpen}
                                        onClick={handleQueueToggle}
                                    >
                                        <ListMusic size={16} />
                                    </button>
                                    {!isLive && (
                                        <>
                                            <button
                                                ref={settingsTriggerRef}
                                                type="button"
                                                className={cn(
                                                    'l-fullscreen-player__settings-trigger',
                                                    settingsOpen && 'is-active',
                                                )}
                                                onClick={handleSettingsToggle}
                                                title={t('lyric.settings')}
                                                aria-label={t('lyric.settings')}
                                            >
                                                <MoreHorizontal size={16} />
                                            </button>

                                            <LyricSettingsPopover
                                                open={settingsOpen}
                                                onClose={handleSettingsClose}
                                                triggerRef={settingsTriggerRef}
                                                fontScale={fontScale}
                                                onFontScaleChange={setFontScale}
                                                lineSpacing={lineSpacing}
                                                onLineSpacingChange={setLineSpacing}
                                            />
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>,
        document.body,
    );
});

export default FullscreenPlayer;
