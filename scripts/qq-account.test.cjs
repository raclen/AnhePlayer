// QQ 账号 DTO 归一化与侧边栏偏好升级的非 UI 测试。
// 使用内存对象验证协议容错，不启动应用、不读取账号 Cookie。
/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const src = path.resolve(__dirname, '../src');

function loadTs(file, requireModule = require, windowObject) {
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
        },
    });
    const module = { exports: {} };
    new Function('exports', 'module', 'require', 'window', outputText)(
        module.exports,
        module,
        requireModule,
        windowObject,
    );
    return module.exports;
}

const normalize = loadTs(path.join(src, 'infra/qqAccount/common/normalize.ts'));
const qqConstants = loadTs(path.join(src, 'infra/qqAccount/common/constant.ts'));
const migrate = loadTs(path.join(src, 'infra/appConfig/common/migrate.ts'));

// 仅验证原生 IPC 传参与会话代数，不创建 DOM、登录窗口或 UI 测试脚手架。
function accountBridge(invoke) {
    const windowObject = {};
    const dependencies = {
        '@infra/qqAccount/common/constant': qqConstants,
        '@infra/qqAccount/common/normalize': normalize,
        '../ipc': { tauriInvoke: invoke },
    };
    const bridge = loadTs(
        path.join(src, 'infra/tauriBridge/bridges/qqAccountBridge.ts'),
        (name) => dependencies[name] ?? require(name),
        windowObject,
    );
    bridge.registerQqAccountBridge();
    return windowObject[qqConstants.CONTEXT_BRIDGE_KEY];
}

for (const method of ['qq-qr', 'wechat-qr', 'web', undefined]) {
    test(`QQ 登录 IPC 传递 ${method ?? '默认网页登录'}，验证后只返回展示资料`, async () => {
        const calls = [];
        const bridge = accountBridge(async (command, args) => {
            calls.push({ command, args });
            if (command === qqConstants.QQ_COMMANDS.loginWait) {
                return { userId: '12345', nickname: '当前账号', cookie: 'must-not-leak' };
            }
            return null;
        });
        const statuses = [];
        bridge.onStatusChanged((status) => statuses.push(status));
        assert.equal(await bridge.openLogin(method), 'connected');
        assert.deepEqual(calls[0], {
            command: qqConstants.QQ_COMMANDS.loginOpen,
            args: { method: method ?? 'web' },
        });
        assert.equal(calls.at(-1).command, qqConstants.QQ_COMMANDS.loginClose);
        assert.deepEqual(statuses, [
            {
                connected: true,
                profile: { userId: '12345', nickname: '当前账号', avatarUrl: '' },
            },
        ]);
    });
}

test('QQ 并发登录入口只共用一次官方授权等待，不额外创建窗口', async () => {
    const calls = [];
    let finish;
    const wait = new Promise((resolve) => {
        finish = resolve;
    });
    const bridge = accountBridge(async (command, args) => {
        calls.push({ command, args });
        return command === qqConstants.QQ_COMMANDS.loginWait ? wait : null;
    });
    const first = bridge.openLogin('qq-qr');
    const second = bridge.openLogin('wechat-qr');
    assert.equal(first, second);
    finish({ userId: '12345', nickname: '当前账号' });
    assert.equal(await first, 'connected');
    assert.equal(
        calls.filter(({ command }) => command === qqConstants.QQ_COMMANDS.loginOpen).length,
        1,
    );
    assert.deepEqual(calls[0].args, { method: 'qq-qr' });
});

test('QQ 退出后丢弃迟到的登录资料，不重新连接旧账号', async () => {
    let finish;
    const wait = new Promise((resolve) => {
        finish = resolve;
    });
    const bridge = accountBridge(async (command) =>
        command === qqConstants.QQ_COMMANDS.loginWait ? wait : null,
    );
    const statuses = [];
    bridge.onStatusChanged((status) => statuses.push(status));
    const login = bridge.openLogin('qq-qr');
    await Promise.resolve();
    await bridge.logout();
    finish({ userId: '12345', nickname: '旧账号' });
    assert.equal(await login, 'cancelled');
    assert.deepEqual(statuses, [{ connected: false, profile: null }]);
});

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
