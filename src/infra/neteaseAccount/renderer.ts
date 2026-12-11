import { useState, useEffect, useCallback, useRef } from 'react';
import { CONTEXT_BRIDGE_KEY } from './common/constant';
import type {
    INeteaseAccountBridge,
    INeteaseAccountStatus,
    INeteaseMediaSource,
    INeteaseLyricResult,
    INeteaseRadarResult,
    INeteasePlaylistPage,
    INeteasePlaylistDetail,
} from '@appTypes/infra/neteaseAccount';

// Tauri bridge 在入口模块加载时同步注入
const mod = (typeof window !== 'undefined'
    ? (window as any)[CONTEXT_BRIDGE_KEY]
    : undefined) as unknown as INeteaseAccountBridge | undefined;

class NeteaseAccountRenderer {
    public async getStatus(force?: boolean): Promise<INeteaseAccountStatus> {
        if (!mod) return { connected: false, profile: null };
        return mod.getStatus(force);
    }

    public async openLogin(): Promise<'connected' | 'cancelled'> {
        if (!mod) return 'cancelled';
        return mod.openLogin();
    }

    public async logout(): Promise<boolean> {
        if (!mod) return false;
        return mod.logout();
    }

    public async closeLogin(): Promise<void> {
        await mod?.closeLogin();
    }

    public async getDailyRecommendSongs(sessionId: string): Promise<IMusic.IMusicItem[]> {
        if (!mod) throw new Error('网易云账号服务不可用');
        return mod.getDailyRecommendSongs(sessionId);
    }

    public async getPrivateRadarSongs(sessionId: string): Promise<INeteaseRadarResult> {
        if (!mod) throw new Error('网易云账号服务不可用');
        return mod.getPrivateRadarSongs(sessionId);
    }

    public async getUserPlaylists(
        sessionId: string,
        offset: number,
    ): Promise<INeteasePlaylistPage> {
        if (!mod) throw new Error('网易云账号服务不可用');
        return mod.getUserPlaylists(sessionId, offset);
    }

    public async getPlaylistDetail(
        sessionId: string,
        playlistId: string,
    ): Promise<INeteasePlaylistDetail> {
        if (!mod) throw new Error('网易云账号服务不可用');
        return mod.getPlaylistDetail(sessionId, playlistId);
    }

    public async getPlaylistSongs(sessionId: string, ids: string[]): Promise<IMusic.IMusicItem[]> {
        if (!mod) throw new Error('网易云账号服务不可用');
        return mod.getPlaylistSongs(sessionId, ids);
    }

    public async getMusicUrl(
        songId: string,
        quality?: IMusic.IQualityKey,
    ): Promise<INeteaseMediaSource | null> {
        if (!mod) return null;
        return mod.getMusicUrl(songId, quality);
    }

    public async getLyric(songId: string): Promise<INeteaseLyricResult | null> {
        if (!mod) return null;
        return mod.getLyric(songId);
    }

    public onStatusChanged(callback: (status: INeteaseAccountStatus) => void): () => void {
        if (!mod) return () => {};
        return mod.onStatusChanged(callback);
    }
}

const neteaseAccount = new NeteaseAccountRenderer();
export default neteaseAccount;

/**
 * React Hook: 监听网易云音乐账号状态
 */
export function useNeteaseAccountStatus() {
    const [status, setStatus] = useState<INeteaseAccountStatus & { loading?: boolean }>({
        connected: false,
        profile: null,
        loading: true,
    });
    const sequence = useRef(0);
    const refresh = useCallback(async (force?: boolean) => {
        const id = ++sequence.current;
        const current = await neteaseAccount.getStatus(force);
        if (id === sequence.current) setStatus(current);
    }, []);

    useEffect(() => {
        const unsub = neteaseAccount.onStatusChanged((newStatus) => {
            sequence.current++;
            setStatus(newStatus);
        });
        void refresh();

        return () => {
            sequence.current++;
            unsub();
        };
    }, [refresh]);

    return { status, refresh };
}
