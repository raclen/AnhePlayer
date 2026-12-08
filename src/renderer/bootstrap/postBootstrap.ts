/**
 * 启动后副作用
 *
 * 在主窗口 bootstrap 完成后执行的非阻塞后台任务：
 *   1. 自动更新插件（读取 plugin.autoUpdatePlugin 配置）
 *   2. 检查软件更新（读取 normal.checkUpdate 配置）
 *
 * 所有任务 fire-and-forget，不阻塞 UI。
 */
import { compare } from 'compare-versions';
import appConfig from '@infra/appConfig/renderer';
import backup from '@infra/backup/renderer';
import i18n from '@infra/i18n/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import { asyncKV, syncKV } from '@renderer/common/kvStore';
import { setPendingUpdate } from '@renderer/mainWindow/common/updateNotice';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { checkLegacyMigration } from '@renderer/mainWindow/core/legacyMigration';

export function runPostBootstrapTasks(): void {
    pluginManager.onPluginUpdateAlert(({ sourceName, log }) => {
        // 第三方说明只作为文本显示，不渲染 HTML、自动打开链接或写入日志。
        showToast(
            i18n.t('plugin.update_notice', {
                name: sourceName,
                interpolation: { escapeValue: false },
            }),
            {
                description: log,
                duration: 12_000,
            },
        );
    });
    autoUpdatePlugins();
    checkAppUpdate();
    checkLegacyMigration();
    initWebDavAutoSync();
    // 电台历史功能已移除，不清理普通歌曲或搜索历史。
    void asyncKV.remove('radioHistory').catch(() => {
        console.warn('[PostBootstrap] 无法清理旧版电台历史');
    });
}

/** 初始化 WebDAV 歌单自动同步 */
function initWebDavAutoSync(): void {
    backup.initAutoSync().catch((err: unknown) => {
        console.error('[PostBootstrap] Init WebDAV auto-sync failed:', err);
    });
}

/** 自动更新插件 */
function autoUpdatePlugins(): void {
    if (!appConfig.getConfigByKey('plugin.autoUpdatePlugin')) return;

    pluginManager.updateAllPlugins().catch((err) => {
        console.error('[PostBootstrap] Auto-update plugins failed:', err);
    });
}

/** 检查软件更新 */
function checkAppUpdate(): void {
    if (__DEV__) return;
    if (!(appConfig.getConfigByKey('normal.checkUpdate') ?? true)) return;

    systemUtil
        .checkUpdate()
        .then((info) => {
            if (!info.update) return;

            const skipVersion = syncKV.get('update.skipVersion');
            if (skipVersion && compare(info.update.version, skipVersion, '<=')) {
                return;
            }

            // 只更新左上角角标，不主动弹窗打断播放；用户点击角标后再查看详情。
            setPendingUpdate(info.update);
        })
        .catch((err) => {
            console.error('[PostBootstrap] Check app update failed:', err);
        });
}
