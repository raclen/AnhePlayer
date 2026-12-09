import { useEffect, useMemo } from 'react';
import { atom, getDefaultStore } from 'jotai/vanilla';
import { useAtomValue } from 'jotai/react';
import {
    DOMESTIC_RADIO_PLATFORM,
    RADIO_BROWSER_PLATFORM,
    isRadioPlatform,
    isRadioStation,
    snapshotRadioStation,
    type IRadioStation,
    type RadioPlatform,
} from '@common/radioBrowser';
import logger from '@infra/logger/renderer';
import { musicSheetStore } from '@infra/tauriBridge/bridges/data/musicSheetStore';
import { asyncKV } from '@renderer/common/kvStore';
import { createLocalRadioStationList } from './localStationList';

type FavoriteKey = 'domesticRadioFavorites' | 'globalRadioFavorites';
type StationIdentity = Pick<IMedia.IMediaBase, 'platform' | 'id'>;

function createFavorites(key: FavoriteKey, platform: RadioPlatform) {
    return createLocalRadioStationList(key, platform, {
        async read() {
            await musicSheetStore.migrateLegacyRadioFavorites();
            return asyncKV.get(key);
        },
    });
}

const favorites = {
    [DOMESTIC_RADIO_PLATFORM]: createFavorites('domesticRadioFavorites', DOMESTIC_RADIO_PLATFORM),
    [RADIO_BROWSER_PLATFORM]: createFavorites('globalRadioFavorites', RADIO_BROWSER_PLATFORM),
};
const store = getDefaultStore();
const notFavoriteAtom = atom(false);

function reportStorageFailure(error: unknown) {
    logger.warn(
        '[radioFavorites] 访问本机电台收藏失败',
        error instanceof Error ? error.name : '未知',
    );
}

export function loadRadioFavorites(platform: RadioPlatform): Promise<void> {
    return favorites[platform].load().catch(reportStorageFailure);
}

export function useRadioFavorites(platform: RadioPlatform): IRadioStation[] {
    useEffect(() => {
        void loadRadioFavorites(platform);
    }, [platform]);
    return useAtomValue(favorites[platform].listAtom);
}

export function useRadioIsFavorite(item: StationIdentity | null): boolean {
    const platform = item?.platform;
    const radioPlatform = isRadioPlatform(platform) ? platform : undefined;
    const id = item?.id;
    useEffect(() => {
        if (radioPlatform) void loadRadioFavorites(radioPlatform);
    }, [radioPlatform]);
    const favoriteAtom = useMemo(
        () =>
            radioPlatform && id
                ? atom((get) =>
                      get(favorites[radioPlatform].listAtom).some((station) => station.id === id),
                  )
                : notFavoriteAtom,
        [radioPlatform, id],
    );
    return useAtomValue(favoriteAtom);
}

export function isRadioFavorite(item: StationIdentity): boolean {
    return (
        isRadioPlatform(item.platform) &&
        store.get(favorites[item.platform].listAtom).some(({ id }) => id === item.id)
    );
}

export function subscribeRadioFavoriteChange(listener: () => void): () => void {
    const subscriptions = Object.values(favorites).map(({ listAtom }) =>
        store.sub(listAtom, listener),
    );
    return () => subscriptions.forEach((unsubscribe) => unsubscribe());
}

export function toggleRadioFavorite(
    item: StationIdentity,
    resolveFull?: () => Promise<unknown>,
): Promise<void> {
    if (!isRadioPlatform(item.platform)) return Promise.resolve();
    return favorites[item.platform]
        .update(async (current) => {
            if (current.some(({ id }) => id === item.id)) {
                return current.filter(({ id }) => id !== item.id);
            }
            const station = isRadioStation(item) ? item : await resolveFull?.();
            if (
                !isRadioStation(station) ||
                station.platform !== item.platform ||
                station.id !== item.id
            ) {
                throw new Error('无法读取电台收藏所需的频道信息');
            }
            return [snapshotRadioStation(station), ...current];
        })
        .catch(reportStorageFailure);
}

export function removeRadioFavorite(
    station: Pick<IRadioStation, 'platform' | 'id'>,
): Promise<void> {
    return favorites[station.platform]
        .update((current) => current.filter(({ id }) => id !== station.id))
        .catch(reportStorageFailure);
}
