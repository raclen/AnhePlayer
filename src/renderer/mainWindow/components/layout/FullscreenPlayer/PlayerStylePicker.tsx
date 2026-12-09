import { memo, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PlayerViewStyle } from '@renderer/common/kvStore';
import './PlayerStylePicker.scss';

const STYLE_LABELS = {
    classic: 'playback.view_style_classic',
    vinyl: 'playback.view_style_vinyl',
    'lyric-stage': 'playback.view_style_lyric_stage',
} as const satisfies Record<PlayerViewStyle, string>;

const STYLES = Object.keys(STYLE_LABELS) as PlayerViewStyle[];

interface PlayerStylePickerProps {
    value: PlayerViewStyle;
    onChange: (value: PlayerViewStyle) => void;
}

export default memo(function PlayerStylePicker({ value, onChange }: PlayerStylePickerProps) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    const optionsId = useId();
    const anchorRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (!open) return;

        const handleOutsidePress = (event: PointerEvent) => {
            if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) {
                setOpen(false);
            }
        };
        document.addEventListener('pointerdown', handleOutsidePress, true);
        return () => document.removeEventListener('pointerdown', handleOutsidePress, true);
    }, [open]);

    function closeAndRestoreFocus() {
        setOpen(false);
        triggerRef.current?.focus();
    }

    return (
        <div
            ref={anchorRef}
            className="l-player-style-picker"
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
            }}
            onKeyDown={(event) => {
                if (open && event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    closeAndRestoreFocus();
                } else if (
                    (event.key === ' ' || event.key === 'Enter') &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.shiftKey
                ) {
                    // 保留按钮原生激活，不让应用级快捷键同时触发播放操作。
                    event.stopPropagation();
                }
            }}
        >
            <button
                ref={triggerRef}
                className="l-player-style-picker__trigger"
                type="button"
                aria-expanded={open}
                aria-controls={optionsId}
                onClick={(event) => {
                    event.currentTarget.focus();
                    setOpen((previous) => !previous);
                }}
            >
                {t('playback.view_style')}
                <ChevronDown size={14} aria-hidden="true" />
            </button>

            <div
                id={optionsId}
                className="l-player-style-picker__options"
                role="group"
                aria-label={t('playback.view_style')}
                hidden={!open}
            >
                {open &&
                    STYLES.map((style) => (
                        <button
                            className="l-player-style-picker__option"
                            type="button"
                            key={style}
                            aria-pressed={value === style}
                            onClick={() => {
                                onChange(style);
                                closeAndRestoreFocus();
                            }}
                        >
                            <span
                                className={`l-player-style-picker__preview l-player-style-picker__preview--${style}`}
                                aria-hidden="true"
                            >
                                <span className="l-player-style-picker__preview-cover" />
                                <span className="l-player-style-picker__preview-lyrics" />
                            </span>
                            <span className="l-player-style-picker__label">
                                {t(STYLE_LABELS[style])}
                            </span>
                            {value === style && <Check size={16} aria-hidden="true" />}
                        </button>
                    ))}
            </div>
        </div>
    );
});
