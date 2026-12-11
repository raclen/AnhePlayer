const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const src = resolve(__dirname, '../src');

function loadModule(path, stubs = {}, loaded = new Map()) {
    if (loaded.has(path)) return loaded.get(path).exports;
    const module = { exports: {} };
    loaded.set(path, module);
    const compiled = ts.transpileModule(readFileSync(path, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const importModule = (name) => {
        if (Object.hasOwn(stubs, name)) return stubs[name];
        if (/^@(common|infra|renderer)\//.test(name)) {
            return loadModule(resolve(src, `${name.slice(1)}.ts`), stubs, loaded);
        }
        if (name.startsWith('.')) {
            return loadModule(resolve(dirname(path), `${name}.ts`), stubs, loaded);
        }
        if (['jotai/vanilla', 'jotai/react', 'nanoid', 'react'].includes(name))
            return require(name);
        throw new Error(`Unexpected import: ${name}`);
    };
    runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, {
        filename: path,
    })(module, module.exports, importModule);
    return module.exports;
}

const load = (file, stubs, loaded) => loadModule(resolve(src, `${file}.ts`), stubs, loaded);
const { isRadioStation, normalizeRadioMode, snapshotRadioStation } = load('common/radioBrowser');
const { default: defaultAppConfig } = load('infra/appConfig/common/defaultAppConfig');
const {
    DOMESTIC_RADIO_CATEGORIES,
    DOMESTIC_RADIO_SEED,
    filterDomesticStations,
    getDomesticDirectoryCategoryId,
    getDomesticPresetStreams,
    getDomesticProgramChannelId,
    getDomesticSeedStations,
    mergeDomesticStations,
    parseDomesticDirectory,
    parseDomesticStreams,
    usesDomesticOnlineDirectory,
} = load('infra/radio/domesticCatalog');
const { createForwardedHlsLoader, createQingtingHlsLoader } = load('infra/radio/hlsForwarder');
const { RadioPlaybackError, tryRadioLines } = load('infra/radio/playbackAttempts');
const { normalizeRadioBrowserMirror, raceRadioBrowserMirrors } = load('infra/radioBrowser/mirrors');

function radioStorageFixture(values = {}, overrides = {}) {
    return {
        '@renderer/common/kvStore': {
            asyncKV: {
                get: async (key) => structuredClone(values[key]),
                set: async (key, value) => {
                    values[key] = structuredClone(value);
                },
                setMany: async (entries, remove = []) => {
                    Object.assign(values, structuredClone(Object.fromEntries(entries)));
                    for (const key of remove) delete values[key];
                },
                ...overrides,
            },
        },
        '@infra/logger/renderer': { default: { warn() {} } },
    };
}

function radioStationPair() {
    const domestic = DOMESTIC_RADIO_SEED.find(({ id }) => id === 'wyfm:7');
    const global = {
        ...domestic,
        platform: 'radio-browser',
        id: '720badae-9797-449a-95a7-22b06d480001',
        radioBrowser: { ...domestic.radioBrowser, country: 'China', countryCode: 'CN' },
    };
    return { domestic, global };
}

function musicSheetFixture(sheets, beforeReplace) {
    let data = { sheets: [], relations: [], items: {}, starred: [] };
    for (const [sheetId, entries] of Object.entries(sheets)) {
        data.sheets.push({ id: sheetId, title: sheetId, type: 'user' });
        for (const [sortOrder, item] of entries.entries()) {
            data.relations.push({ sheetId, platform: item.platform, musicId: item.id, sortOrder });
            data.items[`${item.platform}\0${item.id}`] = { ...item, raw: JSON.stringify(item) };
        }
    }
    const stubs = {
        './jsonFile': {
            JsonFileStore: class {
                load = async () => data;
                get = () => data;
                isLoaded = () => true;
                scheduleSave() {}
                async replaceData(next) {
                    await beforeReplace?.();
                    data = next;
                }
            },
        },
        './tauriFs': { getUserDataFile: (path) => path },
    };
    return {
        get data() {
            return data;
        },
        stubs,
    };
}

test('未保存电台偏好时默认全球电台、中国、中文和不限码率', () => {
    assert.equal(defaultAppConfig['radio.mode'], 'international');
    assert.equal(defaultAppConfig['radio.internationalCountryCode'], 'CN');
    assert.equal(defaultAppConfig['radio.internationalLanguage'], 'chinese');
    assert.equal(defaultAppConfig['radio.bitrate'], 'all');
    assert.equal(normalizeRadioMode(undefined), defaultAppConfig['radio.mode']);
    assert.equal(normalizeRadioMode('domestic'), 'domestic');
    assert.equal(normalizeRadioMode('international'), 'international');
});

test('国内精选的内置网络台可离线浏览并按来源 ID 直接生成线路', () => {
    assert.ok(DOMESTIC_RADIO_SEED.every(isRadioStation));
    const network = filterDomesticStations(DOMESTIC_RADIO_SEED, '网络台');
    assert.equal(network.length, 20);
    assert.deepEqual(
        network.slice(0, 4).map(({ id }) => id),
        ['qtfm:20500149', 'qtfm:4804', 'qtfm:4915', 'qtfm:15318569'],
    );
    assert.equal(usesDomesticOnlineDirectory('网络台'), false);
    assert.equal(usesDomesticOnlineDirectory('央广'), false);
    assert.equal(usesDomesticOnlineDirectory('上海'), true);
    assert.equal(filterDomesticStations(network, '网络台', 'asiafm亚洲粤语').length, 1);
    assert.equal(getDomesticPresetStreams('qtfm:4804').length, 3);
    assert.deepEqual(getDomesticPresetStreams('qtfm:20500215')[0], {
        url: 'https://ls-open.qingting.fm/live/20500215/64k.m3u8',
        isHls: true,
    });
    assert.equal(getDomesticPresetStreams('cn:cnr-music')[0].isHls, true);
    assert.deepEqual(getDomesticPresetStreams('qtfm:../../index'), []);
});

test('国内目录使用移动端的分类顺序与来源 ID，方言和双语不误用全量目录', () => {
    assert.deepEqual(
        Object.values(DOMESTIC_RADIO_CATEGORIES),
        [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, -1, 2],
    );
    assert.equal(getDomesticDirectoryCategoryId('all'), 0);
    assert.equal(getDomesticDirectoryCategoryId('traffic'), 3);
    assert.equal(getDomesticDirectoryCategoryId('news'), 2);
    assert.equal(usesDomesticOnlineDirectory('广东', 'dialect'), false);
    assert.equal(usesDomesticOnlineDirectory('', 'bilingual'), false);
    assert.equal(usesDomesticOnlineDirectory('广东', 'traffic'), true);
    assert.equal(usesDomesticOnlineDirectory('网络台', 'music'), false);
    assert.equal(getDomesticDirectoryCategoryId('network'), undefined);
    assert.equal(usesDomesticOnlineDirectory('广东', 'network'), false);
    assert.equal(getDomesticSeedStations('network').length, 20);
    assert.deepEqual(
        getDomesticSeedStations('network')
            .slice(0, 2)
            .map(({ id }) => id),
        ['qtfm:20500149', 'qtfm:4804'],
    );
    assert.deepEqual(getDomesticSeedStations('bilingual'), []);
    assert.deepEqual(
        getDomesticSeedStations('dialect').map(({ id }) => id),
        ['cn:gd-pearl'],
    );
    assert.deepEqual(
        getDomesticSeedStations('economy').map(({ id }) => id),
        ['cn:cnr-economy', 'cn:gd-pearl', 'qtfm:20500170'],
    );
    assert.deepEqual(
        filterDomesticStations(getDomesticSeedStations('general'), '网络台').map(({ id }) => id),
        ['qtfm:20500172', 'qtfm:20500169', 'qtfm:5022379'],
    );
});

test('国内分类使用上游分类参数并完整翻页，不按台名猜分类或混入其他内置台', async () => {
    const calls = [];
    const controller = new AbortController();
    const { loadDomesticDirectory } = load('infra/radio/domestic', {
        './request': {
            async requestRadioJson(url, { signal }) {
                assert.equal(signal, controller.signal);
                const params = new URL(url).searchParams;
                calls.push([params.get('categoryId'), params.get('lastId'), params.get('score')]);
                const first = calls.length === 1;
                return {
                    data: {
                        code: 200,
                        data: {
                            hasMore: first,
                            list: first
                                ? [
                                      {
                                          id: 31,
                                          name: '示例之声',
                                          regionName: '广东',
                                          source: 'QT',
                                          score: 81,
                                      },
                                  ]
                                : [
                                      {
                                          id: 32,
                                          name: '示例之声二台',
                                          regionName: '北京',
                                          source: 'QT',
                                      },
                                  ],
                        },
                    },
                };
            },
        },
    });
    assert.deepEqual(await loadDomesticDirectory('bilingual', controller.signal), []);
    assert.equal(calls.length, 0);
    const stations = await loadDomesticDirectory('traffic', controller.signal);
    assert.deepEqual(calls, [
        ['3', '0', '-1'],
        ['3', '31', '81'],
    ]);
    assert.deepEqual(
        stations.map(({ id }) => id),
        ['wyfm:31', 'wyfm:32'],
    );
});

test('同名中国电台仍按各自来源 ID 解析直播，不跨目录换台', async () => {
    const domestic = DOMESTIC_RADIO_SEED.find(({ id }) => id === 'wyfm:7');
    const global = {
        ...domestic,
        platform: 'radio-browser',
        id: '00000000-0000-0000-0000-000000000001',
        radioBrowser: { ...domestic.radioBrowser, country: 'China', countryCode: 'CN' },
    };
    const globalStream = { url: 'https://example.invalid/global.mp3', isHls: false };
    let browserCalls = 0;

    const { resolveStationStreams } = load('infra/radio/streams', {
        './request': {
            async requestRadioJson(url) {
                const request = new URL(url);
                assert.equal(request.hostname, 'music.163.com');
                assert.equal(request.pathname, '/api/voice/broadcast/channel/currentinfo');
                assert.equal(request.searchParams.get('channelId'), '7');
                return {
                    data: {
                        code: 200,
                        data: { id: 7, playUrl: 'https://lhttp.qtfm.cn/live/274/64k.mp3' },
                    },
                };
            },
        },
        '@infra/radioBrowser/renderer': {
            resolveRadioStreams(id) {
                assert.equal(id, global.id);
                browserCalls++;
                return [globalStream];
            },
        },
    });
    assert.deepEqual(await resolveStationStreams(domestic), [
        { url: 'https://lhttp.qtfm.cn/live/274/64k.mp3', isHls: false },
    ]);
    assert.equal(browserCalls, 0);
    assert.deepEqual(await resolveStationStreams(global), [globalStream]);
});

test('国内精选全国目录按地区和名称去重展示', async () => {
    const { loadDomesticDirectory } = load('infra/radio/domestic', {
        './request': {
            async requestRadioJson(url) {
                assert.equal(new URL(url).searchParams.get('categoryId'), '0');
                return {
                    data: {
                        code: 200,
                        data: {
                            hasMore: false,
                            list: [91, 92].map((id) => ({
                                id,
                                name: '示例音乐台',
                                regionName: '广东',
                                source: 'QT',
                            })),
                        },
                    },
                };
            },
        },
    });
    const stations = await loadDomesticDirectory('all', new AbortController().signal);
    assert.equal(stations.filter(({ title }) => title === '示例音乐台').length, 1);
});

test('国内目录按原始末条推进，丢弃非广播、无效及非内置网络台，不写入上游资源', () => {
    const result = parseDomesticDirectory({
        code: 200,
        data: {
            hasMore: true,
            list: [
                {
                    id: 619,
                    name: '示例广播',
                    source: 'QT',
                    coverUrl: 'https://example.invalid/cover',
                },
                { id: 42, name: '内置外网络台', source: 'QT', regionName: '网络台' },
                { id: 7, name: '上海动感101', regionName: '上海', source: 'QT' },
                { id: '900719925474099377', name: '其他条目', source: 'OTHER', score: 937 },
            ],
        },
    });
    assert.deepEqual(result.next, ['900719925474099377', 937]);
    assert.deepEqual(
        result.stations.map(({ id }) => id),
        ['wyfm:619', 'wyfm:7'],
    );
    assert.equal(result.stations[0].radioBrowser.country, '内蒙古');
    assert.equal(
        mergeDomesticStations(result.stations).filter(({ id }) => id === 'wyfm:7').length,
        1,
    );
    assert.equal(JSON.stringify(result.stations).includes('https:'), false);
    assert.throws(() => parseDomesticDirectory({ code: 200, data: { hasMore: true, list: [] } }));
    assert.throws(() => parseDomesticDirectory({ code: 503, data: { hasMore: false, list: [] } }));
});

test('网易解析只接受请求对应频道的 HTTPS 播放域；快照不携带播放参数', () => {
    const envelope = (playUrl) => ({ code: 200, data: { id: 7, playUrl } });
    const [{ url }] = parseDomesticStreams(
        envelope('https://lhttp.qtfm.cn/live/274/64k.mp3?example=ephemeral'),
        '7',
    );
    assert.equal(new URL(url).hostname, 'lhttp.qtfm.cn');
    for (const address of [
        'http://lhttp.qtfm.cn/live.mp3',
        'https://lhttp.qtfm.cn.example.invalid/',
        'https://lhttp.qtfm.cn:8443/',
        'https://user@lhttp.qtfm.cn/',
    ]) {
        assert.throws(() => parseDomesticStreams(envelope(address), '7'));
    }
    assert.throws(() => parseDomesticStreams(envelope(url), '8'));
    const station = DOMESTIC_RADIO_SEED[0];
    const snapshot = snapshotRadioStation({
        ...station,
        url,
        radioBrowser: { ...station.radioBrowser, url },
    });
    assert.equal(isRadioStation(snapshot), true);
    assert.equal(JSON.stringify(snapshot).includes('ephemeral'), false);
});

test('线路和节目单只使用接口确认的蜻蜓频道，备用不带签名参数', () => {
    const playUrl = 'https://ls-open.qingting.fm/live/1303/64k.m3u8?example=ephemeral';
    const envelope = (thirdChannelId, url = playUrl) => ({
        code: 200,
        data: { id: 7, thirdChannelId, playUrl: url },
    });
    assert.deepEqual(parseDomesticStreams(envelope('1303'), '7'), [
        { url: playUrl, isHls: true, qingtingChannelId: '1303' },
        { url: 'https://lhttp.qtfm.cn/live/1303/64k.mp3', isHls: false, qingtingChannelId: '1303' },
        {
            url: 'https://lhttp.qingting.fm/live/1303/64k.mp3',
            isHls: false,
            qingtingChannelId: '1303',
        },
    ]);
    assert.deepEqual(
        parseDomesticStreams(
            envelope(1303, 'https://lhttp.qtfm.cn/live/1303/64k.mp3?sig=example'),
            '7',
        ).map((line) => new URL(line.url).hostname),
        ['ls-open.qingting.fm', 'lhttp.qtfm.cn', 'lhttp.qingting.fm'],
    );
    for (const id of ['130', '../1303', null, '0']) {
        const streams = parseDomesticStreams(envelope(id), '7');
        assert.deepEqual(streams, [{ url: playUrl, isHls: true }]);
        assert.equal(getDomesticProgramChannelId('wyfm:7', streams[0]), undefined);
    }
    assert.equal(
        getDomesticProgramChannelId('wyfm:7', parseDomesticStreams(envelope(1303), '7')[0]),
        '1303',
    );
});

test('国内节目按稳定频道 ID 匹配，不从其他来源的备用 URL 猜节目单', () => {
    const [huaiJi] = getDomesticPresetStreams('qtfm:4804');
    assert.equal(getDomesticProgramChannelId('qtfm:4804', huaiJi), '4804');
    const [gdMusic] = getDomesticPresetStreams('cn:gd-music');
    assert.equal(getDomesticProgramChannelId('cn:gd-music', gdMusic), '1260');
    const [, cnrBackup] = getDomesticPresetStreams('cn:cnr-news');
    assert.equal(getDomesticProgramChannelId('cn:cnr-news', cnrBackup), undefined);
    assert.equal(getDomesticProgramChannelId('qtfm:../4804', huaiJi), undefined);
});

test('HLS 转发保留相对地址的源站基址，下级资源也执行域名白名单', () => {
    const requested = [];
    const errors = [];
    const seen = [];
    class DefaultLoader {
        stats = {};
        constructor(config) {
            this.config = config;
        }
        load(context, config, callbacks) {
            this.config.xhrSetup({ open: (_method, url) => requested.push(url) });
            callbacks.onSuccess(
                { url: requested.at(-1), data: 'media' },
                this.stats,
                context,
                null,
            );
        }
    }
    const ProxyLoader = createQingtingHlsLoader(
        DefaultLoader,
        (url) => `http://127.0.0.1:9000/?${new URLSearchParams({ url, publicOnly: '1' })}`,
    );
    const callbacks = {
        onSuccess: (response, _stats, context) => seen.push([response.url, context]),
        onError: (error) => errors.push(error.code),
    };
    const manifest = new ProxyLoader({});
    const context = { url: 'https://ls-open.qingting.fm/live/1303/index.m3u8?sig=example' };
    manifest.load(context, {}, callbacks);
    assert.deepEqual(seen[0], [context.url, context]);
    const relative = new URL('./child/first.ts', seen[0][0]).href;
    const targets = [relative, 'https://ls-hw-ot.qtfm.cn/live/1303/seg.ts'];
    for (const url of targets) new ProxyLoader({}).load({ url }, {}, callbacks);
    for (const url of [
        'http://ls-open.qingting.fm/live/1303/seg.ts',
        'http://127.0.0.1/seg.ts',
        'https://ls-open.qingting.fm.example.invalid/seg.ts',
    ]) {
        new ProxyLoader({}).load({ url }, {}, callbacks);
    }
    assert.deepEqual(
        requested.map((url) => new URL(url).searchParams.get('url')),
        [context.url, ...targets],
    );
    assert.ok(requested.every((url) => new URL(url).searchParams.get('publicOnly') === '1'));
    assert.deepEqual(errors, [0, 0, 0]);
});

test('国际 HLS 使用通用转发 loader，清单与分片都经过 publicOnly 入口', () => {
    const requested = [];
    class DefaultLoader {
        stats = {};
        constructor(config) {
            this.config = config;
        }
        load(context, _config, callbacks) {
            this.config.xhrSetup({ open: (_method, url) => requested.push(url) });
            callbacks.onSuccess({ url: requested.at(-1), data: 'media' }, this.stats, context);
        }
    }
    const ProxyLoader = createForwardedHlsLoader(
        DefaultLoader,
        (url) => `http://127.0.0.1:9000/?${new URLSearchParams({ url, publicOnly: '1' })}`,
    );
    new ProxyLoader({}).load(
        { url: 'https://radio.example.org/live/index.m3u8' },
        {},
        { onSuccess() {}, onError() {} },
    );
    assert.equal(
        new URL(requested[0]).searchParams.get('url'),
        'https://radio.example.org/live/index.m3u8',
    );
    assert.equal(new URL(requested[0]).searchParams.get('publicOnly'), '1');
});

test('只有显式启用的全球渐进直播生成受控跳转参数，国内仍可使用 ICY', async () => {
    const { CONTEXT_BRIDGE_KEY } = load('infra/requestForwarder/common/constant');
    const previousWindow = globalThis.window;
    globalThis.window = {
        [CONTEXT_BRIDGE_KEY]: { getPort: async () => 9000, onPortChanged() {} },
    };
    let forwarder;
    try {
        forwarder = load('infra/requestForwarder/renderer').default;
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }
    await forwarder.setup();
    const source = 'http://radio.example.org/live.aac';
    const icyToken = 'a'.repeat(24);

    function options(publicOnly, radio) {
        const url = forwarder.buildProxyUrl(source, undefined, publicOnly, undefined, radio);
        return Object.fromEntries(new URL(url).searchParams);
    }

    assert.deepEqual(options(true, { icyToken, followRedirects: true }), {
        url: source,
        publicOnly: '1',
        radioIcy: icyToken,
        radioRedirect: '1',
    });
    assert.deepEqual(options(true, { icyToken, followRedirects: false }), {
        url: source,
        publicOnly: '1',
        radioIcy: icyToken,
    });
    assert.deepEqual(options(true), { url: source, publicOnly: '1' });
    assert.deepEqual(options(false, { icyToken, followRedirects: true }), { url: source });
});

test('起播只保留胜出的线路，快速失败才换线且并发最多两路', async () => {
    const started = [];
    const disposed = [];
    const controls = new Map();
    const start = (line) => {
        started.push(line);
        return {
            line,
            ready: new Promise((resolve, reject) => controls.set(line, { resolve, reject })),
            dispose: () => disposed.push(line),
        };
    };
    const result = tryRadioLines(['primary', 'slow', 'backup'], start, {
        signal: new AbortController().signal,
        deadline: performance.now() + 5000,
        hedgeMs: 0,
        lineTimeoutMs: () => 5000,
    });
    assert.deepEqual(started, ['primary']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(started, ['primary', 'slow']);
    controls.get('primary').reject(new RadioPlaybackError('unavailable'));
    await Promise.resolve();
    assert.deepEqual(started, ['primary', 'slow', 'backup']);
    controls.get('backup').resolve();
    const { attempt, alternates } = await result;
    assert.equal(attempt.line, 'backup');
    assert.deepEqual(alternates, ['slow']);
    assert.deepEqual(disposed, ['primary', 'slow']);
});

test('快线路不会请求备用，切台或离开时忽略晚到的起播', async () => {
    const controller = new AbortController();
    const options = {
        signal: controller.signal,
        deadline: performance.now() + 5000,
        hedgeMs: 50,
        lineTimeoutMs: () => 5000,
    };
    const fast = await tryRadioLines(
        ['fast', 'unused'],
        (line) => {
            assert.equal(line, 'fast');
            return { ready: Promise.resolve(), dispose: () => assert.fail('不应销毁胜出线路') };
        },
        options,
    );
    assert.deepEqual(fast.alternates, ['unused']);
    let finish;
    let disposed = false;
    const old = tryRadioLines(
        ['old', 'unused'],
        (line) => {
            assert.equal(line, 'old');
            return {
                ready: new Promise((resolve) => {
                    finish = resolve;
                }),
                dispose: () => {
                    disposed = true;
                },
            };
        },
        options,
    );
    controller.abort();
    finish();
    await assert.rejects(old, { name: 'AbortError' });
    assert.equal(disposed, true);
});

test('备用只有通用媒体错误时保留主线路的失效原因', async () => {
    const reasons = ['unavailable', 'unreadable'];
    const disposed = [];
    await assert.rejects(
        tryRadioLines(
            reasons,
            (reason) => ({
                ready: Promise.reject(new RadioPlaybackError(reason)),
                dispose: () => disposed.push(reason),
            }),
            {
                signal: new AbortController().signal,
                deadline: performance.now() + 5000,
                lineTimeoutMs: () => 5000,
            },
        ),
        { reason: 'unavailable' },
    );
    assert.deepEqual(disposed, reasons);
});

test('节点发现只接受 Radio Browser 官方 HTTPS 主机，快响应不请求备用', async () => {
    assert.equal(
        normalizeRadioBrowserMirror('de2.api.radio-browser.info'),
        'https://de2.api.radio-browser.info',
    );
    assert.equal(normalizeRadioBrowserMirror('https://de1.api.radio-browser.info:8443'), null);
    assert.equal(
        normalizeRadioBrowserMirror('https://other.api.radio-browser.info.example.invalid/'),
        null,
    );
    assert.equal(normalizeRadioBrowserMirror('https://de1.api.radio-browser.info/custom'), null);
    const called = [];
    const result = await raceRadioBrowserMirrors(
        ['primary', 'fallback'],
        async (mirror) => {
            called.push(mirror);
            return mirror;
        },
        { timeoutMs: 1000, hedgeMs: 30 },
    );
    assert.equal(result, 'primary');
    assert.deepEqual(called, ['primary']);
});

test('主节点慢或失败时切备用，取消后不接受在途结果', async () => {
    const seen = [];
    let loserAborted = false;
    const result = await raceRadioBrowserMirrors(
        ['primary', 'fallback'],
        (mirror, signal) => {
            seen.push(mirror);
            if (mirror === 'fallback') return Promise.resolve('complete result');
            return new Promise((_, reject) =>
                signal.addEventListener(
                    'abort',
                    () => {
                        loserAborted = true;
                        reject(signal.reason);
                    },
                    { once: true },
                ),
            );
        },
        { timeoutMs: 1200, hedgeMs: 10 },
    );
    assert.equal(result, 'complete result');
    assert.deepEqual(seen, ['primary', 'fallback']);
    assert.equal(loserAborted, true);
    assert.equal(
        await raceRadioBrowserMirrors(
            ['bad', 'good'],
            async (mirror) => {
                if (mirror === 'bad') throw new Error('HTTP 502');
                return mirror;
            },
            { timeoutMs: 1000, hedgeMs: 400 },
        ),
        'good',
    );
    const controller = new AbortController();
    const pending = raceRadioBrowserMirrors(['old'], () => Promise.resolve('late'), {
        signal: controller.signal,
    });
    controller.abort(new Error('station changed'));
    await assert.rejects(pending, /station changed/);
});

test('全球首屏只请求 100 条并包含中国台，内存命中才跳过 UUID 查询', async () => {
    const calls = [];
    const id = '835070cd-bf45-4e48-88a4-e9f9a0d7dd9e';
    const stream = 'https://example.invalid/live.m3u8';
    const row = {
        stationuuid: id,
        lastcheckok: 1,
        name: '测试国际台',
        countrycode: 'JP',
        url_resolved: stream,
        hls: 1,
    };
    const domesticRow = {
        ...row,
        stationuuid: '10000000-0000-0000-0000-000000000002',
        name: '测试国内台',
        countrycode: 'CN',
    };
    let canCache = true;
    const radio = load('infra/radioBrowser/renderer', {
        '@infra/radio/request': {
            requestRadioJson: async (url) => {
                const u = new URL(url);
                calls.push(`${u.pathname}${u.search}`);
                return {
                    data:
                        u.pathname === '/json/servers'
                            ? [{ name: 'de1.api.radio-browser.info' }]
                            : [row, domesticRow],
                    canCache,
                };
            },
        },
        './directoryCache': {
            loadRadioDirectory: async (spec, fetchPage) => {
                assert.equal(spec.limit, 100);
                return (await fetchPage()).page;
            },
        },
    });
    const { data } = await radio.getExploreStations({});
    assert.equal(calls[0]?.startsWith('/json/stations/search?'), true);
    assert.deepEqual(
        data.map(({ id }) => id),
        [id, domesticRow.stationuuid],
    );
    assert.equal(JSON.stringify(data).includes(stream), false);
    assert.deepEqual(await radio.resolveRadioStreams(id), [{ url: stream, isHls: true }]);
    assert.equal(
        calls.some((path) => path.includes('/byuuid/')),
        false,
    );
    canCache = false;
    await radio.getExploreStations({});
    await radio.resolveRadioStreams(id);
    assert.equal(calls.filter((path) => path.includes('/byuuid/')).length, 1);
    assert.equal(isRadioStation(data[0]), true);
});

test('全球搜索不复用排除中国台的旧缓存，默认中国和中文时仍能搜到目标台', async () => {
    const query = '相声';
    const searchPath = `/json/stations/search?${new URLSearchParams({
        hidebroken: 'true',
        name: query,
        order: 'clickcount',
        reverse: 'true',
        offset: '0',
        limit: '40',
    })}`;
    const oldKey = createHash('sha256').update(`international:${searchPath}`).digest('hex');
    let persisted = JSON.stringify([
        { key: oldKey, savedAt: Date.now(), data: [], nextOffset: null },
    ]);
    const domestic = {
        stationuuid: '10000000-0000-0000-0000-000000000003',
        name: '听云相声台',
        countrycode: 'CN',
        language: 'chinese',
        bitrate: 0,
        lastcheckok: 1,
        url_resolved: 'https://example.invalid/live.mp3',
    };
    const overseas = {
        ...domestic,
        stationuuid: '10000000-0000-0000-0000-000000000004',
        name: '海外相声台',
        countrycode: 'US',
    };
    const english = {
        ...domestic,
        stationuuid: '10000000-0000-0000-0000-000000000005',
        name: '国内英语台',
        language: 'english',
    };
    const searches = [];
    const radio = load('infra/radioBrowser/renderer', {
        '@infra/radio/request': {
            async requestRadioJson(url) {
                const { pathname, searchParams } = new URL(url);
                if (pathname === '/json/servers') {
                    return { data: [{ name: 'de1.api.radio-browser.info' }], canCache: true };
                }
                if (pathname === '/json/countries') {
                    return {
                        data: [domestic, overseas].map(({ countrycode }) => ({
                            iso_3166_1: countrycode,
                            stationcount: 1,
                        })),
                        canCache: true,
                    };
                }
                if (pathname === '/json/languages') return { data: [], canCache: true };
                assert.equal(pathname, '/json/stations/search');
                assert.equal(searchParams.get('name'), query);
                const countryCode = searchParams.get('countrycode');
                const language = searchParams.get('language');
                searches.push([countryCode, language]);
                return {
                    data: [domestic, overseas, english].filter(
                        (station) =>
                            (!countryCode || station.countrycode === countryCode) &&
                            (!language || station.language === language),
                    ),
                    canCache: true,
                };
            },
        },
        '@renderer/common/kvStore': {
            asyncKV: {
                get: async () => persisted,
                set: async (_key, value) => {
                    persisted = value;
                },
            },
        },
    });
    const worldwide = await radio.searchStations({ query }, 0);
    assert.deepEqual(
        worldwide.data.map(({ title }) => title),
        [domestic.name, overseas.name, english.name],
    );
    const cached = await radio.searchStations({ query }, 0);
    assert.deepEqual(cached.data, worldwide.data);
    assert.ok(cached.cachedAt);
    assert.ok(!persisted.includes(domestic.url_resolved));
    const china = await radio.searchStations(
        {
            query,
            countryCode: defaultAppConfig['radio.internationalCountryCode'],
            language: defaultAppConfig['radio.internationalLanguage'],
        },
        0,
    );
    assert.deepEqual(
        china.data.map(({ title }) => title),
        [domestic.name],
    );
    assert.deepEqual(searches, [
        [null, null],
        ['CN', 'chinese'],
    ]);
    assert.ok((await radio.getFacets()).countries.some(({ value }) => value === 'CN'));
});

test('混合历史按来源迁移：写入失败保留原记录，清空与删除只作用于指定目录', async () => {
    const { domestic, global } = radioStationPair();
    const recent = { ...domestic, id: 'wyfm:901', title: '最近收听' };
    const secretUrl = 'https://example.invalid/not-for-storage';
    const legacy = [
        { ...global, url: secretUrl, radioBrowser: { ...global.radioBrowser, url: secretUrl } },
        recent,
        domestic,
        { ...global, title: '重复旧记录' },
        { ...global, id: '坏 ID' },
    ];
    const values = { radioHistory: legacy, recentlyPlayed: [{ id: 'music-kept' }] };
    const stubs = radioStorageFixture(values);
    const { asyncKV } = stubs['@renderer/common/kvStore'];
    const persist = asyncKV.setMany;
    let attempts = 0;
    asyncKV.setMany = async (entries, remove) => {
        if (++attempts === 1) throw new Error('事务失败');
        return persist(entries, remove);
    };
    const history = load('renderer/mainWindow/pages/RadioPage/services/radioHistory', stubs);
    const later = { ...global, id: '720badae-9797-449a-95a7-22b06d480002', title: '稍后收听' };

    await history.addToRadioHistory(later);
    assert.deepEqual(values.radioHistory, legacy);
    assert.equal(values.globalRadioHistory, undefined);
    assert.equal(values.domesticRadioHistory, undefined);

    await Promise.all([history.addToRadioHistory(later), history.addToRadioHistory(domestic)]);
    assert.equal(attempts, 2);
    assert.equal(values.radioHistory, undefined);
    assert.deepEqual(values.globalRadioHistory, [
        snapshotRadioStation(later),
        snapshotRadioStation(global),
    ]);
    assert.deepEqual(
        values.domesticRadioHistory.map(({ id }) => id),
        [domestic.id, recent.id],
    );
    await history.clearRadioHistory(domestic.platform);
    assert.deepEqual(values.domesticRadioHistory, []);
    assert.equal(values.globalRadioHistory.length, 2);
    await history.removeFromRadioHistory(later);
    assert.deepEqual(values.globalRadioHistory, [snapshotRadioStation(global)]);
    assert.deepEqual(values.recentlyPlayed, [{ id: 'music-kept' }]);
    assert.ok(!JSON.stringify(values).includes(secretUrl));
});

test('旧混合历史残留时尊重已清空的目录，不重新导入', async () => {
    const { domestic, global } = radioStationPair();
    const values = { radioHistory: [domestic, global], domesticRadioHistory: [] };
    const history = load(
        'renderer/mainWindow/pages/RadioPage/services/radioHistory',
        radioStorageFixture(values),
    );
    await history.addToRadioHistory(global);
    assert.deepEqual(values.domesticRadioHistory, []);
    assert.deepEqual(values.globalRadioHistory, [snapshotRadioStation(global)]);
    assert.equal(values.radioHistory, undefined);
});

test('旧电台收藏按来源迁入本机列表，写入失败不清理，重启不恢复已取消的收藏', async () => {
    const { domestic, global } = radioStationPair();
    const oldDefault = { ...global, id: '720badae-9797-449a-95a7-22b06d480003', title: '旧版收藏' };
    const song = { platform: 'wy', id: '123', title: '我的歌曲', artist: '', album: '' };
    const oldSheets = {
        __radio_favorite__: [{ ...global, url: 'https://example.invalid/no-persist' }],
        favorite: [song, oldDefault, global],
    };
    const fixture = musicSheetFixture(oldSheets);
    const values = { domesticRadioFavorites: [domestic] };
    const stubs = { ...radioStorageFixture(values), ...fixture.stubs };
    const { asyncKV } = stubs['@renderer/common/kvStore'];
    const persist = asyncKV.setMany;
    let attempts = 0;
    asyncKV.setMany = async (entries) => {
        if (++attempts === 1) throw new Error('事务失败');
        return persist(entries);
    };
    const loaded = new Map();
    const { musicSheetStore } = load(
        'infra/tauriBridge/bridges/data/musicSheetStore',
        stubs,
        loaded,
    );
    const favorites = load('infra/radio/favorites', stubs, loaded);
    let mutations = 0;
    musicSheetStore.onUserSheetsMutated(() => mutations++);

    await assert.rejects(musicSheetStore.migrateLegacyRadioFavorites(), /事务失败/);
    assert.equal(values.radioFavoritesMigrated, undefined);
    assert.equal(fixture.data.relations.length, 4);
    assert.deepEqual(await musicSheetStore.getSheetMusicRaw('favorite'), [song]);
    assert.deepEqual(await musicSheetStore.getExportableSheets(), [
        { id: 'favorite', title: 'favorite' },
    ]);

    await Promise.all([
        favorites.loadRadioFavorites(domestic.platform),
        favorites.loadRadioFavorites(global.platform),
    ]);
    assert.equal(attempts, 2);
    assert.equal(values.radioFavoritesMigrated, true);
    assert.deepEqual(values.globalRadioFavorites, [
        snapshotRadioStation(global),
        snapshotRadioStation(oldDefault),
    ]);
    assert.deepEqual(values.domesticRadioFavorites, [snapshotRadioStation(domestic)]);
    assert.equal(favorites.isRadioFavorite(global), true);
    assert.equal(favorites.isRadioFavorite(domestic), true);
    assert.deepEqual(
        fixture.data.relations.map(({ musicId }) => musicId),
        [song.id],
    );
    assert.equal(
        fixture.data.sheets.some(({ id }) => id === '__radio_favorite__'),
        false,
    );

    await favorites.removeRadioFavorite(global);
    assert.equal(favorites.isRadioFavorite(global), false);
    assert.equal(favorites.isRadioFavorite(domestic), true);
    const newStation = { ...global, id: '720badae-9797-449a-95a7-22b06d480004' };
    const identity = { platform: newStation.platform, id: newStation.id };
    await favorites.toggleRadioFavorite(identity, async () => domestic);
    assert.equal(favorites.isRadioFavorite(newStation), false);
    await favorites.toggleRadioFavorite(identity, async () => newStation);
    assert.equal(favorites.isRadioFavorite(newStation), true);
    assert.equal(mutations, 0);

    // 模拟本机旧文件尚未落盘清理就退出；迁移标记必须防止旧收藏复活。
    const stale = musicSheetFixture(oldSheets);
    const restarted = load('infra/radio/favorites', {
        ...radioStorageFixture(values),
        ...stale.stubs,
    });
    await restarted.loadRadioFavorites(global.platform);
    assert.equal(restarted.isRadioFavorite(global), false);
    assert.equal(restarted.isRadioFavorite(newStation), true);
    assert.deepEqual(
        stale.data.relations.map(({ musicId }) => musicId),
        [song.id],
    );
});

test('文件备份、恢复和 WebDAV 合并不携带电台条目，仍正常保留歌曲', async (t) => {
    const { domestic, global } = radioStationPair();
    const localSong = { platform: 'wy', id: '123', title: '本地歌曲', artist: '', album: '' };
    const remoteSong = { ...localSong, id: '456', title: '云端歌曲' };
    let failWrite = false;
    const fixture = musicSheetFixture(
        { favorite: [localSong, global], __radio_favorite__: [global] },
        () => {
            if (failWrite) throw new Error('模拟写盘失败');
        },
    );
    const values = { domesticRadioFavorites: [domestic], globalRadioFavorites: [global] };
    const radioOnly = { id: '__radio_favorite__', title: '旧电台收藏', musicList: [global] };
    const cloud = { id: 'cloud-music', title: '云端歌单', musicList: [domestic, remoteSong] };
    const payload = (musicSheets) => JSON.stringify({ version: 1, createdAt: 0, musicSheets });
    const uploads = [];
    let exported;
    let restorePayload = payload([radioOnly]);
    let remotePayload = payload([radioOnly, cloud]);
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
            '@infra/app-config': {
                syncConfig: async () => ({
                    'backup.webdav.url': 'https://example.invalid/dav',
                    'backup.webdav.username': 'test',
                    'backup.webdav.password': 'unused',
                }),
            },
        },
    });
    t.after(() => {
        if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
        else delete globalThis.window;
    });
    const loaded = new Map();
    const stubs = {
        ...radioStorageFixture(values),
        ...fixture.stubs,
        './tauriFs': {
            ...fixture.stubs['./tauriFs'],
            writeTextFile: async (_path, content) => {
                exported = JSON.parse(content);
                return true;
            },
            readTextFile: async () => restorePayload,
        },
        '../../ipc': {
            async tauriInvoke(command, args) {
                if (command === 'webdav_get') return remotePayload;
                assert.equal(command, 'webdav_put');
                uploads.push(JSON.parse(args.content));
            },
        },
    };
    const { backupStore } = load('infra/tauriBridge/bridges/data/backupStore', stubs, loaded);
    const { musicSheetStore } = load(
        'infra/tauriBridge/bridges/data/musicSheetStore',
        stubs,
        loaded,
    );
    assert.deepEqual(await backupStore.backupToFile('test.json'), {
        success: true,
        sheetsCount: 1,
        songsCount: 1,
    });
    assert.deepEqual(exported.musicSheets, [
        { id: 'favorite', title: 'favorite', musicList: [localSong] },
    ]);

    assert.deepEqual(await backupStore.restoreFromFile('test.json', 'overwrite'), {
        success: true,
        sheetsCount: 0,
        songsCount: 0,
    });
    assert.deepEqual(await musicSheetStore.getSheetMusicRaw('favorite'), [localSong]);

    restorePayload = payload([cloud, { id: 'broken', title: '坏歌单', musicList: null }]);
    assert.equal((await backupStore.restoreFromFile('test.json', 'overwrite')).success, false);
    assert.deepEqual(await musicSheetStore.getSheetMusicRaw('favorite'), [localSong]);

    restorePayload = payload([cloud]);
    failWrite = true;
    assert.equal((await backupStore.restoreFromFile('test.json', 'overwrite')).success, false);
    assert.deepEqual(await musicSheetStore.getSheetMusicRaw('favorite'), [localSong]);
    failWrite = false;

    remotePayload = payload([{ ...cloud, musicList: [remoteSong, { title: '缺少曲目标识' }] }]);
    assert.equal((await backupStore.syncWebDAV()).success, false);
    assert.equal(uploads.length, 0);
    assert.deepEqual(await musicSheetStore.getSheetMusicRaw('favorite'), [localSong]);
    remotePayload = payload([radioOnly, cloud]);

    restorePayload = payload([radioOnly, cloud]);
    assert.deepEqual(await backupStore.restoreFromFile('test.json', 'append'), {
        success: true,
        sheetsCount: 1,
        songsCount: 1,
    });
    const result = await backupStore.syncWebDAV();
    assert.equal(result.success, true);
    assert.equal(result.direction, 'merge');
    assert.equal(uploads.length, 1);
    assert.deepEqual(
        uploads[0].musicSheets.flatMap(({ musicList }) => musicList),
        [localSong, remoteSong],
    );
    assert.equal(
        uploads[0].musicSheets.some(({ id }) => id === radioOnly.id),
        false,
    );
    assert.deepEqual(values.domesticRadioFavorites, [domestic]);
    assert.deepEqual(values.globalRadioFavorites, [global]);

    const empty = musicSheetFixture({});
    const emptyBackup = load('infra/tauriBridge/bridges/data/backupStore', {
        ...stubs,
        './jsonFile': empty.stubs['./jsonFile'],
        '../../ipc': {
            async tauriInvoke(command) {
                assert.equal(command, 'webdav_get');
                return payload([radioOnly]);
            },
        },
    }).backupStore;
    assert.equal((await emptyBackup.syncWebDAV()).direction, 'noop');
});
