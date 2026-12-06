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

function pathsFor(platform) {
    return loadModule('data/pathUtils.ts', { globalContext: { platform } });
}

test('Windows 保留曲库键、盘符、UNC 和旧 file URL 语义', () => {
    const paths = pathsFor('win32');
    const file = 'C:\\Music\\A #1 %.flac';
    assert.equal(paths.pathSeparator(), '\\');
    assert.equal(paths.pathKey('C:\\Music\\'), paths.pathKey('c:/MUSIC'));
    assert.equal(paths.joinPath('C:/Music/', 'track.flac'), 'C:/Music\\track.flac');
    assert.equal(paths.dirnameOf('C:\\track.flac'), 'C:\\');
    assert.equal(paths.fileUrlToPath(paths.fileUrlFromPath(file)), file);
    assert.equal(paths.fileUrlToPath('file:///C:/Music/A #1.flac'), 'C:\\Music\\A #1.flac');
    assert.equal(paths.fileUrlToPath('file://localhost/C:/Music/A.flac'), 'C:\\Music\\A.flac');
    for (const host of ['server', 'localhost']) {
        const unc = `\\\\${host}\\share\\A.flac`;
        assert.ok(paths.isAbsolutePath(unc));
        assert.equal(paths.fileUrlToPath(paths.fileUrlFromPath(unc)), unc);
    }
});

for (const platform of ['linux', 'darwin']) {
    test(`${platform} 保留根目录、大小写和路径中的特殊字符`, () => {
        const paths = pathsFor(platform);
        const dir = '/Music/Live\\Sets';
        const file = `${dir}/夏夜 #? %.flac`;
        assert.equal(paths.pathSeparator(), '/');
        assert.equal(paths.pathKey('/'), '/');
        assert.equal(paths.dirnameOf('/track.flac'), '/');
        assert.equal(paths.pathKey('/Music/A/'), '/Music/A');
        assert.notEqual(paths.pathKey('/Music/A'), paths.pathKey('/Music/a'));
        assert.equal(paths.joinPath(dir, '夏夜 #? %.flac'), file);
        assert.equal(paths.dirnameOf(file), dir);
        assert.equal(paths.baseNameNoExt(`${dir}/A\\B.mp3`), 'A\\B');
        assert.equal(paths.fileUrlToPath(paths.fileUrlFromPath(file)), file);
        assert.equal(
            paths.fileUrlToPath('file:///home/demo/Music/A.mp3'),
            '/home/demo/Music/A.mp3',
        );
        assert.throws(() => paths.fileUrlToPath('file://server/share/A.mp3'), /Non-local/);
    });
}

test('Tauri asset 地址优先交给原生桥接，回退使用当前平台的协议', () => {
    for (const [platform, origin] of [
        ['win32', 'http://asset.localhost'],
        ['linux', 'asset://localhost'],
        ['darwin', 'asset://localhost'],
    ]) {
        const window = {};
        const file = platform === 'win32' ? 'C:\\Music\\A.flac' : '/Music/A.flac';
        const { pathToAssetUrl } = loadModule(
            'fsUtil.ts',
            { window },
            {
                '@infra/fsUtil/common/constant': { CONTEXT_BRIDGE_KEY: 'fsUtil' },
                '../ipc': {},
                './data/pathUtils': pathsFor(platform),
            },
        );
        assert.equal(pathToAssetUrl(file), `${origin}/${encodeURIComponent(file)}`);
        window.__TAURI_INTERNALS__ = {
            convertFileSrc(path, scheme) {
                assert.equal(path, file);
                assert.equal(scheme, 'asset');
                return 'native-asset-url';
            },
        };
        assert.equal(pathToAssetUrl(file), 'native-asset-url');
    }
});

test('数据目录迟到时重新读原文件，不用空数据替换曲库', async () => {
    let path = '';
    const { JsonFileStore } = loadModule(
        'data/jsonFile.ts',
        {},
        {
            '../globalContext': { whenGlobalContextReady: async () => {} },
            './pathUtils': pathsFor('linux'),
            './tauriFs': {
                async readTextFile(file) {
                    assert.equal(file, '/config/AnhePlayer/local-music.json');
                    return '{"tracks":["existing"]}';
                },
            },
        },
    );
    const store = new JsonFileStore(
        () => path,
        () => ({ tracks: [] }),
    );
    await assert.rejects(store.load(), /用户数据目录尚未就绪/);
    assert.equal(store.isLoaded(), false);
    path = '/config/AnhePlayer/local-music.json';
    assert.equal((await store.load()).tracks[0], 'existing');
});
