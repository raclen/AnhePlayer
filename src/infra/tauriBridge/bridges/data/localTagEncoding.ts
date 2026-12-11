/**
 * 检测本地曲库记录中是否仍保留了疑似 Latin-1 错解码的中文乱码或替换符 `\uFFFD`，
 * 以便扫描器在增量扫描时自动按原路径重新解析修复，不丢失歌单关联。
 */
const SAFE_WESTERN_LATIN1 = new Set([
    'café',
    'éric',
    'naïve',
    'señor',
    'björk',
    'beyoncé',
    'füße',
    'süß',
    'été',
    'sigur rós',
    // 完整单词加入白名单，避免后续收紧检测规则时把西文重音词误判为乱码
    'motörhead',
]);

export function looksLikeTagMojibake(value: unknown): boolean {
    if (typeof value !== 'string' || !value.trim()) return false;
    if (value.includes('\uFFFD')) return true;

    let hasHighLatin1 = false;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code > 0xff) return false;
        if (code >= 0x80) hasHighLatin1 = true;
    }
    if (!hasHighLatin1) return false;

    const lower = value.trim().toLowerCase();
    if (SAFE_WESTERN_LATIN1.has(lower)) return false;

    // 含 C1 控制字符（0x80..0x9F）或连续两个高字节时极可能是 GBK/UTF-8 误解码为 Latin-1
    let consecutiveHigh = 0;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 0x80 && code <= 0x9f) return true;
        if (code >= 0x80) {
            consecutiveHigh += 1;
            if (consecutiveHigh >= 2) return true;
        } else {
            consecutiveHigh = 0;
        }
    }
    return false;
}

export function needsLocalMetadataEncodingRepair(row: {
    title?: string;
    artist?: string;
    album?: string;
}): boolean {
    return (
        looksLikeTagMojibake(row.title) ||
        looksLikeTagMojibake(row.artist) ||
        looksLikeTagMojibake(row.album)
    );
}
