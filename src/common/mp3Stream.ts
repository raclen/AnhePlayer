/**
 * MP3 直播流的最小帧同步器。
 *
 * 直播源经常从帧中间开始，或者先发送 ID3 标签/其他填充数据。直接把这些字节交给
 * MSE 会增加首次可播放时间，因此这里只保留从连续有效帧开始的完整 MP3 帧。
 */

export interface Mp3FrameHeader {
    version: 1 | 2 | 2.5;
    bitrateKbps: number;
    sampleRate: number;
    frameLength: number;
    channels: number;
}

export interface IBufferedRanges {
    readonly length: number;
    start(index: number): number;
    end(index: number): number;
}

/** 累计已缓冲的媒体时长；忽略空区间和异常值，供 MSE 起播预缓冲判断。 */
export function bufferedDurationSeconds(ranges: IBufferedRanges): number {
    let total = 0;
    for (let index = 0; index < ranges.length; index += 1) {
        const start = ranges.start(index);
        const end = ranges.end(index);
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
            total += end - start;
        }
    }
    return total;
}

const MPEG1_LAYER3_BITRATES = [
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
] as const;
const MPEG2_LAYER3_BITRATES = [
    0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
] as const;
const SAMPLE_RATES: Record<number, readonly number[]> = {
    0: [11025, 12000, 8000], // MPEG 2.5
    2: [22050, 24000, 16000], // MPEG 2
    3: [44100, 48000, 32000], // MPEG 1
};

const DEFAULT_MAX_INITIAL_SCAN_BYTES = 256 * 1024;
const MAX_PENDING_BYTES = 512 * 1024;
const LOCK_HEADER_COUNT = 3;
const RESYNC_HEADER_COUNT = 2;

export class Mp3StreamError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'Mp3StreamError';
    }
}

/** 解析 MPEG Layer III 帧头；Layer I/II 或保留字段一律视为非目标流。 */
export function parseMp3FrameHeader(data: Uint8Array, offset = 0): Mp3FrameHeader | null {
    if (offset < 0 || offset + 4 > data.length) return null;
    const first = data[offset];
    const second = data[offset + 1];
    const third = data[offset + 2];
    const fourth = data[offset + 3];
    if (first !== 0xff || (second & 0xe0) !== 0xe0) return null;

    const versionBits = (second >> 3) & 0x03;
    if (versionBits === 1) return null;
    // 1 表示 Layer III；其余层不是 MP3。
    if (((second >> 1) & 0x03) !== 1) return null;

    const bitrateIndex = (third >> 4) & 0x0f;
    const sampleRateIndex = (third >> 2) & 0x03;
    if (bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) return null;

    const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
    const bitrateKbps =
        version === 1 ? MPEG1_LAYER3_BITRATES[bitrateIndex] : MPEG2_LAYER3_BITRATES[bitrateIndex];
    const sampleRate = SAMPLE_RATES[versionBits][sampleRateIndex];
    const padding = (third >> 1) & 0x01;
    const frameLength =
        Math.floor(((version === 1 ? 144 : 72) * bitrateKbps * 1000) / sampleRate) + padding;
    if (frameLength < 4) return null;

    return {
        version,
        bitrateKbps,
        sampleRate,
        frameLength,
        channels: fourth >> 6 === 3 ? 1 : 2,
    };
}

/** 运行时判断 WebView 是否支持 MP3 MSE；不支持时调用方应保留原生 audio 回退。 */
export function canUseMp3Mse(
    mediaSource: { isTypeSupported(type: string): boolean } | undefined = typeof MediaSource ===
    'undefined'
        ? undefined
        : MediaSource,
): boolean {
    try {
        return !!mediaSource?.isTypeSupported('audio/mpeg');
    } catch {
        return false;
    }
}

/** 只对明确是 MP3 的非 HLS 电台启用 MSE，避免把 AAC/未知编码交给 audio/mpeg。 */
export function isMp3RadioStream(url: string, isHls: boolean, codec = ''): boolean {
    if (isHls) return false;
    if (codec.toUpperCase().includes('MP3')) return true;
    try {
        const target = new URL(url);
        const path = target.pathname.toLowerCase();
        return (
            path.endsWith('.mp3') ||
            target.searchParams.get('format')?.toLowerCase() === 'mp3' ||
            target.searchParams.get('type')?.toLowerCase() === 'mp3'
        );
    } catch {
        return url.toLowerCase().includes('.mp3') || /[?&](?:format|type)=mp3(?:&|$)/i.test(url);
    }
}

type FrameChain = 'ok' | 'need-more' | 'invalid';

function confirmFrameChain(data: Uint8Array, offset: number, headerCount: number): FrameChain {
    let cursor = offset;
    for (let index = 0; index < headerCount; index += 1) {
        const header = parseMp3FrameHeader(data, cursor);
        if (!header) return 'invalid';
        cursor += header.frameLength;
        if (index < headerCount - 1 && cursor + 4 > data.length) return 'need-more';
    }
    return 'ok';
}

interface FrameStart {
    offset: number;
    needMore: boolean;
}

function findFrameStart(data: Uint8Array, from: number, headerCount: number): FrameStart | null {
    for (let offset = Math.max(0, from); offset + 4 <= data.length; offset += 1) {
        if (data[offset] !== 0xff || (data[offset + 1] & 0xe0) !== 0xe0) continue;
        const chain = confirmFrameChain(data, offset, headerCount);
        if (chain === 'ok') return { offset, needMore: false };
        if (chain === 'need-more') return { offset, needMore: true };
    }
    return null;
}

/** 读取 ID3v2 标签长度；未收完整标签时返回 need-more。 */
function readId3End(data: Uint8Array): number | 'need-more' | null {
    if (data.length < 3) {
        if (data.length === 0 || (data[0] === 0x49 && data[1] === 0x44)) return 'need-more';
        return null;
    }
    if (data[0] !== 0x49 || data[1] !== 0x44 || data[2] !== 0x33) return null;
    if (data.length < 10) return 'need-more';
    const sizeBytes = data.subarray(6, 10);
    if (sizeBytes.some((value) => value >= 0x80)) return null;
    const size = (sizeBytes[0] << 21) | (sizeBytes[1] << 14) | (sizeBytes[2] << 7) | sizeBytes[3];
    return 10 + size;
}

function concatBytes(left: Uint8Array<ArrayBuffer>, right: Uint8Array): Uint8Array<ArrayBuffer> {
    if (!left.length) {
        const copy = new Uint8Array(right.length);
        copy.set(right);
        return copy;
    }
    const merged = new Uint8Array(left.length + right.length);
    merged.set(left);
    merged.set(right, left.length);
    return merged;
}

/**
 * 增量帧同步器。push() 只返回完整帧，跨网络 chunk 的帧头和帧体会被保留到下一次输入。
 * 初始锁定前允许跳过有限长度的 ID3/填充；锁定后遇到损坏字节会重新同步。
 */
export class Mp3StreamAligner {
    private pending: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    private locked = false;
    private skipped = 0;

    constructor(private readonly maxInitialScanBytes = DEFAULT_MAX_INITIAL_SCAN_BYTES) {}

    /** 已跳过的前缀字节数，仅用于诊断，不包含正常帧数据。 */
    get skippedBytes(): number {
        return this.skipped;
    }

    push(chunk: Uint8Array): Uint8Array<ArrayBuffer>[] {
        if (chunk.length) this.pending = concatBytes(this.pending, chunk);
        const output: Uint8Array<ArrayBuffer>[] = [];

        if (!this.locked) {
            const id3End = readId3End(this.pending);
            if (id3End === 'need-more' || (id3End !== null && id3End > this.pending.length)) {
                this.guardPending();
                return output;
            }
            const start = findFrameStart(this.pending, id3End ?? 0, LOCK_HEADER_COUNT);
            if (!start || start.needMore) {
                this.guardPending();
                return output;
            }
            this.skipped += start.offset;
            this.pending = this.pending.slice(start.offset);
            this.locked = true;
        }

        this.consumeFrames(output);
        this.guardPending();
        return output;
    }

    private consumeFrames(output: Uint8Array<ArrayBuffer>[]) {
        const data = this.pending;
        let cursor = 0;
        let emitStart = 0;

        while (cursor + 4 <= data.length) {
            const header = parseMp3FrameHeader(data, cursor);
            if (!header) {
                if (cursor > emitStart) output.push(data.slice(emitStart, cursor));
                const resync = findFrameStart(data, cursor + 1, RESYNC_HEADER_COUNT);
                if (!resync) {
                    // 保留最多 3 字节，避免下一 chunk 的帧头被截断。
                    this.pending = data.slice(Math.max(cursor, data.length - 3));
                    return;
                }
                if (resync.needMore) {
                    this.pending = data.slice(resync.offset);
                    return;
                }
                cursor = resync.offset;
                emitStart = cursor;
                continue;
            }
            if (cursor + header.frameLength > data.length) break;
            cursor += header.frameLength;
        }

        if (cursor > emitStart) output.push(data.slice(emitStart, cursor));
        this.pending = data.slice(cursor);
    }

    private guardPending() {
        if (!this.locked && this.pending.length > this.maxInitialScanBytes) {
            throw new Mp3StreamError('MP3 frame sync exceeded scan limit');
        }
        if (this.pending.length > MAX_PENDING_BYTES) {
            throw new Mp3StreamError('MP3 pending buffer exceeded limit');
        }
    }
}
