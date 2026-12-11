// QQ 登录 IPC、账号 DTO 归一化与侧边栏偏好升级的非 UI 测试。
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

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

test('QQ 官方网页登录 IPC 不传多余方式参数，验证后只返回展示资料', async () => {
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
    assert.equal(await bridge.openLogin(), 'connected');
    assert.deepEqual(calls[0], {
        command: qqConstants.QQ_COMMANDS.loginOpen,
        args: undefined,
    });
    assert.equal(calls.at(-1).command, qqConstants.QQ_COMMANDS.loginClose);
    assert.equal(
        calls.some(({ command }) => command === qqConstants.QQ_COMMANDS.session),
        false,
    );
    assert.deepEqual(statuses, [
        {
            connected: true,
            profile: { userId: '12345', nickname: '当前账号', avatarUrl: '' },
        },
    ]);
});

test('QQ 并发登录入口只共用一次官方授权等待，重复触发时仅唤回现有窗口', async () => {
    const calls = [];
    let finish;
    const wait = new Promise((resolve) => {
        finish = resolve;
    });
    const bridge = accountBridge(async (command, args) => {
        calls.push({ command, args });
        return command === qqConstants.QQ_COMMANDS.loginWait ? wait : null;
    });
    const first = bridge.openLogin();
    const second = bridge.openLogin();
    assert.equal(first, second);
    assert.deepEqual(
        calls.filter(({ command }) => command === qqConstants.QQ_COMMANDS.loginOpen),
        [
            { command: qqConstants.QQ_COMMANDS.loginOpen, args: undefined },
            { command: qqConstants.QQ_COMMANDS.loginOpen, args: { focusExisting: true } },
        ],
    );
    finish({ userId: '12345', nickname: '当前账号' });
    assert.equal(await first, 'connected');
    assert.equal(
        calls.filter(({ command }) => command === qqConstants.QQ_COMMANDS.loginWait).length,
        1,
    );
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
    const login = bridge.openLogin();
    await Promise.resolve();
    await bridge.logout();
    finish({ userId: '12345', nickname: '旧账号' });
    assert.equal(await login, 'cancelled');
    assert.deepEqual(statuses, [{ connected: false, profile: null }]);
});

for (const failedRead of [false, true]) {
    test(`QQ 登录成功后丢弃迟到的${failedRead ? '失败回退' : '未登录状态'}查询`, async () => {
        const wait = deferred();
        const session = deferred();
        const bridge = accountBridge(async (command) => {
            if (command === qqConstants.QQ_COMMANDS.loginWait) return wait.promise;
            if (command === qqConstants.QQ_COMMANDS.session) return session.promise;
            return null;
        });
        const statuses = [];
        bridge.onStatusChanged((status) => statuses.push(status));
        const login = bridge.openLogin();
        const statusRead = bridge.getStatus(false);
        wait.resolve({ userId: '12345', nickname: '已验证账号' });
        assert.equal(await login, 'connected');
        if (failedRead) {
            session.reject(new Error('资料查询暂不可用'));
        } else {
            session.resolve(null);
        }
        const current = await statusRead;
        assert.equal(current.connected, true);
        assert.equal(current.profile.userId, '12345');
        assert.deepEqual(statuses, [current]);
    });
}

test('QQ 关窗取消不等待资料接口，未验证不报成功，且可立即重试', async () => {
    const slowSession = deferred();
    let waits = 0;
    let sessionReads = 0;
    let closes = 0;
    const bridge = accountBridge(async (command) => {
        if (command === qqConstants.QQ_COMMANDS.session) {
            sessionReads++;
            return slowSession.promise;
        }
        if (command === qqConstants.QQ_COMMANDS.loginWait) {
            return ++waits === 1 ? null : { userId: '12345', nickname: '重试账号' };
        }
        if (command === qqConstants.QQ_COMMANDS.loginClose) closes++;
        return null;
    });
    const statuses = [];
    bridge.onStatusChanged((status) => statuses.push(status));
    const cancelled = await Promise.race([
        bridge.openLogin(),
        new Promise((resolve) => setImmediate(() => resolve('still-pending'))),
    ]);
    assert.equal(cancelled, 'cancelled');
    assert.equal(sessionReads, 0);
    assert.deepEqual(statuses, []);
    assert.equal(await bridge.openLogin(), 'connected');
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].profile.userId, '12345');
    assert.equal(waits, 2);
    assert.equal(closes, 2);
});

test('QQ 登录等待返回缺少账号标识的资料时仍视为取消', async () => {
    const bridge = accountBridge(async (command) =>
        command === qqConstants.QQ_COMMANDS.loginWait ? { nickname: '未验证资料' } : null,
    );
    const statuses = [];
    bridge.onStatusChanged((status) => statuses.push(status));
    assert.equal(await bridge.openLogin(), 'cancelled');
    assert.deepEqual(statuses, []);
});

for (const code of ['QQ_LOGIN_CALLBACK_FAILED', 'QQ_LOGIN_TIMEOUT']) {
    test(`QQ 登录失败保留稳定码 ${code}，关闭任务后可以重试`, async () => {
        let waits = 0;
        let closes = 0;
        const bridge = accountBridge(async (command) => {
            if (command === qqConstants.QQ_COMMANDS.loginWait) {
                if (++waits === 1) throw code;
                return { userId: '12345', nickname: '重试账号' };
            }
            if (command === qqConstants.QQ_COMMANDS.loginClose) closes++;
            return null;
        });
        const statuses = [];
        bridge.onStatusChanged((status) => statuses.push(status));
        await assert.rejects(bridge.openLogin(), (error) => error === code);
        assert.deepEqual(statuses, []);
        assert.equal(closes, 1);
        assert.equal(await bridge.openLogin(), 'connected');
        assert.equal(closes, 2);
        assert.equal(statuses.length, 1);
    });
}

test('QQ 网络错误不会广播成功，任务释放后可以重新登录', async () => {
    let waits = 0;
    let closes = 0;
    const bridge = accountBridge(async (command) => {
        if (command === qqConstants.QQ_COMMANDS.loginWait) {
            if (++waits === 1) throw new Error('网络暂不可用');
            return { userId: '12345' };
        }
        if (command === qqConstants.QQ_COMMANDS.loginClose) closes++;
        return null;
    });
    const statuses = [];
    bridge.onStatusChanged((status) => statuses.push(status));
    await assert.rejects(bridge.openLogin(), /网络暂不可用/);
    assert.deepEqual(statuses, []);
    assert.equal(closes, 1);
    assert.equal(await bridge.openLogin(), 'connected');
    assert.equal(closes, 2);
});

test('QQ 退出期间重复登录不重新打开窗口，也不复用旧的授权等待', async () => {
    const wait = deferred();
    const logoutWait = deferred();
    let opens = 0;
    const bridge = accountBridge(async (command) => {
        if (command === qqConstants.QQ_COMMANDS.loginOpen) opens++;
        if (command === qqConstants.QQ_COMMANDS.loginWait) return wait.promise;
        if (command === qqConstants.QQ_COMMANDS.logout) return logoutWait.promise;
        return null;
    });
    const login = bridge.openLogin();
    const logout = bridge.logout();
    assert.equal(await bridge.openLogin(), 'cancelled');
    assert.equal(opens, 1);
    logoutWait.resolve(null);
    await logout;
    wait.resolve({ userId: '12345', nickname: '旧账号' });
    assert.equal(await login, 'cancelled');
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
