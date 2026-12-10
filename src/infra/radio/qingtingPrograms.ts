import { requestRadioJson } from './request';

const QINGTING_PLAYLIST_ORIGIN = 'https://rapi.qtfm.cn';
const QINGTING_PLAYLIST_TIMEOUT_MS = 6000;
const PROGRAM_REFRESH_MS = 15 * 60_000;
const PROGRAM_RETRY_MS = 2 * 60_000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const CLOCK_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

export interface IQingtingProgram {
    title: string;
    startsAt: number;
    endsAt: number;
}

export interface IQingtingProgramWindow {
    current?: IQingtingProgram;
    next?: IQingtingProgram;
}

interface IQingtingPlaybill {
    title?: unknown;
    start_time?: unknown;
    end_time?: unknown;
    channel_id?: unknown;
    day?: unknown;
}

function getBeijingDate(epochMs: number): Date {
    return new Date(epochMs + BEIJING_OFFSET_MS);
}

/** 蜻蜓节目单按北京时间分日，周日为 1、周一为 2，依次到周六为 7。 */
function getBeijingWeekday(epochMs: number): number {
    return getBeijingDate(epochMs).getUTCDay() + 1;
}

function getBeijingDayStart(epochMs: number, dayOffset: number): number {
    const date = getBeijingDate(epochMs);
    return (
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + dayOffset) -
        BEIJING_OFFSET_MS
    );
}

function parseClockSeconds(value: unknown): number | undefined {
    if (typeof value !== 'string') return undefined;
    const match = CLOCK_PATTERN.exec(value.trim());
    if (!match) return undefined;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] ?? 0);
}

function parseQingtingPlaybill(
    value: unknown,
    channelId: string,
    weekday: number,
    dayStart: number,
): IQingtingProgram {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('蜻蜓 FM 节目条目无效');
    }
    const playbill = value as IQingtingPlaybill;
    if (String(playbill.channel_id) !== channelId) {
        throw new Error('蜻蜓 FM 节目单频道不匹配');
    }
    if (String(playbill.day) !== String(weekday)) {
        throw new Error('蜻蜓 FM 节目单日期不匹配');
    }
    if (
        typeof playbill.title !== 'string' ||
        !playbill.title.trim() ||
        playbill.title.length > 512
    ) {
        throw new Error('蜻蜓 FM 节目单标题无效');
    }
    const startSeconds = parseClockSeconds(playbill.start_time);
    const endSeconds = parseClockSeconds(playbill.end_time);
    if (startSeconds === undefined || endSeconds === undefined || endSeconds <= startSeconds) {
        throw new Error('蜻蜓 FM 节目单时间无效');
    }
    return {
        title: playbill.title.trim(),
        startsAt: dayStart + startSeconds * 1000,
        endsAt: dayStart + endSeconds * 1000,
    };
}

/**
 * 解析今天与明天的蜻蜓节目单。只接受请求中的星期键，避免把其它日期的数据混入窗口。
 * 23:59 是上游真实结束时间，保留它与次日 00:00 之间的空档。
 */
export function parseQingtingPrograms(
    payload: unknown,
    channelId: string,
    now: number,
): IQingtingProgram[] {
    if (!Number.isFinite(now)) throw new Error('蜻蜓 FM 节目单时间无效');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('蜻蜓 FM 节目单响应无效');
    }
    const { errcode, data } = payload as { errcode?: unknown; data?: unknown };
    if (errcode !== 0) throw new Error('蜻蜓 FM 节目单返回错误');
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('蜻蜓 FM 节目单数据无效');
    }

    const todayWeekday = getBeijingWeekday(now);
    const tomorrowWeekday = todayWeekday === 7 ? 1 : todayWeekday + 1;
    const days = [
        { weekday: todayWeekday, dayStart: getBeijingDayStart(now, 0) },
        { weekday: tomorrowWeekday, dayStart: getBeijingDayStart(now, 1) },
    ];
    const programs: IQingtingProgram[] = [];
    for (const { weekday, dayStart } of days) {
        const playbills = (data as Record<string, unknown>)[String(weekday)];
        // 明天尚未发布时仍可显示今天的节目；不为缺失日期推测节目。
        if (weekday === tomorrowWeekday && playbills === undefined) continue;
        if (!Array.isArray(playbills)) {
            throw new Error(`蜻蜓 FM 节目单缺少第 ${weekday} 天数据`);
        }
        for (const playbill of playbills) {
            programs.push(parseQingtingPlaybill(playbill, channelId, weekday, dayStart));
        }
    }
    return programs.sort(
        (left, right) => left.startsAt - right.startsAt || left.endsAt - right.endsAt,
    );
}

/**
 * 只请求当前北京时间今天与明天的节目单，固定走蜻蜓官方域名，不做持久化。
 */
export async function loadQingtingPrograms(
    channelId: string,
    now: number,
    signal: AbortSignal,
): Promise<IQingtingProgram[]> {
    if (!/^[1-9]\d{0,17}$/.test(channelId)) {
        throw new Error('蜻蜓 FM 频道 ID 无效');
    }
    if (!Number.isFinite(now)) throw new Error('蜻蜓 FM 节目单时间无效');
    signal.throwIfAborted();

    const todayWeekday = getBeijingWeekday(now);
    const tomorrowWeekday = todayWeekday === 7 ? 1 : todayWeekday + 1;
    const url = `${QINGTING_PLAYLIST_ORIGIN}/v2/channels/${channelId}/playbills?day=${todayWeekday},${tomorrowWeekday}`;
    const { data } = await requestRadioJson<unknown>(url, {
        timeoutMs: QINGTING_PLAYLIST_TIMEOUT_MS,
        signal,
    });
    signal.throwIfAborted();
    return parseQingtingPrograms(data, channelId, now);
}

/**
 * 当前节目要求 now 落在 [startsAt, endsAt) 内；节目之间的空档不推断当前节目。
 * next 取 now 之后最早开始的一档，因此整点会切到下一档，跨日也能接上次日节目。
 */
export function getQingtingProgramWindow(
    programs: readonly IQingtingProgram[],
    now: number,
): IQingtingProgramWindow {
    if (!Number.isFinite(now)) return {};

    let current: IQingtingProgram | undefined;
    let next: IQingtingProgram | undefined;
    for (const program of programs) {
        if (
            !program ||
            !Number.isFinite(program.startsAt) ||
            !Number.isFinite(program.endsAt) ||
            program.endsAt <= program.startsAt
        ) {
            continue;
        }
        if (program.startsAt <= now && now < program.endsAt) {
            if (
                !current ||
                program.startsAt > current.startsAt ||
                (program.startsAt === current.startsAt && program.endsAt < current.endsAt)
            ) {
                current = program;
            }
            continue;
        }
        if (
            program.startsAt > now &&
            (!next ||
                program.startsAt < next.startsAt ||
                (program.startsAt === next.startsAt && program.endsAt < next.endsAt))
        ) {
            next = program;
        }
    }
    return {
        ...(current ? { current } : {}),
        ...(next ? { next } : {}),
    };
}

/** 仅在当次线路上观察节目边界，切台或停止后撤销请求和定时器。 */
export function observeQingtingPrograms(
    channelId: string,
    onChange: (programWindow: IQingtingProgramWindow) => void,
): () => void {
    const controller = new AbortController();
    let programs: IQingtingProgram[] = [];
    let displayed: IQingtingProgramWindow = {};
    let refreshAt = 0;
    let refreshing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh(now: number) {
        refreshing = true;
        try {
            programs = await loadQingtingPrograms(channelId, now, controller.signal);
            refreshAt = Math.min(Date.now() + PROGRAM_REFRESH_MS, getBeijingDayStart(now, 1));
        } catch {
            programs = [];
            refreshAt = Date.now() + PROGRAM_RETRY_MS;
        } finally {
            refreshing = false;
            if (!controller.signal.aborted) update();
        }
    }

    function update() {
        clearTimeout(timer);
        const now = Date.now();
        const programWindow = getQingtingProgramWindow(programs, now);
        if (programWindow.current !== displayed.current || programWindow.next !== displayed.next) {
            displayed = programWindow;
            onChange(programWindow);
        }
        if (controller.signal.aborted) return;
        if (!refreshing && now >= refreshAt) void refresh(now);
        const nextUpdate = Math.min(
            programWindow.current?.endsAt ?? Infinity,
            programWindow.next?.startsAt ?? Infinity,
            refreshing ? Infinity : refreshAt,
        );
        if (Number.isFinite(nextUpdate)) timer = setTimeout(update, Math.max(1, nextUpdate - now));
    }

    update();
    return () => {
        controller.abort();
        clearTimeout(timer);
    };
}
