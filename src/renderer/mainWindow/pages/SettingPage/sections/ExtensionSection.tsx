import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsCard } from '../components/SettingsCard';
import { SettingRow } from '../components/SettingRow';
import { Toggle } from '@renderer/mainWindow/components/ui/Toggle';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { RoutePaths } from '@renderer/mainWindow/routes';
import appConfig from '@infra/appConfig/renderer';
import type { HiddenNavItem } from '@appTypes/infra/appConfig';

/** 开关按「开=显示」展示，内部仍沿用负向 hiddenNavItems 原键与原值 */
const EXTENSION_NAV_OPTIONS: { value: HiddenNavItem; labelKey: string }[] = [
    { value: RoutePaths.QqMusic, labelKey: 'settings.extensions.qq' },
    { value: RoutePaths.NeteaseRecommend, labelKey: 'settings.extensions.netease' },
    { value: RoutePaths.Radio, labelKey: 'settings.extensions.radio' },
];

/**
 * 扩展功能显隐
 *
 * 配置层继续保存 customize.hiddenNavItems（负向），页面只把语义反转为
 * 「开=显示、关=隐藏」，与移动端一致。隐藏入口不会退出账号，也不会删除本地数据。
 */
export function ExtensionSection() {
    const { t } = useTranslation();
    const [hiddenNavItems] = useConfigValue('customize.hiddenNavItems');
    const hiddenSet = new Set(hiddenNavItems ?? []);

    const handleVisibilityChange = useCallback(
        (value: HiddenNavItem, visible: boolean) => {
            const current = hiddenNavItems ?? [];
            const next = visible
                ? current.filter((item) => item !== value)
                : current.includes(value)
                  ? current
                  : [...current, value];

            appConfig.setConfig({
                // 保留旧汽水偏好和其他既有配置，但汽水账号入口不再由开关开放。
                'customize.hiddenNavItems': next,
                // 用户手动调整后视为已完成升级，避免下次启动再次自动补上 QQ / 汽水
                'customize.hiddenNavDefaultsApplied': true,
            });
        },
        [hiddenNavItems],
    );

    return (
        <SettingsCard
            title={t('settings.section_name.extensions')}
            subtitle={t('settings.extensions.subtitle')}
        >
            {EXTENSION_NAV_OPTIONS.map((option) => (
                <SettingRow
                    key={option.value}
                    label={t(option.labelKey)}
                    description={t('settings.extensions.show_in_sidebar')}
                    control={
                        <Toggle
                            aria-label={t(option.labelKey)}
                            checked={!hiddenSet.has(option.value)}
                            onChange={(visible) => handleVisibilityChange(option.value, visible)}
                        />
                    }
                />
            ))}
        </SettingsCard>
    );
}
