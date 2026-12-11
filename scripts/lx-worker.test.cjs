// 验证真实 Worker 模块的消息协议；用内存数据模拟 HTTP，不启动应用或修改曲库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const src = path.resolve(__dirname, '../src');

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
        // Node 测试不打包 Worker 资源；Vite 构建另行验证 import.meta.url 转换。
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
            if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`));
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

async function bootWorker(handler, source = 'kw', options = {}) {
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
    const qualities = options.qualitys ? `, qualitys: ${JSON.stringify(options.qualitys)}` : '';
    send({
        type: 'init_plugin',
        id: 'init',
        code: `const { on } = globalThis.lx;
            ${options.beforeInit ?? ''}
            on('request', ${handler});
            lx.send('inited', { sources: { ${source}: { name: '测试', type: 'music', actions: ['musicUrl']${qualities} } } });`,
    });
    await flush();
    const init = messages.find((message) => message.id === 'init');
    assert.equal(init.type, 'init_success');
    const invoke = (id, method, args, timeoutMs) =>
        send({
            type: 'call_method',
            id,
            method,
            platform: init.delegates[0].platform,
            args,
            timeoutMs,
        });
    const respondTo = (req, status, data, error = null) =>
        send({
            type: 'host_response',
            reqId: req.reqId,
            result: error ? null : { status, headers: {}, data },
            error,
        });
    return {
        delegate: init.delegates[0],
        invoke,
        respondTo,
        cancel: (id) => send({ type: 'cancel_call', id }),
        messages,
        requests: () => messages.filter((message) => message.type === 'host_request'),
        call(id) {
            invoke(id, 'getMediaSource', [{ id, title: '测试', platform: '测试' }, 'low']);
        },
        respond(id, status, data, error = null) {
            const req = messages.findLast(
                (message) => message.payload?.url === `https://fixture.invalid/${id}`,
            );
            assert.ok(req, `找不到 ${id} 对应的 HTTP 请求`);
            respondTo(req, status, data, error);
        },
        replies(id) {
            return messages.filter(
                (message) => message.id === id && /^call_(?:success|error)$/.test(message.type),
            );
        },
    };
}

test('HTTP 回调异常只失败所属歌曲，正常并发响应与脚本自行处理纯文本不受影响', async () => {
    const worker = await bootWorker(`({ info }) => new Promise((resolve, reject) => {
        const id = info.musicInfo.songmid;
        let calls = 0;
        lx.request('https://fixture.invalid/' + id, {}, (error, response) => {
            if (++calls > 1) { resolve('https://fixture.invalid/duplicate'); return; }
            if (error && id === 'network') { reject(new Error('脚本处理网络错误')); return; }
            if (id === 'text' && response.statusCode === 404) { resolve(response.body); return; }
            resolve((typeof response.body === 'string' ? JSON.parse(response.body) : response.body).url);
        });
    })`);
    for (const id of ['bad', 'parallel', 'text', 'network']) worker.call(id);
    await flush();
    worker.respond('bad', 500, 'Internal Server Error');
    worker.respond('bad', 500, 'Internal Server Error');
    worker.respond('parallel', 200, { url: 'https://fixture.invalid/ok' });
    worker.respond('text', 404, 'https://fixture.invalid/from-text');
    worker.respond('network', 0, null, 'network failure');
    await flush();

    assert.deepEqual(worker.replies('bad'), [
        {
            type: 'call_error',
            id: 'bad',
            error: 'http-status',
            failure: { code: 'http-status', status: 500, content: 'text' },
        },
    ]);
    assert.equal(worker.replies('parallel')[0].result.url, 'https://fixture.invalid/ok');
    assert.equal(worker.replies('text')[0].result.url, 'https://fixture.invalid/from-text');
    assert.deepEqual(worker.replies('network')[0].failure, { code: 'network' });
    worker.call('bad');
    await flush();
    worker.respond('bad', 200, { url: 'https://fixture.invalid/retry' });
    await flush();
    assert.equal(worker.replies('bad')[1].result.url, 'https://fixture.invalid/retry');
});

test('HTTP 回调返回的 Promise 拒绝和定时器异常都不丢失请求归属', async () => {
    const worker = await bootWorker(`({ info }) => new Promise(() => {
        const id = info.musicInfo.songmid;
        lx.request('https://fixture.invalid/' + id, {}, id === 'async'
            ? async () => { throw new Error('不可回显的正文'); }
            : () => setTimeout(() => { throw new Error('不可回显的定时器异常'); }, 0));
    })`);
    for (const id of ['async', 'timer']) worker.call(id);
    await flush();
    for (const id of ['async', 'timer']) worker.respond(id, 200, {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (const id of ['async', 'timer']) {
        assert.deepEqual(worker.replies(id), [
            {
                type: 'call_error',
                id,
                error: '洛雪音源回调失败',
                failure: { code: 'script-callback' },
            },
        ]);
    }
});

test('网易云自定义音源把歌曲 ID 和音质传给脚本，不走内置官方外链', async () => {
    const worker = await bootWorker(
        `({ source, action, info }) => new Promise((resolve, reject) => {
        if (source !== 'wy' || action !== 'musicUrl') return reject(new Error('意外的取流请求'));
        lx.request('https://fixture.invalid/resolve', {
            method: 'POST',
            body: { id: info.musicInfo.songmid, quality: info.type },
        }, (error, response) => error ? reject(error) : resolve(response.body.url));
    })`,
        'wy',
    );
    worker.invoke('play', 'getMediaSource', [{ id: '123', platform: '测试' }, 'standard']);
    await flush();
    const [request] = worker.requests();
    assert.ok(request, '应调用脚本的解析接口');
    assert.equal(request.payload.url, 'https://fixture.invalid/resolve');
    assert.equal(request.payload.method, 'POST');
    assert.deepEqual(request.payload.body, { id: '123', quality: '320k' });
    worker.respondTo(request, 200, { url: 'https://fixture.invalid/audio.mp3' });
    await flush();
    assert.deepEqual(worker.replies('play'), [
        {
            type: 'call_success',
            id: 'play',
            result: { url: 'https://fixture.invalid/audio.mp3', quality: 'standard' },
        },
    ]);
});

test('网易云自定义音源无结果或失败时，不把官方外链当成成功结果', async () => {
    const worker = await bootWorker(
        `({ info }) => {
        if (info.musicInfo.songmid === '123') return null;
        throw new Error('音源解析失败');
    }`,
        'wy',
    );
    worker.invoke('empty', 'getMediaSource', [{ id: '123', platform: '测试' }, 'low']);
    worker.invoke('error', 'getMediaSource', [{ id: '456', platform: '测试' }, 'low']);
    await flush();
    assert.deepEqual(worker.replies('empty'), [
        { type: 'call_success', id: 'empty', result: null },
    ]);
    assert.deepEqual(worker.replies('error'), [
        {
            type: 'call_error',
            id: 'error',
            error: 'script-error',
            failure: { code: 'script-error' },
        },
    ]);
});

const qqSheetId = 12345678901;
const qqPage = (songlist, total, hasmore, overrides = {}) => ({
    code: 0,
    req: {
        code: 0,
        data: {
            code: 0,
            dirinfo: { id: qqSheetId },
            songlist,
            total_song_num: total,
            hasmore,
            ...overrides,
        },
    },
});

test('QQ 分享链接读取所有分页，按原始条数翻页并保留洛雪取流字段', async () => {
    const worker = await bootWorker(
        `({ info: { musicInfo } }) => {
        if (musicInfo.songmid !== 'track-A' || musicInfo.songId !== 21 ||
            musicInfo.strMediaMid !== 'media-A' || musicInfo.singer !== '甲 / 乙') {
            throw new Error('QQ 曲目信息错误');
        }
        return 'https://fixture.invalid/audio';
    }`,
        'tx',
    );
    worker.invoke('sheet', 'importMusicSheet', [
        `分享歌单 https://i2.y.qq.com/n3/other/pages/details/playlist.html?id=${qqSheetId}`,
    ]);
    const [first] = worker.requests();
    assert.equal(first.payload.url, 'https://u.y.qq.com/cgi-bin/musicu.fcg');
    assert.equal(first.payload.method, 'POST');
    assert.equal(first.payload.responseType, 'json');
    assert.equal(first.payload.body.req.param.disstid, qqSheetId);
    assert.equal(first.payload.body.req.param.song_begin, 0);
    const song = {
        id: 21,
        mid: 'track-A',
        name: '歌曲 A',
        singer: [{ name: '甲' }, { name: '乙' }],
        interval: 129,
        album: { id: 11, mid: 'album-A', name: '专辑 A' },
        file: { media_mid: 'media-A' },
        url: 'https://fixture.invalid/not-persisted',
    };
    worker.respondTo(first, 200, qqPage([song, song], 3, 1));
    await flush();
    const [, last] = worker.requests();
    assert.equal(last.id, 'sheet');
    assert.equal(last.payload.body.req.param.song_begin, 2);
    worker.respondTo(last, 200, qqPage([{ id: 22, mid: 'track-B', title: '歌曲 B' }], 3, 0));
    await flush();
    const [reply] = worker.replies('sheet');
    assert.equal(reply.type, 'call_success');
    assert.deepEqual(
        reply.result.map(({ id, title }) => [id, title]),
        [
            ['track-A', '歌曲 A'],
            ['track-B', '歌曲 B'],
        ],
    );
    const [track] = reply.result;
    assert.equal(track.artist, '甲 / 乙');
    assert.equal(track.album, '专辑 A');
    assert.equal(track.duration, 129);
    assert.match(track.artwork, /album-A\.jpg$/);
    assert.equal(track.raw.url, undefined);
    worker.invoke('play', 'getMediaSource', [track, 'low']);
    await flush();
    assert.equal(worker.replies('play')[0].result.url, 'https://fixture.invalid/audio');
});

test('QQ 导入区分有效空歌单和接口错误，不返回不完整歌单', async () => {
    const worker = await bootWorker('() => null', 'tx');
    worker.invoke('empty', 'importMusicSheet', [
        `https://y.qq.com/n/ryqq_v2/playlist/${qqSheetId}`,
    ]);
    worker.respondTo(worker.requests().at(-1), 200, qqPage([], 0, 0));
    worker.invoke('inaccessible', 'importMusicSheet', [String(qqSheetId)]);
    worker.respondTo(worker.requests().at(-1), 200, qqPage([], 0, 0, { code: -100006 }));
    worker.invoke('bad-http', 'importMusicSheet', [String(qqSheetId)]);
    worker.respondTo(worker.requests().at(-1), 503, qqPage([], 0, 0));
    worker.invoke('bad-body', 'importMusicSheet', [String(qqSheetId)]);
    worker.respondTo(worker.requests().at(-1), 200, { code: 0 });
    worker.invoke('timeout', 'importMusicSheet', [String(qqSheetId)]);
    worker.respondTo(worker.requests().at(-1), 0, null, { code: 'timeout' });
    worker.invoke('incomplete', 'importMusicSheet', [String(qqSheetId)]);
    worker.respondTo(
        worker.requests().at(-1),
        200,
        qqPage([{ mid: 'track-A', name: '歌曲 A' }], 2, 1),
    );
    await flush();
    worker.respondTo(worker.requests().at(-1), 200, qqPage([], 2, 1));
    await flush();

    assert.deepEqual(worker.replies('empty')[0].result, []);
    for (const [id, message] of [
        ['inaccessible', /不可读取/],
        ['bad-http', /接口响应异常/],
        ['bad-body', /接口响应异常/],
        ['timeout', /请求超时/],
        ['incomplete', /曲目不完整/],
    ]) {
        const [reply] = worker.replies(id);
        assert.equal(reply.type, 'call_error');
        assert.match(reply.error, message);
    }
});

test('QQ 热门歌单详情按页读取公开接口，保留歌单和洛雪曲目标识', async () => {
    const worker = await bootWorker('() => null', 'tx');
    worker.invoke('recommend', 'getRecommendSheetsByTag', [{ id: 'all' }, 1]);
    worker.respondTo(worker.requests()[0], 200, {
        code: 0,
        data: { sum: 1, list: [{ dissid: qqSheetId, dissname: '热门歌单' }] },
    });
    await flush();
    const [sheet] = worker.replies('recommend')[0].result.data;

    const readPage = async (page, tracks, hasMore) => {
        const id = `page-${page}`;
        worker.invoke(id, 'getMusicSheetInfo', [sheet, page]);
        const request = worker.requests().at(-1);
        assert.equal(request.id, id);
        assert.equal(request.payload.url, 'https://u.y.qq.com/cgi-bin/musicu.fcg');
        assert.equal(request.payload.method, 'POST');
        assert.equal(request.payload.headers.Cookie, undefined);
        const { disstid, song_begin, song_num } = request.payload.body.req.param;
        assert.deepEqual([disstid, song_begin, song_num], [qqSheetId, (page - 1) * 30, 30]);
        worker.respondTo(
            request,
            200,
            qqPage(tracks, 31, hasMore, {
                dirinfo: { id: qqSheetId, title: '热门歌单详情', host_nick: '歌单作者' },
            }),
        );
        await flush();
        const [reply] = worker.replies(id);
        assert.equal(reply.type, 'call_success');
        return reply.result;
    };

    const first = await readPage(
        1,
        Array.from({ length: 30 }, (_, i) => ({ id: i + 1, mid: `mid-${i}`, name: `歌曲 ${i}` })),
        1,
    );
    assert.equal(first.isEnd, false);
    assert.equal(first.musicList.length, 30);
    assert.equal(first.sheetItem.id, String(qqSheetId));
    assert.equal(first.sheetItem.title, '热门歌单详情');
    assert.equal(first.sheetItem.artist, '歌单作者');
    assert.equal(first.sheetItem.worksNum, 31);

    const last = await readPage(
        2,
        [
            {
                id: 31,
                mid: 'song-mid',
                name: '  ',
                title: '最后一首',
                album: { name: '专辑' },
                file: { media_mid: 'media-mid' },
                url: 'https://fixture.invalid/not-persisted',
            },
        ],
        0,
    );
    assert.equal(last.isEnd, true);
    const [track] = last.musicList;
    assert.deepEqual(
        [track.title, track.album, track.songmid, track.strMediaMid, track.songId],
        ['最后一首', '专辑', 'song-mid', 'media-mid', 31],
    );
    assert.equal(track.raw.url, undefined);
});

test('QQ 歌单详情区分不可公开读取、有效空歌单和不完整响应', async () => {
    const worker = await bootWorker('() => null', 'tx');
    const sheet = { id: String(qqSheetId), title: '测试歌单', platform: worker.delegate.platform };
    for (const [id, data] of [
        ['denied', { code: 0, req: { code: -100006 }, msg: '不得透传的正文' }],
        ['empty', qqPage([], 0, 0)],
        ['incomplete', qqPage([], 1, 0)],
    ]) {
        worker.invoke(id, 'getMusicSheetInfo', [sheet, 1]);
        worker.respondTo(worker.requests().at(-1), 200, data);
    }
    await flush();

    const [denied] = worker.replies('denied');
    assert.equal(denied.type, 'call_error');
    assert.deepEqual(denied.failure, { code: 'playlist-unavailable' });
    assert.doesNotMatch(denied.error, /不得透传/);
    assert.deepEqual(worker.replies('empty')[0].result.musicList, []);
    assert.deepEqual(worker.replies('incomplete')[0].failure, { code: 'invalid-response' });
    assert.equal(worker.requests().length, 3, '上游拒绝时不能改走其他请求');
});

test('QQ 搜索保留独立的歌曲 MID 和文件 MID，不把错误页当作空结果', async () => {
    const worker = await bootWorker(
        `({ info: { musicInfo } }) => {
        if (musicInfo.songmid !== 'song-mid' || musicInfo.strMediaMid !== 'file-mid' || musicInfo.songId !== 123) {
            throw new Error('QQ 搜索字段映射不正确');
        }
        return 'https://fixture.invalid/audio';
    }`,
        'tx',
    );
    worker.invoke('search', 'search', ['测试', 1, 'music']);
    worker.respondTo(worker.requests()[0], 200, {
        code: 0,
        data: { song: { list: [{ mid: 'song-mid', id: 123, file: { media_mid: 'file-mid' } }] } },
    });
    await flush();
    const [musicItem] = worker.replies('search')[0].result.data;
    assert.equal(musicItem.id, 'song-mid');
    worker.invoke('play', 'getMediaSource', [musicItem, 'standard']);
    worker.invoke('broken', 'search', ['测试', 1, 'music']);
    worker.respondTo(worker.requests().at(-1), 200, '<html>模拟错误页</html>');
    await flush();
    assert.equal(worker.replies('play')[0].result.url, 'https://fixture.invalid/audio');
    assert.deepEqual(worker.replies('broken')[0].failure, {
        code: 'invalid-response',
        status: 200,
        content: 'html',
    });
});

test('酷我小写 GET 被标准化，错误页只保留 HTTP 状态和内容类别', async () => {
    const worker = await bootWorker(`() => new Promise((resolve) => {
        lx.request('https://fixture.invalid/kw', { method: 'get', timeout: 6000 }, (_err, resp) => {
            resolve(JSON.parse(resp.body).url);
        });
    })`);
    worker.call('kw');
    await flush();
    const [request] = worker.requests();
    assert.equal(request.payload.method, 'GET');
    assert.equal(request.payload.timeout, 6000);
    worker.respondTo(request, 400, '<html>不应记录的响应正文</html>');
    await flush();
    assert.deepEqual(worker.replies('kw')[0].failure, {
        code: 'http-status',
        status: 400,
        content: 'html',
    });
    assert.doesNotMatch(JSON.stringify(worker.replies('kw')), /响应正文/);
});

test('酷狗按脚本声明选择音质，桌面适配器不会强制请求 128k', async () => {
    const worker = await bootWorker(
        `({ info }) => {
        if (info.type !== '320k') throw new Error('不应请求未声明的音质');
        return 'https://fixture.invalid/cd?signature=%2f';
    }`,
        'kg',
        { qualitys: ['320k', 'unknown'] },
    );
    assert.deepEqual(worker.delegate.lxQualities, ['320k']);
    const { getMediaSourceAdapter } = createLoader()(
        'infra/pluginManager/main/getMediaSourceAdapter',
    );
    const attempts = [];
    const result = await getMediaSourceAdapter(
        {
            hash: 'test',
            musicItem: { id: 'fixture-hash' },
            quality: 'low',
            qualityOrder: ['low', 'standard', 'high'],
            qualityFallbackOrder: 'higher',
            lxQualities: worker.delegate.lxQualities,
        },
        async ({ method, args, timeoutMs }) => {
            attempts.push(args[1]);
            assert.ok(timeoutMs > 0 && timeoutMs <= 20_000);
            worker.invoke('kg', method, args, timeoutMs);
            await flush();
            return worker.replies('kg')[0].result;
        },
    );
    assert.deepEqual(attempts, ['standard']);
    assert.deepEqual(result, {
        url: 'https://fixture.invalid/cd?signature=%2f',
        quality: 'standard',
    });
});

test('取流区分不可重试的错误和可重试的服务故障，并限制总等待', async () => {
    const load = createLoader();
    const { getMediaSourceAdapter } = load('infra/pluginManager/main/getMediaSourceAdapter');
    const { LxRuntimeError } = load('infra/pluginManager/common/lxRuntime');
    const details = [];
    const params = {
        hash: 'test',
        musicItem: { id: 'fixture' },
        quality: 'standard',
        qualityOrder: ['low', 'standard'],
        qualityFallbackOrder: 'lower',
        onFailure: (failure) => details.push(failure),
    };
    const attempts = [];
    assert.equal(
        await getMediaSourceAdapter(params, async ({ args }) => {
            attempts.push(args[1]);
            if (args[1] === 'standard')
                throw new LxRuntimeError({ code: 'http-status', status: 400 });
            return null;
        }),
        null,
    );
    assert.deepEqual(attempts, ['standard', 'low']);
    assert.deepEqual(details.pop(), {
        code: 'http-status',
        status: 400,
        attempts: 2,
        failureQuality: 'standard',
    });

    attempts.length = 0;
    await getMediaSourceAdapter({ ...params, lxQualities: ['320k'] }, async ({ args }) => {
        attempts.push(args[1]);
        throw new LxRuntimeError({ code: 'http-status', status: 503 });
    });
    assert.deepEqual(attempts, ['standard', 'standard']);

    attempts.length = 0;
    assert.equal(
        await getMediaSourceAdapter(
            { ...params, budgetMs: 30, lxQualities: ['320k'] },
            ({ args, timeoutMs }) => {
                attempts.push(args[1]);
                assert.ok(timeoutMs > 0 && timeoutMs <= 30);
                return new Promise(() => {});
            },
        ),
        null,
    );
    assert.deepEqual(attempts, ['standard']);
    assert.equal(details.at(-1).code, 'timeout');
    assert.equal(details.at(-1).attempts, 1);
});

test('取消调用时取消对应 HTTP，不消费迟到的响应，也不影响并发调用', async () => {
    const worker = await bootWorker(`({ info }) => new Promise((resolve, reject) => {
        lx.request('https://fixture.invalid/' + info.musicInfo.songmid, {},
            (err, resp) => err ? reject(err) : resolve(resp.body.url));
    })`);
    worker.call('stop');
    worker.call('keep');
    await flush();
    const [stop, keep] = worker.requests();
    worker.cancel('stop');
    worker.respondTo(stop, 200, { url: 'https://fixture.invalid/stale' });
    worker.respondTo(keep, 200, { url: 'https://fixture.invalid/live' });
    await flush();
    assert.deepEqual(
        worker.messages.filter((m) => m.type === 'cancel_host_request'),
        [{ type: 'cancel_host_request', reqId: stop.reqId }],
    );
    assert.deepEqual(worker.replies('stop'), []);
    assert.equal(worker.replies('keep')[0].result.url, 'https://fixture.invalid/live');
});

test('Worker 宿主不回退 WebView fetch，销毁后取消原生请求且忽略迟到回复', async (t) => {
    const ipc = [];
    let worker;
    let resolveLate;
    const originalWorker = globalThis.Worker;
    const originalWindow = globalThis.window;
    t.after(() => {
        if (originalWorker) globalThis.Worker = originalWorker;
        else delete globalThis.Worker;
        if (originalWindow) globalThis.window = originalWindow;
        else delete globalThis.window;
    });
    globalThis.window = {
        __TAURI_INTERNALS__: {
            invoke(command, params) {
                ipc.push({ command, params });
                if (command === 'cancel_http_request') return Promise.resolve();
                if (params.url.endsWith('/fail')) return Promise.reject('tls');
                return new Promise((resolve) => {
                    resolveLate = resolve;
                });
            },
        },
    };
    globalThis.Worker = class {
        constructor() {
            worker = this;
        }
        sent = [];
        addEventListener(name, listener) {
            if (name === 'message') this.receive = (data) => listener({ data });
        }
        postMessage(data) {
            this.sent.push(data);
        }
        terminate() {
            this.stopped = true;
        }
    };
    const fallback = t.mock.method(globalThis, 'fetch', () => {
        throw new Error('意外使用 WebView fetch');
    });
    const { LxPluginHost } = createLoader()('infra/pluginManager/worker/lxPluginHost');
    const host = new LxPluginHost();
    t.after(() => host.terminate());
    const first = host.callMethod('测试', 'getMediaSource', [], 5000);
    const [{ id }] = worker.sent;
    worker.receive({
        type: 'host_request',
        id,
        reqId: 'req_1',
        payload: {
            url: 'https://fixture.invalid/fail',
            method: 'get',
            timeout: 4700,
        },
    });
    await flush();
    assert.deepEqual(worker.sent.at(-1), {
        type: 'host_response',
        reqId: 'req_1',
        error: { code: 'tls' },
    });
    assert.equal(ipc[0].params.options.method, 'GET');
    assert.equal(ipc[0].params.options.timeout, 4700);
    assert.equal(fallback.mock.callCount(), 0);

    worker.receive({
        type: 'host_request',
        id,
        reqId: 'req_2',
        payload: {
            url: 'https://fixture.invalid/slow',
            method: 'GET',
            timeout: 15_000,
        },
    });
    assert.ok(ipc[1].params.options.timeout > 0 && ipc[1].params.options.timeout <= 5000);

    const controller = new AbortController();
    const cancelled = host.callMethod('测试', 'search', [], 5000, controller.signal);
    const cancelId = worker.sent.at(-1).id;
    const lateFirst = resolveLate;
    worker.receive({
        type: 'host_request',
        id: cancelId,
        reqId: 'req_3',
        payload: { url: 'https://fixture.invalid/search', method: 'get' },
    });
    const lateCancelled = resolveLate;
    controller.abort();
    await assert.rejects(cancelled, { message: 'cancelled' });
    assert.deepEqual(worker.sent.at(-1), { type: 'cancel_call', id: cancelId });
    assert.deepEqual(
        ipc.filter(({ command }) => command === 'cancel_http_request'),
        [{ command: 'cancel_http_request', params: { requestId: ipc[2].params.requestId } }],
    );
    lateCancelled({ statusCode: 200, body: '{}' });
    await flush();
    assert.ok(!worker.sent.some((message) => message.reqId === 'req_3'));

    host.terminate();
    await assert.rejects(first, { message: 'worker-stopped' });
    assert.equal(worker.stopped, true);
    assert.deepEqual(ipc.at(-1), {
        command: 'cancel_http_request',
        params: { requestId: ipc[1].params.requestId },
    });
    lateFirst({ statusCode: 200, body: '{}' });
    await flush();
    assert.ok(!worker.sent.some((message) => message.reqId === 'req_2'));
});

test('Buffer 支持字节操作，脚本控制台只回传分类，更新说明只发送一次', async () => {
    const worker = await bootWorker(
        `() => {
        const b = Buffer.concat([Buffer.alloc(1, 97), Buffer.from('62', 'hex')]);
        const hex = globalThis.lx.utils.buffer.bufToString(b, 'hex');
        console.warn('HTTP 503，模拟敏感正文');
        return 'https://fixture.invalid/' + hex;
    }`,
        'tx',
        {
            beforeInit: `
        lx.send('updateAlert', { log: '版本说明', updateUrl: 'https://fixture.invalid/update.js' });
        lx.send('updateAlert', { log: '重复说明' });
    `,
        },
    );
    assert.equal(worker.delegate.srcUrl, 'https://fixture.invalid/update.js');
    assert.deepEqual(
        worker.messages.filter((m) => m.type === 'update_alert').map((m) => m.notice),
        [{ log: '版本说明', updateUrl: 'https://fixture.invalid/update.js' }],
    );
    worker.call('buf');
    await flush();
    assert.equal(worker.replies('buf')[0].result.url, 'https://fixture.invalid/6162');
    assert.deepEqual(
        worker.messages.find((m) => m.type === 'script_console'),
        {
            type: 'script_console',
            id: 'buf',
            level: 'warn',
            failure: { code: 'http-status', status: 503 },
        },
    );
    assert.doesNotMatch(JSON.stringify(worker.messages), /模拟敏感正文/);
});

test('跨平台换源使用匹配到的目标 ID，拒绝同名异歌和伴奏版本', async () => {
    const load = createLoader();
    const { findMatchingMusicOnPlugin } = load(
        'infra/tauriBridge/bridges/pluginManager/trackMatcher',
    );
    const { canReuseMusicId } = load('infra/pluginManager/common/mediaUtil');
    const original = { platform: '企鹅', lxSourceKey: 'tx' };
    const target = {
        hash: 'kg-hash',
        platform: '酷狗',
        lxSourceKey: 'kg',
        supportedMethod: ['search'],
    };
    const source = { id: 'qq-mid', platform: 'tx', title: '同名', artist: '甲乐队', duration: 200 };
    const invalid = [
        { id: 'wrong', title: '同名', artist: '乙乐队', duration: 200 },
        { id: 'karaoke', title: '同名（伴奏）', artist: '甲乐队', duration: 200 },
    ];
    assert.equal(canReuseMusicId(source.platform, target, original), false);
    assert.equal(
        canReuseMusicId(source.platform, { ...original, platform: 'QQ音乐' }, original),
        true,
    );
    assert.equal(
        await findMatchingMusicOnPlugin(source, target, 200, async () => ({ data: invalid })),
        null,
    );
    const match = await findMatchingMusicOnPlugin(source, target, 200, async (params) => {
        assert.deepEqual(params, {
            hash: 'kg-hash',
            method: 'search',
            args: ['同名 甲乐队', 1, 'music'],
            timeoutMs: 200,
        });
        return {
            data: [...invalid, { id: 'kg-id', title: '同名', artist: '甲乐队', duration: 201 }],
        };
    });
    assert.equal(match.id, 'kg-id');
    assert.equal(match.platform, target.platform);
});

test('跨平台近时长候选优先同专辑，缺少接近版本时仍保留原容差', async () => {
    const { findMatchingMusicOnPlugin } = createLoader()(
        'infra/tauriBridge/bridges/pluginManager/trackMatcher',
    );
    const source = {
        id: 'fixture',
        platform: 'tx',
        title: '同名',
        artist: '甲乐队',
        duration: 200,
        album: '原版',
    };
    const target = { hash: 'other', platform: 'kw', supportedMethod: ['search'] };
    const item = (id, duration, album) => ({ ...source, id, duration, album });
    const collect = (data) =>
        findMatchingMusicOnPlugin(source, target, 200, async () => ({ data }));
    const original = item('same-album', 204, '原版');
    const compilation = item('compilation', 200, '合辑');
    const wideMatch = item('wide', 215, '原版');
    assert.equal((await collect([compilation, wideMatch, original])).id, 'same-album');
    assert.equal((await collect([wideMatch, compilation])).id, 'compilation');
    assert.equal((await collect([wideMatch])).id, 'wide');
    assert.equal(await collect([item('unrelated-duration', 221, '原版')]), null);
});

test('同名重装关闭旧 Worker，自动更新写盘失败只关闭候选 Worker', async (t) => {
    const scripted = [];
    const files = new Map();
    let rejectWrite = false;
    const originalWindow = globalThis.window;
    const originalActive = globalThis.__anheActiveSourceHash;
    t.after(() => {
        if (originalWindow) globalThis.window = originalWindow;
        else delete globalThis.window;
        if (originalActive === undefined) delete globalThis.__anheActiveSourceHash;
        else globalThis.__anheActiveSourceHash = originalActive;
    });
    globalThis.window = {
        __TAURI_INTERNALS__: {
            async invoke(cmd, args) {
                if (cmd === 'global_context_get') return { appPath: { userData: '/test-only' } };
                if (cmd === 'fs_read_dir') return [];
                if (cmd === 'fs_read_file') return null;
                if (cmd === 'fs_mkdir') return;
                if (cmd === 'fs_write_file') {
                    if (rejectWrite && args.path.endsWith('.js')) throw new Error('模拟写盘失败');
                    files.set(args.path, args.content);
                    return;
                }
                if (cmd === 'fs_remove') {
                    files.delete(args.path);
                    return;
                }
                if (cmd === 'app_config_set') return;
                if (cmd === 'http_request') return { statusCode: 200, body: '2.0.0' };
                throw new Error('未预期的原生命令');
            },
        },
    };
    class FakeHost {
        constructor() {
            scripted.push(this);
        }
        async initialize(code) {
            return [
                {
                    platform: 'QQ',
                    lxSourceKey: 'tx',
                    supportedMethod: ['getMediaSource'],
                    version: code.split(' ')[0],
                    srcUrl: 'https://fixture.invalid/update.js',
                },
            ];
        }
        takeUpdateAlert() {}
        terminate() {
            this.terminated = true;
        }
    }
    const load = createLoader({
        '@infra/pluginManager/worker/lxPluginHost': { LxPluginHost: FakeHost },
        '@infra/pluginManager/common/lxSourceNameResolver': {
            resolveLxSourceName: () => '测试音源',
        },
        './pluginManager/localPlugin': {
            default: { platform: 'local' },
            __esModule: true,
            configureLocalPluginDeps() {},
        },
        './pluginManager/lyricAdapter': {},
    });
    load('infra/tauriBridge/bridges/pluginManagerBridge').registerTauriPluginManagerBridge();
    const bridge = window['@infra/plugin-manager'];
    assert.equal((await bridge.installPluginFromCode('1.0.0 old')).success, true);
    assert.equal((await bridge.installPluginFromCode('1.0.0 new')).success, true);
    assert.equal(scripted[0].terminated, true);
    assert.equal(scripted[1].terminated, undefined);
    assert.equal([...files.keys()].filter((p) => p.endsWith('.js')).length, 1);
    const [current] = (await bridge.getAllPlugins()).filter((p) => p.lxSourceKey === 'tx');
    rejectWrite = true;
    t.mock.method(console, 'error', () => {});
    assert.equal((await bridge.updatePlugin(current.hash)).success, false);
    assert.equal(scripted[2].terminated, true);
    assert.equal(scripted[1].terminated, undefined);
    assert.ok((await bridge.getAllPlugins()).some((p) => p.hash === current.hash));
});

test('酷狗热门歌单列表、详情和导入使用证书匹配的公开接口', async () => {
    const worker = await bootWorker('() => null', 'kg');
    const reply = (id) => worker.replies(id)[0];
    const track = {
        hash: 'abcdef1234567890abcdef1234567890',
        songname: '',
        album_name: ' ',
        filename: '测试歌手 - 测试歌名',
        albumname: '测试专辑',
    };
    const page = (info, total) => ({ status: 1, errcode: 0, data: { info, total } });
    const latest = (id, file) => {
        const request = worker.requests().at(-1);
        const url = new URL(request.payload.url);
        assert.equal(request.id, id);
        assert.equal(url.origin + url.pathname, `https://mobiles.kugou.com/api/v3/${file}`);
        return { request, query: url.searchParams };
    };

    worker.invoke('recommend', 'getRecommendSheetsByTag', [{ id: '' }, 1]);
    const { request: cards } = latest('recommend', 'search/special');
    worker.respondTo(cards, 200, page([{ specialid: 8540649, specialname: '测试歌单' }], 1));
    await flush();
    const [sheet] = reply('recommend').result.data;

    for (const [id, number, payload] of [
        ['first', 1, page(Array(30).fill(track), 31)],
        ['last', 2, page([track], '31')],
        ['error', 1, { status: 0, errcode: 1, data: { info: [], total: 0 } }],
        ['incomplete', 1, page([], 31)],
        ['empty', 1, page([], 0)],
    ]) {
        worker.invoke(id, 'getMusicSheetInfo', [sheet, number]);
        const { request, query } = latest(id, 'special/song');
        assert.deepEqual(
            [query.get('specialid'), query.get('page'), query.get('pagesize')],
            ['8540649', String(number), '30'],
        );
        worker.respondTo(request, 200, payload);
    }
    await flush();
    assert.equal(reply('first').result.isEnd, false);
    assert.equal(reply('last').result.isEnd, true);
    const [last] = reply('last').result.musicList;
    assert.deepEqual(
        [last.id, last.title, last.artist, last.album],
        [track.hash, '测试歌名', '测试歌手', '测试专辑'],
    );
    assert.deepEqual(reply('error').failure, { code: 'invalid-response' });
    assert.deepEqual(reply('incomplete').failure, { code: 'invalid-response' });
    assert.deepEqual(reply('empty').result.musicList, []);

    worker.invoke('import', 'importMusicSheet', ['8540649']);
    await flush();
    const { request, query } = latest('import', 'special/song');
    assert.equal(query.get('pagesize'), '200');
    worker.respondTo(request, 200, page([track], 1));
    await flush();
    assert.equal(reply('import').result[0].title, '测试歌名');
});

test('网易云按原始曲目 ID 顺序补齐歌单页，接口失败不再被当成空歌单或结尾', async () => {
    const worker = await bootWorker('() => null', 'wy');
    const sheet = { id: '18428485896', title: '测试歌单', platform: worker.delegate.platform };
    const playlist = {
        id: Number(sheet.id),
        trackCount: 32,
        trackIds: Array.from({ length: 32 }, (_, i) => ({ id: i + 1 })),
        tracks: [{ id: 1, name: '已有曲目' }],
    };
    const detail = async (id, page, fixture, status = 200) => {
        worker.invoke(id, 'getMusicSheetInfo', [sheet, page]);
        const request = worker.requests().at(-1);
        assert.match(request.payload.url, /\/api\/v6\/playlist\/detail\?/);
        worker.respondTo(request, 200, { code: 200, playlist });
        await flush();
        const songs = worker.requests().at(-1);
        assert.equal(songs.id, id, '补查歌曲的请求必须仍属于本次歌单调用');
        const url = new URL(songs.payload.url);
        assert.equal(url.pathname, '/api/song/detail/');
        const requested = JSON.parse(url.searchParams.get('ids'));
        assert.deepEqual(
            requested,
            page === 1 ? Array.from({ length: 29 }, (_, i) => i + 2) : [31, 32],
        );
        worker.respondTo(songs, status, { code: 200, songs: fixture(requested) });
        await flush();
        return worker.replies(id)[0];
    };

    const songs = (ids) => ids.toReversed().map((id) => ({ id, name: `曲目 ${id}` }));
    const first = await detail('first', 1, songs);
    assert.equal(first.type, 'call_success');
    assert.equal(first.result.isEnd, false);
    assert.equal(first.result.musicList.length, 30);
    assert.equal(first.result.musicList[0].title, '已有曲目');
    assert.equal(first.result.musicList[1].title, '曲目 2');

    const last = await detail('last', 2, songs);
    assert.deepEqual(
        last.result.musicList.map((song) => song.id),
        ['31', '32'],
    );
    assert.equal(last.result.isEnd, true);
    const partial = await detail('partial', 2, () => [{ id: 31, name: '缺少下一条' }]);
    assert.deepEqual(partial.failure, { code: 'invalid-response' });
    const unavailable = await detail('unavailable', 1, () => [], 503);
    assert.equal(unavailable.failure?.code, 'http-status');
    assert.equal(unavailable.failure?.status, 503);
});

test('酷我榜单与热门歌单走公开适配接口，wbd 响应可解密', async () => {
    const CryptoJS = require('crypto-js');
    const key = CryptoJS.enc.Hex.parse('7057273dc7fa29bf39442d72dd5e8ce4');
    const worker = await bootWorker('() => null');
    const requestMatching = (pattern) =>
        worker.requests().findLast((message) => pattern.test(message.payload.url));

    worker.invoke('kw-top', 'getTopLists', []);
    await flush();
    const topRequest = requestMatching(/^https:\/\/qukudata\.kuwo\.cn\/q\.k/);
    assert.ok(topRequest, '应请求酷我榜单目录');
    worker.respondTo(topRequest, 200, {
        child: [
            {
                source: '1',
                sourceid: '93',
                name: '酷我飙升榜',
                pic: 'http://img3.kwcdn.kuwo.cn/star/a.png',
                info: '每日更新',
            },
            { source: '27', sourceid: '999', name: '不应展示的专区' },
        ],
    });
    await flush();
    const [topReply] = worker.replies('kw-top');
    assert.equal(topReply.type, 'call_success');
    assert.equal(topReply.result[0].title, '酷我音乐');
    assert.deepEqual(
        topReply.result[0].data.map((item) => [item.id, item.title]),
        [['93', '酷我飙升榜']],
    );
    assert.equal(topReply.result[0].data[0].artwork, 'https://img3.kuwo.cn/star/a.png');

    worker.invoke('kw-detail', 'getTopListDetail', [
        { id: '93', title: '酷我飙升榜', platform: '测试', raw: { sourceid: '93' } },
        1,
    ]);
    await flush();
    const detailRequest = requestMatching(/^https:\/\/wbd\.kuwo\.cn\/api\/bd\/bang\/bang_info\?/);
    assert.ok(detailRequest, '应请求酷我加密榜单详情');
    assert.match(detailRequest.payload.url, /[?&]sign=[0-9A-F]{32}/);
    const payload = JSON.stringify({
        code: 200,
        data: {
            total: 1,
            name: '酷我飙升榜',
            pic: 'http://img3.kwcdn.kuwo.cn/star/a.png',
            musiclist: [
                {
                    id: 676158501,
                    name: '戏外独白',
                    artist: '小阿禾',
                    album: '戏外独白',
                    duration: 208,
                },
            ],
        },
    });
    const encrypted = CryptoJS.AES.encrypt(payload, key, {
        mode: CryptoJS.mode.ECB,
        padding: CryptoJS.pad.Pkcs7,
    }).toString();
    worker.respondTo(detailRequest, 200, encodeURIComponent(encrypted));
    await flush();
    const [detailReply] = worker.replies('kw-detail');
    assert.equal(detailReply.type, 'call_success');
    assert.deepEqual(
        detailReply.result.musicList.map((item) => [item.id, item.title, item.artist]),
        [['676158501', '戏外独白', '小阿禾']],
    );
    assert.equal(detailReply.result.isEnd, true);

    worker.invoke('kw-tags', 'getRecommendSheetTags', []);
    await flush();
    const tagRequest = requestMatching(/getTagList/);
    const hotTagRequest = requestMatching(/getRcmTagList/);
    assert.ok(tagRequest && hotTagRequest, '应同时请求酷我分类与热标签');
    worker.respondTo(tagRequest, 200, {
        code: 200,
        data: [
            {
                name: '流行',
                data: [
                    { id: '173', name: '轻音乐', digest: '10000' },
                    { id: '211', name: '经典老歌专区', digest: '43' },
                ],
            },
        ],
    });
    worker.respondTo(hotTagRequest, 200, {
        code: 200,
        data: [{ data: [{ id: '2189', name: '短视频', digest: '10000' }] }],
    });
    await flush();
    const [tagReply] = worker.replies('kw-tags');
    assert.equal(tagReply.type, 'call_success');
    assert.deepEqual(
        tagReply.result.pinned.map((item) => item.title),
        ['短视频'],
    );
    assert.deepEqual(
        tagReply.result.data[0].data.map((item) => item.title),
        ['轻音乐'],
    );

    worker.invoke('kw-sheets', 'getRecommendSheetsByTag', [
        { id: '173-10000', title: '轻音乐' },
        1,
    ]);
    await flush();
    const sheetRequest = requestMatching(/getTagPlayList/);
    assert.ok(sheetRequest, '应请求酷我标签歌单');
    worker.respondTo(sheetRequest, 200, {
        code: 200,
        data: {
            total: 100,
            data: [
                {
                    id: '3704399206',
                    name: '轻音乐歌单',
                    img: 'http://img1.kuwo.cn/b.jpg',
                    uname: '酷我',
                },
            ],
        },
    });
    await flush();
    const [sheetReply] = worker.replies('kw-sheets');
    assert.equal(sheetReply.type, 'call_success');
    assert.deepEqual(
        sheetReply.result.data.map((item) => [item.id, item.title]),
        [['3704399206', '轻音乐歌单']],
    );
});

test('酷我热门歌单详情跳过空的旧字段，保留歌曲信息和取流 ID', async () => {
    const worker = await bootWorker('() => null');
    worker.invoke('kw-sheet-detail', 'getMusicSheetInfo', [
        { id: '3704399205', title: '车载劲爆DJ', platform: worker.delegate.platform },
        1,
    ]);
    await flush();
    const [request] = worker.requests();
    const url = new URL(request.payload.url);
    assert.equal(url.origin + url.pathname, 'https://nplserver.kuwo.cn/pl.svc');
    assert.equal(url.searchParams.get('pid'), '3704399205');
    worker.respondTo(request, 200, {
        result: 'ok',
        total: 2,
        musiclist: [
            {
                id: '282270399',
                FSONGNAME: '',
                FARTIST: '闻人听書_',
                FALBUM: '',
                name: '一笑江湖 (DJ弹鼓版)',
                artist: '闻人听書_',
                album: '一笑江湖（DJ弹鼓版）',
                duration: '166',
            },
            {
                MUSICRID: 'MUSIC_12345',
                SONGNAME: '<em>旧格式歌名</em>',
                ARTIST: '  ',
                artist: '旧格式歌手',
                ALBUM: '旧格式专辑',
                DURATION: 200,
            },
        ],
    });
    await flush();

    const [reply] = worker.replies('kw-sheet-detail');
    assert.equal(reply.type, 'call_success');
    assert.equal(reply.result.isEnd, true);
    assert.deepEqual(
        reply.result.musicList.map(({ id, songmid, title, artist, album, duration }) => [
            id,
            songmid,
            title,
            artist,
            album,
            duration,
        ]),
        [
            [
                '282270399',
                '282270399',
                '一笑江湖 (DJ弹鼓版)',
                '闻人听書_',
                '一笑江湖（DJ弹鼓版）',
                166,
            ],
            ['12345', '12345', '旧格式歌名', '旧格式歌手', '旧格式专辑', 200],
        ],
    );
});
