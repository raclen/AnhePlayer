// 本地音乐扫描完整性：纯函数 + 模拟数据，不读用户曲库、不调用 syncScanFolders。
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

function scanFor(platform) {
    return loadModule(
        'data/localMusicScan.ts',
        {},
        { './pathUtils': loadModule('data/pathUtils.ts', { globalContext: { platform } }) },
    );
}

const file = (path, size = 1, mtime = 1000) => ({ path, size, mtime });
const row = (path, size = 1, mtime = 1000) => ({
    filePath: path,
    fileSize: size,
    fileMtime: mtime,
});

test('完整扫描：新增 / 变更 / 未变 / 删除', () => {
    const { diffScannedFolder } = scanFor('win32');
    const result = diffScannedFolder({
        folderPath: 'C:\\Music',
        diskFiles: [
            file('C:\\Music\\a.flac'),
            file('C:\\Music\\b.flac', 2, 2000),
            file('C:\\Music\\same.flac'),
        ],
        incompletePaths: [],
        dbRows: [
            row('C:\\Music\\b.flac', 1, 1000),
            row('C:\\Music\\gone.flac'),
            row('C:\\Music\\same.flac'),
        ],
    });
    assert.deepEqual(
        Array.from(result.added, (f) => f.path),
        ['C:\\Music\\a.flac'],
    );
    assert.deepEqual(
        Array.from(result.changed, (f) => f.path),
        ['C:\\Music\\b.flac'],
    );
    assert.equal(result.unchanged, 1);
    assert.deepEqual(
        Array.from(result.removed, (r) => r.filePath),
        ['C:\\Music\\gone.flac'],
    );
});

test('Windows：大小写不产生删除+新增，目录边界不误伤同名前缀', () => {
    const { diffScannedFolder } = scanFor('win32');

    const sameFile = diffScannedFolder({
        folderPath: 'c:/MUSIC/',
        diskFiles: [file('C:\\Music\\A.flac')],
        dbRows: [row('c:\\music\\a.FLAC')],
    });
    assert.equal(sameFile.added.length, 0);
    assert.equal(sameFile.changed.length, 1);
    assert.equal(sameFile.removed.length, 0);

    const boundary = diffScannedFolder({
        folderPath: 'C:\\Music',
        diskFiles: [],
        incompletePaths: ['C:\\Music\\Live'],
        dbRows: [
            row('C:\\Music\\Live\\a.flac'),
            row('C:\\Music\\LIVE\\b.flac'),
            row('C:\\Music\\Live2\\c.flac'),
        ],
    });
    assert.deepEqual(
        Array.from(boundary.removed, (r) => r.filePath),
        ['C:\\Music\\Live2\\c.flac'],
    );
});

test('POSIX：区分大小写、反斜杠是文件名正文、根目录边界正确', () => {
    const { diffScannedFolder } = scanFor('linux');

    const boundary = diffScannedFolder({
        folderPath: '/Music/',
        diskFiles: [],
        incompletePaths: ['/Music/live'],
        dbRows: [
            row('/Music/live/a.flac'),
            row('/Music/Live/b.flac'),
            row('/Music/live2/c.flac'),
            row('/Music/live\\d.flac'),
        ],
    });
    assert.deepEqual(
        Array.from(boundary.removed, (r) => r.filePath),
        ['/Music/Live/b.flac', '/Music/live2/c.flac', '/Music/live\\d.flac'],
    );

    const root = diffScannedFolder({
        folderPath: '/',
        diskFiles: [],
        incompletePaths: ['/Music'],
        dbRows: [row('/Music/a.flac'), row('/Other/b.flac')],
    });
    assert.deepEqual(
        Array.from(root.removed, (r) => r.filePath),
        ['/Other/b.flac'],
    );
});

test('单个条目 metadata 失败按精确路径保护，不是字符串前缀', () => {
    const { diffScannedFolder } = scanFor('win32');
    const result = diffScannedFolder({
        folderPath: 'C:\\Music',
        diskFiles: [],
        incompletePaths: ['C:\\Music\\bad.flac'],
        dbRows: [row('C:\\Music\\bad.flac'), row('C:\\Music\\bad.flac2')],
    });
    assert.deepEqual(
        Array.from(result.removed, (r) => r.filePath),
        ['C:\\Music\\bad.flac2'],
    );
});

test('根目录读取失败 / 深度截断：不删除任何记录', () => {
    const { diffScannedFolder } = scanFor('win32');
    const result = diffScannedFolder({
        folderPath: 'E:\\Music',
        diskFiles: [],
        incompletePaths: ['E:\\Music'],
        dbRows: [row('E:\\Music\\a.flac'), row('E:\\Music\\Sub\\b.flac')],
    });
    assert.equal(result.removed.length, 0);
    assert.equal(result.added.length, 0);
});

test('不在扫描根目录下的记录不会被删除', () => {
    const { diffScannedFolder } = scanFor('win32');
    const result = diffScannedFolder({
        folderPath: 'D:\\Music',
        diskFiles: [],
        dbRows: [row('D:\\Music\\a.flac'), row('C:\\Other\\b.flac')],
    });
    assert.deepEqual(
        Array.from(result.removed, (r) => r.filePath),
        ['D:\\Music\\a.flac'],
    );
    assert.equal(
        diffScannedFolder({
            folderPath: 'Music',
            diskFiles: [],
            dbRows: [row('Music\\a.flac')],
        }).removed.length,
        0,
    );
});

test('旧宿主裸数组：只新增/更新，不删除', () => {
    const { parseScanDirResponse, diffScannedFolder } = scanFor('win32');
    const scan = parseScanDirResponse([file('C:\\Music\\a.flac')]);
    assert.equal(scan.complete, false);
    const result = diffScannedFolder({
        folderPath: 'C:\\Music',
        diskFiles: scan.files,
        incompletePaths: scan.incompletePaths,
        complete: scan.complete,
        dbRows: [row('C:\\Music\\gone.flac')],
    });
    assert.equal(result.added.length, 1);
    assert.equal(result.removed.length, 0);
});

test('无效 / 失败的扫描响应不能当空列表', () => {
    const { parseScanDirResponse } = scanFor('win32');
    for (const raw of [
        null,
        undefined,
        {},
        { files: null },
        { files: 'x' },
        { files: [{}] },
        { files: [{ path: '', size: 1, mtime: 1 }] },
        { files: [] },
        { files: [], incompletePaths: null },
        { files: [], incompletePaths: 'x' },
        { files: [], incompletePaths: [1] },
    ]) {
        assert.throws(() => parseScanDirResponse(raw), /local_scan_dir/);
    }

    const parsed = parseScanDirResponse({ files: [], incompletePaths: [] });
    assert.equal(parsed.complete, true);
    assert.equal(parsed.files.length, 0);
    assert.equal(parsed.incompletePaths.length, 0);
});
