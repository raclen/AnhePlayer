import { useState, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { SlidersHorizontal, PlayCircle, Download, Mic2, Puzzle } from 'lucide-react';
import { cn } from '@common/cn';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { TabBar, type TabItem } from '@renderer/mainWindow/components/ui/TabBar';
import { GeneralSection } from './sections/GeneralSection';
import { PlaybackSection } from './sections/PlaybackSection';
import { DownloadSection } from './sections/DownloadSection';
import { LyricSection } from './sections/LyricSection';
import { ShortcutSection } from './sections/ShortcutSection';
import { NetworkSection } from './sections/NetworkSection';
import { CustomizeSection } from './sections/CustomizeSection';
import { ExtensionSection } from './sections/ExtensionSection';
import { BackupSection } from './sections/BackupSection';
import { AboutSection } from './sections/AboutSection';
import './index.scss';

// ── Section 映射 ──

const SECTION_MAP: Record<string, () => ReactNode> = {
    general: () => <GeneralSection />,
    playback: () => <PlaybackSection />,
    download: () => <DownloadSection />,
    lyrics: () => <LyricSection />,
    shortcuts: () => <ShortcutSection />,
    network: () => <NetworkSection />,
    customize: () => <CustomizeSection />,
    extensions: () => <ExtensionSection />,
    backup: () => <BackupSection />,
    about: () => <AboutSection />,
};

/**
 * SettingPage — 设置页面
 *
 * 顶部固定标题 + TabBar，下方独立滚动内容区。
 * 每个 tab 对应一个 section 组件，懒渲染。
 */
export default function SettingPage() {
    const { t } = useTranslation();
    const [activeKey, setActiveKey] = useState('general');

    const primaryTabs: TabItem[] = useMemo(
        () => [
            {
                key: 'general',
                label: t('settings.section_name.general'),
                icon: <SlidersHorizontal width={16} height={16} />,
            },
            {
                key: 'playback',
                label: t('settings.section_name.playback'),
                icon: <PlayCircle width={16} height={16} />,
            },
            {
                key: 'download',
                label: t('settings.section_name.download'),
                icon: <Download width={16} height={16} />,
            },
            {
                key: 'lyrics',
                label: t('settings.section_name.lyric'),
                icon: <Mic2 width={16} height={16} />,
            },
            {
                key: 'extensions',
                label: t('settings.section_name.extensions'),
                icon: <Puzzle width={16} height={16} />,
            },
        ],
        [t],
    );

    const moreOptions = useMemo(
        () => [
            { value: 'shortcuts', label: t('settings.section_name.shortcut') },
            { value: 'network', label: t('settings.section_name.network') },
            { value: 'customize', label: t('settings.section_name.customize') },
            { value: 'backup', label: t('settings.section_name.backup') },
            { value: 'about', label: t('common.about') },
        ],
        [t],
    );
    const moreActive = moreOptions.some((option) => option.value === activeKey);

    const sectionContent = useMemo(() => {
        const factory = SECTION_MAP[activeKey];
        return factory ? factory() : null;
    }, [activeKey]);

    return (
        <div className="p-setting">
            {/* 非滚动区域：标题 + TabBar */}
            <div className="p-setting__header">
                <div className="p-setting__title-row">
                    <h2 className="p-setting__title">{t('settings.title')}</h2>
                </div>

                <nav
                    className="p-setting__nav"
                    aria-label={t('settings.title')}
                    onKeyDown={(event) => {
                        // 保留按钮的原生激活，不同时触发播放器快捷键。
                        if (
                            (event.key === ' ' || event.key === 'Enter') &&
                            !event.altKey &&
                            !event.ctrlKey &&
                            !event.metaKey &&
                            !event.shiftKey
                        ) {
                            event.stopPropagation();
                        }
                    }}
                >
                    <TabBar
                        className={cn('p-setting__primary-tabs', moreActive && 'is-inactive')}
                        mode="scroll"
                        items={primaryTabs}
                        activeKey={activeKey}
                        onChange={setActiveKey}
                    />
                    <Select
                        className={cn('p-setting__more', moreActive && 'is-active')}
                        options={moreOptions}
                        value={activeKey}
                        placeholder={t('common.more')}
                        onChange={setActiveKey}
                    />
                </nav>
            </div>

            {/* 独立滚动区域 */}
            <section className="p-setting__body">
                <div className="p-setting__content">{sectionContent}</div>
            </section>
        </div>
    );
}
