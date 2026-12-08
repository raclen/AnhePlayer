const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

const exportsObject = {};
runInNewContext(
    ts.transpileModule(readFileSync(resolve(__dirname, '../src/common/mp3Stream.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    { exports: exportsObject },
);
const {
    Mp3StreamAligner,
    Mp3StreamError,
    bufferedDurationSeconds,
    canUseMp3Mse,
    isMp3RadioStream,
    parseMp3FrameHeader,
} = exportsObject;

const MPEG1_LAYER3_48K_64K = [0xff, 0xfb, 0x54, 0x00];

function mp3Frame(header = MPEG1_LAYER3_48K_64K) {
    const frame = Buffer.alloc(192);
    frame.set(header);
    return frame;
}

function mp3Frames(count) {
    return Buffer.concat(Array.from({ length: count }, () => mp3Frame()));
}

test('MP3 帧头识别 Layer III，并拒绝保留字段和非 MP3 层', () => {
    const header = parseMp3FrameHeader(mp3Frame(), 0);
    assert.equal(header.version, 1);
    assert.equal(header.bitrateKbps, 64);
    assert.equal(header.sampleRate, 48000);
    assert.equal(header.frameLength, 192);
    assert.equal(header.channels, 2);
    assert.equal(parseMp3FrameHeader(Uint8Array.from([0xff, 0xfb, 0xf4, 0x00]), 0), null);
    assert.equal(parseMp3FrameHeader(Uint8Array.from([0xff, 0xfd, 0x54, 0x00]), 0), null);
    assert.equal(parseMp3FrameHeader(Uint8Array.from([0xff, 0xfb, 0x54]), 0), null);
});

test('初始同步跳过 ID3/填充并只输出完整连续帧', () => {
    const id3 = Buffer.alloc(20);
    id3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 10]);
    const padding = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const aligner = new Mp3StreamAligner();
    const output = aligner.push(Buffer.concat([id3, padding, mp3Frames(3)]));
    assert.equal(output.length, 1);
    assert.equal(output[0].length, 576);
    assert.equal(aligner.skippedBytes, 24);
});

test('帧头跨网络 chunk 时保留数据，下一次输入再起播', () => {
    const data = mp3Frames(3);
    const aligner = new Mp3StreamAligner();
    assert.equal(aligner.push(data.subarray(0, 2)).length, 0);
    const output = aligner.push(data.subarray(2));
    assert.equal(output.length, 1);
    assert.equal(output[0].length, 576);
});

test('逐字节输入也能完成帧同步，不依赖网络 chunk 边界', () => {
    const data = Buffer.concat([Buffer.from([0x55, 0x66, 0x77]), mp3Frames(3)]);
    const aligner = new Mp3StreamAligner();
    const output = [];
    for (const byte of data) output.push(...aligner.push(Uint8Array.of(byte)));
    assert.equal(Buffer.concat(output).length, 576);
});

test('假同步字不会锁定，扫描到后续连续帧后恢复', () => {
    const fake = mp3Frame();
    const data = Buffer.concat([fake, Buffer.alloc(20), mp3Frames(3)]);
    const aligner = new Mp3StreamAligner();
    const output = aligner.push(data);
    assert.equal(output.length, 1);
    assert.equal(output[0].length, 576);
    assert.equal(aligner.skippedBytes, 212);
});

test('锁定后保留跨 chunk 的尾部帧，不重复输出', () => {
    const aligner = new Mp3StreamAligner();
    const first = mp3Frames(4);
    const second = mp3Frame();
    const firstOutput = aligner.push(Buffer.concat([first, second.subarray(0, 100)]));
    assert.equal(firstOutput.length, 1);
    assert.equal(firstOutput[0].length, 768);
    const secondOutput = aligner.push(second.subarray(100));
    assert.equal(secondOutput.length, 1);
    assert.equal(secondOutput[0].length, 192);
});

test('超过有界扫描上限时抛错，交给调用方回退', () => {
    const aligner = new Mp3StreamAligner(32);
    assert.throws(() => aligner.push(Buffer.alloc(64, 0x55)), Mp3StreamError);
});

test('仅当 WebView 明确支持 audio/mpeg 时启用 MP3 MSE', () => {
    assert.equal(canUseMp3Mse({ isTypeSupported: (type) => type === 'audio/mpeg' }), true);
    assert.equal(canUseMp3Mse({ isTypeSupported: () => false }), false);
    assert.equal(canUseMp3Mse(undefined), false);
});

test('MSE 缓冲时长按有效区间累计，忽略空区间和异常值', () => {
    const ranges = {
        length: 4,
        start: (index) => [0, 10, 20, 30][index],
        end: (index) => [4, 12, 20, 31][index],
    };
    assert.equal(bufferedDurationSeconds(ranges), 7);
    assert.equal(bufferedDurationSeconds({ length: 0, start: () => 0, end: () => 0 }), 0);
});

test('MP3 电台识别覆盖国内、网易广播和国际 Radio Browser', () => {
    assert.equal(isMp3RadioStream('https://lhttp.qtfm.cn/live/20500215/64k.mp3', false), true);
    assert.equal(isMp3RadioStream('https://example.com/live', false, 'MP3'), true);
    assert.equal(isMp3RadioStream('https://example.com/live?format=mp3', false), true);
    assert.equal(isMp3RadioStream('https://example.com/live', false, 'AAC'), false);
    assert.equal(isMp3RadioStream('https://example.com/live.m3u8', true, 'MP3'), false);
});
