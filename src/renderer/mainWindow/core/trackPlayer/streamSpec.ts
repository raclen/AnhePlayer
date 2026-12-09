import { parseMp3FrameHeader } from '@common/mp3Stream';

export interface AudioStreamSpec {
    format: 'FLAC' | 'WAV' | 'MP3';
    sampleRate: number;
    bitDepth?: number;
}

const HEADER_LIMIT = 2_048;
const PROBE_TIMEOUT = 2_000;

function readTag(bytes: Uint8Array, offset: number, tag: string): boolean {
    if (bytes.length < offset + tag.length) return false;
    for (let i = 0; i < tag.length; i++) {
        if (bytes[offset + i] !== tag.charCodeAt(i)) return false;
    }
    return true;
}

export function parseAudioStreamSpec(bytes: Uint8Array): AudioStreamSpec | null {
    if (
        readTag(bytes, 0, 'fLaC') &&
        bytes.length >= 42 &&
        (bytes[4] & 0x7f) === 0 &&
        bytes[5] === 0 &&
        bytes[6] === 0 &&
        bytes[7] === 34
    ) {
        const sampleRate = (bytes[18] << 12) | (bytes[19] << 4) | (bytes[20] >> 4);
        const bitDepth = (((bytes[20] & 1) << 4) | (bytes[21] >> 4)) + 1;
        return sampleRate > 0 && sampleRate <= 655_350 && bitDepth >= 4
            ? { format: 'FLAC', sampleRate, bitDepth }
            : null;
    }

    if (readTag(bytes, 0, 'RIFF') && readTag(bytes, 8, 'WAVE')) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let offset = 12; offset + 8 <= bytes.length; ) {
            const length = view.getUint32(offset + 4, true);
            if (offset + 8 + length > bytes.length) break;
            if (readTag(bytes, offset, 'fmt ') && length >= 16) {
                const encoding = view.getUint16(offset + 8, true);
                const sampleRate = view.getUint32(offset + 12, true);
                const bitDepth = view.getUint16(offset + 22, true);
                if (
                    (encoding === 1 || encoding === 3) &&
                    sampleRate > 0 &&
                    sampleRate <= 768_000 &&
                    bitDepth > 0 &&
                    bitDepth <= 64
                )
                    return { format: 'WAV', sampleRate, bitDepth };
                return null;
            }
            offset += 8 + length + (length % 2);
        }
        return null;
    }

    let offset = 0;
    if (readTag(bytes, 0, 'ID3') && bytes.length >= 10) {
        const size = bytes.subarray(6, 10);
        if (size.some((byte) => byte >= 128)) return null;
        offset = 10 + size.reduce((sum, value) => (sum << 7) + value, 0);
        if (bytes[3] === 4 && bytes[5] & 16) offset += 10;
    }
    const frame = parseMp3FrameHeader(bytes, offset);
    if (frame) {
        const next = parseMp3FrameHeader(bytes, offset + frame.frameLength);
        if (next?.sampleRate === frame.sampleRate)
            return { format: 'MP3', sampleRate: frame.sampleRate };
    }
    return null;
}

/** 只读现有媒体线路的 Range 响应；没有分段支持时不读取正文。 */
export async function probeAudioStreamSpec(
    url: string,
    signal: AbortSignal,
    fetcher = fetch,
): Promise<AudioStreamSpec | null> {
    if (signal.aborted) return null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, PROBE_TIMEOUT);
    try {
        const response = await fetcher(url, {
            signal: controller.signal,
            headers: { Range: `bytes=0-${HEADER_LIMIT - 1}` },
            credentials: 'omit',
            redirect: 'error',
        });
        if (response.status !== 206 || !response.body) return null;
        const reader = response.body.getReader();
        try {
            const bytes = new Uint8Array(HEADER_LIMIT);
            let size = 0;
            while (size < HEADER_LIMIT) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = value.subarray(0, HEADER_LIMIT - size);
                bytes.set(chunk, size);
                size += chunk.length;
            }
            return controller.signal.aborted ? null : parseAudioStreamSpec(bytes.subarray(0, size));
        } finally {
            reader.releaseLock();
        }
    } catch {
        return null;
    } finally {
        abort();
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
    }
}
