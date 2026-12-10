/**
 * pluginManager — React Hooks
 *
 * 提供插件状态的 React Hook 封装，组件直接使用 hook 订阅状态，
 * 不再需要手动操作 atom。
 *
 * 基础 Hook：
 *   usePlugins()      — 插件 delegate 列表
 *   usePluginMeta()   — 全量插件 meta
 *
 * 派生 Hook（内建 useMemo，自动窄化依赖）：
 *   useSortedSupportedPlugins(method)       — 支持指定方法的插件（按 order 排序）
 *   useSortedSearchablePlugins(searchType?) — 支持搜索的插件（可选按搜索类型过滤，按 order 排序）
 */

import { useMemo } from 'react';
import { useAtomValue } from 'jotai/react';
import { LOCAL_PLUGIN_HASH } from '@common/constant';
import {
    pluginsAtom,
    pluginLoadFailuresAtom,
    pluginMetaAtom,
    pluginAvailabilityAtom,
    activeSourceHashAtom,
} from './store';
import { sortByPluginOrder } from '../common/sortByOrder';

// ─── 基础 Hooks ───

/** 订阅插件列表 */
export const usePlugins = () => useAtomValue(pluginsAtom);

/** 订阅管理页的脚本加载失败记录 */
export const usePluginLoadFailures = () => useAtomValue(pluginLoadFailuresAtom);

/** 订阅插件 meta */
export const usePluginMeta = () => useAtomValue(pluginMetaAtom);

/** 订阅音源可用性检测结果（按 hash 索引） */
export const usePluginAvailability = () => useAtomValue(pluginAvailabilityAtom);

/** 订阅当前激活的音源哈希 */
export const useActiveSourceHash = () => useAtomValue(activeSourceHashAtom);

// ─── 派生 Hooks ───
// 注意：派生 hook 同时订阅 pluginsAtom 和 pluginMetaAtom，
// 任一更新都会触发 re-render + useMemo 重算。如果成为性能瓶颈，
// 可改用 jotai derived atom 做细粒度选择。目前场景下开销可忽略。

/**
 * 获取支持指定方法的插件列表（按 meta.order 排序）。
 *
 * @param featureMethod - 插件实例方法名
 * @param enabledOnly - 仅返回已启用的插件（默认 true）
 */
export function useSortedSupportedPlugins(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
    enabledOnly = true,
): IPlugin.IPluginDelegate[] {
    const plugins = useAtomValue(pluginsAtom);
    const meta = useAtomValue(pluginMetaAtom);

    return useMemo(
        () =>
            sortByPluginOrder(
                plugins.filter(
                    (p) =>
                        p.supportedMethod.includes(featureMethod) &&
                        (!enabledOnly || meta[p.hash]?.enabled !== false),
                ),
                meta,
            ),
        [plugins, meta, featureMethod, enabledOnly],
    );
}

/**
 * 获取支持指定方法的插件，并按平台去重。
 *
 * 多音源同时启用时，同一个平台可能被多个脚本重复声明。排行榜、热门歌单
 * 这类以平台为维度的页面只应展示一个入口，优先选择当前激活音源。
 */
export function useSortedSupportedPluginsByPlatform(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
    enabledOnly = true,
): IPlugin.IPluginDelegate[] {
    const plugins = useSortedSupportedPlugins(featureMethod, enabledOnly);
    const activeSourceHash = useAtomValue(activeSourceHashAtom);

    return useMemo(
        () => dedupePluginsByPlatform(plugins, activeSourceHash),
        [plugins, activeSourceHash],
    );
}

/** 平台归一键：优先使用洛雪来源代码，避免「QQ 音乐」「QQ音乐」被当成两个平台。 */
function pluginPlatformKey(plugin: IPlugin.IPluginDelegate): string {
    return (plugin.lxSourceKey || plugin.platform || plugin.hash)
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '');
}

/**
 * 按平台去重，保留排序后的首次出现位置；同平台优先当前激活音源。
 * 抽成纯函数，便于非 UI 测试覆盖。
 */
export function dedupePluginsByPlatform(
    plugins: IPlugin.IPluginDelegate[],
    activeSourceHash = '',
): IPlugin.IPluginDelegate[] {
    const selected = new Map<string, IPlugin.IPluginDelegate>();
    for (const plugin of plugins) {
        const key = pluginPlatformKey(plugin);
        const current = selected.get(key);
        if (!current) {
            selected.set(key, plugin);
            continue;
        }
        if (plugin.sourceHash === activeSourceHash && current.sourceHash !== activeSourceHash) {
            selected.set(key, plugin);
        }
    }
    return [...selected.values()];
}

/**
 * 获取支持搜索功能的插件列表（按 meta.order 排序）。
 *
 * @param supportedSearchType - 可选，限定搜索类型（music / album / artist / sheet）
 * @param enabledOnly - 仅返回已启用的插件（默认 true）
 */
export function useSortedSearchablePlugins(
    supportedSearchType?: IMedia.SupportMediaType,
    enabledOnly = true,
): IPlugin.IPluginDelegate[] {
    const plugins = useAtomValue(pluginsAtom);
    const meta = useAtomValue(pluginMetaAtom);

    return useMemo(
        () =>
            sortByPluginOrder(
                plugins
                    .filter(
                        (p) =>
                            p.supportedMethod.includes('search') &&
                            (!enabledOnly || meta[p.hash]?.enabled !== false),
                    )
                    .filter((p) =>
                        supportedSearchType && p.supportedSearchType
                            ? p.supportedSearchType.includes(supportedSearchType)
                            : true,
                    ),
                meta,
            ),
        [plugins, meta, supportedSearchType, enabledOnly],
    );
}

export const PLATFORM_LABEL_MAP: Record<string, string> = {
    kw: '酷我音乐',
    kg: '酷狗音乐',
    tx: 'QQ音乐',
    wy: '网易云音乐',
    mg: '咪咕音乐',
    qs: '汽水',
    qishui: '汽水',
    bili: 'B站',
    local: '本地音乐',
};

export interface ISourceGroup {
    sourceHash: string;
    name: string;
    version?: string;
    author?: string;
    description?: string;
    platformKeys: string[];
    platformNames: string[];
    supportedMethods: string[];
    srcUrl?: string;
    delegates: IPlugin.IPluginDelegate[];
    isActive: boolean;
    enabled: boolean;
    order: number;
}

/**
 * 获取以「音源（脚本包）」为维度的多音源分组列表（对齐移动端多音源结构）
 */
export function useSourceGroups(): ISourceGroup[] {
    const plugins = useAtomValue(pluginsAtom);
    const meta = useAtomValue(pluginMetaAtom);
    const activeSourceHash = useAtomValue(activeSourceHashAtom);

    return useMemo(() => {
        // 只排除内置本地插件，音源包声明的本地平台仍需展示和检测。
        const customPlugins = plugins.filter((p) => p.hash !== LOCAL_PLUGIN_HASH);

        // 按 sourceHash 分组
        const groupMap = new Map<string, IPlugin.IPluginDelegate[]>();
        for (const p of customPlugins) {
            const sh = p.sourceHash || p.hash.split(':')[0] || p.hash;
            const list = groupMap.get(sh) || [];
            list.push(p);
            groupMap.set(sh, list);
        }

        const groups: ISourceGroup[] = [];
        for (const [sourceHash, delegates] of groupMap.entries()) {
            const first = delegates[0];
            const name = first.sourceName || '自定义音源';
            const version = first.version;
            const author = first.author;
            const description = first.description;
            const platformKeys = delegates.map((d) => d.platform);
            const platformNames = delegates.map(
                (d) => PLATFORM_LABEL_MAP[d.platform] || d.platform,
            );
            const supportedMethods = Array.from(
                new Set(delegates.flatMap((d) => d.supportedMethod || [])),
            );
            const srcUrl = delegates.find((d) => d.srcUrl)?.srcUrl;
            const enabled = delegates.some((d) => meta[d.hash]?.enabled !== false);
            const isActive = enabled && sourceHash === activeSourceHash;
            const order = Math.min(...delegates.map((d) => meta[d.hash]?.order ?? 999999));

            groups.push({
                sourceHash,
                name,
                version,
                author,
                description,
                platformKeys,
                platformNames,
                supportedMethods,
                srcUrl,
                delegates,
                isActive,
                enabled,
                order,
            });
        }

        // 激活的音源排在前面，其余按 order 排序
        return groups.sort((a, b) => {
            if (a.isActive && !b.isActive) return -1;
            if (!a.isActive && b.isActive) return 1;
            return a.order - b.order;
        });
    }, [plugins, meta, activeSourceHash]);
}
