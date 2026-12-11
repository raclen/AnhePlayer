import {
    useCallback,
    useDeferredValue,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
    ArrowLeft,
    FolderPlus,
    Globe,
    ListMusic,
    LogOut,
    MessageCircle,
    Music2,
    QrCode,
    RotateCw,
    Sparkles,
    User,
} from 'lucide-react';
import { RequestStatus } from '@common/constant';
import { isQqSessionChanged } from '@infra/qqAccount/common/constant';
import type { QqLoginMethod } from '@appTypes/infra/qqAccount';
import qqAccount, { useQqAccountStatus } from '@infra/qqAccount/renderer';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { TabBar, type TabItem } from '../../components/ui/TabBar';
import { SongToolbar } from '../../components/ui/SongToolbar';
import { SongTable, type RowInteractionDetail } from '../../components/business/SongTable';
import { FavoriteButton } from '../../components/business/FavoriteButton';
import { DownloadButton } from '../../components/business/DownloadButton';
import { Button } from '../../components/ui/Button';
import { Chip } from '../../components/ui/Chip';
import { ListFooter } from '../../components/ui/ListFooter';
import MediaGrid, { type IMediaGridItem } from '../../components/ui/MediaGrid';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import { showModal } from '../../components/ui/Modal/modalManager';
import { showToast } from '../../components/ui/Toast';
import './index.scss';

type QqTab = 'recommend' | 'playlists';
type PlaylistScope = 'created' | 'collected';

const LOGIN_METHODS = [
    { method: 'qq-qr', labelKey: 'qq.qq_qr_login', hintKey: 'qq.qq_qr_hint', icon: QrCode },
    {
        method: 'wechat-qr',
        labelKey: 'qq.wechat_qr_login',
        hintKey: 'qq.wechat_qr_hint',
        icon: MessageCircle,
    },
    { method: 'web', labelKey: 'qq.web_login', hintKey: 'qq.web_login_hint', icon: Globe },
] as const;

interface PlaylistGridItem extends IMediaGridItem {
    creator?: string;
    songCount?: number;
}

interface PlaylistDetail {
    playlistId: string;
    title: string;
    songs: IMusic.IMusicItem[];
    /** number = 下一页 offset；null = 已到底 */
    nextOffset: number | null;
    status: RequestStatus;
    loadMoreStatus: RequestStatus;
}

function mergePlaylists(
    previous: PlaylistGridItem[],
    incoming: PlaylistGridItem[],
): PlaylistGridItem[] {
    if (previous.length === 0) return incoming;
    const seen = new Set(previous.map((item) => item.id));
    return [...previous, ...incoming.filter((item) => !seen.has(item.id))];
}

function toPlaylistGridItem(item: {
    id: string;
    name: string;
    creator?: string;
    songCount?: number;
    artwork?: string;
}): PlaylistGridItem {
    return {
        id: item.id,
        title: item.name,
        artwork: item.artwork,
        artist: item.creator,
        creator: item.creator,
        songCount: item.songCount,
        platform: 'tx',
    };
}

export default function QqMusicPage() {
    const { t } = useTranslation();
    const { status: accountStatus, refresh } = useQqAccountStatus();
    const userId = accountStatus.profile?.userId ?? '';

    const [activeTab, setActiveTab] = useState<QqTab>('recommend');
    const [recommendSongs, setRecommendSongs] = useState<IMusic.IMusicItem[]>([]);
    const [recommendStatus, setRecommendStatus] = useState<RequestStatus>(RequestStatus.Idle);

    const [playlistScope, setPlaylistScope] = useState<PlaylistScope>('created');
    const [playlists, setPlaylists] = useState<PlaylistGridItem[]>([]);
    const [playlistStatus, setPlaylistStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [playlistNextOffset, setPlaylistNextOffset] = useState<number | null>(null);
    const [playlistLoadMoreStatus, setPlaylistLoadMoreStatus] = useState<RequestStatus>(
        RequestStatus.Done,
    );
    const [playlistDetail, setPlaylistDetail] = useState<PlaylistDetail | null>(null);

    const [searchValue, setSearchValue] = useState('');
    const deferredSearch = useDeferredValue(searchValue);
    const [loggingInMethod, setLoggingInMethod] = useState<QqLoginMethod | null>(null);
    const isLoggingIn = loggingInMethod !== null;
    const [isLoggingOut, setIsLoggingOut] = useState(false);

    // 会话代数 + 请求序号：账号切换、退出登录、切换歌单范围时都能丢弃迟到响应
    const generationRef = useRef(0);
    const currentUserIdRef = useRef('');
    const previousUserIdRef = useRef('');
    const recommendSeqRef = useRef(0);
    const playlistSeqRef = useRef(0);
    const detailSeqRef = useRef(0);
    const recommendStatusRef = useRef(recommendStatus);
    const playlistStatusRef = useRef(playlistStatus);
    const playlistLoadMoreStatusRef = useRef(playlistLoadMoreStatus);
    const playlistNextOffsetRef = useRef<number | null>(playlistNextOffset);
    const detailNextOffsetRef = useRef<number | null>(null);
    const detailLoadMoreStatusRef = useRef<RequestStatus>(RequestStatus.Done);

    currentUserIdRef.current = userId;
    recommendStatusRef.current = recommendStatus;
    playlistStatusRef.current = playlistStatus;
    playlistLoadMoreStatusRef.current = playlistLoadMoreStatus;
    playlistNextOffsetRef.current = playlistNextOffset;
    detailNextOffsetRef.current = playlistDetail?.nextOffset ?? null;
    detailLoadMoreStatusRef.current = playlistDetail?.loadMoreStatus ?? RequestStatus.Done;

    const clearLists = useCallback(() => {
        recommendSeqRef.current++;
        playlistSeqRef.current++;
        detailSeqRef.current++;
        recommendStatusRef.current = RequestStatus.Idle;
        playlistStatusRef.current = RequestStatus.Idle;
        playlistLoadMoreStatusRef.current = RequestStatus.Done;
        playlistNextOffsetRef.current = null;
        detailNextOffsetRef.current = null;
        setRecommendSongs([]);
        setRecommendStatus(RequestStatus.Idle);
        setPlaylists([]);
        setPlaylistStatus(RequestStatus.Idle);
        setPlaylistNextOffset(null);
        setPlaylistLoadMoreStatus(RequestStatus.Done);
        setPlaylistDetail(null);
        detailLoadMoreStatusRef.current = RequestStatus.Done;
        setSearchValue('');
    }, []);

    // 换号时在绘制新账号资料前清空旧歌单和推荐。
    useLayoutEffect(() => {
        if (previousUserIdRef.current === userId) return;
        previousUserIdRef.current = userId;
        generationRef.current += 1;
        clearLists();
    }, [userId, clearLists]);

    const loadRecommendations = useCallback(
        async (targetUserId: string, force = false) => {
            if (!targetUserId) return;
            if (!force && recommendStatusRef.current === RequestStatus.Pending) return;

            const seq = ++recommendSeqRef.current;
            const generation = generationRef.current;
            recommendStatusRef.current = RequestStatus.Pending;
            setRecommendStatus(RequestStatus.Pending);
            try {
                const songs = await qqAccount.getRecommendations(targetUserId);
                if (
                    seq !== recommendSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                recommendStatusRef.current = RequestStatus.Done;
                setRecommendSongs(songs);
                setRecommendStatus(RequestStatus.Done);
            } catch (error) {
                if (
                    seq !== recommendSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (isQqSessionChanged(error)) {
                    const next = await refresh(true);
                    if (!next.connected || next.profile?.userId !== targetUserId) return;
                }
                recommendStatusRef.current = RequestStatus.Error;
                setRecommendStatus(RequestStatus.Error);
            }
        },
        [refresh],
    );

    const loadPlaylists = useCallback(
        async (targetUserId: string, scope: PlaylistScope, mode: 'replace' | 'append') => {
            if (!targetUserId) return;
            if (mode === 'append' && playlistLoadMoreStatusRef.current === RequestStatus.Pending) {
                return;
            }
            const offset = mode === 'append' ? playlistNextOffsetRef.current : 0;
            if (mode === 'append' && offset == null) return;

            const seq = ++playlistSeqRef.current;
            const generation = generationRef.current;
            if (mode === 'append') {
                playlistLoadMoreStatusRef.current = RequestStatus.Pending;
                setPlaylistLoadMoreStatus(RequestStatus.Pending);
            } else {
                playlistStatusRef.current = RequestStatus.Pending;
                setPlaylistStatus(RequestStatus.Pending);
            }

            try {
                const page = await qqAccount.getPlaylists({
                    collected: scope === 'collected',
                    offset,
                    expectedUserId: targetUserId,
                });
                if (
                    seq !== playlistSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                const items = page.items.map(toPlaylistGridItem);
                if (mode === 'append') {
                    playlistLoadMoreStatusRef.current = RequestStatus.Done;
                    setPlaylists((previous) => mergePlaylists(previous, items));
                    setPlaylistLoadMoreStatus(RequestStatus.Done);
                } else {
                    playlistStatusRef.current = RequestStatus.Done;
                    playlistLoadMoreStatusRef.current = RequestStatus.Done;
                    setPlaylists(items);
                    setPlaylistStatus(RequestStatus.Done);
                    setPlaylistLoadMoreStatus(RequestStatus.Done);
                }
                setPlaylistNextOffset(page.nextOffset ?? null);
            } catch (error) {
                if (
                    seq !== playlistSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (isQqSessionChanged(error)) {
                    const next = await refresh(true);
                    if (!next.connected || next.profile?.userId !== targetUserId) return;
                }
                if (mode === 'append') {
                    playlistLoadMoreStatusRef.current = RequestStatus.Error;
                    setPlaylistLoadMoreStatus(RequestStatus.Error);
                } else {
                    playlistStatusRef.current = RequestStatus.Error;
                    setPlaylistStatus(RequestStatus.Error);
                }
            }
        },
        [refresh],
    );

    const loadPlaylistSongs = useCallback(
        async (
            target: { playlistId: string; title: string },
            targetUserId: string,
            mode: 'replace' | 'append',
        ) => {
            if (!targetUserId) return;
            if (mode === 'append' && detailLoadMoreStatusRef.current === RequestStatus.Pending) {
                return;
            }
            const offset = mode === 'append' ? detailNextOffsetRef.current : 0;
            if (mode === 'append' && offset == null) return;

            const seq = ++detailSeqRef.current;
            const generation = generationRef.current;
            if (mode === 'append') {
                detailLoadMoreStatusRef.current = RequestStatus.Pending;
            } else {
                detailLoadMoreStatusRef.current = RequestStatus.Done;
            }
            setPlaylistDetail((previous) => {
                if (!previous || previous.playlistId !== target.playlistId) return previous;
                return mode === 'append'
                    ? { ...previous, loadMoreStatus: RequestStatus.Pending }
                    : { ...previous, status: RequestStatus.Pending };
            });

            try {
                const result = await qqAccount.getPlaylistSongs({
                    playlistId: target.playlistId,
                    offset,
                    expectedUserId: targetUserId,
                });
                if (
                    seq !== detailSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (mode === 'append') detailLoadMoreStatusRef.current = RequestStatus.Done;
                setPlaylistDetail((previous) => {
                    if (!previous || previous.playlistId !== target.playlistId) return previous;
                    return {
                        ...previous,
                        title: result.title || previous.title || target.title,
                        songs:
                            mode === 'append' ? [...previous.songs, ...result.songs] : result.songs,
                        nextOffset: result.nextOffset ?? null,
                        status: RequestStatus.Done,
                        loadMoreStatus: RequestStatus.Done,
                    };
                });
            } catch (error) {
                if (
                    seq !== detailSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (isQqSessionChanged(error)) {
                    const next = await refresh(true);
                    if (!next.connected || next.profile?.userId !== targetUserId) return;
                }
                if (mode === 'append') detailLoadMoreStatusRef.current = RequestStatus.Error;
                setPlaylistDetail((previous) => {
                    if (!previous || previous.playlistId !== target.playlistId) return previous;
                    return mode === 'append'
                        ? { ...previous, loadMoreStatus: RequestStatus.Error }
                        : { ...previous, status: RequestStatus.Error };
                });
            }
        },
        [refresh],
    );

    // 已登录且当前 Tab 尚未加载时拉取；错误态留给用户手动重试
    useEffect(() => {
        if (!userId || activeTab !== 'recommend') return;
        if (recommendStatus === RequestStatus.Idle) void loadRecommendations(userId);
    }, [userId, activeTab, recommendStatus, loadRecommendations]);

    useEffect(() => {
        if (!userId || activeTab !== 'playlists' || playlistDetail) return;
        if (playlistStatus === RequestStatus.Idle) {
            void loadPlaylists(userId, playlistScope, 'replace');
        }
    }, [userId, activeTab, playlistScope, playlistDetail, playlistStatus, loadPlaylists]);

    const handleLogin = useCallback(
        async (method: QqLoginMethod) => {
            if (isLoggingIn) return;
            setLoggingInMethod(method);
            try {
                const result = await qqAccount.openLogin(method);
                if (result === 'connected') await refresh(true);
            } catch {
                showToast(t('qq.login_failed'), { type: 'warn' });
            } finally {
                setLoggingInMethod(null);
            }
        },
        [isLoggingIn, refresh, t],
    );

    const handleLogout = useCallback(async () => {
        if (isLoggingOut) return;
        setIsLoggingOut(true);
        try {
            await qqAccount.logout();
            clearLists();
        } catch {
            showToast(t('qq.logout_failed'), { type: 'warn' });
        } finally {
            setIsLoggingOut(false);
        }
    }, [isLoggingOut, clearLists, t]);

    const handleRefresh = useCallback(async () => {
        const next = await refresh(true);
        const targetUserId = next.profile?.userId;
        if (!next.connected || !targetUserId) {
            showToast(t('qq.session_expired'), { type: 'warn' });
            return;
        }
        // 换号后的首屏由状态变化触发，不再用前一账号打开的歌单 ID。
        if (targetUserId !== userId) return;

        if (activeTab === 'recommend') {
            void loadRecommendations(targetUserId, true);
            return;
        }
        if (playlistDetail) {
            void loadPlaylistSongs(
                { playlistId: playlistDetail.playlistId, title: playlistDetail.title },
                targetUserId,
                'replace',
            );
            return;
        }
        void loadPlaylists(targetUserId, playlistScope, 'replace');
    }, [
        refresh,
        userId,
        activeTab,
        playlistDetail,
        playlistScope,
        loadRecommendations,
        loadPlaylistSongs,
        loadPlaylists,
        t,
    ]);

    const handleTabChange = useCallback((key: string) => {
        setActiveTab(key as QqTab);
        setSearchValue('');
        setPlaylistDetail(null);
        detailSeqRef.current++;
    }, []);

    const handleScopeChange = useCallback(
        (scope: PlaylistScope) => {
            if (scope === playlistScope) return;
            playlistSeqRef.current++;
            setPlaylistScope(scope);
            setPlaylists([]);
            setPlaylistStatus(RequestStatus.Idle);
            setPlaylistNextOffset(null);
            setPlaylistLoadMoreStatus(RequestStatus.Done);
            setPlaylistDetail(null);
            setSearchValue('');
        },
        [playlistScope],
    );

    const openPlaylist = useCallback(
        (item: PlaylistGridItem) => {
            detailSeqRef.current++;
            setPlaylistDetail({
                playlistId: item.id,
                title: item.title,
                songs: [],
                nextOffset: 0,
                status: RequestStatus.Pending,
                loadMoreStatus: RequestStatus.Done,
            });
            detailLoadMoreStatusRef.current = RequestStatus.Done;
            setSearchValue('');
            if (userId) {
                void loadPlaylistSongs(
                    { playlistId: item.id, title: item.title },
                    userId,
                    'replace',
                );
            }
        },
        [userId, loadPlaylistSongs],
    );

    const closeDetail = useCallback(() => {
        detailSeqRef.current++;
        detailLoadMoreStatusRef.current = RequestStatus.Done;
        setPlaylistDetail(null);
        setSearchValue('');
    }, []);

    const tabItems: TabItem[] = useMemo(
        () => [
            {
                key: 'recommend',
                label: t('qq.guess_you_like'),
                icon: <Sparkles size={16} />,
            },
            {
                key: 'playlists',
                label: t('qq.my_playlists'),
                icon: <ListMusic size={16} />,
            },
        ],
        [t],
    );

    const currentSongs = playlistDetail
        ? playlistDetail.songs
        : activeTab === 'recommend'
          ? recommendSongs
          : [];

    const filteredSongs = useMemo(() => {
        const keyword = deferredSearch.trim().toLowerCase();
        if (!keyword) return currentSongs;
        return currentSongs.filter(
            (item) =>
                item.title.toLowerCase().includes(keyword) ||
                (item.artist ?? '').toLowerCase().includes(keyword) ||
                (item.album ?? '').toLowerCase().includes(keyword),
        );
    }, [currentSongs, deferredSearch]);

    const handlePlayAll = useCallback(() => {
        if (filteredSongs.length === 0) return;
        trackPlayer.playMusicWithReplaceQueue(filteredSongs);
    }, [filteredSongs]);

    const handleAddToSheet = useCallback(() => {
        if (filteredSongs.length === 0) return;
        showModal('AddMusicToSheetModal', { musicItems: filteredSongs });
    }, [filteredSongs]);

    const handleRowContextMenu = useCallback(
        ({ selectedItems }: RowInteractionDetail, e: MouseEvent) => {
            showContextMenu(
                'MusicItemMenu',
                { x: e.clientX, y: e.clientY },
                {
                    musicItems: selectedItems as IMusic.IMusicItem[],
                },
            );
        },
        [],
    );

    const detailSongsEmpty =
        playlistDetail?.status === RequestStatus.Pending && playlistDetail.songs.length === 0;
    const detailSongsError =
        playlistDetail?.status === RequestStatus.Error && playlistDetail?.songs.length === 0;

    const playlistSubtitle = useCallback(
        (item: PlaylistGridItem) => {
            const creator = item.creator || t('qq.unknown_creator');
            return item.songCount != null
                ? `${creator} · ${t('qq.song_count', { count: item.songCount })}`
                : creator;
        },
        [t],
    );

    return (
        <div className="p-qq-music">
            <div className="p-qq-music__header">
                {accountStatus.connected && accountStatus.profile ? (
                    <>
                        <div className="p-qq-music__user">
                            <div className="p-qq-music__avatar">
                                {accountStatus.profile.avatarUrl ? (
                                    <img
                                        src={accountStatus.profile.avatarUrl}
                                        alt={
                                            accountStatus.profile.nickname ||
                                            t('qq.default_nickname')
                                        }
                                    />
                                ) : (
                                    <User size={28} />
                                )}
                            </div>
                            <div className="p-qq-music__user-info">
                                <div className="p-qq-music__user-name-row">
                                    <span className="p-qq-music__nickname">
                                        {accountStatus.profile.nickname || t('qq.default_nickname')}
                                    </span>
                                    <span className="p-qq-music__status-tag">
                                        {t('qq.connected_status')}
                                    </span>
                                </div>
                                <div className="p-qq-music__user-sub">
                                    <span>{t('qq.account_hint')}</span>
                                </div>
                            </div>
                        </div>
                        <div className="p-qq-music__actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<RotateCw size={14} />}
                                onClick={() => void handleRefresh()}
                            >
                                {t('qq.refresh')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<LogOut size={14} />}
                                loading={isLoggingOut}
                                onClick={() => void handleLogout()}
                            >
                                {t('qq.logout')}
                            </Button>
                        </div>
                    </>
                ) : (
                    <div className="p-qq-music__unlogged">
                        <div className="p-qq-music__unlogged-left">
                            <div className="p-qq-music__unlogged-icon">
                                <Music2 size={26} />
                            </div>
                            <div className="p-qq-music__unlogged-text">
                                <h3>{t('qq.login_tip_title')}</h3>
                                <p>{t('qq.login_tip_desc')}</p>
                            </div>
                        </div>
                        <div className="p-qq-music__login-actions">
                            {LOGIN_METHODS.map(({ method, labelKey, hintKey, icon: Icon }) => (
                                <Button
                                    key={method}
                                    variant={method === 'qq-qr' ? 'primary' : 'secondary'}
                                    size="md"
                                    icon={<Icon size={16} />}
                                    title={t(hintKey)}
                                    loading={loggingInMethod === method}
                                    disabled={isLoggingIn}
                                    onClick={() => void handleLogin(method)}
                                >
                                    {t(labelKey)}
                                </Button>
                            ))}
                        </div>
                    </div>
                )}
            </div>

            {!isLoggingOut && !accountStatus.connected ? (
                <div className="p-qq-music__empty-card">
                    <Music2 size={48} strokeWidth={1.5} color="var(--color-text-secondary)" />
                    <p>{t('qq.empty_guide')}</p>
                    <p>{t('qq.login_manual_hint')}</p>
                </div>
            ) : (
                !isLoggingOut && (
                    <>
                        <div className="p-qq-music__tabs">
                            <TabBar
                                items={tabItems}
                                activeKey={activeTab}
                                onChange={handleTabChange}
                            />
                        </div>

                        {activeTab === 'recommend' ? (
                            <>
                                <div className="p-qq-music__meta-banner">
                                    <div>
                                        <span className="p-qq-music__meta-title">
                                            {t('qq.guess_you_like')}
                                        </span>
                                        <span>{t('qq.guess_desc')}</span>
                                    </div>
                                    <span>
                                        {t('qq.total_count', { count: recommendSongs.length })}
                                    </span>
                                </div>

                                <div className="p-qq-music__toolbar">
                                    <SongToolbar
                                        searchPlaceholder={t('playlist.sheet_search_placeholder')}
                                        searchValue={searchValue}
                                        onSearchChange={setSearchValue}
                                        onPlayAll={handlePlayAll}
                                        disabled={recommendSongs.length === 0}
                                    >
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<FolderPlus size={16} />}
                                            onClick={handleAddToSheet}
                                            disabled={recommendSongs.length === 0}
                                        >
                                            {t('playlist.add_to_sheet_menu')}
                                        </Button>
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<RotateCw size={16} />}
                                            onClick={() => void handleRefresh()}
                                        >
                                            {t('common.retry')}
                                        </Button>
                                    </SongToolbar>
                                </div>

                                {recommendStatus === RequestStatus.Pending &&
                                recommendSongs.length === 0 ? (
                                    <StatusPlaceholder status={RequestStatus.Pending} />
                                ) : recommendStatus === RequestStatus.Error &&
                                  recommendSongs.length === 0 ? (
                                    <StatusPlaceholder
                                        status={RequestStatus.Error}
                                        onRetry={() => void handleRefresh()}
                                    />
                                ) : (
                                    <SongTable
                                        data={filteredSongs}
                                        requestStatus={RequestStatus.Done}
                                        enableSelection
                                        statusColumn={(item) => (
                                            <>
                                                <FavoriteButton musicItem={item} size="sm" />
                                                <DownloadButton musicItem={item} size="sm" />
                                            </>
                                        )}
                                        onRowContextMenu={handleRowContextMenu}
                                    />
                                )}
                            </>
                        ) : playlistDetail ? (
                            <>
                                <div className="p-qq-music__detail-header">
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        icon={<ArrowLeft size={16} />}
                                        onClick={closeDetail}
                                    >
                                        {t('qq.back_to_playlists')}
                                    </Button>
                                    <div className="p-qq-music__detail-title">
                                        <span>{playlistDetail.title}</span>
                                        <span className="p-qq-music__detail-count">
                                            {t(
                                                playlistDetail.nextOffset == null
                                                    ? 'qq.total_count'
                                                    : 'netease.loaded_count',
                                                {
                                                    count: playlistDetail.songs.length,
                                                },
                                            )}
                                        </span>
                                    </div>
                                </div>

                                <div className="p-qq-music__toolbar">
                                    <SongToolbar
                                        searchPlaceholder={t('playlist.sheet_search_placeholder')}
                                        searchValue={searchValue}
                                        onSearchChange={setSearchValue}
                                        onPlayAll={handlePlayAll}
                                        playAllLabel={
                                            playlistDetail.nextOffset == null
                                                ? undefined
                                                : t('netease.play_loaded')
                                        }
                                        disabled={playlistDetail.songs.length === 0}
                                    >
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<FolderPlus size={16} />}
                                            onClick={handleAddToSheet}
                                            disabled={playlistDetail.songs.length === 0}
                                        >
                                            {t('playlist.add_to_sheet_menu')}
                                        </Button>
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<RotateCw size={16} />}
                                            onClick={() => void handleRefresh()}
                                        >
                                            {t('common.retry')}
                                        </Button>
                                    </SongToolbar>
                                </div>

                                {detailSongsEmpty ? (
                                    <StatusPlaceholder status={RequestStatus.Pending} />
                                ) : detailSongsError ? (
                                    <StatusPlaceholder
                                        status={RequestStatus.Error}
                                        onRetry={() => void handleRefresh()}
                                    />
                                ) : (
                                    <SongTable
                                        data={filteredSongs}
                                        requestStatus={RequestStatus.Done}
                                        enableSelection
                                        statusColumn={(item) => (
                                            <>
                                                <FavoriteButton musicItem={item} size="sm" />
                                                <DownloadButton musicItem={item} size="sm" />
                                            </>
                                        )}
                                        onRowContextMenu={handleRowContextMenu}
                                    />
                                )}
                                {playlistDetail.status === RequestStatus.Done &&
                                    playlistDetail.nextOffset != null && (
                                        <PageMore
                                            status={playlistDetail.loadMoreStatus}
                                            load={() =>
                                                void loadPlaylistSongs(
                                                    playlistDetail,
                                                    userId,
                                                    'append',
                                                )
                                            }
                                        />
                                    )}
                            </>
                        ) : (
                            <>
                                <div className="p-qq-music__scope-row">
                                    <div className="p-qq-music__scope-chips">
                                        <Chip
                                            label={t('qq.created_playlists')}
                                            active={playlistScope === 'created'}
                                            onClick={() => handleScopeChange('created')}
                                        />
                                        <Chip
                                            label={t('qq.collected_playlists')}
                                            active={playlistScope === 'collected'}
                                            onClick={() => handleScopeChange('collected')}
                                        />
                                    </div>
                                    <div className="p-qq-music__scope-actions">
                                        <span>
                                            {t('qq.playlist_count', { count: playlists.length })}
                                        </span>
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            icon={<RotateCw size={14} />}
                                            onClick={() => void handleRefresh()}
                                        >
                                            {t('common.retry')}
                                        </Button>
                                    </div>
                                </div>

                                <MediaGrid
                                    data={playlists}
                                    requestStatus={playlistStatus}
                                    onRetry={() =>
                                        void loadPlaylists(userId, playlistScope, 'replace')
                                    }
                                    onItemClick={openPlaylist}
                                    getSubtitle={playlistSubtitle}
                                    emptyTitle={t('qq.no_playlists')}
                                    emptyIcon={ListMusic}
                                    placeholderIcon={<ListMusic size={28} />}
                                />
                                {playlistStatus === RequestStatus.Done &&
                                    playlistNextOffset != null && (
                                        <PageMore
                                            status={playlistLoadMoreStatus}
                                            load={() =>
                                                void loadPlaylists(userId, playlistScope, 'append')
                                            }
                                        />
                                    )}
                            </>
                        )}
                    </>
                )
            )}
        </div>
    );
}

function PageMore({ status, load }: { status: RequestStatus; load: () => void }) {
    const { t } = useTranslation();
    if (status === RequestStatus.Pending || status === RequestStatus.Error) {
        return <ListFooter status={status} onRetry={load} />;
    }
    return (
        <div className="p-qq-music__more">
            <Button variant="secondary" size="sm" onClick={load}>
                {t('netease.load_more')}
            </Button>
        </div>
    );
}
