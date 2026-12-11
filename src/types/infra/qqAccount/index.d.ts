export interface IQqUserProfile {
    userId: string;
    nickname: string;
    avatarUrl: string;
}

export interface IQqAccountStatus {
    connected: boolean;
    profile: IQqUserProfile | null;
}

/** 三种入口均由 QQ 音乐官方网页产生授权与回调 */
export type QqLoginMethod = 'qq-qr' | 'wechat-qr' | 'web';

/** 「我的歌单」列表项；不包含任何账号凭据或播放地址 */
export interface IQqPlaylistItem {
    id: string;
    name: string;
    creator?: string;
    songCount?: number;
    artwork?: string;
}

export interface IQqPlaylistPage {
    items: IQqPlaylistItem[];
    /** null 表示明确到底；undefined 表示服务端未提供下一页游标 */
    nextOffset?: number | null;
}

export interface IQqPlaylistSongs {
    title?: string;
    songs: IMusic.IMusicItem[];
    /** null 表示明确到底；undefined 表示服务端未提供下一页游标 */
    nextOffset?: number | null;
}

export interface IQqPlaylistsParams {
    /** false = 我创建的；true = 我收藏的 */
    collected: boolean;
    offset: number;
    /** 发起请求时的会话用户 ID，用于阻止跨账号旧响应回填 */
    expectedUserId: string;
}

export interface IQqPlaylistSongsParams {
    playlistId: string;
    offset: number;
    /** 发起请求时的会话用户 ID，用于阻止跨账号旧响应回填 */
    expectedUserId: string;
}

/** QQ 音乐账号渲染层接口 */
export interface IQqAccountBridge {
    getStatus(force?: boolean): Promise<IQqAccountStatus>;
    openLogin(method?: QqLoginMethod): Promise<'connected' | 'cancelled'>;
    logout(): Promise<boolean>;
    getRecommendations(expectedUserId: string): Promise<IMusic.IMusicItem[]>;
    getPlaylists(params: IQqPlaylistsParams): Promise<IQqPlaylistPage>;
    getPlaylistSongs(params: IQqPlaylistSongsParams): Promise<IQqPlaylistSongs>;
    onStatusChanged(callback: (status: IQqAccountStatus) => void): () => void;
}
