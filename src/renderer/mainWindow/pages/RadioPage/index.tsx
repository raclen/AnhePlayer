import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router';
import {
    AlertTriangle,
    ArrowLeft,
    Bookmark,
    ChevronLeft,
    ChevronRight,
    Globe2,
    History,
    Lock,
    Maximize2,
    Minimize2,
    Minus,
    Pause,
    Play,
    Radio,
    RefreshCw,
    Search,
    SkipBack,
    SkipForward,
    Sparkles,
    Square,
    Trash2,
    Unlock,
    Volume1,
    Volume2,
    VolumeX,
    X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RequestStatus } from '@common/constant';
import { compositeKey } from '@common/mediaKey';
import {
    DOMESTIC_RADIO_PLATFORM,
    RADIO_BITRATE_FILTERS,
    RADIO_BROWSER_PLATFORM,
    RADIO_BROWSER_WEBSITE,
    normalizeRadioMode,
    type IRadioStation,
} from '@common/radioBrowser';
import { normalizeDomesticRegion } from '@infra/radio/domesticCatalog';
import type { IRadioStationFilters } from '@infra/radioBrowser/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import appConfig from '@infra/appConfig/renderer';
import musicSheet, { useRadioFavorites, useRadioIsFavorite } from '@infra/musicSheet/renderer';
import { useCurrentThemePack } from '@infra/themepack/renderer';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { RoutePaths } from '../../routes';
import { A } from '../../components/ui/A';
import RadioScene, { type IRadioSceneHandle } from './components/RadioScene';
import {
    radioAudioPlayer,
    useRadioCurrentStation,
    useRadioPlaybackState,
    useRadioVolume,
} from './services/radioAudioPlayer';
import {
    useRadioHistory,
    removeFromRadioHistory,
    clearRadioHistory,
} from './services/radioHistory';
import {
    buildRadioSceneNodes,
    RADIO_GENRE_FAMILIES,
    type RadioGenreFamily,
    type RadioSceneLayout,
} from './data/sceneLayout';
import {
    useDomesticRadioSearch,
    useInternationalRadioSearch,
    useRadioExplorer,
} from './useRadioExplorer';
import { formatCountryName, formatLanguageName } from './utils/geoLanguageMap';
import './index.scss';

const GENRE_FILTERS: Array<RadioGenreFamily | '全部'> = ['全部', ...RADIO_GENRE_FAMILIES];
const INTERNATIONAL_GENRE_TAGS: Record<RadioGenreFamily, string> = {
    综合: 'mixed',
    流行: 'pop',
    新闻谈话: 'news',
    摇滚: 'rock',
    电子: 'electronic',
    地方与世界: 'world',
    宗教: 'religious',
    古典: 'classical',
    爵士蓝调: 'jazz',
    乡村民谣: 'country',
    嘻哈: 'hip hop',
};

type TuningState = 'idle' | 'interacting' | 'settling' | 'locked' | 'buffering' | 'error';

const cacheTimeFormat = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
});
const GLOBE_STATION_LIMIT = 220;

function stationKey(station: Pick<IRadioStation, 'platform' | 'id'>): string {
    return compositeKey(station.platform, String(station.id));
}

function stationRegion(station: IRadioStation) {
    const { country, countryCode } = station.radioBrowser;
    return station.platform === DOMESTIC_RADIO_PLATFORM
        ? country
        : formatCountryName(countryCode, country);
}

export default function RadioPage() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const radioStation = useRadioCurrentStation();
    const radioState = useRadioPlaybackState();
    const currentTheme = useCurrentThemePack();
    const favorites = useRadioFavorites();
    const volume = useRadioVolume();
    const prevVolumeRef = useRef(1);
    const sceneRef = useRef<IRadioSceneHandle>(null);
    const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const tuneGenerationRef = useRef(0);
    const lastTuneAtRef = useRef(0);

    const [layout, setLayout] = useState<RadioSceneLayout>('globe');
    const [modeConfig] = useConfigValue('radio.mode');
    const mode = normalizeRadioMode(modeConfig);
    const [domesticRegionConfig] = useConfigValue('radio.domesticRegion');
    const domesticRegion = normalizeDomesticRegion(domesticRegionConfig);
    const [configBitrate] = useConfigValue('radio.bitrate');
    const [configCountryCode] = useConfigValue('radio.internationalCountryCode');
    const [configLanguage] = useConfigValue('radio.internationalLanguage');
    const [activeGenre, setActiveGenre] = useState<RadioGenreFamily | '全部'>('全部');

    const filters = useMemo<IRadioStationFilters>(() => {
        const bitrateTarget =
            RADIO_BITRATE_FILTERS.find((item) => item.key === (configBitrate || 'all')) ??
            RADIO_BITRATE_FILTERS[0];
        return {
            countryCode: configCountryCode || undefined,
            language: configLanguage || undefined,
            bitrateMin: bitrateTarget.min,
            bitrateMax: bitrateTarget.max,
        };
    }, [configBitrate, configCountryCode, configLanguage]);
    const selectedInternationalTag =
        mode === 'international' && activeGenre !== '全部'
            ? INTERNATIONAL_GENRE_TAGS[activeGenre]
            : undefined;
    const exploreFilters = useMemo(
        () => ({ ...filters, tag: selectedInternationalTag }),
        [filters, selectedInternationalTag],
    );

    const [selectedKey, setSelectedKey] = useState<string | null>(null);
    const [hoveredKey, setHoveredKey] = useState<string | null>(null);
    const [injectedStation, setInjectedStation] = useState<IRadioStation | null>(null);
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [favoritesOpen, setFavoritesOpen] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const historyList = useRadioHistory();
    const [locked, setLocked] = useState(false);
    const [tuningState, setTuningState] = useState<TuningState>('idle');
    const [webglLost, setWebglLost] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);
    const [tuningOverlay, setTuningOverlay] = useState<{
        genre: string;
        stationName: string;
        freq: string;
    } | null>(null);

    const directory = useRadioExplorer(mode, exploreFilters, domesticRegion);
    const { stations, status, cachedAt, hasDirectory, canRefresh, refresh } = directory;
    const domesticSearch = useDomesticRadioSearch(
        searchQuery,
        searchOpen && mode === 'domestic',
        domesticRegion,
        directory,
    );
    const internationalSearch = useInternationalRadioSearch(
        searchQuery,
        searchOpen && mode === 'international',
        filters,
    );
    const {
        results: searchResults,
        status: searchStatus,
        loadingMore: loadingMoreSearch,
        cachedAt: searchCachedAt,
        hasDirectory: hasSearchDirectory,
        canLoadMore: canLoadMoreSearch,
        refresh: refreshSearch,
        retry: retrySearch,
        loadMore: loadMoreSearch,
    } = mode === 'domestic' ? domesticSearch : internationalSearch;
    const searching = searchOpen && !!searchQuery.trim();
    const showDirectoryStatus =
        cachedAt !== undefined || (hasDirectory && status !== RequestStatus.Done);
    const directoryCacheHint =
        cachedAt !== undefined
            ? t('radio.cached_channels_at', { time: cacheTimeFormat.format(cachedAt) })
            : undefined;
    const searchCacheHint =
        searchCachedAt !== undefined
            ? t('radio.cached_channels_at', { time: cacheTimeFormat.format(searchCachedAt) })
            : undefined;
    const searchNotice =
        searchStatus === RequestStatus.Error
            ? t(hasSearchDirectory ? 'radio.directory_retained_hint' : 'status.load_error')
            : searchStatus === RequestStatus.Pending && !loadingMoreSearch
              ? hasSearchDirectory
                  ? t('radio.refreshing_directory')
                  : `${t('common.loading')}…`
              : searchCacheHint;

    const allNodes = useMemo(() => buildRadioSceneNodes(stations), [stations]);
    const injectedNode = useMemo(
        () => injectedStation && buildRadioSceneNodes([injectedStation])[0],
        [injectedStation],
    );
    const nodes = useMemo(() => {
        const selected = (
            mode !== 'domestic' || activeGenre === '全部'
                ? allNodes
                : allNodes.filter((node) => node.genreFamily === activeGenre)
        ).slice(0, GLOBE_STATION_LIMIT);
        if (!injectedNode || selected.some((node) => node.key === injectedNode.key))
            return selected;
        return [...selected.slice(0, GLOBE_STATION_LIMIT - 1), injectedNode];
    }, [activeGenre, allNodes, injectedNode, mode]);
    const nodeByKey = useMemo(() => new Map(nodes.map((node) => [node.key, node])), [nodes]);
    const genreCounts = useMemo(() => {
        const counts = new Map<RadioGenreFamily, number>();
        for (const node of allNodes)
            counts.set(node.genreFamily, (counts.get(node.genreFamily) ?? 0) + 1);
        return counts;
    }, [allNodes]);

    const chipsRef = useRef<HTMLDivElement>(null);
    const [canScrollLeft, setCanScrollLeft] = useState(false);
    const [canScrollRight, setCanScrollRight] = useState(false);

    const checkScrollBounds = useCallback(() => {
        const el = chipsRef.current;
        if (!el) return;
        const { scrollLeft, scrollWidth, clientWidth } = el;
        setCanScrollLeft(scrollLeft > 2);
        setCanScrollRight(scrollLeft + clientWidth < scrollWidth - 2);
    }, []);

    const handleScrollChips = useCallback((direction: 'left' | 'right') => {
        const el = chipsRef.current;
        if (!el) return;
        const scrollAmount = Math.max(160, Math.floor(el.clientWidth * 0.6));
        el.scrollBy({
            left: direction === 'left' ? -scrollAmount : scrollAmount,
            behavior: 'smooth',
        });
    }, []);

    useEffect(() => {
        const el = chipsRef.current;
        if (!el) return;

        const handleWheel = (event: WheelEvent) => {
            if (event.deltaY !== 0 && el.scrollWidth > el.clientWidth) {
                event.preventDefault();
                el.scrollLeft += event.deltaY;
                checkScrollBounds();
            }
        };

        el.addEventListener('wheel', handleWheel, { passive: false });
        window.addEventListener('resize', checkScrollBounds);
        checkScrollBounds();
        const timer = setTimeout(checkScrollBounds, 300);

        return () => {
            el.removeEventListener('wheel', handleWheel);
            window.removeEventListener('resize', checkScrollBounds);
            clearTimeout(timer);
        };
    }, [checkScrollBounds]);

    useEffect(() => {
        checkScrollBounds();
    }, [nodes.length, checkScrollBounds]);
    const playingKey = radioStation
        ? compositeKey(radioStation.platform, String(radioStation.id))
        : null;
    const selectedStation = selectedKey
        ? (nodeByKey.get(selectedKey)?.station ??
          (selectedKey === playingKey ? radioStation : null))
        : null;
    const hoveredStation = hoveredKey ? (nodeByKey.get(hoveredKey)?.station ?? null) : null;
    const selectedFavorite = useRadioIsFavorite(
        selectedStation ?? { platform: RADIO_BROWSER_PLATFORM, id: '' },
    );
    const isPlaying = radioState === 'playing';

    const VolumeIcon = volume === 0 ? VolumeX : volume < 0.4 ? Volume1 : Volume2;

    const handleExit = useCallback(() => {
        radioAudioPlayer.stop();
        if (typeof navigation !== 'undefined' && (navigation as any).canGoBack) {
            window.history.back();
        } else if (window.history.state && window.history.state.idx > 0) {
            navigate(-1);
        } else {
            navigate(`/${RoutePaths.RecommendSheets}`);
        }
    }, [navigate]);

    // 退出电台页面时停止播放并释放音频资源
    useEffect(() => {
        return () => {
            radioAudioPlayer.stop();
        };
    }, []);

    const handleMinimize = useCallback(() => {
        systemUtil.minimizeWindow();
    }, []);

    const handleMaximize = useCallback(() => {
        systemUtil.toggleMaximize();
    }, []);

    const handleClose = useCallback(() => {
        if (appConfig.getConfigByKey('normal.closeBehavior') === 'exit_app') {
            systemUtil.exitApp();
        } else {
            systemUtil.minimizeWindow(true);
        }
    }, []);

    const toggleFullscreen = useCallback(async () => {
        try {
            if (!document.fullscreenElement) {
                await document.documentElement.requestFullscreen?.();
            } else {
                await document.exitFullscreen?.();
            }
        } catch {
            // ignore if unsupported
        }
    }, []);

    const toggleMute = useCallback(() => {
        if (volume === 0) {
            radioAudioPlayer.setVolume(prevVolumeRef.current || 1);
        } else {
            prevVolumeRef.current = volume;
            radioAudioPlayer.setVolume(0);
        }
    }, [volume]);

    useEffect(() => {
        const handler = () => {
            setIsFullscreen(!!document.fullscreenElement);
        };
        document.addEventListener('fullscreenchange', handler);
        return () => document.removeEventListener('fullscreenchange', handler);
    }, []);

    useEffect(() => {
        if (selectedKey && (nodeByKey.has(selectedKey) || selectedKey === playingKey)) return;
        if (playingKey) {
            setSelectedKey(playingKey);
            return;
        }
        const first = nodes[0];
        setSelectedKey(first?.key ?? null);
        if (first && mode === 'domestic') sceneRef.current?.focusNode(first.key, false);
    }, [mode, nodeByKey, nodes, playingKey, selectedKey]);

    useEffect(() => {
        sceneRef.current?.updateTheme();
    }, [currentTheme]);

    useEffect(() => {
        return () => {
            if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
            tuneGenerationRef.current++;
        };
    }, []);

    useEffect(() => {
        if (!locked && !searchOpen && !favoritesOpen && !historyOpen) return;
        if (settleTimerRef.current) {
            clearTimeout(settleTimerRef.current);
            settleTimerRef.current = null;
        }
        setTuningState(locked ? 'locked' : 'idle');
    }, [favoritesOpen, historyOpen, locked, searchOpen]);

    useEffect(() => {
        if (settleTimerRef.current) {
            clearTimeout(settleTimerRef.current);
            settleTimerRef.current = null;
        }
        setTuningState(locked ? 'locked' : 'idle');
    }, [filters, locked]);

    useEffect(() => {
        if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
        tuneGenerationRef.current++;
        setActiveGenre('全部');
        setSelectedKey(null);
        setHoveredKey(null);
        setInjectedStation(null);
        setTuningOverlay(null);
        setTuningState((state) => (state === 'locked' ? 'locked' : 'idle'));
        sceneRef.current?.highlightGenreFamily(null);
    }, [mode, domesticRegion]);

    const tuneStation = useCallback(
        async (station: IRadioStation, automatic = false) => {
            const key = stationKey(station);
            if (
                automatic &&
                playingKey === key &&
                radioState !== 'idle' &&
                radioState !== 'error'
            ) {
                setTuningState(locked ? 'locked' : 'idle');
                return;
            }
            if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
            const generation = ++tuneGenerationRef.current;
            setTuningState('buffering');
            try {
                await radioAudioPlayer.play(station);
                if (generation !== tuneGenerationRef.current) return;
                lastTuneAtRef.current = Date.now();
                setTuningState(locked ? 'locked' : 'idle');
            } catch {
                if (generation === tuneGenerationRef.current) setTuningState('error');
            } finally {
                if (generation === tuneGenerationRef.current) setTuningOverlay(null);
            }
        },
        [locked, playingKey, radioState],
    );

    const focusStation = useCallback(
        (station: IRadioStation) => {
            const key = stationKey(station);
            if (!nodeByKey.has(key)) setInjectedStation(station);
            setSelectedKey(key);
            requestAnimationFrame(() => sceneRef.current?.focusNode(key));
        },
        [nodeByKey],
    );

    const handleInteractionStart = useCallback(() => {
        if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
        setTuningState(locked ? 'locked' : 'interacting');
    }, [locked]);

    const handleInteractionEnd = useCallback(
        (centerKey: string | null) => {
            if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
            if (!centerKey || locked || searchOpen || favoritesOpen || historyOpen) {
                setTuningState(locked ? 'locked' : 'idle');
                return;
            }
            setSelectedKey(centerKey);
            setTuningState('settling');
            const scheduledKey = centerKey;
            settleTimerRef.current = setTimeout(() => {
                const finalKey = sceneRef.current?.getCenterKey() ?? scheduledKey;
                const station = nodeByKey.get(finalKey)?.station;
                if (!station || locked || document.hidden) return;
                setSelectedKey(finalKey);
                const remaining = 1200 - (Date.now() - lastTuneAtRef.current);
                if (remaining > 0) {
                    settleTimerRef.current = setTimeout(
                        () => tuneStation(station, true),
                        remaining,
                    );
                } else {
                    tuneStation(station, true);
                }
            }, 700);
        },
        [favoritesOpen, historyOpen, locked, nodeByKey, searchOpen, tuneStation],
    );

    const handlePlayClick = useCallback(() => {
        if (!selectedStation) return;
        const key = stationKey(selectedStation);
        if (key === playingKey && radioState !== 'error') {
            radioAudioPlayer.togglePlayPause();
        } else {
            void tuneStation(selectedStation);
        }
    }, [playingKey, radioState, selectedStation, tuneStation]);

    const moveSelection = useCallback(
        (direction: -1 | 1, play = false) => {
            if (nodes.length === 0) return;
            const currentIndex = Math.max(
                0,
                nodes.findIndex((node) => node.key === selectedKey),
            );
            const nextNode = nodes[(currentIndex + direction + nodes.length) % nodes.length];
            setSelectedKey(nextNode.key);
            sceneRef.current?.focusNode(nextNode.key);
            if (play) tuneStation(nextNode.station);
        },
        [nodes, selectedKey, tuneStation],
    );

    const toggleFavorite = useCallback(() => {
        if (!selectedStation) return;
        if (selectedFavorite) musicSheet.removeRadioFavorite(selectedStation);
        else musicSheet.addRadioFavorite(selectedStation);
    }, [selectedFavorite, selectedStation]);

    const chooseExternalStation = useCallback(
        (station: IRadioStation) => {
            focusStation(station);
            tuneStation(station);
            setSearchOpen(false);
            setFavoritesOpen(false);
            setHistoryOpen(false);
            setSearchQuery('');
        },
        [focusStation, tuneStation],
    );

    const handleGenreChipClick = useCallback(
        (genre: RadioGenreFamily | '全部') => {
            setActiveGenre(genre);
            setInjectedStation(null);
            if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
            setTuningOverlay(null);

            if (genre === '全部') {
                sceneRef.current?.highlightGenreFamily(null);
                return;
            }
            const family = genre;

            // 1. 自动切换至流派星云视图以呈现星云联动
            if (layout !== 'genres') {
                setLayout('genres');
            }

            // 2. 镜头平滑飞行聚焦并高亮该流派簇
            sceneRef.current?.focusGenreFamily(family, true);
            sceneRef.current?.highlightGenreFamily(family);

            // 国际流派需搜索整个目录，不能用首屏 100 台判定该流派没有电台。
            if (mode === 'international') return;

            // 3. 从该流派星云粒子或候选池中随机挑选一个电台
            const matchedNodes = allNodes.filter((node) => node.genreFamily === family);
            if (!matchedNodes.length || locked) return;
            const chosenNode =
                matchedNodes[
                    Math.floor(
                        Math.random() * Math.min(matchedNodes.length, GLOBE_STATION_LIMIT - 1),
                    )
                ];
            const chosenStation = chosenNode.station;
            const chosenKey = chosenNode.key;

            // 4. 定位选中该电台
            setSelectedKey(chosenKey);
            sceneRef.current?.focusNode(chosenKey, true);

            // 调频动画与实际连接并行，不额外延迟取流。
            setTuningOverlay({
                genre: family,
                stationName: chosenStation.title,
                freq: (87.5 + Math.random() * 20.5).toFixed(1),
            });

            void tuneStation(chosenStation);
        },
        [allNodes, layout, locked, mode, tuneStation],
    );

    useEffect(() => {
        const handleKeyDown = (event: globalThis.KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (
                target?.closest(
                    'input, textarea, select, button, a, [role="button"], [contenteditable="true"]',
                ) ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey
            ) {
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                if (searchOpen) {
                    setSearchOpen(false);
                    return;
                }
                if (favoritesOpen) {
                    setFavoritesOpen(false);
                    return;
                }
                if (historyOpen) {
                    setHistoryOpen(false);
                    return;
                }
                handleExit();
                return;
            }
            if (event.key === '/') {
                event.preventDefault();
                setSearchOpen(true);
            } else if (event.key.toLowerCase() === 'g') {
                setLayout((current) => (current === 'globe' ? 'genres' : 'globe'));
            } else if (event.key.toLowerCase() === 'f') {
                toggleFavorite();
            } else if (event.key.toLowerCase() === 'l') {
                setLocked((current) => !current);
            } else if (event.key === ' ') {
                event.preventDefault();
                handlePlayClick();
            } else if (event.key === 'ArrowLeft') {
                moveSelection(-1, true);
            } else if (event.key === 'ArrowRight') {
                moveSelection(1, true);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        favoritesOpen,
        historyOpen,
        handleExit,
        handlePlayClick,
        moveSelection,
        searchOpen,
        toggleFavorite,
    ]);

    const tuningLabel = locked
        ? t('radio.tuning_locked')
        : tuningState === 'interacting'
          ? t('radio.tuning_browsing')
          : tuningState === 'settling'
            ? t('radio.tuning_settling')
            : tuningState === 'buffering'
              ? t('radio.tuning_buffering')
              : tuningState === 'error'
                ? t('radio.play_failed')
                : t('radio.tuning_ready');

    return (
        <div className="p-radio-explorer">
            <RadioScene
                ref={sceneRef}
                nodes={nodes}
                layout={layout}
                selectedKey={selectedKey}
                playingKey={playingKey}
                isLivePlaying={isPlaying}
                onHover={setHoveredKey}
                onSelect={(key) => setSelectedKey(key)}
                onInteractionStart={handleInteractionStart}
                onInteractionEnd={handleInteractionEnd}
                onContextLost={() => {
                    setWebglLost(true);
                    setTuningState('error');
                }}
                onContextRestored={() => setWebglLost(false)}
            />

            <header className="p-radio-explorer__topbar">
                <div className="p-radio-explorer__drag-region" data-tauri-drag-region />

                <div className="p-radio-explorer__top-left">
                    <button
                        className="p-radio-explorer__exit-btn"
                        type="button"
                        title={`${t('radio.exit')} (Esc)`}
                        aria-label={t('radio.exit')}
                        onClick={handleExit}
                    >
                        <ArrowLeft size={16} />
                        <span>{t('radio.exit')}</span>
                    </button>
                    <div className="p-radio-explorer__brand">
                        <div className="p-radio-explorer__brand-row">
                            <Radio size={18} />
                            <strong>
                                {t(mode === 'domestic' ? 'radio.domestic' : 'radio.international')}
                            </strong>
                        </div>
                        {showDirectoryStatus ? (
                            <output
                                className="p-radio-explorer__station-badge"
                                title={
                                    status === RequestStatus.Error
                                        ? t('radio.directory_retained_hint')
                                        : directoryCacheHint
                                }
                            >
                                {status === RequestStatus.Pending
                                    ? t('radio.refreshing_directory')
                                    : status === RequestStatus.Error
                                      ? t('radio.directory_retained')
                                      : t('radio.cached_channels')}
                            </output>
                        ) : (
                            <span className="p-radio-explorer__station-badge">
                                {t('radio.station_count', { count: stations.length })}
                            </span>
                        )}
                    </div>
                </div>

                <div className="p-radio-explorer__top-right">
                    <div className="p-radio-explorer__tools">
                        <button
                            className={`p-radio-explorer__icon-btn ${searchOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.search_station')}
                            aria-label={t('radio.search_station')}
                            aria-expanded={searchOpen}
                            onClick={() => {
                                setSearchOpen((current) => !current);
                                setFavoritesOpen(false);
                                setHistoryOpen(false);
                            }}
                        >
                            <Search size={16} />
                        </button>
                        <button
                            className="p-radio-explorer__icon-btn"
                            type="button"
                            title={t('radio.refresh_directory')}
                            aria-label={t('radio.refresh_directory')}
                            disabled={
                                !canRefresh ||
                                (searching ? searchStatus : status) === RequestStatus.Pending
                            }
                            onClick={searching ? refreshSearch : refresh}
                        >
                            <RefreshCw size={16} />
                        </button>
                        <div
                            className="p-radio-explorer__view-switch"
                            role="group"
                            aria-label={t('radio.view_mode')}
                        >
                            <button
                                type="button"
                                className={layout === 'globe' ? 'is-active' : undefined}
                                onClick={() => setLayout('globe')}
                            >
                                <Globe2 size={14} />
                                {t('radio.globe')}
                            </button>
                            <button
                                type="button"
                                className={layout === 'genres' ? 'is-active' : undefined}
                                onClick={() => setLayout('genres')}
                            >
                                <Sparkles size={14} />
                                {t('radio.genre_nebula')}
                            </button>
                        </div>
                        <button
                            className={`p-radio-explorer__saved-btn ${historyOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.history')}
                            aria-expanded={historyOpen}
                            onClick={() => {
                                setHistoryOpen((current) => !current);
                                setFavoritesOpen(false);
                                setSearchOpen(false);
                            }}
                        >
                            <History size={15} />
                            {t('radio.history')} {historyList.length}
                        </button>
                        <button
                            className={`p-radio-explorer__saved-btn ${favoritesOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.favorites')}
                            aria-expanded={favoritesOpen}
                            onClick={() => {
                                setFavoritesOpen((current) => !current);
                                setHistoryOpen(false);
                                setSearchOpen(false);
                            }}
                        >
                            <Bookmark size={15} />
                            {t('radio.favorites')} {favorites.length}
                        </button>
                        <button
                            className="p-radio-explorer__icon-btn"
                            type="button"
                            title={
                                isFullscreen ? t('radio.exit_fullscreen') : t('radio.fullscreen')
                            }
                            aria-label={
                                isFullscreen ? t('radio.exit_fullscreen') : t('radio.fullscreen')
                            }
                            onClick={toggleFullscreen}
                        >
                            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                        </button>
                    </div>

                    <div className="p-radio-explorer__win-controls">
                        <button
                            className="p-radio-explorer__win-btn"
                            type="button"
                            title={t('app.minimize')}
                            aria-label={t('app.minimize')}
                            onClick={handleMinimize}
                        >
                            <Minus size={14} strokeWidth={1.5} />
                        </button>
                        <button
                            className="p-radio-explorer__win-btn"
                            type="button"
                            title={t('app.maximize')}
                            aria-label={t('app.maximize')}
                            onClick={handleMaximize}
                        >
                            <Square size={10} strokeWidth={1.5} />
                        </button>
                        <button
                            className="p-radio-explorer__win-btn p-radio-explorer__win-btn--close"
                            type="button"
                            title={t('common.close')}
                            aria-label={t('common.close')}
                            onClick={handleClose}
                        >
                            <X size={14} strokeWidth={1.5} />
                        </button>
                    </div>
                </div>
            </header>

            {searchOpen && (
                <section
                    className="p-radio-explorer__search-panel"
                    aria-label={t('radio.search_station')}
                >
                    <Search size={16} />
                    <input
                        autoFocus
                        value={searchQuery}
                        placeholder={t('radio.search_placeholder')}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                            if (event.key === 'Escape') setSearchOpen(false);
                            if (event.key === 'Enter' && searchResults[0]) {
                                chooseExternalStation(searchResults[0]);
                            }
                        }}
                    />
                    <button
                        type="button"
                        onClick={() => setSearchOpen(false)}
                        aria-label={t('common.close')}
                    >
                        <X size={15} />
                    </button>
                    {(mode === 'domestic' || searchQuery.trim()) && (
                        <div key={searchQuery.trim()} className="p-radio-explorer__search-results">
                            {searchNotice && (
                                <span role="status" title={searchCacheHint}>
                                    {searchNotice}
                                </span>
                            )}
                            {searchResults.map((station) => (
                                <button
                                    type="button"
                                    key={stationKey(station)}
                                    onClick={() => chooseExternalStation(station)}
                                >
                                    <strong>{station.title}</strong>
                                    <span>
                                        {[
                                            stationRegion(station),
                                            formatLanguageName(station.radioBrowser.language),
                                            station.album,
                                        ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                    </span>
                                </button>
                            ))}
                            {loadingMoreSearch && <span role="status">{t('common.loading')}…</span>}
                            {searchStatus === RequestStatus.Done &&
                                searchResults.length === 0 &&
                                !canLoadMoreSearch && <span role="status">{t('radio.empty')}</span>}
                            {searchStatus === RequestStatus.Error && (
                                <button
                                    className="p-radio-explorer__search-more"
                                    type="button"
                                    onClick={retrySearch}
                                >
                                    {t('common.retry')}
                                </button>
                            )}
                            {canLoadMoreSearch && searchStatus !== RequestStatus.Pending && (
                                <button
                                    className="p-radio-explorer__search-more"
                                    type="button"
                                    onClick={loadMoreSearch}
                                >
                                    {t('radio.search_more')}
                                </button>
                            )}
                        </div>
                    )}
                </section>
            )}

            {historyOpen && (
                <aside
                    className="p-radio-explorer__favorites p-radio-explorer__history-drawer"
                    aria-label={t('radio.history')}
                >
                    <header>
                        <div>
                            <History size={16} />
                            <strong>{t('radio.history')}</strong>
                        </div>
                        <div className="p-radio-explorer__drawer-header-actions">
                            {historyList.length > 0 && (
                                <button
                                    type="button"
                                    onClick={() => clearRadioHistory()}
                                    title={t('radio.clear_history')}
                                    aria-label={t('radio.clear_history')}
                                    className="p-radio-explorer__clear-btn"
                                >
                                    <Trash2 size={14} />
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => setHistoryOpen(false)}
                                aria-label={t('common.close')}
                            >
                                <X size={15} />
                            </button>
                        </div>
                    </header>
                    {historyList.length === 0 ? (
                        <p>{t('radio.history_empty')}</p>
                    ) : (
                        <div className="p-radio-explorer__favorite-list">
                            {historyList.map((station) => (
                                <div key={stationKey(station)}>
                                    <button
                                        type="button"
                                        onClick={() => chooseExternalStation(station)}
                                    >
                                        <strong>{station.title}</strong>
                                        <span>{station.artist}</span>
                                    </button>
                                    <button
                                        type="button"
                                        aria-label={t('radio.remove_history')}
                                        title={t('radio.remove_history')}
                                        onClick={() => removeFromRadioHistory(station)}
                                    >
                                        <X size={13} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}
                </aside>
            )}

            {favoritesOpen && (
                <aside className="p-radio-explorer__favorites" aria-label={t('radio.favorites')}>
                    <header>
                        <div>
                            <Bookmark size={16} />
                            <strong>{t('radio.favorites')}</strong>
                        </div>
                        <button
                            type="button"
                            onClick={() => setFavoritesOpen(false)}
                            aria-label={t('common.close')}
                        >
                            <X size={15} />
                        </button>
                    </header>
                    {favorites.length === 0 ? (
                        <p>{t('radio.favorites_empty')}</p>
                    ) : (
                        <div className="p-radio-explorer__favorite-list">
                            {favorites.map((station) => (
                                <div key={stationKey(station)}>
                                    <button
                                        type="button"
                                        onClick={() => chooseExternalStation(station)}
                                    >
                                        <strong>{station.title}</strong>
                                        <span>{station.artist}</span>
                                    </button>
                                    <button
                                        type="button"
                                        aria-label={t('radio.remove_favorite')}
                                        onClick={() => musicSheet.removeRadioFavorite(station)}
                                    >
                                        <X size={13} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}
                </aside>
            )}

            <div className="p-radio-explorer__crosshair" aria-hidden="true">
                <span />
                <span />
            </div>
            <div className={`p-radio-explorer__tuning is-${tuningState}`} aria-live="polite">
                {tuningLabel}
            </div>

            {hoveredStation && hoveredKey !== selectedKey && (
                <div className="p-radio-explorer__tooltip">
                    <strong>{hoveredStation.title}</strong>
                    <span>{hoveredStation.artist}</span>
                </div>
            )}

            {selectedStation && (
                <section className="p-radio-explorer__station-hud" aria-live="polite">
                    <div className="p-radio-explorer__station-state">
                        {playingKey === selectedKey && isPlaying ? (
                            <span className="p-radio-explorer__live-badge">
                                <span className="p-radio-explorer__live-pulse" />
                                {t('radio.now_playing')}
                            </span>
                        ) : (
                            <span className="p-radio-explorer__select-badge">
                                {t(
                                    playingKey === selectedKey && radioState === 'error'
                                        ? 'radio.play_failed'
                                        : playingKey === selectedKey && radioState === 'buffering'
                                          ? 'radio.tuning_buffering'
                                          : 'radio.selected_station',
                                )}
                            </span>
                        )}
                        {nodeByKey.get(selectedKey ?? '')?.geoSource !== 'exact' && (
                            <span className="p-radio-explorer__geo-badge">
                                {t('radio.estimated_location')}
                            </span>
                        )}
                    </div>
                    <h1 title={selectedStation.title}>{selectedStation.title}</h1>
                    <p className="p-radio-explorer__station-sub">
                        {[
                            stationRegion(selectedStation),
                            formatLanguageName(selectedStation.radioBrowser.language),
                        ]
                            .filter(Boolean)
                            .join(' · ') || t('radio.title')}
                    </p>
                    <div className="p-radio-explorer__metadata">
                        <span>{nodeByKey.get(selectedKey ?? '')?.genreFamily}</span>
                        {selectedStation.radioBrowser.codec && (
                            <span>{selectedStation.radioBrowser.codec}</span>
                        )}
                        {selectedStation.radioBrowser.bitrate > 0 && (
                            <span>{selectedStation.radioBrowser.bitrate} kbps</span>
                        )}
                    </div>
                    <div className="p-radio-explorer__controls">
                        <button
                            type="button"
                            onClick={() => moveSelection(-1, true)}
                            aria-label={t('playback.previous')}
                            title={t('playback.previous')}
                        >
                            <SkipBack size={16} />
                        </button>
                        <button
                            type="button"
                            className="p-radio-explorer__play-btn"
                            onClick={handlePlayClick}
                            aria-label={
                                isPlaying && playingKey === selectedKey
                                    ? t('playback.pause')
                                    : t('playback.play')
                            }
                            title={
                                isPlaying && playingKey === selectedKey
                                    ? t('playback.pause')
                                    : t('playback.play')
                            }
                        >
                            {isPlaying && playingKey === selectedKey ? (
                                <Pause size={20} fill="currentColor" />
                            ) : (
                                <Play size={20} fill="currentColor" />
                            )}
                        </button>
                        <button
                            type="button"
                            onClick={() => moveSelection(1, true)}
                            aria-label={t('playback.next')}
                            title={t('playback.next')}
                        >
                            <SkipForward size={16} />
                        </button>
                        <button
                            type="button"
                            className={selectedFavorite ? 'is-active' : undefined}
                            onClick={toggleFavorite}
                            aria-pressed={selectedFavorite}
                            aria-label={
                                selectedFavorite
                                    ? t('radio.remove_favorite')
                                    : t('radio.add_favorite')
                            }
                            title={
                                selectedFavorite
                                    ? t('radio.remove_favorite')
                                    : t('radio.add_favorite')
                            }
                        >
                            <Bookmark size={16} fill={selectedFavorite ? 'currentColor' : 'none'} />
                        </button>
                        <button
                            type="button"
                            className={locked ? 'is-active' : undefined}
                            onClick={() => setLocked((current) => !current)}
                            aria-pressed={locked}
                            aria-label={
                                locked ? t('radio.unlock_station') : t('radio.lock_station')
                            }
                            title={locked ? t('radio.unlock_station') : t('radio.lock_station')}
                        >
                            {locked ? <Lock size={16} /> : <Unlock size={16} />}
                        </button>
                        <div className="p-radio-explorer__volume-ctrl">
                            <button
                                type="button"
                                onClick={toggleMute}
                                aria-label={
                                    volume === 0 ? t('playback.unmute') : t('playback.mute')
                                }
                                title={volume === 0 ? t('playback.unmute') : t('playback.mute')}
                            >
                                <VolumeIcon size={16} />
                            </button>
                            <input
                                type="range"
                                min="0"
                                max="1"
                                step="0.01"
                                value={volume}
                                onChange={(e) => radioAudioPlayer.setVolume(Number(e.target.value))}
                                className="p-radio-explorer__volume-slider"
                                aria-label={t('playback.volume')}
                                title={`${Math.round(volume * 100)}%`}
                            />
                        </div>
                    </div>
                </section>
            )}

            {status === RequestStatus.Pending && !hasDirectory && (
                <div className="p-radio-explorer__status" role="status">
                    {t('radio.loading_world')}
                </div>
            )}
            {status === RequestStatus.Error && !hasDirectory && (
                <div className="p-radio-explorer__status is-error">
                    <AlertTriangle size={26} />
                    <span>{t('radio.load_error')}</span>
                    <button type="button" onClick={refresh}>
                        {t('common.retry')}
                    </button>
                </div>
            )}
            {status === RequestStatus.Done && !stations.length && (
                <div className="p-radio-explorer__status" role="status">
                    {t('radio.empty')}
                </div>
            )}
            {tuningOverlay && (
                <div className="p-radio-explorer__tuning-modal" role="status" aria-live="polite">
                    <div className="p-radio-explorer__tuning-badge">
                        <Radio size={14} className="p-radio-explorer__tuning-icon" />
                        <span>量子调频 · {tuningOverlay.genre}</span>
                    </div>
                    <div className="p-radio-explorer__tuning-waves" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                        <span />
                        <span />
                    </div>
                    <div className="p-radio-explorer__tuning-title">
                        {tuningOverlay.stationName}
                    </div>
                    <div className="p-radio-explorer__tuning-sub">
                        FM {tuningOverlay.freq} MHz · 正在锁定宇宙无线电信号...
                    </div>
                </div>
            )}

            {webglLost && (
                <div className="p-radio-explorer__status is-error">
                    <AlertTriangle size={26} />
                    <span>{t('radio.webgl_lost')}</span>
                </div>
            )}

            <footer className="p-radio-explorer__bottom">
                <div className="p-radio-explorer__chips-bar">
                    {(canScrollLeft || canScrollRight) && (
                        <button
                            type="button"
                            className="p-radio-explorer__chips-arrow p-radio-explorer__chips-arrow--left"
                            style={{
                                visibility: canScrollLeft ? 'visible' : 'hidden',
                                opacity: canScrollLeft ? 1 : 0,
                            }}
                            aria-label="向左滚动"
                            onClick={() => handleScrollChips('left')}
                        >
                            <ChevronLeft size={16} />
                        </button>
                    )}
                    <div
                        ref={chipsRef}
                        className="p-radio-explorer__chips"
                        onScroll={checkScrollBounds}
                    >
                        {GENRE_FILTERS.map((label) => (
                            <button
                                type="button"
                                key={label}
                                disabled={
                                    mode === 'domestic' &&
                                    label !== '全部' &&
                                    !genreCounts.has(label)
                                }
                                aria-pressed={activeGenre === label}
                                className={activeGenre === label ? 'is-active' : undefined}
                                onClick={() => handleGenreChipClick(label)}
                            >
                                <span>{label}</span>
                                {mode === 'domestic' && (
                                    <small>
                                        {label === '全部'
                                            ? stations.length
                                            : (genreCounts.get(label) ?? 0)}
                                    </small>
                                )}
                            </button>
                        ))}
                    </div>
                    {(canScrollLeft || canScrollRight) && (
                        <button
                            type="button"
                            className="p-radio-explorer__chips-arrow p-radio-explorer__chips-arrow--right"
                            style={{
                                visibility: canScrollRight ? 'visible' : 'hidden',
                                opacity: canScrollRight ? 1 : 0,
                            }}
                            aria-label="向右滚动"
                            onClick={() => handleScrollChips('right')}
                        >
                            <ChevronRight size={16} />
                        </button>
                    )}
                </div>
            </footer>

            <div className="p-radio-explorer__attribution">
                {mode === 'domestic' ? (
                    t('radio.domestic_attribution')
                ) : (
                    <>
                        {t('radio.attribution_prefix')}{' '}
                        <A href={RADIO_BROWSER_WEBSITE}>Radio Browser</A>
                    </>
                )}
            </div>
        </div>
    );
}
