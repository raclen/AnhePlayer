// 非 UI 回归：只校验备份解析与底层快照写入，不启动应用或操作真实歌单。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

function loadTs(path, dependencies = {}) {
    const filename = resolve(__dirname, '..', path);
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    runInNewContext(
        outputText,
        {
            exports,
            setTimeout: () => 1,
            clearTimeout: () => {},
            require(id) {
                if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected import: ${id}`);
                return dependencies[id];
            },
        },
        { filename },
    );
    return exports;
}

const { parseBackupData } = loadTs('src/infra/backup/common/restoreValidation.ts');
const emptySheet = { id: 'favorite', title: '我喜欢', musicList: [] };
const parse = (input) => parseBackupData(JSON.stringify(input));
const plain = (value) => JSON.parse(JSON.stringify(value));

test('支持当前与旧版备份，区分明确保存的空歌单和损坏结构', () => {
    assert.deepEqual(plain(parse({ version: 1, musicSheets: [emptySheet] }).data.musicSheets), [
        emptySheet,
    ]);
    assert.equal(parse({ musicSheets: [emptySheet] }).data.version, 1);
    assert.equal(parse({ version: 1, musicSheets: [] }).data.musicSheets.length, 0);
    assert.throws(() => parse({ version: 2, musicSheets: [] }), /不支持/);
    assert.throws(() => parseBackupData('[invalid json'), { name: 'SyntaxError' });
    assert.throws(() => parse({ version: 1 }), /歌单列表无效/);
    assert.throws(() => parse({ version: 1, musicSheets: {} }), /歌单列表无效/);
});

test('拒绝后续歌单结构损坏或同一个歌单身份重复的备份', () => {
    for (const badSheet of [
        null,
        { ...emptySheet, id: null },
        { ...emptySheet, id: 'other', title: [] },
        { ...emptySheet, id: 'other', musicList: null },
        { ...emptySheet },
    ]) {
        assert.throws(
            () => parse({ version: 1, musicSheets: [emptySheet, badSheet] }),
            /第 2 个歌单结构无效/,
        );
    }
});

test('跳过无身份曲目并计数，清洗显示字段但保留取流元数据', () => {
    const parsed = parse({
        version: 1,
        musicSheets: [
            {
                ...emptySheet,
                musicList: [
                    null,
                    { id: 'a', platform: ' ' },
                    { id: 'a\0b', platform: 'wy' },
                    { id: null, platform: 'wy' },
                    {
                        platform: 'kw',
                        id: 42,
                        title: '测试歌曲',
                        artist: [],
                        album: false,
                        artwork: 123,
                        duration: -1,
                        raw: { songmid: 'song' },
                    },
                ],
            },
        ],
    });
    assert.equal(parsed.skippedSongsCount, 4);
    assert.deepEqual(plain(parsed.data.musicSheets[0].musicList), [
        { platform: 'kw', id: '42', title: '测试歌曲', artist: '', raw: { songmid: 'song' } },
    ]);
});

test('全坏的非空歌单不能被清洗成可覆盖的空歌单', () => {
    assert.throws(
        () =>
            parse({
                version: 1,
                musicSheets: [{ ...emptySheet, musicList: [{ id: 'x' }] }],
            }),
        /没有可恢复的曲目/,
    );
});

function fakeStore(writeTextFile) {
    const { JsonFileStore } = loadTs('src/infra/tauriBridge/bridges/data/jsonFile.ts', {
        '../globalContext': { whenGlobalContextReady: async () => {} },
        './pathUtils': { dirnameOf: () => '/mock' },
        './tauriFs': {
            ensureDir: async () => {},
            readTextFile: async () => JSON.stringify({ sheets: ['已有歌单'] }),
            writeTextFile,
        },
    });
    return new JsonFileStore(
        () => '/mock/sheets.json',
        () => ({ sheets: [] }),
    );
}

test('原子写入失败时仍保留原缓存，且没有取消旧快照的待保存修改', async () => {
    const writes = [];
    const store = fakeStore(async (_path, text) => {
        writes.push(JSON.parse(text));
        return writes.length > 1;
    });
    const previous = await store.load();
    previous.sheets.push('未落盘修改');
    store.scheduleSave();
    await assert.rejects(store.replaceData({ sheets: ['待恢复'] }), /写入数据文件失败/);
    assert.equal(store.get(), previous);
    await store.flush();
    assert.deepEqual(writes, [{ sheets: ['待恢复'] }, { sheets: ['已有歌单', '未落盘修改'] }]);
});

test('先等旧写入结束，新快照落盘成功前始终保留原缓存', async () => {
    const oldWrite = Promise.withResolvers();
    const newWrite = Promise.withResolvers();
    const writingOld = Promise.withResolvers();
    const writingNew = Promise.withResolvers();
    const writes = [];
    const store = fakeStore(async (_path, text) => {
        writes.push(JSON.parse(text));
        if (writes.length === 1) {
            writingOld.resolve();
            return oldWrite.promise;
        }
        writingNew.resolve();
        return newWrite.promise;
    });
    const previous = await store.load();
    const next = { sheets: ['新快照'] };
    store.scheduleSave();
    const flushing = store.flush();
    await writingOld.promise;
    const replacing = store.replaceData(next);
    await Promise.resolve();
    assert.equal(writes.length, 1);
    oldWrite.resolve(true);
    await writingNew.promise;
    assert.equal(store.get(), previous);
    newWrite.resolve(true);
    await Promise.all([flushing, replacing]);
    assert.equal(await store.load(), next);
    assert.deepEqual(writes, [{ sheets: ['已有歌单'] }, next]);
});
