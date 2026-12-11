/**
 * appConfig — 一次性偏好升级
 *
 * QQ 音乐 / 汽水音乐入口默认隐藏。老用户的 hiddenNavItems 数组已经存在时，
 * 仅靠默认值不会补上新入口，因此用独立标记做一次性合并：
 * - 只补 QQ / 汽水，不覆盖用户对网易云、电台的既有选择；
 * - 标记写入后不再执行，用户后续手动显示入口不会被再次隐藏。
 */
import type { HiddenNavItem, IAppConfig } from '@appTypes/infra/appConfig';

export const DEFAULT_HIDDEN_NAV_ITEMS: HiddenNavItem[] = ['qq-music', 'qishui-music'];

export interface HiddenNavMigrationResult {
    config: IAppConfig;
    changed: boolean;
}

export function migrateHiddenNavItems(config: IAppConfig): HiddenNavMigrationResult {
    if (config['customize.hiddenNavDefaultsApplied'] === true) {
        return { config, changed: false };
    }

    const current = Array.isArray(config['customize.hiddenNavItems'])
        ? config['customize.hiddenNavItems']
        : [];
    const next = Array.from(new Set([...current, ...DEFAULT_HIDDEN_NAV_ITEMS]));

    return {
        config: {
            ...config,
            'customize.hiddenNavItems': next,
            'customize.hiddenNavDefaultsApplied': true,
        },
        changed: true,
    };
}
