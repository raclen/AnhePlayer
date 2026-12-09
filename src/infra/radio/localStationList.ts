import { atom, getDefaultStore } from 'jotai/vanilla';
import {
    snapshotRadioStationList,
    type IRadioStation,
    type RadioPlatform,
} from '@common/radioBrowser';
import { asyncKV } from '@renderer/common/kvStore';

type StationListKey =
    | 'domesticRadioFavorites'
    | 'globalRadioFavorites'
    | 'domesticRadioHistory'
    | 'globalRadioHistory';

export function createLocalRadioStationList(
    key: StationListKey,
    platform: RadioPlatform,
    {
        read = () => asyncKV.get(key),
        limit,
    }: { read?: () => Promise<unknown>; limit?: number } = {},
) {
    const store = getDefaultStore();
    const listAtom = atom<IRadioStation[]>([]);
    let loading: Promise<void> | undefined;
    let pending = Promise.resolve();

    function load(): Promise<void> {
        return (loading ??= read()
            .then((value) => {
                store.set(listAtom, snapshotRadioStationList(value, platform, limit));
            })
            .catch((error: unknown) => {
                loading = undefined;
                throw error;
            }));
    }

    function update(
        change: (current: IRadioStation[]) => IRadioStation[] | Promise<IRadioStation[]>,
    ): Promise<void> {
        // 按操作顺序落盘；读取或写入失败时不覆盖当前列表。
        const operation = pending.then(async () => {
            await load();
            const current = store.get(listAtom);
            const next = await change(current);
            if (next === current) return;
            await asyncKV.set(key, next);
            store.set(listAtom, next);
        });
        pending = operation.catch(() => {});
        return operation;
    }

    return { listAtom, load, update };
}
