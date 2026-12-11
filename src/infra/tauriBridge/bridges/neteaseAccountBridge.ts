/**
 * Tauri 桥接：neteaseAccount
 *
 * 登录窗口与带 Cookie 的请求在 Rust 侧完成（commands/netease.rs），MUSIC_U 不会进入 JS；
 * 前端负责 WeAPI 加密与业务编排。
 */
import { CONTEXT_BRIDGE_KEY } from '@infra/neteaseAccount/common/constant';
import {
    createNeteaseCore,
    NETEASE_REQUEST_TIMEOUT_MS,
    NeteaseSessionExpired,
    type INeteaseSession,
    type INeteaseTransport,
} from '@infra/neteaseAccount/common/core';
import type { INeteaseAccountBridge, INeteaseAccountStatus } from '@appTypes/infra/neteaseAccount';
import { tauriInvoke } from '../ipc';

interface INeteaseRustSession {
    loggedIn: boolean;
    csrf: string;
    sessionId?: string;
}

/** 登录 Cookie 已存在但资料校验失败时，隔一会再等用户重新登录 */
const LOGIN_RECHECK_DELAY_MS = 1500;

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('网易云请求超时')), ms);
        task.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            },
        );
    });
}

const tauriTransport: INeteaseTransport = {
    async getSession(): Promise<INeteaseSession> {
        const session = await withTimeout(
            tauriInvoke<INeteaseRustSession | null>('netease_session'),
            NETEASE_REQUEST_TIMEOUT_MS + 2000,
        );
        return {
            loggedIn: Boolean(session?.loggedIn),
            csrf: session?.csrf ?? '',
            sessionId: session?.sessionId,
        };
    },

    async request<T>(
        method: 'GET' | 'POST',
        pathWithQuery: string,
        body?: string,
        expectedSessionId?: string,
    ): Promise<T> {
        // Rust 侧 reqwest 也设置了超时，这里再兜一层，避免 IPC 本身卡住时播放无法回退
        const res = await withTimeout(
            tauriInvoke<{ statusCode: number; body: string } | null>('netease_request', {
                method,
                path: pathWithQuery,
                body: body ?? null,
                expectedSessionId: expectedSessionId ?? null,
            }),
            NETEASE_REQUEST_TIMEOUT_MS + 2000,
        ).catch((error: unknown) => {
            if (error === 'NETEASE_SESSION_CHANGED') throw new NeteaseSessionExpired();
            throw new Error('网易云请求失败，请稍后重试');
        });
        if (res?.statusCode === 401) throw new NeteaseSessionExpired();
        if (!res || res.statusCode < 200 || res.statusCode >= 300) {
            throw new Error('网易云请求失败，请稍后重试');
        }
        return JSON.parse(res.body) as T;
    },
};

export function registerNeteaseAccountBridge(): void {
    const core = createNeteaseCore(tauriTransport);
    const listeners = new Set<(status: INeteaseAccountStatus) => void>();
    let loginTask: Promise<'connected' | 'cancelled'> | null = null;
    let accountVersion = 0;
    let signingOut = false;
    const disconnected: INeteaseAccountStatus = { connected: false, profile: null };

    const emit = (status: INeteaseAccountStatus) => {
        for (const listener of listeners) listener(status);
    };

    const getStatus = async (force?: boolean): Promise<INeteaseAccountStatus> => {
        if (signingOut) return disconnected;
        const version = accountVersion;
        try {
            const verified = await core.getProfile(force);
            if (version !== accountVersion || !verified) return disconnected;
            return { connected: true, profile: verified.profile, sessionId: verified.sessionId };
        } catch {
            if (version !== accountVersion) return disconnected;
            return { ...disconnected, unavailable: true };
        }
    };

    const runLogin = async (): Promise<'connected' | 'cancelled'> => {
        const version = ++accountVersion;
        core.clearCache();
        await tauriInvoke('netease_login_open');
        try {
            // 轮询放在 Rust 侧：登录窗口遮住主窗口时，页面计时器可能被节流
            while (
                version === accountVersion &&
                (await tauriInvoke<boolean>('netease_login_wait'))
            ) {
                if (version !== accountVersion) return 'cancelled';
                const status = await getStatus(true);
                if (version !== accountVersion) return 'cancelled';
                if (status.connected) {
                    emit(status);
                    return 'connected';
                }
                await new Promise((resolve) => setTimeout(resolve, LOGIN_RECHECK_DELAY_MS));
            }
            return 'cancelled';
        } finally {
            await tauriInvoke('netease_login_close').catch(() => {});
        }
    };

    async function withPrivateData<T>(request: () => Promise<T>): Promise<T> {
        if (signingOut) throw new NeteaseSessionExpired();
        const version = accountVersion;
        try {
            const result = await request();
            if (version !== accountVersion) throw new NeteaseSessionExpired();
            return result;
        } catch (error) {
            if (error instanceof NeteaseSessionExpired && version === accountVersion) {
                core.clearCache();
                const current = await getStatus(true);
                if (version === accountVersion && !current.unavailable) emit(current);
            }
            throw error;
        }
    }

    const mod: INeteaseAccountBridge = {
        getStatus,

        openLogin: () => {
            if (loginTask) {
                // 已在登录中：把登录窗口提到前台，复用同一个任务
                void tauriInvoke('netease_login_open').catch(() => {});
                return loginTask;
            }
            if (signingOut) return Promise.resolve('cancelled');
            loginTask = runLogin().finally(() => {
                loginTask = null;
            });
            return loginTask;
        },

        closeLogin: async () => {
            if (!loginTask) return;
            accountVersion++;
            await tauriInvoke('netease_login_close');
        },

        logout: async () => {
            accountVersion++;
            signingOut = true;
            core.clearCache();
            emit(disconnected);
            try {
                await tauriInvoke('netease_logout');
                return true;
            } finally {
                signingOut = false;
            }
        },

        getDailyRecommendSongs: (sessionId) =>
            withPrivateData(() => core.getDailyRecommendSongs(sessionId)),
        getPrivateRadarSongs: (sessionId) =>
            withPrivateData(() => core.getPrivateRadarSongs(sessionId)),
        getUserPlaylists: (sessionId, offset) =>
            withPrivateData(() => core.getUserPlaylists(sessionId, offset)),
        getPlaylistDetail: (sessionId, playlistId) =>
            withPrivateData(() => core.getPlaylistDetail(sessionId, playlistId)),
        getPlaylistSongs: (sessionId, ids) =>
            withPrivateData(() => core.getPlaylistSongs(sessionId, ids)),
        getMusicUrl: (songId, quality) => core.getMusicUrl(songId, quality),
        getLyric: (songId) => core.getLyric(songId),

        onStatusChanged: (callback) => {
            listeners.add(callback);
            return () => {
                listeners.delete(callback);
            };
        },
    };

    (window as any)[CONTEXT_BRIDGE_KEY] = mod;
}
