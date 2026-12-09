import { useEffect } from 'react';
import { useAtomValue } from 'jotai/react';
import {
    DOMESTIC_RADIO_PLATFORM,
    RADIO_BROWSER_PLATFORM,
    isRadioStation,
    snapshotRadioStation,
    snapshotRadioStationList,
    type IRadioStation,
    type RadioPlatform,
} from '@common/radioBrowser';
import logger from '@infra/logger/renderer';
import { createLocalRadioStationList } from '@infra/radio/localStationList';
import { asyncKV, type IAsyncKVEntry } from '@renderer/common/kvStore';

const HARD_LIMIT = 200;
const HISTORY_KEYS = {
    [DOMESTIC_RADIO_PLATFORM]: 'domesticRadioHistory',
    [RADIO_BROWSER_PLATFORM]: 'globalRadioHistory',
} as const;

let migration: Promise<void> | undefined;

function migrateHistory(): Promise<void> {
    return (migration ??= (async () => {
        const legacy = await asyncKV.get('radioHistory');
        if (legacy === undefined) return;
        const entries: IAsyncKVEntry[] = [];
        for (const platform of [DOMESTIC_RADIO_PLATFORM, RADIO_BROWSER_PLATFORM] as const) {
            const key = HISTORY_KEYS[platform];
            // 已存在的空列表也算迁移完成，避免旧记录在清空后被恢复。
            if ((await asyncKV.get(key)) === undefined) {
                entries.push([key, snapshotRadioStationList(legacy, platform, HARD_LIMIT)]);
            }
        }
        await asyncKV.setMany(entries, ['radioHistory']);
    })().catch((error: unknown) => {
        migration = undefined;
        throw error;
    }));
}

function createHistory(platform: RadioPlatform) {
    const key = HISTORY_KEYS[platform];
    return createLocalRadioStationList(key, platform, {
        async read() {
            await migrateHistory();
            return asyncKV.get(key);
        },
        limit: HARD_LIMIT,
    });
}

const histories = {
    [DOMESTIC_RADIO_PLATFORM]: createHistory(DOMESTIC_RADIO_PLATFORM),
    [RADIO_BROWSER_PLATFORM]: createHistory(RADIO_BROWSER_PLATFORM),
};

function reportStorageFailure(error: unknown) {
    logger.warn(
        '[radioHistory] 访问本机收听历史失败',
        error instanceof Error ? error.name : '未知',
    );
}

export async function addToRadioHistory(station: IRadioStation): Promise<void> {
    if (!isRadioStation(station)) return;
    const snapshot = snapshotRadioStation(station);
    await histories[station.platform]
        .update((current) =>
            [snapshot, ...current.filter(({ id }) => id !== snapshot.id)].slice(0, HARD_LIMIT),
        )
        .catch(reportStorageFailure);
}

export function removeFromRadioHistory(station: Pick<IRadioStation, 'platform' | 'id'>) {
    return histories[station.platform]
        .update((current) => current.filter(({ id }) => id !== station.id))
        .catch(reportStorageFailure);
}

export function clearRadioHistory(platform: RadioPlatform): Promise<void> {
    return histories[platform].update(() => []).catch(reportStorageFailure);
}

export function useRadioHistory(platform: RadioPlatform): IRadioStation[] {
    const history = histories[platform];
    useEffect(() => {
        void history.load().catch(reportStorageFailure);
    }, [history]);
    return useAtomValue(history.listAtom);
}
