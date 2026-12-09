/** 歌单类型 */
export type MusicSheetType = 'user' | 'system';

/**
 * 歌曲精简信息（列表展示、播放队列）。
 *
 * 对应 `IMusic.IMusicItem` 的本地持久化精简版：
 * - IMusicItem：插件返回的完整歌曲数据（含 url / rawLrc / 任意扩展字段）
 * - IMusicItemSlim：仅保留列表展示所需的 7 个固定字段
 *
 * 完整原始数据通过 `music_items.raw` 列以 JSON 存储，按需读取。
 */
export interface IMusicItemSlim {
    platform: string;
    id: string;
    title: string;
    artist: string;
    album: string;
    duration: number | null;
    artwork: string | null;
    /** 内部标记：该对象为精简版，不含完整 raw 数据 */
    readonly $slim?: true;
}

/**
 * 本地歌单元数据（不含歌曲列表）。
 *
 * 与 `IMusic.IMusicSheetItem`（插件返回的远程歌单）的区别：
 * - IMusicSheetItem：插件侧的歌单结构，字段松散（含 musicList / playCount 等）
 * - ILocalSheetMeta：本地 SQLite 存储的歌单结构，字段严格固定
 */
export interface ILocalSheetMeta {
    id: string;
    title: string;
    artwork: string | null;
    description: string | null;
    type: MusicSheetType;
    folderPath: string | null;
    sortOrder: number;
    worksNum: number;
    createdAt: number;
    updatedAt: number;
    /** 歌单内最近加入的歌曲封面（仅当 artwork 为空时由 SQL 派生） */
    latestArtwork: string | null;
    /**
     * 本机歌单来源摘要（仅 PC 本地元数据，不进入备份 / WebDAV）。
     *
     * 完整的 `syncedTrackIds` 不放在歌单列表里，避免每次刷新歌单列表时
     * 复制大数组；需要完整绑定信息时通过 `getSheetSourceBinding` 读取。
     */
    source?: ISheetSourceSummary | null;
}

/** 歌单详情（含全量歌曲列表，slim 模式） */
export interface ILocalSheetDetail extends ILocalSheetMeta {
    musicList: IMusicItemSlim[];
}

/** 创建歌单参数 */
export interface ICreateSheetParams {
    title: string;
    artwork?: string;
    description?: string;
    type?: MusicSheetType;
    folderPath?: string;
}

/** 更新歌单参数（部分更新） */
export interface IUpdateSheetParams {
    id: string;
    title?: string;
    artwork?: string;
    description?: string;
    sortOrder?: number;
}

/** 星标远程歌单（本地存储） */
export interface IStarredSheetItem {
    platform: string;
    id: string;
    title: string | null;
    artwork: string | null;
    raw: string;
    sortOrder: number;
    starredAt: number;
}

/** 歌曲完整数据查询接口（解决 slim → full） */
export interface IMusicItemProvider {
    /** 根据 platform + id 查询完整 raw JSON，不存在时返回 null */
    getRawMusicItem(platform: string, id: string): IMusic.IMusicItem | null;
}

/** 当前首版只支持网易云公开歌单。 */
export type SheetSourcePlatform = 'wy';

/** 歌单来源摘要（用于歌单列表和详情页展示）。 */
export interface ISheetSourceSummary {
    platform: SheetSourcePlatform;
    /** 网易云公开歌单 ID，不保存用户粘贴的原始 URL。 */
    playlistId: string;
    /** 上次读取到的网易云 updateTime，仅用于诊断和展示。 */
    sourceVersion: number | null;
    /** 上次读取到的来源歌曲数。 */
    sourceTrackCount: number | null;
    /** 上次成功创建 / 追加的时间。 */
    syncedAt: number;
}

/** 完整的本机来源绑定（包含去重后的已知曲目 ID）。 */
export interface ISheetSourceBinding extends ISheetSourceSummary {
    /**
     * 已经成功从来源同步过的曲目 ID。
     *
     * 用于区分「来源新增」和「用户手工移除」：只要曲目曾经同步成功，
     * 即使后来被用户从本地歌单移除，也不会在查看更新时被重新追加。
     */
    syncedTrackIds: string[];
}

export interface ICreateSheetFromSourceParams {
    title: string;
    artwork?: string | null;
    description?: string | null;
    musicItems: IMusic.IMusicItem[];
    binding: ISheetSourceBinding;
}

export interface IAppendMusicFromSourceParams {
    sheetId: string;
    musicItems: IMusic.IMusicItem[];
    binding: ISheetSourceBinding;
    /**
     * 预览时读取到的绑定状态。应用前若绑定已被其他操作改变，
     * 数据层会拒绝写入，避免把过期预览追加到错误的歌单。
     */
    expectedBinding?: Pick<ISheetSourceBinding, 'playlistId' | 'syncedTrackIds'>;
}

export interface IAppendMusicFromSourceResult {
    added: number;
    skipped: number;
    source: ISheetSourceSummary;
}
