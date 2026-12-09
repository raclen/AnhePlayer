// 非 UI 回归：网易云公开歌单来源解析、只追加计划与完整性校验。
// 不启动应用、不访问网络、不读取或写入用户曲库 / 歌单。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const { runInNewContext } = require('node:vm');

function loadSourceBinding() {
    const filename = resolve(__dirname, '../src/infra/musicSheet/common/sourceBinding.ts');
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
            URL,
            URLSearchParams,
            require(id) {
                throw new Error(`Unexpected runtime import: ${id}`);
            },
        },
        { filename },
    );
    return exports;
}

const sourceBinding = loadSourceBinding();

function song(id, extra = {}) {
    return {
        platform: 'wy',
        id: String(id),
        title: `歌曲 ${id}`,
        artist: '测试歌手',
        album: '测试专辑',
        duration: 120,
        artwork: null,
        ...extra,
    };
}

test('只接受网易云官方公开歌单链接或纯数字 ID', () => {
    const cases = [
        ['https://music.163.com/playlist?id=123456', '123456'],
        ['https://music.163.com/#/playlist?id=123456', '123456'],
        ['https://music.163.com/playlist/detail/123456', '123456'],
        ['https://y.music.163.com/m/playlist?id=123456&userid=1', '123456'],
        ['分享歌单 https://music.163.com/playlist?id=123456 （来自网易云音乐）', '123456'],
        ['123456', '123456'],
    ];
    for (const [input, expectedId] of cases) {
        const parsed = sourceBinding.parseNeteaseSheetInput(input);
        assert.equal(parsed.playlistId, expectedId);
        assert.equal(parsed.canonicalUrl, `https://music.163.com/playlist?id=${expectedId}`);
    }
});

test('拒绝短链接、其他域名、非 http(s) 协议和无效 ID', () => {
    const cases = [
        '',
        'https://163cn.tv/abc123',
        'https://music.163.com.evil.com/playlist?id=123456',
        'https://example.com/playlist?id=123456',
        'https://music.163.com/playlist?id=abc',
        'https://music.163.com/playlist?id=123',
        'https://music.163.com/playlist',
        'ftp://music.163.com/playlist?id=123456',
        'javascript:alert(1)',
    ];
    for (const input of cases) {
        assert.equal(sourceBinding.parseNeteaseSheetInput(input), null, input);
    }
});

test('只追加计划保持来源顺序，跳过本地条目和历史已同步条目', () => {
    const plan = sourceBinding.planSheetAppend({
        sourceItems: [song(1), song(2), song(3), song(1)],
        syncedTrackIds: ['3'],
        localKeys: new Set([sourceBinding.trackMediaKey('wy', '2')]),
    });

    assert.deepEqual(
        Array.from(plan.additions, (item) => item.id),
        ['1'],
    );
    assert.equal(plan.skippedLocal, 1);
    assert.equal(plan.skippedKnown, 1);
    assert.equal(plan.skippedDuplicate, 1);
    assert.equal(plan.sourceCount, 4);
});

test('曾经同步过但被手工移除的歌曲不会复活', () => {
    const plan = sourceBinding.planSheetAppend({
        sourceItems: [song(1), song(2), song(3)],
        syncedTrackIds: ['1', '3'],
        localKeys: new Set(),
    });
    assert.deepEqual(
        Array.from(plan.additions, (item) => item.id),
        ['2'],
    );
    assert.equal(plan.skippedKnown, 2);
});

test('来源重复项只保留首次出现，不改变已有本地顺序', () => {
    const plan = sourceBinding.planSheetAppend({
        sourceItems: [song(2), song(1), song(2), song(1)],
        syncedTrackIds: [],
        localKeys: new Set([sourceBinding.trackMediaKey('wy', '9')]),
    });
    assert.deepEqual(
        Array.from(plan.additions, (item) => item.id),
        ['2', '1'],
    );
    assert.equal(plan.skippedDuplicate, 2);
});

test('已知 ID 合并去重且保持首次出现顺序', () => {
    assert.deepEqual(Array.from(sourceBinding.mergeSyncedTrackIds(['1', '2'], ['2', '3', '1'])), [
        '1',
        '2',
        '3',
    ]);
    assert.deepEqual(
        Array.from(sourceBinding.uniqueTrackIds([{ id: 1 }, { id: '1' }, { id: 2 }, { id: null }])),
        ['1', '2'],
    );
});

test('来源指纹对顺序和计数变化敏感', () => {
    const base = sourceBinding.createSourceFingerprint(['1', '2'], 2);
    assert.notEqual(base, sourceBinding.createSourceFingerprint(['2', '1'], 2));
    assert.notEqual(base, sourceBinding.createSourceFingerprint(['1', '2'], 3));
});

test('完整性校验拒绝 trackCount 大于 trackIds 的不足快照', () => {
    const checked = sourceBinding.checkSourceSnapshot({
        trackIds: ['1', '2', '3'],
        trackCount: 4,
        musicItems: [song(1), song(2), song(3)],
    });
    assert.equal(checked.ok, false);
    assert.equal(checked.reason, 'incomplete');
});

test('完整性校验要求 trackIds 与曲目列表顺序、数量完全一致', () => {
    const valid = sourceBinding.checkSourceSnapshot({
        trackIds: ['1', '2'],
        trackCount: 2,
        musicItems: [song(1), song(2)],
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.expectedCount, 2);

    for (const musicItems of [
        [song(2), song(1)],
        [song(1), song(3)],
        [song(1)],
        [song(1), song(2), song(3)],
    ]) {
        const checked = sourceBinding.checkSourceSnapshot({
            trackIds: ['1', '2'],
            trackCount: 2,
            musicItems,
        });
        assert.equal(checked.ok, false);
        assert.equal(checked.reason, 'incomplete');
    }
});

test('完整性校验拒绝 trackCount 与 trackIds 数量不一致', () => {
    const checked = sourceBinding.checkSourceSnapshot({
        trackIds: ['1', '2'],
        trackCount: 1,
        musicItems: [song(1), song(2)],
    });
    assert.equal(checked.ok, false);
    assert.equal(checked.reason, 'incomplete');
});

test('完整性校验允许来源自身重复项', () => {
    const checked = sourceBinding.checkSourceSnapshot({
        trackIds: ['1', '1', '2'],
        trackCount: 3,
        musicItems: [song(1), song(1), song(2)],
    });
    assert.equal(checked.ok, true);
    assert.equal(checked.expectedCount, 3);
});

test('没有 trackIds 时只按 trackCount 和曲目数量校验', () => {
    const incomplete = sourceBinding.checkSourceSnapshot({
        trackIds: [],
        trackCount: 3,
        musicItems: [song(1), song(2)],
    });
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.reason, 'incomplete');

    const checked = sourceBinding.checkSourceSnapshot({
        trackIds: [],
        trackCount: 2,
        musicItems: [song(1), song(2)],
    });
    assert.equal(checked.ok, true);
    assert.equal(checked.expectedCount, 2);
});

test('空来源返回 empty 而不是完整快照', () => {
    const empty = sourceBinding.checkSourceSnapshot({
        trackIds: [],
        trackCount: null,
        musicItems: [],
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, 'empty');
});
