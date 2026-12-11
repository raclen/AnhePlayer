// 只测试账号请求编排；不访问网络、浏览器会话或真实账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const source = path.join(__dirname, '../src/infra/neteaseAccount/common/core.ts');
const { outputText } = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const exported = { exports: {} };
new Function('module', 'exports', 'require', outputText)(exported, exported.exports, (name) => {
    assert.equal(name, './weapi');
    return { buildWeapiBody: async (data) => JSON.stringify(data) };
});
const { createNeteaseCore, NeteaseSessionExpired } = exported.exports;

const PROFILE = '/weapi/w/nuser/account/get';
const PLAYLISTS = '/weapi/user/playlist';
const DETAIL = '/weapi/v6/playlist/detail';
const SONGS = '/weapi/v3/song/detail';
const RADAR = '/weapi/v1/discovery/recommend/resource';
const DAILY = '/weapi/v3/discovery/recommend/songs';

function demo(response) {
    let id = 'session-1';
    const calls = [];
    const core = createNeteaseCore({
        getSession: async () => ({ loggedIn: Boolean(id), sessionId: id, csrf: '' }),
        request: async (method, endpoint, body, expectedSession) => {
            assert.equal(method, 'POST');
            assert.equal(expectedSession, id);
            const payload = JSON.parse(body);
            calls.push({ endpoint, payload, expectedSession });
            return response(endpoint, payload);
        },
    });
    return { core, calls, setSession: (nextId) => (id = nextId) };
}

test('网易云只读取已验证的当前 UID，退出或会话换代后不再读取原账号数据', async () => {
    const { core, calls, setSession } = demo((endpoint) => {
        if (endpoint === PROFILE) return { code: 200, profile: { userId: 123 } };
        if (endpoint === PLAYLISTS) {
            return { code: 200, playlist: [{ id: 456, name: '账号歌单' }], more: true };
        }
        throw new Error('unexpected call');
    });

    await assert.rejects(core.getUserPlaylists('session-1', 0), NeteaseSessionExpired);
    assert.deepEqual(calls, []);
    assert.equal((await core.getProfile()).profile.userId, '123');

    const page = await core.getUserPlaylists('session-1', 50);
    assert.equal(page.items[0].id, '456');
    assert.equal(page.nextOffset, 100);
    assert.deepEqual(calls[1], {
        endpoint: PLAYLISTS,
        payload: { uid: '123', offset: 50, limit: 50, includeVideo: false, csrf_token: '' },
        expectedSession: 'session-1',
    });

    setSession('switched-account');
    await assert.rejects(core.getUserPlaylists('session-1', 0), NeteaseSessionExpired);
    core.clearCache();
    await assert.rejects(core.getDailyRecommendSongs('switched-account'), NeteaseSessionExpired);
    assert.equal(calls.length, 2);
});

test('网易云网络错误保留同一会话资料，但失效或非法 UID 不能作为已登录', async () => {
    let response = { code: 200, account: { id: '4200' } };
    let failed = false;
    const { core, setSession } = demo(() => {
        if (failed) throw new Error('network');
        return response;
    });
    assert.equal((await core.getProfile()).profile.userId, '4200');
    failed = true;
    assert.equal((await core.getProfile(true)).profile.userId, '4200');
    setSession('session-2');
    await assert.rejects(core.getProfile(true), /network/);
    failed = false;
    response = { code: 200, profile: { userId: '0' } };
    assert.equal(await core.getProfile(true), null);
    response = { code: 301, account: { id: '4200' } };
    assert.equal(await core.getProfile(true), null);
});

test('私人雷达缺失是受控空态，不用公开歌单、其它雷达或每日推荐替代', async () => {
    const { core, calls } = demo((endpoint) => {
        if (endpoint === PROFILE) return { code: 200, profile: { userId: 77 } };
        if (endpoint === RADAR) {
            return { code: 200, recommend: [{ id: 1122, name: '新歌雷达' }] };
        }
        throw new Error('unexpected call');
    });
    await core.getProfile();
    assert.deepEqual(await core.getPrivateRadarSongs('session-1'), { songs: [] });
    assert.deepEqual(
        calls.map(({ endpoint }) => endpoint),
        [PROFILE, RADAR],
    );
});

test('每日推荐应验证业务状态，不能把异常结果视为正常空列表', async () => {
    let response = { code: 200, data: { dailySongs: [] } };
    const { core } = demo((endpoint) => {
        if (endpoint === PROFILE) return { code: 200, profile: { userId: 77 } };
        assert.equal(endpoint, DAILY);
        return response;
    });
    await core.getProfile();
    assert.deepEqual(await core.getDailyRecommendSongs('session-1'), []);
    response = { code: 200 };
    await assert.rejects(core.getDailyRecommendSongs('session-1'), /数据不完整/);
    response = { code: 401 };
    await assert.rejects(core.getDailyRecommendSongs('session-1'), NeteaseSessionExpired);
});

test('我的歌单曲目按歌单原序重组并保留重复项，缺曲则报错', async () => {
    let rows = [
        { id: 1, name: '第一首' },
        { id: 2, name: '第二首' },
    ];
    const { core, calls } = demo((endpoint) => {
        if (endpoint === PROFILE) return { code: 200, profile: { userId: 77 } };
        if (endpoint === DETAIL) {
            return {
                code: 200,
                playlist: { id: 55, trackCount: 3, trackIds: [{ id: 2 }, { id: 1 }, { id: 2 }] },
            };
        }
        assert.equal(endpoint, SONGS);
        return { code: 200, songs: rows };
    });
    await core.getProfile();
    const { trackIds } = await core.getPlaylistDetail('session-1', '55');
    const songs = await core.getPlaylistSongs('session-1', trackIds);
    assert.deepEqual(
        songs.map(({ id, platform }) => [id, platform]),
        [
            ['2', 'wy'],
            ['1', 'wy'],
            ['2', 'wy'],
        ],
    );
    assert.deepEqual(JSON.parse(calls[2].payload.c), [{ id: 2 }, { id: 1 }]);
    rows = [{ id: 1 }];
    await assert.rejects(core.getPlaylistSongs('session-1', trackIds), /数据不完整/);
    await assert.rejects(core.getPlaylistDetail('session-1', '999'), /数据不完整/);
});
