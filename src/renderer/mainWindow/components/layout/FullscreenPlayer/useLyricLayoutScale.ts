import { useCallback, useState } from 'react';
import { syncKV } from '@renderer/common/kvStore';

export const lyricLayoutScales = {
    fontSize: { key: 'player.lyricFontScale', min: 0.8, max: 1.3 },
    lineSpacing: { key: 'player.lyricLineSpacing', min: 0.5, max: 2 },
} as const;

export type LyricLayoutScale = keyof typeof lyricLayoutScales;

export function useLyricLayoutScale(name: LyricLayoutScale) {
    const { key, min, max } = lyricLayoutScales[name];
    const [scale, setScale] = useState(() => {
        const saved = syncKV.get(key);
        return typeof saved === 'number' && Number.isFinite(saved)
            ? Math.min(max, Math.max(min, saved))
            : 1;
    });
    const updateScale = useCallback(
        (next: number) => {
            setScale(next);
            syncKV.set(key, next);
        },
        [key],
    );
    return [scale, updateScale] as const;
}
