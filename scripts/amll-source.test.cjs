// 验证桌面歌词源贯通：rich-only 插件、normalizer、关联缓存、自动匹配、本地 TTML 优先与网易 YRC。
// 只做内存/桩数据测试，不启动应用、不访问真实网络、不修改用户曲库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

globalThis.DOMParser = require('@xmldom/xmldom').DOMParser;

const src = path.resolve(__dirname, '../src');
const flush = () => new Promise((resolve) => setImmediate(resolve));

globalThis.globalContext = { ...(globalThis.globalContext ?? {}), platform: 'win32' };

function createLoader(stubs = {}) {
    const modules = new Map();
    function load(file) {
        if (modules.has(file)) return modules.get(file).exports;
        const module = { exports: {} };
        modules.set(file, module);
        const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
            },
        });
        const js = outputText.replace(
            /\bimport\.meta\.url\b/g,
            JSON.stringify(pathToFileURL(file).href),
        );
        const nativeRequire = createRequire(file);
        const resolveDependency = (name) => {
            if (Object.hasOwn(stubs, name)) return stubs[name];
            if (name.startsWith('@infra/') || name.startsWith('@common/')) {
                return load(path.join(src, `${name.slice(1)}.ts`));
            }
            if (name.startsWith('.')) {
                return load(path.resolve(path.dirname(file), `${name}.ts`));
            }
            return nativeRequire(name);
        };
        runInThisContext(`(function (module, exports, require) { ${js}\n})`, { filename: file })(
            module,
            module.exports,
            resolveDependency,
        );
        return module.exports;
    }
    return (file) => load(path.resolve(src, `${file}.ts`));
}

function createAdapterLoader(tauriInvoke, matchTrackAcrossPlugins) {
    return createLoader({
        '../../ipc': { tauriInvoke },
        './trackMatcher': { matchTrackAcrossPlugins },
    });
}

function baseDeps(overrides = {}) {
    const { mediaMeta, ...rest } = overrides;
    return {
        callPluginMethod: async () => null,
        mediaMeta: {
            getDownloadData: () => null,
            getAssociatedLyric: () => null,
            setMeta: async () => {},
            ...(mediaMeta ?? {}),
        },
        musicItemProvider: { getRawMusicItem: () => null },
        ...rest,
    };
}

test('normalizer 保留 rich 字段，并把 lines 校验成毫秒协议', () => {
    const normalizer = createLoader()('infra/pluginManager/main/normalizer');
    const afterCall = normalizer.methodNormalizers.getLyric.afterCall;

    const out = afterCall({
        rawLrc: '[00:01.00]a',
        translation: '[00:01.00]b',
        romanization: '[00:01.00]r',
        ttml: '<ttml/>',
        yrc: '[0,0](0,0,0) y',
        qrc: 'qrc',
        krc: 'krc',
        lines: [
            {
                start: 1000.4,
                end: 2000,
                original: 'A',
                translation: 'B',
                romanization: [{ start: 1001, text: 'R' }],
                voice: 'v1',
            },
            { start: 1000, original: [{ start: 1000, text: 'C' }], isBackground: true },
            { start: -1, original: 'bad' },
        ],
    });

    assert.equal(out.rawLrc, '[00:01.00]a');
    assert.equal(out.translation, '[00:01.00]b');
    assert.equal(out.romanization, '[00:01.00]r');
    assert.equal(out.ttml, '<ttml/>');
    assert.equal(out.yrc, '[0,0](0,0,0) y');
    assert.equal(out.qrc, 'qrc');
    assert.equal(out.krc, 'krc');
    assert.deepEqual(out.lines, [
        {
            start: 1000,
            end: 2000,
            original: 'A',
            translation: 'B',
            romanization: [{ start: 1001, text: 'R' }],
            voice: 'v1',
        },
        { start: 1000, original: [{ start: 1000, text: 'C' }], isBackground: true },
    ]);

    // rich-only 也要成为有效返回值；无效 lines 不能让 rawLrc 一起消失
    assert.deepEqual(afterCall({ yrc: 'y' }), { yrc: 'y' });
    assert.deepEqual(afterCall({ rawLrc: 'r', lines: [{ start: -1, original: 'x' }] }), {
        rawLrc: 'r',
    });
});

test('插件 rich-only、关联缓存和自动匹配都保留富歌词字段', async () => {
    const adapter = createAdapterLoader(
        async () => false,
        async () => null,
    )('infra/tauriBridge/bridges/pluginManager/lyricAdapter');
    const musicItem = { id: '1', platform: 'local', title: 'song' };

    // Step 3: 插件只返回 yrc
    const richOnly = await adapter.getLyricAdapterWeb(
        { musicItem },
        baseDeps({
            callPluginMethod: async () => ({ yrc: '[0,0](0,0,0) y' }),
        }),
    );
    assert.equal(richOnly.yrc, '[0,0](0,0,0) y');

    // 旧缓存只有 rawLrc，仍然兼容
    const oldCache = await adapter.getLyricAdapterWeb(
        { musicItem },
        baseDeps({
            mediaMeta: {
                getAssociatedLyric: () => ({
                    musicItem: { id: '2', platform: 'tx' },
                    rawLrc: '[00:01.00]old',
                }),
            },
        }),
    );
    assert.equal(oldCache.rawLrc, '[00:01.00]old');

    // 新缓存只有富字段，也能直接命中
    const richCache = await adapter.getLyricAdapterWeb(
        { musicItem },
        baseDeps({
            mediaMeta: {
                getAssociatedLyric: () => ({
                    musicItem: { id: '2', platform: 'tx' },
                    ttml: '<ttml/>',
                    yrc: '[0,0](0,0,0) y',
                }),
            },
        }),
    );
    assert.equal(richCache.ttml, '<ttml/>');
    assert.equal(richCache.yrc, '[0,0](0,0,0) y');

    // 关联歌曲插件返回 rich-only 时，回写缓存也要保留
    const patches = [];
    const linked = await adapter.getLyricAdapterWeb(
        { musicItem },
        baseDeps({
            mediaMeta: {
                getAssociatedLyric: () => ({
                    musicItem: { id: '2', platform: 'tx', title: 'other' },
                }),
                setMeta: async (_platform, _musicId, patch) => patches.push(patch),
            },
            callPluginMethod: async () => ({ qrc: 'qrc', romanization: 'ro' }),
        }),
    );
    assert.equal(linked.qrc, 'qrc');
    assert.equal(patches[0].associatedLyric.qrc, 'qrc');
    assert.equal(patches[0].associatedLyric.romanization, 'ro');

    // 自动匹配的 extract 返回 rich-only 时，缓存与返回值都保留
    const matchLoader = createAdapterLoader(
        async () => false,
        async (params) => {
            const candidate = { id: '9', platform: 'tx', title: 'song', artist: 'a' };
            const result = await params.extract(candidate, 'tx');
            return result ? { result, candidate, platform: 'tx' } : null;
        },
    );
    const autoAdapter = matchLoader('infra/tauriBridge/bridges/pluginManager/lyricAdapter');
    const autoPatches = [];
    const auto = await autoAdapter.getLyricAdapterWeb(
        { musicItem },
        baseDeps({
            mediaMeta: {
                getAssociatedLyric: () => null,
                setMeta: async (_platform, _musicId, patch) => autoPatches.push(patch),
            },
            callPluginMethod: async (params) => {
                if (params.platform === 'tx') return { ttml: '<ttml/>' };
                return null;
            },
            isAutoMatchEnabled: () => true,
            listLyricSearchPlugins: () => [{ platform: 'tx' }],
        }),
    );
    assert.equal(auto.ttml, '<ttml/>');
    assert.equal(autoPatches[0].associatedLyric.ttml, '<ttml/>');
});

test('本地同名 .ttml 与 .lrc 同时带出，adapter 不自行解析 TTML', async () => {
    const validTtml = `<tt xmlns="http://www.w3.org/ns/ttml"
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
    const files = new Map([
        ['C:\\music\\song.ttml', validTtml],
        ['C:\\music\\song.lrc', '[00:01.00]local lrc'],
        ['C:\\music\\song-tr.lrc', '[00:01.00]译文'],
    ]);
    const reads = [];
    const adapter = createAdapterLoader(
        async (command, args) => {
            if (command === 'fs_is_file') return files.has(args.path);
            if (command === 'fs_read_file') {
                reads.push(args.path);
                return files.get(args.path) ?? null;
            }
            return null;
        },
        async () => null,
    )('infra/tauriBridge/bridges/pluginManager/lyricAdapter');

    const result = await adapter.getLyricAdapterWeb(
        { musicItem: { id: '1', platform: 'local', title: 'song' } },
        baseDeps({
            mediaMeta: {
                getDownloadData: () => ({ path: 'C:\\music\\song.mp3', quality: 'low' }),
            },
            callPluginMethod: async () => {
                assert.fail('本地 .ttml 命中后不应再调用插件');
            },
        }),
    );

    assert.equal(result.ttml, validTtml);
    assert.equal(result.rawLrc, '[00:01.00]local lrc');
    assert.equal(result.translation, '[00:01.00]译文');
    assert.deepEqual(reads, [
        'C:\\music\\song.ttml',
        'C:\\music\\song.lrc',
        'C:\\music\\song-tr.lrc',
    ]);
});

test('本地 TTML 无效时 parser 回退同名 LRC 与翻译', async () => {
    const invalidTtml = '<tt xmlns="http://www.w3.org/ns/ttml"><head/><body/></tt>';
    const files = new Map([
        ['C:\\music\\song.ttml', invalidTtml],
        ['C:\\music\\song.lrc', '[00:01.00]fallback'],
        ['C:\\music\\song-tr.lrc', '[00:01.00]译文'],
    ]);
    const adapter = createAdapterLoader(
        async (command, args) => {
            if (command === 'fs_is_file') return files.has(args.path);
            if (command === 'fs_read_file') return files.get(args.path) ?? null;
            return null;
        },
        async () => null,
    )('infra/tauriBridge/bridges/pluginManager/lyricAdapter');
    const musicItem = {
        id: '1',
        platform: 'local',
        title: 'song',
        duration: 5,
        localPath: 'C:\\music\\song.mp3',
    };

    const result = await adapter.getLyricAdapterWeb(
        { musicItem },
        baseDeps({
            mediaMeta: { getDownloadData: () => null },
            callPluginMethod: async () => {
                assert.fail('本地歌词命中后不应再调用插件');
            },
        }),
    );

    assert.equal(result.ttml, invalidTtml);
    assert.equal(result.rawLrc, '[00:01.00]fallback');
    assert.equal(result.translation, '[00:01.00]译文');

    const LyricParser = createLoader()('common/lyricParser').default;
    const parser = new LyricParser(result.rawLrc ?? '', {
        musicItem,
        translation: result.translation,
        lyricSource: result,
    });
    assert.equal(parser.isRich, false);
    assert.equal(parser.format, 'line-lrc');
    assert.equal(parser.getLyricItems()[0].lrc, 'fallback');
    assert.equal(parser.getLyricItems()[0].translation, '译文');
});

test('本地 sidecar TTML 优先于 musicItem.rawLrc；真正在线曲目仍回退自带 rawLrc', async () => {
    const files = new Map([
        ['C:\\music\\song.ttml', '<ttml>local</ttml>'],
        ['C:\\music\\song.lrc', '[00:01.00]sidecar'],
        ['C:\\music\\song-tr.lrc', '[00:01.00]译文'],
        ['C:\\music\\song2.ttml', '<ttml>only</ttml>'],
    ]);
    const reads = [];
    const adapter = createAdapterLoader(
        async (command, args) => {
            if (command === 'fs_is_file') return files.has(args.path);
            if (command === 'fs_read_file') {
                reads.push(args.path);
                return files.get(args.path) ?? null;
            }
            return null;
        },
        async () => null,
    )('infra/tauriBridge/bridges/pluginManager/lyricAdapter');

    const localResult = await adapter.getLyricAdapterWeb(
        {
            musicItem: {
                id: '1',
                platform: 'local',
                title: 'song',
                localPath: 'C:\\music\\song.mp3',
                rawLrc: '[00:09.00]builtin',
            },
        },
        baseDeps({
            mediaMeta: { getDownloadData: () => null },
            callPluginMethod: async () => {
                assert.fail('本地 sidecar 命中后不应再调用插件');
            },
        }),
    );
    assert.equal(localResult.ttml, '<ttml>local</ttml>');
    assert.equal(localResult.rawLrc, '[00:01.00]sidecar');
    assert.equal(localResult.translation, '[00:01.00]译文');
    assert.deepEqual(reads, [
        'C:\\music\\song.ttml',
        'C:\\music\\song.lrc',
        'C:\\music\\song-tr.lrc',
    ]);

    // 只有本地 TTML 时，自带 rawLrc 仍作为 TTML 无效时的回退一起带出
    const ttmlOnly = await adapter.getLyricAdapterWeb(
        {
            musicItem: {
                id: '2',
                platform: 'local',
                title: 'song2',
                localPath: 'C:\\music\\song2.mp3',
                rawLrc: '[00:09.00]builtin',
            },
        },
        baseDeps({
            mediaMeta: { getDownloadData: () => null },
            callPluginMethod: async () => {
                assert.fail('本地 TTML 命中后不应再调用插件');
            },
        }),
    );
    assert.equal(ttmlOnly.ttml, '<ttml>only</ttml>');
    assert.equal(ttmlOnly.rawLrc, '[00:09.00]builtin');

    // 平台仍为在线不代表没有下载副本；先查一次 raw 对象排除本地路径，再返回自带歌词。
    let rawItemCalls = 0;
    const fastReads = [];
    const fastAdapter = createAdapterLoader(
        async (command, args) => {
            fastReads.push([command, args?.path]);
            return false;
        },
        async () => null,
    )('infra/tauriBridge/bridges/pluginManager/lyricAdapter');
    const fastResult = await fastAdapter.getLyricAdapterWeb(
        {
            musicItem: {
                id: '3',
                platform: 'tx',
                title: 'song',
                rawLrc: '[00:09.00]builtin',
            },
        },
        baseDeps({
            mediaMeta: { getDownloadData: () => null },
            musicItemProvider: {
                getRawMusicItem: () => {
                    rawItemCalls += 1;
                    return null;
                },
            },
            callPluginMethod: async () => {
                assert.fail('非本地 rawLrc 快路径不应调用插件');
            },
        }),
    );
    assert.equal(fastResult.rawLrc, '[00:09.00]builtin');
    assert.equal(rawItemCalls, 1);
    assert.deepEqual(fastReads, []);
});

test('在线平台的下载副本无 sidecar 时优先读取内嵌歌词，不复用旧在线歌词或自动缓存', async () => {
    const nativeCalls = [];
    let rawItemCalls = 0;
    const adapter = createAdapterLoader(
        async (command, args) => {
            nativeCalls.push([command, args]);
            if (command === 'fs_is_file') return false;
            if (command === 'local_read_lyric') return '[00:01.00]embedded download';
            assert.fail(`下载歌词不应触发其他原生调用：${command}`);
        },
        async () => assert.fail('内嵌歌词命中后不应自动在线匹配'),
    )('infra/tauriBridge/bridges/pluginManager/lyricAdapter');

    const result = await adapter.getLyricAdapterWeb(
        {
            musicItem: {
                id: 'downloaded-track',
                platform: 'tx',
                title: 'song',
                rawLrc: '[00:09.00]old online lyric',
            },
        },
        baseDeps({
            mediaMeta: {
                getDownloadData: () => ({ path: 'C:\\music\\song.mp3', quality: 'low' }),
                getAssociatedLyric: () => ({
                    source: 'auto',
                    rawLrc: '[00:08.00]old auto cache',
                }),
            },
            musicItemProvider: {
                getRawMusicItem: () => {
                    rawItemCalls += 1;
                    return null;
                },
            },
            callPluginMethod: async () => assert.fail('下载内嵌歌词命中后不应调用插件'),
        }),
    );

    assert.equal(result.rawLrc, '[00:01.00]embedded download');
    assert.equal(rawItemCalls, 0);
    assert.deepEqual(
        nativeCalls.filter(([command]) => command === 'local_read_lyric'),
        [['local_read_lyric', { filePath: 'C:\\music\\song.mp3' }]],
    );
});

test('adapter 的 rich-only 结果可直接作为 LyricParser.lyricSource', async () => {
    const adapter = createAdapterLoader(
        async () => false,
        async () => null,
    )('infra/tauriBridge/bridges/pluginManager/lyricAdapter');
    const LyricParser = createLoader()('common/lyricParser').default;
    const musicItem = { id: '1', platform: 'local', title: 'song', duration: 5 };
    const result = await adapter.getLyricAdapterWeb(
        { musicItem },
        baseDeps({
            callPluginMethod: async () => ({
                yrc: '[1000,2000](1000,500,0)Hel(1500,500,0)lo',
            }),
        }),
    );

    assert.equal(result.yrc, '[1000,2000](1000,500,0)Hel(1500,500,0)lo');
    const parser = new LyricParser('', { lyricSource: result, musicItem });
    assert.equal(parser.isRich, true);
    assert.equal(parser.format, 'yrc');
    assert.equal(parser.getLyricItems()[0].lrc, 'Hello');
    assert.equal(parser.getAMLLLyricLines()[0].words[0].word, 'Hel');
});

test('官方网易 getLyric 带出 yrc / romanization，且无 yrc 时保持原有字段', async () => {
    const { createNeteaseCore } = createLoader()('infra/neteaseAccount/common/core');
    let pathSeen = '';
    const core = createNeteaseCore({
        getSession: async () => ({ loggedIn: true, csrf: '' }),
        request: async (_method, pathWithQuery) => {
            pathSeen = pathWithQuery;
            return {
                lrc: { lyric: 'l' },
                tlyric: { lyric: 't' },
                yrc: { lyric: 'y' },
                romalrc: { lyric: 'r' },
            };
        },
    });

    assert.deepEqual(await core.getLyric('1901371647'), {
        rawLrc: 'l',
        translation: 't',
        yrc: 'y',
        romanization: 'r',
    });
    assert.match(pathSeen, /[?&]yv=-1(?:&|$)/);
    assert.match(pathSeen, /[?&]rv=-1(?:&|$)/);

    const plainCore = createNeteaseCore({
        getSession: async () => ({ loggedIn: true, csrf: '' }),
        request: async () => ({ lrc: { lyric: 'l' }, tlyric: { lyric: 't' } }),
    });
    assert.deepEqual(await plainCore.getLyric('1'), { rawLrc: 'l', translation: 't' });
});

test('洛雪内置网易取词把 yrc / romalrc 透传到 getLyric 结果', async () => {
    const messages = [];
    let onMessage;
    globalThis.self = {
        postMessage(message) {
            messages.push(message);
        },
        addEventListener(name, listener) {
            if (name === 'message') onMessage = listener;
        },
    };
    try {
        createLoader()('infra/pluginManager/worker/lxWorker');
    } finally {
        delete globalThis.self;
    }

    const send = (data) => onMessage({ data });
    send({
        type: 'init_plugin',
        id: 'init',
        code: `const { on } = globalThis.lx;
            on('request', () => {});
            lx.send('inited', { sources: { wy: { name: '测试网易', type: 'music', actions: ['musicUrl'] } } });`,
    });
    await flush();

    const init = messages.find((message) => message.id === 'init');
    assert.equal(init.type, 'init_success');
    const platform = init.delegates[0].platform;

    send({
        type: 'call_method',
        id: 'lyric',
        method: 'getLyric',
        platform,
        args: [{ songmid: '1901371647', title: 'x', artist: 'y' }],
    });
    await flush();

    const request = messages.find(
        (message) =>
            message.type === 'host_request' &&
            String(message.payload?.url).startsWith('https://music.163.com/api/song/lyric'),
    );
    assert.ok(request, '应发起网易歌词请求');
    assert.match(request.payload.url, /[?&]yv=-1(?:&|$)/);
    assert.match(request.payload.url, /[?&]rv=-1(?:&|$)/);

    send({
        type: 'host_response',
        reqId: request.reqId,
        result: {
            status: 200,
            headers: {},
            data: {
                lrc: { lyric: '[00:01.00]a' },
                tlyric: { lyric: '[00:01.00]b' },
                yrc: { lyric: '[0,0](0,0,0) y' },
                romalrc: { lyric: '[0,0](0,0,0) r' },
            },
        },
    });
    await flush();

    const reply = messages.find(
        (message) => message.id === 'lyric' && message.type === 'call_success',
    );
    assert.ok(reply);
    assert.deepEqual(reply.result, {
        rawLrc: '[00:01.00]a',
        translation: '[00:01.00]b',
        yrc: '[0,0](0,0,0) y',
        romanization: '[0,0](0,0,0) r',
    });
});

test('内置酷狗继续取可直接解析的 LRC，不伪造 KRC 字符串', () => {
    const source = fs.readFileSync(
        path.resolve(src, 'infra/pluginManager/worker/lxSandboxCore.ts'),
        'utf8',
    );
    assert.match(source, /fmt: 'lrc'/);
    assert.doesNotMatch(source, /fmt: 'krc'/);
    assert.match(source, /songinfoandlrc/);
});
