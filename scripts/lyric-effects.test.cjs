// 非 UI 回归：动效缺省关闭、不读取逐字渲染数据，以及真实配置桥的即时更新/保存/恢复。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

function createRuntime(saved = {}) {
    let persisted = { ...saved };
    let remoteUpdate;
    const calls = [];
    const runtimeWindow = {};
    const modules = new Map();
    const ipc = {
        async tauriInvoke(command, params) {
            calls.push({ command, params });
            if (command === 'app_config_sync') return { ...persisted };
            if (command === 'app_config_set') persisted = { ...persisted, ...params.config };
            if (command === 'app_config_reset') persisted = {};
            return undefined;
        },
        async tauriListen(_event, callback) {
            remoteUpdate = callback;
            return () => {};
        },
    };
    function load(relative) {
        const filename = path.resolve(root, relative);
        if (modules.has(filename)) return modules.get(filename).exports;
        const module = { exports: {} };
        modules.set(filename, module);
        const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
            },
        });
        vm.runInNewContext(
            outputText,
            {
                module,
                exports: module.exports,
                window: runtimeWindow,
                console,
                require(id) {
                    if (id === '../ipc') return ipc;
                    if (id === '@common/radioBrowser')
                        return { DEFAULT_RADIO_MODE: 'international' };
                    let target = id;
                    if (id.startsWith('@infra/'))
                        target = path.join(root, 'src/infra', id.slice(7));
                    else if (id.startsWith('.')) target = path.resolve(path.dirname(filename), id);
                    else return require(id);
                    return load(target.endsWith('.ts') ? target : `${target}.ts`);
                },
            },
            { filename },
        );
        return module.exports;
    }
    return {
        load,
        calls,
        get persisted() {
            return persisted;
        },
        remote(patch) {
            remoteUpdate({ patch, source: 'main' });
        },
    };
}

test('缺省/关闭动效不读取或复制逐字时间轴，只有显式 true 可启用', () => {
    const { prepareAnimatedLyrics } = createRuntime().load('src/common/lyricEffects.ts');
    const source = {
        hasTimedLyrics: true,
        getAMLLLyricLines() {
            throw new Error('关闭时禁止分配逐字渲染数据');
        },
    };
    for (const enabled of [undefined, null, false, 0, 1, 'true']) {
        assert.equal(prepareAnimatedLyrics(source, enabled, true).length, 0);
    }
    assert.equal(prepareAnimatedLyrics(undefined, true, true).length, 0);
    assert.equal(prepareAnimatedLyrics({ ...source, hasTimedLyrics: false }, true, true).length, 0);
});

test('开启动效保留真实逐字时间，隐藏翻译不修改原文/人声或源对象', () => {
    const { prepareAnimatedLyrics } = createRuntime().load('src/common/lyricEffects.ts');
    const lines = [
        {
            startTime: 1000,
            endTime: 2800,
            words: [{ startTime: 1000, endTime: 2800, word: '合唱' }],
            translatedLyric: 'duet',
            romanLyric: 'he chang',
            isDuet: true,
            isBG: false,
        },
    ];
    const source = { hasTimedLyrics: true, getAMLLLyricLines: () => lines };
    assert.equal(prepareAnimatedLyrics(source, true, true), lines);
    const hidden = prepareAnimatedLyrics(source, true, false);
    assert.equal(hidden[0].translatedLyric, '');
    assert.equal(hidden[0].words, lines[0].words);
    assert.equal(hidden[0].isDuet, true);
    assert.equal(lines[0].translatedLyric, 'duet');
});

test('动效帧率限制与暂停/减少动画策略独立于显示器刷新率', () => {
    const { lyricFrameInterval } = createRuntime().load('src/common/lyricEffects.ts');
    assert.equal(lyricFrameInterval(true, false), 1000 / 30);
    assert.equal(lyricFrameInterval(false, false), 100);
    assert.equal(lyricFrameInterval(true, true), 100);
});

test('动效配置默认关闭，即时通知消费者并通过配置桥保存，重启后恢复', async () => {
    const runtime = createRuntime();
    runtime.load('src/infra/tauriBridge/bridges/appConfig.ts').registerAppConfigBridge();
    const config = runtime.load('src/infra/appConfig/renderer.ts').default;
    await config.setup();
    assert.equal(config.getConfigByKey('lyric.enableEffects'), false);
    const changes = [];
    config.onConfigUpdated((patch) => {
        if ('lyric.enableEffects' in patch) changes.push(patch['lyric.enableEffects']);
    });
    config.setConfig({ 'lyric.enableEffects': true });
    assert.equal(config.getConfigByKey('lyric.enableEffects'), true);
    assert.equal(runtime.persisted['lyric.enableEffects'], true);
    assert.deepEqual(changes, [true]);
    const restarted = createRuntime(runtime.persisted);
    restarted.load('src/infra/tauriBridge/bridges/appConfig.ts').registerAppConfigBridge();
    const restored = restarted.load('src/infra/appConfig/renderer.ts').default;
    await restored.setup();
    assert.equal(restored.getConfigByKey('lyric.enableEffects'), true);
    runtime.remote({ 'lyric.enableEffects': false });
    assert.equal(config.getConfigByKey('lyric.enableEffects'), false);
    config.reset();
    assert.equal(config.getConfigByKey('lyric.enableEffects'), false);
});
