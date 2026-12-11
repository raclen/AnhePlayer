// 验证 PC 端本地乱码检测、严格歌手与同步歌词匹配、以及本地封面离线持久化逻辑。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const src = path.resolve(__dirname, '../src');

function createLoader(stubs = {}) {
    const modules = new Map();
    function load(file) {
        if (modules.has(file)) return modules.get(file).exports;
        const module = { exports: {} };
        modules.set(file, module);
        const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
            },
        });
        const nativeRequire = createRequire(file);
        const resolveDependency = (name) => {
            if (Object.hasOwn(stubs, name)) return stubs[name];
            if (name.startsWith('@infra/') || name.startsWith('@common/')) {
                return load(path.join(src, `${name.slice(1)}.ts`));
            }
            if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`));
            return nativeRequire(name);
        };
        runInThisContext(`(function (module, exports, require) { ${outputText}\n})`, { filename: file })(
            module,
            module.exports,
            resolveDependency,
        );
        return module.exports;
    }
    return (file) => load(path.resolve(src, `${file}.ts`));
}

globalThis.globalContext = { platform: 'win32' };

test('localTagEncoding：识别疑似 Latin-1 乱码与替换符，放行正常中文和西文重音', () => {
    const load = createLoader();
    const { looksLikeTagMojibake, needsLocalMetadataEncodingRepair } = load(
        'infra/tauriBridge/bridges/data/localTagEncoding',
    );

    assert.equal(looksLikeTagMojibake('Ê¯Í·¼Ç'), true);
    assert.equal(looksLikeTagMojibake('石\uFFFD记'), true);
    assert.equal(looksLikeTagMojibake('石头记'), false);
    assert.equal(looksLikeTagMojibake('Café'), false);
    assert.equal(looksLikeTagMojibake('Éric'), false);
    assert.equal(looksLikeTagMojibake('Naïve'), false);

    assert.equal(
        needsLocalMetadataEncodingRepair({ title: 'Ê¯Í·¼Ç', artist: '达明一派', album: '' }),
        true,
    );
    assert.equal(
        needsLocalMetadataEncodingRepair({ title: '石头记', artist: '达明一派', album: '石头记' }),
        false,
    );
});

test('trackMatcher + lyricAdapter：严格校验歌手并跨平台优先选择同步歌词（繁简兼容）', async () => {
    const load = createLoader({
        '../../ipc': { tauriInvoke: async () => false },
        '../data/pathUtils': loadBasePathUtils(),
    });
    const { matchTrackAcrossPlugins } = load('infra/tauriBridge/bridges/pluginManager/trackMatcher');
    const { getLyricAdapterWeb } = load('infra/tauriBridge/bridges/pluginManager/lyricAdapter');

    // 1. 歌手不匹配时绝不回退其它歌手的同名歌曲
    const rejected = await matchTrackAcrossPlugins({
        musicItem: { id: 'local_1', platform: '本地', title: '石头记', artist: '达明一派', duration: 270 },
        plugins: [{ platform: 'qq' }, { platform: 'wy' }],
        searchType: 'lyric',
        callPluginMethod: async ({ platform }) => ({
            data: [
                {
                    id: `${platform}_other`,
                    platform,
                    title: '石头记',
                    artist: '其它翻唱歌手',
                    duration: 270,
                },
            ],
        }),
        extract: async () => '不同步的其它歌手歌词',
    });
    assert.equal(rejected, null);

    // 2. 跨平台匹配时繁简归一化命中，并跳过纯文本优先选用带时间轴的同步歌词
    let savedMetaPatch = null;
    const synced = await getLyricAdapterWeb(
        {
            musicItem: {
                id: 'local_2',
                platform: '本地',
                title: '石头记',
                artist: '达明一派',
                duration: 270,
            },
        },
        {
            callPluginMethod: async ({ platform, method, args }) => {
                if (method === 'search') {
                    if (platform === 'qq') {
                        return {
                            data: [{ id: 'q1', platform: 'qq', title: '石頭記', artist: '達明一派', duration: 270 }],
                        };
                    }
                    if (platform === 'wy') {
                        return {
                            data: [{ id: 'w1', platform: 'wy', title: '石頭記', artist: '達明一派', duration: 270 }],
                        };
                    }
                }
                if (method === 'getLyric') {
                    if (args[0].id === 'q1') return { rawLrc: '看尽了世事变幻（无时间轴）' };
                    if (args[0].id === 'w1') return { rawLrc: '[00:18.00]看尽了世事变幻' };
                }
                return null;
            },
            mediaMeta: {
                getDownloadData: async () => null,
                getAssociatedLyric: async () => null,
                setMeta: async (_p, _id, patch) => {
                    savedMetaPatch = patch;
                },
            },
            musicItemProvider: { getRawMusicItem: async () => null },
            listLyricSearchPlugins: () => [{ platform: 'qq' }, { platform: 'wy' }],
            isAutoMatchEnabled: async () => true,
        },
    );

    assert.equal(synced?.rawLrc, '[00:18.00]看尽了世事变幻');
    assert.equal(savedMetaPatch?.associatedLyric?.rawLrc, '[00:18.00]看尽了世事变幻');
});

test('localPlugin：自动匹配到的封面立即离线落盘，断网直接走本地 asset 路径', async () => {
    const savedArtworkMap = new Map();
    const cachedFiles = new Set();
    const load = createLoader({
        '../../ipc': {
            tauriInvoke: async (cmd) => {
                if (cmd === 'local_export_cover') return null;
                if (cmd === 'fs_is_file') return false;
                return null;
            },
        },
        '../fsUtil': {
            pathToAssetUrl: (p) => `http://asset.localhost/${encodeURIComponent(p)}`,
        },
    });
    const localPlugin = load('infra/tauriBridge/bridges/pluginManager/localPlugin').default;
    const { configureLocalPluginDeps } = load('infra/tauriBridge/bridges/pluginManager/localPlugin');

    let searchCalled = 0;
    configureLocalPluginDeps({
        callPluginMethod: async ({ method }) => {
            if (method === 'search') {
                searchCalled += 1;
                return {
                    data: [
                        {
                            id: 'wy_1',
                            platform: 'wy',
                            title: '石头记',
                            artist: '达明一派',
                            duration: 270,
                            artwork: 'https://example.com/shitouji.jpg',
                        },
                    ],
                };
            }
            return null;
        },
        listMusicSearchPlugins: () => [{ platform: 'wy' }],
        isAutoMatchCoverEnabled: async () => true,
        getMatchedArtwork: async (p, id) => savedArtworkMap.get(`${p}:${id}`) ?? null,
        saveMatchedArtwork: async (p, id, artwork) => {
            savedArtworkMap.set(`${p}:${id}`, artwork);
        },
        cacheMatchedArtwork: async (_key, url) => {
            assert.equal(url, 'https://example.com/shitouji.jpg');
            const localCover = 'C:\\Users\\test\\AppData\\Local\\AnhePlayer\\matched-covers\\abc.jpg';
            cachedFiles.add(localCover);
            return localCover;
        },
        isReadableFile: async (p) => cachedFiles.has(p),
    });

    const item = {
        id: 'local_abc',
        platform: '本地',
        title: '石头记',
        artist: '达明一派',
        duration: 270,
        localPath: 'D:\\Music\\石头记.mp3',
    };

    const first = await localPlugin.getMusicInfo(item);
    assert.match(first.artwork, /^http:\/\/asset\.localhost\//);
    assert.equal(
        savedArtworkMap.get('本地:local_abc'),
        'C:\\Users\\test\\AppData\\Local\\AnhePlayer\\matched-covers\\abc.jpg',
    );
    assert.equal(searchCalled, 1);

    // 断网（第二次调用）直接命中本地离线封面文件，不再请求在线搜索
    const second = await localPlugin.getMusicInfo(item);
    assert.equal(second.artwork, first.artwork);
    assert.equal(searchCalled, 1);
});

function loadBasePathUtils() {
    return createLoader({
        '@infra/globalContext': {},
    })('infra/tauriBridge/bridges/data/pathUtils');
}
