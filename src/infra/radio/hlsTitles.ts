const ID3_SCHEMA = 'org.id3';
const METADATA_TRACK_KIND = 'metadata';
const MAX_TITLE_LENGTH = 120;
const MAX_ARTIST_LENGTH = 80;
const MAX_CUE_TEXT_LENGTH = 4096;
const SAME_TIME_EPSILON = 0.01;
const CONTROL_CHARACTERS =
    // eslint-disable-next-line no-control-regex -- 清理 ID3 文本中的控制字符。
    /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const URL_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|www\.)/i;

type Id3TitleFrameKey = 'TIT2' | 'TPE1';

interface IId3TitleFrame {
    key: Id3TitleFrameKey;
    data: string;
}

interface ITitleCandidate {
    text: string;
    startTime: number;
}

interface ITrackBinding {
    listener: () => void;
    mode: TextTrackMode;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function parseJson(value: string): unknown {
    const text = value.trim();
    if (!text || text.length > MAX_CUE_TEXT_LENGTH) return undefined;
    if (text[0] !== '{' && text[0] !== '[') return undefined;
    try {
        return JSON.parse(text);
    } catch {
        // 非 JSON 文本不是 hls.js 的 metadata cue 兜底格式。
        return undefined;
    }
}

/** 只保留 ID3 文本帧，transport timestamp、TXXX 和其他 schema 全部忽略。 */
function collectTitleFrames(value: unknown, depth = 0): IId3TitleFrame[] {
    if (depth > 4) return [];
    if (typeof value === 'string') return collectTitleFrames(parseJson(value), depth + 1);
    if (Array.isArray(value)) return value.flatMap((item) => collectTitleFrames(item, depth + 1));
    if (!isRecord(value)) return [];
    if (typeof value.type === 'string' && value.type && value.type !== ID3_SCHEMA) {
        return [];
    }
    if (value.frames !== undefined) return collectTitleFrames(value.frames, depth + 1);
    if (typeof value.key !== 'string' || typeof value.data !== 'string') return [];
    if (value.key !== 'TIT2' && value.key !== 'TPE1') return [];
    return [{ key: value.key, data: value.data }];
}

function readCueTitleFrames(cue: unknown): IId3TitleFrame[] {
    if (!isRecord(cue)) return [];
    if (typeof cue.type === 'string' && cue.type && cue.type !== ID3_SCHEMA) return [];
    if (cue.value != null) return collectTitleFrames(cue.value);
    if (cue.data != null) return collectTitleFrames(cue.data);
    if (typeof cue.text === 'string') return collectTitleFrames(parseJson(cue.text));
    return [];
}

function readCueStartTime(cue: unknown): number {
    if (isRecord(cue) && typeof cue.startTime === 'number' && Number.isFinite(cue.startTime)) {
        return cue.startTime;
    }
    return Number.NaN;
}

function cleanId3Text(value: string, maxLength: number): string {
    const normalized = value.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/g, ' ').trim();
    if (!normalized || URL_LIKE.test(normalized)) return '';
    const characters = Array.from(normalized);
    if (characters.length <= maxLength) return normalized;
    return characters.slice(0, maxLength).join('').trimEnd();
}

function isSameOrNewer(candidate: number, current: number): boolean {
    if (!Number.isFinite(candidate)) return !Number.isFinite(current);
    if (!Number.isFinite(current)) return true;
    return candidate >= current;
}

function isSameTime(left: number, right: number): boolean {
    if (Number.isNaN(left) && Number.isNaN(right)) return true;
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
    return Math.abs(left - right) <= SAME_TIME_EPSILON;
}

function formatTitle(title: string, artist?: string): string {
    if (!artist || artist.toLowerCase() === title.toLowerCase()) return title;
    return `${title} - ${artist}`;
}

/**
 * 从当前 activeCues 中解析展示标题。
 * TIT2 是必需字段；只附加与 TIT2 同一时间戳的 TPE1，其他帧和 schema 不参与。
 */
export function parseHlsRadioTitle(cues: Iterable<unknown>): string | null {
    let title: ITitleCandidate | undefined;
    const artists: ITitleCandidate[] = [];

    for (const cue of cues) {
        const startTime = readCueStartTime(cue);
        for (const frame of readCueTitleFrames(cue)) {
            const text = cleanId3Text(
                frame.data,
                frame.key === 'TIT2' ? MAX_TITLE_LENGTH : MAX_ARTIST_LENGTH,
            );
            if (!text) continue;
            if (frame.key === 'TIT2') {
                if (!title || isSameOrNewer(startTime, title.startTime)) {
                    title = { text, startTime };
                }
            } else {
                artists.push({ text, startTime });
            }
        }
    }

    if (!title) return null;
    let artist: string | undefined;
    for (const candidate of artists) {
        if (isSameTime(candidate.startTime, title.startTime)) artist = candidate.text;
    }
    return formatTitle(title.text, artist);
}

function containsTrack(tracks: TextTrackList, track: TextTrack): boolean {
    for (let index = 0; index < tracks.length; index++) {
        if (tracks[index] === track) return true;
    }
    return false;
}

function readActiveCues(track: TextTrack): unknown[] {
    const activeCues = track.activeCues;
    if (!activeCues) return [];
    const cues: unknown[] = [];
    for (let index = 0; index < activeCues.length; index++) cues.push(activeCues[index]);
    return cues;
}

/**
 * 监听 hls.js 或原生 HLS 创建的 kind=metadata 文本轨。
 * 返回的清理函数会移除所有监听器、断开 observer 并恢复轨道 mode。
 */
export function observeHlsRadioTitle(
    audio: HTMLAudioElement,
    onTitle: (title: string) => void,
): () => void {
    let disposed = false;
    let lastTitle = '';
    const bindings = new Map<TextTrack, ITrackBinding>();
    const tracks = audio.textTracks;

    const isAttached = (track: TextTrack) => !!tracks && containsTrack(tracks, track);

    const unbind = (track: TextTrack) => {
        const binding = bindings.get(track);
        if (!binding) return;
        bindings.delete(track);
        try {
            track.removeEventListener('cuechange', binding.listener);
        } catch {
            // 轨道可能已经被媒体元素移除。
        }
        try {
            track.mode = binding.mode;
        } catch {
            // 已移除的轨道不再接受 mode 变更。
        }
    };

    const handleCueChange = (track: TextTrack) => {
        if (disposed) return;
        if (!isAttached(track)) {
            unbind(track);
            return;
        }
        let cues: unknown[];
        try {
            cues = readActiveCues(track);
        } catch {
            // activeCues 在轨道移除过程中可能不可读。
            return;
        }
        const title = parseHlsRadioTitle(cues);
        if (!title || title === lastTitle) return;
        lastTitle = title;
        try {
            onTitle(title);
        } catch {
            // 页面侧回调异常不能影响后续 metadata 监听。
        }
    };

    const bind = (track: TextTrack) => {
        if (disposed || bindings.has(track) || track.kind !== METADATA_TRACK_KIND) return;
        const mode = track.mode;
        if (mode === 'disabled') {
            try {
                track.mode = 'hidden';
            } catch {
                // 正在移除的轨道不绑定。
                return;
            }
        }
        const listener = () => handleCueChange(track);
        try {
            track.addEventListener('cuechange', listener);
        } catch {
            // 正在移除的轨道不绑定。
            try {
                track.mode = mode;
            } catch {
                // 已移除的轨道不再接受 mode 变更。
            }
            return;
        }
        bindings.set(track, { listener, mode });
        // 后接入时若 cue 已经处于活动状态，立即给出当前标题。
        handleCueChange(track);
    };

    const syncTracks = () => {
        if (disposed || !tracks) return;
        for (let index = 0; index < tracks.length; index++) {
            if (disposed) return;
            bind(tracks[index]);
        }
        if (disposed) return;
        for (const track of [...bindings.keys()]) {
            if (!isAttached(track)) unbind(track);
        }
    };

    const onTrackListChange = () => syncTracks();
    try {
        tracks?.addEventListener('addtrack', onTrackListChange);
        tracks?.addEventListener('removetrack', onTrackListChange);
    } catch {
        // 极旧环境可能没有 TextTrackList 事件；MutationObserver 仍可兜底 hls.js。
    }

    // 原生 HLS 不保证派发 TextTrackList 的 addtrack，媒体事件再同步一次。
    const syncOnMediaEvent = () => syncTracks();
    try {
        audio.addEventListener('loadedmetadata', syncOnMediaEvent);
        audio.addEventListener('playing', syncOnMediaEvent);
    } catch {
        // 媒体元素销毁过程中忽略事件注册失败。
    }

    let observer: MutationObserver | undefined;
    if (typeof MutationObserver === 'function') {
        observer = new MutationObserver(syncTracks);
        try {
            observer.observe(audio, { childList: true });
        } catch {
            observer = undefined;
        }
    }

    syncTracks();

    return () => {
        if (disposed) return;
        disposed = true;
        observer?.disconnect();
        observer = undefined;
        try {
            tracks?.removeEventListener('addtrack', onTrackListChange);
            tracks?.removeEventListener('removetrack', onTrackListChange);
        } catch {
            // 媒体元素销毁过程中可能已经无法访问轨道列表。
        }
        try {
            audio.removeEventListener('loadedmetadata', syncOnMediaEvent);
            audio.removeEventListener('playing', syncOnMediaEvent);
        } catch {
            // 媒体元素销毁过程中忽略事件移除失败。
        }
        for (const track of [...bindings.keys()]) unbind(track);
        lastTitle = '';
    };
}
