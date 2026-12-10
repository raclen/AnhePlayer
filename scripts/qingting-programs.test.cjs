const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const modulePath = resolve(__dirname, '../src/infra/radio/qingtingPrograms.ts');
const CHANNEL_ID = '4804';
// 2026-01-01 12:00（北京时间，周四 day=5）。
const NOW = Date.UTC(2026, 0, 1, 4, 0, 0);

function beijingTime(dayOffset, hour, minute = 0, second = 0) {
    return Date.UTC(2026, 0, 1 + dayOffset, hour - 8, minute, second);
}

function playbill(title, startTime, endTime, day, channelId = Number(CHANNEL_ID)) {
    return {
        title,
        start_time: startTime,
        end_time: endTime,
        day,
        channel_id: channelId,
    };
}

function samplePayload() {
    return {
        errcode: 0,
        data: {
            5: [
                playbill('青声少语', '22:30:00', '23:59:00', 5),
                playbill('金燕子点歌台', '14:00:00', '16:30:00', 5),
                playbill('歌声飞扬', '16:30:00', '17:30:00', 5),
            ],
            6: [playbill('都市夜归人', '00:00:00', '00:30:00', 6)],
        },
    };
}

function loadQingting(stubs = {}) {
    const module = { exports: {} };
    const compiled = ts.transpileModule(readFileSync(modulePath, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const resolvedStubs = {
        './request': {
            requestRadioJson: async () => {
                throw new Error('未预期请求');
            },
        },
        ...stubs,
    };
    runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, {
        filename: modulePath,
    })(module, module.exports, (name) => {
        if (Object.hasOwn(resolvedStubs, name)) return resolvedStubs[name];
        throw new Error(`Unexpected import: ${name}`);
    });
    return module.exports;
}

function requestStub(payload, calls = []) {
    return {
        requestRadioJson: async (url, options) => {
            calls.push({ url, options });
            return {
                data: typeof payload === 'function' ? payload() : structuredClone(payload),
                canCache: false,
            };
        },
    };
}

function samplePrograms() {
    const { loadQingtingPrograms } = loadQingting({ './request': requestStub(samplePayload()) });
    return loadQingtingPrograms(CHANNEL_ID, NOW, new AbortController().signal);
}

test('加载周四、周五节目单：固定域名、只请求一次并按时间排序', async () => {
    const calls = [];
    const { loadQingtingPrograms } = loadQingting({
        './request': requestStub(samplePayload(), calls),
    });

    const programs = await loadQingtingPrograms(CHANNEL_ID, NOW, new AbortController().signal);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://rapi.qtfm.cn/v2/channels/4804/playbills?day=5,6');
    assert.equal(calls[0].options.timeoutMs > 0, true);
    assert.equal(typeof calls[0].options.signal.throwIfAborted, 'function');
    assert.deepEqual(programs, [
        {
            title: '金燕子点歌台',
            startsAt: beijingTime(0, 14),
            endsAt: beijingTime(0, 16, 30),
        },
        {
            title: '歌声飞扬',
            startsAt: beijingTime(0, 16, 30),
            endsAt: beijingTime(0, 17, 30),
        },
        {
            title: '青声少语',
            startsAt: beijingTime(0, 22, 30),
            endsAt: beijingTime(0, 23, 59),
        },
        {
            title: '都市夜归人',
            startsAt: beijingTime(1, 0),
            endsAt: beijingTime(1, 0, 30),
        },
    ]);
});

test('按北京时间判断星期，UTC 跨日仍请求周四和周五', async () => {
    const calls = [];
    const { loadQingtingPrograms } = loadQingting({
        './request': requestStub(samplePayload(), calls),
    });
    const utcCrossDay = Date.UTC(2025, 11, 31, 16, 30);

    const programs = await loadQingtingPrograms(
        CHANNEL_ID,
        utcCrossDay,
        new AbortController().signal,
    );

    assert.equal(calls[0].url, 'https://rapi.qtfm.cn/v2/channels/4804/playbills?day=5,6');
    assert.equal(programs[0].startsAt, beijingTime(0, 14));
});

test('周六请求 day=7,1，周日回绕到 1', async () => {
    const calls = [];
    const { loadQingtingPrograms } = loadQingting({
        './request': requestStub(
            {
                errcode: 0,
                data: {
                    7: [playbill('周六末档', '23:00:00', '23:59:00', 7)],
                    1: [playbill('周日首档', '00:00:00', '01:00:00', 1)],
                },
            },
            calls,
        ),
    });
    const saturdayNoon = Date.UTC(2026, 0, 3, 4, 0, 0);

    const programs = await loadQingtingPrograms(
        CHANNEL_ID,
        saturdayNoon,
        new AbortController().signal,
    );

    assert.equal(calls[0].url, 'https://rapi.qtfm.cn/v2/channels/4804/playbills?day=7,1');
    assert.deepEqual(
        programs.map(({ title, startsAt }) => [title, startsAt]),
        [
            ['周六末档', beijingTime(2, 23)],
            ['周日首档', beijingTime(3, 0)],
        ],
    );
});

test('有效空节目单返回空数组', async () => {
    const { loadQingtingPrograms } = loadQingting({
        './request': requestStub({ errcode: 0, data: { 5: [], 6: [] } }),
    });

    assert.deepEqual(await loadQingtingPrograms(CHANNEL_ID, NOW, new AbortController().signal), []);
});

const malformedCases = [
    ['接口错误码', { errcode: 1, data: { 5: [], 6: [] } }, /返回错误/],
    ['缺少今天', { errcode: 0, data: { 6: [] } }, /缺少第 5 天/],
    [
        '频道不匹配',
        { errcode: 0, data: { 5: [playbill('错台', '14:00:00', '15:00:00', 5, 4805)], 6: [] } },
        /频道不匹配/,
    ],
    [
        '日期不匹配',
        { errcode: 0, data: { 5: [playbill('错日', '14:00:00', '15:00:00', 6)], 6: [] } },
        /日期不匹配/,
    ],
    [
        '非法时刻',
        { errcode: 0, data: { 5: [playbill('越界', '23:30:00', '24:00:00', 5)], 6: [] } },
        /时间无效/,
    ],
    [
        '结束早于开始',
        { errcode: 0, data: { 5: [playbill('倒序', '16:30:00', '14:00:00', 5)], 6: [] } },
        /时间无效/,
    ],
    [
        '空标题',
        { errcode: 0, data: { 5: [playbill('   ', '14:00:00', '15:00:00', 5)], 6: [] } },
        /标题无效/,
    ],
];

for (const [name, payload, pattern] of malformedCases) {
    test(`拒绝${name}的节目单`, async () => {
        const { loadQingtingPrograms } = loadQingting({
            './request': requestStub(payload),
        });

        await assert.rejects(
            loadQingtingPrograms(CHANNEL_ID, NOW, new AbortController().signal),
            pattern,
        );
    });
}

test('已取消的信号不会发起请求', async () => {
    let called = false;
    const { loadQingtingPrograms } = loadQingting({
        './request': {
            requestRadioJson: async () => {
                called = true;
                return { data: samplePayload(), canCache: false };
            },
        },
    });
    const controller = new AbortController();
    controller.abort(new Error('取消节目单'));

    await assert.rejects(loadQingtingPrograms(CHANNEL_ID, NOW, controller.signal), /取消节目单/);
    assert.equal(called, false);
});

test('非法频道 ID 不会拼进请求地址', async () => {
    let called = false;
    const { loadQingtingPrograms } = loadQingting({
        './request': {
            requestRadioJson: async () => {
                called = true;
                return { data: samplePayload(), canCache: false };
            },
        },
    });

    await assert.rejects(
        loadQingtingPrograms('../4804', NOW, new AbortController().signal),
        /频道 ID 无效/,
    );
    assert.equal(called, false);
});

test('节目窗口：开始时刻算当前，结束时刻切下一档', async () => {
    const programs = await samplePrograms();
    const { getQingtingProgramWindow } = loadQingting();

    const before = getQingtingProgramWindow(programs, beijingTime(0, 13, 59, 59));
    assert.equal(before.current, undefined);
    assert.equal(before.next.title, '金燕子点歌台');

    const start = getQingtingProgramWindow(programs, beijingTime(0, 14));
    assert.equal(start.current.title, '金燕子点歌台');
    assert.equal(start.next.title, '歌声飞扬');

    const lastSecond = getQingtingProgramWindow(programs, beijingTime(0, 16, 29, 59));
    assert.equal(lastSecond.current.title, '金燕子点歌台');

    const boundary = getQingtingProgramWindow(programs, beijingTime(0, 16, 30));
    assert.equal(boundary.current.title, '歌声飞扬');
    assert.equal(boundary.next.title, '青声少语');
});

test('节目窗口：空档不猜当前，23:59 结束后接次日 00:00', async () => {
    const programs = await samplePrograms();
    const { getQingtingProgramWindow } = loadQingting();

    const gap = getQingtingProgramWindow(programs, beijingTime(0, 17, 30));
    assert.equal(gap.current, undefined);
    assert.equal(gap.next.title, '青声少语');

    const beforeEnd = getQingtingProgramWindow(programs, beijingTime(0, 23, 58));
    assert.equal(beforeEnd.current.title, '青声少语');
    assert.equal(beforeEnd.next.title, '都市夜归人');

    const atEnd = getQingtingProgramWindow(programs, beijingTime(0, 23, 59));
    assert.equal(atEnd.current, undefined);
    assert.equal(atEnd.next.title, '都市夜归人');

    const afterEnd = getQingtingProgramWindow(programs, beijingTime(0, 23, 59, 30));
    assert.equal(afterEnd.current, undefined);
    assert.equal(afterEnd.next.title, '都市夜归人');

    const nextDay = getQingtingProgramWindow(programs, beijingTime(1, 0));
    assert.equal(nextDay.current.title, '都市夜归人');
    assert.equal(nextDay.next, undefined);

    const finished = getQingtingProgramWindow(programs, beijingTime(1, 0, 30));
    assert.deepEqual(finished, {});
});

test('节目窗口不依赖输入顺序，已播完的节目不会成为当前', async () => {
    const programs = await samplePrograms();
    const { getQingtingProgramWindow } = loadQingting();
    const reversed = [...programs].reverse();

    const current = getQingtingProgramWindow(reversed, beijingTime(0, 15));
    assert.equal(current.current.title, '金燕子点歌台');
    assert.equal(current.next.title, '歌声飞扬');

    const ended = getQingtingProgramWindow(reversed, beijingTime(0, 17, 30));
    assert.equal(ended.current, undefined);
    assert.equal(ended.next.title, '青声少语');
});

test('明天尚未发布时仍显示今天的节目', () => {
    const data = samplePayload();
    delete data.data[6];
    const { parseQingtingPrograms, getQingtingProgramWindow } = loadQingting();
    const programs = parseQingtingPrograms(data, CHANNEL_ID, NOW);
    const { current, next } = getQingtingProgramWindow(programs, beijingTime(0, 23));
    assert.equal(current.title, '青声少语');
    assert.equal(next, undefined);
});

test('节目更新定时器到点切档，不重新取流或节目单', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: beijingTime(0, 16, 29, 59) });
    const calls = [];
    const seen = [];
    const { observeQingtingPrograms } = loadQingting({
        './request': requestStub(samplePayload(), calls),
    });
    const stop = observeQingtingPrograms(CHANNEL_ID, (entry) => seen.push(entry.current?.title));
    t.after(stop);
    await new Promise(setImmediate);
    assert.deepEqual(seen, ['金燕子点歌台']);
    t.mock.timers.tick(1000);
    assert.deepEqual(seen, ['金燕子点歌台', '歌声飞扬']);
    stop();
    t.mock.timers.tick(60 * 60_000);
    assert.equal(calls.length, 1);
});

test('切台后忽略已经开始请求但晚到的节目单', async () => {
    let resolveRequest;
    let signal;
    const { observeQingtingPrograms } = loadQingting({
        './request': {
            requestRadioJson: (_url, options) => {
                signal = options.signal;
                return new Promise((resolve) => {
                    resolveRequest = resolve;
                });
            },
        },
    });
    const seen = [];
    const stop = observeQingtingPrograms(CHANNEL_ID, (entry) => seen.push(entry));
    stop();
    assert.equal(signal.aborted, true);
    resolveRequest({ data: samplePayload() });
    await new Promise(setImmediate);
    assert.deepEqual(seen, []);
});
