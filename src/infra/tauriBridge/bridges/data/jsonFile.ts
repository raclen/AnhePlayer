/**
 * data 层：JSON 文件存储（惰性加载 + 防抖落盘）
 *
 * - 首次 load 前等待 globalContext 就绪（Rust 回填真实 userData 路径），
 *   无真实路径时不初始化空数据，以免之后覆盖已有文件
 * - 文件损坏时回退默认值（不覆盖原文件，下一次落盘重建）
 */
import { whenGlobalContextReady } from '../globalContext';
import { dirnameOf } from './pathUtils';
import { ensureDir, readTextFile, writeTextFile } from './tauriFs';

export class JsonFileStore<T extends object> {
    private data: T | null = null;
    private loadPromise: Promise<T> | null = null;
    private saveTimer: ReturnType<typeof setTimeout> | null = null;
    private dirty = false;
    private pendingWrite = Promise.resolve();

    constructor(
        private readonly resolvePath: () => string,
        private readonly createDefault: () => T,
    ) {}

    async load(): Promise<T> {
        if (this.data) return this.data;
        if (!this.loadPromise) {
            this.loadPromise = this.doLoad().catch((error) => {
                this.loadPromise = null;
                throw error;
            });
        }
        return this.loadPromise;
    }

    /** 等待旧写入结束并原子落盘成功后，才切换到准备好的新数据。调用方须暂停并发修改。 */
    async replaceData(next: T): Promise<void> {
        this.get();
        return this.queueWrite(async () => {
            await this.writeData(next);
            this.data = next;
            this.loadPromise = null;
            this.dirty = false;
            if (this.saveTimer) {
                clearTimeout(this.saveTimer);
                this.saveTimer = null;
            }
        });
    }

    private async doLoad(): Promise<T> {
        await whenGlobalContextReady();
        const path = this.resolvePath();
        if (!path) {
            throw new Error('用户数据目录尚未就绪');
        }
        const raw = await readTextFile(path);
        if (raw) {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    this.data = { ...this.createDefault(), ...parsed };
                    return this.data;
                }
            } catch {
                /* 损坏文件 → 使用默认值 */
            }
        }
        this.data = this.createDefault();
        return this.data;
    }

    /** 读取（必须先 load；未加载时抛错，防止静默丢数据） */
    get(): T {
        if (!this.data) throw new Error('JsonFileStore accessed before load()');
        return this.data;
    }

    isLoaded(): boolean {
        return this.data !== null;
    }

    /** 防抖落盘（默认 400ms） */
    scheduleSave(delay = 400): void {
        this.dirty = true;
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            void this.flush();
        }, delay);
    }

    async flush(): Promise<void> {
        if (!this.data || !this.dirty) return;
        return this.queueWrite(async () => {
            if (!this.data || !this.dirty) return;
            this.dirty = false;
            try {
                await this.writeData(this.data);
            } catch {
                this.dirty = true;
            }
        });
    }

    private queueWrite(write: () => Promise<void>): Promise<void> {
        const run = this.pendingWrite.then(write);
        this.pendingWrite = run.catch(() => {});
        return run;
    }

    private async writeData(data: T): Promise<void> {
        const path = this.resolvePath();
        if (!path) throw new Error('用户数据目录尚未就绪');
        await ensureDir(dirnameOf(path));
        if (!(await writeTextFile(path, JSON.stringify(data)))) {
            throw new Error('写入数据文件失败');
        }
    }
}
