import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Link2 } from 'lucide-react';
import { MAX_MUSIC_PER_SHEET } from '@infra/musicSheet/common/constant';
import { parseNeteaseSheetInput, uniqueTrackIds } from '@infra/musicSheet/common/sourceBinding';
import {
    fetchNeteaseSheetSnapshot,
    findNeteaseSheetPlugin,
    NeteaseSheetSourceError,
} from '@infra/musicSheet/neteaseSourceClient';
import musicSheet from '@infra/musicSheet/renderer';
import { useActiveSourceHash, usePlugins } from '@infra/pluginManager/renderer/hooks';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { localSheetRoute } from '@renderer/mainWindow/routes';
import './index.scss';

export interface NeteaseSheetImportModalProps {
    close: () => void;
}

/**
 * 从网易云公开歌单链接创建本地歌单。
 *
 * 只解析链接中的数字歌单 ID，再走固定目录 provider；不会请求粘贴的原始 URL，
 * 也不会登录账号或后台刷新。
 */
export default function NeteaseSheetImportModal({ close }: NeteaseSheetImportModalProps) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const plugins = usePlugins();
    const activeSourceHash = useActiveSourceHash();
    const plugin = useMemo(
        () => findNeteaseSheetPlugin(plugins, activeSourceHash),
        [plugins, activeSourceHash],
    );

    const [value, setValue] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const handleSubmit = useCallback(async () => {
        if (loading) return;
        if (!plugin) {
            setError(t('playlist.source_import_no_plugin'));
            return;
        }

        const parsed = parseNeteaseSheetInput(value);
        if (!parsed) {
            setError(t('playlist.source_import_invalid'));
            return;
        }

        setLoading(true);
        setError(null);
        try {
            const snapshot = await fetchNeteaseSheetSnapshot(plugin.hash, parsed.playlistId);
            const items = snapshot.musicItems.slice(0, MAX_MUSIC_PER_SHEET);
            if (!items.length) {
                setError(t('playlist.source_import_empty'));
                return;
            }

            const title =
                snapshot.meta.title.trim() ||
                t('playlist.source_untitled', { id: parsed.playlistId });
            const sheet = await musicSheet.createSheetFromSource({
                title,
                artwork: snapshot.meta.artwork,
                description: snapshot.meta.description,
                musicItems: items,
                binding: {
                    platform: 'wy',
                    playlistId: parsed.playlistId,
                    sourceVersion: snapshot.meta.updateTime,
                    sourceTrackCount: snapshot.expectedCount,
                    syncedTrackIds: uniqueTrackIds(items),
                    syncedAt: Date.now(),
                },
            });

            close();
            navigate(localSheetRoute(sheet.id));
            showToast(
                t('playlist.source_import_success', {
                    title: sheet.title,
                    count: sheet.worksNum,
                }),
            );
            if (snapshot.musicItems.length > MAX_MUSIC_PER_SHEET) {
                showToast(t('playlist.source_import_truncated'), { type: 'warn' });
            }
        } catch (e) {
            if (e instanceof NeteaseSheetSourceError && e.code === 'source-empty') {
                setError(t('playlist.source_import_empty'));
            } else if (e instanceof NeteaseSheetSourceError && e.code === 'source-incomplete') {
                setError(t('playlist.source_import_incomplete'));
            } else {
                setError(t('playlist.source_import_failed'));
            }
        } finally {
            setLoading(false);
        }
    }, [close, loading, navigate, plugin, t, value]);

    return (
        <Modal
            open
            onClose={close}
            closable={!loading}
            closeOnBackdrop={!loading}
            closeOnEscape={!loading}
            title={t('playlist.source_import_title')}
            subtitle={t('playlist.source_import_desc')}
            size="md"
            footer={
                <>
                    <Button variant="secondary" onClick={close} disabled={loading}>
                        {t('common.cancel')}
                    </Button>
                    <Button
                        variant="primary"
                        onClick={handleSubmit}
                        loading={loading}
                        disabled={!value.trim() || !plugin}
                    >
                        {t('common.create')}
                    </Button>
                </>
            }
        >
            <div className="plugin-modal__import">
                <Input
                    prefix={<Link2 size={16} />}
                    placeholder={t('playlist.source_import_placeholder')}
                    value={value}
                    onChange={(e) => {
                        setValue(e.target.value);
                        setError(null);
                    }}
                    disabled={loading}
                    autoFocus
                    allowClear
                    onClear={() => setValue('')}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSubmit();
                    }}
                />
                <div className="plugin-modal__hints">
                    <p className="plugin-modal__hint-item">
                        {t('playlist.source_import_hint_public')}
                    </p>
                    <p className="plugin-modal__hint-item">
                        {t('playlist.source_import_hint_no_login')}
                    </p>
                </div>
                {!plugin && (
                    <p className="netease-sheet-import__error">
                        {t('playlist.source_import_no_plugin')}
                    </p>
                )}
                {error && <p className="netease-sheet-import__error">{error}</p>}
            </div>
        </Modal>
    );
}
