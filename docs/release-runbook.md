<!-- 文件用途：启动器发版 SOP。版本坐标、更新说明、CI 出包、公证、安装与更新验收全在这。 -->
# 发版手册

一条版本从改坐标到用户收到更新，只走这一条路；两边（GitHub release 与分发平台）用同一份包、同一个 sha256。

## 0. 发版前

1. 改版本**只改** `version.json`，然后 `node scripts/version.mjs --sync`，把 `tauri.conf.json` 与 `Cargo.toml` 两个副本一起提交。`node scripts/version.mjs --check` 必须绿。
2. 写 `release-notes/<版本>.md`（纯文本、逐行、≤ 8KB）。这份文本会同时成为：版本清单的 `notes` 字段（参与签名、更新器展示给用户）、GitHub release 的正文。没有这个文件时 CI 用「上一个 `launcher-v*` tag 到 HEAD 的提交标题」兜底，但正式版建议手写。
3. 表单里的 `appName` 固定写 `DSH Launcher`，`assetBaseUrl` 固定是 `https://github.com/WNLUO/dsh-desktop-launcher/releases/latest/download`，由 CI 传给清单生成脚本；本地手工生成时也要带上，否则更新器回退默认地址。

## 1. 本地自检（不跑整包）

```bash
npm ci
npm run build                       # 产出 dist/，生产包里不能有 mock
grep -ri mock dist/ || echo 干净
node --test sidecar/test/*.test.mjs
node --test scripts/*.test.mjs
cargo test --manifest-path src-tauri/Cargo.toml --lib
node scripts/version.mjs --check
```

页面开发用 `npm run dev`（127.0.0.1:5173，热更新）；要真壳联调用 `npx @tauri-apps/cli@2.13.0 dev`（先另开一个 `npm run dev`）。

## 2. 提交与打 tag

提交信息按本仓约定：`feat|fix|chore(范围): 中文标题`。tag 形如 `launcher-v0.2.0`，与 `version.json` 必须一致，CI 的 release 腿会挡不一致的情况。

```bash
git tag launcher-v0.2.0
git push origin main && git push origin launcher-v0.2.0
```

## 3. CI 会做什么（顺序固定）

```
五平台矩阵构建（并行） → release（统一资产名、核对五平台齐全、生成清单、签名、挂 release）
                        ↘ 公证（workflow_run，后台跑，回写 sha256 后重签）→ 分发平台同步
```

- 资产名统一为 `DSH.Launcher_<版本>_<arch>.<ext>`；清单 key、`downloadName`、release 资产名、公证覆盖四处都用这个名字。
- 检查结果看 Actions 页面；最慢的是公证（重编 macOS 两架构）。具体触发、缓存、并发、降级矩阵见 [docs/ci.md](ci.md)。

## 4. 发布后验收

```bash
gh release view launcher-v0.2.0 --json assets -q '.assets[].name'
curl -sL https://github.com/WNLUO/dsh-desktop-launcher/releases/latest/download/launcher-manifest.json | head -40
```

要点：release 上资产名与清单里的 `downloadName` 一致；清单带 `notes`、`appName`、`assetBaseUrl`；有签名时用内置公钥验得过。

## 4.5 同步到分发平台（本机执行）

分发平台的服务器连不上 GitHub，GitHub runner 连不上分发平台，所以这一步固定在本机做：
先从 tag 对应的 release 拉安装包并按清单校验 sha256，再逐个平台上传。

```bash
node scripts/sync-platform.mjs --version 0.2.2            # 默认 stable、标记为最新
node scripts/sync-platform.mjs --version 0.2.2 --dry-run  # 只列计划
```

配置读环境变量，没设时读 `~/.dsh/launcher/platform.env`（KEY=VALUE，0600）：`DIST_BASE_URL`、
`DIST_API_TOKEN`、`DIST_APP_ID_MACOS`、`DIST_APP_ID_WINDOWS`，Linux 有应用记录后再加 `DIST_APP_ID_LINUX`。
Linux 目前没有平台应用记录，脚本会跳过并提示。上传后平台会按版本存储，本地缓存在
`~/.dsh/launcher/release-assets`，可复用。

## 5. 安装与更新验收

1. 从 release 下载对应平台的包，直接覆盖安装当前电脑的版本（不保留备份）。
2. 清掉历史状态：`rm -f ~/.dsh/launcher/update-status.json`。
3. 打开启动器：应当自动检查更新、显示版本对比与更新说明、自动下载并进入「即将退出并重启」；安装后重新打开，版本已是新版，`update-status.json` 里 `status=installed`。
4. 失败验收：把清单里的 sha256 改坏再走一次，界面应显示「校验更新包失败」这类可读原因，旧版仍能打开。

平台安装差异（已实现）：macOS 退出后把新 `.app` 原子替换进 `/Applications` 再拉起；Windows 退出后用 `msiexec /i` 等待安装完再重启；Linux AppImage 覆盖原文件、deb 走 `pkexec dpkg -i`（没有 pkexec 时给手动命令）。

## 6. 失败处置

- 某一平台腿红：只重跑那条腿；不要重跑整个 build。tag 发布后**禁止**重跑 build —— 它会用未公证包覆盖 release 上已公证的 DMG，并重新生成 `notarized:false` 的清单。要重来就抬版本号。
- 公证失败：手动触发公证工作流（可传 version），它按 tag 检出、覆盖同名资产、回写清单并重签。
- 分发平台同步失败：不影响 GitHub 下载与更新检查；脚本会逐个报失败的包和 HTTP 状态，修好网络或凭据后重跑同一条命令即可。
- 缺密钥时按未签名 / 未公证轨先发，不挡下载；具体降级见 ci.md。
