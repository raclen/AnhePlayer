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
} = {}) {
    const clock = virtualClock();
    const PlayerState = { None: 0, Playing: 1, Paused: 2, Buffering: 3 };
    const ErrorReason = { EmptyResource: 0 };
    const atoms = Object.fromEntries(
        [
            'currentMusic',
            'playerState',
            'playbackSource',
            'quality',
            'progress',
            'speed',
            'repeatMode',
        ].map((key) => [`${key}Atom`, key]),
    );
    const values = new Map([
        ['quality', 'high'],
        ['speed', 1],
        ['progress', { currentTime: 0, duration: Infinity }],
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
            getConfigByKey: (key) => (key === 'playMusic.playError' ? policy : undefined),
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
    return { player, media, clock, values, kv, trace, history, PlayerState, ErrorReason };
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
    assert.equal(values.get('quality'), 'high');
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
    assert.equal(kv.get('player.currentQuality'), 'standard');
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
    assert.equal(values.get('quality'), 'standard');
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
