// 纯选择逻辑测试：不渲染 UI、不访问播放器或用户数据。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const src = resolve(__dirname, '../src');

function loadModule(path, loaded = new Map()) {
    if (loaded.has(path)) return loaded.get(path).exports;

    const module = { exports: {} };
    loaded.set(path, module);
    const compiled = ts.transpileModule(readFileSync(path, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const importModule = (name) => {
        if (name.startsWith('@common/')) {
            return loadModule(resolve(src, `${name.slice(1)}.ts`), loaded);
        }
        if (name.startsWith('.')) {
            return loadModule(resolve(dirname(path), `${name}.ts`), loaded);
        }
        throw new Error(`Unexpected import: ${name}`);
    };

    runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, {
        filename: path,
    })(module, module.exports, importModule);
    return module.exports;
}

const {
    collectVisibleSelectionKeys,
    countVisibleSelectedItems,
    getSongSelectionKey,
    resolveSelectedVisibleItems,
    selectRangeKeys,
    toggleSelectionKey,
} = loadModule(resolve(src, 'renderer/mainWindow/components/business/SongTable/selection.ts'));

const visibleSongs = [
    { platform: 'netease', id: '42', title: 'A' },
    { platform: 'kugou', id: '42', title: 'B' },
    { platform: 'netease', id: '43', title: 'C' },
];

test('选择键使用 platform + id，同 id 不同平台不会串选', () => {
    const neteaseKey = getSongSelectionKey(visibleSongs[0]);
    const kugouKey = getSongSelectionKey(visibleSongs[1]);

    assert.notEqual(neteaseKey, kugouKey);
    assert.notEqual(neteaseKey, visibleSongs[0].id);
    assert.equal(neteaseKey, getSongSelectionKey({ platform: 'netease', id: '42' }));
});

test('全选可见只收集当前 data 的键', () => {
    const keys = collectVisibleSelectionKeys(visibleSongs);

    assert.equal(keys.size, 3);
    assert.ok(keys.has(getSongSelectionKey(visibleSongs[0])));
    assert.ok(keys.has(getSongSelectionKey(visibleSongs[1])));
    assert.ok(keys.has(getSongSelectionKey(visibleSongs[2])));
});

test('过滤后的隐藏选中项不计入已选数量，也不会被解析成操作对象', () => {
    const hiddenSong = { platform: 'qq', id: '42', title: 'hidden' };
    const selected = new Set([
        getSongSelectionKey(visibleSongs[0]),
        getSongSelectionKey(hiddenSong),
    ]);

    assert.equal(countVisibleSelectedItems(visibleSongs, selected), 1);
    assert.deepEqual(
        resolveSelectedVisibleItems(visibleSongs, selected).map((item) => item.title),
        ['A'],
    );
});

test('切换单个选择键返回新集合，不修改原集合', () => {
    const key = getSongSelectionKey(visibleSongs[0]);
    const selected = new Set([getSongSelectionKey(visibleSongs[1])]);

    const added = toggleSelectionKey(selected, key);
    assert.ok(added.has(key));
    assert.ok(added.has(getSongSelectionKey(visibleSongs[1])));
    assert.equal(selected.size, 1);

    const removed = toggleSelectionKey(added, key);
    assert.equal(removed.has(key), false);
    assert.equal(removed.size, 1);
});

test('Shift 范围只按当前可见列表索引选择，不跨到被过滤的歌曲', () => {
    const keys = selectRangeKeys(visibleSongs, 0, 1);

    assert.equal(keys.size, 2);
    assert.ok(keys.has(getSongSelectionKey(visibleSongs[0])));
    assert.ok(keys.has(getSongSelectionKey(visibleSongs[1])));
    assert.equal(keys.has(getSongSelectionKey(visibleSongs[2])), false);
});

test('全选可见会替换掉不可见的旧选择键', () => {
    const hiddenSong = { platform: 'qq', id: '42', title: 'hidden' };
    const hiddenKey = getSongSelectionKey(hiddenSong);
    const selected = new Set([hiddenKey, getSongSelectionKey(visibleSongs[0])]);
    const next = collectVisibleSelectionKeys(visibleSongs);

    assert.equal(countVisibleSelectedItems(visibleSongs, selected), 1);
    assert.equal(selected.has(hiddenKey), true);
    assert.equal(next.has(hiddenKey), false);
    assert.equal(next.size, visibleSongs.length);
    assert.equal(countVisibleSelectedItems(visibleSongs, next), visibleSongs.length);
});
