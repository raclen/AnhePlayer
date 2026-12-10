/**
 * TrackPlayer 模块内部类型
 */
import type LyricParser from '@common/lyricParser';
import type { IParsedLrcItem } from '@common/lyricParser';

export interface ICurrentLyric {
    parser?: LyricParser;
    currentLrc?: IParsedLrcItem;
}

export interface IPlayOptions {
    restartOnSameMedia?: boolean;
    /** 仅自然接播使用，用于衡量曲终到实际起播的间隔。 */
    autoAdvanceAt?: number;
}

/** 播放器内部解析后的音源，补充插件协议不表达的传输信息。 */
export interface IResolvedMediaSource extends IPlugin.IMediaSourceResult {
    isHls?: boolean;
    publicOnly?: boolean;
    sourcePlatform?: string;
    /** 仅内置本地媒体缓存使用；播放器卸载该地址后释放文件。 */
    releaseLocalCache?: () => void;
}
