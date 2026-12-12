import { useTranslation } from 'react-i18next';
import { SettingsCard } from '../components/SettingsCard';
import { SettingRow } from '../components/SettingRow';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { Toggle } from '@renderer/mainWindow/components/ui/Toggle';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { useBufferedConfigInput } from '../hooks/useBufferedConfigInput';
import { resolveStartupPage, STARTUP_PAGE_OPTIONS } from '@renderer/mainWindow/routes';

/**
 * 定制设置
 *
 * 配置项：customize.brandName、customize.startupPage、customize.reduceBlur
 * 品牌名为空时回退默认名称；侧边栏入口显隐已移至「扩展功能」。
 */
export function CustomizeSection() {
    const { t } = useTranslation();

    const brandName = useBufferedConfigInput('customize.brandName');
    const [startupPage, setStartupPage] = useConfigValue('customize.startupPage');
    const [reduceBlur, setReduceBlur] = useConfigValue('customize.reduceBlur');

    return (
        <SettingsCard
            title={t('settings.section_name.customize')}
            subtitle={t('settings.customize.subtitle')}
        >
            <SettingRow
                label={t('settings.customize.brand_name_label')}
                description={t('settings.customize.brand_name_desc')}
                control={
                    <Input
                        value={brandName.localValue}
                        onChange={brandName.handleChange}
                        onBlur={brandName.handleBlur}
                        placeholder="Anhe"
                        allowClear
                    />
                }
            />
            <SettingRow
                label={t('settings.customize.startup_page_label')}
                description={t('settings.customize.startup_page_desc')}
                control={
                    <Select
                        value={resolveStartupPage(startupPage)}
                        options={STARTUP_PAGE_OPTIONS.map(({ value, labelKey }) => ({
                            value,
                            label: t(labelKey),
                        }))}
                        onChange={(value) => setStartupPage(resolveStartupPage(value))}
                    />
                }
            />
            <SettingRow
                label={t('settings.customize.reduce_blur_label')}
                description={t('settings.customize.reduce_blur_desc')}
                control={
                    <Toggle
                        checked={reduceBlur === true}
                        onChange={setReduceBlur}
                        aria-label={t('settings.customize.reduce_blur_label')}
                    />
                }
            />
        </SettingsCard>
    );
}
