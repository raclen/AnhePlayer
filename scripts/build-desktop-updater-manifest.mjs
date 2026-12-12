import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
    LEGACY_REPOSITORY,
    buildTransitionManifests,
    renderUpdaterManifest,
    resolveRepositoryTarget,
} from './desktop-updater-manifest-lib.mjs';

const [, , artifactDir, tag, repositoryArg, ...extraArgs] = process.argv;
assert.equal(
    extraArgs.length,
    0,
    '参数过多：用法 node scripts/build-desktop-updater-manifest.mjs <artifactDir> <tag> [repository]',
);
// 显式仓库参数 > GITHUB_REPOSITORY > 新主库；其他仓库一律报错，不做静默回退。
const mainRepository = resolveRepositoryTarget(repositoryArg, process.env);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const { version, changeLog } = readJson('release/version.json');
const config = readJson('src-tauri/tauri.conf.json');
const publicKey = Buffer.from(config.plugins.updater.pubkey, 'base64');
assert.equal(tag, `v${version}`);
assert.equal(config.version, version);
assert.equal(readJson('package.json').version, version);

const windows = 'AnhePlayer-Tauri-Windows';
const linux = 'AnhePlayer-Preview-x86_64-unknown-linux-gnu';
const mac = 'AnhePlayer-Preview-aarch64-apple-darwin';
const find = (directory, suffix) => {
    const files = fs.readdirSync(directory, { recursive: true, withFileTypes: true });
    const found = files.filter((file) => file.isFile() && file.name.endsWith(suffix));
    assert.equal(found.length, 1, `${directory} 应只有一个 ${suffix} 产物`);
    return path.join(found[0].parentPath, found[0].name);
};
const keyFile = path.join(artifactDir, 'updater.pub');
fs.writeFileSync(keyFile, publicKey);

function signedAsset(group, suffix) {
    const file = find(path.join(artifactDir, group), suffix);
    const signature = fs.readFileSync(`${file}.sig`, 'utf8').trim();
    const detached = Buffer.from(signature, 'base64');
    assert.ok(
        detached.toString('utf8').split(/\r?\n/)[2]?.endsWith(`\tversion:${version}`),
        `${file} 的签名未绑定版本 ${version}`,
    );
    const decodedSignature = path.join(artifactDir, 'updater.minisig');
    fs.writeFileSync(decodedSignature, detached);
    execFileSync('minisign', ['-V', '-m', file, '-p', keyFile, '-x', decodedSignature], {
        stdio: 'inherit',
    });
    return { fileName: path.basename(file), signature };
}

// macOS 更新器使用 .app.tar.gz，不使用用户手动安装的 .dmg。
assert.ok(find(path.join(artifactDir, mac), `_${version}_aarch64.dmg`));
const assets = {
    nsis: signedAsset(windows, `_${version}_x64-setup.exe`),
    msi: signedAsset(windows, `_${version}_x64_en-US.msi`),
    deb: signedAsset(linux, `_${version}_amd64.deb`),
    app: signedAsset(mac, '.app.tar.gz'),
};
const { latest, legacy } = buildTransitionManifests({
    version,
    notes: changeLog.join('\n'),
    pubDate: new Date().toISOString(),
    mainRepository,
    assets,
});
fs.writeFileSync('latest.json', renderUpdaterManifest(latest));
fs.writeFileSync('latest-legacy.json', renderUpdaterManifest(legacy));
console.log(
    `更新清单已生成：latest.json -> ${mainRepository}，latest-legacy.json -> ${LEGACY_REPOSITORY}`,
);
