/**
 * 桌面端更新清单的共享纯函数（不读写文件、不调用 minisign、不访问网络）。
 *
 * 过渡期新主库 raclen/AnhePlayer-Desktop 与旧兼容库 raclen/AnhePlayer
 * 共用同一批原签名产物；旧客户端的 updater 只信任指向旧库的下载 URL，
 * 因此必须基于同一份签名数据生成两份除 URL 目标外完全一致的清单。
 */

export const MAIN_REPOSITORY = 'raclen/AnhePlayer-Desktop';
export const LEGACY_REPOSITORY = 'raclen/AnhePlayer';
export const SUPPORTED_REPOSITORIES = Object.freeze([MAIN_REPOSITORY, LEGACY_REPOSITORY]);

// 平台键到已签名产物的映射；同一产物可以服务多个别名键。
export const UPDATER_PLATFORM_ASSETS = Object.freeze({
    'windows-x86_64': 'nsis',
    'windows-x86_64-nsis': 'nsis',
    'windows-x86_64-msi': 'msi',
    'linux-x86_64': 'deb',
    'linux-x86_64-deb': 'deb',
    'darwin-aarch64': 'app',
    'darwin-aarch64-app': 'app',
});

const requireNonEmptyString = (value, label) => {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`${label} 必须是非空字符串`);
    }
    return value;
};

// 只接受两个精确 slug，禁止跨 owner、额外路径或大小写变体，且不回退到默认仓库。
export function requireSupportedRepository(repository) {
    if (!SUPPORTED_REPOSITORIES.includes(repository)) {
        throw new Error(
            `不支持的更新仓库 ${JSON.stringify(repository)}：只允许 ${MAIN_REPOSITORY}（新主库）` +
                `或 ${LEGACY_REPOSITORY}（旧兼容库）`,
        );
    }
    return repository;
}

// 显式参数优先于 GITHUB_REPOSITORY；两者都缺省时才使用新主库。
export function resolveRepositoryTarget(explicitRepository, environment = {}) {
    const repository = explicitRepository ?? environment.GITHUB_REPOSITORY ?? MAIN_REPOSITORY;
    return requireSupportedRepository(repository);
}

export function releaseDownloadBase(repository, tag) {
    requireSupportedRepository(repository);
    requireNonEmptyString(tag, '发布标签');
    return `https://github.com/${repository}/releases/download/${tag}/`;
}

export function releaseAssetUrl(repository, tag, fileName) {
    requireNonEmptyString(fileName, '安装包文件名');
    return releaseDownloadBase(repository, tag) + encodeURIComponent(fileName);
}

export function buildUpdaterManifest({ version, notes, pubDate, repository, assets }) {
    requireSupportedRepository(repository);
    requireNonEmptyString(version, '版本号');
    requireNonEmptyString(pubDate, 'pub_date');
    if (typeof notes !== 'string') {
        throw new Error('notes 必须是字符串');
    }
    const tag = `v${version}`;
    const platforms = {};
    for (const [target, assetKey] of Object.entries(UPDATER_PLATFORM_ASSETS)) {
        const asset = assets?.[assetKey];
        if (!asset) {
            throw new Error(`缺少 ${assetKey} 更新产物`);
        }
        requireNonEmptyString(asset.fileName, `${assetKey} 安装包文件名`);
        requireNonEmptyString(asset.signature, `${assetKey} 签名`);
        platforms[target] = {
            url: releaseAssetUrl(repository, tag, asset.fileName),
            signature: asset.signature,
        };
    }
    return { version, notes, pub_date: pubDate, platforms };
}

// 两份清单共用同一版本、说明、发布时间与签名文本，只有 URL 目标不同。
export function buildTransitionManifests({ version, notes, pubDate, mainRepository, assets }) {
    const repository = requireSupportedRepository(mainRepository);
    return {
        latest: buildUpdaterManifest({ version, notes, pubDate, repository, assets }),
        legacy: buildUpdaterManifest({
            version,
            notes,
            pubDate,
            repository: LEGACY_REPOSITORY,
            assets,
        }),
    };
}

export function renderUpdaterManifest(manifest) {
    return `${JSON.stringify(manifest, null, 2)}\n`;
}
