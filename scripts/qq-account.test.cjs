// QQ 账号 DTO 归一化与侧边栏偏好升级的非 UI 测试。
// 使用内存对象验证协议容错，不启动应用、不读取账号 Cookie。
/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const src = path.resolve(__dirname, '../src');

function loadTs(file) {
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
        },
    });
    const module = { exports: {} };
    new Function('exports', 'module', 'require', outputText)(module.exports, module, require);
    return module.exports;
}

const normalize = loadTs(path.join(src, 'infra/qqAccount/common/normalize.ts'));
const qqConstants = loadTs(path.join(src, 'infra/qqAccount/common/constant.ts'));
const migrate = loadTs(path.join(src, 'infra/appConfig/common/migrate.ts'));

test('QQ 原始歌曲字段归一化为 tx 播放所需字段', () => {
    const song = normalize.normalizeQqSong({
        mid: '001yS0N33yPm1B',
        songId: 123456,
        name: '海阔天空',
        singer: [{ name: 'BEYOND' }],
        album: { name: '乐与怒', mid: '000MkMni1L9jjf', picUrl: '//img.example/cover.jpg' },
        interval: '05:24',
        media_mid: '002MX8Ea4e5RDS',
        player_info: { secret: 'should-not-copy' },
        url: 'https://should-not-copy.example/audio.mp3',
    });

    assert.equal(song.id, '001yS0N33yPm1B');
    assert.equal(song.platform, 'tx');
    assert.equal(song.source, 'tx');
    assert.equal(song.title, '海阔天空');
    assert.equal(song.artist, 'BEYOND');
    assert.equal(song.album, '乐与怒');
    assert.equal(song.artwork, 'https://img.example/cover.jpg');
    assert.equal(song.duration, 324);
    assert.equal(song.songmid, '001yS0N33yPm1B');
    assert.equal(song.strMediaMid, '002MX8Ea4e5RDS');
    assert.equal(song.songId, 123456);
    assert.equal(song.albumMid, '000MkMni1L9jjf');
    assert.equal(song.player_info, undefined);
    assert.equal(song.url, undefined);
});

test('QQ 歌曲列表接受数组与 songs 包装', () => {
    assert.equal(normalize.normalizeQqSongs([{ id: 'a', title: 'A' }]).length, 1);
    assert.equal(normalize.normalizeQqSongs({ songs: [{ id: 'b', title: 'B' }] }).length, 1);
    assert.equal(normalize.normalizeQqSongs({ data: { songs: [{ id: 'c' }] } }).length, 1);
    assert.deepEqual(normalize.normalizeQqSongs({ songs: [{}] }), []);
});

test('Rust QqSong 的空封面与 media_mid 字段可直接消费', () => {
    const song = normalize.normalizeQqSong({
        id: '001',
        platform: 'tx',
        title: 'Rust 返回',
        artist: '歌手',
        album: '',
        artwork: null,
        duration: 245,
        songmid: '001',
        media_mid: 'media-001',
        strMediaMid: null,
        songId: 1,
    });
    assert.equal(song.artwork, '');
    assert.equal(song.strMediaMid, 'media-001');
    assert.equal(song.duration, 245);
    assert.equal(song.platform, 'tx');
});

test('歌单分页与详情读取游标并保留 null 到底语义', () => {
    const page = normalize.normalizeQqPlaylistPage({
        items: [{ dissid: '1', dissname: '我创建的', creator: '我', song_count: 12 }],
        nextOffset: 30,
    });
    assert.equal(page.items[0].id, '1');
    assert.equal(page.items[0].name, '我创建的');
    assert.equal(page.items[0].creator, '我');
    assert.equal(page.items[0].songCount, 12);
    assert.equal(page.nextOffset, 30);

    const lastPage = normalize.normalizeQqPlaylistPage({ items: [], nextOffset: null });
    assert.equal(lastPage.nextOffset, null);
    assert.equal(lastPage.items.length, 0);

    const detail = normalize.normalizeQqPlaylistSongs({
        title: '收藏的歌单',
        songs: [{ songmid: 'm1', name: 'C' }],
        nextOffset: null,
    });
    assert.equal(detail.title, '收藏的歌单');
    assert.equal(detail.songs[0].id, 'm1');
    assert.equal(detail.nextOffset, null);
});

test('QQ 会话资料只保留展示字段', () => {
    const profile = normalize.normalizeQqProfile({
        userId: 10001,
        nickname: '风宝',
        avatarUrl: '//thirdqq.example/avatar.jpg',
        cookie: 'should-not-copy',
    });
    assert.deepEqual(profile, {
        userId: '10001',
        nickname: '风宝',
        avatarUrl: 'https://thirdqq.example/avatar.jpg',
    });
    assert.equal(normalize.normalizeQqProfile({}), null);
});

test('老 hiddenNavItems 只补 QQ / 汽水，不覆盖原选择', () => {
    const result = migrate.migrateHiddenNavItems({
        'customize.hiddenNavItems': ['radio'],
        'customize.hiddenNavDefaultsApplied': false,
    });
    assert.equal(result.changed, true);
    assert.deepEqual(result.config['customize.hiddenNavItems'], [
        'radio',
        'qq-music',
        'qishui-music',
    ]);
    assert.equal(result.config['customize.hiddenNavDefaultsApplied'], true);

    const again = migrate.migrateHiddenNavItems(result.config);
    assert.equal(again.changed, false);
    assert.deepEqual(again.config['customize.hiddenNavItems'], [
        'radio',
        'qq-music',
        'qishui-music',
    ]);
});

test('会话失配错误码识别不受原生错误包装影响', () => {
    assert.equal(qqConstants.isQqSessionChanged('QQ_SESSION_CHANGED'), true);
    assert.equal(qqConstants.isQqSessionChanged(new Error('QQ_SESSION_CHANGED')), true);
    assert.equal(qqConstants.isQqSessionChanged(new Error('other error')), false);
    assert.equal(qqConstants.isQqSessionChanged(null), false);
});
