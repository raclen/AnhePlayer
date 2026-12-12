// ============================================================================
// QueueDrawer — 播放队列抽屉
// ============================================================================
//
// 布局组件，从右侧滑入，展示当前播放队列。
// 使用 react-virtuoso 虚拟化列表以支持上万首歌曲。
// 打开时自动滚动到正在播放的歌曲。
//
// 状态驱动: jotai atom (queueDrawerState.ts)
// 基础组件: ui/Drawer (提供面板框架、动画、遮罩、键盘关闭)

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai/react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { X, Play, ListMusic, LocateFixed, Search } from 'lucide-react';
import { cn } from '@common/cn';
import { isSameMedia } from '@common/mediaKey';
import { isRadioMedia } from '@common/radioBrowser';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import {
    useCurrentMusic,
    useCurrentQueueIndex,
    useMusicQueue,
} from '@renderer/mainWindow/core/trackPlayer/hooks';
import {
    filterQueueEntries,
    type QueueSearchEntry,
} from '@renderer/mainWindow/core/trackPlayer/queueSearch';
import Drawer from '../../ui/Drawer';
import { Input } from '../../ui/Input';
import { fullscreenPlayerOpenAtom } from '../FullscreenPlayer/fullscreenPlayerState';
import { queueDrawerOpenAtom, closeQueueDrawer } from './queueDrawerState';
import './index.scss';
import { showContextMenu } from '../../ui/ContextMenu/contextMenuManager';
import { PLAY_QUEUE_SHEET_ID } from '@infra/musicSheet/common/constant';

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const ITEM_HEIGHT = 48;

// ────────────────────────────────────────────────────────────────────────────
// QueueItemRow (memoized)
// ────────────────────────────────────────────────────────────────────────────

interface QueueItemRowProps {
    item: IMusicItemSlim;
    index: number;
    isActive: boolean;
    onPlay: (index: number, item: IMusicItemSlim) => void;
    onRemove: (item: IMusicItemSlim) => void;
    onContextMenu: (item: IMusicItemSlim, e: React.MouseEvent) => void;
}

const QueueItemRow = React.memo(function QueueItemRow({
    item,
    index,
    isActive,
    onPlay,
    onRemove,
    onContextMenu,
}: QueueItemRowProps) {
    const { t } = useTranslation();
    const handleDoubleClick = useCallback(() => onPlay(index, item), [onPlay, index, item]);

    const handleContextMenu = useCallback(
        (e: React.MouseEvent) => {
            e.preventDefault();
            if (!isRadioMedia(item)) onContextMenu(item, e);
        },
        [onContextMenu, item],
    );

    const handleRemoveClick = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            onRemove(item);
        },
        [onRemove, item],
    );

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onPlay(index, item);
            }
            if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault();
                onRemove(item);
            }
        },
        [onPlay, onRemove, index, item],
    );

    return (
        <div
            className={cn('l-queue-drawer__item', isActive && 'is-active')}
            style={{ height: ITEM_HEIGHT }}
            onDoubleClick={handleDoubleClick}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
            tabIndex={0}
            role="option"
            aria-selected={isActive}
        >
            {/* Active indicator bar */}
            {isActive && <div className="l-queue-drawer__active-bar" />}

            {/* Index / Equalizer */}
            <div className="l-queue-drawer__item-index">
                {isActive ? (
                    <div className="l-queue-drawer__equalizer">
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--1" />
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--2" />
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--3" />
                    </div>
                ) : (
                    <>
                        <span className="l-queue-drawer__item-num">{index + 1}</span>
                        <Play size={12} className="l-queue-drawer__item-play" />
                    </>
                )}
            </div>

            {/* Track info */}
            <div className="l-queue-drawer__item-info">
                <div className="l-queue-drawer__item-title">{item.title}</div>
                <div className="l-queue-drawer__item-meta">
                    <span className="l-queue-drawer__item-artist">{item.artist}</span>
                    <span className="l-queue-drawer__item-source">
                        {isRadioMedia(item) ? t('radio.live') : item.platform}
                    </span>
                </div>
            </div>

            {/* Remove button */}
            <button
                className="l-queue-drawer__item-remove"
                onClick={handleRemoveClick}
                title={t('playback.remove_from_queue')}
                aria-label={t('playback.remove_item', { title: item.title })}
                type="button"
            >
                <X size={12} />
            </button>
        </div>
    );
});

// ────────────────────────────────────────────────────────────────────────────
// Virtuoso 自定义 List 容器（避免裸 div 选择器耐合 Virtuoso 内部 DOM）
// ────────────────────────────────────────────────────────────────────────────

const VirtuosoList = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    (props, ref) => (
        <div ref={ref} {...props} className={cn(props.className, 'l-queue-drawer__list-inner')} />
    ),
);
VirtuosoList.displayName = 'VirtuosoList';

const virtuosoComponents = { List: VirtuosoList };
const queueItemKey = (_index: number, entry: QueueSearchEntry) => entry.index;

// ────────────────────────────────────────────────────────────────────────────
// QueueDrawer
// ────────────────────────────────────────────────────────────────────────────

/**
 * QueueDrawer
 * @layer layout
 *
 * 右侧滑出的播放队列抽屉。
 * - 使用 Virtuoso 虚拟滚动渲染队列列表
 * - 高亮当前播放项并自动滚动到视口
 * - 支持单曲移除和清空队列操作
 */
export default function QueueDrawer() {
    const open = useAtomValue(queueDrawerOpenAtom);
    const fullscreenOpen = useAtomValue(fullscreenPlayerOpenAtom);
    // 锁住本次打开时的形态，避免进出全屏页时正在滑出退场的抽屉跳变定位与层级
    const [fullscreenMode, setFullscreenMode] = useState(fullscreenOpen);
    if (open && fullscreenMode !== fullscreenOpen) {
        setFullscreenMode(fullscreenOpen);
    }

    return (
        <Drawer
            open={open}
            onClose={closeQueueDrawer}
            closable={false}
            showOverlay={false}
            closeOnClickOutside
            className={cn('l-queue-drawer', fullscreenMode && 'l-queue-drawer--fullscreen')}
        >
            <QueueBrowser />
        </Drawer>
    );
}

function QueueBrowser() {
    const { t } = useTranslation();
    const queue = useMusicQueue();
    const currentIndex = useCurrentQueueIndex();
    const currentMusic = useCurrentMusic();
    const [query, setQuery] = useState('');
    const [scrollRequest, setScrollRequest] = useState<{ locate: boolean } | null>(null);
    const listRef = useRef<VirtuosoHandle>(null);

    const activeIndex = isSameMedia(queue[currentIndex], currentMusic) ? currentIndex : -1;
    const filter = query.normalize('NFKC').trim();
    const entries = useMemo(() => filterQueueEntries(queue, filter), [queue, filter]);

    useEffect(() => {
        if (!scrollRequest) return;
        const frame = requestAnimationFrame(() => {
            if (scrollRequest.locate) {
                const index = trackPlayer.getPlayQueue().getCurrentIndex();
                if (index >= 0) listRef.current?.scrollToIndex({ index, align: 'center' });
            } else {
                listRef.current?.scrollToIndex({ index: 0 });
            }
        });
        return () => cancelAnimationFrame(frame);
    }, [scrollRequest]);

    // ── Handlers ──
    const handlePlay = useCallback((index: number, item: IMusicItemSlim) => {
        if (trackPlayer.getPlayQueue().queue[index] === item) void trackPlayer.playIndex(index);
    }, []);

    const handleRemove = useCallback((item: IMusicItemSlim) => {
        trackPlayer.removeMusic(item);
    }, []);

    const handleContextMenu = useCallback((item: IMusicItemSlim, e: React.MouseEvent) => {
        showContextMenu(
            'MusicItemMenu',
            {
                x: e.clientX,
                y: e.clientY,
            },
            {
                musicItems: item,
                sheetId: PLAY_QUEUE_SHEET_ID,
            },
        );
    }, []);

    const handleClear = useCallback(() => {
        trackPlayer.reset();
        setQuery('');
    }, []);

    // ── Virtuoso: itemContent ──
    const itemContent = useCallback(
        (_index: number, { item, index }: QueueSearchEntry) => (
            <QueueItemRow
                item={item}
                index={index}
                isActive={index === activeIndex}
                onPlay={handlePlay}
                onRemove={handleRemove}
                onContextMenu={handleContextMenu}
            />
        ),
        [activeIndex, handlePlay, handleRemove, handleContextMenu],
    );

    return (
        <>
            <div className="l-queue-drawer__header">
                <div className="l-queue-drawer__header-left">
                    <h3 className="l-queue-drawer__title">{t('playback.queue_title')}</h3>
                    {queue.length > 0 && (
                        <span className="l-queue-drawer__count">
                            {t('playback.queue_count', { count: queue.length })}
                        </span>
                    )}
                </div>
                <div className="l-queue-drawer__header-right">
                    {queue.length > 0 && (
                        <button
                            className="l-queue-drawer__clear-btn"
                            onClick={handleClear}
                            type="button"
                        >
                            {t('playback.clear_queue')}
                        </button>
                    )}
                    <button
                        className="l-queue-drawer__close-btn"
                        onClick={closeQueueDrawer}
                        type="button"
                        aria-label={t('playback.close_queue')}
                    >
                        <X size={14} />
                    </button>
                </div>
            </div>

            {queue.length > 0 && (
                <div className="l-queue-drawer__search">
                    <div className="l-queue-drawer__search-controls">
                        <Input
                            className="l-queue-drawer__search-input"
                            aria-label={t('playback.queue_search')}
                            placeholder={t('playback.queue_search')}
                            prefix={<Search size={14} aria-hidden />}
                            autoComplete="off"
                            value={query}
                            allowClear
                            onChange={(event) => {
                                setQuery(event.currentTarget.value);
                                setScrollRequest({ locate: false });
                            }}
                        />
                        <button
                            className="l-queue-drawer__locate-btn"
                            type="button"
                            aria-label={t('playback.queue_locate_current')}
                            title={t('playback.queue_locate_current')}
                            disabled={activeIndex < 0}
                            onClick={() => {
                                setQuery('');
                                setScrollRequest({ locate: true });
                            }}
                        >
                            <LocateFixed size={16} aria-hidden />
                        </button>
                    </div>
                    {filter && (
                        <div className="l-queue-drawer__count" role="status">
                            {t('playback.queue_matches', { count: entries.length })}
                        </div>
                    )}
                </div>
            )}
            <div className="l-queue-drawer__divider" />

            {queue.length === 0 ? (
                <div className="l-queue-drawer__empty">
                    <ListMusic size={48} strokeWidth={1.5} className="l-queue-drawer__empty-icon" />
                    <div className="l-queue-drawer__empty-title">
                        {t('playback.queue_empty_title')}
                    </div>
                    <div className="l-queue-drawer__empty-desc">
                        {t('playback.queue_empty_desc')}
                    </div>
                </div>
            ) : entries.length === 0 ? (
                <div className="l-queue-drawer__empty">
                    <Search size={32} strokeWidth={1.5} className="l-queue-drawer__empty-icon" />
                    <div className="l-queue-drawer__empty-title">
                        {t('playback.queue_no_matches')}
                    </div>
                </div>
            ) : (
                <Virtuoso
                    ref={listRef}
                    data={entries}
                    initialTopMostItemIndex={
                        !filter && activeIndex >= 0 ? { index: activeIndex, align: 'center' } : 0
                    }
                    fixedItemHeight={ITEM_HEIGHT}
                    computeItemKey={queueItemKey}
                    itemContent={itemContent}
                    components={virtuosoComponents}
                    className="l-queue-drawer__list"
                    role="listbox"
                    aria-label={t('playback.queue_list_label')}
                />
            )}
        </>
    );
}
