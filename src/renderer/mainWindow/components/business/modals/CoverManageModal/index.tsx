import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Library, Search } from 'lucide-react';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import { ScrollArea } from '@renderer/mainWindow/components/ui/ScrollArea';
import TabBar from '@renderer/mainWindow/components/ui/TabBar';
import { Artwork } from '@renderer/mainWindow/components/ui/Artwork';
import { StatusPlaceholder } from '@renderer/mainWindow/components/ui/StatusPlaceholder';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { useCurrentMusic } from '@renderer/mainWindow/core/trackPlayer/hooks';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import pluginManager from '@infra/pluginManager/renderer';
import mediaMeta from '@infra/mediaMeta/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { RequestStatus } from '@common/constant';
import './index.scss';

interface CoverManageModalProps {
    close: () => void;
    musicItem?: IMusic.IMusicItem;
    localPath?: string;
}

interface PluginCoverResult {
    loading: boolean;
    data: IMusic.IMusicItem[];
    error?: boolean;
}

const TAG_WRITE_EXTS = new Set(['.mp3', '.m4a', '.flac', '.ogg', '.opus']);

function extLower(filePath: string): string {
    const dot = filePath.lastIndexOf('.');
    return dot >= 0 ? filePath.slice(dot).toLowerCase() : '';
}

function isHttpUrl(value: unknown): value is string {
    return (
        typeof value === 'string' && (value.startsWith('http://') || value.startsWith('https://'))
    );
}

export default function CoverManageModal({
    close,
    musicItem: propMusicItem,
    localPath: propLocalPath,
}: CoverManageModalProps) {
    const { t } = useTranslation();
    const currentMusic = useCurrentMusic();
    const targetMusic = propMusicItem ?? (currentMusic as IMusic.IMusicItem | null);

    const [resolvedLocalPath, setResolvedLocalPath] = useState<string | null>(
        propLocalPath ?? targetMusic?.localPath ?? null,
    );
    const [matchedArtwork, setMatchedArtwork] = useState<string | null>(null);
    const [previewArtwork, setPreviewArtwork] = useState<string | undefined>(
        targetMusic?.artwork ?? undefined,
    );
    const [working, setWorking] = useState(false);

    useEffect(() => {
        let cancelled = false;
        if (!targetMusic) return;
        const loadMeta = async () => {
            try {
                const meta = await mediaMeta.getMeta(targetMusic.platform, String(targetMusic.id));
                if (cancelled) return;
                if (!propLocalPath && !targetMusic.localPath && meta?.downloadData?.path) {
                    setResolvedLocalPath(meta.downloadData.path);
                }
                if (typeof meta?.matchedArtwork === 'string' && meta.matchedArtwork) {
                    setMatchedArtwork(meta.matchedArtwork);
                    setPreviewArtwork(
                        isHttpUrl(meta.matchedArtwork)
                            ? meta.matchedArtwork
                            : fsUtil.pathToAssetUrl(meta.matchedArtwork),
                    );
                }
            } catch {
                /* 忽略元数据读取失败 */
            }
        };
        void loadMeta();
        return () => {
            cancelled = true;
        };
    }, [propLocalPath, targetMusic]);

    const defaultQuery = targetMusic
        ? `${targetMusic.title ?? ''}${targetMusic.artist ? ` ${targetMusic.artist}` : ''}`
        : '';
    const [query, setQuery] = useState(defaultQuery);

    const plugins = useMemo(() => pluginManager.getSearchablePlugins('music'), []);
    const [activePluginKey, setActivePluginKey] = useState(plugins[0]?.hash ?? '');
    const [results, setResults] = useState<Record<string, PluginCoverResult>>({});
    const searchIdRef = useRef(0);

    const tabItems = useMemo(
        () => plugins.map((p) => ({ key: p.hash, label: p.platform })),
        [plugins],
    );

    const doSearch = useCallback(
        (searchQuery: string) => {
            if (!searchQuery.trim() || plugins.length === 0) return;
            const searchId = ++searchIdRef.current;

            const initial: Record<string, PluginCoverResult> = {};
            for (const plugin of plugins) {
                initial[plugin.hash] = { loading: true, data: [] };
            }
            setResults(initial);

            for (const plugin of plugins) {
                pluginManager
                    .callPluginMethod({
                        hash: plugin.hash,
                        method: 'search',
                        args: [searchQuery.trim(), 1, 'music'],
                    })
                    .then((result) => {
                        if (searchIdRef.current !== searchId) return;
                        setResults((prev) => ({
                            ...prev,
                            [plugin.hash]: {
                                loading: false,
                                data: (result?.data as IMusic.IMusicItem[]) ?? [],
                            },
                        }));
                    })
                    .catch(() => {
                        if (searchIdRef.current !== searchId) return;
                        setResults((prev) => ({
                            ...prev,
                            [plugin.hash]: { loading: false, data: [], error: true },
                        }));
                    });
            }
        },
        [plugins],
    );

    const initialSearchDone = useRef(false);
    useEffect(() => {
        if (!initialSearchDone.current && defaultQuery) {
            initialSearchDone.current = true;
            doSearch(defaultQuery);
        }
    }, [defaultQuery, doSearch]);

    const resolveRemoteCoverSource = useCallback((): string | null => {
        if (matchedArtwork) return matchedArtwork;
        if (isHttpUrl(previewArtwork)) return previewArtwork;
        if (isHttpUrl(targetMusic?.artwork)) return targetMusic.artwork;
        return null;
    }, [matchedArtwork, previewArtwork, targetMusic?.artwork]);

    const handleSelectCandidate = useCallback(
        async (candidate: IMusic.IMusicItem) => {
            if (!targetMusic || working) return;
            setWorking(true);
            try {
                let artworkUrl =
                    typeof candidate.artwork === 'string' ? candidate.artwork.trim() : '';
                if (!artworkUrl) {
                    const info = await pluginManager.callPluginMethod({
                        platform: candidate.platform,
                        method: 'getMusicInfo',
                        args: [candidate],
                    });
                    if (typeof info?.artwork === 'string') {
                        artworkUrl = info.artwork.trim();
                    }
                }
                if (!artworkUrl) {
                    showToast(t('cover.no_cover_candidate'), { type: 'warn' });
                    return;
                }

                let finalStored = artworkUrl;
                let displayUrl = artworkUrl;
                if (isHttpUrl(artworkUrl)) {
                    const cacheKey =
                        resolvedLocalPath || `${targetMusic.platform}:${String(targetMusic.id)}`;
                    const savedLocal = await tauriInvoke<string>('local_cache_artwork_url', {
                        cacheKey,
                        url: artworkUrl,
                    });
                    if (savedLocal) {
                        finalStored = savedLocal;
                        displayUrl = fsUtil.pathToAssetUrl(savedLocal);
                    }
                }

                await mediaMeta.setMeta(targetMusic.platform, String(targetMusic.id), {
                    matchedArtwork: finalStored,
                    matchedArtworkSource: 'manual',
                });
                setMatchedArtwork(finalStored);
                setPreviewArtwork(displayUrl);
                trackPlayer.updateCurrentMusicArtwork(targetMusic, displayUrl);
                showToast(t('cover.applied_offline'));
            } catch {
                showToast(t('cover.apply_failed'), { type: 'warn' });
            } finally {
                setWorking(false);
            }
        },
        [resolvedLocalPath, t, targetMusic, working],
    );

    const handleSaveSidecar = useCallback(async () => {
        if (!resolvedLocalPath || working) return;
        setWorking(true);
        try {
            await tauriInvoke<string>('local_export_cover_sidecar', {
                audioPath: resolvedLocalPath,
                coverSource: resolveRemoteCoverSource(),
            });
            showToast(t('cover.saved_sidecar'));
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err ?? '');
            showToast(msg || t('cover.save_failed'), { type: 'warn' });
        } finally {
            setWorking(false);
        }
    }, [resolveRemoteCoverSource, resolvedLocalPath, t, working]);

    const handleEmbedCover = useCallback(async () => {
        if (!resolvedLocalPath || !targetMusic || working) return;
        if (!TAG_WRITE_EXTS.has(extLower(resolvedLocalPath))) {
            showToast(t('cover.embed_unsupported'), { type: 'warn' });
            return;
        }
        const coverSource = resolveRemoteCoverSource();
        if (!coverSource) {
            showToast(t('cover.select_first'), { type: 'warn' });
            return;
        }
        setWorking(true);
        try {
            await tauriInvoke('write_audio_meta', {
                filePath: resolvedLocalPath,
                coverUrl: coverSource,
                lyrics: null,
            });
            const exported = await tauriInvoke<string | null>('local_export_cover', {
                filePath: resolvedLocalPath,
            });
            if (exported) {
                const assetUrl = fsUtil.pathToAssetUrl(exported);
                setPreviewArtwork(assetUrl);
                trackPlayer.updateCurrentMusicArtwork(targetMusic, assetUrl);
            }
            showToast(t('cover.embedded_success'));
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err ?? '');
            showToast(msg || t('cover.save_failed'), { type: 'warn' });
        } finally {
            setWorking(false);
        }
    }, [resolveRemoteCoverSource, resolvedLocalPath, t, targetMusic, working]);

    const statusText = useMemo(() => {
        if (matchedArtwork) {
            return isHttpUrl(matchedArtwork) ? t('cover.status_online') : t('cover.status_offline');
        }
        if (previewArtwork) {
            return isHttpUrl(previewArtwork) ? t('cover.status_online') : t('cover.status_local');
        }
        return t('cover.status_empty');
    }, [matchedArtwork, previewArtwork, t]);

    const activeResult = results[activePluginKey];
    const resultStatus = !activeResult
        ? RequestStatus.Idle
        : activeResult.loading
          ? RequestStatus.Pending
          : activeResult.error
            ? RequestStatus.Error
            : RequestStatus.Done;

    return (
        <Modal open onClose={close} title={t('cover.manage')} size="lg">
            <div className="b-cover-manage-modal">
                <div className="b-cover-manage-modal__preview">
                    <Artwork
                        src={previewArtwork}
                        size="xl"
                        rounded="md"
                        className="b-cover-manage-modal__preview-img"
                    />
                    <div className="b-cover-manage-modal__preview-meta">
                        <div className="b-cover-manage-modal__preview-title">
                            {targetMusic?.title ?? t('media.unknown_title')}
                        </div>
                        <div className="b-cover-manage-modal__preview-status">{statusText}</div>
                    </div>
                </div>

                {resolvedLocalPath && (
                    <div className="b-cover-manage-modal__actions">
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<Download size={14} />}
                            disabled={working}
                            onClick={handleSaveSidecar}
                        >
                            {t('cover.save_sidecar')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<Library size={14} />}
                            disabled={working}
                            onClick={handleEmbedCover}
                        >
                            {t('cover.embed_audio')}
                        </Button>
                    </div>
                )}

                <div className="b-cover-manage-modal__search-bar">
                    <Input
                        prefix={<Search size={16} />}
                        placeholder={t('cover.search_placeholder')}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') doSearch(query);
                        }}
                        allowClear
                        onClear={() => setQuery('')}
                    />
                </div>

                {plugins.length > 0 && (
                    <TabBar
                        items={tabItems}
                        activeKey={activePluginKey}
                        onChange={setActivePluginKey}
                        className="b-cover-manage-modal__tabs"
                    />
                )}

                <ScrollArea className="b-cover-manage-modal__results">
                    {plugins.length === 0 ? (
                        <StatusPlaceholder
                            status={RequestStatus.Done}
                            isEmpty
                            emptyTitle={t('cover.no_plugin')}
                        />
                    ) : (
                        <>
                            <StatusPlaceholder
                                status={resultStatus}
                                isEmpty={activeResult?.data.length === 0}
                                emptyTitle={t('lyric.no_result')}
                                errorTitle={t('lyric.search_failed')}
                                onRetry={() => doSearch(query)}
                            />
                            {resultStatus === RequestStatus.Done &&
                                (activeResult?.data ?? []).map((item) => (
                                    <button
                                        key={`${item.platform}-${item.id}`}
                                        type="button"
                                        className="b-cover-manage-modal__item"
                                        onClick={() => handleSelectCandidate(item)}
                                        disabled={working}
                                    >
                                        <Artwork
                                            src={item.artwork}
                                            size="md"
                                            rounded="sm"
                                            className="b-cover-manage-modal__item-artwork"
                                        />
                                        <div className="b-cover-manage-modal__item-info">
                                            <span className="b-cover-manage-modal__item-title">
                                                {item.title || t('media.unknown_title')}
                                            </span>
                                            {item.artist && (
                                                <span className="b-cover-manage-modal__item-artist">
                                                    {item.artist}
                                                </span>
                                            )}
                                        </div>
                                    </button>
                                ))}
                        </>
                    )}
                </ScrollArea>
            </div>
        </Modal>
    );
}
