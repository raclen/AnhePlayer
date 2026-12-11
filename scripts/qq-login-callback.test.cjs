// 直接执行真实注入脚本，只验证消息协议；不创建 UI、不访问浏览器或真实账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const callbackPath = path.resolve(__dirname, '../src-tauri/src/commands/qq_login_callback.js');
const callback = new vm.Script(fs.readFileSync(callbackPath, 'utf8'), {
    filename: callbackPath,
});
const graphOrigin = 'https://graph.qq.com';
const frameSelector = 'iframe[src^="https://graph.qq.com/connect/?"]';
const profileUrl = 'https://y.qq.com/n/ryqq_v2/profile/';
const verifyingTitle = 'QQ 音乐 · 正在验证登录';

function protocol({
    url = profileUrl,
    child = false,
    frameUrls = [`${graphOrigin}/connect/?appid=probe`],
} = {}) {
    const listeners = [];
    const posts = [];
    const titleWrites = [];
    const forbiddenReads = [];
    const location = new URL(url);
    let title = '原始标题';

    const makeFrame = (src) => {
        const contentWindow = {
            postMessage(message, targetOrigin) {
                // VM 对象属于另一 realm，复制后只比较协议字段，不依赖原型。
                posts.push({
                    source: contentWindow,
                    message: structuredClone(message),
                    targetOrigin,
                });
            },
        };
        return { src, contentWindow };
    };
    const frames = frameUrls.map(makeFrame);
    const document = {
        get title() {
            return title;
        },
        set title(value) {
            title = value;
            titleWrites.push(value);
        },
        querySelectorAll(selector) {
            assert.equal(selector, frameSelector);
            return frames.filter((frame) => frame.src.startsWith(`${graphOrigin}/connect/?`));
        },
    };
    const window = {
        location,
        document,
        addEventListener(name, listener) {
            assert.equal(name, 'message');
            listeners.push(listener);
        },
    };
    window.self = window;
    window.top = child ? {} : window;

    const forbid = (object, name) => {
        Object.defineProperty(object, name, {
            get() {
                forbiddenReads.push(name);
                throw new Error(`消息协议不应读取 ${name}`);
            },
        });
    };
    forbid(document, 'cookie');
    forbid(window, '__TAURI__');
    forbid(window, '__TAURI_INTERNALS__');

    callback.runInNewContext({ window, document, location }, { timeout: 1000 });

    const message = (event) => {
        const data = { event };
        // 即使真实脚本捕获异常，读取 payload 的尝试也会让测试失败。
        forbid(data, 'payload');
        return data;
    };
    const send = (data, { origin = graphOrigin, source = frames[0]?.contentWindow } = {}) => {
        for (const listener of listeners) listener({ origin, source, data });
    };
    const untouched = () => {
        assert.deepEqual(posts, []);
        assert.deepEqual(titleWrites, []);
        assert.equal(document.title, '原始标题');
        assert.deepEqual(forbiddenReads, []);
        assert.equal(location.href, new URL(url).href);
    };
    return {
        listeners,
        posts,
        titleWrites,
        forbiddenReads,
        document,
        frames,
        makeFrame,
        message,
        send,
        untouched,
    };
}

for (const url of [profileUrl, profileUrl.slice(0, -1)]) {
    test(`QQ 回调只在顶层官方个人页注册消息监听：${new URL(url).pathname}`, () => {
        const probe = protocol({ url });
        assert.equal(probe.listeners.length, 1);
        probe.untouched();
    });
}

test('QQ app:page_loaded 只向匹配的当前 Connect frame 回复固定 self 配置', () => {
    const probe = protocol({
        frameUrls: [
            `${graphOrigin}/connect/?appid=first-probe`,
            `${graphOrigin}/connect/?appid=second-probe`,
        ],
    });
    const source = probe.frames[1].contentWindow;
    probe.send(probe.message('app:page_loaded'), { source });

    assert.deepEqual(probe.posts, [
        {
            source,
            message: { event: 'config:change', payload: { redirect_type: 'self' } },
            targetOrigin: graphOrigin,
        },
    ]);
    assert.deepEqual(probe.titleWrites, []);
    assert.deepEqual(probe.forbiddenReads, []);
    assert.equal(probe.document.title, '原始标题');
});

test('QQ login:success 只设置无秘密的固定验证标题，不回复或读取授权 payload', () => {
    const probe = protocol();
    probe.send(probe.message('login:success'));

    assert.deepEqual(probe.posts, []);
    assert.deepEqual(probe.titleWrites, [verifyingTitle]);
    assert.equal(probe.document.title, verifyingTitle);
    assert.deepEqual(probe.forbiddenReads, []);
});

test('QQ 回调不在异域、非 HTTPS、错误端口或错误个人页路径注册', () => {
    for (const url of [
        'https://y.qq.com.evil.test/n/ryqq_v2/profile/',
        'https://graph.qq.com/n/ryqq_v2/profile/',
        'http://y.qq.com/n/ryqq_v2/profile/',
        'https://y.qq.com:8443/n/ryqq_v2/profile/',
        'https://y.qq.com/n/ryqq_v2/profile/child',
        'https://y.qq.com/n/ryqq_v2/profile-other/',
        'https://y.qq.com/n/ryqq/profile/',
    ]) {
        const probe = protocol({ url });
        assert.equal(probe.listeners.length, 0, url);
        probe.send(probe.message('app:page_loaded'));
        probe.send(probe.message('login:success'));
        probe.untouched();
    }
});

test('QQ 官方个人页作为子页面时不注册或响应消息', () => {
    const probe = protocol({ child: true });
    assert.equal(probe.listeners.length, 0);
    probe.send(probe.message('app:page_loaded'));
    probe.send(probe.message('login:success'));
    probe.untouched();
});

test('QQ 回调拒绝非精确 graph origin，即使 source 是当前 Connect frame', () => {
    const probe = protocol();
    for (const origin of [
        'https://graph.qq.com.evil.test',
        'http://graph.qq.com',
        'https://graph.qq.com:8443',
        'https://graph.qq.com/',
        'https://y.qq.com',
        'null',
    ]) {
        probe.send(probe.message('app:page_loaded'), { origin });
        probe.send(probe.message('login:success'), { origin });
    }
    probe.untouched();
});

test('QQ 回调拒绝未知、空或 src 不匹配 Connect 路径的 source', () => {
    const probe = protocol({ frameUrls: [`${graphOrigin}/connect/other?appid=probe`] });
    for (const source of [
        probe.frames[0].contentWindow,
        probe.makeFrame(`${graphOrigin}/connect/?`).contentWindow,
        null,
    ]) {
        probe.send(probe.message('app:page_loaded'), { source });
        probe.send(probe.message('login:success'), { source });
    }
    probe.untouched();
});

test('QQ 回调按当前 frame 查验 source，忽略已经被替换的陈旧窗口', () => {
    const probe = protocol();
    const source = probe.frames[0].contentWindow;
    probe.frames.splice(0, 1, probe.makeFrame(`${graphOrigin}/connect/?appid=replacement-probe`));
    probe.send(probe.message('app:page_loaded'), { source });
    probe.send(probe.message('login:success'), { source });
    probe.untouched();
});

test('QQ 回调忽略其它事件和无效消息，不读取 payload 或改变状态', () => {
    const probe = protocol();
    for (const data of [
        probe.message('app:page_ready'),
        probe.message('unknown'),
        null,
        undefined,
        {},
        [],
        '{',
    ]) {
        assert.doesNotThrow(() => probe.send(data));
    }
    probe.untouched();
});
