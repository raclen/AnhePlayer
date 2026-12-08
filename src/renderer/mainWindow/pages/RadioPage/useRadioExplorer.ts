import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RequestStatus } from '@common/constant';
import type { IRadioStation, RadioMode } from '@common/radioBrowser';
import type { IDomesticRadioDirectory } from '@infra/radio/domestic';
import {
    filterDomesticStations,
    getDomesticSeedStations,
    usesDomesticOnlineDirectory,
    type DomesticRadioFilter,
} from '@infra/radio/domesticCatalog';
import type { IRadioDirectoryResult } from '@infra/radioBrowser/directoryCache';
import type { IRadioStationFilters } from '@infra/radioBrowser/renderer';

const EMPTY_STATIONS: IRadioStation[] = [];
const DOMESTIC_SEARCH_PAGE_SIZE = 40;

interface IExploreState {
    filters: IRadioStationFilters;
    status: RequestStatus;
    result?: IRadioDirectoryResult;
}

interface IRadioExplorer {
    stations: IRadioStation[];
    domesticFavoriteCandidates?: IRadioStation[];
    status: RequestStatus;
    cachedAt?: number;
    hasDirectory: boolean;
    retry: () => Promise<void>;
}

function useInternationalExplorer(filters: IRadioStationFilters, enabled: boolean): IRadioExplorer {
    const [explore, setExplore] = useState<IExploreState>();
    const generationRef = useRef(0);

    const loadStations = useCallback(
        async (force = false) => {
            if (!enabled) return;
            const generation = ++generationRef.current;
            setExplore((previous) => ({
                filters,
                status: RequestStatus.Pending,
                result: previous?.filters === filters ? previous.result : undefined,
            }));
            try {
                const { getExploreStations } = await import('@infra/radioBrowser/renderer');
                if (generation !== generationRef.current) return;
                const result = await getExploreStations(filters, {
                    force,
                    onCached: (cached) => {
                        if (generation !== generationRef.current) return;
                        setExplore((previous) =>
                            previous?.result
                                ? previous
                                : { filters, result: cached, status: RequestStatus.Pending },
                        );
                    },
                });
                if (generation !== generationRef.current) return;
                setExplore((previous) => ({
                    filters,
                    result: result.refreshFailed && previous?.result ? previous.result : result,
                    status: result.refreshFailed ? RequestStatus.Error : RequestStatus.Done,
                }));
            } catch {
                if (generation !== generationRef.current) return;
                setExplore((previous) => ({
                    filters,
                    status: RequestStatus.Error,
                    result: previous?.result,
                }));
            }
        },
        [enabled, filters],
    );

    useEffect(() => {
        void loadStations();
        return () => {
            generationRef.current++;
        };
    }, [loadStations]);

    const current = enabled && explore?.filters === filters ? explore : undefined;
    return {
        stations: current?.result?.data ?? EMPTY_STATIONS,
        cachedAt: current?.result?.cachedAt,
        hasDirectory: !!current?.result,
        status: current?.status ?? RequestStatus.Pending,
        retry: () => loadStations(true),
    };
}

function useDomesticExplorer(
    region: string,
    category: DomesticRadioFilter,
    enabled: boolean,
): IRadioExplorer {
    const onlineEnabled = enabled && usesDomesticOnlineDirectory(region, category);
    const [directory, setDirectory] = useState<{
        category: DomesticRadioFilter;
        result?: IDomesticRadioDirectory;
        status: RequestStatus;
    }>();
    const requestRef = useRef<AbortController | null>(null);

    const retry = useCallback(async () => {
        if (!onlineEnabled || requestRef.current) return;
        const controller = new AbortController();
        const { signal } = controller;
        requestRef.current = controller;
        setDirectory((current) => ({
            category,
            result: current?.category === category ? current.result : undefined,
            status: RequestStatus.Pending,
        }));
        try {
            const { loadDomesticDirectory } = await import('@infra/radio/domestic');
            const result = await loadDomesticDirectory(category, signal);
            if (!signal.aborted) setDirectory({ category, result, status: RequestStatus.Done });
        } catch {
            if (!signal.aborted) {
                setDirectory((current) => ({
                    category,
                    result: current?.category === category ? current.result : undefined,
                    status: RequestStatus.Error,
                }));
            }
        } finally {
            if (requestRef.current === controller) requestRef.current = null;
        }
    }, [category, onlineEnabled]);

    useEffect(() => {
        if (onlineEnabled) void retry();
        else setDirectory(undefined);
        return () => {
            requestRef.current?.abort();
            requestRef.current = null;
        };
    }, [onlineEnabled, retry]);

    const current = onlineEnabled && directory?.category === category ? directory : undefined;
    const onlineStations = current?.result?.stations;
    // 网络台是内置目录，不受设置里的地区筛选影响。
    const stationRegion = category === 'network' ? '' : region;
    const stations = useMemo(
        () =>
            enabled
                ? filterDomesticStations(
                      onlineStations ?? getDomesticSeedStations(category),
                      stationRegion,
                  )
                : EMPTY_STATIONS,
        [category, enabled, onlineStations, stationRegion],
    );
    return {
        stations,
        domesticFavoriteCandidates: current?.result?.favoriteCandidates,
        hasDirectory: !onlineEnabled || !!onlineStations || stations.length > 0,
        status: onlineEnabled ? (current?.status ?? RequestStatus.Pending) : RequestStatus.Done,
        retry,
    };
}

export function useRadioExplorer(
    mode: RadioMode,
    filters: IRadioStationFilters,
    region: string,
    category: DomesticRadioFilter,
) {
    const international = useInternationalExplorer(filters, mode === 'international');
    const domestic = useDomesticExplorer(region, category, mode === 'domestic');
    return mode === 'domestic' ? domestic : international;
}

interface ISearchPage extends IRadioDirectoryResult {
    offset: number;
}

interface IRadioSearchState {
    query: string;
    filters: IRadioStationFilters;
    offset: number;
    pages: ISearchPage[];
    status: RequestStatus;
}

function useInternationalRadioSearch(
    query: string,
    enabled: boolean,
    filters: IRadioStationFilters,
    browse: boolean,
) {
    const keyword = enabled ? query.trim().slice(0, 120) : '';
    const shouldLoad = enabled && (browse || !!keyword);
    const [search, setSearch] = useState<IRadioSearchState | null>(null);
    const requestRef = useRef<symbol | null>(null);

    const loadPage = useCallback(
        async (query: string, offset: number, force = false) => {
            if (requestRef.current) return;
            const request = Symbol();
            requestRef.current = request;
            setSearch((previous) => ({
                query,
                filters,
                offset,
                pages:
                    previous?.query === query && previous.filters === filters ? previous.pages : [],
                status: RequestStatus.Pending,
            }));

            const apply = (result: IRadioDirectoryResult, status: RequestStatus) => {
                if (requestRef.current !== request) return;
                setSearch((previous) => {
                    if (
                        previous?.query !== query ||
                        previous.filters !== filters ||
                        previous.offset !== offset
                    )
                        return previous;
                    const hasPage = previous.pages.some((page) => page.offset === offset);
                    if (result.cachedAt !== undefined && hasPage) return { ...previous, status };
                    return {
                        ...previous,
                        pages: [
                            ...previous.pages.filter((page) => page.offset < offset),
                            { ...result, offset },
                        ],
                        status,
                    };
                });
            };

            try {
                const { searchStations } = await import('@infra/radioBrowser/renderer');
                if (requestRef.current !== request) return;
                const result = await searchStations({ ...filters, query }, offset, {
                    force,
                    onCached: (cached) => apply(cached, RequestStatus.Pending),
                });
                apply(result, result.refreshFailed ? RequestStatus.Error : RequestStatus.Done);
            } catch {
                if (requestRef.current !== request) return;
                setSearch((previous) => previous && { ...previous, status: RequestStatus.Error });
            } finally {
                if (requestRef.current === request) requestRef.current = null;
            }
        },
        [filters],
    );

    useEffect(() => {
        setSearch(null);
        if (!shouldLoad) return;
        const timer = setTimeout(() => void loadPage(keyword, 0), keyword ? 260 : 0);
        return () => {
            clearTimeout(timer);
            requestRef.current = null;
        };
    }, [keyword, loadPage, shouldLoad]);

    const current =
        shouldLoad && search?.query === keyword && search.filters === filters ? search : null;
    const pages = current?.pages;
    const results = useMemo(() => {
        if (!pages?.length) return EMPTY_STATIONS;
        const stations = new Map<string, IRadioStation>();
        for (const page of pages) {
            for (const station of page.data) {
                if (!stations.has(station.id)) stations.set(station.id, station);
            }
        }
        return [...stations.values()];
    }, [pages]);
    const cachedAt = pages?.reduce<number | undefined>((oldest, { cachedAt }) => {
        if (cachedAt === undefined) return oldest;
        return oldest === undefined ? cachedAt : Math.min(oldest, cachedAt);
    }, undefined);
    const status = current?.status ?? (shouldLoad ? RequestStatus.Pending : RequestStatus.Idle);
    const nextOffset = pages?.[pages.length - 1]?.nextOffset;
    const canLoadMore = nextOffset != null && !!current && nextOffset > current.offset;

    return {
        results,
        navigationStations: results,
        status,
        loadingMore: !!current?.offset && status === RequestStatus.Pending,
        cachedAt,
        hasDirectory: !!pages?.length,
        canLoadMore,
        retry: () => current && loadPage(keyword, current.offset, true),
        loadMore: () => {
            if (nextOffset != null && canLoadMore && status !== RequestStatus.Pending) {
                void loadPage(keyword, nextOffset);
            }
        },
    };
}

function useDomesticRadioSearch(
    query: string,
    enabled: boolean,
    region: string,
    category: DomesticRadioFilter,
    directory: IRadioExplorer,
) {
    const term = enabled ? query.trim().slice(0, 120) : '';
    const { stations, status, hasDirectory, retry } = directory;
    const matches = useMemo(
        () =>
            enabled
                ? term
                    ? filterDomesticStations(stations, '', term)
                    : stations
                : EMPTY_STATIONS,
        [enabled, stations, term],
    );
    const scope = `${region}:${category}`;
    const [page, setPage] = useState({ term: '', scope: '', limit: DOMESTIC_SEARCH_PAGE_SIZE });
    const limit =
        page.term === term && page.scope === scope ? page.limit : DOMESTIC_SEARCH_PAGE_SIZE;
    return {
        results: useMemo(() => matches.slice(0, limit), [matches, limit]),
        navigationStations: matches,
        status: enabled ? status : RequestStatus.Idle,
        loadingMore: false,
        cachedAt: directory.cachedAt,
        hasDirectory,
        canLoadMore: limit < matches.length,
        retry,
        loadMore: () => setPage({ term, scope, limit: limit + DOMESTIC_SEARCH_PAGE_SIZE }),
    };
}

export function useRadioStationList(
    query: string | null,
    mode: RadioMode,
    directory: IRadioExplorer,
    region: string,
    category: DomesticRadioFilter,
    filters: IRadioStationFilters,
    browse = false,
) {
    const domestic = useDomesticRadioSearch(
        query ?? '',
        query !== null && mode === 'domestic',
        region,
        category,
        directory,
    );
    const international = useInternationalRadioSearch(
        query ?? '',
        query !== null && mode === 'international',
        filters,
        browse,
    );
    return mode === 'domestic' ? domestic : international;
}
