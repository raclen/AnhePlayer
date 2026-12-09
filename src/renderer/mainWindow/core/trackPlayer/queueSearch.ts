import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';

export interface QueueSearchEntry {
    item: IMusicItemSlim;
    index: number;
}

const normalizeSearchText = (value: string) => value.normalize('NFKC').toLowerCase();

/** 筛选只改变抽屉视图；保留真实队列下标和重复曲目。 */
export function filterQueueEntries(
    queue: readonly IMusicItemSlim[],
    query: string,
): QueueSearchEntry[] {
    const terms = normalizeSearchText(query).trim().split(/\s+/).filter(Boolean);
    const results: QueueSearchEntry[] = [];
    for (let index = 0; index < queue.length; index++) {
        const item = queue[index];
        if (terms.length) {
            const searchable = normalizeSearchText(`${item.title} ${item.artist ?? ''}`);
            if (!terms.every((term) => searchable.includes(term))) continue;
        }
        results.push({ item, index });
    }
    return results;
}
