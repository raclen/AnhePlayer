import { compositeKey } from '@common/mediaKey';

/** 参与多选的最小媒体字段 */
export interface SongSelectionItem {
    platform: string;
    id: string;
}

/**
 * 生成跨平台稳定的选择键。
 *
 * 不能直接用歌曲 id：不同平台可能存在相同 id，直接使用会把两首歌
 * 当成同一项，右键菜单、拖拽和全选都会误伤。
 */
export function getSongSelectionKey(item: SongSelectionItem): string {
    return compositeKey(item.platform, String(item.id));
}

/** 收集当前可见列表的全部选择键 */
export function collectVisibleSelectionKeys(items: readonly SongSelectionItem[]): Set<string> {
    const keys = new Set<string>();
    for (const item of items) {
        keys.add(getSongSelectionKey(item));
    }
    return keys;
}

/** 统计当前可见列表中已被选中的行数，过滤掉的歌曲不会计入 */
export function countVisibleSelectedItems(
    items: readonly SongSelectionItem[],
    selectedKeys: ReadonlySet<string>,
): number {
    let count = 0;
    for (const item of items) {
        if (selectedKeys.has(getSongSelectionKey(item))) {
            count += 1;
        }
    }
    return count;
}

/** 根据选择键从当前可见列表解析歌曲，隐藏项不会被误选 */
export function resolveSelectedVisibleItems<T extends SongSelectionItem>(
    items: readonly T[],
    selectedKeys: ReadonlySet<string>,
): T[] {
    return items.filter((item) => selectedKeys.has(getSongSelectionKey(item)));
}

/** 切换单个选择键，返回新集合，避免原地修改受控状态 */
export function toggleSelectionKey(selectedKeys: ReadonlySet<string>, key: string): Set<string> {
    const next = new Set(selectedKeys);
    if (next.has(key)) {
        next.delete(key);
    } else {
        next.add(key);
    }
    return next;
}

/**
 * 选中当前可见列表的连续区间。
 *
 * 索引基于当前 data（即过滤后的可见列表），不会跨到被过滤掉的歌曲。
 */
export function selectRangeKeys(
    items: readonly SongSelectionItem[],
    startIndex: number,
    endIndex: number,
    baseKeys: ReadonlySet<string> = new Set<string>(),
): Set<string> {
    const next = new Set(baseKeys);
    if (items.length === 0) {
        return next;
    }

    const from = Math.max(0, Math.min(startIndex, endIndex));
    const to = Math.min(items.length - 1, Math.max(startIndex, endIndex));
    if (from > to) {
        return next;
    }
    for (let i = from; i <= to; i++) {
        next.add(getSongSelectionKey(items[i]));
    }
    return next;
}
