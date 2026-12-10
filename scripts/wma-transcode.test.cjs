// WMA 本地转码前端逻辑：纯函数 + 注入依赖，不读真实曲库、不调用 native/wma。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

function loadModule(file, context, imports = {}) {
    const filename = resolve(__dirname, '../src/infra/tauriBridge/bridges', file);
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    runInNewContext(
        outputText,
        {
            ...context,
            exports,
            require(id) {
                assert.ok(Object.hasOwn(imports, id), `Unexpected import: ${id}`);
                return imports[id];
            },
        },
        { filename },
    );
    return exports;
}

function loadWma(platform = 'win32') {
    return loadModule(
        'data/wmaTranscode.ts',
        {},
        { './pathUtils': loadModule('data/pathUtils.ts', { globalContext: { platform } }) },
    );
}

function fakeDeps(invoke, toAssetUrl = (path) => `asset://localhost/${path}`) {
    return { invoke, toAssetUrl };
}

test('isWmaPath / isLocalWmaItem 只认 .wma 本地文件', () => {
    const { isWmaPath, isLocalWmaItem } = loadWma('win32');
    assert.equal(isWmaPath('C:\\Music\\a.wma'), true);
    assert.equal(isWmaPath('C:\\Music\\a.WMA'), true);
    assert.equal(isWmaPath('/music/a.Wma'), true);
    assert.equal(isWmaPath('C:\\Music\\a.flac'), false);
    assert.equal(isWmaPath('C:\\Music\\a.wma.tmp'), false);
    assert.equal(isWmaPath(''), false);
    assert.equal(isWmaPath(null), false);

    assert.equal(isLocalWmaItem({ localPath: 'C:\\Music\\a.wma' }), true);
    assert.equal(isLocalWmaItem({ url: 'file:///C:/Music/a.wma' }), true);
    assert.equal(isLocalWmaItem({ url: 'https://example.com/a.wma' }), false);
    assert.equal(isLocalWmaItem({ localPath: 'C:\\Music\\a.mp3' }), false);
    assert.equal(isLocalWmaItem(null), false);
});

test('wmaProbeToAudioMeta 映射时长与标签，空值不覆盖', () => {
    const { wmaProbeToAudioMeta } = loadWma();
    const meta = wmaProbeToAudioMeta({
        title: '  夜航星  ',
        artist: '不才',
        album: ' ',
        durationMs: 245_500,
    });
    assert.equal(meta.title, '夜航星');
    assert.equal(meta.artist, '不才');
    assert.equal(meta.duration, 245.5);
    assert.equal('album' in meta, false);
    assert.equal(Object.keys(wmaProbeToAudioMeta(null)).length, 0);
    assert.equal(Object.keys(wmaProbeToAudioMeta({ durationMs: 0 })).length, 0);
    assert.equal(Object.keys(wmaProbeToAudioMeta({ durationMs: -1, title: '' })).length, 0);
});

test('wmaErrorMessageKey 覆盖所有原生错误码', () => {
    const { wmaErrorMessageKey, WmaCode } = loadWma();
    const expected = new Map([
        [WmaCode.Invalid, 'local_music.wma_invalid'],
        [WmaCode.Unsupported, 'local_music.wma_unsupported'],
        [WmaCode.Protected, 'local_music.wma_protected'],
        [WmaCode.Io, 'local_music.wma_io_error'],
        [WmaCode.TooLarge, 'local_music.wma_too_large'],
        [WmaCode.Cancelled, 'local_music.wma_cancelled'],
        [WmaCode.Unavailable, 'local_music.wma_unavailable'],
        [WmaCode.Timeout, 'local_music.wma_timeout'],
    ]);
    for (const [code, key] of expected) {
        assert.equal(wmaErrorMessageKey(code), key);
    }
    assert.equal(wmaErrorMessageKey(12345), 'local_music.wma_invalid');
});

test('prepareWmaSource 成功时用缓存路径生成 asset URL', async () => {
    const { prepareWmaSource } = loadWma();
    const calls = [];
    const deps = fakeDeps(async (command, args) => {
        calls.push([command, args]);
        return 'C:\\Cache\\wma\\abc123.flac';
    });
    const result = await prepareWmaSource('C:\\Music\\a.wma', { taskId: 'wma:本地:x', deps });
    assert.equal(result.url, 'asset://localhost/C:\\Cache\\wma\\abc123.flac');
    assert.equal(result.cachePath, 'C:\\Cache\\wma\\abc123.flac');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'wma_prepare');
    assert.equal(calls[0][1].filePath, 'C:\\Music\\a.wma');
    assert.equal(calls[0][1].kind, 1);
    assert.equal(calls[0][1].taskId, 'wma:本地:x');
    result.release();
    result.release();
    assert.equal(calls.length, 2);
    assert.equal(calls[1][0], 'wma_release');
    assert.equal(calls[1][1].taskId, 'wma:本地:x');
});

test('原生错误码原样透传，未知异常归为 IO', async () => {
    const { prepareWmaSource, isWmaPlaybackError, WmaCode } = loadWma();

    await assert.rejects(
        prepareWmaSource('C:\\Music\\a.wma', {
            taskId: 't1',
            deps: fakeDeps(async () => {
                throw { code: WmaCode.Protected, message: '受保护' };
            }),
        }),
        (error) => {
            assert.equal(isWmaPlaybackError(error), true);
            assert.equal(error.code, WmaCode.Protected);
            return true;
        },
    );

    await assert.rejects(
        prepareWmaSource('C:\\Music\\a.wma', {
            taskId: 't2',
            deps: fakeDeps(async () => {
                throw new Error('boom');
            }),
        }),
        (error) => {
            assert.equal(error.code, WmaCode.Io);
            return true;
        },
    );
});

test('取消会调用 wma_cancel，并在开始前检查已中止信号', async () => {
    const { prepareWmaSource, WmaCode } = loadWma();

    const aborted = new AbortController();
    aborted.abort();
    let invoked = false;
    await assert.rejects(
        prepareWmaSource('C:\\Music\\a.wma', {
            taskId: 'pre',
            signal: aborted.signal,
            deps: fakeDeps(async () => {
                invoked = true;
                return 'x';
            }),
        }),
        (error) => error.code === WmaCode.Cancelled,
    );
    assert.equal(invoked, false);

    const controller = new AbortController();
    const commands = [];
    const deps = fakeDeps(async (command, args) => {
        commands.push(command);
        if (command === 'wma_cancel') {
            return Promise.resolve(undefined);
        }
        controller.abort();
        throw { code: WmaCode.Cancelled };
    });
    await assert.rejects(
        prepareWmaSource('C:\\Music\\a.wma', {
            taskId: 'mid',
            signal: controller.signal,
            deps,
        }),
        (error) => error.code === WmaCode.Cancelled,
    );
    assert.deepEqual(commands, ['wma_prepare', 'wma_cancel']);
});

test('取消不等待原生回包，迟到的成功自动释放缓存租约', async () => {
    const { prepareWmaSource, WmaCode } = loadWma();
    const controller = new AbortController();
    const calls = [];
    let finish;
    const source = prepareWmaSource('C:\\Music\\a.wma', {
        taskId: 'current',
        signal: controller.signal,
        deps: fakeDeps(async (command, args) => {
            calls.push([command, args.taskId]);
            if (command === 'wma_prepare')
                return new Promise((resolve) => {
                    finish = resolve;
                });
        }),
    });
    controller.abort();
    await assert.rejects(source, (error) => error.code === WmaCode.Cancelled);
    finish('C:\\Cache\\song.flac');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [
        ['wma_prepare', 'current'],
        ['wma_cancel', 'current'],
        ['wma_release', 'current'],
    ]);
});
