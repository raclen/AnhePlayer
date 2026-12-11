// 用虚拟时钟验证播放编排，不启动 UI、访问在线音源或修改用户数据。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const sourceRoot = path.resolve(__dirname, '../src');
const trackRoot = 'renderer/mainWindow/core/trackPlayer';
const compiled = new Map();

function virtualClock() {
    let now = 0;
    let seq = 0;
    const timers = new Map();
    const setTimeout = (callback, ms) => {
        timers.set(++seq, { at: now + ms, callback });
        return seq;
    };
    return {
        performance: { now: () => now },
        setTimeout,
        clearTimeout: (id) => timers.delete(id),
        after: (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms)),
        async advance(to) {
            assert.ok(to >= now);
            await flush();
            for (;;) {
                const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
                if (!next || next[1].at > to) break;
                const [id, timer] = next;
                now = timer.at;
                timers.delete(id);
                timer.callback();
                await flush();
            }
            now = to;
        },
    };
}

function loadModules(clock, stubs = {}) {
    const context = vm.createContext({ ...clock, AbortController });
    const loaded = new Map();
    function load(relative) {
        const file = path.resolve(sourceRoot, relative);
        if (loaded.has(file)) return loaded.get(file);
        if (!compiled.has(file)) {
            const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
                compilerOptions: {
                    module: ts.ModuleKind.CommonJS,
                    target: ts.ScriptTarget.ES2022,
                    esModuleInterop: true,
                },
            });
            compiled.set(
                file,
                new vm.Script(`(function(exports, require) { ${outputText}\n})`, {
                    filename: file,
                }),
            );
        }
        const exports = {};
        loaded.set(file, exports);
        compiled.get(file).runInContext(context)(exports, (name) => {
            if (Object.hasOwn(stubs, name)) return stubs[name];
            if (name.startsWith('@infra/') || name.startsWith('@common/')) {
                return load(`${name.slice(1)}.ts`);
            }
            if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`));
            throw new Error(`没有为测试依赖注入替身：${name}`);
        });
        return exports;
    }
    return load;
}

function recovery() {
    const clock = virtualClock();
    const { runPlaybackRecovery, PlaybackStartError, PLAYBACK_BUDGET_MS } = loadModules(clock)(
        `${trackRoot}/playbackRecovery.ts`,
    );
    const controller = new AbortController();
    return {
        clock,
        controller,
        PlaybackStartError,
        run: (options) =>
            runPlaybackRecovery({
                window: { deadline: PLAYBACK_BUDGET_MS, signal: controller.signal },
                ...options,
            }),
    };
}

test('第 3.5 秒准备备源，慢主源不用等到取流超时才进入换源', async () => {
    const { clock, run } = recovery();
    const events = [];
    const note = (name) => events.push([name, clock.performance.now()]);
    const result = run({
        primary: async ({ signal }) => {
            signal.addEventListener('abort', () => note('原取流取消'), { once: true });
            return clock.after(8_000, '原源迟到');
        },
        alternatives: async () => [
            async () => {
                note('开始搜歌和取流');
                return clock.after(4_000, '备用');
            },
        ],
        play: async (source) => {
            note(`尝试${source}`);
            await clock.after(1_000);
        },
    });
    await clock.advance(8_500);
    assert.equal((await result).source, '备用');
    assert.deepEqual(events, [
        ['开始搜歌和取流', 3_500],
        ['原取流取消', 7_500],
        ['尝试备用', 7_500],
    ]);
});

test('合法 URL 无起播事件时换源；备源准备好也不会提前停止仍有机会的主源', async () => {
    const { clock, run } = recovery();
    const events = [];
    const result = run({
        primary: () => clock.after(2_000, '原地址'),
        alternatives: async () => [async () => '备地址'],
        play: (source, { signal }) => {
            events.push([source, clock.performance.now()]);
            if (source === '原地址') {
                signal.addEventListener(
                    'abort',
                    () => events.push(['关闭原线路', clock.performance.now()]),
                    { once: true },
                );
                return new Promise(() => {});
            }
            return clock.after(250);
        },
    });
    await clock.advance(5_999);
    assert.deepEqual(events, [['原地址', 2_000]]);
    await clock.advance(6_250);
    assert.equal((await result).source, '备地址');
    assert.deepEqual(events.slice(1), [
        ['关闭原线路', 6_000],
        ['备地址', 6_000],
    ]);
});

test('主源真正起播后取消后台取流；未到切换时机不使用已经就绪的备源', async () => {
    const { clock, run } = recovery();
    const played = [];
    let cancelled = 0;
    const result = run({
        primary: async () => '原源',
        alternatives: async () => [
            async () => '备源',
            async ({ signal }) => {
                signal.addEventListener('abort', () => cancelled++, { once: true });
                return new Promise(() => {});
            },
        ],
        play: (source) => {
            played.push(source);
            return clock.after(5_000);
        },
    });
    await clock.advance(12_000);
    assert.equal((await result).source, '原源');
    assert.deepEqual(played, ['原源']);
    assert.equal(cancelled, 1);
});

test('备源准备最多并发两个；给更高优先级的同平台候选短暂等待时间', async () => {
    const { clock, run } = recovery();
    let inflight = 0;
    let max = 0;
    const started = [];
    const job =
        (label, ms, value = label) =>
        async ({ signal }) => {
            started.push(label);
            max = Math.max(max, ++inflight);
            signal.addEventListener('abort', () => inflight--, { once: true });
            return clock.after(ms, value);
        };
    const result = run({
        primary: async () => null,
        alternatives: async () => [job('同平台', 700), job('其它平台', 500), job('候选三', 2_000)],
        play: () => clock.after(100),
    });
    await clock.advance(600);
    assert.deepEqual(started, ['同平台', '其它平台']);
    await clock.advance(800);
    assert.equal((await result).source, '同平台');
    assert.equal(max, 2);
    assert.equal(inflight, 0);
});

test('原源和备源连续不出声，不延长 12 秒总预算；取消后不继续播放', async () => {
    const current = recovery();
    const { clock, run } = current;
    const attempts = [];
    let finishedAt = null;
    const result = run({
        primary: async () => '原源',
        alternatives: async () => [
            async () => '备用一',
            async () => '备用二',
            async () => '备用三',
        ],
        play: (source) => {
            attempts.push([source, clock.performance.now()]);
            return new Promise(() => {});
        },
    }).then((value) => {
        finishedAt = clock.performance.now();
        return value;
    });
    await clock.advance(11_999);
    assert.equal(finishedAt, null);
    await clock.advance(12_000);
    assert.equal((await result).status, 'timeout');
    assert.equal(finishedAt, 12_000);
    assert.deepEqual(attempts, [
        ['原源', 0],
        ['备用一', 6_000],
        ['备用二', 9_000],
    ]);

    const cancelled = recovery();
    const played = [];
    let cancelledSignal;
    const pending = cancelled.run({
        primary: async () => null,
        alternatives: async () => [
            async ({ signal }) => {
                cancelledSignal = signal;
                return cancelled.clock.after(4_000, '迟到地址');
            },
        ],
        play: async (source) => {
            played.push(source);
        },
    });
    await cancelled.clock.advance(1_000);
    cancelled.controller.abort();
    assert.equal((await pending).status, 'cancelled');
    await cancelled.clock.advance(12_000);
    assert.equal(cancelledSignal.aborted, true);
    assert.deepEqual(played, []);
});

test('拉流网络错误只刷新一次；解码失败与自动播放限制不反复刷新', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    const calls = [];
    const result = run({
        primary: async () => '旧地址',
        alternatives: async () => [async () => '备源'],
        refresh: async (source) => {
            calls.push(`刷新:${source}`);
            return '新地址';
        },
        play: async (source) => {
            calls.push(source);
            if (source !== '备源')
                throw new PlaybackStartError('media', {
                    kind: 'media-error',
                    code: 2,
                    network: true,
                });
        },
    });
    await clock.advance(100);
    assert.equal((await result).source, '备源');
    assert.deepEqual(calls, ['旧地址', '刷新:旧地址', '新地址', '备源']);

    for (const blocked of [false, true]) {
        const other = recovery();
        let backup = 0;
        const result = other.run({
            primary: async () => '主源',
            alternatives: async () => [
                async () => {
                    backup++;
                    return '备用';
                },
            ],
            refresh: async () => {
                throw new Error('不应该刷新');
            },
            play: async (source) => {
                if (source === '主源')
                    throw new other.PlaybackStartError(blocked ? 'blocked' : 'media', {
                        kind: 'media-error',
                        code: 3,
                    });
            },
        });
        await other.clock.advance(1_000);
        assert.equal((await result).status, blocked ? 'blocked' : 'playing');
        assert.equal(backup, blocked ? 0 : 1);
    }
});

function trackPlayer({
    provider,
    policy = 'retry_with_source',
    tracks = 2,
    backupPlatform = 'tx',
    prefetchNextAddress = false,
} = {}) {
    const clock = virtualClock();
    const PlayerState = { None: 0, Playing: 1, Paused: 2, Buffering: 3 };
    const ErrorReason = { EmptyResource: 0 };
    const atoms = Object.fromEntries(
        [
            'currentMusic',
            'playerState',
            'playbackSource',
            'trackQualityOverride',
            'progress',
            'speed',
            'repeatMode',
        ].map((key) => [`${key}Atom`, key]),
    );
    const values = new Map([
        ['trackQualityOverride', null],
        ['speed', 1],
        ['progress', { currentTime: 0, duration: Infinity }],
    ]);
    const config = new Map([
        ['playMusic.playError', policy],
        ['playMusic.defaultQuality', 'high'],
        ['playMusic.prefetchNextAddress', prefetchNextAddress],
    ]);
    const kv = new Map();
    const playlist = Array.from({ length: tracks }, (_, id) => ({
        platform: 'tx',
        id: `${id + 1}`,
        title: '测试歌曲',
        artist: '测试者',
    }));
    const original = { hash: 'primary', platform: 'tx', supportedMethod: ['getMediaSource'] };
    const backup = {
        ...original,
        hash: 'backup',
        platform: backupPlatform,
        supportedMethod: ['getMediaSource', 'search'],
    };
    const trace = [];
    const history = [];
    const log = (...data) => trace.push(data);
    const media = new EventEmitter();
    let abortPlay;
    Object.assign(media, {
        hasSource: false,
        playerState: PlayerState.None,
        source: null,
        change(state) {
            this.playerState = state;
            this.emit('stateChange', state);
        },
        clearSource() {
            this.hasSource = false;
            this.source = null;
            this.change(PlayerState.Paused);
        },
        fail(issue) {
            this.hasSource = false;
            this.change(PlayerState.Paused);
            this.emit('error', ErrorReason.EmptyResource, issue);
        },
        prepareTrack() {
            this.clearSource();
            this.change(PlayerState.None);
        },
        setTrackSource(source) {
            this.source = source;
            this.hasSource = true;
            log('assign', source.url);
        },
        setSpeed() {},
        seekTo(seconds) {
            log('seek', seconds);
        },
        playUntilProgress(signal) {
            this.change(PlayerState.Buffering);
            return new Promise((resolve, reject) => {
                const dispose = () => {
                    signal.removeEventListener('abort', abortPlay);
                    this.off('progressed', confirmed);
                    this.go = null;
                };
                const confirmed = () => {
                    dispose();
                    this.change(PlayerState.Playing);
                    resolve();
                };
                this.go = () => this.emit('progressed');
                this.on('progressed', confirmed);
                abortPlay = () => {
                    dispose();
                    this.clearSource();
                    reject(new Error('cancelled'));
                };
                signal.addEventListener('abort', abortPlay, { once: true });
            });
        },
        pause() {
            this.change(PlayerState.Paused);
        },
    });
    const load = loadModules(clock, {
        '@common/constant': {
            PlayerState,
            ErrorReason,
            RepeatMode: { Loop: 'loop' },
            LogLevel: { Warn: 'warn', Error: 'error' },
            QUALITY_KEYS: ['low', 'standard', 'high', 'super'],
            LOCAL_PLUGIN_NAME: '本地',
        },
        '@common/musicItemToSlim': (x) => x,
        '@common/radioBrowser': { isRadioMedia: () => false },
        '@infra/radio/favorites': {},
        '@infra/radio/streams': {},
        '@infra/musicSheet/renderer': {
            getRawMusicItem: async (_platform, id) => playlist.find((song) => song.id === id),
        },
        // 这些用例只验证在线歌曲播放，不访问本地曲库或 WebView 存储。
        '@infra/mediaMeta/renderer': { getMeta: async () => null },
        '@infra/localMusic/renderer': {},
        '@infra/pluginManager/renderer': {
            getPluginByPlatform: () => original,
            getSortedSupportedPlugin: () => [original, backup],
            getPluginMeta: () => ({}),
            callPluginMethod: async ({ method, hash }) => {
                if (method !== 'search') return null;
                log('search', hash);
                return { data: [{ ...playlist[0], id: 'target', platform: backupPlatform }] };
            },
            adapters: {
                getMediaSource: (params) => {
                    params.onPluginAttempt?.(params.hash);
                    log('resolve', params.hash, params.musicItem.id);
                    return provider(params, clock);
                },
            },
        },
        '@infra/appConfig/renderer': {
            getConfigByKey: (key) => config.get(key),
        },
        '@infra/downloadManager/renderer': { isDownloaded: () => false },
        '@infra/fsUtil/renderer': {},
        '@infra/neteaseAccount/renderer': {},
        '@infra/tauriBridge/ipc': {},
        '@infra/appSync/renderer/main': {},
        '@infra/i18n/renderer': { t: (key) => key },
        '@renderer/common/kvStore': {
            syncKV: { set: (key, value) => kv.set(key, value), remove: (key) => kv.delete(key) },
        },
        '@renderer/common/repeatModeMap': {},
        '@renderer/mainWindow/components/ui/Toast': { showToast: (key) => log('toast', key) },
        '../recentlyPlayed': { addToRecentlyPlayed: async (song) => history.push(song.id) },
        './audioController': {},
        './playQueue': {},
        './lyricManager': {},
        './diagnostics': { logPlayback: log, summarizePlaybackError: (issue) => issue },
        './store': {
            ...atoms,
            store: { get: (key) => values.get(key), set: (key, value) => values.set(key, value) },
        },
    });
    const player = load(`${trackRoot}/index.ts`).default;
    let index = -1;
    player.playQueue = {
        isEmpty: false,
        queue: playlist,
        getCurrentIndex: () => index,
        getNextIndex: () => (index + 1) % playlist.length,
        setCurrentIndex: (i) => {
            index = i;
        },
        getRawItem: (song) => song,
    };
    player.audioController = media;
    player.lyricManager = { fetchLyric() {}, updatePosition() {} };
    player.bindAudioEvents();
    return { player, media, clock, values, kv, trace, history, config, PlayerState, ErrorReason };
}

test('备源地址和无进度的 playing 不算成功；进度确认后更新来源、清零且保留歌单身份', async () => {
    const { player, media, clock, values, kv, trace, history, PlayerState } = trackPlayer({
        provider: async ({ hash }) =>
            hash === 'backup'
                ? { url: 'https://fixture.invalid/backup', quality: 'standard' }
                : null,
    });
    player.consecutiveErrors = 2;
    const play = player.playIndex(0);
    await clock.advance(100);
    assert.equal(values.get('playerState'), PlayerState.Buffering);
    assert.equal(values.get('playbackSource'), null);
    assert.equal(values.get('trackQualityOverride'), null);
    assert.deepEqual(history, []);
    assert.equal(
        trace.some(([kind]) => kind === 'toast'),
        false,
    );
    assert.deepEqual(
        trace.filter(([event]) => event === 'resolve'),
        [
            ['resolve', 'primary', '1'],
            ['resolve', 'backup', '1'],
        ],
    );
    media.emit('started');
    await flush();
    assert.equal(values.get('playbackSource'), null);
    assert.equal(player.consecutiveErrors, 2);
    media.go();
    await play;
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('playbackSource').platform, 'tx');
    assert.equal(kv.get('player.currentMusic').id, '1');
    assert.equal(values.get('playbackSource').requestedQuality, 'high');
    assert.equal(values.get('playbackSource').resolvedQuality, 'standard');
    assert.equal(kv.has('player.currentQuality'), false);
    assert.deepEqual(history, ['1']);
    assert.equal(
        trace.some(([event]) => event === 'search'),
        false,
    );
    assert.ok(
        trace.some(
            ([kind, key]) => kind === 'toast' && key === 'playback.source_same_catalog_toast',
        ),
    );
    assert.equal(player.consecutiveErrors, 0);
});

test('跨平台备用源按目标歌曲 ID 取流，来源显示改变但队列和历史仍记原曲', async () => {
    const { player, media, clock, values, trace, history } = trackPlayer({
        backupPlatform: 'kg',
        provider: async ({ hash }) =>
            hash === 'backup'
                ? { url: 'https://fixture.invalid/target', quality: 'standard' }
                : null,
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    assert.deepEqual(
        trace.filter(([kind]) => kind === 'resolve' || kind === 'search'),
        [
            ['resolve', 'primary', '1'],
            ['search', 'backup'],
            ['resolve', 'backup', 'target'],
        ],
    );
    media.go();
    await playing;
    assert.equal(values.get('currentMusic').id, '1');
    assert.equal(values.get('playbackSource').platform, 'kg');
    assert.equal(values.get('playbackSource').fallback, true);
    assert.deepEqual(history, ['1']);
});

test('暂停丢弃旧备源；新歌播放后旧取流结果也不能覆盖', async () => {
    const { player, media, clock, values, trace, PlayerState } = trackPlayer({
        provider: async ({ hash, musicItem }, clock) => {
            if (musicItem.id === '2')
                return { url: 'https://fixture.invalid/second', quality: 'high' };
            if (hash !== 'backup') return null;
            return clock.after(5_000, { url: 'https://fixture.invalid/old', quality: 'standard' });
        },
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    player.pause();
    assert.equal(values.get('playerState'), PlayerState.Paused);
    await first;
    const second = player.playIndex(1);
    await clock.advance(200);
    media.go();
    await second;
    await clock.advance(12_000);
    assert.equal(values.get('currentMusic').id, '2');
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.deepEqual(
        trace.filter(([kind]) => kind === 'assign'),
        [['assign', 'https://fixture.invalid/second']],
    );
});

test('所有来源都不能播时遵守暂停/跳过，并在连续三首失败时停止循环', async () => {
    for (const policy of ['pause', 'skip', 'retry_with_source']) {
        const { player, clock, values, trace, PlayerState } = trackPlayer({
            policy,
            provider: async () => null,
        });
        await player.playIndex(0);
        await clock.advance(12_000);
        assert.equal(values.get('playerState'), PlayerState.Paused);
        assert.equal(player.consecutiveErrors, policy === 'pause' ? 1 : 3);
        assert.equal(
            trace.filter(([event]) => event === 'error-skip-next').length,
            policy === 'pause' ? 0 : 2,
        );
        assert.equal(
            trace.some(([event, hash]) => event === 'resolve' && hash === 'backup'),
            policy === 'retry_with_source',
        );
    }
});

test('播放中故障会从原进度续播，切音质取流中的旧线路故障也不丢失', async () => {
    const { player, media, clock, values, trace, PlayerState } = trackPlayer({
        provider: async ({ hash, quality, signal }) => {
            if (hash === 'backup')
                return { url: 'https://fixture.invalid/backup', quality: 'standard' };
            if (quality === 'high') return { url: 'https://fixture.invalid/original', quality };
            signal.addEventListener('abort', () => trace.push(['quality-cancelled']), {
                once: true,
            });
            return clock.after(6_000, null);
        },
    });
    const started = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await started;
    media.emit('timeUpdate', { currentTime: 37, duration: 180 });
    const changingQuality = player.setQuality('super');
    await clock.advance(200);
    media.fail({ kind: 'media-error', code: 3 });
    await clock.advance(300);
    assert.equal(await changingQuality, false);
    assert.ok(trace.some(([event]) => event === 'quality-cancelled'));
    assert.deepEqual(
        trace.filter(([event]) => event === 'seek'),
        [['seek', 37]],
    );
    assert.equal(media.source.url, 'https://fixture.invalid/backup');
    media.go();
    await clock.advance(6_300);
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('currentMusic').id, '1');
    assert.equal(values.get('playbackSource').requestedQuality, 'high');
    assert.equal(values.get('playbackSource').resolvedQuality, 'standard');
});

test('仅本曲切换按断点接播，不改默认设置；下一首重新读取默认音质', async () => {
    const { player, media, clock, values, kv, trace, config } = trackPlayer({
        provider: async ({ quality, musicItem }) => ({
            url: `https://fixture.invalid/${musicItem.id}/${quality}`,
            quality,
        }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 30, duration: 240 });

    const switchQuality = player.setQuality('super');
    await clock.advance(200);
    assert.ok(trace.some(([type, seconds]) => type === 'seek' && seconds === 30));
    media.go();
    assert.equal(await switchQuality, true);
    assert.equal(values.get('trackQualityOverride'), 'super');
    assert.equal(values.get('playbackSource').resolvedQuality, 'super');
    assert.equal(config.get('playMusic.defaultQuality'), 'high');
    assert.equal(kv.has('player.currentQuality'), false);

    config.set('playMusic.defaultQuality', 'low');
    assert.match(media.source.url, /\/super$/);
    const next = player.playIndex(1);
    await clock.advance(300);
    media.go();
    await next;
    assert.match(media.source.url, /\/low$/);
    assert.equal(values.get('trackQualityOverride'), null);
    assert.equal(values.get('playbackSource').requestedQuality, 'low');
});

test('手动指定音质拿到其他档位时不替换正在播放的线路', async () => {
    const { player, media, clock, values, PlayerState } = trackPlayer({
        provider: async ({ quality }) => ({
            url: `https://fixture.invalid/${quality}`,
            quality: quality === 'super' ? 'low' : quality,
        }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    const original = media.source;
    assert.equal(await player.setQuality('super'), false);
    assert.equal(media.source, original);
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('trackQualityOverride'), null);
});

test('暂停时切换本曲音质不会自动出声，恢复后才公布线路', async () => {
    const { player, media, clock, values, PlayerState } = trackPlayer({
        provider: async ({ quality }) => ({ url: `https://fixture.invalid/${quality}`, quality }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 27, duration: 180 });
    player.pause();

    assert.equal(await player.setQuality('low'), true);
    assert.equal(values.get('playerState'), PlayerState.Paused);
    assert.equal(values.get('playbackSource'), null);
    assert.equal(media.go, null);

    player.resume();
    await clock.advance(200);
    media.go();
    await flush();
    assert.equal(values.get('playbackSource').requestedQuality, 'low');
    assert.equal(values.get('playbackSource').resolvedQuality, 'low');
});

test('同一模拟线路：只预取地址，把取流等待移到曲终前，不提前加载音频', async () => {
    for (const enabled of [false, true]) {
        const { player, media, clock, trace, history } = trackPlayer({
            prefetchNextAddress: enabled,
            provider: ({ quality, musicItem }) => {
                const source = { url: `https://fixture.invalid/${musicItem.id}`, quality };
                return musicItem.id === '2' ? clock.after(600, source) : Promise.resolve(source);
            },
        });
        const first = player.playIndex(0);
        await clock.advance(100);
        media.go();
        await first;

        media.emit('timeUpdate', { currentTime: 115, duration: 120 });
        await clock.advance(800);
        assert.equal(
            trace.filter(([event, , id]) => event === 'resolve' && id === '2').length,
            enabled ? 1 : 0,
        );
        assert.match(media.source.url, /\/1$/);
        assert.deepEqual(history, ['1']);

        await clock.advance(1_000);
        media.emit('ended');
        await clock.advance(enabled ? 1_100 : 1_700);
        media.go();
        await flush();
        const [, settled] = trace.find(
            ([event, details]) => event === 'track-playing' && details.autoAdvanceMs !== undefined,
        );
        assert.equal(settled.prefetchedAddress, enabled);
        assert.equal(settled.autoAdvanceMs, enabled ? 100 : 700);
        assert.equal(trace.filter(([event, , id]) => event === 'resolve' && id === '2').length, 1);
        assert.deepEqual(history, ['1', '2']);
    }
});

test('暂停取消正在预取的地址，迟到结果不会覆盖手动选择', async () => {
    let cancelled = false;
    const { player, media, clock, history, trace } = trackPlayer({
        tracks: 3,
        prefetchNextAddress: true,
        provider: ({ quality, musicItem, signal }) => {
            const source = { url: `https://fixture.invalid/${musicItem.id}`, quality };
            if (musicItem.id !== '2') return Promise.resolve(source);
            signal.addEventListener(
                'abort',
                () => {
                    cancelled = true;
                },
                { once: true },
            );
            return clock.after(2_000, source);
        },
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 115, duration: 120 });
    await clock.advance(200);
    assert.ok(trace.some(([event, , id]) => event === 'resolve' && id === '2'));
    player.pause();
    assert.equal(cancelled, true);
    const next = player.playIndex(2);
    await clock.advance(300);
    media.go();
    await next;
    await clock.advance(2_500);
    assert.match(media.source.url, /\/3$/);
    assert.deepEqual(history, ['1', '3']);
});

test('队列筛选保留实际下标、顺序与重复曲目', () => {
    const { filterQueueEntries } = loadModules(virtualClock())(`${trackRoot}/queueSearch.ts`);
    const repeated = { id: '1', platform: 'tx', title: 'Ａ Letter', artist: 'Artist' };
    const queue = [
        { id: '1', platform: 'wy', title: '另一首', artist: 'Artist' },
        repeated,
        { ...repeated, artist: 'Someone else' },
        repeated,
    ];
    assert.deepEqual(
        Array.from(filterQueueEntries(queue, 'letter ａｒｔｉｓｔ'), ({ index }) => index),
        [1, 3],
    );
    assert.deepEqual(
        Array.from(filterQueueEntries(queue, '   '), ({ index }) => index),
        [0, 1, 2, 3],
    );
    assert.equal(filterQueueEntries(queue, '不匹配').length, 0);
});

test('音频规格只根据有效文件头展示，MP3 不推断位深', () => {
    const { parseAudioStreamSpec } = loadModules(virtualClock())(`${trackRoot}/streamSpec.ts`);
    const flac = new Uint8Array(42);
    flac.set(Buffer.from('fLaC'));
    flac[7] = 34;
    flac.set([0x17, 0x70, 0x03, 0x70], 18);
    const lossless = parseAudioStreamSpec(flac);
    assert.equal(lossless.format, 'FLAC');
    assert.equal(lossless.sampleRate, 96_000);
    assert.equal(lossless.bitDepth, 24);
    assert.equal(parseAudioStreamSpec(flac.subarray(0, 21)), null);

    const wav = Buffer.alloc(36);
    wav.write('RIFF', 0);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt32LE(48_000, 24);
    wav.writeUInt16LE(16, 34);
    assert.equal(parseAudioStreamSpec(wav).sampleRate, 48_000);
    assert.equal(parseAudioStreamSpec(wav).bitDepth, 16);

    const mp3 = new Uint8Array(421);
    mp3.set([0xff, 0xfb, 0x90, 0x64]);
    mp3.set([0xff, 0xfb, 0x90, 0x64], 417);
    const compressed = parseAudioStreamSpec(mp3);
    assert.equal(compressed.format, 'MP3');
    assert.equal(compressed.sampleRate, 44_100);
    assert.equal(compressed.bitDepth, undefined);
    assert.equal(parseAudioStreamSpec(mp3.subarray(0, 100)), null);
});

test('音频规格探测只取头部 Range，服务端不支持分段时不读正文', async () => {
    const { probeAudioStreamSpec } = loadModules(virtualClock())(`${trackRoot}/streamSpec.ts`);
    let request;
    let bodyOpened = false;
    const result = await probeAudioStreamSpec(
        'https://fixture.invalid/audio',
        new AbortController().signal,
        async (_url, options) => {
            request = options;
            return {
                status: 200,
                body: {
                    getReader() {
                        bodyOpened = true;
                    },
                },
            };
        },
    );
    assert.equal(result, null);
    assert.equal(request.headers.Range, 'bytes=0-2047');
    assert.equal(request.signal.aborted, true);
    assert.equal(bodyOpened, false);
});

test('暂停恢复和单曲循环复用同一地址，各自等待进度确认', async () => {
    const { player, media, clock, values, trace, PlayerState } = trackPlayer({
        tracks: 1,
        provider: async () => ({ url: 'https://fixture.invalid/music', quality: 'high' }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 37, duration: 180 });
    player.pause();
    player.resume();
    await clock.advance(200);
    assert.equal(values.get('playerState'), PlayerState.Buffering);
    assert.equal(values.get('progress').currentTime, 37);
    media.go();
    await flush();
    values.set('repeatMode', 'loop');
    media.change(PlayerState.Paused);
    media.emit('ended');
    await clock.advance(300);
    assert.equal(values.get('playerState'), PlayerState.Buffering);
    assert.deepEqual(
        trace.filter(([event]) => event === 'seek'),
        [['seek', 0]],
    );
    media.go();
    await flush();
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(trace.filter(([event]) => event === 'resolve').length, 1);
});
