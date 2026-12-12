// 仅覆盖更新清单共享纯函数：不执行 minisign、不读取真实私钥、不依赖构建产物。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
    LEGACY_REPOSITORY,
    MAIN_REPOSITORY,
    SUPPORTED_REPOSITORIES,
    UPDATER_PLATFORM_ASSETS,
    buildTransitionManifests,
    buildUpdaterManifest,
    releaseAssetUrl,
    releaseDownloadBase,
    renderUpdaterManifest,
    requireSupportedRepository,
    resolveRepositoryTarget,
} from './desktop-updater-manifest-lib.mjs';

const version = '1.0.89';
const tag = `v${version}`;
const pubDate = '2026-12-12T08:00:00.000Z';
const notes = '新增播放列表入口\n修复 QQ 音乐登录验证';
const oldBase = `https://github.com/${LEGACY_REPOSITORY}/releases/download/${tag}/`;
const newBase = `https://github.com/${MAIN_REPOSITORY}/releases/download/${tag}/`;

const signatures = {
    // 含内部换行，用于确认签名文本原样保留、不重新编码。
    nsis: 'dW50cnVzdGVkIGNvbW1lbnQ6IHRhdXJpIHNpZ25hdHVyZQpzaWduYXR1cmU=\ndHJ1c3RlZCBjb21tZW50OiB2ZXJzaW9uOjEuMC44OQ==',
    msi: 'bXNpLXNpZ25hdHVyZS10ZXh0K3NsYXNoLw==',
    deb: 'ZGViLXNpZ25hdHVyZS10ZXh0',
    app: 'YXBwLXNpZ25hdHVyZS10ZXh0',
};

const assets = {
    nsis: { fileName: `AnhePlayer_${version}_x64-setup.exe`, signature: signatures.nsis },
    msi: { fileName: `AnhePlayer_${version}_x64_en-US.msi`, signature: signatures.msi },
    deb: { fileName: `AnhePlayer_${version}_amd64.deb`, signature: signatures.deb },
    app: { fileName: `AnhePlayer_${version}_aarch64.app.tar.gz`, signature: signatures.app },
};

const build = (mainRepository = MAIN_REPOSITORY, assetOverrides = {}) =>
    buildTransitionManifests({
        version,
        notes,
        pubDate,
        mainRepository,
        assets: { ...assets, ...assetOverrides },
    });

// 去掉 URL 字段后的清单，用于断言两份清单其余内容一致。
const withoutUrls = (manifest) => ({
    ...manifest,
    platforms: Object.fromEntries(
        Object.entries(manifest.platforms).map(([target, entry]) => {
            const { url, ...rest } = entry;
            assert.ok(url, `${target} 缺少 URL`);
            return [target, rest];
        }),
    ),
});

test('仓库目标解析：显式参数优先，缺省落到新主库', () => {
    assert.deepEqual(SUPPORTED_REPOSITORIES, [MAIN_REPOSITORY, LEGACY_REPOSITORY]);
    assert.equal(resolveRepositoryTarget(undefined, {}), MAIN_REPOSITORY);
    assert.equal(
        resolveRepositoryTarget(undefined, { GITHUB_REPOSITORY: undefined }),
        MAIN_REPOSITORY,
    );
    assert.equal(
        resolveRepositoryTarget(undefined, { GITHUB_REPOSITORY: LEGACY_REPOSITORY }),
        LEGACY_REPOSITORY,
    );
    assert.equal(
        resolveRepositoryTarget(LEGACY_REPOSITORY, { GITHUB_REPOSITORY: MAIN_REPOSITORY }),
        LEGACY_REPOSITORY,
    );
    assert.equal(
        resolveRepositoryTarget(MAIN_REPOSITORY, { GITHUB_REPOSITORY: LEGACY_REPOSITORY }),
        MAIN_REPOSITORY,
    );
});

test('错误仓库、跨 owner 与多余路径一律拒绝且不回退', () => {
    const invalid = [
        '',
        'raclen/AnhePlayer-Desktop/extra',
        'raclen/AnhePlayer/releases',
        'evil/AnhePlayer',
        'evil/AnhePlayer-Desktop',
        'raclen/AnhePlayer-Extra',
        'raclen/anheplayer',
        'https://github.com/raclen/AnhePlayer',
        ' raclen/AnhePlayer',
        'raclen/AnhePlayer ',
        'raclen/AnhePlayer.git',
        'AnhePlayer',
        42,
    ];
    for (const repository of invalid) {
        assert.throws(() => requireSupportedRepository(repository), /不支持的更新仓库/);
        // 显式传入错误仓库时不能回退到合法的 GITHUB_REPOSITORY。
        assert.throws(
            () => resolveRepositoryTarget(repository, { GITHUB_REPOSITORY: MAIN_REPOSITORY }),
            /不支持的更新仓库/,
        );
        assert.throws(
            () =>
                buildTransitionManifests({
                    version,
                    notes,
                    pubDate,
                    mainRepository: repository,
                    assets,
                }),
            /不支持的更新仓库/,
        );
    }
    assert.throws(
        () => resolveRepositoryTarget(undefined, { GITHUB_REPOSITORY: 'evil/AnhePlayer' }),
        /不支持的更新仓库/,
    );
    assert.throws(() => releaseDownloadBase('other/repo', tag), /不支持的更新仓库/);
});

test('新旧库生成各自的 Release URL，文件名按 URI 组件编码', () => {
    const { latest, legacy } = build();
    const msiName = encodeURIComponent(assets.msi.fileName);
    assert.equal(latest.platforms['windows-x86_64-msi'].url, `${newBase}${msiName}`);
    assert.equal(legacy.platforms['windows-x86_64-msi'].url, `${oldBase}${msiName}`);
    for (const entry of Object.values(latest.platforms)) {
        assert.equal(new URL(entry.url).origin, 'https://github.com');
        assert.ok(entry.url.startsWith(newBase));
        assert.ok(!entry.url.includes(`/${LEGACY_REPOSITORY}/`));
    }
    for (const entry of Object.values(legacy.platforms)) {
        assert.ok(entry.url.startsWith(oldBase));
        assert.ok(!entry.url.includes(`/${MAIN_REPOSITORY}/`));
    }
    assert.ok(!newBase.startsWith(oldBase));
    // encodeURIComponent 不转义括号，只编码空格、加号等 URI 保留字符。
    assert.equal(
        releaseAssetUrl(MAIN_REPOSITORY, tag, 'Anhe Player+1.0.89 (x64).exe'),
        `${newBase}Anhe%20Player%2B1.0.89%20(x64).exe`,
    );
    assert.equal(
        releaseAssetUrl(LEGACY_REPOSITORY, tag, 'a+b&c#d.msi'),
        `${oldBase}a%2Bb%26c%23d.msi`,
    );
});

test('两份清单除 URL 外的字段完全一致', () => {
    const { latest, legacy } = build();
    assert.deepEqual(withoutUrls(latest), withoutUrls(legacy));
    assert.equal(JSON.stringify(withoutUrls(latest)), JSON.stringify(withoutUrls(legacy)));
    assert.equal(latest.version, version);
    assert.equal(legacy.version, latest.version);
    assert.equal(latest.notes, notes);
    assert.equal(legacy.notes, latest.notes);
    assert.equal(latest.pub_date, pubDate);
    assert.equal(legacy.pub_date, latest.pub_date);
    assert.deepEqual(Object.keys(latest.platforms), Object.keys(legacy.platforms));
    for (const target of Object.keys(latest.platforms)) {
        const current = latest.platforms[target];
        const compat = legacy.platforms[target];
        assert.equal(current.signature, compat.signature);
        assert.notEqual(current.url, compat.url);
        assert.deepEqual(Object.keys(current), ['url', 'signature']);
        assert.deepEqual(Object.keys(compat), ['url', 'signature']);
        assert.equal(
            new URL(current.url).pathname.split('/').at(-1),
            new URL(compat.url).pathname.split('/').at(-1),
        );
    }
});

test('MSI/NSIS/Linux/macOS 平台键映射到对应签名产物', () => {
    const { latest } = build();
    const expected = [
        ['windows-x86_64', 'nsis'],
        ['windows-x86_64-nsis', 'nsis'],
        ['windows-x86_64-msi', 'msi'],
        ['linux-x86_64', 'deb'],
        ['linux-x86_64-deb', 'deb'],
        ['darwin-aarch64', 'app'],
        ['darwin-aarch64-app', 'app'],
    ];
    assert.deepEqual(Object.entries(UPDATER_PLATFORM_ASSETS), expected);
    assert.deepEqual(
        Object.keys(latest.platforms),
        expected.map(([target]) => target),
    );
    for (const [target, assetKey] of expected) {
        const entry = latest.platforms[target];
        assert.equal(entry.signature, assets[assetKey].signature);
        assert.equal(
            new URL(entry.url).pathname.split('/').at(-1),
            encodeURIComponent(assets[assetKey].fileName),
        );
    }
    assert.ok(latest.platforms['windows-x86_64'].url.endsWith('x64-setup.exe'));
    assert.ok(latest.platforms['windows-x86_64-msi'].url.endsWith('x64_en-US.msi'));
    assert.ok(latest.platforms['linux-x86_64-deb'].url.endsWith('amd64.deb'));
    assert.ok(latest.platforms['darwin-aarch64-app'].url.endsWith('aarch64.app.tar.gz'));
});

test('签名文本原样进入两份清单', () => {
    const { latest, legacy } = build();
    assert.ok(signatures.nsis.includes('\n'));
    assert.equal(latest.platforms['windows-x86_64'].signature, signatures.nsis);
    assert.equal(legacy.platforms['windows-x86_64'].signature, signatures.nsis);
    const rendered = renderUpdaterManifest(latest);
    assert.ok(rendered.endsWith('\n'));
    assert.equal(rendered, `${JSON.stringify(latest, null, 2)}\n`);
    const reparsed = JSON.parse(rendered);
    assert.deepEqual(reparsed, latest);
    assert.equal(reparsed.platforms['windows-x86_64'].signature, signatures.nsis);
});

test('清单 URL 对含空格与符号的文件名做编码', () => {
    const { latest } = build(MAIN_REPOSITORY, {
        nsis: { fileName: 'Anhe Player+Setup (1).exe', signature: signatures.nsis },
    });
    assert.equal(
        latest.platforms['windows-x86_64'].url,
        `${newBase}Anhe%20Player%2BSetup%20(1).exe`,
    );
    assert.equal(
        latest.platforms['windows-x86_64-nsis'].url,
        latest.platforms['windows-x86_64'].url,
    );
});

test('显式以旧库为主目标时两份清单都指向旧库', () => {
    const { latest, legacy } = build(LEGACY_REPOSITORY);
    for (const manifest of [latest, legacy]) {
        for (const entry of Object.values(manifest.platforms)) {
            assert.ok(entry.url.startsWith(oldBase));
        }
    }
    assert.deepEqual(latest, legacy);
});

test('原生更新入口保持新库精确前缀，不放宽下载白名单', () => {
    const source = fs.readFileSync(
        new URL('../src-tauri/src/commands/updater.rs', import.meta.url),
        'utf8',
    );
    assert.equal(
        source.match(/const MANIFEST_URL: &str =\s*"([^"]+)"/)[1],
        `https://github.com/${MAIN_REPOSITORY}/releases/latest/download/latest.json`,
    );
    assert.equal(
        source.match(/const RELEASE_PREFIX: &str =\s*"([^"]+)"/)[1],
        `https://github.com/${MAIN_REPOSITORY}/releases/download/`,
    );
    assert.ok(source.includes('original_url.starts_with(RELEASE_PREFIX)'));
});

test('标签构建与公开仅允许新库，旧库只允许手动验证构建', () => {
    const workflow = fs.readFileSync(
        new URL('../.github/workflows/tauri-build.yml', import.meta.url),
        'utf8',
    );
    const condition = (job) => {
        const match = workflow.match(
            new RegExp(
                `^    ${job}:\\r?\\n(?:        #[^\\r\\n]*\\r?\\n)*        if: ([^\\r\\n]+)`,
                'm',
            ),
        );
        assert.ok(match, `${job} 缺少任务条件`);
        return match[1];
    };
    assert.equal(
        condition('build-tauri'),
        `github.event_name == 'workflow_dispatch' || github.repository == '${MAIN_REPOSITORY}'`,
    );
    const releaseCondition =
        `github.repository == '${MAIN_REPOSITORY}' && github.event_name == 'push' && ` +
        "startsWith(github.ref, 'refs/tags/v')";
    assert.equal(condition('build-linux-macos'), releaseCondition);
    assert.equal(condition('publish'), releaseCondition);
    assert.ok(workflow.includes('path: latest-legacy.json'));
    assert.ok(workflow.includes('--draft=false --latest'));
});

test('缺少签名产物时给出明确错误', () => {
    assert.throws(
        () =>
            buildUpdaterManifest({
                version,
                notes,
                pubDate,
                repository: MAIN_REPOSITORY,
                assets: { ...assets, app: undefined },
            }),
        /缺少 app 更新产物/,
    );
});
