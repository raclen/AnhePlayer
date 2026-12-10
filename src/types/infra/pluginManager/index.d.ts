/**
 * Plugin Manager 模块类型定义
 *
 * 管理插件的安装、卸载、加载、调用等全生命周期。
 */

import type { LxMediaFailure } from '@infra/pluginManager/common/lxRuntime';

/** 插件状态码 */
export const enum PluginStateCode {
    /** 未加载 */
    NotLoaded = 'not-loaded',
    /** 加载中 */
    Loading = 'loading',
    /** 已就绪 */
    Ready = 'ready',
    /** 加载失败 */
    Error = 'error',
}

export type PluginLoadFailureReason =
    | 'read-failed'
    | 'empty-script'
    | 'invalid-script'
    | 'timeout'
    | 'worker-unavailable'
    | 'initialization-failed';

/** 仅用于音源管理页，不是可用于搜索或播放的 delegate。 */
export interface IPluginLoadFailure {
    fileId: string;
    sourceName?: string;
    reason: PluginLoadFailureReason;
}

/** 调用插件方法的参数 */
export interface ICallPluginMethodParams<
    T extends keyof IPlugin.IPluginInstanceMethods = keyof IPlugin.IPluginInstanceMethods,
> {
    /** 插件 hash（标识唯一插件实例）。hash 和 platform 二选一。 */
    hash?: string;
    /** 插件 platform 名称。hash 和 platform 二选一。 */
    platform?: string;
    /** 要调用的方法名 */
    method: T;
    /** 传递给方法的参数列表 */
    args: Parameters<IPlugin.IPluginInstanceMethods[T]>;
    /** 调用方可缩短 Worker 的单次等待时间。 */
    timeoutMs?: number;
    /** 同一 WebView 内取消本次调用，不传给第三方脚本。 */
    signal?: AbortSignal;
}

/** getMediaSource adapter 所需的参数 */
export interface IGetMediaSourceParams {
    /** 音乐项 */
    musicItem: IMusic.IMusicItem;
    /** 初始请求的音质 */
    quality: IMusic.IQualityKey;
    /** 音质偏好顺序（从高到低） */
    qualityOrder: IMusic.IQualityKey[];
    /** 回退策略：higher=向高音质回退, lower=向低音质回退 */
    qualityFallbackOrder: 'higher' | 'lower';
    /** 调用方可将取流纳入更短的总预算（例如可用性检测还要拉流探活）。 */
    budgetMs?: number;
    /** 检测或已完成换源匹配时，只请求指定音源。 */
    exactSource?: boolean;
    /** 默认对短暂网络故障重试一次；限额内刷新地址时可关闭。 */
    retryTransient?: boolean;
    signal?: AbortSignal;
    /** 重定向匹配结束后通知调用方，避免恢复时重复尝试实际正在取流的插件。 */
    onPluginAttempt?: (hash: string) => void;
    /** 只在最终无可用音源时回传脱敏失败详情；保持原有 null 返回协议。 */
    onFailure?: (failure: LxMediaFailure) => void;
}

/** getMediaSource adapter 的返回值 */
export interface IGetMediaSourceResult extends IPlugin.IMediaSourceResult {
    /** 实际获取到的音质 */
    quality: IMusic.IQualityKey;
    /** 跨平台重定向时的实际播放平台。 */
    sourcePlatform?: string;
    /** 实际取流插件，可能与发起请求的插件不同。 */
    resolvedPluginHash?: string;
    /** 跨目录重定向匹配到的目标歌曲，供重新取流时使用。 */
    sourceMusic?: IMusic.IMusicItem;
}

/** 插件缓存数据（供首帧渲染使用） */
export interface IPluginCacheData {
    /** 所有已安装插件的 delegate 列表 */
    plugins: IPlugin.IPluginDelegate[];
}

/** 插件元信息存储结构 */
export type IPluginMetaAll = Record<string, IPlugin.IPluginMeta>;
