export const LX_QUALITY_MAP = {
    low: '128k',
    standard: '320k',
    high: 'flac',
    super: 'flac24bit',
} as const satisfies Record<IMusic.IQualityKey, string>;

export type LxQuality = (typeof LX_QUALITY_MAP)[IMusic.IQualityKey];

export function readLxQualities(value: unknown): LxQuality[] | undefined {
    if (!Array.isArray(value)) return;
    // 未声明的旧脚本照常尝试；显式声明时只使用洛雪协议支持的档位。
    return Object.values(LX_QUALITY_MAP).filter((quality) => value.includes(quality));
}
