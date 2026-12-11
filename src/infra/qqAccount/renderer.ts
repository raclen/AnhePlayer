import { useState, useEffect, useCallback, useRef } from 'react';
import { CONTEXT_BRIDGE_KEY } from './common/constant';
import type {
    IQqAccountBridge,
    IQqAccountStatus,
    IQqPlaylistPage,
    IQqPlaylistSongs,
    IQqPlaylistsParams,
    IQqPlaylistSongsParams,
    QqLoginMethod,
} from '@appTypes/infra/qqAccount';

// Tauri bridge 在入口模块加载时同步注入
const mod = (typeof window !== 'undefined'
    ? (window as any)[CONTEXT_BRIDGE_KEY]
    : undefined) as unknown as IQqAccountBridge | undefined;

const DISCONNECTED: IQqAccountStatus = { connected: false, profile: null };

class QqAccountRenderer {
    public async getStatus(force?: boolean): Promise<IQqAccountStatus> {
        if (!mod) return DISCONNECTED;
        return mod.getStatus(force);
    }

    public async openLogin(method: QqLoginMethod = 'web'): Promise<'connected' | 'cancelled'> {
        if (!mod) return 'cancelled';
        return mod.openLogin(method);
    }

    public async logout(): Promise<boolean> {
        if (!mod) return false;
        return mod.logout();
    }

    public async getRecommendations(expectedUserId: string): Promise<IMusic.IMusicItem[]> {
        if (!mod) return [];
        return mod.getRecommendations(expectedUserId);
    }

    public async getPlaylists(params: IQqPlaylistsParams): Promise<IQqPlaylistPage> {
        if (!mod) return { items: [], nextOffset: null };
        return mod.getPlaylists(params);
    }

    public async getPlaylistSongs(params: IQqPlaylistSongsParams): Promise<IQqPlaylistSongs> {
        if (!mod) return { songs: [], nextOffset: null };
        return mod.getPlaylistSongs(params);
    }

    public onStatusChanged(callback: (status: IQqAccountStatus) => void): () => void {
        if (!mod) return () => {};
        return mod.onStatusChanged(callback);
    }
}

const qqAccount = new QqAccountRenderer();
export default qqAccount;

/**
 * React Hook: 监听 QQ 音乐账号状态。
 * refresh 会在需要时重新读取 Rust 侧 Cookie 会话，并更新本 Hook 的状态。
 */
export function useQqAccountStatus() {
    const [status, setStatus] = useState<IQqAccountStatus>(DISCONNECTED);
    const requestId = useRef(0);

    const refresh = useCallback(async (force = true) => {
        const id = ++requestId.current;
        const next = await qqAccount.getStatus(force);
        if (id === requestId.current) setStatus(next);
        return next;
    }, []);

    useEffect(() => {
        const unsub = qqAccount.onStatusChanged((newStatus) => {
            requestId.current++;
            setStatus(newStatus);
        });
        void refresh(false);

        return () => {
            requestId.current++;
            unsub();
        };
    }, [refresh]);

    return { status, refresh };
}
