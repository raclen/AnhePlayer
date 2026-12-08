// 验证真实 Worker 模块的消息协议；用内存数据模拟 HTTP，不启动应用或修改曲库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const ts = require('typescript');

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function bootWorker(handler, source = 'kw') {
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
    const modulePath = require.resolve('../src/infra/pluginManager/worker/lxWorker.ts');
    delete require.cache[modulePath];
    const oldLoader = require.extensions['.ts'];
    require.extensions['.ts'] = (module, filename) => {
        const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
            },
        });
        module._compile(outputText, filename);
    };
    try {
        // Worker 与 core 在测试里一起重载，避免不同用例共享旧的 self 或 HTTP 等待表。
        delete require.cache[require.resolve('../src/infra/pluginManager/worker/lxSandboxCore.ts')];
        require(modulePath);
    } finally {
        if (oldLoader) require.extensions['.ts'] = oldLoader;
        else delete require.extensions['.ts'];
        delete globalThis.self;
    }
    const send = (data) => onMessage({ data });
    send({
        type: 'init_plugin',
        id: 'init',
        code: `globalThis.lx.on('request', ${handler});
            lx.send('inited', { sources: { ${source}: { name: '测试', type: 'music', actions: ['musicUrl'] } } });`,
    });
    await flush();
    const init = messages.find((message) => message.id === 'init');
    assert.equal(init.type, 'init_success');
    const invoke = (id, method, args) =>
        send({ type: 'call_method', id, method, platform: init.delegates[0].platform, args });
    const respondTo = (req, status, data, error = null) =>
        send({
            type: 'host_response',
            reqId: req.reqId,
            result: error ? null : { status, headers: {}, data },
            error,
        });
    return {
        invoke,
        respondTo,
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
            return messages.filter((message) => message.id === id);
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
        { type: 'call_error', id: 'bad', error: '洛雪音源回调失败' },
    ]);
    assert.equal(worker.replies('parallel')[0].result.url, 'https://fixture.invalid/ok');
    assert.equal(worker.replies('text')[0].result.url, 'https://fixture.invalid/from-text');
    assert.equal(worker.replies('network')[0].error, '脚本处理网络错误');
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
            { type: 'call_error', id, error: '洛雪音源回调失败' },
        ]);
    }
});

test('网易云自定义音源把歌曲 ID 和音质传给脚本，不走内置官方外链', async () => {
    const worker = await bootWorker(`({ source, action, info }) => new Promise((resolve, reject) => {
        if (source !== 'wy' || action !== 'musicUrl') return reject(new Error('意外的取流请求'));
        lx.request('https://fixture.invalid/resolve', {
            method: 'POST',
            body: { id: info.musicInfo.songmid, quality: info.type },
        }, (error, response) => error ? reject(error) : resolve(response.body.url));
    })`, 'wy');
    worker.invoke('play', 'getMediaSource', [{ id: '123', platform: '测试' }, 'standard']);
    await flush();
    const [request] = worker.requests();
    assert.ok(request, '应调用脚本的解析接口');
    assert.equal(request.payload.url, 'https://fixture.invalid/resolve');
    assert.equal(request.payload.method, 'POST');
    assert.deepEqual(request.payload.body, { id: '123', quality: '320k' });
    worker.respondTo(request, 200, { url: 'https://fixture.invalid/audio.mp3' });
    await flush();
    assert.deepEqual(worker.replies('play'), [{
        type: 'call_success', id: 'play', result: { url: 'https://fixture.invalid/audio.mp3', quality: 'standard' },
    }]);
});

test('网易云自定义音源无结果或失败时，不把官方外链当成成功结果', async () => {
    const worker = await bootWorker(`({ info }) => {
        if (info.musicInfo.songmid === '123') return null;
        throw new Error('音源解析失败');
    }`, 'wy');
    worker.invoke('empty', 'getMediaSource', [{ id: '123', platform: '测试' }, 'low']);
    worker.invoke('error', 'getMediaSource', [{ id: '456', platform: '测试' }, 'low']);
    await flush();
    assert.deepEqual(worker.replies('empty'), [{ type: 'call_success', id: 'empty', result: null }]);
    assert.deepEqual(worker.replies('error'), [{ type: 'call_error', id: 'error', error: '音源解析失败' }]);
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
    worker.respondTo(worker.requests().at(-1), 0, null, 'Host request timed out');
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
