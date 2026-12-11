/**
 * pluginManager — 洛雪插件沙箱核心（Web Worker 移植版）
 *
 * 由旧版插件沙箱移植：
 * - Node VM 沙箱执行 → new Function 执行（Worker 环境）
 * - axios / lx.request → host_request 消息桥（宿主经 Tauri http_request 转发，穿透 CORS）
 * - Node Buffer、加密等能力分别由浏览器兼容的 buffer 和 crypto-js 提供
 * 由 lxWorker.ts 在 Web Worker 中加载运行。
 */

import CryptoJS from 'crypto-js';
import { Buffer } from 'buffer/';
import { createQishuiSearchClient } from './qishuiSearch';
import { resolveLxSourceName } from '../common/lxSourceNameResolver';
import { MAX_MUSIC_PER_SHEET } from '../../musicSheet/common/constant';
import { LX_QUALITY_MAP, readLxQualities } from '../common/lxMediaQuality';
import { applyLegacyLxUrlCompatibility } from '../common/lxLegacyMediaUrl';
import {
    boundedTimeout,
    describeLxFailure,
    httpResponseKind,
    LX_HTTP_MAX_MS,
    LX_HTTP_TIMEOUT_MS,
    LxRuntimeError,
    normalizeLxMethod,
    readLxFailure,
    readLxUpdateAlert,
    readLxUpdateUrl,
    type LxFailure,
} from '../common/lxRuntime';

// ─── Worker 侧：与宿主的 HTTP 桥 ───

interface IHostHttpResult {
    status: number;
    headers: Record<string, string>;
    data: any;
}

interface IHostHttpOptions {
    headers?: Record<string, string>;
    body?: any;
    timeout?: number;
    responseType?: string;
    form?: Record<string, unknown>;
    formData?: Record<string, unknown>;
    binary?: number[];
}

const workerScope = self as unknown as { postMessage: (message: any) => void };

export interface LxCallContext {
    id: string;
    deadline: number;
    cancelled?: boolean;
    httpFailure?: LxFailure;
}

let activeCall: LxCallContext | undefined;
const pendingHostRequests = new Map<
    string,
    {
        call?: LxCallContext;
        finish: (result: IHostHttpResult | null, failure?: LxFailure) => void;
        cancel: (failure: LxFailure) => void;
    }
>();
let hostRequestSeq = 0;

/** 只在明确的同步入口（或已捕获归属的回调内）恢复上下文。 */
export function withLxCall<T>(call: LxCallContext | undefined, run: () => T): T {
    const previous = activeCall;
    activeCall = call;
    try {
        return run();
    } finally {
        activeCall = previous;
    }
}

export function cancelLxCall(call: LxCallContext): void {
    call.cancelled = true;
    for (const request of pendingHostRequests.values()) {
        if (request.call === call) request.cancel({ code: 'cancelled' });
    }
}

function reportHttpFailure(call: LxCallContext | undefined, failure: LxFailure) {
    if (failure.code === 'cancelled') return;
    if (call) call.httpFailure = failure;
    workerScope.postMessage({ type: 'http_diagnostic', id: call?.id, failure });
}

/** 宿主回复入口（由 lxWorker.ts 收到 host_response 时调用） */
export function handleHostResponse(
    reqId: string,
    result: IHostHttpResult | null,
    error: unknown,
): void {
    pendingHostRequests
        .get(reqId)
        ?.finish(
            result,
            error || !result
                ? (readLxFailure(error) ?? describeLxFailure(error, 'network'))
                : undefined,
        );
}

/** 向宿主发起 HTTP 请求（宿主走 Tauri http_request） */
function startHostHttp(
    method: unknown,
    url: string,
    options: IHostHttpOptions = {},
    call = activeCall,
): { promise: Promise<IHostHttpResult>; cancel: () => void } {
    const reqId = `req_${++hostRequestSeq}`;
    const promise = new Promise<IHostHttpResult>((resolve, reject) => {
        const normalizedMethod = normalizeLxMethod(method);
        if (call?.cancelled) throw new LxRuntimeError({ code: 'cancelled' });
        const remaining = call
            ? Math.min(LX_HTTP_MAX_MS, Math.floor(call.deadline - performance.now()))
            : LX_HTTP_MAX_MS;
        if (remaining <= 0) throw new LxRuntimeError({ code: 'timeout' });
        if (pendingHostRequests.size >= 32) throw new LxRuntimeError({ code: 'request-limit' });
        const timeout = boundedTimeout(
            options.timeout,
            Math.min(remaining, LX_HTTP_TIMEOUT_MS),
            remaining,
        );
        const finish = (value: IHostHttpResult | null, failure?: LxFailure) => {
            if (!pendingHostRequests.delete(reqId)) return;
            clearTimeout(timer);
            if (failure || !value) {
                const issue = failure ?? { code: 'network' };
                reportHttpFailure(call, issue);
                reject(new LxRuntimeError(issue));
                return;
            }
            const content = httpResponseKind(value.headers ?? {}, value.data);
            if (value.status >= 400) {
                reportHttpFailure(call, { code: 'http-status', status: value.status, content });
            } else if (content === 'html') {
                reportHttpFailure(call, {
                    code: 'invalid-response',
                    status: value.status,
                    content,
                });
            }
            // 不能把 HTTP 4xx/5xx 当作传输拒绝；脚本可以读取并处理错误页或业务错误。
            resolve(value);
        };
        const cancel = (failure: LxFailure) => {
            if (!pendingHostRequests.has(reqId)) return;
            finish(null, failure);
            workerScope.postMessage({ type: 'cancel_host_request', reqId });
        };
        // 原生请求首先按毫秒超时；此处略留 IPC 回程时间，作为宿主失联的兜底。
        const timer = setTimeout(() => cancel({ code: 'timeout' }), timeout + 500);
        pendingHostRequests.set(reqId, { call, finish, cancel });
        try {
            workerScope.postMessage({
                type: 'host_request',
                reqId,
                id: call?.id,
                payload: { ...options, url, method: normalizedMethod, timeout },
            });
        } catch {
            finish(null, { code: 'invalid-request' });
        }
    });
    return { promise, cancel: () => pendingHostRequests.get(reqId)?.cancel({ code: 'cancelled' }) };
}

function hostHttp(
    method: string,
    url: string,
    options?: IHostHttpOptions,
    call = activeCall,
): Promise<IHostHttpResult> {
    return startHostHttp(method, url, options, call).promise;
}

function buildUrlWithParams(url: string, params?: Record<string, any>): string {
    if (!params) return url;
    const usp = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        usp.append(key, String(value));
    }
    const query = usp.toString();
    if (!query) return url;
    return url + (url.includes('?') ? '&' : '?') + query;
}

/** axios 兼容 shim：适配器层沿用 axios.get / axios.post 的调用形态 */
const axios = {
    get(url: string, config: Record<string, any> = {}) {
        const finalUrl = buildUrlWithParams(url, config.params);
        return hostHttp('GET', finalUrl, {
            headers: config.headers,
            timeout: config.timeout,
            responseType: config.responseType,
        }).then((resp) => ({ status: resp.status, headers: resp.headers, data: resp.data }));
    },
    post(url: string, data?: any, config: Record<string, any> = {}, call = activeCall) {
        const finalUrl = buildUrlWithParams(url, config.params);
        return hostHttp(
            'POST',
            finalUrl,
            {
                headers: config.headers,
                body: data,
                timeout: config.timeout,
                responseType: config.responseType,
            },
            call,
        ).then((resp) => ({ status: resp.status, headers: resp.headers, data: resp.data }));
    },
};

/** base64 文本解码（替代 Node Buffer） */
function decodeBase64Utf8(base64: string): string {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder('utf-8').decode(bytes);
}

/** 把各种输入统一转成字节数组（模拟 Node Buffer.from 的常用编码） */
type LxBufferEncoding = Parameters<Buffer['toString']>[0];

function toLxBytes(data: any, encoding?: LxBufferEncoding): Uint8Array {
    if (typeof data === 'string') {
        return Buffer.from(data, encoding);
    }
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (Array.isArray(data)) return Uint8Array.from(data);
    if (data && typeof data === 'object' && data.buffer instanceof ArrayBuffer) {
        return new Uint8Array(
            data.buffer,
            data.byteOffset || 0,
            data.byteLength ?? data.length ?? 0,
        );
    }
    return new TextEncoder().encode(String(data));
}

/** Uint8Array ↔ crypto-js WordArray */
function bytesToWordArray(bytes: Uint8Array): any {
    const words: number[] = [];
    for (let i = 0; i < bytes.length; i++) words[i >>> 2] |= bytes[i] << (24 - (i % 4) * 8);
    return CryptoJS.lib.WordArray.create(words as any, bytes.length);
}

function wordArrayToBytes(wordArray: any): Uint8Array {
    const words: number[] = wordArray.words;
    const { sigBytes } = wordArray;
    const bytes = new Uint8Array(sigBytes);
    for (let i = 0; i < sigBytes; i++) {
        bytes[i] = (words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
    }
    return bytes;
}

/** 洛雪 lx.utils 的 Worker 兼容实现（crypto-js 提供同步的 MD5/AES） */
const lxUtils = {
    buffer: {
        from: (data: any, encoding?: LxBufferEncoding) => Buffer.from(toLxBytes(data, encoding)),
        bufToString: (buffer: any, format?: LxBufferEncoding) =>
            Buffer.from(toLxBytes(buffer)).toString(format),
    },
    crypto: {
        md5: (value: any) =>
            CryptoJS.MD5(bytesToWordArray(toLxBytes(value))).toString(CryptoJS.enc.Hex),
        randomBytes: (size: number) => {
            const bytes = Buffer.alloc(size);
            globalThis.crypto.getRandomValues(bytes);
            return bytes;
        },
        aesEncrypt: (buffer: any, mode = 'aes-128-cbc', key: any, iv?: any) => {
            const isEcb = /ecb/i.test(mode);
            const config: any = {
                mode: isEcb ? CryptoJS.mode.ECB : CryptoJS.mode.CBC,
                // 与洛雪保持一致：不做自动填充，由音源自行补齐块大小
                padding: CryptoJS.pad.NoPadding,
            };
            if (!isEcb) config.iv = bytesToWordArray(toLxBytes(iv ?? ''));
            const encrypted = CryptoJS.AES.encrypt(
                bytesToWordArray(toLxBytes(buffer)),
                bytesToWordArray(toLxBytes(key)),
                config,
            );
            return Buffer.from(wordArrayToBytes(encrypted.ciphertext));
        },
        rsaEncrypt: () => {
            throw new Error('当前运行环境不支持 utils.crypto.rsaEncrypt');
        },
    },
};

/**
 * 创建受保护的沙箱全局对象。
 * 使用 Proxy 保护预注入的全局变量不被覆盖或删除，
 * 但允许插件代码创建新的全局变量（var/function 声明需要）。
 */
function createProtectedGlobal(globals: Record<string, any>): Record<string, any> {
    const frozenKeys = new Set(Object.keys(globals));

    return new Proxy(globals, {
        set(target, prop, value) {
            // 禁止覆盖预注入的全局变量
            if (frozenKeys.has(prop as string)) {
                return false;
            }
            // 允许插件声明新变量
            target[prop as string] = value;
            return true;
        },
        deleteProperty(target, prop) {
            if (frozenKeys.has(prop as string)) {
                return false;
            }
            delete target[prop as string];
            return true;
        },
        defineProperty(target, prop, descriptor) {
            if (frozenKeys.has(prop as string)) {
                return false;
            }
            Object.defineProperty(target, prop, descriptor);
            return true;
        },
    });
}

const LX_EVENT_NAMES = {
    request: 'request',
    inited: 'inited',
    updateAlert: 'updateAlert',
} as const;

const LX_SEARCH_PAGE_SIZE = 30;
const NETEASE_PLAYLIST_PAGE_SIZE = 30;
const TENCENT_IMPORT_PAGE_SIZE = 200;
const ONLINE_PLAYLIST_PAGE_SIZE = 30;
const BROWSER_USER_AGENT = 'Mozilla/5.0';
const MOBILE_USER_AGENT =
    'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
const NETEASE_HEADERS = {
    Referer: 'https://music.163.com/',
    'User-Agent': BROWSER_USER_AGENT,
};
const KUGOU_CATALOG_BASE = 'https://mobiles.kugou.com/api/v3';
const KUGOU_HEADERS = {
    Referer: 'https://www.kugou.com/',
    'User-Agent': BROWSER_USER_AGENT,
};
const KUWO_HEADERS = {
    Referer: 'https://www.kuwo.cn/',
    'User-Agent': BROWSER_USER_AGENT,
};
const KUWO_WBD_APP_ID = 'y67sprxhhpws';
const KUWO_WBD_AES_KEY = CryptoJS.enc.Hex.parse('7057273dc7fa29bf39442d72dd5e8ce4');

// 酷我榜单目录接口偶尔不可用，使用社区维护的静态榜单兜底。
const KUWO_TOP_LIST_BOARDS = [
    {
        id: '340',
        name: '青少年专属飙升榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/8/8/1543919795640_.png',
    },
    {
        id: '93',
        name: '酷我飙升榜',
        pic: 'http://img3.kwcdn.kuwo.cn/star/upload/8/8/1543919795640_.png',
    },
    {
        id: '17',
        name: '酷我新歌榜',
        pic: 'http://img4.kwcdn.kuwo.cn/star/upload/9/9/1543919747769_.png',
    },
    {
        id: '16',
        name: '酷我热歌榜',
        pic: 'http://img1.kwcdn.kuwo.cn/star/upload/2/2/1543919658018_.png',
    },
    {
        id: '158',
        name: '抖音热歌榜',
        pic: 'http://img4.kwcdn.kuwo.cn/star/upload/6/6/1554970547302_.png',
    },
    {
        id: '145',
        name: '会员畅听榜',
        pic: 'http://img3.kwcdn.kuwo.cn/star/upload/1/1/1554695862673_.png',
    },
    {
        id: '176',
        name: 'DJ嗨歌榜',
        pic: 'http://img1.kwcdn.kuwo.cn/star/upload/9/9/1543805792217_.png',
    },
    {
        id: '69',
        name: '儿童歌曲榜',
        pic: 'https://kwimg1.kuwo.cn/star/upload/83/45/1708661051345_.jpg',
    },
    {
        id: '344',
        name: '儿童故事榜',
        pic: 'https://kwimg2.kuwo.cn/star/upload/64/29/1708661051623_.jpg',
    },
    {
        id: '284',
        name: '酷我热评榜',
        pic: 'http://img3.kwcdn.kuwo.cn/star/upload/11/11/1576751304219_.png',
    },
    {
        id: '278',
        name: '古风音乐榜',
        pic: 'http://img1.kwcdn.kuwo.cn/star/upload/12/12/1600079704156_.png',
    },
    {
        id: '264',
        name: 'Vlog音乐榜',
        pic: 'https://kwimg4.kuwo.cn/star/upload/48/48/1693479025902_.png',
    },
    {
        id: '242',
        name: '酷我电音榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/1/1/1588145907409_.png',
    },
    {
        id: '187',
        name: '流行趋势榜',
        pic: 'http://img1.kwcdn.kuwo.cn/star/upload/13/13/1562810920205_.png',
    },
    {
        id: '204',
        name: '现场音乐榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/13/13/1567493121245_.png',
    },
    {
        id: '185',
        name: '最强翻唱榜',
        pic: 'http://img3.kwcdn.kuwo.cn/star/upload/15/15/1558696739359_.png',
    },
    {
        id: '26',
        name: '经典怀旧榜',
        pic: 'https://kwimg4.kuwo.cn/star/upload/71/0/1693479018896_.png',
    },
    {
        id: '104',
        name: '酷我华语榜',
        pic: 'https://kwimg2.kuwo.cn/star/upload/89/89/1693479025943_.png',
    },
    {
        id: '182',
        name: '酷我粤语榜',
        pic: 'https://kwimg2.kuwo.cn/star/upload/7/9/1693479026059_.png',
    },
    {
        id: '22',
        name: '酷我欧美榜',
        pic: 'https://kwimg1.kuwo.cn/star/upload/93/93/1693479025947_.png',
    },
    {
        id: '184',
        name: '酷我韩语榜',
        pic: 'http://img1.kwcdn.kuwo.cn/star/upload/5/5/1558696815381_.png',
    },
    {
        id: '183',
        name: '酷我日语榜',
        pic: 'http://img4.kwcdn.kuwo.cn/star/upload/8/8/1558695640280_.png',
    },
    {
        id: '153',
        name: '网红新歌榜',
        pic: 'https://kwimg4.kuwo.cn/star/upload/22/23/1693479025975_.png',
    },
    {
        id: '64',
        name: '影视金曲榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/9/9/1549010297209_.png',
    },
    {
        id: '151',
        name: '腾讯音乐人原创榜',
        pic: 'https://kwimg4.kuwo.cn/star/upload/4/19/1693480696087_.png',
    },
    {
        id: '12',
        name: 'Billboard榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/7/7/1543920767111_.png',
    },
    {
        id: '180',
        name: 'beatport电音榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/0/0/1548990226481_.png',
    },
    {
        id: '13',
        name: '英国UK榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/4/4/1543920895540_.png',
    },
    {
        id: '164',
        name: '百大DJ榜',
        pic: 'http://img1.kwcdn.kuwo.cn/star/upload/7/7/1543921876743_.png',
    },
    {
        id: '246',
        name: 'YouTube音乐排行榜',
        pic: 'http://img2.kwcdn.kuwo.cn/star/upload/14/14/1569378463582_.png',
    },
    {
        id: '15',
        name: '日本公信榜',
        pic: 'http://img1.kwcdn.kuwo.cn/star/upload/11/11/1543921161339_.png',
    },
];

// 汽水音乐（抖音系）没有出现在洛雪内置音源列表中，但社区音源普遍声明 qs 平台。
// 音源只负责取流，搜索必须由客户端完成；旧 App 接口返回空响应，改用官方公共目录搜索。
const searchQishuiTracks = createQishuiSearchClient(hostHttp);

type ILxRequestHandler = (payload: {
    source: string;
    action: string;
    info: Record<string, any>;
}) => unknown;

interface ILxSourceDefine {
    name?: string;
    type?: string;
    actions?: string[];
    qualitys?: string[];
}

interface ILxInitedPayload {
    sources?: Record<string, ILxSourceDefine>;
}

type ILxSearchResult = {
    isEnd?: boolean;
    data: any[];
};
type ILxMediaSearcher = (query: string, page: number, platform: string) => Promise<ILxSearchResult>;
type ILxLyricGetter = (musicInfo: Record<string, any>) => Promise<ILyric.ILyricSource | null>;
type ILxMusicInfoGetter = (
    musicInfo: Record<string, any>,
) => Promise<Partial<IMusic.IMusicItem> | null>;
type ILxMusicSheetImporter = (urlLike: string, platform: string) => Promise<IMusic.IMusicItem[]>;
type ILxAlbumInfoGetter = (
    albumItem: IAlbum.IAlbumItem,
    page: number,
    platform: string,
) => Promise<IPlugin.IAlbumInfoResult | null>;
type ILxArtistWorksGetter = (
    artistItem: IArtist.IArtistItem,
    page: number,
    type: IArtist.ArtistMediaType,
    platform: string,
) => Promise<ILxSearchResult>;
type ILxSheetInfoResult = {
    isEnd?: boolean;
    sheetItem?: IMusic.IMusicSheetItem;
    musicList?: IMusic.IMusicItem[];
};
type ILxTopListInfoResult = {
    isEnd?: boolean;
    topListItem?: IMusic.IMusicSheetItem;
    musicList?: IMusic.IMusicItem[];
};
type ILxRecommendSheetTagsResult = {
    pinned?: IMusic.IMusicSheetItem[];
    data?: IMusic.IMusicSheetGroupItem[];
};
type ILxPaginationResponse<T> = {
    isEnd?: boolean;
    data: T[];
};
type ILxTopListsGetter = (platform: string) => Promise<IMusic.IMusicSheetGroupItem[]>;
type ILxTopListDetailGetter = (
    topListItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
) => Promise<ILxTopListInfoResult>;
type ILxRecommendTagsGetter = () => Promise<ILxRecommendSheetTagsResult>;
type ILxRecommendSheetsGetter = (
    tag: IMedia.IUnique,
    page: number,
    platform: string,
) => Promise<ILxPaginationResponse<IMusic.IMusicSheetItem>>;
type ILxMusicSheetInfoGetter = (
    sheetItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
) => Promise<ILxSheetInfoResult | null>;

type IParsedSheetLink = {
    id: string;
    url?: string;
    collection?: boolean;
};

function readPluginHeader(code: string): Record<string, string> {
    // 洛雪音源头部存在 /** 与 /*! 两种写法（如「独家音源 v8」使用 /*!），两种都要识别
    const match =
        code.match(/^\uFEFF?\s*\/\*[!*]?([\s\S]*?)\*\//) ?? code.match(/\/\*\*([\s\S]*?)\*\//);
    if (!match) return {};

    const meta: Record<string, string> = {};
    for (const line of match[1].split(/\r?\n/)) {
        const item = line.match(/^\s*\*\s*@([\w-]+)\s+(.+?)\s*$/);
        if (item) {
            meta[item[1]] = item[2];
        }
    }
    return meta;
}

function extractLxMusicInfo(musicItem: IMusic.IMusicItemPartial): Record<string, any> {
    const raw = (musicItem as any)?.raw ?? (musicItem as any)?.musicInfo ?? {};
    return {
        ...raw,
        ...musicItem,
    };
}

function buildLxMusicInfo(
    musicItem: IMusic.IMusicItemPartial,
    sourceKey: string,
): Record<string, any> {
    const info = extractLxMusicInfo(musicItem);
    const fallbackId =
        info.id ??
        info.songId ??
        info.songmid ??
        info.hash ??
        info.rid ??
        info.DC_TARGETID ??
        info.contentId ??
        info.copyrightId;

    if (sourceKey === 'kg') {
        info.hash ??= fallbackId;
    } else if (sourceKey === 'tx') {
        // QQ 的歌曲 MID 和媒体文件 MID 各自有用途，不从一种标识推断另一种。
        info.songmid ??=
            info.mid ?? info.meta?.musicId ?? info.meta?.songId ?? info.id ?? info.songId;
        info.strMediaMid ??= info.file?.media_mid ?? info.media_mid ?? info.meta?.strMediaMid;
    } else {
        info.songmid ??= fallbackId;
    }

    info.source = sourceKey;
    info.name = typeof info.name === 'string' ? info.name : info.title;
    info.singer = typeof info.singer === 'string' ? info.singer : info.artist;
    info.albumName =
        typeof info.albumName === 'string' ? info.albumName : (info.album?.name ?? info.album);
    info.typeUrl ??= {};

    return info;
}

function getMiguToneFlag(quality: IMusic.IQualityKey): string {
    if (quality === 'low') return 'LQ';
    if (quality === 'high') return 'HQ';
    if (quality === 'super') return 'SQ';
    return 'PQ';
}

async function getOfficialLxMediaSource(
    sourceKey: string,
    musicInfo: Record<string, any>,
    quality: IMusic.IQualityKey,
): Promise<IPlugin.IMediaSourceResult | null> {
    // 网易云外链可能返回 HTML，不能用它抢占用户选中的洛雪脚本。
    if (sourceKey === 'mg') {
        const contentId =
            musicInfo.contentId ?? (/^\w{18}$/.test(String(musicInfo.id)) ? musicInfo.id : null);
        if (!contentId) return null;

        const resp = await axios.get(
            'https://app.pd.nf.migu.cn/MIGUM2.0/v1.0/content/sub/listenSong.do',
            {
                params: {
                    contentId,
                    copyrightId: musicInfo.copyrightId ?? '0',
                    resourceType: musicInfo.resourceType ?? '2',
                    toneFlag: getMiguToneFlag(quality),
                    netType: '00',
                    userId: '15548614588710179085069',
                    ua: 'Android_migu',
                    version: '5.1',
                    channel: '0',
                },
                headers: {
                    'User-Agent': MOBILE_USER_AGENT,
                    Referer: 'https://music.migu.cn/',
                },
                timeout: 15000,
                maxRedirects: 0,
                validateStatus: (status) => status >= 200 && status < 400,
            },
        );

        const url = resp.headers.location;
        if (!url) return null;

        return {
            url,
            headers: {
                Referer: 'https://music.migu.cn/',
                'User-Agent': MOBILE_USER_AGENT,
            },
            quality,
        };
    }

    return null;
}

function normalizeLxMusicUrlResult(result: any): IPlugin.IMediaSourceResult | null {
    if (!result) return null;
    if (typeof result === 'string') {
        return result ? { url: result } : null;
    }
    if (typeof result === 'object') {
        const url = result.url ?? result.musicUrl ?? result.location;
        if (!url) return null;
        return {
            url,
            headers: result.headers,
            userAgent: result.userAgent ?? result.headers?.['user-agent'],
        };
    }
    return null;
}

function normalizeArtistNames(value: unknown): string {
    if (Array.isArray(value)) {
        return value
            .map((item) => {
                if (typeof item === 'string') return item;
                return item?.name ?? item?.singername ?? item?.author_name ?? '';
            })
            .filter(Boolean)
            .join(' / ');
    }
    return typeof value === 'string' && value ? value : '未知歌手';
}

function cleanSearchText(value: unknown): string {
    if (value == null) return '';
    return String(value)
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim();
}

function firstCleanSearchText(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const text = cleanSearchText(value);
        if (text) return text;
    }
    return '';
}

function readPlaylistCount(value: unknown): number | undefined {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) {
        return undefined;
    }
    const count = Number(value);
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

function assertPlaylistHttpSuccess(status: number): void {
    if (status < 200 || status >= 300) throw new LxRuntimeError({ code: 'http-status', status });
}

function extractFirstUrl(value: string): string | null {
    const match = value.match(/https?:\/\/[^\s"'<>，。；、]+/i);
    return match?.[0] ?? null;
}

function parseNumericInput(value: string): string | null {
    const trimmed = value.trim();
    return /^\d{4,}$/.test(trimmed) ? trimmed : null;
}

async function resolveShareUrl(urlLike: string): Promise<string> {
    const firstUrl = extractFirstUrl(urlLike);
    if (!firstUrl) return urlLike.trim();

    try {
        const resp = await axios.get(firstUrl, {
            headers: {
                'User-Agent': BROWSER_USER_AGENT,
            },
            timeout: 10000,
            maxRedirects: 5,
            responseType: 'text',
            validateStatus: (status) => status >= 200 && status < 400,
        });
        return resp.request?.res?.responseUrl ?? firstUrl;
    } catch {
        return firstUrl;
    }
}

function getUrlParam(urlLike: string, names: string[]): string | null {
    try {
        const parsed = new URL(urlLike);
        for (const name of names) {
            const value =
                parsed.searchParams.get(name) ??
                parsed.hash.match(new RegExp(`[?&]${name}=([^&]+)`))?.[1];
            if (value) return decodeURIComponent(value);
        }
    } catch {
        return null;
    }
    return null;
}

function decodeTextEntities(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;

    const text = value
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim();

    return text || undefined;
}

function formatLrcTime(value: unknown): string | null {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) return null;

    const minutes = Math.floor(seconds / 60);
    const rest = seconds - minutes * 60;
    return `${String(minutes).padStart(2, '0')}:${rest.toFixed(2).padStart(5, '0')}`;
}

function buildKuwoLyricText(list: unknown): string | undefined {
    if (!Array.isArray(list)) return undefined;

    const lrc = list
        .map((item) => {
            const time = formatLrcTime(item?.time);
            if (!time) return null;
            const line = decodeTextEntities(item?.lineLyric) ?? '';
            return `[${time}]${line}`;
        })
        .filter(Boolean)
        .join('\n');

    return lrc || undefined;
}

function normalizeDurationSeconds(value: unknown): number | undefined {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return n > 10000 ? Math.round(n / 1000) : Math.round(n);
}

function buildKuwoArtwork(path: unknown): string | undefined {
    if (typeof path !== 'string' || !path) return undefined;
    if (/^https?:\/\//i.test(path)) {
        return path.replace(/^http:\/\//i, 'https://').replace('.kwcdn.kuwo.cn', '.kuwo.cn');
    }
    return `https://img4.kuwo.cn/star/albumcover/${path}`;
}

/** 酷我榜单走 AES-128-ECB，参数签名与响应解密必须保持成对实现。 */
function encodeKuwoWbdParam(body: Record<string, unknown>): string {
    const encrypted = CryptoJS.AES.encrypt(JSON.stringify(body), KUWO_WBD_AES_KEY, {
        mode: CryptoJS.mode.ECB,
        padding: CryptoJS.pad.Pkcs7,
    }).toString();
    const time = Date.now();
    const sign = CryptoJS.MD5(`${KUWO_WBD_APP_ID}${encrypted}${time}`).toString().toUpperCase();
    return `data=${encodeURIComponent(encrypted)}&time=${time}&appId=${KUWO_WBD_APP_ID}&sign=${sign}`;
}

function decodeKuwoWbdData(body: unknown): any {
    const raw = typeof body === 'string' ? body : String(body ?? '');
    const encoded = raw.includes('%') ? decodeURIComponent(raw) : raw;
    const decrypted = CryptoJS.AES.decrypt(
        { ciphertext: CryptoJS.enc.Base64.parse(encoded) },
        KUWO_WBD_AES_KEY,
        {
            mode: CryptoJS.mode.ECB,
            padding: CryptoJS.pad.Pkcs7,
        },
    ).toString(CryptoJS.enc.Utf8);
    const start = decrypted.indexOf('{');
    const end = decrypted.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('酷我榜单响应解密失败');
    return JSON.parse(decrypted.slice(start, end + 1));
}

function pickMiguArtwork(items: unknown): string | undefined {
    if (!Array.isArray(items)) return undefined;
    const preferred =
        items.find((item) => item?.imgSizeType === '02') ??
        items.find((item) => item?.imgSizeType === '01') ??
        items[0];
    return typeof preferred?.img === 'string' ? preferred.img : undefined;
}

async function fetchNeteaseSongDetails(
    songIds: unknown[],
    strict = false,
): Promise<Map<string, any>> {
    const ids = songIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);

    if (!ids.length) return new Map();

    try {
        const resp = await axios.get('https://music.163.com/api/song/detail/', {
            params: {
                ids: JSON.stringify(ids),
            },
            headers: NETEASE_HEADERS,
            timeout: 15000,
            responseType: 'json',
        });

        if (strict) {
            assertPlaylistHttpSuccess(resp.status);
            if (Number(resp.data?.code) !== 200 || !Array.isArray(resp.data?.songs)) {
                throw new LxRuntimeError({ code: 'invalid-response' });
            }
        }
        const songs = Array.isArray(resp.data?.songs) ? resp.data.songs : [];
        return new Map(songs.map((song: any) => [String(song.id), song]));
    } catch (error) {
        if (strict) throw error;
        return new Map();
    }
}

function mapNeteaseSongInfo(
    song: any,
    platform: string,
): Partial<IMusic.IMusicItem> & Record<string, any> {
    const album = song?.album ?? song?.al ?? {};
    return {
        id: String(song?.id),
        platform,
        title: cleanSearchText(song?.name),
        artist: normalizeArtistNames(song?.artists ?? song?.ar),
        album: cleanSearchText(album?.name),
        artwork: album?.picUrl ?? album?.blurPicUrl,
        duration: normalizeDurationSeconds(song?.duration ?? song?.dt),
        raw: song,
        songId: song?.id,
        songmid: song?.id,
    };
}

function splitKugouFilename(value: unknown): { artist?: string; title?: string } {
    const text = cleanSearchText(value);
    const match = text.match(/^(.+?)\s+-\s+(.+)$/);
    if (!match) return { title: text };
    return {
        artist: match[1],
        title: match[2],
    };
}

function mapTencentSongInfo(item: any, platform: string): IMusic.IMusicItem {
    const songmid = item.songmid ?? item.mid;
    const songId = item.songId ?? item.songid ?? item.id;
    const mediaMid = item.strMediaMid ?? item.file?.media_mid ?? item.media_mid;
    return {
        id: String(songmid ?? songId ?? ''),
        platform,
        title: cleanSearchText(item.songname ?? item.name),
        artist: normalizeArtistNames(item.singer),
        album: cleanSearchText(item.albumname ?? item.album?.name),
        artwork: item.albummid
            ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${item.albummid}.jpg`
            : undefined,
        duration: normalizeDurationSeconds(item.interval),
        raw: item,
        songmid,
        songId,
        media_mid: item.media_mid ?? mediaMid,
        strMediaMid: mediaMid,
    };
}

function mapKugouSongInfo(item: any, platform: string): IMusic.IMusicItem {
    const parsed = splitKugouFilename(item.filename);
    const title = firstCleanSearchText(
        item.songname,
        item.songname_original,
        item.audio_name,
        parsed.title,
    );
    const artist = firstCleanSearchText(
        item.singername,
        item.author_name,
        Array.isArray(item.authors) ? normalizeArtistNames(item.authors) : undefined,
        parsed.artist,
    );
    const artworkSource =
        item.trans_param?.union_cover ?? item.album_sizable_cover ?? item.imgurl ?? item.img;
    const artwork = artworkSource ? String(artworkSource).replace('{size}', '300') : undefined;

    return {
        id: String(item.hash ?? item.HASH ?? item.audio_id ?? item.album_audio_id ?? ''),
        platform,
        title,
        artist: artist || '未知歌手',
        album: firstCleanSearchText(item.album_name, item.albumname, item.remark),
        artwork,
        duration: normalizeDurationSeconds(item.duration ?? item.timelength),
        raw: item,
        hash: item.hash ?? item.HASH,
    };
}

function mapKuwoSongInfo(item: any, platform: string): IMusic.IMusicItem {
    const rid = String(item.DC_TARGETID ?? item.id ?? item.MUSICRID ?? '').replace(/^MUSIC_/, '');
    return {
        id: rid,
        platform,
        // 歌单详情的旧字段可能是空字符串，实际文案在小写字段中。
        title: firstCleanSearchText(item.SONGNAME, item.FSONGNAME, item.NAME, item.name),
        artist: firstCleanSearchText(item.ARTIST, item.FARTIST, item.artist),
        album: firstCleanSearchText(item.ALBUM, item.FALBUM, item.album),
        artwork: buildKuwoArtwork(
            item.web_albumpic_short ?? item.albumpic ?? item.pic ?? item.albumPic ?? item.artistPic,
        ),
        duration: normalizeDurationSeconds(item.DURATION ?? item.duration),
        raw: item,
        rid,
        songmid: rid,
        musicrid: item.MUSICRID,
        MUSICRID: item.MUSICRID,
        DC_TARGETID: item.DC_TARGETID ?? item.id,
    };
}

function mapKuwoSheetItem(item: any, platform: string): IMusic.IMusicSheetItem {
    const playCount = Number(item?.listencnt ?? item?.playnum ?? item?.play_count ?? 0);
    return {
        id: String(item?.sourceid ?? item?.playlistid ?? item?.id ?? ''),
        platform,
        title: cleanSearchText(item?.name ?? item?.title ?? item?.rankname),
        artwork: buildKuwoArtwork(item?.pic ?? item?.img ?? item?.img1),
        description: cleanSearchText(item?.desc ?? item?.info ?? item?.intro),
        worksNum: Number(item?.total ?? item?.songnum ?? item?.songcount) || undefined,
        playCount: playCount || undefined,
        artist: cleanSearchText(item?.uname ?? item?.nickname ?? item?.singername),
        raw: item,
    };
}

/** 汽水封面是「域名前缀 + uri + 模板」三段式，拼出不带签名的 CDN 地址 */
function buildQishuiArtwork(cover: any): string | undefined {
    if (!cover) return undefined;
    if (typeof cover === 'string') return cover || undefined;

    const { uri, template_prefix: templatePrefix, urls } = cover;
    if (typeof uri === 'string' && typeof templatePrefix === 'string') {
        return `https://p3-luna.douyinpic.com/img/${uri}~${templatePrefix}-resize:960:960.png`;
    }
    if (Array.isArray(urls) && urls.length > 0) {
        const first = urls[0];
        if (typeof uri !== 'string' || String(first).includes(uri)) return first;
        return `${first}${uri}`;
    }
    return undefined;
}

function mapQishuiSongInfo(track: any, platform: string): IMusic.IMusicItem {
    const id = String(track?.id ?? '');
    return {
        id,
        platform,
        title: cleanSearchText(track?.name ?? track?.title),
        artist: normalizeArtistNames(track?.artists ?? track?.author_info),
        album: cleanSearchText(track?.album?.name),
        artwork: buildQishuiArtwork(track?.album?.url_cover ?? track?.cover_url),
        duration: normalizeDurationSeconds(track?.duration),
        // 音源取流仍需汽水 ID 与目录字段；匿名客户端令牌和 player_info 不进入结果模型。
        raw: track,
        songmid: id,
        songId: track?.id,
        vid: track?.vid,
    };
}

function mapNeteaseSheetItem(item: any, platform: string): IMusic.IMusicSheetItem {
    const creator = item?.creator ?? item?.user ?? {};
    const trackCount = Number(item?.trackCount ?? item?.trackNumber ?? item?.songCount ?? 0);
    const playCount = Number(item?.playCount ?? item?.subscribedCount ?? 0);

    return {
        id: String(item?.id ?? item?.playlistId),
        platform,
        title: cleanSearchText(item?.name ?? item?.title),
        artwork: item?.coverImgUrl ?? item?.picUrl ?? item?.coverUrl,
        description: cleanSearchText(
            item?.description ?? item?.copywriter ?? item?.updateFrequency,
        ),
        worksNum: trackCount > 0 ? trackCount : undefined,
        playCount: playCount > 0 ? playCount : undefined,
        artist: cleanSearchText(creator?.nickname ?? creator?.name),
        createAt: Number(item?.createTime) || undefined,
        raw: item,
    };
}

function mapNeteaseAlbumItem(item: any, platform: string): IAlbum.IAlbumItem {
    const artistSource =
        Array.isArray(item?.artists) && item.artists.length
            ? item.artists
            : item?.artist
              ? [item.artist]
              : undefined;
    const artist = normalizeArtistNames(artistSource);
    const publishTime = Number(item?.publishTime ?? item?.publish_time ?? 0);
    const size = Number(item?.size ?? item?.songCount ?? 0);

    return {
        id: String(item?.id),
        platform,
        title: cleanSearchText(item?.name ?? item?.title),
        artwork: item?.picUrl ?? item?.blurPicUrl,
        description: cleanSearchText(item?.description ?? item?.briefDesc),
        worksNum: size > 0 ? size : undefined,
        artist,
        date: publishTime ? new Date(publishTime).getFullYear().toString() : undefined,
        createAt: publishTime || undefined,
        raw: item,
    };
}

function mapNeteaseArtistItem(item: any, platform: string): IArtist.IArtistItem {
    return {
        id: String(item?.id),
        platform,
        name: cleanSearchText(item?.name),
        avatar: item?.img1v1Url ?? item?.picUrl ?? '',
        fans: Number(item?.fansSize ?? item?.fansCount) || undefined,
        description: cleanSearchText(item?.briefDesc ?? item?.description),
    };
}

function mapNeteaseTag(item: any): IMusic.IMusicSheetItem {
    const title = cleanSearchText(item?.name ?? item?.title ?? item);
    return {
        id: title,
        platform: '',
        title,
    };
}

function mapTencentSheetItem(item: any, platform: string): IMusic.IMusicSheetItem {
    const creator = item?.creator ?? {};
    return {
        id: String(item?.dissid ?? item?.tid ?? item?.id),
        platform,
        title: cleanSearchText(item?.dissname ?? item?.title ?? item?.topTitle),
        artwork: item?.imgurl ?? item?.picUrl ?? item?.logo,
        description: cleanSearchText(item?.introduction ?? item?.desc),
        worksNum: Number(item?.songnum ?? item?.song_count) || undefined,
        playCount: Number(item?.listennum ?? item?.listenCount) || undefined,
        artist: cleanSearchText(creator?.name ?? item?.nickname),
        raw: item,
    };
}

function mapKugouSheetItem(item: any, platform: string): IMusic.IMusicSheetItem {
    const artwork = item?.imgurl ?? item?.img_cover ?? item?.bannerurl ?? item?.album_img_9;
    return {
        id: String(item?.specialid ?? item?.rankid ?? item?.id),
        platform,
        title: cleanSearchText(item?.specialname ?? item?.rankname ?? item?.name),
        artwork: artwork ? String(artwork).replace('{size}', '300') : undefined,
        description: cleanSearchText(item?.intro ?? item?.description ?? item?.update_frequency),
        worksNum: Number(item?.songcount ?? item?.total) || undefined,
        playCount: Number(item?.playcount ?? item?.play_times) || undefined,
        artist: cleanSearchText(item?.nickname ?? item?.singername),
        raw: item,
    };
}

function mapRecommendTag(id: unknown, title: unknown): IMusic.IMusicSheetItem {
    return {
        id: String(id ?? ''),
        platform: '',
        title: cleanSearchText(title),
    };
}

async function getTencentTopLists(platform: string): Promise<IMusic.IMusicSheetGroupItem[]> {
    const resp = await axios.get('https://c.y.qq.com/v8/fcg-bin/fcg_myqq_toplist.fcg', {
        params: { format: 'json' },
        headers: { Referer: 'https://y.qq.com/', 'User-Agent': BROWSER_USER_AGENT },
        timeout: 15000,
        responseType: 'json',
    });
    const list = Array.isArray(resp.data?.data?.topList) ? resp.data.data.topList : [];
    const data = list
        .filter((item: any) => item?.id && item?.topTitle)
        .map((item: any) => mapTencentSheetItem(item, platform));
    return data.length ? [{ title: 'QQ音乐', data }] : [];
}

async function getTencentTopListDetail(
    topListItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxTopListInfoResult> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const resp = await axios.get('https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg', {
        params: {
            format: 'json',
            topid: topListItem.raw?.id ?? topListItem.id,
            page: 'detail',
            type: 'top',
            song_begin: (currentPage - 1) * ONLINE_PLAYLIST_PAGE_SIZE,
            song_num: ONLINE_PLAYLIST_PAGE_SIZE,
        },
        headers: { Referer: 'https://y.qq.com/', 'User-Agent': BROWSER_USER_AGENT },
        timeout: 15000,
        responseType: 'json',
    });
    const list = Array.isArray(resp.data?.songlist) ? resp.data.songlist : [];
    const musicList = list
        .map((item: any) => item?.data ?? item)
        .filter((item: any) => item?.songmid || item?.songid)
        .map((item: any) => mapTencentSongInfo(item, platform));
    const total = Number(resp.data?.total_song_num ?? 0);
    return {
        topListItem: {
            ...topListItem,
            artwork: resp.data?.topinfo?.pic_v12 ?? topListItem.artwork,
            description: cleanSearchText(resp.data?.topinfo?.info ?? topListItem.description),
        },
        musicList,
        isEnd:
            musicList.length < ONLINE_PLAYLIST_PAGE_SIZE ||
            (total > 0 && currentPage * ONLINE_PLAYLIST_PAGE_SIZE >= total),
    };
}

async function getTencentRecommendSheetTags(): Promise<ILxRecommendSheetTagsResult> {
    const resp = await axios.get('https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_tag_conf.fcg', {
        params: { format: 'json' },
        headers: { Referer: 'https://y.qq.com/', 'User-Agent': BROWSER_USER_AGENT },
        timeout: 15000,
        responseType: 'json',
    });
    const categories = Array.isArray(resp.data?.data?.categories) ? resp.data.data.categories : [];
    const data = categories
        .map((group: any) => ({
            title: cleanSearchText(group?.categoryGroupName),
            data: (Array.isArray(group?.items) ? group.items : [])
                .filter((item: any) => item?.categoryId != null && item?.categoryName)
                .map((item: any) => mapRecommendTag(item.categoryId, item.categoryName)),
        }))
        .filter((group: IMusic.IMusicSheetGroupItem) => group.data.length);
    const allTags = data.flatMap((group: IMusic.IMusicSheetGroupItem) => group.data);
    return { pinned: allTags.slice(0, 8), data };
}

async function getTencentRecommendSheetsByTag(
    tag: IMedia.IUnique,
    page: number,
    platform: string,
): Promise<ILxPaginationResponse<IMusic.IMusicSheetItem>> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const start = (currentPage - 1) * ONLINE_PLAYLIST_PAGE_SIZE;
    const resp = await axios.get('https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg', {
        params: {
            format: 'json',
            categoryId: tag?.id && tag.id !== 'all' ? tag.id : 10000000,
            sortId: 5,
            sin: start,
            ein: start + ONLINE_PLAYLIST_PAGE_SIZE - 1,
        },
        headers: { Referer: 'https://y.qq.com/', 'User-Agent': BROWSER_USER_AGENT },
        timeout: 15000,
        responseType: 'json',
    });
    assertPlaylistHttpSuccess(resp.status);
    const list = resp.data?.data?.list;
    if (resp.data?.code !== 0 || !Array.isArray(list)) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    const total = readPlaylistCount(resp.data.data.sum);
    return {
        data: list.map((item: any) => mapTencentSheetItem(item, platform)),
        isEnd:
            list.length < ONLINE_PLAYLIST_PAGE_SIZE ||
            (total !== undefined && start + list.length >= total),
    };
}

function tencentPlaylistResponseError(message = 'QQ 音乐歌单接口响应异常，请稍后重试') {
    return new LxRuntimeError({ code: 'invalid-response' }, message);
}

async function fetchTencentPlaylistPage(
    id: number,
    offset: number,
    limit: number,
    call = activeCall,
) {
    const resp = await axios
        .post(
            'https://u.y.qq.com/cgi-bin/musicu.fcg',
            {
                comm: { ct: 24, cv: 0, uin: '0', format: 'json', platform: 'yqq.json' },
                req: {
                    module: 'music.srfDissInfo.aiDissInfo',
                    method: 'uniform_get_Dissinfo',
                    param: {
                        disstid: id,
                        tag: 1,
                        userinfo: 1,
                        orderlist: 1,
                        song_begin: offset,
                        song_num: limit,
                        onlysonglist: 0,
                    },
                },
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    Referer: 'https://y.qq.com/',
                    'User-Agent': BROWSER_USER_AGENT,
                },
                timeout: 15000,
                responseType: 'json',
            },
            call,
        )
        .catch((error: unknown) => {
            const failure = describeLxFailure(error, 'network');
            throw new LxRuntimeError(
                failure,
                failure.code === 'timeout'
                    ? 'QQ 音乐歌单请求超时，请稍后重试'
                    : 'QQ 音乐歌单请求失败，请检查网络或稍后重试',
            );
        });

    if (resp.status < 200 || resp.status >= 300) {
        throw new LxRuntimeError(
            { code: 'http-status', status: resp.status },
            'QQ 音乐歌单接口响应异常，请稍后重试',
        );
    }
    const request = resp.data?.req;
    const payload = request?.data;
    if (
        [resp.data, request, payload].some(
            (part) => part?.code === -100006 || part?.subcode === 4000,
        )
    ) {
        throw new LxRuntimeError(
            { code: 'playlist-unavailable' },
            'QQ 音乐歌单不可读取，请确认歌单存在且已公开',
        );
    }
    if (resp.data?.code !== 0 || request?.code !== 0 || !payload) {
        throw tencentPlaylistResponseError();
    }
    const { songlist: rows, total_song_num: total, hasmore, dirinfo: directory } = payload;
    if (
        payload.code !== 0 ||
        (payload.subcode != null && payload.subcode !== 0) ||
        Number(directory?.id) !== id ||
        !Array.isArray(rows) ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        (hasmore !== 0 && hasmore !== 1)
    ) {
        throw tencentPlaylistResponseError();
    }

    // 用上游原始条数推进导入偏移，不能使用本地去重后的数量。
    const nextOffset = offset + rows.length;
    const hasMore = hasmore === 1;
    if (
        rows.length > limit ||
        (hasMore ? rows.length === 0 || nextOffset >= total : nextOffset !== total)
    ) {
        throw tencentPlaylistResponseError('QQ 音乐歌单返回的曲目不完整，请稍后重试');
    }
    return { rows, total, hasMore, nextOffset, directory };
}

function mapTencentPlaylistTrack(item: any, platform: string): IMusic.IMusicItem {
    const songmid = typeof item?.mid === 'string' ? item.mid.trim() : '';
    const title = firstCleanSearchText(item?.name, item?.title);
    if (!songmid || !title) {
        throw tencentPlaylistResponseError('QQ 音乐歌单返回的歌曲信息不完整，请稍后重试');
    }

    // 只保留曲目字段，歌曲 MID 与媒体 MID 不互换，也不透传临时播放地址。
    const track = mapTencentSongInfo(
        {
            songmid,
            songid: item.id,
            songname: title,
            singer: item.singer,
            albumname: item.album?.name,
            albummid: item.album?.mid,
            albumid: item.album?.id,
            interval: item.interval,
            strMediaMid: item.file?.media_mid,
            media_mid: item.file?.media_mid,
        },
        platform,
    );
    return {
        ...track,
        name: track.title,
        singer: track.artist,
        songId: item.id,
        albumId: item.album?.id,
    };
}

async function fetchTencentPlaylistInfo(
    sheetItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxSheetInfoResult> {
    // 和导入共用公开接口：按页向上游取曲目，不重复下载整个歌单再截取。
    const id = Number(sheetItem.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new LxRuntimeError({ code: 'invalid-request' });
    }
    const currentPage = Math.max(Number(page) || 1, 1);
    const offset = (currentPage - 1) * ONLINE_PLAYLIST_PAGE_SIZE;
    const { rows, total, hasMore, directory } = await fetchTencentPlaylistPage(
        id,
        offset,
        ONLINE_PLAYLIST_PAGE_SIZE,
    );
    // 当前详情调用按固定页大小换算偏移。如果上游给了不足一页却还有下一页，不能跳过未读曲目。
    if (hasMore && rows.length !== ONLINE_PLAYLIST_PAGE_SIZE) {
        throw tencentPlaylistResponseError('QQ 音乐歌单返回的曲目不完整，请稍后重试');
    }
    return {
        sheetItem: {
            ...sheetItem,
            title: cleanSearchText(directory.title) || sheetItem.title,
            artwork:
                typeof directory.picurl === 'string' && directory.picurl
                    ? directory.picurl
                    : sheetItem.artwork,
            description: cleanSearchText(directory.desc) || sheetItem.description,
            artist: cleanSearchText(directory.host_nick) || sheetItem.artist,
            playCount: Number(directory.listennum) || sheetItem.playCount,
            worksNum: total,
        },
        musicList: rows.map((item: any) => mapTencentPlaylistTrack(item, platform)),
        isEnd: !hasMore,
    };
}

async function getKugouTopLists(platform: string): Promise<IMusic.IMusicSheetGroupItem[]> {
    const resp = await axios.get('http://mobilecdn.kugou.com/api/v3/rank/list', {
        params: { version: 9108, plat: 0 },
        headers: { Referer: 'https://www.kugou.com/', 'User-Agent': BROWSER_USER_AGENT },
        timeout: 15000,
        responseType: 'json',
    });
    const list = Array.isArray(resp.data?.data?.info) ? resp.data.data.info : [];
    const data = list
        .filter((item: any) => item?.rankid && item?.rankname)
        .map((item: any) => mapKugouSheetItem(item, platform));
    return data.length ? [{ title: '酷狗音乐', data }] : [];
}

async function getKugouTopListDetail(
    topListItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxTopListInfoResult> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const resp = await axios.get('http://mobilecdn.kugou.com/api/v3/rank/song', {
        params: {
            rankid: topListItem.raw?.rankid ?? topListItem.id,
            page: currentPage,
            pagesize: ONLINE_PLAYLIST_PAGE_SIZE,
            version: 9108,
            plat: 0,
        },
        headers: { Referer: 'https://www.kugou.com/', 'User-Agent': BROWSER_USER_AGENT },
        timeout: 15000,
        responseType: 'json',
    });
    const result = resp.data?.data ?? {};
    const list = Array.isArray(result.info) ? result.info : [];
    const musicList = list.map((item: any) => mapKugouSongInfo(item, platform));
    const total = Number(result.total ?? 0);
    return {
        topListItem,
        musicList,
        isEnd:
            musicList.length < ONLINE_PLAYLIST_PAGE_SIZE ||
            (total > 0 && currentPage * ONLINE_PLAYLIST_PAGE_SIZE >= total),
    };
}

async function getKugouRecommendSheetTags(): Promise<ILxRecommendSheetTagsResult> {
    const resp = await axios.get(`${KUGOU_CATALOG_BASE}/tag/list`, {
        params: { version: 9108, plat: 0 },
        headers: KUGOU_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });
    const { info: groups } = readKugouPlaylistResult(resp);
    const data = groups
        .map((group: any) => ({
            title: cleanSearchText(group?.name),
            data: (Array.isArray(group?.children) ? group.children : [])
                .filter((item: any) => item?.name)
                .map((item: any) => mapRecommendTag(item.special_tag_id ?? item.id, item.name)),
        }))
        .filter((group: IMusic.IMusicSheetGroupItem) => group.data.length);
    const hotTags = groups.flatMap((group: any) =>
        (Array.isArray(group?.children) ? group.children : [])
            .filter((item: any) => item?.is_hot && item?.name)
            .map((item: any) => mapRecommendTag(item.special_tag_id ?? item.id, item.name)),
    );
    return {
        pinned: hotTags.length
            ? hotTags.slice(0, 8)
            : data.flatMap((group: IMusic.IMusicSheetGroupItem) => group.data).slice(0, 8),
        data,
    };
}

async function getKugouRecommendSheetsByTag(
    tag: IMedia.IUnique,
    page: number,
    platform: string,
): Promise<ILxPaginationResponse<IMusic.IMusicSheetItem>> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const keyword = cleanSearchText(tag?.title) || '热门';
    const resp = await axios.get(`${KUGOU_CATALOG_BASE}/search/special`, {
        params: { keyword, page: currentPage, pagesize: ONLINE_PLAYLIST_PAGE_SIZE },
        headers: KUGOU_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });
    const { info: list, total: rawTotal } = readKugouPlaylistResult(resp);
    const total = readPlaylistCount(rawTotal);
    return {
        data: list.map((item: any) => mapKugouSheetItem(item, platform)),
        isEnd:
            list.length < ONLINE_PLAYLIST_PAGE_SIZE ||
            (total !== undefined && currentPage * ONLINE_PLAYLIST_PAGE_SIZE >= total),
    };
}

function readKugouPlaylistResult({ status, data }: { status: number; data: any }): {
    info: any[];
    total?: unknown;
} {
    assertPlaylistHttpSuccess(status);
    if (
        Number(data?.status) !== 1 ||
        (data.errcode != null && Number(data.errcode) !== 0) ||
        !Array.isArray(data?.data?.info)
    ) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    return data.data;
}

function mapKugouPlaylistTracks(rows: any[], platform: string): IMusic.IMusicItem[] {
    return rows.map((row) => {
        if (!row || typeof row !== 'object') throw new LxRuntimeError({ code: 'invalid-response' });
        const track = mapKugouSongInfo(row, platform);
        if (!track.id || !track.title) throw new LxRuntimeError({ code: 'invalid-response' });
        return track;
    });
}

async function fetchKugouPlaylistPage(
    playlistId: string,
    page: number,
    pageSize: number,
    call = activeCall,
) {
    // mobilecdn.kugou.com 的 HTTPS 证书不覆盖旧域名，不放宽 TLS 校验。
    const resp = await withLxCall(call, () =>
        axios.get(`${KUGOU_CATALOG_BASE}/special/song`, {
            params: { specialid: playlistId, page, pagesize: pageSize, plat: 0, version: 9108 },
            headers: KUGOU_HEADERS,
            timeout: 15000,
            responseType: 'json',
        }),
    );
    const { info: rows, total: rawTotal } = readKugouPlaylistResult(resp);
    const total = readPlaylistCount(rawTotal);
    const offset = (page - 1) * pageSize;
    if (
        total === undefined ||
        rows.length > Math.min(pageSize, Math.max(0, total - offset)) ||
        (offset < total && rows.length === 0)
    ) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    return { rows, total, isEnd: offset + pageSize >= total };
}

async function fetchKugouPlaylistInfo(
    sheetItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxSheetInfoResult> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const { rows, total, isEnd } = await fetchKugouPlaylistPage(
        String(sheetItem.raw?.specialid ?? sheetItem.id),
        currentPage,
        ONLINE_PLAYLIST_PAGE_SIZE,
    );
    return {
        sheetItem: { ...sheetItem, worksNum: total },
        musicList: mapKugouPlaylistTracks(rows, platform),
        isEnd,
    };
}

async function getKuwoTopLists(platform: string): Promise<IMusic.IMusicSheetGroupItem[]> {
    try {
        const resp = await axios.get(
            'https://qukudata.kuwo.cn/q.k?op=query&cont=tree&node=2&pn=0&rn=1000&fmt=json&level=2',
            {
                headers: KUWO_HEADERS,
                timeout: 15000,
                responseType: 'json',
            },
        );
        const boards = Array.isArray(resp.data?.child) ? resp.data.child : [];
        const data = boards
            .filter(
                (item: any) =>
                    String(item?.source ?? '') === '1' && item?.sourceid != null && item?.name,
            )
            .map((item: any) => mapKuwoSheetItem(item, platform));
        if (data.length) return [{ title: '酷我音乐', data }];
    } catch {
        // 目录接口失败时继续使用静态榜单，不阻塞排行榜页面。
    }

    return [
        {
            title: '酷我音乐',
            data: KUWO_TOP_LIST_BOARDS.map((item) => mapKuwoSheetItem(item, platform)),
        },
    ];
}

async function getKuwoTopListDetail(
    topListItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxTopListInfoResult> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const boardId = String(
        topListItem.raw?.sourceid ??
            topListItem.raw?.bangid ??
            topListItem.raw?.id ??
            topListItem.id,
    ).replace(/^kw__/, '');
    if (!boardId) return { topListItem, musicList: [], isEnd: true };

    const url = `https://wbd.kuwo.cn/api/bd/bang/bang_info?${encodeKuwoWbdParam({
        uid: '',
        devId: '',
        sFrom: 'kuwo_sdk',
        user_type: 'AP',
        carSource: 'kwplayercar_ar_6.0.1.0_apk_keluze.apk',
        id: boardId,
        pn: currentPage - 1,
        rn: ONLINE_PLAYLIST_PAGE_SIZE,
    })}`;
    const resp = await axios.get(url, {
        headers: KUWO_HEADERS,
        timeout: 15000,
        responseType: 'text',
    });
    const decoded = decodeKuwoWbdData(resp.data);
    if (Number(decoded?.code) !== 200) throw new Error('酷我榜单接口响应异常');

    const payload = decoded?.data ?? {};
    const rows = Array.isArray(payload.musiclist) ? payload.musiclist : [];
    const total = Number(payload.total ?? 0);
    const musicList = rows.map((item: any) => mapKuwoSongInfo(item, platform));
    const title = cleanSearchText(payload.name);
    const artwork = buildKuwoArtwork(payload.pic);
    const description = cleanSearchText(payload.info);

    return {
        topListItem: {
            ...topListItem,
            title: title || topListItem.title,
            artwork: artwork ?? topListItem.artwork,
            description: description || topListItem.description,
            worksNum: total || topListItem.worksNum,
            raw: {
                ...topListItem.raw,
                name: payload.name ?? topListItem.raw?.name,
                pic: payload.pic ?? topListItem.raw?.pic,
                info: payload.info ?? topListItem.raw?.info,
                total: payload.total ?? topListItem.raw?.total,
            },
        },
        musicList,
        isEnd:
            musicList.length < ONLINE_PLAYLIST_PAGE_SIZE ||
            (total > 0 && currentPage * ONLINE_PLAYLIST_PAGE_SIZE >= total),
    };
}

function mapKuwoRecommendTag(item: any): IMusic.IMusicSheetItem | null {
    const digest = String(item?.digest ?? '');
    if (digest !== '10000' || item?.id == null || !item?.name) return null;
    return mapRecommendTag(`${item.id}-${digest}`, item.name);
}

async function getKuwoRecommendSheetTags(): Promise<ILxRecommendSheetTagsResult> {
    const [tagResult, hotTagResult] = await Promise.allSettled([
        axios.get(
            'https://wapi.kuwo.cn/api/pc/classify/playlist/getTagList?cmd=rcm_keyword_playlist&user=0&prod=kwplayer_pc_9.0.5.0&vipver=9.0.5.0&source=kwplayer_pc_9.0.5.0&loginUid=0&loginSid=0&appUid=76039576',
            { headers: KUWO_HEADERS, timeout: 15000, responseType: 'json' },
        ),
        axios.get(
            'https://wapi.kuwo.cn/api/pc/classify/playlist/getRcmTagList?loginUid=0&loginSid=0&appUid=76039576',
            { headers: KUWO_HEADERS, timeout: 15000, responseType: 'json' },
        ),
    ]);

    const groups =
        tagResult.status === 'fulfilled' && Number(tagResult.value.data?.code) === 200
            ? (Array.isArray(tagResult.value.data?.data) ? tagResult.value.data.data : [])
                  .map((group: any) => ({
                      title: cleanSearchText(group?.name) || '分类',
                      data: (Array.isArray(group?.data) ? group.data : [])
                          .map(mapKuwoRecommendTag)
                          .filter((item): item is IMusic.IMusicSheetItem => item != null),
                  }))
                  .filter((group: IMusic.IMusicSheetGroupItem) => group.data.length)
            : [];

    const hotTags =
        hotTagResult.status === 'fulfilled' && Number(hotTagResult.value.data?.code) === 200
            ? (Array.isArray(hotTagResult.value.data?.data?.[0]?.data)
                  ? hotTagResult.value.data.data[0].data
                  : []
              )
                  .map(mapKuwoRecommendTag)
                  .filter((item): item is IMusic.IMusicSheetItem => item != null)
            : [];
    const allTags = groups.flatMap((group: IMusic.IMusicSheetGroupItem) => group.data);
    return {
        pinned: (hotTags.length ? hotTags : allTags).slice(0, 8),
        data: groups,
    };
}

async function getKuwoRecommendSheetsByTag(
    tag: IMedia.IUnique,
    page: number,
    platform: string,
): Promise<ILxPaginationResponse<IMusic.IMusicSheetItem>> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const rawTagId = String(tag?.id ?? '').trim();
    const separator = rawTagId.indexOf('-');
    const tagId = separator > 0 ? rawTagId.slice(0, separator) : rawTagId;
    const digest = separator > 0 ? rawTagId.slice(separator + 1) : '';
    // 专区等非 10000 标签对应的是多类型聚合，暂不混入普通歌单列表。
    if (tagId && digest && digest !== '10000') return { data: [], isEnd: true };

    const base = 'https://wapi.kuwo.cn/api/pc/classify/playlist';
    const common = 'loginUid=0&loginSid=0&appUid=76039576';
    const url =
        tagId && tagId !== 'all'
            ? `${base}/getTagPlayList?${common}&pn=${currentPage}&id=${encodeURIComponent(tagId)}&rn=${ONLINE_PLAYLIST_PAGE_SIZE}`
            : `${base}/getRcmPlayList?${common}&&pn=${currentPage}&rn=${ONLINE_PLAYLIST_PAGE_SIZE}&order=hot`;
    const resp = await axios.get(url, {
        headers: KUWO_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });
    assertPlaylistHttpSuccess(resp.status);
    const payload = resp.data?.data ?? {};
    const rows = payload.data;
    if (Number(resp.data?.code) !== 200 || !Array.isArray(rows)) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    const total = readPlaylistCount(payload.total);
    const data = rows
        .filter((item: any) => item?.id != null && item?.name)
        .map((item: any) => mapKuwoSheetItem(item, platform));
    return {
        data,
        isEnd:
            data.length < ONLINE_PLAYLIST_PAGE_SIZE ||
            (total !== undefined && currentPage * ONLINE_PLAYLIST_PAGE_SIZE >= total),
    };
}

async function fetchKuwoPlaylistInfo(
    sheetItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxSheetInfoResult | null> {
    const playlistId = String(sheetItem.raw?.id ?? sheetItem.id).replace(/^digest-\d+__/, '');
    if (!playlistId) return null;

    const currentPage = Math.max(Number(page) || 1, 1);
    const resp = await axios.get('https://nplserver.kuwo.cn/pl.svc', {
        params: {
            op: 'getlistinfo',
            pid: playlistId,
            pn: currentPage - 1,
            rn: ONLINE_PLAYLIST_PAGE_SIZE,
            encode: 'utf8',
            keyset: 'pl2012',
            identity: 'kuwo',
            pcmp4: 1,
            vipver: 'MUSIC_9.0.5.0_W1',
            newver: 1,
        },
        headers: KUWO_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });
    assertPlaylistHttpSuccess(resp.status);
    const total = readPlaylistCount(resp.data?.total);
    const rows = resp.data?.musiclist;
    const offset = (currentPage - 1) * ONLINE_PLAYLIST_PAGE_SIZE;
    if (
        resp.data?.result !== 'ok' ||
        total === undefined ||
        !Array.isArray(rows) ||
        rows.length > Math.min(ONLINE_PLAYLIST_PAGE_SIZE, Math.max(0, total - offset)) ||
        (offset < total && rows.length === 0)
    ) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    const musicList = rows.map((row: any) => {
        if (!row || typeof row !== 'object') throw new LxRuntimeError({ code: 'invalid-response' });
        const track = mapKuwoSongInfo(row, platform);
        if (!track.id || !track.title) throw new LxRuntimeError({ code: 'invalid-response' });
        return track;
    });
    return {
        sheetItem: {
            ...sheetItem,
            title: cleanSearchText(resp.data?.title) || sheetItem.title,
            artwork: buildKuwoArtwork(resp.data?.pic) ?? sheetItem.artwork,
            description: cleanSearchText(resp.data?.info) || sheetItem.description,
            artist: cleanSearchText(resp.data?.uname) || sheetItem.artist,
            worksNum: total,
        },
        musicList,
        isEnd: offset + ONLINE_PLAYLIST_PAGE_SIZE >= total,
    };
}

async function getKuwoMusicSheetInfo(
    sheetItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxSheetInfoResult | null> {
    return fetchKuwoPlaylistInfo(sheetItem, page, platform);
}

async function getNeteaseTopLists(platform: string): Promise<IMusic.IMusicSheetGroupItem[]> {
    const resp = await axios.get('https://music.163.com/api/toplist/detail', {
        headers: NETEASE_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });

    const list = Array.isArray(resp.data?.list) ? resp.data.list : [];
    const data = list
        .filter((item: any) => item?.id && item?.name)
        .map((item: any) => mapNeteaseSheetItem(item, platform));

    return data.length ? [{ title: '网易云音乐', data }] : [];
}

async function fetchNeteasePlaylistInfo(
    sheetItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxSheetInfoResult | null> {
    const playlistId = sheetItem.raw?.id ?? sheetItem.id;
    if (!playlistId) return null;

    const call = activeCall;
    const currentPage = Math.max(Number(page) || 1, 1);
    const offset = (currentPage - 1) * NETEASE_PLAYLIST_PAGE_SIZE;
    const resp = await axios.get('https://music.163.com/api/v6/playlist/detail', {
        params: {
            id: playlistId,
            n: NETEASE_PLAYLIST_PAGE_SIZE,
            s: 0,
        },
        headers: NETEASE_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });

    assertPlaylistHttpSuccess(resp.status);
    const playlist = resp.data?.playlist;
    if (Number(resp.data?.code) !== 200 || String(playlist?.id) !== String(playlistId)) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }

    // 匿名详情只内嵌开头几首，完整顺序来自 trackIds，不能把预览当成全部曲目。
    const entries = playlist.trackIds ?? playlist.tracks;
    const total = readPlaylistCount(playlist.trackCount);
    if (total === undefined || !Array.isArray(entries) || entries.length !== total) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    const pageIds = entries.slice(offset, offset + NETEASE_PLAYLIST_PAGE_SIZE).map((item) => {
        const id = String(item?.id ?? '');
        if (!/^\d+$/.test(id)) throw new LxRuntimeError({ code: 'invalid-response' });
        return id;
    });
    const embedded = Array.isArray(playlist.tracks) ? playlist.tracks : [];
    const details = new Map<string, any>(
        embedded
            .filter((song) => cleanSearchText(song?.name))
            .map((song) => [String(song.id), song]),
    );
    const missingIds = [...new Set(pageIds.filter((id) => !details.has(id)))];
    if (missingIds.length) {
        const fetched = await withLxCall(call, () => fetchNeteaseSongDetails(missingIds, true));
        for (const [id, song] of fetched) details.set(id, song);
    }
    const musicList = pageIds.map((id) => {
        const song = details.get(id);
        if (!cleanSearchText(song?.name)) throw new LxRuntimeError({ code: 'invalid-response' });
        return mapNeteaseSongInfo(song, platform) as IMusic.IMusicItem;
    });

    return {
        sheetItem: {
            ...sheetItem,
            ...mapNeteaseSheetItem(playlist, platform),
        },
        musicList,
        isEnd: offset + pageIds.length >= total,
    };
}

async function getNeteaseTopListDetail(
    topListItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxTopListInfoResult> {
    const result = await fetchNeteasePlaylistInfo(topListItem, page, platform);
    return {
        topListItem: result?.sheetItem ?? topListItem,
        musicList: result?.musicList ?? [],
        isEnd: result?.isEnd ?? true,
    };
}

async function getNeteaseRecommendSheetTags(): Promise<ILxRecommendSheetTagsResult> {
    const resp = await axios.get('https://music.163.com/api/playlist/hottags', {
        headers: NETEASE_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });

    const tags: any[] = Array.isArray(resp.data?.tags) ? resp.data.tags : [];
    const mappedTags = tags.map(mapNeteaseTag).filter((item) => item.id);

    return {
        pinned: mappedTags.slice(0, 8),
        data: mappedTags.length ? [{ title: '热门分类', data: mappedTags }] : [],
    };
}

async function getNeteaseRecommendSheetsByTag(
    tag: IMedia.IUnique,
    page: number,
    platform: string,
): Promise<ILxPaginationResponse<IMusic.IMusicSheetItem>> {
    const currentPage = Math.max(Number(page) || 1, 1);
    const category = cleanSearchText(tag?.title ?? tag?.id) || '全部';
    const resp = await axios.get('https://music.163.com/api/playlist/list', {
        params: {
            cat: category,
            order: 'hot',
            offset: (currentPage - 1) * NETEASE_PLAYLIST_PAGE_SIZE,
            limit: NETEASE_PLAYLIST_PAGE_SIZE,
            total: currentPage === 1,
        },
        headers: NETEASE_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });

    assertPlaylistHttpSuccess(resp.status);
    const playlists = resp.data?.playlists;
    if (Number(resp.data?.code) !== 200 || !Array.isArray(playlists)) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    const total = readPlaylistCount(resp.data?.total);
    return {
        data: playlists.map((item: any) => mapNeteaseSheetItem(item, platform)),
        isEnd:
            resp.data?.more === false ||
            playlists.length < NETEASE_PLAYLIST_PAGE_SIZE ||
            (total !== undefined && currentPage * NETEASE_PLAYLIST_PAGE_SIZE >= total),
    };
}

async function getNeteaseMusicSheetInfo(
    sheetItem: IMusic.IMusicSheetItem,
    page: number,
    platform: string,
): Promise<ILxSheetInfoResult | null> {
    return fetchNeteasePlaylistInfo(sheetItem, page, platform);
}

async function getNeteaseAlbumInfo(
    albumItem: IAlbum.IAlbumItem,
    page: number,
    platform: string,
): Promise<IPlugin.IAlbumInfoResult | null> {
    if (page > 1) {
        return {
            albumItem,
            musicList: [],
            isEnd: true,
        };
    }

    const albumId = albumItem.raw?.id ?? albumItem.id;
    if (!albumId) return null;

    const resp = await axios.get(`https://music.163.com/api/v1/album/${albumId}`, {
        headers: NETEASE_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });

    const album = resp.data?.album ?? albumItem.raw ?? {};
    const songs = Array.isArray(resp.data?.songs)
        ? resp.data.songs
        : Array.isArray(album?.songs)
          ? album.songs
          : [];

    return {
        albumItem: {
            ...albumItem,
            ...mapNeteaseAlbumItem(album, platform),
        },
        musicList: songs
            .filter((item: any) => item?.id)
            .map((item: any) => mapNeteaseSongInfo(item, platform) as IMusic.IMusicItem),
        isEnd: true,
    };
}

async function getNeteaseArtistWorks(
    artistItem: IArtist.IArtistItem,
    page: number,
    type: IArtist.ArtistMediaType,
    platform: string,
): Promise<ILxSearchResult> {
    const artistId = artistItem.id;
    if (!artistId) return { isEnd: true, data: [] };

    const currentPage = Math.max(Number(page) || 1, 1);
    const offset = (currentPage - 1) * LX_SEARCH_PAGE_SIZE;

    if (type === 'album') {
        const resp = await axios.get(`https://music.163.com/api/artist/albums/${artistId}`, {
            params: {
                offset,
                limit: LX_SEARCH_PAGE_SIZE,
            },
            headers: NETEASE_HEADERS,
            timeout: 15000,
            responseType: 'json',
        });

        const albums = Array.isArray(resp.data?.hotAlbums) ? resp.data.hotAlbums : [];
        return {
            isEnd: resp.data?.more === false || albums.length < LX_SEARCH_PAGE_SIZE,
            data: albums.map((item: any) => mapNeteaseAlbumItem(item, platform)),
        };
    }

    const resp = await axios.get('https://music.163.com/api/v1/artist/songs', {
        params: {
            id: artistId,
            order: 'hot',
            offset,
            limit: LX_SEARCH_PAGE_SIZE,
        },
        headers: NETEASE_HEADERS,
        timeout: 15000,
        responseType: 'json',
    });

    const songs = Array.isArray(resp.data?.songs) ? resp.data.songs : [];
    const total = Number(resp.data?.total ?? 0);
    return {
        isEnd:
            resp.data?.more === false ||
            songs.length < LX_SEARCH_PAGE_SIZE ||
            (total > 0 && currentPage * LX_SEARCH_PAGE_SIZE >= total),
        data: songs.map((item: any) => mapNeteaseSongInfo(item, platform)),
    };
}

function parseNeteaseSheetLink(urlLike: string): IParsedSheetLink | null {
    const id =
        getUrlParam(urlLike, ['id', 'playlistId']) ??
        urlLike.match(/\/playlist\/(?:detail\/)?(\d+)/i)?.[1] ??
        parseNumericInput(urlLike);
    return id ? { id } : null;
}

function parseTencentSheetLink(urlLike: string): IParsedSheetLink | null {
    const id =
        urlLike.match(/\/playlist\/(\d+)/i)?.[1] ??
        getUrlParam(urlLike, ['disstid', 'id', 'dirid']) ??
        parseNumericInput(urlLike);
    return id && /^\d+$/.test(id) ? { id } : null;
}

function parseKuwoSheetLink(urlLike: string): IParsedSheetLink | null {
    const id =
        getUrlParam(urlLike, ['pid', 'playlistId', 'id']) ??
        urlLike.match(/\/playlist(?:_detail)?\/(\d+)/i)?.[1] ??
        urlLike.match(/\/play_detail\/(\d+)/i)?.[1] ??
        parseNumericInput(urlLike);
    return id ? { id } : null;
}

function parseKugouSheetLink(urlLike: string): IParsedSheetLink | null {
    const collection =
        getUrlParam(urlLike, ['global_specialid', 'global_collection_id']) ??
        urlLike.match(/collection_[\w-]+/i)?.[0];
    if (collection) {
        return {
            id: collection,
            url: extractFirstUrl(urlLike) ?? urlLike,
            collection: true,
        };
    }

    const id =
        getUrlParam(urlLike, ['specialid', 'global_collection_id', 'id']) ??
        urlLike.match(/\/special\/single\/(\d+)\.html/i)?.[1] ??
        urlLike.match(/\/plist\/list\/(\d+)/i)?.[1] ??
        urlLike.match(/\/playlist\/(\d+)/i)?.[1] ??
        parseNumericInput(urlLike);
    return id ? { id } : null;
}

function extractKugouCollectionData(html: string): any[] {
    const marker = html.match(/var\s+data\s*=\s*\[/);
    if (!marker?.index) return [];

    const start = html.indexOf('[', marker.index);
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < html.length; i += 1) {
        const ch = html[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (ch === '"') {
            inString = !inString;
            continue;
        }
        if (inString) continue;
        if (ch === '[') {
            depth += 1;
        } else if (ch === ']') {
            depth -= 1;
            if (depth === 0) {
                try {
                    const parsed = JSON.parse(html.slice(start, i + 1));
                    return Array.isArray(parsed) ? parsed : [];
                } catch {
                    return [];
                }
            }
        }
    }

    return [];
}

async function importNeteaseMusicSheet(
    urlLike: string,
    platform: string,
): Promise<IMusic.IMusicItem[]> {
    const resolved = await resolveShareUrl(urlLike);
    const parsed = parseNeteaseSheetLink(resolved);
    if (!parsed?.id) return [];

    const sheet = await fetchNeteasePlaylistInfo(
        { id: parsed.id, platform, title: '' },
        1,
        platform,
    );
    if (!sheet?.sheetItem?.raw) return sheet?.musicList ?? [];

    const raw = sheet.sheetItem.raw;
    const trackIds = Array.isArray(raw.trackIds)
        ? raw.trackIds.map((item: any) => item?.id).filter(Boolean)
        : [];
    if (!trackIds.length) return sheet.musicList ?? [];

    const chunks: unknown[][] = [];
    for (let i = 0; i < trackIds.length; i += 500) {
        chunks.push(trackIds.slice(i, i + 500));
    }

    const musicList: IMusic.IMusicItem[] = [];
    for (const chunk of chunks) {
        const detailById = await fetchNeteaseSongDetails(chunk);
        for (const id of chunk) {
            const song = detailById.get(String(id));
            if (song) {
                musicList.push(mapNeteaseSongInfo(song, platform) as IMusic.IMusicItem);
            }
        }
    }

    return musicList;
}

async function importTencentMusicSheet(
    urlLike: string,
    platform: string,
): Promise<IMusic.IMusicItem[]> {
    const parsed = parseTencentSheetLink(extractFirstUrl(urlLike) ?? urlLike);
    const id = Number(parsed?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return [];
    const call = activeCall;

    const songs = new Map<string, IMusic.IMusicItem>();
    for (let offset = 0; ; ) {
        const { rows, total, hasMore, nextOffset } = await fetchTencentPlaylistPage(
            id,
            offset,
            TENCENT_IMPORT_PAGE_SIZE,
            call,
        );
        if (Math.max(total, nextOffset) > MAX_MUSIC_PER_SHEET) {
            throw new Error('QQ 音乐歌单超出单个歌单的曲目上限');
        }

        for (const item of rows) {
            const track = mapTencentPlaylistTrack(item, platform);
            if (!songs.has(track.id)) songs.set(track.id, track);
        }

        if (!hasMore) return [...songs.values()];
        offset = nextOffset;
    }
}

async function importKuwoMusicSheet(
    urlLike: string,
    platform: string,
): Promise<IMusic.IMusicItem[]> {
    const resolved = await resolveShareUrl(urlLike);
    const parsed = parseKuwoSheetLink(resolved);
    if (!parsed?.id) return [];

    const firstResp = await axios.get('https://nplserver.kuwo.cn/pl.svc', {
        params: {
            op: 'getlistinfo',
            pid: parsed.id,
            pn: 0,
            rn: 1,
            encode: 'utf8',
            keyset: 'pl2012',
        },
        headers: {
            Referer: 'https://www.kuwo.cn/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    const total = Number(firstResp.data?.total ?? 0);
    const resp = await axios.get('https://nplserver.kuwo.cn/pl.svc', {
        params: {
            op: 'getlistinfo',
            pid: parsed.id,
            pn: 0,
            rn: Math.max(total, 500),
            encode: 'utf8',
            keyset: 'pl2012',
        },
        headers: {
            Referer: 'https://www.kuwo.cn/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    const list = Array.isArray(resp.data?.musiclist) ? resp.data.musiclist : [];
    return list.map((item: any) => mapKuwoSongInfo(item, platform));
}

async function importKugouMusicSheet(
    urlLike: string,
    platform: string,
): Promise<IMusic.IMusicItem[]> {
    const call = activeCall;
    const resolved = await resolveShareUrl(urlLike);
    const parsed = parseKugouSheetLink(resolved);
    if (!parsed?.id) return [];

    if (parsed.collection) {
        const url = `https://www.kugou.com/yy/special/single/${parsed.id}.html`;
        const resp = await withLxCall(call, () =>
            axios.get(url, { headers: KUGOU_HEADERS, timeout: 15000, responseType: 'text' }),
        );
        return extractKugouCollectionData(String(resp.data)).map((item: any) =>
            mapKugouSongInfo(item, platform),
        );
    }

    const pageSize = 200;
    const musicList: IMusic.IMusicItem[] = [];
    for (let page = 1; page <= 20; page++) {
        const { rows, isEnd } = await fetchKugouPlaylistPage(parsed.id, page, pageSize, call);
        musicList.push(...mapKugouPlaylistTracks(rows, platform));
        if (isEnd) break;
    }

    return musicList;
}

async function searchTencentMusic(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'music'>> {
    const resp = await axios.get('https://c.y.qq.com/soso/fcgi-bin/client_search_cp', {
        params: {
            format: 'json',
            w: query,
            p: page,
            n: LX_SEARCH_PAGE_SIZE,
        },
        headers: {
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    if (resp.status < 200 || resp.status >= 300) {
        throw new LxRuntimeError({ code: 'http-status', status: resp.status });
    }
    const song = resp.data?.data?.song;
    if (resp.data?.code !== 0 || !Array.isArray(song?.list)) {
        throw new LxRuntimeError({ code: 'invalid-response' });
    }
    const list: unknown[] = song.list;
    return {
        isEnd:
            list.length < LX_SEARCH_PAGE_SIZE || page * LX_SEARCH_PAGE_SIZE >= (song.totalnum ?? 0),
        data: list
            .filter((item) => item && typeof item === 'object')
            .map((item) => mapTencentSongInfo(item, platform))
            .filter((item) => item.id),
    };
}

async function searchNeteaseMusic(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'music'>> {
    const currentPage = Math.max(page, 1);
    const resp = await axios.post(
        'https://music.163.com/api/search/get/web',
        new URLSearchParams({
            s: query,
            type: '1',
            offset: String((currentPage - 1) * LX_SEARCH_PAGE_SIZE),
            limit: String(LX_SEARCH_PAGE_SIZE),
        }).toString(),
        {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Referer: 'https://music.163.com/',
                'User-Agent': BROWSER_USER_AGENT,
            },
            timeout: 15000,
            responseType: 'json',
        },
    );

    const result = resp.data?.result ?? {};
    const list = Array.isArray(result.songs) ? result.songs : [];
    const total = Number(result.songCount ?? 0);
    const detailById = await fetchNeteaseSongDetails(list.map((item: any) => item.id));

    return {
        isEnd: list.length < LX_SEARCH_PAGE_SIZE || currentPage * LX_SEARCH_PAGE_SIZE >= total,
        data: list.map((item: any) => {
            const detail = detailById.get(String(item.id));
            const merged = {
                ...mapNeteaseSongInfo(detail ?? item, platform),
                raw: {
                    ...item,
                    detail,
                },
            };

            if (!merged.album) merged.album = cleanSearchText(item.album?.name);
            if (!merged.artwork) merged.artwork = item.album?.picUrl ?? item.album?.blurPicUrl;
            if (!merged.duration) merged.duration = normalizeDurationSeconds(item.duration);
            return merged;
        }),
    };
}

async function searchNeteaseAlbum(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'album'>> {
    const currentPage = Math.max(page, 1);
    const resp = await axios.post(
        'https://music.163.com/api/search/get/web',
        new URLSearchParams({
            s: query,
            type: '10',
            offset: String((currentPage - 1) * LX_SEARCH_PAGE_SIZE),
            limit: String(LX_SEARCH_PAGE_SIZE),
        }).toString(),
        {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                ...NETEASE_HEADERS,
            },
            timeout: 15000,
            responseType: 'json',
        },
    );

    const result = resp.data?.result ?? {};
    const list = Array.isArray(result.albums) ? result.albums : [];
    const total = Number(result.albumCount ?? 0);

    return {
        isEnd: list.length < LX_SEARCH_PAGE_SIZE || currentPage * LX_SEARCH_PAGE_SIZE >= total,
        data: list.map((item: any) => mapNeteaseAlbumItem(item, platform)),
    };
}

async function searchNeteaseArtist(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'artist'>> {
    const currentPage = Math.max(page, 1);
    const resp = await axios.post(
        'https://music.163.com/api/search/get/web',
        new URLSearchParams({
            s: query,
            type: '100',
            offset: String((currentPage - 1) * LX_SEARCH_PAGE_SIZE),
            limit: String(LX_SEARCH_PAGE_SIZE),
        }).toString(),
        {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                ...NETEASE_HEADERS,
            },
            timeout: 15000,
            responseType: 'json',
        },
    );

    const result = resp.data?.result ?? {};
    const list = Array.isArray(result.artists) ? result.artists : [];
    const total = Number(result.artistCount ?? 0);

    return {
        isEnd: list.length < LX_SEARCH_PAGE_SIZE || currentPage * LX_SEARCH_PAGE_SIZE >= total,
        data: list.map((item: any) => mapNeteaseArtistItem(item, platform)),
    };
}

async function searchNeteaseSheet(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'sheet'>> {
    const currentPage = Math.max(page, 1);
    const resp = await axios.post(
        'https://music.163.com/api/search/get/web',
        new URLSearchParams({
            s: query,
            type: '1000',
            offset: String((currentPage - 1) * LX_SEARCH_PAGE_SIZE),
            limit: String(LX_SEARCH_PAGE_SIZE),
        }).toString(),
        {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                ...NETEASE_HEADERS,
            },
            timeout: 15000,
            responseType: 'json',
        },
    );

    const result = resp.data?.result ?? {};
    const list = Array.isArray(result.playlists) ? result.playlists : [];
    const total = Number(result.playlistCount ?? 0);

    return {
        isEnd: list.length < LX_SEARCH_PAGE_SIZE || currentPage * LX_SEARCH_PAGE_SIZE >= total,
        data: list.map((item: any) => mapNeteaseSheetItem(item, platform)),
    };
}

async function searchKugouMusic(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'music'>> {
    const resp = await axios.get('https://mobiles.kugou.com/api/v3/search/song', {
        params: {
            format: 'json',
            keyword: query,
            page,
            pagesize: LX_SEARCH_PAGE_SIZE,
            showtype: 1,
        },
        headers: {
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    const data = resp.data?.data ?? {};
    const list = Array.isArray(data.info) ? data.info : [];
    return {
        isEnd: list.length < LX_SEARCH_PAGE_SIZE || page * LX_SEARCH_PAGE_SIZE >= (data.total ?? 0),
        data: list.map((item: any) => mapKugouSongInfo(item, platform)),
    };
}

async function searchKuwoMusic(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'music'>> {
    const currentPage = Math.max(page, 1);
    const resp = await axios.get('https://search.kuwo.cn/r.s', {
        params: {
            client: 'kt',
            all: query,
            pn: currentPage - 1,
            rn: LX_SEARCH_PAGE_SIZE,
            uid: 0,
            ver: 'kwplayer_ar_9.2.2.1',
            vipver: 1,
            show_copyright_off: 1,
            newver: 1,
            ft: 'music',
            cluster: 0,
            strategy: 2012,
            encoding: 'utf8',
            rformat: 'json',
            mobi: 1,
        },
        headers: {
            Referer: 'https://www.kuwo.cn/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    const list = Array.isArray(resp.data?.abslist) ? resp.data.abslist : [];
    const total = Number(resp.data?.TOTAL ?? resp.data?.HIT ?? 0);
    return {
        isEnd: list.length < LX_SEARCH_PAGE_SIZE || currentPage * LX_SEARCH_PAGE_SIZE >= total,
        data: list.map((item: any) => mapKuwoSongInfo(item, platform)),
    };
}

async function searchMiguMusic(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'music'>> {
    const currentPage = Math.max(page, 1);
    const resp = await axios.get(
        'https://pd.musicapp.migu.cn/MIGUM2.0/v1.0/content/search_all.do',
        {
            params: {
                text: query,
                pageNo: currentPage,
                pageSize: LX_SEARCH_PAGE_SIZE,
                searchSwitch: JSON.stringify({
                    song: 1,
                    album: 0,
                    singer: 0,
                    tagSong: 0,
                    mvSong: 0,
                    songlist: 0,
                    bestShow: 1,
                }),
            },
            headers: {
                Referer: 'http://music.migu.cn/',
                'User-Agent': MOBILE_USER_AGENT,
            },
            timeout: 15000,
            responseType: 'json',
        },
    );

    const result = resp.data?.songResultData ?? {};
    const list = Array.isArray(result.result) ? result.result : [];
    const total = Number(result.totalCount ?? 0);
    return {
        isEnd: list.length < LX_SEARCH_PAGE_SIZE || currentPage * LX_SEARCH_PAGE_SIZE >= total,
        data: list.map((item: any) => {
            const id = String(item.copyrightId ?? item.contentId ?? item.id);
            return {
                id,
                platform,
                title: cleanSearchText(item.name),
                artist: normalizeArtistNames(item.singers),
                album: cleanSearchText(item.albums?.[0]?.name),
                artwork: pickMiguArtwork(item.imgItems),
                raw: item,
                songId: item.id,
                songmid: id,
                contentId: item.contentId,
                copyrightId: item.copyrightId,
                lrc: item.lyricUrl,
            };
        }),
    };
}

async function searchQishuiMusic(
    query: string,
    page: number,
    platform: string,
): Promise<IPlugin.ISearchResult<'music'>> {
    const result = await searchQishuiTracks(query, Math.max(page, 1));
    return {
        isEnd: result.isEnd,
        data: result.tracks.map((track: any) => mapQishuiSongInfo(track, platform)),
    };
}

async function getNeteaseMusicInfo(
    musicInfo: Record<string, any>,
): Promise<Partial<IMusic.IMusicItem> | null> {
    const songId = musicInfo.songmid ?? musicInfo.songId ?? musicInfo.id;
    const detailById = await fetchNeteaseSongDetails([songId]);
    const detail = detailById.get(String(songId));
    if (!detail) return null;

    return mapNeteaseSongInfo(detail, musicInfo.platform ?? '');
}

async function getNeteaseLyric(
    musicInfo: Record<string, any>,
): Promise<ILyric.ILyricSource | null> {
    const songId = musicInfo.songmid ?? musicInfo.songId ?? musicInfo.id;
    if (!songId) return null;

    const resp = await axios.get('https://music.163.com/api/song/lyric', {
        params: {
            id: songId,
            lv: 1,
            kv: 1,
            tv: -1,
            // yv / rv 是网易云返回逐字 YRC 与音译 romalrc 的开关；无对应歌词时字段缺省
            yv: -1,
            rv: -1,
        },
        headers: {
            Referer: 'https://music.163.com/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    const rawLrc = decodeTextEntities(resp.data?.lrc?.lyric);
    const translation = decodeTextEntities(resp.data?.tlyric?.lyric);
    const yrc = decodeTextEntities(resp.data?.yrc?.lyric);
    const romanization = decodeTextEntities(resp.data?.romalrc?.lyric);
    if (!rawLrc && !translation && !yrc) return null;

    return {
        rawLrc,
        translation,
        ...(yrc ? { yrc } : {}),
        ...(romanization ? { romanization } : {}),
    };
}

async function getTencentLyric(
    musicInfo: Record<string, any>,
): Promise<ILyric.ILyricSource | null> {
    const songmid =
        musicInfo.songmid ?? musicInfo.media_mid ?? musicInfo.strMediaMid ?? musicInfo.id;
    if (!songmid) return null;

    const resp = await axios.get('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg', {
        params: {
            songmid,
            format: 'json',
            nobase64: 1,
        },
        headers: {
            Referer: 'https://y.qq.com/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    const rawLrc = decodeTextEntities(resp.data?.lyric);
    const translation = decodeTextEntities(resp.data?.trans);
    if (!rawLrc && !translation) return null;

    return {
        rawLrc,
        translation,
    };
}

async function getKugouLyric(musicInfo: Record<string, any>): Promise<ILyric.ILyricSource | null> {
    const hash = musicInfo.hash ?? musicInfo.id;
    const keyword = [
        musicInfo.title ?? musicInfo.songname,
        musicInfo.artist ?? musicInfo.singername,
    ]
        .filter(Boolean)
        .join(' ');
    if (!hash || !keyword) return null;

    const duration = normalizeDurationSeconds(musicInfo.duration);
    const resp = await axios.get('https://lyrics.kugou.com/search', {
        params: {
            ver: 1,
            man: 'yes',
            client: 'pc',
            keyword,
            duration: duration ? duration * 1000 : undefined,
            hash,
        },
        headers: {
            Referer: 'https://www.kugou.com/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    const candidates = Array.isArray(resp.data?.candidates) ? resp.data.candidates : [];
    const candidate = candidates[0];
    if (!candidate?.id || !candidate?.accesskey) return null;

    const downloadResp = await axios.get('https://lyrics.kugou.com/download', {
        params: {
            ver: 1,
            client: 'pc',
            id: candidate.id,
            accesskey: candidate.accesskey,
            fmt: 'lrc',
            charset: 'utf8',
        },
        headers: {
            Referer: 'https://www.kugou.com/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    // 酷狗 fmt=krc 返回的是 base64 后的加密 krc1 数据，需要专用解码器；
    // 这里继续取可直接使用的 LRC，不把加密串塞进 krc 字段误导上层。
    const content = downloadResp.data?.content;
    if (typeof content !== 'string' || !content) return null;

    const rawLrc = decodeTextEntities(decodeBase64Utf8(content));
    return rawLrc ? { rawLrc } : null;
}

async function getKuwoLyric(musicInfo: Record<string, any>): Promise<ILyric.ILyricSource | null> {
    const musicId = String(
        musicInfo.rid ?? musicInfo.songmid ?? musicInfo.DC_TARGETID ?? musicInfo.id ?? '',
    ).replace(/^MUSIC_/, '');
    if (!musicId) return null;

    const resp = await axios.get('https://m.kuwo.cn/newh5/singles/songinfoandlrc', {
        params: {
            musicId,
        },
        headers: {
            Referer: 'https://m.kuwo.cn/',
            'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'json',
    });

    // 酷我 songinfoandlrc 只提供行级 lrclist，没有可直传的逐字格式。
    const rawLrc = buildKuwoLyricText(resp.data?.data?.lrclist);
    return rawLrc ? { rawLrc } : null;
}

async function getMiguLyric(musicInfo: Record<string, any>): Promise<ILyric.ILyricSource | null> {
    const lrcUrl = musicInfo.lrc ?? musicInfo.lyricUrl;
    if (!lrcUrl) return null;

    const resp = await axios.get(lrcUrl, {
        headers: {
            Referer: 'https://music.migu.cn/',
            'User-Agent': MOBILE_USER_AGENT,
        },
        timeout: 15000,
        responseType: 'text',
    });

    const rawLrc = decodeTextEntities(resp.data);
    return rawLrc ? { rawLrc, lrc: lrcUrl } : null;
}

// lyric 搜索复用 music 搜索器：搜索结果项为 IMusicItem（含 raw 字段），
// 关联歌词时由对应的 LX_LYRIC_GETTERS 取词。
const LX_MEDIA_SEARCHERS: Record<
    string,
    Partial<Record<IMedia.SupportMediaType, ILxMediaSearcher>>
> = {
    tx: {
        music: searchTencentMusic,
        lyric: searchTencentMusic,
    },
    kg: {
        music: searchKugouMusic,
        lyric: searchKugouMusic,
    },
    wy: {
        music: searchNeteaseMusic,
        album: searchNeteaseAlbum,
        artist: searchNeteaseArtist,
        sheet: searchNeteaseSheet,
        lyric: searchNeteaseMusic,
    },
    kw: {
        music: searchKuwoMusic,
        lyric: searchKuwoMusic,
    },
    mg: {
        music: searchMiguMusic,
        lyric: searchMiguMusic,
    },
    // 社区音源对汽水平台存在 qs / qishui 两种 key，统一走同一套搜索
    qs: {
        music: searchQishuiMusic,
    },
    qishui: {
        music: searchQishuiMusic,
    },
};

const LX_LYRIC_GETTERS: Record<string, ILxLyricGetter> = {
    tx: getTencentLyric,
    kg: getKugouLyric,
    wy: getNeteaseLyric,
    kw: getKuwoLyric,
    mg: getMiguLyric,
};

const LX_MUSIC_INFO_GETTERS: Record<string, ILxMusicInfoGetter> = {
    wy: getNeteaseMusicInfo,
};

const LX_MUSIC_SHEET_IMPORTERS: Record<string, ILxMusicSheetImporter> = {
    tx: importTencentMusicSheet,
    kg: importKugouMusicSheet,
    wy: importNeteaseMusicSheet,
    kw: importKuwoMusicSheet,
};

const LX_ALBUM_INFO_GETTERS: Record<string, ILxAlbumInfoGetter> = {
    wy: getNeteaseAlbumInfo,
};

const LX_ARTIST_WORKS_GETTERS: Record<string, ILxArtistWorksGetter> = {
    wy: getNeteaseArtistWorks,
};

const LX_TOP_LIST_GETTERS: Record<string, ILxTopListsGetter> = {
    tx: getTencentTopLists,
    kg: getKugouTopLists,
    wy: getNeteaseTopLists,
    kw: getKuwoTopLists,
};

const LX_TOP_LIST_DETAIL_GETTERS: Record<string, ILxTopListDetailGetter> = {
    tx: getTencentTopListDetail,
    kg: getKugouTopListDetail,
    wy: getNeteaseTopListDetail,
    kw: getKuwoTopListDetail,
};

const LX_RECOMMEND_TAG_GETTERS: Record<string, ILxRecommendTagsGetter> = {
    tx: getTencentRecommendSheetTags,
    kg: getKugouRecommendSheetTags,
    wy: getNeteaseRecommendSheetTags,
    kw: getKuwoRecommendSheetTags,
};

const LX_RECOMMEND_SHEET_GETTERS: Record<string, ILxRecommendSheetsGetter> = {
    tx: getTencentRecommendSheetsByTag,
    kg: getKugouRecommendSheetsByTag,
    wy: getNeteaseRecommendSheetsByTag,
    kw: getKuwoRecommendSheetsByTag,
};

const LX_MUSIC_SHEET_INFO_GETTERS: Record<string, ILxMusicSheetInfoGetter> = {
    tx: fetchTencentPlaylistInfo,
    kg: fetchKugouPlaylistInfo,
    wy: getNeteaseMusicSheetInfo,
    kw: getKuwoMusicSheetInfo,
};

/**
 * 判断脚本是否为洛雪插件。
 * 混淆后的插件会用 globalThis['\x6c\x78'] / globalThis['lx'] 代替 globalThis.lx，
 * 只匹配字面量 lx 会把这些插件误判为非洛雪脚本。
 */
function looksLikeLxPlugin(code: string): boolean {
    if (
        /globalThis\s*(?:\.\s*lx|\[\s*['"]lx['"]\s*\]|\[\s*['"]\\x6c\\x78['"]\s*\]|\[\s*['"]\\u006c\\u0078['"]\s*\])/i.test(
            code,
        )
    ) {
        return true;
    }

    // 深度混淆的音源（如「独家音源 v8」）把 lx 访问藏在运行时解码的字符串里，
    // 源码中只剩 globalThis['SERVER_SCRIPT_CONFIG'] 这类配置赋值，字面量匹配不到。
    // 这类脚本仍保留洛雪插件头部的 @name/@version 元信息，用头部兜底识别。
    const header = code.slice(0, 4000).match(/^\uFEFF?\s*\/\*!?([\s\S]*?)\*\//);
    return (
        !!header && /@name[ \t]+\S/.test(header[1]) && /@(?:version|author)[ \t]+\S/.test(header[1])
    );
}

/**
 * 在沙箱中执行洛雪插件，返回由 initSource 事件声明的音源实例列表。
 *
 * 洛雪插件通过 globalThis.lx 注册 request 监听，
 * 再通过 inited 事件发送 sources。这里把每个 source 适配成一个只负责
 * getMediaSource 的安禾插件实例，供应用的音源重定向功能使用。
 */
export async function executeLxPluginCode(
    code: string,
    hash: string,
    pluginPath: string,
): Promise<IPlugin.IPluginInstance[] | null> {
    if (!looksLikeLxPlugin(code)) {
        return null;
    }

    const meta = readPluginHeader(code);
    const requestHandlers: ILxRequestHandler[] = [];
    let initedPayload: ILxInitedPayload | null = null;
    let updateUrl = readLxUpdateUrl(meta.update_url);
    let updateAlertSent = false;
    let consoleWindow = 0;
    let consoleCount = 0;

    type CallbackOwner = (error: Error) => void;
    let activeOwner: CallbackOwner | undefined;
    // 只在同步执行范围内携带归属；回调在注册时捕获它，不以「最新请求」猜测归属。
    function withOwner<T>(owner: CallbackOwner | undefined, run: () => T): T {
        const previous = activeOwner;
        activeOwner = owner;
        try {
            return run();
        } finally {
            activeOwner = previous;
        }
    }

    async function runRequest(
        call: LxCallContext | undefined,
        run: () => unknown,
    ): Promise<unknown> {
        let rejectCallback: CallbackOwner | undefined;
        const failed = new Promise<never>((_, reject) => {
            rejectCallback = reject;
        });
        const owner: CallbackOwner = (error) => rejectCallback?.(error);
        try {
            return await Promise.race([
                failed,
                Promise.resolve().then(() => withLxCall(call, () => withOwner(owner, run))),
            ]);
        } finally {
            rejectCallback = undefined;
        }
    }

    function runCallback(
        owner: CallbackOwner | undefined,
        call: LxCallContext | undefined,
        stage: 'http' | 'timer',
        run: () => unknown,
        stop?: () => void,
    ): void {
        if (call?.cancelled && stage !== 'http') {
            stop?.();
            return;
        }
        const onError = () => {
            stop?.();
            if (owner && !call?.cancelled) owner(new LxRuntimeError({ code: 'script-callback' }));
            else if (!call?.cancelled)
                workerScope.postMessage({ type: 'callback_diagnostic', stage });
        };
        try {
            void Promise.resolve(withLxCall(call, () => withOwner(owner, run))).catch(onError);
        } catch {
            onError();
        }
    }

    const guardTimer =
        (schedule: typeof setTimeout, stop?: typeof clearInterval) =>
        (callback: TimerHandler, delay?: number, ...args: any[]) => {
            if (typeof callback !== 'function') return schedule(callback, delay, ...args);
            const owner = activeOwner;
            const call = activeCall;
            const id = schedule(
                function (this: unknown, ...params: any[]) {
                    runCallback(
                        owner,
                        call,
                        'timer',
                        () => callback.apply(this, params),
                        stop && (() => stop(id)),
                    );
                },
                delay,
                ...args,
            );
            return id;
        };

    function reportConsole(level: 'debug' | 'info' | 'warn' | 'error', args: unknown[]) {
        const now = performance.now();
        if (now - consoleWindow >= 60_000) {
            consoleWindow = now;
            consoleCount = 0;
        }
        if (consoleCount >= 24) return;
        consoleCount++;
        const failure = args
            .slice(0, 4)
            .map((arg) => describeLxFailure(arg))
            .find((issue) => issue.code !== 'script-error');
        // 脚本可以打印密钥、请求/响应、曲目；只落盘级别和可识别的故障分类。
        workerScope.postMessage({ type: 'script_console', level, failure, id: activeCall?.id });
    }

    const lx = {
        EVENT_NAMES: LX_EVENT_NAMES,
        // 洛雪运行时版本与环境标识：部分音源据此判断是否启用 utils、以及拼接 User-Agent
        version: '2.0.0',
        // 洛雪脚本只认字符串 lx.env；沙箱没有 MusicFree 的 process.env 对象，
        // 因此不声明 env.capabilities.structuredLyric，避免脚本走不存在的协议分支。
        env: 'desktop',
        // 脚本元信息：flower/grass 等音源初始化时会直接读取 currentScriptInfo.version
        currentScriptInfo: {
            name: meta.name,
            description: meta.description,
            version: meta.version,
            author: meta.author,
            homepage: meta.homepage,
            rawScript: code,
        },
        utils: lxUtils,
        on(eventName: string, handler: ILxRequestHandler) {
            if (eventName === LX_EVENT_NAMES.request && typeof handler === 'function') {
                requestHandlers.push(handler);
            }
        },
        send(eventName: string, payload: any) {
            if (eventName === LX_EVENT_NAMES.inited) {
                initedPayload = payload;
            } else if (eventName === LX_EVENT_NAMES.updateAlert) {
                if (updateAlertSent) return;
                const notice = readLxUpdateAlert(payload);
                if (notice) {
                    updateAlertSent = true;
                    if (notice.updateUrl) updateUrl = notice.updateUrl;
                    workerScope.postMessage({ type: 'update_alert', notice });
                } else if (!updateUrl) {
                    // 兼容仅用这个事件声明更新地址的旧脚本。
                    updateUrl = readLxUpdateUrl(payload?.updateUrl);
                }
            }
        },
        request(
            url: string,
            options: Record<string, any> | undefined,
            callback: (err: any, resp: any, body: any) => unknown,
        ) {
            const owner = activeOwner;
            const call = activeCall;
            const deliver = (error: unknown, response: unknown, body: unknown) =>
                runCallback(owner, call, 'http', () => callback(error, response, body));
            if (url === updateUrl) {
                queueMicrotask(() =>
                    deliver(new Error('Update checks are handled by the app'), null, null),
                );
                return () => {};
            }

            const body = options?.body;
            const isBytes = (value: unknown) =>
                value instanceof ArrayBuffer || ArrayBuffer.isView(value);
            const request = startHostHttp(options?.method, url, {
                timeout: options?.timeout,
                responseType: options?.responseType,
                body: options?.binary || isBytes(body) ? undefined : body,
                binary:
                    options?.binary || isBytes(body)
                        ? Array.from(toLxBytes(body, 'binary'))
                        : undefined,
                form: options?.form,
                formData:
                    options?.formData &&
                    Object.fromEntries(
                        Object.entries(options.formData).map(([key, value]) => [
                            key,
                            isBytes(value) ? Array.from(toLxBytes(value)) : value,
                        ]),
                    ),
                headers: options?.headers,
            });
            void request.promise.then(
                (resp) => {
                    const body =
                        resp.data instanceof Uint8Array ? Buffer.from(resp.data) : resp.data;
                    deliver(
                        null,
                        { statusCode: resp.status, statusMessage: '', headers: resp.headers, body },
                        body,
                    );
                },
                // 取消仍回调一次，让脚本释放合并请求、票据等状态；不会再启动关联的原生请求。
                (err) => deliver(err, null, null),
            );
            return request.cancel;
        },
    };

    const sandboxBaseGlobals: Record<string, any> = {
        lx,
        console: {
            log: (...args: unknown[]) => reportConsole('info', args),
            warn: (...args: unknown[]) => reportConsole('warn', args),
            error: (...args: unknown[]) => reportConsole('error', args),
            info: (...args: unknown[]) => reportConsole('info', args),
            debug: (...args: unknown[]) => reportConsole('debug', args),
            trace: (...args: unknown[]) => reportConsole('debug', args),
        },
        setTimeout: guardTimer(setTimeout),
        clearTimeout,
        setInterval: guardTimer(setInterval, clearInterval),
        clearInterval,
        Promise,
        URL,
        URLSearchParams,
        Buffer,
        TextEncoder,
        TextDecoder,
        encodeURIComponent,
        decodeURIComponent,
        encodeURI,
        decodeURI,
        btoa,
        atob,
        fetch: globalThis.fetch,
        AbortController,
        AbortSignal,
        Blob,
        JSON,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Date,
        RegExp,
        Error,
        TypeError,
        RangeError,
        SyntaxError,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Symbol,
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
        undefined,
        NaN,
        Infinity,
    };
    sandboxBaseGlobals.globalThis = sandboxBaseGlobals;
    const sandboxGlobals = createProtectedGlobal(sandboxBaseGlobals);

    try {
        // 裸定时器和 globalThis 定时器共用兜底，脚本内部仍可声明同名变量。
        const createRunner = new Function(
            'lx',
            'setTimeout',
            'setInterval',
            'console',
            'Buffer',
            `return function (globalThis) {\n${code}\n};`,
        );
        const runner = createRunner(
            sandboxGlobals.lx,
            sandboxGlobals.setTimeout,
            sandboxGlobals.setInterval,
            sandboxGlobals.console,
            sandboxGlobals.Buffer,
        );
        runner(sandboxGlobals);

        // 洛雪插件可能在 Promise.then 或异步请求后才发送 inited，轮询等待（最多 3 秒）
        for (let i = 0; i < 60; i++) {
            if (initedPayload?.sources && requestHandlers.length > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }

        if (!initedPayload?.sources || requestHandlers.length === 0) {
            return null;
        }

        const resolvedSourceName = resolveLxSourceName(code, pluginPath);
        const instances: IPlugin.IPluginInstance[] = [];
        for (const [sourceKey, source] of Object.entries(initedPayload.sources)) {
            if (source?.type && source.type !== 'music') continue;
            if (source?.actions && !source.actions.includes('musicUrl')) continue;
            // local 是洛雪的本地文件伪音源，没有网络取流能力，不注册成可播放音源
            if (sourceKey === 'local') continue;

            const platform = source.name ?? `${meta.name ?? '洛雪音源'}-${sourceKey}`;
            const lxQualities = readLxQualities(source.qualitys);
            const sourceSearchers = LX_MEDIA_SEARCHERS[sourceKey] ?? {};
            const supportedSearchType = Object.keys(sourceSearchers) as IMedia.SupportMediaType[];
            const instance: IPlugin.IPluginInstance = {
                platform,
                lxSourceKey: sourceKey,
                lxQualities,
                sourceName: resolvedSourceName,
                version: meta.version,
                author: meta.author,
                description: meta.description,
                srcUrl: updateUrl,
                defaultSearchType: 'music',
                supportedSearchType,
                async getMediaSource(musicItem, quality) {
                    const call = activeCall;
                    const lxQuality = LX_QUALITY_MAP[quality] ?? '320k';
                    if (lxQualities && !lxQualities.includes(lxQuality)) return null;
                    const musicInfo = buildLxMusicInfo(musicItem, sourceKey);

                    const officialSource = await getOfficialLxMediaSource(
                        sourceKey,
                        musicInfo,
                        quality,
                    );
                    if (officialSource?.url) {
                        return officialSource;
                    }

                    const payload = {
                        source: sourceKey,
                        action: 'musicUrl',
                        info: {
                            musicInfo,
                            type: lxQuality,
                        },
                    };

                    for (const handler of requestHandlers) {
                        const result = await runRequest(call, () => handler(payload));
                        const normalized = normalizeLxMusicUrlResult(result);
                        if (normalized?.url) {
                            const url = applyLegacyLxUrlCompatibility(normalized.url, sourceKey);
                            if (!url) throw new LxRuntimeError({ code: 'invalid-url' });
                            return { ...normalized, url, quality };
                        }
                    }
                    return null;
                },
                _path: pluginPath,
            };
            if (supportedSearchType.length) {
                instance.search = async (query, page, type) => {
                    const searcher = sourceSearchers[type];
                    if (!searcher) return { isEnd: true, data: [] } as any;
                    return searcher(query, page, platform) as any;
                };
            }

            const lyricGetter = LX_LYRIC_GETTERS[sourceKey];
            if (lyricGetter) {
                instance.getLyric = async (musicItem) =>
                    lyricGetter(buildLxMusicInfo(musicItem, sourceKey));
            }

            const musicInfoGetter = LX_MUSIC_INFO_GETTERS[sourceKey];
            if (musicInfoGetter) {
                instance.getMusicInfo = async (musicItem) =>
                    musicInfoGetter({
                        ...buildLxMusicInfo(musicItem, sourceKey),
                        platform,
                    });
            }

            const musicSheetImporter = LX_MUSIC_SHEET_IMPORTERS[sourceKey];
            if (musicSheetImporter) {
                instance.importMusicSheet = async (urlLike) =>
                    musicSheetImporter(urlLike, platform);
            }

            const albumInfoGetter = LX_ALBUM_INFO_GETTERS[sourceKey];
            if (albumInfoGetter) {
                instance.getAlbumInfo = async (albumItem, page) =>
                    albumInfoGetter(albumItem, page, platform);
            }

            const artistWorksGetter = LX_ARTIST_WORKS_GETTERS[sourceKey];
            if (artistWorksGetter) {
                instance.getArtistWorks = async (artistItem, page, type) =>
                    artistWorksGetter(artistItem, page, type, platform) as any;
            }

            const topListsGetter = LX_TOP_LIST_GETTERS[sourceKey];
            if (topListsGetter) {
                instance.getTopLists = async () => topListsGetter(platform);
            }

            const topListDetailGetter = LX_TOP_LIST_DETAIL_GETTERS[sourceKey];
            if (topListDetailGetter) {
                instance.getTopListDetail = async (topListItem, page) =>
                    topListDetailGetter(topListItem, page, platform);
            }

            const recommendTagGetter = LX_RECOMMEND_TAG_GETTERS[sourceKey];
            if (recommendTagGetter) {
                instance.getRecommendSheetTags = async () => recommendTagGetter();
            }

            const recommendSheetGetter = LX_RECOMMEND_SHEET_GETTERS[sourceKey];
            if (recommendSheetGetter) {
                instance.getRecommendSheetsByTag = async (tag, page = 1) =>
                    recommendSheetGetter(tag, page, platform);
            }

            const musicSheetInfoGetter = LX_MUSIC_SHEET_INFO_GETTERS[sourceKey];
            if (musicSheetInfoGetter) {
                instance.getMusicSheetInfo = async (sheetItem, page) =>
                    musicSheetInfoGetter(sheetItem, page, platform);
            }

            instances.push(instance);
        }

        return instances.length > 0 ? instances : null;
    } catch (err) {
        throw new LxRuntimeError(describeLxFailure(err));
    }
}

/**
 * 从插件实例中提取 delegate（序列化安全的纯数据对象）。
 * delegate 不包含函数，可安全传递到渲染进程。
 *
 * @param instance 插件实例
 * @param hash 插件代码哈希
 */
export function extractPluginDelegate(
    instance: IPlugin.IPluginInstance,
    hash: string,
): IPlugin.IPluginDelegate {
    // 提取支持的方法名列表
    const supportedMethod: string[] = [];
    for (const key of Object.keys(instance)) {
        if (typeof (instance as any)[key] === 'function') {
            supportedMethod.push(key);
        }
    }

    // 深拷贝纯数据部分
    const raw: Record<string, any> = {};
    for (const key of Object.keys(instance)) {
        if (typeof (instance as any)[key] !== 'function') {
            raw[key] = (instance as any)[key];
        }
    }

    const delegate: IPlugin.IPluginDelegate = {
        ...JSON.parse(JSON.stringify(raw)),
        supportedMethod,
        hash,
        path: instance._path,
        sourceName: instance.sourceName,
        sourceHash: instance.sourceHash,
    };

    return delegate;
}
