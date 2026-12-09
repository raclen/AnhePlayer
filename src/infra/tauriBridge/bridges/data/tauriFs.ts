/**
 * data 层小工具：对 Tauri fs 命令的薄封装（全部容错，不抛出）
 */
import { tauriInvoke } from '../../ipc';
import { joinPath } from './pathUtils';

export async function readTextFile(path: string): Promise<string | null> {
    try {
        const res = await tauriInvoke<string>('fs_read_file', { path, encoding: 'utf-8' });
        return typeof res === 'string' ? res : null;
    } catch {
        return null;
    }
}

export async function writeTextFile(path: string, content: string): Promise<boolean> {
    try {
        await tauriInvoke('fs_write_file', { path, content, isBinary: false });
        return true;
    } catch {
        return false;
    }
}

/** 排他创建空文件以占住路径；返回 false 表示路径已被占用 */
export async function createExclusiveFile(path: string): Promise<boolean> {
    try {
        return !!(await tauriInvoke<boolean>('fs_create_exclusive', { path }));
    } catch {
        return false;
    }
}

/** 读取文件头部字节（用于音频文件头校验）；读取失败返回 null */
export async function readFileHead(path: string, length: number): Promise<Uint8Array | null> {
    try {
        const res = await tauriInvoke<number[]>('fs_read_head', { path, length });
        return Array.isArray(res) ? new Uint8Array(res) : null;
    } catch {
        return null;
    }
}

export async function ensureDir(path: string): Promise<void> {
    if (!path) return;
    try {
        await tauriInvoke('fs_mkdir', { path });
    } catch {
        /* 已存在或创建失败，忽略 */
    }
}

export async function isFile(path: string): Promise<boolean> {
    try {
        return !!(await tauriInvoke<boolean>('fs_is_file', { path }));
    } catch {
        return false;
    }
}

export async function isFolder(path: string): Promise<boolean> {
    try {
        return !!(await tauriInvoke<boolean>('fs_is_folder', { path }));
    } catch {
        return false;
    }
}

export async function removePath(path: string): Promise<void> {
    try {
        await tauriInvoke('fs_remove', { path });
    } catch {
        /* 不存在等情况忽略 */
    }
}

export async function renamePath(src: string, dest: string): Promise<void> {
    await tauriInvoke('fs_rename', { src, dest });
}

/** 当前 userData 目录；原生路径就绪前不允许使用相对目录替代。 */
export function getUserDataDir(): string {
    const ctx = (globalThis as any).globalContext;
    const value = ctx?.appPath?.userData;
    return typeof value === 'string' && value ? value : '';
}

export function getUserDataFile(relativePath: string): string {
    const dir = getUserDataDir();
    return dir ? joinPath(dir, relativePath) : '';
}
