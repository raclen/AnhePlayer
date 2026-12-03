// 验证真实 Worker 模块的消息协议；用内存数据模拟 HTTP，不启动应用或修改曲库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const ts = require('typescript');

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function bootWorker(handler) {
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
            lx.send('inited', { sources: { kw: { name: '测试', type: 'music', actions: ['musicUrl'] } } });`,
    });
    await flush();
    const init = messages.find((message) => message.id === 'init');
    assert.equal(init.type, 'init_success');
    return {
        call(id) {
            send({
                type: 'call_method',
                id,
                method: 'getMediaSource',
                platform: init.delegates[0].platform,
                args: [{ id, title: '测试', platform: '测试' }, 'low'],
            });
        },
        respond(id, status, data, error = null) {
            const req = messages.findLast(
                (message) => message.payload?.url === `https://fixture.invalid/${id}`,
            );
            assert.ok(req, `找不到 ${id} 对应的 HTTP 请求`);
            send({
                type: 'host_response',
                reqId: req.reqId,
                result: error ? null : { status, headers: {}, data },
                error,
            });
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
