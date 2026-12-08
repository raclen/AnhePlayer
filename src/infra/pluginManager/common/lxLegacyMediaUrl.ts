/** 仅保留已知旧网关的 QQ 路由迁移，不代替脚本改音质或重定向其他域名。 */
export function applyLegacyLxUrlCompatibility(url: string, sourceKey: string): string | undefined {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
    try {
        const parsed = new URL(url);
        if (
            sourceKey === 'tx' &&
            parsed.hostname === 'music.haitangw.cc' &&
            !parsed.port &&
            !parsed.username &&
            !parsed.password &&
            parsed.pathname === '/kgqq/qq.php'
        ) {
            parsed.protocol = 'https:';
            parsed.pathname = '/kgqq1/qq.php';
            return parsed.toString();
        }
        // 不重新序列化其他地址，避免破坏短效签名。
        return url;
    } catch {
        return undefined;
    }
}
