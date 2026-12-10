const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

const exportsObject = {};
runInNewContext(
    ts.transpileModule(
        readFileSync(resolve(__dirname, '../src/infra/radio/hlsTitles.ts'), 'utf8'),
        {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        },
    ).outputText,
    { exports: exportsObject },
);
const { parseHlsRadioTitle } = exportsObject;

function frame(key, data) {
    return { key, info: '', data };
}

function cue(value, startTime = 1, extra = {}) {
    return { startTime, endTime: startTime + 1, text: '', value, ...extra };
}

test('hls.js 的 TIT2 与同时间 TPE1 合并为标题', () => {
    assert.equal(
        parseHlsRadioTitle([cue(frame('TIT2', '晴天'), 10), cue(frame('TPE1', '周杰伦'), 10)]),
        '晴天 - 周杰伦',
    );
});

test('兼容 hls.js 把 metadata 写入 cue.text JSON 的兜底格式', () => {
    assert.equal(
        parseHlsRadioTitle([
            {
                startTime: 2,
                endTime: 3,
                text: JSON.stringify({ type: 'org.id3', key: 'TIT2', info: '', data: '夜航' }),
            },
        ]),
        '夜航',
    );
});

test('只附加与 TIT2 同一时间戳的 TPE1', () => {
    assert.equal(
        parseHlsRadioTitle([cue(frame('TIT2', 'Song'), 5), cue(frame('TPE1', 'Late Artist'), 6)]),
        'Song',
    );
    assert.equal(parseHlsRadioTitle([cue(frame('TPE1', 'Only Artist'), 5)]), null);
});

test('忽略 transport 时间戳、其他帧和其他 metadata schema', () => {
    assert.equal(
        parseHlsRadioTitle([
            cue({ key: 'PRIV', info: 'com.apple.streaming.transportStreamTimestamp', data: 'x' }),
            cue({ key: 'TXXX', info: 'custom', data: 'value' }),
            cue(frame('TIT2', 'Emsg title'), 1, {
                type: 'https://aomedia.org/emsg/ID3',
            }),
            cue(frame('TIT2', 'Date range title'), 1, {
                type: 'com.apple.quicktime.HLS',
            }),
            {
                startTime: 1,
                endTime: 2,
                text: JSON.stringify({
                    type: 'https://aomedia.org/emsg/ID3',
                    key: 'TIT2',
                    info: '',
                    data: 'Emsg JSON title',
                }),
            },
        ]),
        null,
    );
});

test('过滤空标题、URL、控制字符并限制长度', () => {
    assert.equal(parseHlsRadioTitle([cue(frame('TIT2', '   '))]), null);
    assert.equal(
        parseHlsRadioTitle([cue(frame('TIT2', 'https://example.invalid/live.m3u8'))]),
        null,
    );
    assert.equal(parseHlsRadioTitle([cue(frame('TIT2', 'www.example.invalid'))]), null);
    assert.equal(
        parseHlsRadioTitle([
            cue(frame('TIT2', '  Hello\u0000\u0007   World  ')),
            cue(frame('TPE1', ' DJ\u009f ')),
        ]),
        'Hello World - DJ',
    );
    assert.equal(
        parseHlsRadioTitle([
            cue(frame('TIT2', 'Song')),
            cue(frame('TPE1', 'https://example.invalid/artist')),
        ]),
        'Song',
    );
    assert.equal(parseHlsRadioTitle([cue(frame('TIT2', 'x'.repeat(300)))]).length, 120);
});

test('活动 cue 重叠时采用最新的 TIT2 及其同时间 TPE1', () => {
    assert.equal(
        parseHlsRadioTitle([
            cue(frame('TIT2', 'Old Song'), 1),
            cue(frame('TPE1', 'Old Artist'), 1),
            cue(frame('TIT2', 'New Song'), 2),
            cue(frame('TPE1', 'New Artist'), 2),
        ]),
        'New Song - New Artist',
    );
});

test('同一 cue 内携带多个帧时也能解析', () => {
    assert.equal(
        parseHlsRadioTitle([
            cue(
                {
                    type: 'org.id3',
                    frames: [frame('TIT2', 'Combined'), frame('TPE1', 'Artist')],
                },
                8,
            ),
        ]),
        'Combined - Artist',
    );
});

test('忽略过度嵌套的元数据，而不丢弃同批有效标题', () => {
    let nested = frame('TIT2', '旧标题');
    for (let i = 0; i < 100; i++) nested = [nested];
    assert.equal(parseHlsRadioTitle([cue(JSON.stringify(nested), 2)]), null);
    assert.equal(parseHlsRadioTitle([cue(frame('TIT2', '当前标题')), cue(nested, 2)]), '当前标题');
});
