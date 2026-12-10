// 验证洛雪音源单代回退的纯元数据逻辑；不启动应用、不触碰真实用户插件。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInNewContext, runInThisContext } = require('node:vm');
const { pathToFileURL } = require('node:url');
const ts = require('typescript');

const src = resolve(__dirname, '../src');

function createLoader(stubs = {}) {
    const modules = new Map();
    function load(file) {
        if (modules.has(file)) return modules.get(file).exports;
        const module = { exports: {} };
        modules.set(file, module);
        const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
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
                return load(resolve(src, `${name.slice(1)}.ts`));
            }
            if (name.startsWith('.')) {
                return load(resolve(file, '..', `${name}.ts`));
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
    return (file) => load(resolve(src, `${file}.ts`));
}

function loadRollbackModule() {
    const filename = resolve(__dirname, '../src/infra/pluginManager/common/pluginRollback.ts');
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
        },
    });
    const exports = {};
    runInNewContext(
        outputText,
        {
            exports,
            require(id) {
                assert.fail(`Unexpected import: ${id}`);
            },
        },
        { filename },
    );
    return exports;
}

const rollback = loadRollbackModule();
const hash1 = '1'.repeat(64);
const hash2 = '2'.repeat(64);
const hash3 = '3'.repeat(64);
const plain = (value) => JSON.parse(JSON.stringify(value));

function entryFor(previousSourceHash, suffix = 'a') {
    return {
        previousSourceHash,
        previousSourceName: '测试音源',
        previousVersion: '1.0.0',
        backupFileName: `${previousSourceHash.slice(0, 16)}-${suffix}.lxbackup`,
        previousMeta: {
            [`${previousSourceHash}:kg`]: {
                order: 10,
                enabled: true,
                userVariables: { token: 'old' },
                sourceRedirectPlatform: 'wy',
            },
        },
        createdAt: 123,
    };
}

test('回退清单只接受安全文件名和合法源哈希', () => {
    const valid = rollback.withRollbackEntry(
        rollback.createEmptyRollbackManifest(),
        hash2,
        entryFor(hash1),
    );
    const parsed = rollback.parseRollbackManifest(rollback.serializeRollbackManifest(valid));

    assert.equal(parsed.entries[hash2].previousSourceHash, hash1);
    assert.equal(parsed.entries[hash2].previousMeta[`${hash1}:kg`].userVariables.token, 'old');

    const invalid = rollback.parseRollbackManifest(
        JSON.stringify({
            entries: {
                [hash2]: {
                    ...entryFor(hash1),
                    backupFileName: '../evil.lxbackup',
                },
            },
        }),
    );
    assert.equal(Object.keys(invalid.entries).length, 0);

    assert.equal(rollback.isSafeRollbackFileName('a'.repeat(16) + '-x.lxbackup'), true);
    assert.equal(rollback.isSafeRollbackFileName('x.js'), false);
    assert.equal(rollback.isSafeRollbackFileName('../x.lxbackup'), false);
    assert.equal(rollback.isSafeRollbackFileName('.x.lxbackup'), false);
});

test('连续更新只保留一代上一版', () => {
    const first = rollback.withRollbackEntry(
        rollback.createEmptyRollbackManifest(),
        hash2,
        entryFor(hash1),
    );
    const second = rollback.withRollbackEntry(first, hash3, entryFor(hash2, 'b'));

    assert.equal(second.entries[hash2], undefined);
    assert.equal(second.entries[hash3].previousSourceHash, hash2);
});

test('更新迁移保留用户变量、启用项、排序和音源重定向', () => {
    const meta = {
        [`${hash1}:kg`]: {
            order: 10,
            enabled: true,
            userVariables: { token: 'x' },
            sourceRedirectPlatform: 'wy',
        },
        [`${hash1}:tx`]: {
            order: 10,
            enabled: false,
        },
        [`${hash3}:other`]: {
            order: 99,
        },
    };
    const result = rollback.migratePluginMetaForSourceGroup(
        meta,
        [
            { hash: `${hash1}:kg`, platform: 'kg' },
            { hash: `${hash1}:tx`, platform: 'tx' },
        ],
        [
            { hash: `${hash2}:kg`, platform: 'kg' },
            { hash: `${hash2}:tx`, platform: 'tx' },
            { hash: `${hash2}:wy`, platform: 'wy' },
        ],
    );

    assert.deepEqual(plain(result[`${hash2}:kg`]), plain(meta[`${hash1}:kg`]));
    assert.deepEqual(plain(result[`${hash2}:tx`]), plain(meta[`${hash1}:tx`]));
    assert.deepEqual(plain(result[`${hash2}:wy`]), { order: 10, enabled: true });
    assert.equal(result[`${hash1}:kg`], undefined);
    assert.equal(result[`${hash1}:tx`], undefined);
    assert.deepEqual(plain(result[`${hash3}:other`]), { order: 99 });
});

test('回退优先恢复上一版 meta，缺失平台才继承当前版本', () => {
    const currentMeta = {
        [`${hash2}:kg`]: {
            order: 20,
            enabled: true,
            userVariables: { token: 'new-kg' },
        },
        [`${hash2}:tx`]: {
            order: 20,
            enabled: true,
            userVariables: { token: 'new-tx' },
        },
        [`${hash3}:other`]: {
            order: 99,
        },
    };
    const savedMeta = {
        [`${hash1}:kg`]: {
            order: 10,
            enabled: false,
            userVariables: { token: 'old-kg' },
            sourceRedirectPlatform: 'wy',
        },
    };
    const result = rollback.restorePluginMetaForSourceGroup(
        currentMeta,
        [
            { hash: `${hash2}:kg`, platform: 'kg' },
            { hash: `${hash2}:tx`, platform: 'tx' },
        ],
        [
            { hash: `${hash1}:kg`, platform: 'kg' },
            { hash: `${hash1}:tx`, platform: 'tx' },
        ],
        savedMeta,
        { forceEnabled: true },
    );

    assert.deepEqual(plain(result[`${hash1}:kg`]), {
        order: 10,
        enabled: true,
        userVariables: { token: 'old-kg' },
        sourceRedirectPlatform: 'wy',
    });
    assert.deepEqual(plain(result[`${hash1}:tx`]), {
        order: 20,
        enabled: true,
        userVariables: { token: 'new-tx' },
    });
    assert.equal(result[`${hash2}:kg`], undefined);
    assert.equal(result[`${hash2}:tx`], undefined);
    assert.deepEqual(plain(result[`${hash3}:other`]), { order: 99 });
});

test('备份清单只提取当前音源包的 meta', () => {
    const meta = {
        [`${hash1}:kg`]: { order: 1 },
        [`${hash1}:tx`]: { order: 2 },
        [`${hash2}:kg`]: { order: 3 },
    };
    const extracted = rollback.extractPluginMetaForSourceGroup(meta, [
        { hash: `${hash1}:kg`, platform: 'kg' },
        { hash: `${hash1}:tx`, platform: 'tx' },
    ]);

    assert.deepEqual(plain(extracted), {
        [`${hash1}:kg`]: { order: 1 },
        [`${hash1}:tx`]: { order: 2 },
    });
});

function createBridgeHarness({ initialFiles = [], beforeInitialize } = {}) {
    const files = new Map(initialFiles);
    const directories = new Set();
    const scriptedHosts = [];
    const originalWindow = globalThis.window;
    const originalActive = globalThis.__anheActiveSourceHash;
    let downloadBody = '';
    let rejectMetaWrite = false;
    let rejectJsWrite = false;
    let rejectConfigWrite = false;
    let blockedRetirePath = '';
    let pausedMetaWrite = null;

    const childrenOf = (path) => {
        const prefix = `${path.replace(/\/+$/, '')}/`;
        const names = new Set();
        for (const candidate of [...files.keys(), ...directories]) {
            if (!candidate.startsWith(prefix)) continue;
            const rest = candidate.slice(prefix.length);
            if (rest && !rest.includes('/')) names.add(rest);
        }
        return [...names];
    };

    globalThis.window = {
        __TAURI_INTERNALS__: {
            async invoke(cmd, args) {
                if (cmd === 'global_context_get') {
                    return { appPath: { userData: '/test-only' } };
                }
                if (cmd === 'fs_mkdir') {
                    directories.add(args.path);
                    return;
                }
                if (cmd === 'fs_read_dir') {
                    return childrenOf(args.path);
                }
                if (cmd === 'fs_read_file') {
                    return files.has(args.path) ? files.get(args.path) : null;
                }
                if (cmd === 'fs_is_file') {
                    return files.has(args.path);
                }
                if (cmd === 'fs_write_file') {
                    if (rejectMetaWrite && args.path.endsWith('.plugin-meta.json')) {
                        throw new Error('模拟 meta 写盘失败');
                    }
                    if (pausedMetaWrite && args.path.endsWith('.plugin-meta.json')) {
                        const gate = pausedMetaWrite;
                        pausedMetaWrite = null;
                        await gate.promise;
                    }
                    if (rejectJsWrite && args.path.endsWith('.js')) {
                        throw new Error('模拟脚本写盘失败');
                    }
                    files.set(args.path, args.content);
                    return;
                }
                if (cmd === 'fs_remove') {
                    if (args.path === blockedRetirePath) {
                        throw new Error('模拟旧文件无法删除');
                    }
                    if (directories.has(args.path)) {
                        const prefix = `${args.path.replace(/\/+$/, '')}/`;
                        for (const key of files.keys()) {
                            if (key.startsWith(prefix)) files.delete(key);
                        }
                        for (const dir of directories) {
                            if (dir.startsWith(prefix)) directories.delete(dir);
                        }
                        directories.delete(args.path);
                    } else {
                        files.delete(args.path);
                    }
                    return;
                }
                if (cmd === 'fs_rename') {
                    if (args.src === blockedRetirePath || args.dest === blockedRetirePath) {
                        throw new Error('模拟旧文件无法移动');
                    }
                    if (!files.has(args.src)) throw new Error('rename source missing');
                    files.set(args.dest, files.get(args.src));
                    files.delete(args.src);
                    return;
                }
                if (cmd === 'http_request') {
                    return { statusCode: 200, body: downloadBody };
                }
                if (cmd === 'app_config_set') {
                    if (rejectConfigWrite) throw new Error('模拟激活音源写盘失败');
                    return;
                }
                throw new Error(`未预期的原生命令: ${cmd}`);
            },
        },
    };

    class FakeHost {
        constructor() {
            scriptedHosts.push(this);
        }

        async initialize(code) {
            this.code = code;
            if (beforeInitialize) {
                const { LxRuntimeError } = load('infra/pluginManager/common/lxRuntime');
                await beforeInitialize(code, LxRuntimeError);
            }
            return [
                {
                    platform: 'QQ',
                    lxSourceKey: 'tx',
                    supportedMethod: ['getMediaSource'],
                    version: code.split(/\s+/)[0],
                    srcUrl: 'https://fixture.invalid/update.js',
                    author: 'tester',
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

    return {
        bridge,
        files,
        scriptedHosts,
        setDownloadBody(value) {
            downloadBody = value;
        },
        setRejectMetaWrite(value) {
            rejectMetaWrite = value;
        },
        setRejectJsWrite(value) {
            rejectJsWrite = value;
        },
        setRejectConfigWrite(value) {
            rejectConfigWrite = value;
        },
        setBlockedRetirePath(value) {
            blockedRetirePath = value;
        },
        pauseNextMetaWrite() {
            let release;
            const promise = new Promise((resolve) => {
                release = resolve;
            });
            pausedMetaWrite = { promise };
            return release;
        },
        cleanup() {
            if (originalWindow) globalThis.window = originalWindow;
            else delete globalThis.window;
            if (originalActive === undefined) delete globalThis.__anheActiveSourceHash;
            else globalThis.__anheActiveSourceHash = originalActive;
        },
    };
}

const customPlugins = async (bridge) =>
    (await bridge.getAllPlugins()).filter((plugin) => plugin.platform === 'QQ');

const installedPluginPath = (file) => `/test-only/anhe-player-plugins/${file}`;

test('启动保留已安装音源的脱敏加载失败记录，不把失败脚本注册为 delegate', async (t) => {
    const secret = 'https://fixture.invalid/init?token=test-only-secret';
    const harness = createBridgeHarness({
        initialFiles: [
            [installedPluginPath('read-error.js'), null],
            [installedPluginPath('empty.js'), '  '],
            [installedPluginPath('timeout.js'), 'timeout-script'],
            [installedPluginPath('invalid.js'), 'invalid-script'],
            [installedPluginPath('healthy.js'), '1.0.0 healthy'],
        ],
        beforeInitialize(code, LxRuntimeError) {
            if (code === 'timeout-script') throw new LxRuntimeError({ code: 'timeout' }, secret);
            if (code === 'invalid-script') {
                throw new LxRuntimeError({ code: 'invalid-response' }, secret);
            }
        },
    });
    t.after(harness.cleanup);

    const { bridge, scriptedHosts } = harness;
    const failures = await bridge.getPluginLoadFailures();
    assert.deepEqual(Object.fromEntries(failures.map(({ fileId, reason }) => [fileId, reason])), {
        'read-error.js': 'read-failed',
        'empty.js': 'empty-script',
        'timeout.js': 'timeout',
        'invalid.js': 'invalid-script',
    });
    assert.doesNotMatch(
        JSON.stringify(failures),
        /test-only-secret|fixture\.invalid|\/test-only\//,
    );
    assert.deepEqual(
        (await customPlugins(bridge)).map(({ version }) => version),
        ['1.0.0'],
    );
    assert.deepEqual(
        scriptedHosts.map(({ terminated }) => Boolean(terminated)),
        [true, true, false],
    );

    // 新导入的无效候选仍按现有流程回退，不污染已安装音源的失败列表。
    assert.equal((await bridge.installPluginFromCode('invalid-script')).success, false);
    assert.deepEqual(await bridge.getPluginLoadFailures(), failures);
});

test('重试只重新读取目标失败脚本；成功后移除失败项且不切换当前音源', async (t) => {
    const fileId = 'recover.js';
    const path = installedPluginPath(fileId);
    const harness = createBridgeHarness({
        initialFiles: [
            [installedPluginPath('healthy.js'), '1.0.0 healthy'],
            [path, 'broken-script'],
        ],
        beforeInitialize(code) {
            if (code === 'broken-script') throw new Error('测试用脚本初始化失败');
        },
    });
    t.after(harness.cleanup);

    const { bridge, files, scriptedHosts } = harness;
    const activeHash = await bridge.getAllPlugins().then(() => bridge.getActiveSourceHash());
    const notifications = [];
    const unsubscribe = bridge.onPluginListChanged((delegates) => notifications.push(delegates));
    t.after(unsubscribe);

    assert.equal(await bridge.retryLoadPlugin('healthy.js'), false);
    assert.equal(await bridge.retryLoadPlugin(path), false);
    assert.equal(scriptedHosts.length, 2);

    assert.equal(await bridge.retryLoadPlugin(fileId), false);
    assert.equal((await bridge.getPluginLoadFailures())[0].reason, 'initialization-failed');
    assert.equal(notifications.length, 0);

    files.set(path, '2.0.0 repaired');
    assert.equal(await bridge.retryLoadPlugin(fileId), true);
    assert.equal(await bridge.retryLoadPlugin(fileId), false);
    assert.deepEqual(await bridge.getPluginLoadFailures(), []);
    assert.equal(await bridge.getActiveSourceHash(), activeHash);
    assert.equal(notifications.length, 1);
    assert.deepEqual(
        (await customPlugins(bridge)).map(({ version }) => version),
        ['1.0.0', '2.0.0'],
    );
    assert.deepEqual(
        scriptedHosts.map(({ code }) => code),
        ['1.0.0 healthy', 'broken-script', 'broken-script', '2.0.0 repaired'],
    );
});

test('更新保存一代备份并可回退，元数据保留，卸载清理上一代', async (t) => {
    const harness = createBridgeHarness();
    t.after(harness.cleanup);

    harness.setDownloadBody('1.0.0 old');
    assert.equal((await harness.bridge.installPluginFromCode('1.0.0 old')).success, true);
    let [current] = await customPlugins(harness.bridge);
    assert.equal(current.version, '1.0.0');

    await harness.bridge.setPluginMeta(current.hash, {
        order: 7,
        enabled: true,
        userVariables: { token: 'old-token' },
        sourceRedirectPlatform: 'wy',
    });

    harness.setDownloadBody('2.0.0 new');
    assert.equal((await harness.bridge.updatePlugin(current.hash)).success, true);

    [current] = await customPlugins(harness.bridge);
    assert.equal(current.version, '2.0.0');
    assert.deepEqual(plain((await harness.bridge.getAllPluginMeta())[current.hash]), {
        order: 7,
        enabled: true,
        userVariables: { token: 'old-token' },
        sourceRedirectPlatform: 'wy',
    });

    let info = await harness.bridge.getPluginRollbackInfo(current.sourceHash);
    assert.equal(info.available, true);
    assert.equal(info.version, '1.0.0');
    assert.equal(
        [...harness.files.keys()].filter(
            (path) => path.includes('/.plugin-backups/') && path.endsWith('.lxbackup'),
        ).length,
        1,
    );
    assert.equal(
        [...harness.files.keys()].filter(
            (path) => path.includes('/anhe-player-plugins/') && path.endsWith('.js'),
        ).length,
        1,
    );

    assert.equal((await harness.bridge.rollbackPlugin(current.sourceHash)).success, true);
    [current] = await customPlugins(harness.bridge);
    assert.equal(current.version, '1.0.0');
    assert.deepEqual(plain((await harness.bridge.getAllPluginMeta())[current.hash]), {
        order: 7,
        enabled: true,
        userVariables: { token: 'old-token' },
        sourceRedirectPlatform: 'wy',
    });

    info = await harness.bridge.getPluginRollbackInfo(current.sourceHash);
    assert.equal(info.available, true);
    assert.equal(info.version, '2.0.0');

    assert.equal((await harness.bridge.uninstallPlugin(current.sourceHash)).success, true);
    assert.equal([...harness.files.keys()].filter((path) => path.endsWith('.lxbackup')).length, 0);
    const manifestPath = [...harness.files.keys()].find((path) => path.endsWith('.rollback.json'));
    assert.ok(manifestPath);
    assert.deepEqual(JSON.parse(harness.files.get(manifestPath)), {
        version: 1,
        entries: {},
    });
});

test('meta 写盘失败不切换当前可用版本', async (t) => {
    const harness = createBridgeHarness();
    t.after(harness.cleanup);
    t.mock.method(console, 'error', () => {});

    harness.setDownloadBody('1.0.0 old');
    assert.equal((await harness.bridge.installPluginFromCode('1.0.0 old')).success, true);
    const [current] = await customPlugins(harness.bridge);

    harness.setDownloadBody('2.0.0 new');
    harness.setRejectMetaWrite(true);
    assert.equal((await harness.bridge.updatePlugin(current.hash)).success, false);

    const [afterFailure] = await customPlugins(harness.bridge);
    assert.equal(afterFailure.version, '1.0.0');
    assert.equal(
        (await harness.bridge.getPluginRollbackInfo(afterFailure.sourceHash)).available,
        false,
    );
    assert.equal([...harness.files.keys()].filter((path) => path.endsWith('.lxbackup')).length, 0);
});

test('损坏的上一版备份不会替换当前版本', async (t) => {
    const harness = createBridgeHarness();
    t.after(harness.cleanup);
    t.mock.method(console, 'error', () => {});

    harness.setDownloadBody('1.0.0 old');
    assert.equal((await harness.bridge.installPluginFromCode('1.0.0 old')).success, true);
    let [current] = await customPlugins(harness.bridge);

    harness.setDownloadBody('2.0.0 new');
    assert.equal((await harness.bridge.updatePlugin(current.hash)).success, true);
    [current] = await customPlugins(harness.bridge);
    assert.equal(current.version, '2.0.0');

    const backupPath = [...harness.files.keys()].find(
        (path) => path.includes('/.plugin-backups/') && path.endsWith('.lxbackup'),
    );
    assert.ok(backupPath);
    harness.files.set(backupPath, 'corrupted backup');

    assert.equal((await harness.bridge.rollbackPlugin(current.sourceHash)).success, false);
    const [afterFailure] = await customPlugins(harness.bridge);
    assert.equal(afterFailure.version, '2.0.0');
    assert.equal([...harness.files.keys()].filter((path) => path.endsWith('.js')).length, 1);
});

test('更新与 meta 设置并发时串行执行，设置不会丢失', async (t) => {
    const harness = createBridgeHarness();
    t.after(harness.cleanup);

    harness.setDownloadBody('1.0.0 old');
    assert.equal((await harness.bridge.installPluginFromCode('1.0.0 old')).success, true);
    const [current] = await customPlugins(harness.bridge);

    const releaseMetaWrite = harness.pauseNextMetaWrite();
    const metaPromise = harness.bridge.setPluginMeta(current.hash, { order: 42 });
    harness.setDownloadBody('2.0.0 new');
    const updatePromise = harness.bridge.updatePlugin(current.hash);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseMetaWrite();

    const [, updateResult] = await Promise.all([metaPromise, updatePromise]);
    assert.equal(updateResult.success, true);
    const [after] = await customPlugins(harness.bridge);
    assert.equal(after.version, '2.0.0');
    assert.equal((await harness.bridge.getAllPluginMeta())[after.hash].order, 42);
});

test('激活音源配置写失败时回滚本次替换，当前版本仍可用', async (t) => {
    const harness = createBridgeHarness();
    t.after(harness.cleanup);
    t.mock.method(console, 'error', () => {});

    harness.setDownloadBody('1.0.0 old');
    assert.equal((await harness.bridge.installPluginFromCode('1.0.0 old')).success, true);
    const [current] = await customPlugins(harness.bridge);

    harness.setDownloadBody('2.0.0 new');
    harness.setRejectConfigWrite(true);
    assert.equal((await harness.bridge.updatePlugin(current.hash)).success, false);

    const [afterFailure] = await customPlugins(harness.bridge);
    assert.equal(afterFailure.version, '1.0.0');
    assert.equal(await harness.bridge.getActiveSourceHash(), current.sourceHash);
    assert.equal(
        (await harness.bridge.getPluginRollbackInfo(afterFailure.sourceHash)).available,
        false,
    );
    assert.equal(
        [...harness.files.keys()].filter(
            (path) => path.includes('/anhe-player-plugins/') && path.endsWith('.js'),
        ).length,
        1,
    );
});

test('旧文件无法移出扫描目录时回滚本次替换，不留下重复音源', async (t) => {
    const harness = createBridgeHarness();
    t.after(harness.cleanup);
    t.mock.method(console, 'error', () => {});

    harness.setDownloadBody('1.0.0 old');
    assert.equal((await harness.bridge.installPluginFromCode('1.0.0 old')).success, true);
    const [current] = await customPlugins(harness.bridge);

    harness.setBlockedRetirePath(current.path);
    harness.setDownloadBody('2.0.0 new');
    assert.equal((await harness.bridge.updatePlugin(current.hash)).success, false);

    const [afterFailure] = await customPlugins(harness.bridge);
    assert.equal(afterFailure.version, '1.0.0');
    assert.equal(await harness.bridge.getActiveSourceHash(), current.sourceHash);
    assert.equal(
        [...harness.files.keys()].filter(
            (path) => path.includes('/anhe-player-plugins/') && path.endsWith('.js'),
        ).length,
        1,
    );
});
