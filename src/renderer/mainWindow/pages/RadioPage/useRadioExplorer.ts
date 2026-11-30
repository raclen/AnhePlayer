import { useCallback, useEffect, useRef, useState } from 'react';
import { RequestStatus } from '@common/constant';
import type { IRadioBrowserMusicItem } from '@common/radioBrowser';
import {
    getExploreStations,
    getFacets,
    searchStations,
    type IRadioBrowserFacets,
    type IRadioStationFilters,
    type IRadioStationSearchResult,
} from '@infra/radioBrowser/renderer';

const EMPTY_FACETS: IRadioBrowserFacets = { countries: [], languages: [], tags: [] };

export function useRadioExplorer(filters: IRadioStationFilters) {
    const [stations, setStations] = useState<IRadioBrowserMusicItem[]>([]);
    const [facets, setFacets] = useState<IRadioBrowserFacets>(EMPTY_FACETS);
    const [status, setStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [facetsStatus, setFacetsStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const generationRef = useRef(0);
    const filtersRef = useRef(filters);
    filtersRef.current = filters;
    const filterKey = JSON.stringify(filters);

    const loadStations = useCallback(async (forceGeneration?: number) => {
        const generation = forceGeneration ?? ++generationRef.current;
        setStatus(RequestStatus.Pending);
        try {
            const targetCount = window.innerWidth < 1100 || window.innerHeight < 680 ? 800 : 1200;
            const result = await getExploreStations(filtersRef.current, targetCount);
            if (generation !== generationRef.current) return;
            setStations(result.data);
            setStatus(RequestStatus.Done);
        } catch {
            if (generation !== generationRef.current) return;
            setStatus(RequestStatus.Error);
        }
    }, []);

    useEffect(() => {
        const generation = ++generationRef.current;
        loadStations(generation);
    }, [filterKey, loadStations]);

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

    return {
        stations,
        facets,
        status,
        facetsStatus,
        retry: () => loadStations(),
        retryFacets: () => loadFacets(true),
    };
}

interface IRadioSearchState extends IRadioStationSearchResult {
    query: string;
    status: RequestStatus;
}

export function useRadioSearch(query: string, enabled: boolean) {
    const keyword = enabled ? query.trim() : '';
    const [search, setSearch] = useState<IRadioSearchState | null>(null);
    const requestRef = useRef<symbol | null>(null);

    const loadPage = useCallback(async (query: string, offset: number) => {
        if (requestRef.current) return;
        const request = Symbol();
        requestRef.current = request;
        setSearch((previous) => ({
            query,
            data: offset > 0 && previous?.query === query ? previous.data : [],
            nextOffset: offset,
            isEnd: false,
            status: RequestStatus.Pending,
        }));

        try {
            const page = await searchStations({ query }, offset);
            if (requestRef.current !== request) return;
            setSearch((previous) => {
                if (previous?.query !== query) return previous;
                const stations = new Map(
                    [...previous.data, ...page.data].map((station) => [station.id, station]),
                );
                return { ...page, query, data: [...stations.values()], status: RequestStatus.Done };
            });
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
    const status = current?.status ?? (keyword ? RequestStatus.Pending : RequestStatus.Idle);
    const canLoadMore =
        !!current && !current.isEnd && (current.nextOffset > 0 || status === RequestStatus.Error);

    return {
        results: current?.data ?? [],
        status,
        canLoadMore,
        loadMore: () => {
            if (current && canLoadMore && status !== RequestStatus.Pending) {
                void loadPage(keyword, current.nextOffset);
            }
        },
    };
}
