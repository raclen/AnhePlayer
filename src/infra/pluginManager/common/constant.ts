/**
 * pluginManager — 常量定义
 *
 * 插件目录及 bridge 标识。
 */

// ─── 路径常量 ───

/** 插件 JS 文件存储目录名 */
export const PLUGIN_DIR_NAME = 'anhe-player-plugins';

/** 上一版脚本备份目录名（隐藏目录，不参与普通启动扫描） */
export const PLUGIN_BACKUP_DIR_NAME = '.plugin-backups';

/** 更新候选脚本暂存目录名（隐藏目录，不参与普通启动扫描） */
export const PLUGIN_STAGING_DIR_NAME = '.plugin-staging';

/** 回退清单文件名（位于备份目录内） */
export const PLUGIN_ROLLBACK_FILE_NAME = '.rollback.json';

/** 插件缓存文件名（用于首帧渲染） */
export const PLUGIN_CACHE_FILE_NAME = '.plugin-cache.json';

/** 插件 meta 文件名（排序、用户变量等） */
export const PLUGIN_META_FILE_NAME = '.plugin-meta.json';

// ─── 其他常量 ───

/** Tauri bridge key */
export const CONTEXT_BRIDGE_KEY = '@infra/plugin-manager';
