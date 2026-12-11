export const CONTEXT_BRIDGE_KEY = '@infra/qq-account';

/** 与 Rust commands/qq.rs 的 QQ_SESSION_CHANGED 保持一致 */
export const QQ_SESSION_CHANGED = 'QQ_SESSION_CHANGED';

export function isQqSessionChanged(error: unknown): boolean {
    const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
    return message === QQ_SESSION_CHANGED || message.includes(QQ_SESSION_CHANGED);
}

/** 与 Rust 同伴约定的命令名；协议调整时只需改这里 */
export const QQ_COMMANDS = {
    loginOpen: 'qq_login_open',
    loginWait: 'qq_login_wait',
    loginClose: 'qq_login_close',
    session: 'qq_session',
    logout: 'qq_logout',
    recommendations: 'qq_recommendations',
    playlists: 'qq_playlists',
    playlistSongs: 'qq_playlist_songs',
} as const;
