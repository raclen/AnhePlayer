# 桌面端过渡版发布说明

> 新主仓库：`raclen/AnhePlayer-Desktop`。旧兼容仓库：`raclen/AnhePlayer`。
> 本文记录发布门槛与经批准后的操作顺序，不代表新仓库已创建、安装包已构建或任何 Release 已上线。

## 兼容策略

`v1.0.89` 安装后只从新主仓库检查和下载安装更新。`v1.0.88` 及更早的原 updater 客户端仍从旧仓库获取清单，且拒绝新仓库的安装包 URL。

因此过渡版须在两库使用同一套签名产物：

- 新库 `latest.json`：指向 `raclen/AnhePlayer-Desktop/releases/download/v1.0.89/`。
- 旧库 `latest.json`：来自生成脚本的 `latest-legacy.json`，指向 `raclen/AnhePlayer/releases/download/v1.0.89/`。
- 两库同平台安装包、`.sig`、签名版本约束必须完全相同，不能分别构建、重新签名或替换同 tag 的不同字节。
- 官网仍是 `https://anhe-player.loc.cc`。旧版 raw 公告继续保留 `master/release/version.json`。
- 原仓库不删除、不改名；历史 Releases、统计、Issues/PR 和子 fork 留在原处。

## 本地生成与校验接口

完成实际签名构建后，在项目根目录运行生成脚本；它使用 `minisign` 对原始产物验签，不接受缺少签名或版本不匹配的包。

```bash
node scripts/build-desktop-updater-manifest.mjs desktop-release-assets v1.0.89 raclen/AnhePlayer-Desktop
```

输出为新库的 `latest.json` 和旧库的 `latest-legacy.json`。两个文件的版本、公告、时间、平台和原签名相同，只有下载目标不同。目标只允许上述两个明确的仓库，不能传入任意 owner/repo。

Windows 构建中的初始 Tauri 清单按对应仓库进行检查：

```bash
node scripts/verify-updater-assets.mjs raclen/AnhePlayer-Desktop
```

非 UI 回归测试：

```bash
node --test scripts/updater-manifest.test.mjs
```

这些接口不生成假签名，也不绕过真实验签。纯函数测试通过不能代替实际签名安装包验证。

## CI 行为

- 新库 tag 构建采用现有 Windows、Linux、macOS 产物流程，验签后才公开 Release，并明确设置 Latest。
- 生成的 `latest-legacy.json` 保存为 `AnhePlayer-Legacy-Bridge-v1.0.89` artifact，供经批准的旧库同步使用；它不被当作新库正式 `latest.json` 上传。
- 旧库的 tag 自动构建/发版被禁用，防止再次构建出不同字节或误公开新仓库尚未就绪的过渡版。旧库仍可手动 dispatch 做不发版的验证构建。
- 新库的 `GITHUB_TOKEN` 只负责新库。旧库一次性同步使用经批准的本机 `gh` 账号，不默认增加跨仓库 PAT，也不自动向旧库写入。
- 新库必须重新配置原 `TAURI_SIGNING_PRIVATE_KEY` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；GitHub Secrets 不能反向导出明文。缺少原私钥的安全备份时停止，不生成新密钥替代。

## 经批准后的发布顺序

1. 创建公开独立新仓库，先关闭 Actions，再推正式分支；确认 `fork: false`。不导入历史 Releases，也不批量推历史标签触发构建。
2. 配置原签名密钥和必要权限，确认五个版本源一致；新库按过渡版标签构建、验签并先公开。
3. 实际下载新库各平台产物，核对 SHA-256、签名、版本和真实 URL。确认新安装的过渡版能够访问新库清单。
4. 将旧库 tag 发版 workflow 保持禁用；把过渡源码和 tag 同步到旧库一次，保留源码可追溯性与 raw 公告。此步骤需明确批准，不能把本地代码准备视为推送授权。
5. 下载新库已经验签的同版本安装包、`.sig` 和必要对应源码附件，并取出 legacy artifact。不要把新库 `latest.json` 原样复制到旧库。
6. 在独立暂存目录中将 `latest-legacy.json` 复制为 `latest.json`，创建旧库兼容 draft，上传相同产物和该旧目标清单。
7. 回读旧库各附件并比较 SHA-256，确认旧清单所有下载 URL 匹配旧客户端白名单；验收后再公开旧 Release 并设为旧库 Latest。
8. 官网下载数据源改为新库，保留旧历史入口；新 README/反馈入口指向新主库。官网源码位置及部署绑定需另行核实。

原包和源码归档作为不可信下载处理：每个下载放进独立新目录，生成和验证脚本在另一个目录执行，不从下载目录运行脚本或解压执行。原密钥只从仓库外安全位置读取，不进入 Git、文档或日志。

## 必须完成的真实验收

- [ ] 两个仓库的版本/tag、各平台包和签名一致；清单仅下载 URL 目标不同。
- [ ] 新库 Latest 与旧兼容 Latest 都明确为过渡版，非 draft/prerelease，官方和常用镜像可实际下载。
- [ ] 原 `v1.0.88` 客户端从旧库发现、下载、验签并安装过渡版，重启后测试数据保留。
- [ ] 安装后的过渡版实际读取新库清单，当前同版本时正确返回无新版本。
- [ ] 早期 raw 公告、官网实际下载、历史分享链接与原主题回退保持原有表现。
- [ ] Windows EXE/MSI 分别测试；Linux/macOS 未在对应平台实测时明确标注未验证。

不能把 HTTP 200、纯函数测试或编译通过当成安装升级闭环。过渡版到下一正式版（例如 `v1.0.90`）的实际安装升级，需要该版本真实签名产出后另行验证。

## 后续与失败处理

过渡版稳定后，后续常规发版仅在新库。旧库 Latest 保留最后一个稳定过渡版及其全部附件，让仍停留在旧版的用户先升级到过渡版，再转入新更新链路。

公开旧兼容 Release 前失败：保留 draft，旧库继续提供现有稳定版本。公开后发现问题：暂停发版，可把旧库 Latest 暂时恢复到上一稳定 Release，但不能删除已公开的包或用同 tag 覆盖不同字节。已经安装过渡版的用户不能靠旧清单自动降级，需要新库提供更高签名修复版本；地址本身错误时提供官网手动修复路径。

旧库不立即归档；当前未关闭 PR 的去向和旧库是否只读，由主人另行决定。任何阶段都不自动删除原仓库、修改用户曲库或轮换更新密钥。
