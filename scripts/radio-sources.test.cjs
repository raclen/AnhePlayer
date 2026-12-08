const assert = require('node:assert/strict');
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
        if (name.startsWith('@common/')) {
            return loadModule(resolve(src, 'common', `${name.slice(8)}.ts`), stubs, loaded);
        }
        if (name.startsWith('.')) {
            return loadModule(resolve(dirname(path), `${name}.ts`), stubs, loaded);
        }
        throw new Error(`Unexpected import: ${name}`);
    };
    runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, {
        filename: path,
    })(module, module.exports, importModule);
    return module.exports;
}

const load = (file, stubs) => loadModule(resolve(src, `${file}.ts`), stubs);
const { isRadioStation, normalizeRadioMode, snapshotRadioStation } = load('common/radioBrowser');
const {
    DOMESTIC_RADIO_CATEGORIES,
    DOMESTIC_RADIO_SEED,
    filterDomesticStations,
    getDomesticDirectoryCategoryId,
    getDomesticPresetStreams,
    getDomesticSeedStations,
    mergeDomesticStations,
    parseDomesticDirectory,
    parseDomesticStream,
    usesDomesticOnlineDirectory,
} = load('infra/radio/domesticCatalog');
const { normalizeRadioBrowserMirror, raceRadioBrowserMirrors } = load('infra/radioBrowser/mirrors');

test('国内模式默认启用，内置网络台可离线浏览并按来源 ID 直接生成线路', () => {
    assert.equal(normalizeRadioMode(undefined), 'domestic');
    assert.equal(normalizeRadioMode('international'), 'international');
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
    assert.equal(getDomesticPresetStreams('qtfm:4804').length, 2);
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
    const { url } = parseDomesticStream(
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
        assert.throws(() => parseDomesticStream(envelope(address), '7'));
    }
    assert.throws(() => parseDomesticStream(envelope(url), '8'));
    const station = DOMESTIC_RADIO_SEED[0];
    const snapshot = snapshotRadioStation({
        ...station,
        url,
        radioBrowser: { ...station.radioBrowser, url },
    });
    assert.equal(isRadioStation(snapshot), true);
    assert.equal(JSON.stringify(snapshot).includes('ephemeral'), false);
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

test('国际首屏只请求 100 条，目录不持久化直播地址，内存命中才跳过 UUID 查询', async () => {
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
        [id],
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
