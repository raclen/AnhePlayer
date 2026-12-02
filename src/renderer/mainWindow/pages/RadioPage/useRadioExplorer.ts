import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RequestStatus } from '@common/constant';
import type { IRadioBrowserMusicItem } from '@common/radioBrowser';
import type { IRadioDirectoryResult } from '@infra/radioBrowser/directoryCache';
import {
    getExploreStations,
    getFacets,
    searchStations,
    type IRadioBrowserFacets,
    type IRadioStationFilters,
} from '@infra/radioBrowser/renderer';

const EMPTY_FACETS: IRadioBrowserFacets = { countries: [], languages: [], tags: [] };
const EMPTY_STATIONS: IRadioBrowserMusicItem[] = [];

interface IExploreState {
    filters: IRadioStationFilters;
    status: RequestStatus;
    result?: IRadioDirectoryResult;
}

export function useRadioExplorer(filters: IRadioStationFilters) {
    const [explore, setExplore] = useState<IExploreState>();
    const [facets, setFacets] = useState<IRadioBrowserFacets>(EMPTY_FACETS);
    const [facetsStatus, setFacetsStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const generationRef = useRef(0);

    const loadStations = useCallback(
        async (force = false) => {
            const generation = ++generationRef.current;
            setExplore((previous) => ({
                filters,
                status: RequestStatus.Pending,
                result: previous?.filters === filters ? previous.result : undefined,
            }));
            try {
                const targetCount =
                    window.innerWidth < 1100 || window.innerHeight < 680 ? 800 : 1200;
                const result = await getExploreStations(filters, targetCount, {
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
        [filters],
    );

    useEffect(() => {
        void loadStations();
        return () => {
            generationRef.current++;
        };
    }, [loadStations]);

    const loadFacets = useCallback(async (force = false) => {
        setFacetsStatus(RequestStatus.Pending);
        try {
            const result = await getFacets(force);
            setFacets(result);
            setFacetsStatus(result.partial ? RequestStatus.Error : RequestStatus.Done);
        } catch {
            setFacetsStatus(RequestStatus.Error);
        }
    }, []);

    useEffect(() => {
        loadFacets();
    }, [loadFacets]);

    const current = explore?.filters === filters ? explore : undefined;
    return {
        stations: current?.result?.data ?? EMPTY_STATIONS,
        cachedAt: current?.result?.cachedAt,
        hasDirectory: !!current?.result,
        facets,
        status: current?.status ?? RequestStatus.Pending,
        facetsStatus,
        refresh: () => loadStations(true),
        retryFacets: () => loadFacets(true),
    };
}

interface ISearchPage extends IRadioDirectoryResult {
    offset: number;
}

interface IRadioSearchState {
    query: string;
    offset: number;
    pages: ISearchPage[];
    status: RequestStatus;
}

export function useRadioSearch(query: string, enabled: boolean) {
    const keyword = enabled ? query.trim().slice(0, 120) : '';
    const [search, setSearch] = useState<IRadioSearchState | null>(null);
    const requestRef = useRef<symbol | null>(null);

    const loadPage = useCallback(async (query: string, offset: number, force = false) => {
        if (requestRef.current) return;
        const request = Symbol();
        requestRef.current = request;
        setSearch((previous) => ({
            query,
            offset,
            pages: previous?.query === query ? previous.pages : [],
            status: RequestStatus.Pending,
        }));

        const apply = (result: IRadioDirectoryResult, status: RequestStatus) => {
            if (requestRef.current !== request) return;
            setSearch((previous) => {
                if (previous?.query !== query || previous.offset !== offset) return previous;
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
            const result = await searchStations({ query }, offset, {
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
    }, []);

    useEffect(() => {
        setSearch(null);
        if (!keyword) return;
        const timer = setTimeout(() => void loadPage(keyword, 0), 260);
        return () => {
            clearTimeout(timer);
            requestRef.current = null;
        };
    }, [keyword, loadPage]);

    const current = search?.query === keyword ? search : null;
    const pages = current?.pages;
    const results = useMemo(() => {
        if (!pages?.length) return EMPTY_STATIONS;
        const stations = new Map<string, IRadioBrowserMusicItem>();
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
    const status = current?.status ?? (keyword ? RequestStatus.Pending : RequestStatus.Idle);
    const nextOffset = pages?.[pages.length - 1]?.nextOffset;
    const canLoadMore = nextOffset != null && !!current && nextOffset > current.offset;

    return {
        results,
        status,
        loadingMore: !!current?.offset && status === RequestStatus.Pending,
        cachedAt,
        hasDirectory: !!pages?.length,
        canLoadMore,
        refresh: () => keyword && loadPage(keyword, 0, true),
        retry: () => current && loadPage(keyword, current.offset, true),
        loadMore: () => {
            if (nextOffset != null && canLoadMore && status !== RequestStatus.Pending) {
                void loadPage(keyword, nextOffset);
            }
        },
    };
}
