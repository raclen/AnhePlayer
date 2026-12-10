// AMLL 歌词解析数据层测试：TS 转译 + vm 加载，不启动 UI、不读用户数据。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const toPlain = (value) => JSON.parse(JSON.stringify(value));

global.DOMParser = require('@xmldom/xmldom').DOMParser;
const amllLyric = require('@applemusic-like-lyrics/lyric');

const moduleCache = new Map();

function loadTs(relativePath) {
    const filename = path.resolve(root, relativePath);
    if (moduleCache.has(filename)) {
        return moduleCache.get(filename);
    }

    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
        },
    });

    const module = { exports: {} };
    moduleCache.set(filename, module.exports);
    const context = vm.createContext({
        module,
        exports: module.exports,
        require(id) {
            if (id === '@applemusic-like-lyrics/lyric') return amllLyric;
            if (id === '@applemusic-like-lyrics/core') {
                throw new Error('type-only core import 不应在运行时出现');
            }
            if (id.startsWith('.')) {
                const target = path.resolve(path.dirname(filename), id);
                const targetFile = target.endsWith('.ts') ? target : `${target}.ts`;
                return loadTs(path.relative(root, targetFile));
            }
            return require(id);
        },
        console,
        TextDecoder,
    });
    vm.runInContext(outputText, context, { filename });
    moduleCache.set(filename, module.exports);
    return module.exports;
}

const LyricParser = loadTs('src/common/lyricParser.ts').default;

const ttml = `<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal"
    itunes:timing="Word" xml:lang="en">
    <head>
        <metadata>
            <ttm:agent type="person" xml:id="v1"><ttm:name type="full">A</ttm:name></ttm:agent>
            <ttm:agent type="person" xml:id="v2"><ttm:name type="full">B</ttm:name></ttm:agent>
        </metadata>
    </head>
    <body dur="00:05.000">
        <div begin="00:00:00.000" end="00:00:05.000">
            <p begin="00:00:01.000" end="00:00:03.000" ttm:agent="v1" itunes:key="L1">
                <span begin="00:00:01.000" end="00:00:01.500">Hello</span> <span begin="00:00:01.500" end="00:00:03.000">world</span>
                <span ttm:role="x-translation" xml:lang="zh-Hans">你好世界</span>
                <span ttm:role="x-bg">
                    <span begin="00:00:02.000" end="00:00:02.500">(ooh)</span>
                </span>
            </p>
            <p begin="00:00:03.000" end="00:00:04.000" ttm:agent="v2" itunes:key="L2">
                <span begin="00:00:03.000" end="00:00:04.000">Next</span>
            </p>
        </div>
    </body>
</tt>`;

test('普通 LRC：保留旧 API、offset、多时间标签与纯文本回退', () => {
    const raw = '[ti:标题]\n[offset:500]\n[00:01.00]一\n[00:05.50]二\n[00:10.00][00:20.00]三';
    const parser = new LyricParser(raw, {
        translation: '[00:01.00]one\n[00:10.00]three',
    });

    assert.equal(parser.isRich, false);
    assert.equal(parser.format, 'line-lrc');
    assert.deepEqual(toPlain(parser.getMeta()), { ti: '标题', offset: 0.5 });
    assert.deepEqual(toPlain(parser.getLyricItems()), [
        { time: 1, lrc: '一', index: 0, translation: 'one' },
        { time: 5.5, lrc: '二', index: 1, translation: '' },
        { time: 10, lrc: '三', index: 2, translation: 'three' },
        { time: 20, lrc: '三', index: 3, translation: '' },
    ]);
    assert.equal(parser.hasTranslation, true);
    assert.equal(parser.hasRomanization, false);
    assert.equal(parser.hasTimedLyrics, true);
    // 普通 LRC 保持旧 item 形状：不额外塞 words / end
    assert.equal('words' in parser.getLyricItems()[0], false);
    assert.equal('end' in parser.getLyricItems()[0], false);

    // offset 0.5s：position 要先减去它
    assert.equal(parser.getPosition(1.4), null);
    assert.equal(parser.getPosition(1.5)?.lrc, '一');
    assert.equal(parser.getPosition(100)?.index, 3);
    assert.equal(parser.getNextItem(null)?.index, 0);
    assert.equal(parser.getNextItem(parser.getLyricItems()[1])?.index, 2);
    assert.equal(
        parser.toString(),
        '[00:01.00] 一\r\n[00:05.50] 二\r\n[00:10.00] 三\r\n[00:20.00] 三',
    );

    // 普通行级 LRC 只生成覆盖整行的单个 word，不伪造字级时刻；
    // AMLL 行保留原始时间轴，offset 由调用方从播放进度里减掉
    const amllLines = parser.getAMLLLyricLines();
    assert.equal(amllLines.length, 4);
    assert.equal(amllLines[0].startTime, 1000);
    assert.equal(amllLines[0].endTime, 5500);
    assert.equal(amllLines[0].words.length, 1);
    assert.equal(amllLines[0].words[0].startTime, 1000);
    assert.equal(amllLines[0].words[0].endTime, 5500);
    assert.equal(amllLines[3].startTime, 20000);
    assert.equal(amllLines[3].endTime, 25000);

    const plain = new LyricParser('plain\ntext');
    assert.equal(plain.isRich, false);
    assert.equal(plain.hasTimedLyrics, false);
    assert.deepEqual(toPlain(plain.getLyricItems()), [
        { time: 0, lrc: 'plain', index: 0 },
        { time: 0, lrc: 'text', index: 1 },
    ]);
});

test('YRC：逐字时间转毫秒 AMLL 行，同时保留秒级旧 item', () => {
    const parser = new LyricParser('', {
        lyricSource: {
            yrc: '[1000,2000](1000,500,0)Hel(1500,500,0)lo',
        },
        musicItem: { duration: 5 },
    });

    assert.equal(parser.isRich, true);
    assert.equal(parser.format, 'yrc');
    const items = parser.getLyricItems();
    assert.equal(items.length, 1);
    assert.equal(items[0].time, 1);
    assert.equal(items[0].end, 3);
    assert.equal(items[0].lrc, 'Hello');
    assert.deepEqual(toPlain(items[0].words.map((word) => [word.start, word.end, word.text])), [
        [1, 1.5, 'Hel'],
        [1.5, 2, 'lo'],
    ]);
    assert.equal(items[0].isDuet, false);
    assert.equal(items[0].isBG, false);

    const lines = parser.getAMLLLyricLines();
    assert.equal(lines[0].startTime, 1000);
    assert.equal(lines[0].endTime, 3000);
    assert.equal(lines[0].words[0].word, 'Hel');
    assert.equal(lines[0].words[0].startTime, 1000);
    assert.equal(lines[0].words[1].startTime, 1500);
    assert.equal(parser.hasTimedLyrics, true);

    // 即使调用方只把 rich 文本作为 raw 传入，也能识别
    const rawParser = new LyricParser('[1000,2000](1000,500,0)Hel(1500,500,0)lo');
    assert.equal(rawParser.isRich, true);
    assert.equal(rawParser.format, 'yrc');
    assert.equal(rawParser.getLyricItems()[0].lrc, 'Hello');
});

test('QRC：译文按时间、音译按行配对，背景行不参与', () => {
    const parser = new LyricParser('', {
        lyricSource: {
            qrc: '[1000,2000]Hello (1000,500)world(1500,500)\n[3000,1000]Next(3000,500)',
            translation: '[00:01.20]你好世界\n[00:03.00]下一句',
            romanization: 'haro warudo\nnekusuto',
        },
        musicItem: { duration: 5 },
    });

    assert.equal(parser.format, 'qrc');
    assert.equal(parser.hasTranslation, true);
    assert.equal(parser.hasRomanization, true);
    const items = parser.getLyricItems();
    assert.equal(items[0].lrc, 'Hello world');
    assert.equal(items[0].translation, '你好世界');
    assert.equal(items[0].romanization, 'haro warudo');
    assert.equal(items[1].translation, '下一句');
    assert.equal(items[1].romanization, 'nekusuto');
});

test('TTML：官方解析器保留逐字、对唱、背景、翻译与末行时间', () => {
    const parser = new LyricParser('', {
        lyricSource: { ttml },
        musicItem: { duration: 5 },
    });

    assert.equal(parser.format, 'ttml');
    assert.equal(parser.isRich, true);
    const items = parser.getLyricItems();
    assert.equal(items.length, 3);
    assert.equal(items[0].lrc, 'Hello world');
    assert.equal(items[0].translation, '你好世界');
    assert.equal(items[0].isDuet, false);
    assert.equal(items[0].words.length, 2);
    assert.equal(items[1].lrc, 'ooh');
    assert.equal(items[1].isBG, true);
    assert.equal(items[2].isDuet, true);
    assert.equal(items[2].end, 4);

    // 背景行不抢当前行
    assert.equal(parser.getPosition(2.1)?.lrc, 'Hello world');
    assert.equal(parser.getPosition(3.1)?.lrc, 'Next');
    assert.equal(parser.getNextItem(parser.getPosition(2.1))?.lrc, 'Next');

    const lines = parser.getAMLLLyricLines();
    assert.equal(lines.length, 3);
    assert.equal(lines[0].words[0].word, 'Hello ');
    assert.equal(lines[0].words[0].startTime, 1000);
    assert.equal(lines[0].translatedLyric, '你好世界');
    assert.equal(lines[1].isBG, true);
    assert.equal(lines[1].startTime, 2000);
    assert.equal(lines[2].isDuet, true);

    // 标准 LRC 导出不写背景行
    assert.equal(parser.toString(), '[00:01.00] Hello world\r\n[00:03.00] Next');
    assert.equal(parser.toString({ type: 'translation' }), '[00:01.00] 你好世界\r\n[00:03.00] ');
});

test('结构化 lines：voice 推导对唱、片段结束时间与背景行', () => {
    const parser = new LyricParser('', {
        lyricSource: {
            lines: [
                {
                    start: 1000,
                    original: [
                        { start: 1000, end: 1500, text: 'A' },
                        { start: 1500, text: 'B' },
                    ],
                    translation: '甲',
                    romanization: 'a',
                    voice: 'v1',
                },
                {
                    start: 2000,
                    original: 'C',
                    voice: 'v2',
                    isBackground: true,
                },
                { start: 3000, original: 'D', voice: 'v2' },
                { start: 4000, original: 'E', voice: 'v1' },
            ],
        },
        musicItem: { duration: 6 },
    });

    assert.equal(parser.format, 'structured');
    const items = parser.getLyricItems();
    assert.equal(items[0].lrc, 'AB');
    assert.equal(items[0].end, 2);
    assert.deepEqual(toPlain(items[0].words.map((word) => [word.start, word.end, word.text])), [
        [1, 1.5, 'A'],
        [1.5, 2, 'B'],
    ]);
    assert.equal(items[0].translation, '甲');
    assert.equal(items[0].romanization, 'a');
    assert.equal(items[0].voice, 'v1');
    assert.equal(items[1].isBG, true);
    assert.equal(items[1].isDuet, false);
    assert.equal(items[2].isDuet, true);
    assert.equal(items[3].isDuet, false);

    assert.equal(parser.getPosition(2.5)?.lrc, 'AB');
    assert.equal(parser.getPosition(3.1)?.lrc, 'D');
    assert.equal(items[3].end, 6);
});

test('末行没有 end 时优先用歌曲时长，否则给有限兜底', () => {
    const withDuration = new LyricParser('', {
        lyricSource: {
            lines: [
                { start: 1000, original: 'A' },
                { start: 9000, original: 'B' },
            ],
        },
        musicItem: { duration: 10 },
    });
    assert.equal(withDuration.getLyricItems()[0].end, 9);
    assert.equal(withDuration.getLyricItems()[1].end, 10);
    assert.equal(withDuration.getAMLLLyricLines()[1].endTime, 10000);

    const noDuration = new LyricParser('', {
        lyricSource: {
            lines: [{ start: 9000, original: 'B' }],
        },
    });
    assert.equal(noDuration.getLyricItems()[0].end, 14);
    assert.equal(noDuration.getAMLLLyricLines()[0].endTime, 14000);
});

test('增强 LRC：走 AMLL 逐字解析，AMLL 行保留原始时间、offset 由调用方处理', () => {
    const parser = new LyricParser(
        '[ti:t]\n[offset:500]\n[00:01.00]<00:01.00>He<00:01.50>llo\n[00:03.00]<00:03.00>Next',
    );

    assert.equal(parser.isRich, true);
    assert.equal(parser.format, 'lrc');
    assert.equal(parser.getMeta().offset, 0.5);
    assert.equal(parser.getPosition(1.4), null);
    assert.equal(parser.getPosition(1.5)?.lrc, 'Hello');

    const lines = parser.getAMLLLyricLines();
    assert.equal(lines[0].startTime, 1000);
    assert.deepEqual(toPlain(lines[0].words.map((word) => word.startTime)), [1000, 1500]);
    assert.equal(lines[1].startTime, 3000);
});

test('KRC 明文：相对偏移逐字转 AMLL，不伪造缺失字级时间', () => {
    const parser = new LyricParser('', {
        lyricSource: {
            krc: '[1000,2000]<0,500,0>Hel<500,500,0>lo\n[3000,1000]<0,500,0>Next',
        },
        musicItem: { duration: 5 },
    });

    assert.equal(parser.format, 'krc');
    const items = parser.getLyricItems();
    assert.equal(items[0].lrc, 'Hello');
    assert.deepEqual(toPlain(items[0].words.map((word) => [word.start, word.end, word.text])), [
        [1, 1.5, 'Hel'],
        [1.5, 2, 'lo'],
    ]);
    assert.equal(items[0].end, 3);
    assert.equal(items[1].end, 4);

    const fallback = new LyricParser('[00:01.00]fallback', {
        lyricSource: { krc: 'krc1-encrypted' },
    });
    assert.equal(fallback.isRich, false);
    assert.equal(fallback.getPosition(1.1)?.lrc, 'fallback');
});

test('无效 rich 回退普通 LRC / 纯文本', () => {
    const parser = new LyricParser('[00:01.00]fallback\n[00:03.00]text', {
        lyricSource: {
            ttml: '<tt xmlns="http://www.w3.org/ns/ttml"><head/><body/></tt>',
            yrc: 'not yrc',
            qrc: 'not qrc',
        },
    });
    assert.equal(parser.isRich, false);
    assert.equal(parser.format, 'line-lrc');
    assert.equal(parser.getPosition(1.1)?.lrc, 'fallback');

    const invalidStructured = new LyricParser('plain fallback', {
        lyricSource: {
            lines: [{ start: Number.NaN, original: 'bad' }],
        },
    });
    assert.equal(invalidStructured.isRich, false);
    assert.equal(invalidStructured.getLyricItems()[0].lrc, 'plain fallback');
});

test('AMLL 返回新对象，调用方修改不污染 parser', () => {
    const parser = new LyricParser('', {
        lyricSource: {
            yrc: '[1000,2000](1000,500,0)Hel(1500,500,0)lo',
        },
    });
    const first = parser.getAMLLLyricLines();
    first[0].startTime = 999999;
    first[0].words[0].word = 'mutated';
    const second = parser.getAMLLLyricLines();
    assert.equal(second[0].startTime, 1000);
    assert.equal(second[0].words[0].word, 'Hel');
});

test('AMLL 行满足 setLyricLines 的有限非负与 start<=end 约束', () => {
    const parsers = [
        new LyricParser('', {
            lyricSource: { ttml },
            musicItem: { duration: 5 },
        }),
        new LyricParser('', {
            lyricSource: {
                yrc: '[1000,2000](1000,500,0)Hel(1500,500,0)lo',
            },
            musicItem: { duration: 5 },
        }),
        new LyricParser('[offset:500]\n[00:01.00]一\n[00:03.00]二', {
            musicItem: { duration: 5 },
        }),
    ];

    for (const parser of parsers) {
        const lines = parser.getAMLLLyricLines();
        assert.ok(lines.length > 0);
        for (const line of lines) {
            assert.ok(Number.isFinite(line.startTime) && line.startTime >= 0);
            assert.ok(Number.isFinite(line.endTime) && line.endTime >= 0);
            assert.ok(line.endTime >= line.startTime);
            for (const word of line.words) {
                assert.ok(Number.isFinite(word.startTime) && word.startTime >= 0);
                assert.ok(Number.isFinite(word.endTime) && word.endTime >= 0);
                assert.ok(word.endTime >= word.startTime);
            }
        }
    }
});
