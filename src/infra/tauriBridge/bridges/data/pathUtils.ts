/** 跨平台路径工具（renderer 无 node:path） */

/**
 * 宿主平台标识，统一为 Node 的取值：'win32' | 'darwin' | 'linux'。
 * 优先取 Rust 回填的 globalContext.platform，尚未就绪时退回 UA 判断。
 */
export function hostPlatform(): string {
    const platform = globalThis.globalContext?.platform as string | undefined;
    if (platform) {
        if (platform === 'windows') return 'win32';
        if (platform === 'macos') return 'darwin';
        return platform;
    }
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    if (/Windows/i.test(ua)) return 'win32';
    if (/Mac OS X|Macintosh/i.test(ua)) return 'darwin';
    return 'linux';
}

export function isMacHost(): boolean {
    return hostPlatform() === 'darwin';
}

export function isWindowsHost(): boolean {
    const platform = globalThis.globalContext?.platform as string | undefined;
    if (platform) return platform === 'win32' || platform === 'windows';
    return typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
}

export function pathSeparator(): '\\' | '/' {
    return isWindowsHost() ? '\\' : '/';
}

/** 拼接目录与文件名。POSIX 反斜杠是文件名正文，不是分隔符。 */
export function joinPath(dir: string, name: string): string {
    if (!dir) return name;
    return isWindowsHost()
        ? dir.replace(/[\\/]+$/, '') + '\\' + name
        : dir.replace(/\/+$/, '') + '/' + name;
}

export function isAbsolutePath(p: string): boolean {
    return isWindowsHost() ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(p) : p.startsWith('/');
}

/** 保留目录末尾的分隔符，便于拼接同名封面和歌词。 */
export function splitPath(p: string): { dir: string; base: string } {
    const slash = p.lastIndexOf('/');
    const idx = isWindowsHost() ? Math.max(slash, p.lastIndexOf('\\')) : slash;
    return { dir: p.slice(0, idx + 1), base: p.slice(idx + 1) };
}

/** 取父目录（保留原始分隔符） */
export function dirnameOf(p: string): string {
    const { dir } = splitPath(p);
    return dir === '/' || (isWindowsHost() && /^[a-z]:[\\/]$/i.test(dir)) ? dir : dir.slice(0, -1);
}

export function baseNameOf(p: string): string {
    return splitPath(p).base;
}

export function baseNameNoExt(p: string): string {
    const base = baseNameOf(p);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(0, dot) : base;
}

/** 扩展名（含点，小写）；无扩展名返回空串 */
export function extOf(p: string): string {
    const base = baseNameOf(p);
    const dot = base.lastIndexOf('.');
    return dot >= 0 ? base.slice(dot).toLowerCase() : '';
}

/** 仅沿用 Windows 的大小写折叠；macOS 也可能使用大小写敏感的卷。 */
export function pathKey(p: string): string {
    if (isWindowsHost()) return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return p.replace(/\/+$/, '') || (p.startsWith('/') ? '/' : '');
}

/** 为持久化的本地歌曲生成 file URL；播放仍使用 Tauri asset 协议。 */
export function fileUrlFromPath(p: string): string {
    const windows = isWindowsHost();
    const norm = windows ? p.replace(/\\/g, '/') : p;
    const encoded = norm
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
    if (windows && /^[A-Za-z]:/.test(norm)) {
        return 'file:///' + encoded.replace(/^([A-Za-z])%3A/, '$1:');
    }
    if (windows && norm.startsWith('//')) {
        // localhost 作 URL 主机时表示本地磁盘，UNC 路径则保留两个前导斜杠。
        return /^\/\/localhost\//i.test(norm) ? 'file://' + encoded : 'file:' + encoded;
    }
    return 'file://' + (encoded.startsWith('/') ? encoded : `/${encoded}`);
}

export function fileUrlToPath(fileUrl: string): string {
    if (!fileUrl.startsWith('file://')) return fileUrl;
    // 旧版保存的 URL 未编码 # 和 ?，不能用 URL API 截断文件名。
    const [, host, pathname] = /^file:\/\/([^/]*)(\/.*)$/s.exec(fileUrl) ?? [];
    if (!pathname) throw new TypeError('Invalid file URL');
    const path = decodeURIComponent(pathname);
    const localHost = !host || host.toLowerCase() === 'localhost';
    if (isWindowsHost()) {
        const native = localHost ? path.replace(/^\/(?=[a-z]:)/i, '') : `//${host}${path}`;
        return native.replace(/\//g, '\\');
    }
    if (!localHost) throw new TypeError('Non-local file URL');
    return path;
}
