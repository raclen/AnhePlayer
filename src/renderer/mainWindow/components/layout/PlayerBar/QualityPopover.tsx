import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import { LOCAL_PLUGIN_NAME, QUALITY_KEYS } from '@common/constant';
import { isSameMedia } from '@common/mediaKey';
import { isRadioMedia } from '@common/radioBrowser';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import {
    useCurrentMusic,
    usePlaybackSource,
    useTrackQualityOverride,
} from '@renderer/mainWindow/core/trackPlayer/hooks';
import { currentMusicAtom, store } from '@renderer/mainWindow/core/trackPlayer/store';
import type { AudioStreamSpec } from '@renderer/mainWindow/core/trackPlayer/streamSpec';
import { showToast } from '../../ui/Toast';

const QUALITY_OPTIONS = [...QUALITY_KEYS].reverse();

const QualityPopover = memo(function QualityPopover() {
    const { t } = useTranslation();
    const current = useCurrentMusic();
    const source = usePlaybackSource();
    const override = useTrackQualityOverride();
    const [defaultQuality, setDefaultQuality] = useConfigValue('playMusic.defaultQuality');
    const [scope, setScope] = useState<'track' | 'default'>('track');
    const [hovered, setHovered] = useState(false);
    const [pinned, setPinned] = useState(false);
    const [changing, setChanging] = useState(false);
    const [inspected, setInspected] = useState<{
        source: NonNullable<typeof source>;
        spec: AudioStreamSpec | null;
    } | null>(null);
    const anchor = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const panelId = useId();
    const open = hovered || pinned;
    const isLocal = current?.platform === LOCAL_PLUGIN_NAME;
    const canSwitch = current != null && !isLocal && !isRadioMedia(current);
    const selected =
        scope === 'track' ? (override ?? source?.resolvedQuality) : (defaultQuality ?? 'standard');
    const spec = inspected?.source === source ? inspected.spec : null;

    const cancelTimer = useCallback(() => {
        if (timer.current != null) clearTimeout(timer.current);
        timer.current = null;
    }, []);

    const close = useCallback(() => {
        cancelTimer();
        setHovered(false);
        setPinned(false);
    }, [cancelTimer]);

    useEffect(() => cancelTimer, [cancelTimer]);
    useEffect(() => {
        if (!pinned || !source) return;
        const controller = new AbortController();
        void trackPlayer.readStreamSpec(controller.signal).then((spec) => {
            if (!controller.signal.aborted) setInspected({ source, spec });
        });
        return () => controller.abort();
    }, [pinned, source]);
    useEffect(() => {
        if (!open) return;
        const onPointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && !anchor.current?.contains(event.target)) close();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            if (anchor.current?.contains(document.activeElement)) trigger.current?.focus();
            close();
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [open, close]);

    const selectQuality = async (quality: IMusic.IQualityKey) => {
        if (scope === 'default') {
            setDefaultQuality(quality);
            return;
        }
        if (!canSwitch || changing) return;
        setChanging(true);
        try {
            const changed = await trackPlayer.setQuality(quality).catch(() => false);
            if (!changed && isSameMedia(current, store.get(currentMusicAtom))) {
                showToast(t('quality.unavailable'), { type: 'warn' });
            }
        } finally {
            setChanging(false);
        }
    };

    const sourceRoute = !source
        ? null
        : source.provider === 'downloaded'
          ? t('quality.route_downloaded')
          : isLocal
            ? t('quality.route_local')
            : source.provider === 'netease-account'
              ? t('quality.route_account')
              : source.fallback
                ? t('quality.route_cross_platform', {
                      original: source.originalPlatform,
                      platform: source.platform,
                  })
                : source.alternate
                  ? t('quality.route_backup', { platform: source.platform })
                  : source.platform;

    return (
        <div
            ref={anchor}
            className="l-player-bar__popover-anchor l-player-bar__popover-anchor--no-ml"
            onMouseEnter={() => {
                cancelTimer();
                timer.current = setTimeout(() => setHovered(true), 120);
            }}
            onMouseLeave={() => {
                cancelTimer();
                timer.current = setTimeout(() => {
                    if (!anchor.current?.contains(document.activeElement)) setHovered(false);
                }, 200);
            }}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) close();
            }}
        >
            <button
                ref={trigger}
                className="l-player-bar__quality"
                type="button"
                title={t('quality.switch')}
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                onClick={() => {
                    cancelTimer();
                    if (pinned) close();
                    else setPinned(true);
                }}
            >
                {source?.resolvedQuality
                    ? t(`quality.${source.resolvedQuality}`)
                    : t('quality.label')}
            </button>

            {open && (
                <section
                    id={panelId}
                    className="l-player-bar__popover l-player-bar__popover--quality is-visible"
                    aria-label={t('quality.switch')}
                >
                    <div className="l-player-bar__quality-info">
                        {source && sourceRoute ? (
                            <>
                                <div>{t('quality.current_route', { route: sourceRoute })}</div>
                                <div>
                                    {t('quality.request_result', {
                                        requested: source.requestedQuality
                                            ? t(`quality.${source.requestedQuality}`)
                                            : t('quality.unknown'),
                                        resolved: source.resolvedQuality
                                            ? t(`quality.${source.resolvedQuality}`)
                                            : t('quality.unknown'),
                                    })}
                                </div>
                                {spec && (
                                    <div>
                                        {t('quality.verified_spec', {
                                            spec: `${spec.format} · ${spec.sampleRate / 1000} kHz${spec.bitDepth ? ` · ${spec.bitDepth} bit` : ''}`,
                                        })}
                                    </div>
                                )}
                            </>
                        ) : (
                            <div>{t('quality.route_pending')}</div>
                        )}
                    </div>
                    <div className="l-player-bar__quality-scope">
                        <button
                            type="button"
                            className="l-player-bar__quality-scope-btn"
                            aria-pressed={scope === 'track'}
                            onClick={() => setScope('track')}
                        >
                            {t('quality.this_track')}
                        </button>
                        <button
                            type="button"
                            className="l-player-bar__quality-scope-btn"
                            aria-pressed={scope === 'default'}
                            onClick={() => setScope('default')}
                        >
                            {t('quality.default_preference')}
                        </button>
                    </div>
                    {scope === 'track' && !canSwitch ? (
                        <p className="l-player-bar__quality-note">
                            {t('quality.track_unavailable')}
                        </p>
                    ) : (
                        QUALITY_OPTIONS.map((quality) => (
                            <button
                                key={quality}
                                type="button"
                                className={cn(
                                    'l-player-bar__quality-option',
                                    selected === quality && 'is-active',
                                )}
                                disabled={scope === 'track' && changing}
                                aria-pressed={selected === quality}
                                onClick={() => void selectQuality(quality)}
                            >
                                <span className="l-player-bar__quality-option-label">
                                    {t(`quality.${quality}`)}
                                </span>
                                {selected === quality && (
                                    <Check
                                        size={12}
                                        className="l-player-bar__quality-option-check"
                                        aria-hidden
                                    />
                                )}
                            </button>
                        ))
                    )}
                    {scope === 'default' && (
                        <p className="l-player-bar__quality-note">
                            {t('quality.default_next_track')}
                        </p>
                    )}
                </section>
            )}
        </div>
    );
});

export default QualityPopover;
