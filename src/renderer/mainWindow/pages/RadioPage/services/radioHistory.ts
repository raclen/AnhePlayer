/**
 * RadioHistory — 电台收听历史记录服务
 *
 * 存储层：IndexedDB（通过 asyncKV），只保存频道标识和展示元数据。
 * 内存层：jotai atom，驱动 UI 实时响应。
 * 首次加载会清空换源前的旧历史一次，此后只写入当前来源的可播放频道。
 */
import { useEffect } from 'react';
import { atom, getDefaultStore } from 'jotai';
import { useAtomValue } from 'jotai/react';
import { compositeKey } from '@common/mediaKey';
import { isRadioStation, snapshotRadioStation, type IRadioStation } from '@common/radioBrowser';
import { asyncKV, syncKV } from '@renderer/common/kvStore';
import logger from '@infra/logger/renderer';

const HISTORY_KEY = 'radioHistory';
const HISTORY_CLEARED_KEY = 'radio.historyCleared';
const HARD_LIMIT = 200;
const store = getDefaultStore();
export const radioHistoryAtom = atom<IRadioStation[]>([]);

let loadPromise: Promise<void> | null = null;

async function clearLegacyHistoryOnce(): Promise<void> {
    if (syncKV.get(HISTORY_CLEARED_KEY)) return;
    await asyncKV.remove(HISTORY_KEY);
    syncKV.set(HISTORY_CLEARED_KEY, true);
}

function ensureLoaded(): Promise<void> {
    if (!loadPromise) {
        loadPromise = (async () => {
            await clearLegacyHistoryOnce();
            const list = await asyncKV.get(HISTORY_KEY);
            const stations = Array.isArray(list)
                ? list.filter(isRadioStation).map(snapshotRadioStation)
                : [];
            store.set(radioHistoryAtom, stations.slice(0, HARD_LIMIT));
            if (Array.isArray(list) && stations.length !== list.length) {
                void asyncKV.set(HISTORY_KEY, stations).catch((error) => {
                    logger.warn('[radioHistory] 清理无效历史记录失败', error);
                });
            }
        })().catch((error) => {
            loadPromise = null;
            logger.warn('[radioHistory] 读取历史记录失败', error);
        });
    }
    return loadPromise;
}

function stationKey(station: Pick<IRadioStation, 'platform' | 'id'>): string {
    return compositeKey(station.platform, String(station.id));
}

/** 添加电台到历史记录。去重 + 队首插入 + 截断。 */
export async function addToRadioHistory(station: IRadioStation): Promise<void> {
    if (!isRadioStation(station)) return;

    await ensureLoaded();

    const targetKey = stationKey(station);
    const current = store.get(radioHistoryAtom);
    const filtered = current.filter((item) => stationKey(item) !== targetKey);
    const next = [snapshotRadioStation(station), ...filtered].slice(0, HARD_LIMIT);

    store.set(radioHistoryAtom, next);
    void asyncKV.set(HISTORY_KEY, next).catch((error) => {
        logger.warn('[radioHistory] 保存历史记录失败', error);
    });
}

/** 从电台历史记录中移除指定电台。 */
export async function removeFromRadioHistory(
    station: Pick<IRadioStation, 'platform' | 'id'>,
): Promise<void> {
    await ensureLoaded();

    const targetKey = stationKey(station);
    const current = store.get(radioHistoryAtom);
    const next = current.filter((item) => stationKey(item) !== targetKey);

    store.set(radioHistoryAtom, next);
    void asyncKV.set(HISTORY_KEY, next).catch((error) => {
        logger.warn('[radioHistory] 删除历史记录失败', error);
    });
}

/** 清空电台历史记录。 */
export async function clearRadioHistory(): Promise<void> {
    await ensureLoaded();
    store.set(radioHistoryAtom, []);
    void asyncKV.remove(HISTORY_KEY).catch((error) => {
        logger.warn('[radioHistory] 清空历史记录失败', error);
    });
}

/** React Hook：获取电台历史记录列表。 */
export function useRadioHistory(): IRadioStation[] {
    useEffect(() => {
        void ensureLoaded();
    }, []);
    return useAtomValue(radioHistoryAtom);
}

export { stationKey as radioHistoryStationKey };
