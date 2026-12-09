import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, RefreshCw } from 'lucide-react';
import { compositeKey } from '@common/mediaKey';
import {
    mergeSyncedTrackIds,
    planSheetAppend,
    uniqueTrackIds,
} from '@infra/musicSheet/common/sourceBinding';
import {
    fetchNeteaseSheetSnapshot,
    findNeteaseSheetPlugin,
    NeteaseSheetSourceError,
    type INeteaseSheetSnapshot,
} from '@infra/musicSheet/neteaseSourceClient';
import musicSheet from '@infra/musicSheet/renderer';
import { useActiveSourceHash, usePlugins } from '@infra/pluginManager/renderer/hooks';
import { Artwork } from '@renderer/mainWindow/components/ui/Artwork';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { ScrollArea } from '@renderer/mainWindow/components/ui/ScrollArea';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import './index.scss';

export interface NeteaseSheetUpdateModalProps {
    close: () => void;
    sheetId: string;
}

interface IPreview {
    snapshot: INeteaseSheetSnapshot;
    additions: IMusic.IMusicItem[];
    sheetTitle: string;
}

const PREVIEW_LIMIT = 100;

/**
 * 「查看更新」弹窗。
 *
 * 打开时读取一次来源并给出新增预览；只有用户点击确认后才会写入，
 * 且写入前会再次校验来源指纹和本地绑定。
 */
export default function NeteaseSheetUpdateModal({ close, sheetId }: NeteaseSheetUpdateModalProps) {
    const { t } = useTranslation();
    const plugins = usePlugins();
    const activeSourceHash = useActiveSourceHash();
    const plugin = useMemo(
        () => findNeteaseSheetPlugin(plugins, activeSourceHash),
        [plugins, activeSourceHash],
    );

    const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
    const [applying, setApplying] = useState(false);
    const [preview, setPreview] = useState<IPreview | null>(null);
    const [error, setError] = useState<string | null>(null);

    const describeError = useCallback(
        (e: unknown): string => {
            if (e instanceof NeteaseSheetSourceError) {
                switch (e.code) {
                    case 'no-plugin':
                        return t('playlist.source_import_no_plugin');
                    case 'binding-missing':
                        return t('playlist.source_update_binding_missing');
                    case 'sheet-missing':
                        return t('playlist.source_update_sheet_missing');
                    case 'source-empty':
                        return t('playlist.source_import_empty');
                    case 'source-incomplete':
                        return t('playlist.source_update_incomplete_error');
                    case 'source-changed':
                        return t('playlist.source_update_changed');
                    default:
                        break;
                }
            }
            return t('playlist.source_update_failed');
        },
        [t],
    );

    const loadPreview = useCallback(async () => {
        setPhase('loading');
        setApplying(false);
        setError(null);
        setPreview(null);

        if (!plugin) {
            setError(t('playlist.source_import_no_plugin'));
            setPhase('error');
            return;
        }

        try {
            const binding = await musicSheet.getSheetSourceBinding(sheetId);
            if (!binding) {
                setError(t('playlist.source_update_binding_missing'));
                setPhase('error');
                return;
            }

            const [snapshot, detail] = await Promise.all([
                fetchNeteaseSheetSnapshot(plugin.hash, binding.playlistId),
                musicSheet.getSheetDetail(sheetId),
            ]);
            if (!detail) {
                setError(t('playlist.source_update_sheet_missing'));
                setPhase('error');
                return;
            }

            const localKeys = new Set(
                detail.musicList.map((item) => compositeKey(item.platform, String(item.id))),
            );
            const plan = planSheetAppend({
                sourceItems: snapshot.musicItems,
                syncedTrackIds: binding.syncedTrackIds,
                localKeys,
            });

            setPreview({
                snapshot,
                additions: plan.additions,
                sheetTitle: detail.title,
            });
            setPhase('ready');
        } catch (e) {
            setError(describeError(e));
            setPhase('error');
        }
    }, [describeError, plugin, sheetId, t]);

    useEffect(() => {
        void loadPreview();
    }, [loadPreview]);

    const handleApply = useCallback(async () => {
        if (!plugin || !preview || applying) return;
        setApplying(true);
        setError(null);

        try {
            const binding = await musicSheet.getSheetSourceBinding(sheetId);
            if (!binding) {
                throw new NeteaseSheetSourceError('binding-missing');
            }

            // 预览后来源可能被编辑；指纹不一致时放弃写入，要求重新查看。
            const snapshot = await fetchNeteaseSheetSnapshot(plugin.hash, binding.playlistId);
            if (
                snapshot.meta.playlistId !== preview.snapshot.meta.playlistId ||
                snapshot.fingerprint !== preview.snapshot.fingerprint
            ) {
                setError(t('playlist.source_update_changed'));
                setPhase('error');
                return;
            }

            const detail = await musicSheet.getSheetDetail(sheetId);
            if (!detail) {
                throw new NeteaseSheetSourceError('sheet-missing');
            }
            const localKeys = new Set(
                detail.musicList.map((item) => compositeKey(item.platform, String(item.id))),
            );
            const plan = planSheetAppend({
                sourceItems: snapshot.musicItems,
                syncedTrackIds: binding.syncedTrackIds,
                localKeys,
            });

            // 只允许写入预览中确认过的曲目；本地编辑导致的额外变化不能借机追加。
            const confirmedKeys = new Set(
                preview.additions.map((item) => compositeKey(item.platform, String(item.id))),
            );
            if (
                plan.additions.some(
                    (item) => !confirmedKeys.has(compositeKey(item.platform, String(item.id))),
                )
            ) {
                setError(t('playlist.source_update_local_changed'));
                setPhase('error');
                return;
            }
            if (!plan.additions.length) {
                close();
                showToast(t('playlist.source_up_to_date'));
                return;
            }

            const nextBinding = {
                ...binding,
                sourceVersion: snapshot.meta.updateTime,
                sourceTrackCount: snapshot.expectedCount,
                syncedTrackIds: mergeSyncedTrackIds(
                    binding.syncedTrackIds,
                    uniqueTrackIds(snapshot.musicItems),
                ),
                syncedAt: Date.now(),
            };
            const result = await musicSheet.appendMusicFromSource({
                sheetId,
                musicItems: plan.additions,
                binding: nextBinding,
                expectedBinding: {
                    playlistId: binding.playlistId,
                    syncedTrackIds: binding.syncedTrackIds,
                },
            });

            close();
            showToast(
                t('playlist.source_update_applied', {
                    count: result.added,
                    sheet: detail.title,
                }),
            );
            if (result.skipped) {
                showToast(t('playlist.source_update_skipped', { count: result.skipped }), {
                    type: 'warn',
                });
            }
        } catch (e) {
            setError(describeError(e));
            setPhase('error');
        } finally {
            setApplying(false);
        }
    }, [applying, close, describeError, plugin, preview, sheetId, t]);

    const visibleAdditions = preview?.additions.slice(0, PREVIEW_LIMIT) ?? [];
    const hiddenAdditionCount = (preview?.additions.length ?? 0) - visibleAdditions.length;
    const hasAdditions = (preview?.additions.length ?? 0) > 0;

    return (
        <Modal
            open
            onClose={close}
            closable={!applying}
            closeOnBackdrop={!applying}
            closeOnEscape={!applying}
            title={t('playlist.source_update_title')}
            subtitle={t('playlist.source_update_desc')}
            size="md"
            footer={
                <>
                    <Button variant="secondary" onClick={close} disabled={applying}>
                        {t('common.cancel')}
                    </Button>
                    {phase === 'error' ? (
                        <Button variant="primary" onClick={loadPreview} disabled={applying}>
                            {t('common.retry')}
                        </Button>
                    ) : hasAdditions ? (
                        <Button
                            variant="primary"
                            onClick={handleApply}
                            loading={applying}
                            disabled={phase !== 'ready'}
                        >
                            {t('playlist.source_update_apply', {
                                count: preview?.additions.length ?? 0,
                            })}
                        </Button>
                    ) : (
                        <Button variant="primary" onClick={close} disabled={phase !== 'ready'}>
                            {t('common.close')}
                        </Button>
                    )}
                </>
            }
        >
            <div className="netease-sheet-update">
                {phase === 'loading' && (
                    <div className="netease-sheet-update__status">
                        <RefreshCw size={18} className="netease-sheet-update__spinner" />
                        <span>{t('playlist.source_update_loading')}</span>
                    </div>
                )}

                {phase === 'error' && <p className="netease-sheet-update__error">{error}</p>}

                {phase === 'ready' && preview && (
                    <>
                        <div className="netease-sheet-update__summary">
                            <span className="netease-sheet-update__source-title">
                                {preview.snapshot.meta.title || preview.sheetTitle}
                            </span>
                            <span className="netease-sheet-update__count">
                                {t('playlist.source_update_count', {
                                    count: preview.additions.length,
                                })}
                            </span>
                        </div>

                        {hasAdditions ? (
                            <>
                                <ScrollArea className="netease-sheet-update__list">
                                    {visibleAdditions.map((item, index) => (
                                        <div
                                            className="netease-sheet-update__item"
                                            key={`${item.platform}:${item.id}:${index}`}
                                        >
                                            <Artwork
                                                src={item.artwork ?? undefined}
                                                size="sm"
                                                rounded="sm"
                                                style={{ width: 40, height: 40 }}
                                            />
                                            <div className="netease-sheet-update__item-meta">
                                                <span className="netease-sheet-update__item-title">
                                                    {item.title || t('media.unknown_title')}
                                                </span>
                                                <span className="netease-sheet-update__item-artist">
                                                    {item.artist || t('media.unknown_artist')}
                                                </span>
                                            </div>
                                        </div>
                                    ))}
                                </ScrollArea>
                                {hiddenAdditionCount > 0 && (
                                    <p className="netease-sheet-update__more">
                                        {t('playlist.source_update_more', {
                                            count: hiddenAdditionCount,
                                        })}
                                    </p>
                                )}
                            </>
                        ) : (
                            <div className="netease-sheet-update__empty">
                                <CheckCircle2 size={28} />
                                <span>{t('playlist.source_update_empty')}</span>
                            </div>
                        )}
                    </>
                )}
            </div>
        </Modal>
    );
}
