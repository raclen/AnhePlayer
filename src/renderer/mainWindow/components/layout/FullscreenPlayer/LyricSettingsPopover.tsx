// ============================================================================
// LyricSettingsPopover — 歌词设置气泡面板
// ============================================================================
//
// 绝对定位气泡，包含字号、行间距、歌词偏移、下载与搜索替换等功能。

import { useCallback, useRef, useEffect, useState, memo, type RefObject } from 'react';
import { Download, Image, Library, Search, Unlink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button';
import {
    useLyric,
    useAssociatedLyric,
    useCurrentMusic,
} from '@renderer/mainWindow/core/trackPlayer/hooks';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { showModal } from '../../ui/Modal/modalManager';
import { showToast } from '../../ui/Toast';
import systemUtil from '@infra/systemUtil/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import mediaMeta from '@infra/mediaMeta/renderer';
import musicSheet from '@infra/musicSheet/renderer';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { splitPath } from '@infra/tauriBridge/bridges/data/pathUtils';
import { lyricLayoutScales, type LyricLayoutScale } from './useLyricLayoutScale';

interface LyricSettingsPopoverProps {
    /** 是否打开 */
    open: boolean;
    /** 请求关闭 */
    onClose: () => void;
    /** 触发按钮的 ref，外部点击判断时需排除 */
    triggerRef: RefObject<HTMLButtonElement | null>;
    fontScale: number;
    onFontScaleChange: (scale: number) => void;
    lineSpacing: number;
    onLineSpacingChange: (scale: number) => void;
}

function LyricScaleControl({
    name,
    label,
    value,
    onChange,
}: {
    name: LyricLayoutScale;
    label: string;
    value: number;
    onChange: (scale: number) => void;
}) {
    const { t } = useTranslation();
    const { min, max } = lyricLayoutScales[name];
    const percent = `${Math.round(value * 100)}%`;
    const resetLabel = t('lyric.reset_scale', { label });

    return (
        <div className="l-fullscreen-player__settings-section">
            <div className="l-fullscreen-player__settings-row">
                <span className="l-fullscreen-player__settings-label">{label}</span>
                <button
                    type="button"
                    className="l-fullscreen-player__settings-reset"
                    title={resetLabel}
                    aria-label={resetLabel}
                    onClick={() => onChange(1)}
                    disabled={value === 1}
                >
                    {percent}
                </button>
            </div>
            <input
                type="range"
                aria-label={label}
                aria-valuetext={percent}
                min={min}
                max={max}
                step={0.05}
                value={value}
                onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
                className="l-fullscreen-player__settings-slider"
            />
        </div>
    );
}

export default memo(function LyricSettingsPopover({
    open,
    onClose,
    triggerRef,
    fontScale,
    onFontScaleChange,
    lineSpacing,
    onLineSpacingChange,
}: LyricSettingsPopoverProps) {
    const { t } = useTranslation();
    const lyricState = useLyric();
    const associatedLyric = useAssociatedLyric();
    const currentMusic = useCurrentMusic();
    const panelRef = useRef<HTMLDivElement>(null);

    // 歌词偏移状态
    const [lyricOffset, setLyricOffset] = useState(() => trackPlayer.getLyricOffset());
    const fullCurrentLocalPath = (currentMusic as IMusic.IMusicItem | null)?.localPath ?? null;
    const [localAudioPath, setLocalAudioPath] = useState<string | null>(fullCurrentLocalPath);

    // 面板打开时同步偏移值与本地文件路径（防止关闭后复用旧 state）
    useEffect(() => {
        if (open) {
            setLyricOffset(trackPlayer.getLyricOffset());
        }
    }, [open]);

    useEffect(() => {
        let cancelled = false;
        if (!currentMusic) {
            setLocalAudioPath(null);
            return;
        }
        if (fullCurrentLocalPath) {
            setLocalAudioPath(fullCurrentLocalPath);
            return;
        }
        void (async () => {
            try {
                const meta = await mediaMeta.getMeta(
                    currentMusic.platform,
                    String(currentMusic.id),
                );
                if (cancelled) return;
                if (meta?.downloadData?.path) {
                    setLocalAudioPath(meta.downloadData.path);
                    return;
                }
                // 重启后播放队列的 raw 缓存里仍保留 localPath，优先于歌单快照查询。
                const queuedItem = trackPlayer
                    .getPlayQueue()
                    .getRawItem(currentMusic as IMedia.IMediaBase);
                if (queuedItem?.localPath) {
                    setLocalAudioPath(queuedItem.localPath);
                    return;
                }
                const rawItem = await musicSheet.getRawMusicItem(
                    currentMusic.platform,
                    String(currentMusic.id),
                );
                if (!cancelled) {
                    setLocalAudioPath(rawItem?.localPath ?? null);
                }
            } catch {
                if (!cancelled) setLocalAudioPath(null);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [currentMusic, fullCurrentLocalPath]);

    // 点击外部关闭
    useEffect(() => {
        if (!open) return;

        const handler = (e: MouseEvent) => {
            const target = e.target as Node;
            if (
                panelRef.current &&
                !panelRef.current.contains(target) &&
                !triggerRef.current?.contains(target)
            ) {
                onClose();
            }
        };

        // 延迟绑定，避免打开面板的点击事件立即触发关闭
        const timer = setTimeout(() => {
            document.addEventListener('mousedown', handler);
        }, 0);

        return () => {
            clearTimeout(timer);
            document.removeEventListener('mousedown', handler);
        };
    }, [open, onClose, triggerRef]);

    /** 歌词偏移变化 */
    const handleLyricOffsetChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
        const val = Number(e.target.value);
        setLyricOffset(val);
        trackPlayer.setLyricOffset(val);
    }, []);

    /** 重置歌词偏移 */
    const handleResetOffset = useCallback(() => {
        setLyricOffset(0);
        trackPlayer.setLyricOffset(0);
    }, []);

    /** 下载歌词 — 通过系统对话框选择保存位置 */
    const handleDownload = useCallback(
        async (format: 'lrc' | 'txt') => {
            const parser = lyricState?.parser;
            if (!parser) return;

            const musicItem = parser.musicItem;
            const rawName = musicItem?.title ?? 'lyrics';
            const fileName = rawName.replace(/[/\\:*?"<>|]/g, '_');

            const result = await systemUtil.showSaveDialog({
                title: t('lyric.save_lyric'),
                defaultPath: `${fileName}.${format}`,
                filters: [
                    {
                        name: format === 'lrc' ? t('lyric.lrc_file') : t('lyric.txt_file'),
                        extensions: [format],
                    },
                ],
            });

            if (result.canceled || !result.filePath) return;

            const content = parser.toString({
                withTimestamp: format === 'lrc',
                type: 'raw',
            });

            if (!content) {
                showToast(t('lyric.no_lyric_to_save'), { type: 'warn' });
                return;
            }

            try {
                await fsUtil.writeFile(result.filePath, content, { encoding: 'utf-8' });
                showToast(t('lyric.lyric_saved'));
            } catch {
                showToast(t('lyric.save_failed'), { type: 'warn' });
            }
        },
        [lyricState],
    );

    /** 搜索歌词 */
    const handleSearchLyric = useCallback(() => {
        onClose();
        showModal('SearchLyricModal');
    }, [onClose]);

    /** 保存到歌曲同目录 .lrc */
    const handleSaveSidecarLrc = useCallback(async () => {
        const parser = lyricState?.parser;
        if (!parser || !localAudioPath || !currentMusic) return;
        const content = parser.toString({ withTimestamp: true, type: 'raw' });
        if (!content?.trim()) {
            showToast(t('lyric.no_lyric_to_save'), { type: 'warn' });
            return;
        }
        const { dir, base } = splitPath(localAudioPath);
        const dot = base.lastIndexOf('.');
        const stem = dot > 0 ? base.slice(0, dot) : base;
        const targetPath = `${dir}${stem}.lrc`;
        try {
            await fsUtil.writeFile(targetPath, content, { encoding: 'utf-8' });
            // 清除旧关联缓存并立刻刷新，让新同目录 LRC 优先展示
            await mediaMeta.setMeta(currentMusic.platform, String(currentMusic.id), {
                associatedLyric: null,
            });
            await trackPlayer.refreshLyric();
            showToast(t('lyric.saved_sidecar'));
        } catch {
            showToast(t('lyric.save_failed'), { type: 'warn' });
        }
    }, [currentMusic, localAudioPath, lyricState, t]);

    /** 写入音频内嵌歌词 */
    const handleEmbedLyric = useCallback(async () => {
        const parser = lyricState?.parser;
        if (!parser || !localAudioPath || !currentMusic) return;
        const dot = localAudioPath.lastIndexOf('.');
        const ext = dot >= 0 ? localAudioPath.slice(dot).toLowerCase() : '';
        if (!new Set(['.mp3', '.m4a', '.flac', '.ogg', '.opus']).has(ext)) {
            showToast(t('lyric.embed_unsupported'), { type: 'warn' });
            return;
        }
        const content = parser.toString({ withTimestamp: true, type: 'raw' });
        if (!content?.trim()) {
            showToast(t('lyric.no_lyric_to_save'), { type: 'warn' });
            return;
        }
        try {
            await tauriInvoke('write_audio_meta', {
                filePath: localAudioPath,
                coverUrl: null,
                lyrics: content,
            });
            // 内嵌成功后清掉旧关联缓存，避免继续展示在线匹配歌词
            await mediaMeta.setMeta(currentMusic.platform, String(currentMusic.id), {
                associatedLyric: null,
            });
            await trackPlayer.refreshLyric();
            showToast(t('lyric.embedded_success'));
        } catch {
            showToast(t('lyric.save_failed'), { type: 'warn' });
        }
    }, [currentMusic, localAudioPath, lyricState, t]);

    /** 打开封面管理 */
    const handleManageCover = useCallback(() => {
        if (!currentMusic || !localAudioPath) return;
        onClose();
        showModal('CoverManageModal', {
            musicItem: currentMusic as IMusic.IMusicItem,
            localPath: localAudioPath,
        });
    }, [currentMusic, localAudioPath, onClose]);

    /** 取消关联歌词 */
    const handleUnlinkLyric = useCallback(async () => {
        if (!currentMusic) return;
        await mediaMeta.setMeta(currentMusic.platform, String(currentMusic.id), {
            associatedLyric: null,
        });
        await trackPlayer.refreshLyric();
        showToast(t('lyric.unlinked'));
    }, [currentMusic]);

    if (!open) return null;

    return (
        <div ref={panelRef} className="l-fullscreen-player__settings">
            <div className="l-fullscreen-player__settings-title">{t('lyric.settings')}</div>

            <LyricScaleControl
                name="fontSize"
                label={t('lyric.font_scale')}
                value={fontScale}
                onChange={onFontScaleChange}
            />
            <LyricScaleControl
                name="lineSpacing"
                label={t('lyric.line_spacing')}
                value={lineSpacing}
                onChange={onLineSpacingChange}
            />

            {/* 歌词进度偏移 */}
            <div className="l-fullscreen-player__settings-section">
                <div className="l-fullscreen-player__settings-row">
                    <span className="l-fullscreen-player__settings-label">
                        {t('lyric.lyric_offset')}
                    </span>
                    <button
                        type="button"
                        className="l-fullscreen-player__settings-reset"
                        onClick={handleResetOffset}
                        disabled={lyricOffset === 0}
                    >
                        {lyricOffset === 0
                            ? t('lyric.no_offset')
                            : `${lyricOffset > 0 ? '+' : ''}${lyricOffset.toFixed(1)}s`}
                    </button>
                </div>
                <input
                    type="range"
                    min="-5"
                    max="5"
                    step="0.5"
                    value={lyricOffset}
                    onChange={handleLyricOffsetChange}
                    className="l-fullscreen-player__settings-slider"
                />
            </div>

            {/* 下载歌词 */}
            <div className="l-fullscreen-player__settings-section">
                <div className="l-fullscreen-player__settings-label">
                    {t('lyric.download_lyric')}
                </div>
                <div className="l-fullscreen-player__settings-btn-group">
                    <Button
                        variant="secondary"
                        size="sm"
                        icon={<Download size={14} />}
                        className="l-fullscreen-player__settings-btn"
                        onClick={() => handleDownload('lrc')}
                    >
                        LRC
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        icon={<Download size={14} />}
                        className="l-fullscreen-player__settings-btn"
                        onClick={() => handleDownload('txt')}
                    >
                        TXT
                    </Button>
                </div>
                {localAudioPath && (
                    <>
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<Download size={14} />}
                            className="l-fullscreen-player__settings-action"
                            onClick={handleSaveSidecarLrc}
                        >
                            {t('lyric.save_sidecar')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<Library size={14} />}
                            className="l-fullscreen-player__settings-action"
                            onClick={handleEmbedLyric}
                        >
                            {t('lyric.embed_audio')}
                        </Button>
                    </>
                )}
            </div>

            {/* 更多操作 */}
            <div className="l-fullscreen-player__settings-section">
                <div className="l-fullscreen-player__settings-label">{t('lyric.more_actions')}</div>
                <Button
                    variant="secondary"
                    size="sm"
                    icon={<Search size={14} />}
                    className="l-fullscreen-player__settings-action"
                    onClick={handleSearchLyric}
                >
                    {t('lyric.search_and_replace')}
                </Button>
                {localAudioPath && (
                    <Button
                        variant="secondary"
                        size="sm"
                        icon={<Image size={14} />}
                        className="l-fullscreen-player__settings-action"
                        onClick={handleManageCover}
                    >
                        {t('cover.manage')}
                    </Button>
                )}
            </div>

            {/* 关联歌词来源 */}
            {associatedLyric && (
                <div className="l-fullscreen-player__settings-section l-fullscreen-player__settings-section--bordered">
                    <div className="l-fullscreen-player__settings-associated-info">
                        {t('lyric.source_info', {
                            platform: associatedLyric.platform,
                            title: associatedLyric.title,
                            artist: associatedLyric.artist ? ` - ${associatedLyric.artist}` : '',
                        })}
                    </div>
                    <Button
                        variant="secondary"
                        size="sm"
                        icon={<Unlink size={14} />}
                        className="l-fullscreen-player__settings-action"
                        onClick={handleUnlinkLyric}
                    >
                        {t('lyric.unlink')}
                    </Button>
                </div>
            )}
        </div>
    );
});
