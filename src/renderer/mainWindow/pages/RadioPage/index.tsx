import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
} from 'react';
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
    normalizeRadioMode,
    type IRadioStation,
} from '@common/radioBrowser';
import {
    DOMESTIC_RADIO_CATEGORIES,
    isLegacyDomesticRadioFavorite,
    matchLegacyDomesticRadioFavorite,
    normalizeDomesticRegion,
    type DomesticRadioFilter,
} from '@infra/radio/domesticCatalog';
import type { RadioPlaybackFailure } from '@infra/radio/playbackAttempts';
import type { IRadioStationFilters } from '@infra/radioBrowser/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import appConfig from '@infra/appConfig/renderer';
import musicSheet, { useRadioFavorites, useRadioIsFavorite } from '@infra/musicSheet/renderer';
import { useCurrentThemePack } from '@infra/themepack/renderer';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { RoutePaths } from '../../routes';
import RadioScene, { type IRadioSceneHandle } from './components/RadioScene';
import {
    radioAudioPlayer,
    useRadioCurrentStation,
    useRadioPlayback,
    useRadioVolume,
} from './services/radioAudioPlayer';
import {
    clearRadioHistory,
    radioHistoryStationKey,
    removeFromRadioHistory,
    useRadioHistory,
} from './services/radioHistory';
import {
    buildRadioSceneNodes,
    RADIO_GENRE_FAMILIES,
    type RadioGenreFamily,
    type RadioSceneLayout,
} from './data/sceneLayout';
import { useRadioExplorer, useRadioStationList } from './useRadioExplorer';
import { formatCountryName, formatLanguageName } from './utils/geoLanguageMap';
import './index.scss';

const ALL_STATIONS = '全部';
type InternationalRadioFilter = RadioGenreFamily | typeof ALL_STATIONS;
const GENRE_FILTERS: InternationalRadioFilter[] = [ALL_STATIONS, ...RADIO_GENRE_FAMILIES];
const DOMESTIC_FILTERS: DomesticRadioFilter[] = [
    'all',
    ...(Object.keys(DOMESTIC_RADIO_CATEGORIES) as Array<keyof typeof DOMESTIC_RADIO_CATEGORIES>),
    'network',
];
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

type TuningState = 'idle' | 'interacting' | 'settling' | 'locked';
type StationPanel = 'search' | 'category';
const STATION_PANEL_ID = 'radio-station-list';
const PLAYBACK_FAILURE_LABELS: Record<RadioPlaybackFailure, string> = {
    lookup: 'radio.stream_lookup_failed',
    unavailable: 'radio.stream_unavailable',
    timeout: 'radio.stream_timeout',
    unreadable: 'radio.stream_unreadable',
    network: 'radio.play_failed',
};
const FAVORITE_LOOKUP_LABELS = {
    pending: 'radio.favorite_lookup_pending',
    missing: 'radio.favorite_lookup_missing',
    ambiguous: 'radio.favorite_lookup_ambiguous',
    error: 'radio.favorite_lookup_error',
} as const;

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
    const { state: radioState, failure: radioFailure } = useRadioPlayback();
    const currentTheme = useCurrentThemePack();
    const savedFavorites = useRadioFavorites();
    const volume = useRadioVolume();
    const prevVolumeRef = useRef(1);
    const sceneRef = useRef<IRadioSceneHandle>(null);
    const searchButtonRef = useRef<HTMLButtonElement>(null);
    const panelTriggerRef = useRef<HTMLButtonElement | null>(null);
    const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const tuneGenerationRef = useRef(0);
    const lastTuneAtRef = useRef(0);

    const [internationalLayout, setInternationalLayout] = useState<RadioSceneLayout>('globe');
    const [modeConfig] = useConfigValue('radio.mode');
    const mode = normalizeRadioMode(modeConfig);
    const isDomestic = mode === 'domestic';
    const layout = isDomestic ? 'globe' : internationalLayout;
    const directoryPlatform = isDomestic ? DOMESTIC_RADIO_PLATFORM : RADIO_BROWSER_PLATFORM;
    const favorites = useMemo(
        () =>
            savedFavorites.filter(
                (station) =>
                    station.platform === directoryPlatform ||
                    (isDomestic && isLegacyDomesticRadioFavorite(station)),
            ),
        [directoryPlatform, isDomestic, savedFavorites],
    );
    const [domesticRegionConfig] = useConfigValue('radio.domesticRegion');
    const domesticRegion = normalizeDomesticRegion(domesticRegionConfig);
    const [configBitrate] = useConfigValue('radio.bitrate');
    const [configCountryCode] = useConfigValue('radio.internationalCountryCode');
    const [configLanguage] = useConfigValue('radio.internationalLanguage');
    const [activeGenre, setActiveGenre] = useState<InternationalRadioFilter>(ALL_STATIONS);
    const [domesticCategory, setDomesticCategory] = useState<DomesticRadioFilter>('all');
    const directoryLabel = t(mode === 'domestic' ? 'radio.domestic' : 'radio.international');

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
        mode === 'international' && activeGenre !== ALL_STATIONS
            ? INTERNATIONAL_GENRE_TAGS[activeGenre]
            : undefined;
    const exploreFilters = useMemo(
        () => ({ ...filters, tag: selectedInternationalTag }),
        [filters, selectedInternationalTag],
    );

    const [selectedKey, setSelectedKey] = useState<string | null>(null);
    const [hoveredKey, setHoveredKey] = useState<string | null>(null);
    const [injectedStation, setInjectedStation] = useState<IRadioStation | null>(null);
    const [stationPanel, setStationPanel] = useState<StationPanel | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [categoryNavigation, setCategoryNavigation] = useState<IRadioStation[] | null>(null);
    const panelOpen = stationPanel !== null;
    const categoryListOpen = stationPanel === 'category';
    const [favoritesOpen, setFavoritesOpen] = useState(false);
    const historyButtonRef = useRef<HTMLButtonElement>(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const historyList = useRadioHistory();
    const favoriteLookupRef = useRef<AbortController | null>(null);
    const [favoriteLookup, setFavoriteLookup] = useState<{
        key: string;
        status: keyof typeof FAVORITE_LOOKUP_LABELS;
    } | null>(null);
    const [locked, setLocked] = useState(false);
    const [tuningState, setTuningState] = useState<TuningState>('idle');
    const [webglLost, setWebglLost] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);

    const directory = useRadioExplorer(mode, exploreFilters, domesticRegion, domesticCategory);
    const {
        stations,
        domesticFavoriteCandidates,
        status,
        hasDirectory,
        retry: retryDirectory,
    } = directory;
    const {
        results: searchResults,
        navigationStations,
        status: searchStatus,
        loadingMore: loadingMoreSearch,
        cachedAt: searchCachedAt,
        hasDirectory: hasSearchDirectory,
        canLoadMore: canLoadMoreSearch,
        retry: retrySearch,
        loadMore: loadMoreSearch,
    } = useRadioStationList(
        panelOpen ? searchQuery : null,
        mode,
        directory,
        domesticRegion,
        domesticCategory,
        categoryListOpen ? exploreFilters : filters,
        categoryListOpen,
    );
    const categoryName = isDomestic
        ? domesticCategory === 'all'
            ? ALL_STATIONS
            : t(`radio.category_${domesticCategory}`)
        : activeGenre;
    const categoryRegion = isDomestic
        ? domesticCategory === 'network'
            ? ''
            : domesticRegion || t('radio.all_domestic_regions')
        : filters.countryCode
          ? formatCountryName(filters.countryCode, filters.countryCode)
          : t('radio.worldwide');
    const categoryLabel = categoryRegion ? `${categoryName} · ${categoryRegion}` : categoryName;
    const stationQueue = categoryListOpen ? navigationStations : (categoryNavigation ?? stations);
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

    const listedNodes = useMemo(
        () => buildRadioSceneNodes(stations.slice(0, GLOBE_STATION_LIMIT)),
        [stations],
    );
    const injectedNode = useMemo(
        () =>
            injectedStation?.platform === directoryPlatform
                ? buildRadioSceneNodes([injectedStation])[0]
                : null,
        [directoryPlatform, injectedStation],
    );
    const nodes = useMemo(() => {
        if (!injectedNode || listedNodes.some((node) => node.key === injectedNode.key))
            return listedNodes;
        return [...listedNodes.slice(0, GLOBE_STATION_LIMIT - 1), injectedNode];
    }, [injectedNode, listedNodes]);
    const nodeByKey = useMemo(() => new Map(nodes.map((node) => [node.key, node])), [nodes]);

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

        const observer = new ResizeObserver(checkScrollBounds);
        observer.observe(el);
        el.scrollLeft = 0;
        checkScrollBounds();
        el.addEventListener('wheel', handleWheel, { passive: false });

        return () => {
            observer.disconnect();
            el.removeEventListener('wheel', handleWheel);
        };
    }, [checkScrollBounds, mode]);
    const playingStation = radioStation?.platform === directoryPlatform ? radioStation : null;
    const playingKey = playingStation ? stationKey(playingStation) : null;
    const selectedNode = selectedKey ? nodeByKey.get(selectedKey) : undefined;
    const selectedStation = selectedKey
        ? (selectedNode?.station ?? (selectedKey === playingKey ? playingStation : null))
        : null;
    const hoveredStation = hoveredKey ? (nodeByKey.get(hoveredKey)?.station ?? null) : null;
    const selectedFavorite = useRadioIsFavorite(
        selectedStation ?? { platform: directoryPlatform, id: '' },
    );
    const isPlaying = !!playingStation && radioState === 'playing';
    const playFailureLabel = t(PLAYBACK_FAILURE_LABELS[radioFailure ?? 'network']);

    const cancelAutoTune = useCallback(() => {
        if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
    }, []);

    const closeStationPanel = useCallback(
        (restoreFocus = false) => {
            if (categoryListOpen) {
                setCategoryNavigation(navigationStations.length ? navigationStations : null);
            }
            setStationPanel(null);
            setSearchQuery('');
            if (restoreFocus && panelOpen) panelTriggerRef.current?.focus({ preventScroll: true });
        },
        [categoryListOpen, navigationStations, panelOpen],
    );

    const openSearch = useCallback(() => {
        closeStationPanel();
        cancelAutoTune();
        setFavoritesOpen(false);
        setHistoryOpen(false);
        panelTriggerRef.current = searchButtonRef.current;
        setStationPanel('search');
    }, [cancelAutoTune, closeStationPanel]);

    const cancelFavoriteLookup = useCallback(() => {
        favoriteLookupRef.current?.abort();
        favoriteLookupRef.current = null;
        setFavoriteLookup(null);
    }, []);

    const openHistory = useCallback(() => {
        closeStationPanel();
        cancelAutoTune();
        cancelFavoriteLookup();
        setFavoritesOpen(false);
        setHistoryOpen((current) => !current);
    }, [cancelAutoTune, cancelFavoriteLookup, closeStationPanel]);

    useLayoutEffect(() => {
        setFavoriteLookup(null);
        return () => {
            favoriteLookupRef.current?.abort();
            favoriteLookupRef.current = null;
        };
    }, [directoryPlatform, favoritesOpen]);

    useLayoutEffect(() => {
        if (radioStation && radioStation.platform !== directoryPlatform) radioAudioPlayer.stop();
    }, [directoryPlatform, radioStation]);

    const VolumeIcon = volume === 0 ? VolumeX : volume < 0.4 ? Volume1 : Volume2;

    const handleExit = useCallback(() => {
        cancelFavoriteLookup();
        radioAudioPlayer.stop();
        if (typeof navigation !== 'undefined' && (navigation as any).canGoBack) {
            window.history.back();
        } else if (window.history.state && window.history.state.idx > 0) {
            navigate(-1);
        } else {
            navigate(`/${RoutePaths.RecommendSheets}`);
        }
    }, [cancelFavoriteLookup, navigate]);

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
            cancelAutoTune();
            tuneGenerationRef.current++;
        };
    }, [cancelAutoTune]);

    useEffect(() => {
        if (!locked && !panelOpen && !favoritesOpen && !historyOpen) return;
        cancelAutoTune();
        setTuningState(locked ? 'locked' : 'idle');
    }, [cancelAutoTune, favoritesOpen, historyOpen, locked, panelOpen]);

    useEffect(() => {
        cancelAutoTune();
        setTuningState(locked ? 'locked' : 'idle');
    }, [cancelAutoTune, filters, locked]);

    useLayoutEffect(() => {
        cancelAutoTune();
        cancelFavoriteLookup();
        tuneGenerationRef.current++;
        setActiveGenre(ALL_STATIONS);
        setDomesticCategory('all');
        setSelectedKey(null);
        setHoveredKey(null);
        setInjectedStation(null);
        setStationPanel(null);
        setSearchQuery('');
        setCategoryNavigation(null);
        setHistoryOpen(false);
        setTuningState((state) => (state === 'locked' ? 'locked' : 'idle'));
        sceneRef.current?.highlightGenreFamily(null);
    }, [cancelAutoTune, cancelFavoriteLookup, mode, domesticRegion, filters]);

    const tuneStation = useCallback(
        async (station: IRadioStation, automatic = false) => {
            if (station.platform !== directoryPlatform) return;
            cancelAutoTune();
            cancelFavoriteLookup();
            const key = stationKey(station);
            if (
                playingKey === key &&
                (radioState === 'buffering' ||
                    radioState === 'playing' ||
                    (automatic && radioState === 'paused'))
            ) {
                setTuningState(locked ? 'locked' : 'idle');
                return;
            }
            const generation = ++tuneGenerationRef.current;
            setTuningState(locked ? 'locked' : 'idle');
            if (await radioAudioPlayer.play(station)) {
                if (generation !== tuneGenerationRef.current) return;
                lastTuneAtRef.current = Date.now();
            }
        },
        [cancelAutoTune, cancelFavoriteLookup, directoryPlatform, locked, playingKey, radioState],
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
        cancelAutoTune();
        setTuningState(locked ? 'locked' : 'interacting');
    }, [cancelAutoTune, locked]);

    const handleInteractionEnd = useCallback(
        (centerKey: string | null) => {
            cancelAutoTune();
            if (!centerKey || locked || panelOpen || favoritesOpen || historyOpen) {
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
        [cancelAutoTune, favoritesOpen, historyOpen, locked, nodeByKey, panelOpen, tuneStation],
    );

    const handlePlayClick = useCallback(() => {
        if (!selectedStation) return;
        const key = stationKey(selectedStation);
        if (key === playingKey && radioState !== 'error') {
            cancelAutoTune();
            cancelFavoriteLookup();
            radioAudioPlayer.togglePlayPause();
        } else {
            void tuneStation(selectedStation);
        }
    }, [
        cancelAutoTune,
        cancelFavoriteLookup,
        playingKey,
        radioState,
        selectedStation,
        tuneStation,
    ]);

    const moveSelection = useCallback(
        (direction: -1 | 1) => {
            if (!stationQueue.length) return;
            const currentIndex = stationQueue.findIndex(
                (station) => stationKey(station) === selectedKey,
            );
            const nextIndex =
                currentIndex < 0
                    ? direction === 1
                        ? 0
                        : stationQueue.length - 1
                    : (currentIndex + direction + stationQueue.length) % stationQueue.length;
            const nextStation = stationQueue[nextIndex];
            focusStation(nextStation);
            void tuneStation(nextStation);
        },
        [focusStation, selectedKey, stationQueue, tuneStation],
    );

    const toggleFavorite = useCallback(() => {
        if (!selectedStation) return;
        if (selectedFavorite) musicSheet.removeRadioFavorite(selectedStation);
        else musicSheet.addRadioFavorite(selectedStation);
    }, [selectedFavorite, selectedStation]);

    const chooseExternalStation = useCallback(
        (station: IRadioStation) => {
            if (station.platform !== directoryPlatform) return;
            focusStation(station);
            void tuneStation(station);
            // 点击搜索结果或分类列表中的电台后立即收起列表，避免遮挡正在播放的电台信息。
            closeStationPanel(true);
            setFavoritesOpen(false);
            setHistoryOpen(false);
        },
        [closeStationPanel, directoryPlatform, focusStation, tuneStation],
    );

    const chooseHistoryStation = useCallback(
        async (station: IRadioStation) => {
            if (station.platform !== directoryPlatform) {
                await removeFromRadioHistory(station);
                return;
            }
            chooseExternalStation(station);
        },
        [chooseExternalStation, directoryPlatform],
    );

    const chooseFavorite = async (favorite: IRadioStation) => {
        if (favorite.platform === directoryPlatform) {
            chooseExternalStation(favorite);
            return;
        }
        if (!isDomestic || !isLegacyDomesticRadioFavorite(favorite)) return;

        const key = stationKey(favorite);
        if (favoriteLookup?.key === key && favoriteLookup.status === 'pending') return;
        cancelFavoriteLookup();
        const controller = new AbortController();
        const { signal } = controller;
        favoriteLookupRef.current = controller;
        setFavoriteLookup({ key, status: 'pending' });
        try {
            let candidates = domesticFavoriteCandidates;
            if (!candidates) {
                const { loadDomesticDirectory } = await import('@infra/radio/domestic');
                candidates = (await loadDomesticDirectory('all', signal)).favoriteCandidates;
            }
            signal.throwIfAborted();
            if (!candidates) {
                setFavoriteLookup({ key, status: 'error' });
                return;
            }
            const result = matchLegacyDomesticRadioFavorite(favorite, candidates);
            if (result.status === 'matched') {
                // 旧收藏仍留在共享歌单；只用新来源 ID 定位与收听，不改写记录。
                chooseExternalStation(result.station);
            } else {
                setFavoriteLookup({ key, status: result.status });
            }
        } catch {
            if (!signal.aborted) setFavoriteLookup({ key, status: 'error' });
        } finally {
            if (favoriteLookupRef.current === controller) favoriteLookupRef.current = null;
        }
    };

    const openCategoryList = (trigger: HTMLButtonElement, changed: boolean) => {
        cancelFavoriteLookup();
        cancelAutoTune();
        if (changed) {
            setCategoryNavigation(null);
            setInjectedStation(null);
            setHoveredKey(null);
        }
        setTuningState((state) =>
            state === 'settling' || state === 'interacting' ? 'idle' : state,
        );
        panelTriggerRef.current = trigger;
        setFavoritesOpen(false);
        setHistoryOpen(false);
        setSearchQuery('');
        setStationPanel('category');
    };

    const handleDomesticCategoryClick = (
        category: DomesticRadioFilter,
        trigger: HTMLButtonElement,
    ) => {
        openCategoryList(trigger, category !== domesticCategory);
        setDomesticCategory(category);
    };

    const handleGenreChipClick = (genre: InternationalRadioFilter, trigger: HTMLButtonElement) => {
        openCategoryList(trigger, genre !== activeGenre);
        setActiveGenre(genre);
        sceneRef.current?.highlightGenreFamily(genre === ALL_STATIONS ? null : genre);
        if (internationalLayout === 'genres' && genre !== ALL_STATIONS) {
            sceneRef.current?.focusGenreFamily(genre, true);
        }
    };

    useEffect(() => {
        const handleKeyDown = (event: globalThis.KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.key === 'Escape' && panelOpen) {
                event.preventDefault();
                closeStationPanel(true);
                return;
            }
            if (
                target?.closest(
                    'input, textarea, select, button, a, [role="button"], [contenteditable="true"]',
                )
            ) {
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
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
                openSearch();
            } else if (event.key.toLowerCase() === 'g') {
                if (!isDomestic) {
                    setInternationalLayout((current) => (current === 'globe' ? 'genres' : 'globe'));
                }
            } else if (event.key.toLowerCase() === 'f') {
                toggleFavorite();
            } else if (event.key.toLowerCase() === 'l') {
                setLocked((current) => !current);
            } else if (event.key === ' ') {
                event.preventDefault();
                handlePlayClick();
            } else if (event.key === 'ArrowLeft') {
                moveSelection(-1);
            } else if (event.key === 'ArrowRight') {
                moveSelection(1);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        closeStationPanel,
        favoritesOpen,
        handleExit,
        handlePlayClick,
        historyOpen,
        isDomestic,
        moveSelection,
        openSearch,
        panelOpen,
        toggleFavorite,
    ]);

    const visualTuningState =
        playingKey && (radioState === 'buffering' || radioState === 'error')
            ? radioState
            : tuningState;
    const tuningLabel =
        visualTuningState === 'error'
            ? playFailureLabel
            : t(
                  visualTuningState === 'buffering'
                      ? 'radio.tuning_buffering'
                      : locked
                        ? 'radio.tuning_locked'
                        : tuningState === 'interacting'
                          ? 'radio.tuning_browsing'
                          : tuningState === 'settling'
                            ? 'radio.tuning_settling'
                            : isDomestic
                              ? 'radio.tuning_ready_globe'
                              : 'radio.tuning_ready',
              );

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
                onSelect={(key) => {
                    if (!nodeByKey.has(key)) return;
                    cancelAutoTune();
                    cancelFavoriteLookup();
                    setSelectedKey(key);
                    setTuningState(locked ? 'locked' : 'idle');
                }}
                onInteractionStart={handleInteractionStart}
                onInteractionEnd={handleInteractionEnd}
                onContextLost={() => {
                    cancelAutoTune();
                    setWebglLost(true);
                    setTuningState(locked ? 'locked' : 'idle');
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
                        <span className="p-radio-explorer__toolbar-label">{t('radio.exit')}</span>
                    </button>
                </div>

                <div className="p-radio-explorer__top-right">
                    <div className="p-radio-explorer__tools">
                        <button
                            ref={searchButtonRef}
                            className={`p-radio-explorer__icon-btn ${stationPanel === 'search' ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.search_station')}
                            aria-label={t('radio.search_station')}
                            aria-controls={stationPanel === 'search' ? STATION_PANEL_ID : undefined}
                            aria-expanded={stationPanel === 'search'}
                            onClick={() => {
                                if (stationPanel === 'search') closeStationPanel();
                                else openSearch();
                            }}
                        >
                            <Search size={16} />
                        </button>
                        {!isDomestic && (
                            <div
                                className="p-radio-explorer__view-switch"
                                role="group"
                                aria-label={t('radio.view_mode')}
                            >
                                <button
                                    type="button"
                                    className={layout === 'globe' ? 'is-active' : undefined}
                                    onClick={() => setInternationalLayout('globe')}
                                >
                                    <Globe2 size={14} />
                                    {t('radio.globe')}
                                </button>
                                <button
                                    type="button"
                                    className={layout === 'genres' ? 'is-active' : undefined}
                                    onClick={() => setInternationalLayout('genres')}
                                >
                                    <Sparkles size={14} />
                                    {t('radio.genre_nebula')}
                                </button>
                            </div>
                        )}
                        <button
                            ref={historyButtonRef}
                            className={`p-radio-explorer__saved-btn ${historyOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.history')}
                            aria-label={`${t('radio.history')} ${historyList.length}`}
                            aria-expanded={historyOpen}
                            onClick={openHistory}
                        >
                            <History size={15} />
                            <span className="p-radio-explorer__toolbar-label">
                                {t('radio.history')} {historyList.length}
                            </span>
                        </button>
                        <button
                            className={`p-radio-explorer__saved-btn ${favoritesOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.favorites')}
                            aria-label={`${t('radio.favorites')} ${favorites.length}`}
                            aria-expanded={favoritesOpen}
                            onClick={() => {
                                cancelAutoTune();
                                setFavoritesOpen((current) => !current);
                                setHistoryOpen(false);
                                closeStationPanel();
                            }}
                        >
                            <Bookmark size={15} />
                            <span className="p-radio-explorer__toolbar-label">
                                {t('radio.favorites')} {favorites.length}
                            </span>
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

            {panelOpen && (
                <section
                    id={STATION_PANEL_ID}
                    key={categoryListOpen ? `category:${categoryName}` : stationPanel}
                    className={
                        categoryListOpen
                            ? 'p-radio-explorer__search-panel p-radio-explorer__search-panel--category'
                            : 'p-radio-explorer__search-panel'
                    }
                    aria-label={categoryListOpen ? categoryLabel : t('radio.search_station')}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            event.stopPropagation();
                            closeStationPanel(true);
                        }
                    }}
                >
                    {categoryListOpen && (
                        <h2 className="p-radio-explorer__category-title" title={categoryLabel}>
                            {categoryLabel}
                        </h2>
                    )}
                    <Search size={16} aria-hidden="true" />
                    <input
                        autoFocus
                        value={searchQuery}
                        aria-label={t(
                            categoryListOpen ? 'radio.search_category' : 'radio.search_station',
                        )}
                        placeholder={t(
                            categoryListOpen ? 'radio.search_category' : 'radio.search_placeholder',
                        )}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                            if (
                                event.key === 'Enter' &&
                                !event.nativeEvent.isComposing &&
                                searchResults[0]
                            ) {
                                event.preventDefault();
                                chooseExternalStation(searchResults[0]);
                            }
                        }}
                    />
                    <button
                        type="button"
                        onClick={() => closeStationPanel(true)}
                        aria-label={t('common.close')}
                    >
                        <X size={15} />
                    </button>
                    {(categoryListOpen || isDomestic || searchQuery.trim()) && (
                        <div
                            key={`${categoryName}:${searchQuery.trim()}`}
                            className="p-radio-explorer__search-results"
                            aria-busy={searchStatus === RequestStatus.Pending}
                        >
                            {searchNotice && (
                                <span role="status" title={searchCacheHint}>
                                    {searchNotice}
                                </span>
                            )}
                            {searchResults.map((station) => {
                                const key = stationKey(station);
                                const current = key === playingKey;
                                const failed = current && radioState === 'error';
                                const label = !current
                                    ? null
                                    : radioState === 'playing'
                                      ? t('radio.now_playing')
                                      : radioState === 'buffering'
                                        ? t('radio.tuning_buffering')
                                        : failed
                                          ? playFailureLabel
                                          : null;
                                return (
                                    <button
                                        type="button"
                                        key={key}
                                        className={`p-radio-explorer__station-option${failed ? ' is-error' : label ? ' is-active' : ''}`}
                                        aria-current={label ? true : undefined}
                                        onClick={() => chooseExternalStation(station)}
                                    >
                                        <span className="p-radio-explorer__station-option-text">
                                            <strong title={station.title}>{station.title}</strong>
                                            <span>
                                                {[
                                                    stationRegion(station),
                                                    formatLanguageName(
                                                        station.radioBrowser.language,
                                                    ),
                                                    station.album,
                                                ]
                                                    .filter(Boolean)
                                                    .join(' · ')}
                                            </span>
                                        </span>
                                        {label && (
                                            <span
                                                className="p-radio-explorer__station-option-state"
                                                title={label}
                                            >
                                                {label}
                                            </span>
                                        )}
                                    </button>
                                );
                            })}
                            {loadingMoreSearch && <span role="status">{t('common.loading')}…</span>}
                            {searchStatus === RequestStatus.Done &&
                                searchResults.length === 0 &&
                                !canLoadMoreSearch && (
                                    <span role="status">
                                        {t(
                                            isDomestic &&
                                                domesticCategory === 'bilingual' &&
                                                !searchQuery.trim()
                                                ? 'radio.bilingual_empty'
                                                : 'radio.empty',
                                        )}
                                    </span>
                                )}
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
                                    onClick={() => void clearRadioHistory()}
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
                            {historyList.map((station) => {
                                const key = radioHistoryStationKey(station);
                                const playable = station.platform === directoryPlatform;
                                return (
                                    <div key={key}>
                                        <button
                                            type="button"
                                            onClick={() => void chooseHistoryStation(station)}
                                        >
                                            <strong>{station.title}</strong>
                                            <span>
                                                {playable
                                                    ? station.artist
                                                    : t('radio.favorite_lookup_missing')}
                                            </span>
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={t('radio.remove_history')}
                                            title={t('radio.remove_history')}
                                            onClick={() => void removeFromRadioHistory(station)}
                                        >
                                            <X size={13} />
                                        </button>
                                    </div>
                                );
                            })}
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
                            {favorites.map((station) => {
                                const key = stationKey(station);
                                const lookup = favoriteLookup?.key === key ? favoriteLookup : null;
                                const detail = lookup
                                    ? t(FAVORITE_LOOKUP_LABELS[lookup.status])
                                    : station.platform !== directoryPlatform
                                      ? t('radio.favorite_legacy_domestic')
                                      : stationRegion(station);
                                return (
                                    <div key={key}>
                                        <button
                                            type="button"
                                            onClick={() => void chooseFavorite(station)}
                                        >
                                            <strong>{station.title}</strong>
                                            <span aria-live="polite">{detail}</span>
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={t('radio.remove_favorite')}
                                            onClick={() => {
                                                if (lookup) cancelFavoriteLookup();
                                                musicSheet.removeRadioFavorite(station);
                                            }}
                                        >
                                            <X size={13} />
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </aside>
            )}

            <div className="p-radio-explorer__crosshair" aria-hidden="true">
                <span />
                <span />
            </div>
            <div className={`p-radio-explorer__tuning is-${visualTuningState}`} aria-live="polite">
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
                                {playingKey === selectedKey && radioState === 'error'
                                    ? playFailureLabel
                                    : t(
                                          playingKey === selectedKey && radioState === 'buffering'
                                              ? 'radio.tuning_buffering'
                                              : 'radio.selected_station',
                                      )}
                            </span>
                        )}
                        {selectedNode?.geoSource !== 'exact' && (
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
                        {!isDomestic && selectedNode?.genreFamily && (
                            <span>{selectedNode.genreFamily}</span>
                        )}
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
                            onClick={() => moveSelection(-1)}
                            disabled={!stationQueue.length}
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
                            onClick={() => moveSelection(1)}
                            disabled={!stationQueue.length}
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

            {!panelOpen && status === RequestStatus.Pending && !hasDirectory && (
                <div className="p-radio-explorer__status" role="status">
                    {t(mode === 'domestic' ? 'radio.loading_domestic' : 'radio.loading_world')}
                </div>
            )}
            {!panelOpen && status === RequestStatus.Error && !hasDirectory && (
                <div className="p-radio-explorer__status is-error">
                    <AlertTriangle size={26} />
                    <span>{t('radio.load_error')}</span>
                    <button type="button" onClick={retryDirectory}>
                        {t('common.retry')}
                    </button>
                </div>
            )}
            {!panelOpen && status === RequestStatus.Done && !stations.length && (
                <div className="p-radio-explorer__status" role="status">
                    {t(
                        mode === 'domestic' && domesticCategory === 'bilingual'
                            ? 'radio.bilingual_empty'
                            : 'radio.empty',
                    )}
                </div>
            )}

            {webglLost && (
                <div className="p-radio-explorer__status is-error">
                    <AlertTriangle size={26} />
                    <span>{t('radio.webgl_lost')}</span>
                </div>
            )}

            <footer className="p-radio-explorer__bottom">
                <span className="p-radio-explorer__directory-label">{directoryLabel}</span>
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
                        role="group"
                        aria-label={t('radio.categories')}
                        onScroll={checkScrollBounds}
                    >
                        {mode === 'domestic'
                            ? DOMESTIC_FILTERS.map((category) => (
                                  <button
                                      type="button"
                                      key={category}
                                      aria-pressed={domesticCategory === category}
                                      aria-expanded={
                                          categoryListOpen && domesticCategory === category
                                      }
                                      aria-controls={
                                          categoryListOpen && domesticCategory === category
                                              ? STATION_PANEL_ID
                                              : undefined
                                      }
                                      className={
                                          domesticCategory === category ? 'is-active' : undefined
                                      }
                                      onClick={(event) =>
                                          handleDomesticCategoryClick(category, event.currentTarget)
                                      }
                                  >
                                      {category === 'all'
                                          ? ALL_STATIONS
                                          : t(`radio.category_${category}`)}
                                  </button>
                              ))
                            : GENRE_FILTERS.map((genre) => (
                                  <button
                                      type="button"
                                      key={genre}
                                      aria-pressed={activeGenre === genre}
                                      aria-expanded={categoryListOpen && activeGenre === genre}
                                      aria-controls={
                                          categoryListOpen && activeGenre === genre
                                              ? STATION_PANEL_ID
                                              : undefined
                                      }
                                      className={activeGenre === genre ? 'is-active' : undefined}
                                      onClick={(event) =>
                                          handleGenreChipClick(genre, event.currentTarget)
                                      }
                                  >
                                      {genre}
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
        </div>
    );
}
