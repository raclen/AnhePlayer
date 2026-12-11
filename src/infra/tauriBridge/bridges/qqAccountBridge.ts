/**
 * Tauri 桥接：QQ 音乐账号
 *
 * 登录窗口与 Cookie 由 Rust 侧持有，前端只拿到展示用的资料。
 * `qq_login_wait` 由原生侧完成等待，单次返回账号资料或 null；
 * 所有列表请求都带 expectedUserId，原生侧拒绝跨账号请求，
 * 渲染层再叠加会话代数/请求序号，双重阻止旧数据回填。
 */
import {
    CONTEXT_BRIDGE_KEY,
    isQqSessionChanged,
    QQ_COMMANDS,
    QQ_SESSION_CHANGED,
} from '@infra/qqAccount/common/constant';
import {
    normalizeQqPlaylistPage,
    normalizeQqPlaylistSongs,
    normalizeQqProfile,
    normalizeQqSongs,
} from '@infra/qqAccount/common/normalize';
import type {
    IQqAccountBridge,
    IQqAccountStatus,
    IQqPlaylistPage,
    IQqPlaylistSongs,
    IQqPlaylistsParams,
    IQqPlaylistSongsParams,
} from '@appTypes/infra/qqAccount';
import { tauriInvoke } from '../ipc';

const DISCONNECTED: IQqAccountStatus = { connected: false, profile: null };

export function registerQqAccountBridge(): void {
    const listeners = new Set<(status: IQqAccountStatus) => void>();
    let cachedStatus: IQqAccountStatus = DISCONNECTED;
    let loginTask: Promise<'connected' | 'cancelled'> | null = null;
    let generation = 0;
    let statusSequence = 0;
    let signingOut = false;

    const emit = (status: IQqAccountStatus) => {
        // 登录/退出广播优先于在途查询，迟到的读取或失败回退不能覆盖新状态。
        statusSequence++;
        cachedStatus = status;
        for (const listener of listeners) {
            try {
                listener(status);
            } catch {
                // 单个监听器异常不能让账号状态广播中断；不记录原生错误明细。
            }
        }
    };

    const readSession = async (
        fallback = cachedStatus,
        force = false,
    ): Promise<IQqAccountStatus> => {
        try {
            const profile = normalizeQqProfile(
                await tauriInvoke<unknown>(QQ_COMMANDS.session, { force }),
            );
            return profile ? { connected: true, profile } : DISCONNECTED;
        } catch {
            // 读取本地 Cookie 会话失败时保留上次状态，避免页面闪回登录引导。
            // 不在前端记录原生错误明细。
            return fallback;
        }
    };

    const refreshStatus = async (force = false): Promise<IQqAccountStatus> => {
        if (signingOut) return DISCONNECTED;
        const started = generation;
        const sequence = ++statusSequence;
        const status = await readSession(cachedStatus, force);
        if (started !== generation || sequence !== statusSequence) return cachedStatus;
        cachedStatus = status;
        return status;
    };

    /**
     * 原生侧检测到账号/会话与 expectedUserId 不匹配时返回 QQ_SESSION_CHANGED。
     * 这里先重新读取会话并广播最新状态，再抛出稳定错误码供页面刷新/清空列表；
     * 不把原生错误正文传给 UI 或日志。
     */
    const invokeWithSessionGuard = async <T>(
        command: string,
        args?: Record<string, unknown>,
    ): Promise<T> => {
        if (signingOut) throw new Error(QQ_SESSION_CHANGED);
        const started = generation;
        try {
            const result = await tauriInvoke<T>(command, args);
            if (started !== generation) throw new Error(QQ_SESSION_CHANGED);
            return result;
        } catch (error) {
            if (isQqSessionChanged(error)) {
                if (started === generation) {
                    const current = await readSession(DISCONNECTED, true);
                    if (started === generation) emit(current);
                }
                throw new Error(QQ_SESSION_CHANGED);
            }
            throw new Error('QQ 音乐账号数据暂不可用');
        }
    };

    const runLogin = async (): Promise<'connected' | 'cancelled'> => {
        const started = ++generation;
        try {
            await tauriInvoke(QQ_COMMANDS.loginOpen);
            if (started !== generation) return 'cancelled';
            // 原生侧已负责轮询窗口/Cookie，单次等待即可拿到资料或 null。
            const profile = normalizeQqProfile(await tauriInvoke<unknown>(QQ_COMMANDS.loginWait));
            if (started !== generation) return 'cancelled';
            if (profile) {
                emit({ connected: true, profile });
                return 'connected';
            }

            // 未拿到已验证资料就取消，保留已有状态，不用额外资料查询拖住关窗反馈。
            return 'cancelled';
        } finally {
            await tauriInvoke(QQ_COMMANDS.loginClose).catch(() => {});
        }
    };

    const mod: IQqAccountBridge = {
        getStatus: refreshStatus,

        openLogin: () => {
            if (signingOut) return Promise.resolve('cancelled');
            if (loginTask) {
                void tauriInvoke(QQ_COMMANDS.loginOpen, { focusExisting: true }).catch(() => {});
                return loginTask;
            }
            loginTask = runLogin().finally(() => {
                loginTask = null;
            });
            return loginTask;
        },

        logout: async () => {
            generation++;
            signingOut = true;
            emit(DISCONNECTED);
            try {
                await tauriInvoke(QQ_COMMANDS.logout);
                return true;
            } finally {
                signingOut = false;
            }
        },

        getRecommendations: async (expectedUserId: string) => {
            const raw = await invokeWithSessionGuard<unknown>(QQ_COMMANDS.recommendations, {
                expectedUserId,
            });
            return normalizeQqSongs(raw);
        },

        getPlaylists: async (params: IQqPlaylistsParams): Promise<IQqPlaylistPage> => {
            const raw = await invokeWithSessionGuard<unknown>(QQ_COMMANDS.playlists, {
                collected: params.collected,
                offset: params.offset,
                expectedUserId: params.expectedUserId,
            });
            return normalizeQqPlaylistPage(raw);
        },

        getPlaylistSongs: async (params: IQqPlaylistSongsParams): Promise<IQqPlaylistSongs> => {
            const raw = await invokeWithSessionGuard<unknown>(QQ_COMMANDS.playlistSongs, {
                playlistId: params.playlistId,
                offset: params.offset,
                expectedUserId: params.expectedUserId,
            });
            return normalizeQqPlaylistSongs(raw);
        },

        onStatusChanged: (callback) => {
            listeners.add(callback);
            return () => {
                listeners.delete(callback);
            };
        },
    };

    (window as any)[CONTEXT_BRIDGE_KEY] = mod;
}
