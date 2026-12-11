export interface INeteaseUserProfile {
    userId: string;
    /** 可能为空，由渲染层按当前语言兜底 */
    nickname: string;
    avatarUrl: string;
    vipType?: number;
    signature?: string;
    accountHint?: string;
}

export interface INeteaseAccountStatus {
    connected: boolean;
    profile: INeteaseUserProfile | null;
    /** 原生会话版本，用于丢弃换号或退出后的在途数据，不含凭据。 */
    sessionId?: string;
    unavailable?: boolean;
}

export interface INeteaseMediaSource {
    url: string;
    /** 已换算为应用音质键 */
    quality: IMusic.IQualityKey;
    headers?: Record<string, string>;
}

export interface INeteaseLyricResult {
    rawLrc?: string;
    translation?: string;
    /** 网易云逐字歌词 YRC 原文 */
    yrc?: string;
    /** 网易云音译歌词（romalrc） */
    romanization?: string;
}

export interface INeteaseRadarResult {
    playlistId?: string;
    title?: string;
    description?: string;
    artwork?: string;
    songs: IMusic.IMusicItem[];
}

export interface INeteasePlaylist {
    id: string;
    name: string;
    creator: string;
    songCount?: number;
    artwork: string;
}

export interface INeteasePlaylistPage {
    items: INeteasePlaylist[];
    nextOffset: number | null;
}

export interface INeteasePlaylistDetail {
    title: string;
    trackIds: string[];
}

/** 网易云账号渲染层接口 */
export interface INeteaseAccountBridge {
    getStatus(force?: boolean): Promise<INeteaseAccountStatus>;
    openLogin(): Promise<'connected' | 'cancelled'>;
    closeLogin(): Promise<void>;
    logout(): Promise<boolean>;
    getDailyRecommendSongs(sessionId: string): Promise<IMusic.IMusicItem[]>;
    getPrivateRadarSongs(sessionId: string): Promise<INeteaseRadarResult>;
    getUserPlaylists(sessionId: string, offset: number): Promise<INeteasePlaylistPage>;
    getPlaylistDetail(sessionId: string, playlistId: string): Promise<INeteasePlaylistDetail>;
    getPlaylistSongs(sessionId: string, ids: string[]): Promise<IMusic.IMusicItem[]>;
    getMusicUrl(songId: string, quality?: IMusic.IQualityKey): Promise<INeteaseMediaSource | null>;
    getLyric(songId: string): Promise<INeteaseLyricResult | null>;
    onStatusChanged(callback: (status: INeteaseAccountStatus) => void): () => void;
}
