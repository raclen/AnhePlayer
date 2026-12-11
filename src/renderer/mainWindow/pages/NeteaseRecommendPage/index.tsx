import {
    useCallback,
    useDeferredValue,
    useEffect,
    useMemo,
    useRef,
    useState,
    type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
    ArrowLeft,
    FolderPlus,
    ListMusic,
    LogIn,
    LogOut,
    Radio,
    RotateCw,
    Sparkles,
    User,
} from 'lucide-react';
import { RequestStatus } from '@common/constant';
import type { INeteasePlaylist } from '@appTypes/infra/neteaseAccount';
import neteaseAccount, { useNeteaseAccountStatus } from '@infra/neteaseAccount/renderer';
import { NETEASE_PLAYLIST_PAGE_SIZE } from '@infra/neteaseAccount/common/core';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { SongTable, type RowInteractionDetail } from '../../components/business/SongTable';
import { FavoriteButton } from '../../components/business/FavoriteButton';
import { DownloadButton } from '../../components/business/DownloadButton';
import { Button } from '../../components/ui/Button';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import { ListFooter } from '../../components/ui/ListFooter';
import MediaGrid from '../../components/ui/MediaGrid';
import { showModal } from '../../components/ui/Modal/modalManager';
import { SongToolbar } from '../../components/ui/SongToolbar';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { TabBar, type TabItem } from '../../components/ui/TabBar';
import { showToast } from '../../components/ui/Toast';
import './index.scss';

type TabKey = 'radar' | 'daily' | 'playlists';
type Page<T> = { items: T[]; nextOffset: number | null; title?: string; description?: string };
type PlaylistGridItem = INeteasePlaylist & { title: string; platform: string };

function usePages<T>(fetchPage: (offset: number) => Promise<Page<T>>) {
    const [page, setPage] = useState<Page<T>>({ items: [], nextOffset: null });
    const [firstStatus, setFirstStatus] = useState(RequestStatus.Pending);
    const [moreStatus, setMoreStatus] = useState(RequestStatus.Idle);
    const sequence = useRef(0);
    const pending = useRef(false);

    const load = useCallback(
        async (offset: number) => {
            if (pending.current) return;
            pending.current = true;
            const request = ++sequence.current;
            if (offset === 0) {
                setFirstStatus(RequestStatus.Pending);
                setMoreStatus(RequestStatus.Idle);
                setPage({ items: [], nextOffset: null });
            } else {
                setMoreStatus(RequestStatus.Pending);
            }
            try {
                const next = await fetchPage(offset);
                if (sequence.current !== request) return;
                setPage((previous) =>
                    offset === 0
                        ? next
                        : {
                              ...previous,
                              ...next,
                              items: [...previous.items, ...next.items],
                          },
                );
                if (offset === 0) setFirstStatus(RequestStatus.Done);
                setMoreStatus(RequestStatus.Idle);
            } catch {
                if (sequence.current !== request) return;
                if (offset === 0) setFirstStatus(RequestStatus.Error);
                else setMoreStatus(RequestStatus.Error);
            } finally {
                if (sequence.current === request) pending.current = false;
            }
        },
        [fetchPage],
    );

    useEffect(() => {
        void load(0);
        return () => {
            sequence.current++;
            pending.current = false;
        };
    }, [load]);

    return { page, firstStatus, moreStatus, load };
}

export default function NeteaseRecommendPage() {
    const { t } = useTranslation();
    const { status, refresh } = useNeteaseAccountStatus();
    const [isLoggingIn, setIsLoggingIn] = useState(false);
    const [isLoggingOut, setIsLoggingOut] = useState(false);
    const profile = status.profile;

    const handleLogin = async () => {
        if (isLoggingIn || isLoggingOut) return;
        setIsLoggingIn(true);
        try {
            await neteaseAccount.openLogin();
        } catch {
            showToast(t('netease.login_failed'), { type: 'warn' });
        } finally {
            setIsLoggingIn(false);
        }
    };

    const handleLogout = async () => {
        if (isLoggingOut) return;
        setIsLoggingOut(true);
        try {
            await neteaseAccount.logout();
        } catch {
            showToast(t('netease.logout_failed'), { type: 'warn' });
        } finally {
            setIsLoggingOut(false);
        }
    };

    return (
        <div className="p-netease-recommend">
            {status.loading ? (
                <StatusPlaceholder status={RequestStatus.Pending} />
            ) : (
                <div className="p-netease-recommend__header">
                    {profile && status.sessionId ? (
                        <>
                            <div className="p-netease-recommend__user">
                                <div className="p-netease-recommend__avatar">
                                    {profile.avatarUrl ? (
                                        <img
                                            src={profile.avatarUrl}
                                            alt=""
                                            referrerPolicy="no-referrer"
                                        />
                                    ) : (
                                        <User size={28} />
                                    )}
                                </div>
                                <div className="p-netease-recommend__user-info">
                                    <div className="p-netease-recommend__user-name-row">
                                        <strong className="p-netease-recommend__nickname">
                                            {profile.nickname || t('netease.default_nickname')}
                                        </strong>
                                        <span className="p-netease-recommend__status-tag">
                                            {t('netease.connected_status')}
                                        </span>
                                    </div>
                                    <span className="p-netease-recommend__user-sub">
                                        {profile.accountHint}
                                    </span>
                                </div>
                            </div>
                            <div className="p-netease-recommend__actions">
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    icon={<LogOut size={14} />}
                                    loading={isLoggingOut}
                                    onClick={() => void handleLogout()}
                                >
                                    {t('netease.logout')}
                                </Button>
                            </div>
                        </>
                    ) : (
                        <div className="p-netease-recommend__unlogged">
                            <div className="p-netease-recommend__unlogged-left">
                                <div className="p-netease-recommend__unlogged-icon">
                                    <Radio size={26} />
                                </div>
                                <div className="p-netease-recommend__unlogged-text">
                                    <h3>{t('netease.login_tip_title')}</h3>
                                    <p>
                                        {t(
                                            isLoggingIn
                                                ? 'netease.login_waiting'
                                                : status.unavailable
                                                  ? 'netease.profile_unavailable'
                                                  : 'netease.login_tip_desc',
                                        )}
                                    </p>
                                </div>
                            </div>
                            <div className="p-netease-recommend__actions">
                                {status.unavailable && !isLoggingIn && (
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        onClick={() => void refresh(true)}
                                    >
                                        {t('common.retry')}
                                    </Button>
                                )}
                                {isLoggingIn ? (
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        onClick={() =>
                                            void neteaseAccount.closeLogin().catch(() => {})
                                        }
                                    >
                                        {t('common.cancel')}
                                    </Button>
                                ) : (
                                    <Button
                                        size="md"
                                        icon={<LogIn size={16} />}
                                        disabled={isLoggingOut}
                                        onClick={() => void handleLogin()}
                                    >
                                        {t('netease.web_login')}
                                    </Button>
                                )}
                            </div>
                        </div>
                    )}
                </div>
            )}
            {profile && status.sessionId && !isLoggingOut && (
                <AccountContent key={status.sessionId} sessionId={status.sessionId} />
            )}
        </div>
    );
}

function AccountContent({ sessionId }: { sessionId: string }) {
    const { t } = useTranslation();
    const [activeTab, setActiveTab] = useState<TabKey>('radar');
    const [playlist, setPlaylist] = useState<INeteasePlaylist | null>(null);
    const tabs: TabItem[] = useMemo(
        () => [
            { key: 'radar', label: t('netease.radar'), icon: <Radio size={16} /> },
            { key: 'daily', label: t('netease.daily'), icon: <Sparkles size={16} /> },
            { key: 'playlists', label: t('netease.playlists'), icon: <ListMusic size={16} /> },
        ],
        [t],
    );

    return (
        <>
            <TabBar
                className="p-netease-recommend__tabs"
                items={tabs}
                activeKey={activeTab}
                onChange={(key) => {
                    setPlaylist(null);
                    setActiveTab(key as TabKey);
                }}
            />
            {activeTab === 'playlists' ? (
                playlist ? (
                    <PlaylistSongs
                        key={playlist.id}
                        sessionId={sessionId}
                        playlist={playlist}
                        onBack={() => setPlaylist(null)}
                    />
                ) : (
                    <AccountPlaylists sessionId={sessionId} onPick={setPlaylist} />
                )
            ) : (
                <Recommendations key={activeTab} sessionId={sessionId} tab={activeTab} />
            )}
        </>
    );
}

function AccountPlaylists({
    sessionId,
    onPick,
}: {
    sessionId: string;
    onPick: (playlist: INeteasePlaylist) => void;
}) {
    const { t } = useTranslation();
    const fetchPage = useCallback(
        (offset: number) => neteaseAccount.getUserPlaylists(sessionId, offset),
        [sessionId],
    );
    const { page, firstStatus, moreStatus, load } = usePages(fetchPage);
    const gridItems = useMemo(
        () =>
            Array.from(
                new Map<string, PlaylistGridItem>(
                    page.items.map((item) => [
                        item.id,
                        { ...item, title: item.name, platform: 'wy' },
                    ]),
                ).values(),
            ),
        [page.items],
    );

    return (
        <>
            <div className="p-netease-recommend__meta-banner">{t('netease.playlist_desc')}</div>
            <MediaGrid<PlaylistGridItem>
                data={gridItems}
                requestStatus={firstStatus}
                onRetry={() => void load(0)}
                emptyTitle={t('netease.playlist_empty')}
                onItemClick={onPick}
                getSubtitle={(item) =>
                    [
                        item.creator,
                        item.songCount == null
                            ? ''
                            : t('netease.total_count', { count: item.songCount }),
                    ]
                        .filter(Boolean)
                        .join(' · ')
                }
            />
            <PageMore nextOffset={page.nextOffset} status={moreStatus} load={load} />
        </>
    );
}

function PlaylistSongs({
    sessionId,
    playlist,
    onBack,
}: {
    sessionId: string;
    playlist: INeteasePlaylist;
    onBack: () => void;
}) {
    const { t } = useTranslation();
    const trackIdsRef = useRef<string[]>([]);
    const fetchPage = useCallback(
        async (offset: number): Promise<Page<IMusic.IMusicItem>> => {
            const detail =
                offset === 0
                    ? await neteaseAccount.getPlaylistDetail(sessionId, playlist.id)
                    : null;
            if (detail) trackIdsRef.current = detail.trackIds;
            const ids = trackIdsRef.current.slice(offset, offset + NETEASE_PLAYLIST_PAGE_SIZE);
            const items = await neteaseAccount.getPlaylistSongs(sessionId, ids);
            const next = offset + ids.length;
            return {
                items,
                nextOffset: next < trackIdsRef.current.length ? next : null,
                title: detail?.title || playlist.name,
                description: playlist.creator,
            };
        },
        [sessionId, playlist.id, playlist.name, playlist.creator],
    );

    return (
        <>
            <div className="p-netease-recommend__back">
                <Button variant="ghost" size="sm" icon={<ArrowLeft size={16} />} onClick={onBack}>
                    {t('netease.back_to_playlists')}
                </Button>
            </div>
            <SongResults fetchPage={fetchPage} title={playlist.name} />
        </>
    );
}

function Recommendations({ sessionId, tab }: { sessionId: string; tab: 'radar' | 'daily' }) {
    const { t } = useTranslation();
    const fetchPage = useCallback(async (): Promise<Page<IMusic.IMusicItem>> => {
        if (tab === 'radar') {
            const result = await neteaseAccount.getPrivateRadarSongs(sessionId);
            return {
                items: result.songs,
                nextOffset: null,
                title: result.title,
                description: result.description,
            };
        }
        return { items: await neteaseAccount.getDailyRecommendSongs(sessionId), nextOffset: null };
    }, [sessionId, tab]);

    return (
        <SongResults
            fetchPage={fetchPage}
            title={t(`netease.${tab}`)}
            description={t(tab === 'radar' ? 'netease.radar_desc' : 'netease.daily_recommend_desc')}
        />
    );
}

function SongResults({
    fetchPage,
    title,
    description,
}: {
    fetchPage: (offset: number) => Promise<Page<IMusic.IMusicItem>>;
    title: string;
    description?: string;
}) {
    const { t } = useTranslation();
    const [searchValue, setSearchValue] = useState('');
    const query = useDeferredValue(searchValue).trim().toLowerCase();
    const { page, firstStatus, moreStatus, load } = usePages(fetchPage);
    const visible = useMemo(
        () =>
            query
                ? page.items.filter((item) =>
                      [item.title, item.artist, item.album].some((field) =>
                          field?.toLowerCase().includes(query),
                      ),
                  )
                : page.items,
        [page.items, query],
    );
    const onSongMenu = useCallback(({ selectedItems }: RowInteractionDetail, e: MouseEvent) => {
        showContextMenu(
            'MusicItemMenu',
            { x: e.clientX, y: e.clientY },
            {
                musicItems: selectedItems as IMusic.IMusicItem[],
            },
        );
    }, []);

    return (
        <>
            <div className="p-netease-recommend__meta-banner">
                <div>
                    <strong className="p-netease-recommend__meta-title">
                        {page.title || title}
                    </strong>
                    <span>{page.description || description}</span>
                </div>
                {firstStatus === RequestStatus.Done && (
                    <span>
                        {t(
                            page.nextOffset == null
                                ? 'netease.total_count'
                                : 'netease.loaded_count',
                            { count: page.items.length },
                        )}
                    </span>
                )}
            </div>
            <SongToolbar
                className="p-netease-recommend__toolbar"
                searchValue={searchValue}
                searchPlaceholder={t('playlist.sheet_search_placeholder')}
                onSearchChange={setSearchValue}
                onPlayAll={() => {
                    if (visible.length) trackPlayer.playMusicWithReplaceQueue(visible);
                }}
                disabled={page.items.length === 0}
                playAllLabel={page.nextOffset == null ? undefined : t('netease.play_loaded')}
            >
                <Button
                    variant="secondary"
                    icon={<FolderPlus size={16} />}
                    disabled={visible.length === 0}
                    onClick={() => showModal('AddMusicToSheetModal', { musicItems: visible })}
                >
                    {t('playlist.add_to_sheet_menu')}
                </Button>
                <Button
                    className="always-enabled"
                    variant="secondary"
                    icon={<RotateCw size={16} />}
                    disabled={
                        firstStatus === RequestStatus.Pending ||
                        moreStatus === RequestStatus.Pending
                    }
                    onClick={() => void load(0)}
                >
                    {t('netease.refresh')}
                </Button>
            </SongToolbar>
            <SongTable
                data={visible}
                requestStatus={firstStatus}
                onRetry={() => void load(0)}
                enableSelection
                statusColumn={(item) => (
                    <>
                        <FavoriteButton musicItem={item} size="sm" />
                        <DownloadButton musicItem={item} size="sm" />
                    </>
                )}
                onRowContextMenu={onSongMenu}
            />
            <PageMore nextOffset={page.nextOffset} status={moreStatus} load={load} />
        </>
    );
}

function PageMore({
    nextOffset,
    status,
    load,
}: {
    nextOffset: number | null;
    status: RequestStatus;
    load: (offset: number) => Promise<void>;
}) {
    const { t } = useTranslation();
    if (nextOffset == null) return null;
    if (status === RequestStatus.Pending || status === RequestStatus.Error) {
        return <ListFooter status={status} onRetry={() => void load(nextOffset)} />;
    }
    return (
        <div className="p-netease-recommend__more">
            <Button variant="secondary" size="sm" onClick={() => void load(nextOffset)}>
                {t('netease.load_more')}
            </Button>
        </div>
    );
}
