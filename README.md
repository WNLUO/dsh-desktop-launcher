<!-- 文件用途：本仓总说明，定义产品形态、与 DSH 的关系、能力边界与当前实现状态。 -->

# 桌面远控（远控桌面端）

**项目代号：桌面远控 / 远控桌面端**（仓名 `dsh-desktop-launcher`）。日常提到这两个名字，指的都是这个项目。

一句话：一个独立安装、装在「什么都不想装」的电脑上的桌面程序。本机不需要 DSH，也不需要装我们的插件；远端那台照旧装 DSH 和插件。

打开是一个设备管理窗：设备列表、添加设备、打开窗口、看线路、撤销。点一台设备开一个独立窗口，几台可以同时开着，互不干扰。窗口的样子、快捷键、时长沿用现有的远程电脑窗口，不另做一套。

## 和 DSH 的关系

启动器复用 DSH 现有的几件东西，但源码不进本仓：

- **桌面显示壳**：复用 `dsh-mobile-shell` 的窗口二进制，随启动器一起打包。本仓不做屏幕镜像，只把一次性回环地址交给它。
- **隧道助手**：复用现有的 tailcat 二进制，隧道和点对点两条通道靠它，随包走。
- **总控**：复用现有的应用订阅口，不改动。拿绑定里的实例号和令牌订阅，收线路快照与掉线通知。
- **连接引擎**：独立共享包 `dsh-remote-engine`，配对、加密、选路、本机入口都在那里实现，插件和本侧车共用一份协议。构建时从共享包仓库取源码和依赖放进侧车资源目录，发布包不靠机器上装了插件。

链路：启动器 → Node 侧车（本机）→ 远端 DSH 插件；窗口是随包携带的显示壳，只认本机一次性回环入口。

## 能力边界（不做，不是待办）

- 不做屏幕镜像：不传画面、不注入键鼠。那套东西要在远端加截屏和输入能力，直接推翻项目能力边界，断网还会黑屏。
- 不给远端加 shell、系统设置、任意文件写入的口子。
- 不把长期凭据写进邀请串。邀请是一次性、十分钟有效的明文，谁拿到都能读；里面只有实例号、名字、票据和线路快照。总控地址、总控令牌、实例历史密钥只在配对加密回包里给，只存本机凭据区，不进日志和诊断附件。
- 本机入口只绑回环 `127.0.0.1`，窗口地址一次性、十分钟有效。远端撤销授权后，连接和窗口都断。
- 总控只存密文，看不到线路内容；它不参与绑定。

## 当前实现状态

| 位置 | 状态 |
| --- | --- |
| `src-tauri/` | Tauri 主程序、设备 IPC、侧车进程管理、一机一窗口 |
| `src/` | 设备管理窗（Vite 前端），真连侧车控制口 |
| `sidecar/` | 绑定、配对、选路、传输、本机回环入口、总控订阅；控制口只绑回环 |
| `scripts/` | 版本坐标同步、清单生成与公证回写、清单签名 |
| `.github/workflows/` | 五平台构建、自检、release、公证、分发平台上传 |

图标用官网 logo 裁切生成。下面几项要外部凭据才真正生效，凭据不齐时按未签名/未公证轨先发，不挡用户下载。

## 无界面调试（CLI）

不开桌面壳也能在终端里起侧车、添加和打开设备、看状态与线路、诊断、检查更新、看日志：

```bash
node scripts/launcher-cli.mjs sidecar start --port 47821
node scripts/launcher-cli.mjs status
node scripts/launcher-cli.mjs device add -
node scripts/launcher-cli.mjs device open <instanceId>
```

默认输出一行 JSON，加 `--human` 出人读文本；stdout 只放结果，进度和错误走 stderr。命令、退出码和「添加 → 打开 → 诊断 → 看线路」排查流程见 [docs/cli.md](docs/cli.md)。

## 开发：网页热更新

界面就是普通网页（`src/`，Vite）。开发时直接开浏览器，改完立刻生效，不用编译桌面壳、也不用开 Tauri：

```bash
npm install
npm run dev        # http://127.0.0.1:5173，浏览器里带 mock 数据可直接操作
```

没有 Tauri IPC 时页面会加载 `src/dev/` 的 mock 数据并标出「浏览器 mock 模式」；生产构建把 mock 整段删掉。要连真侧车就用 `npx @tauri-apps/cli@2.13.0 dev`（先另开一个终端跑 `npm run dev`），窗口里走真实 IPC。

## 目录

- `version.json` — 版本坐标**唯一真源**；`tauri.conf.json` 与 `Cargo.toml` 里的版本号是它的副本。
- `package.json` / `vite.config.mjs` — 前端开发与构建，产物 `dist/` 由 Tauri 打进包。
- `scripts/version.mjs` — `node scripts/version.mjs --sync` 把真源写进两个副本；`--check` 校验三者一致（CI 跑这个）。
- `src-tauri/` — Tauri 主程序，只管界面、设备、侧车进程和窗口。
- `src/` — 设备管理窗前端。
- `sidecar/` — Node 侧车，对主程序只开 `127.0.0.1` 控制口。
- `scripts/launcher-cli.mjs` — 无界面调试入口。
- `docs/` — CLI、CI 与发版手册。
- `.github/workflows/` — 构建、release、自检。

JSON 文件刻意不加文件头注释（注释会破坏解析），用途见上面的目录说明和文件名；其余文本文件都在开头写了用途。

## 版本、构建与发布

改版本只改 `version.json`，然后跑 `node scripts/version.mjs --sync`，把三个文件一起提交。

`build.yml` 在五个平台原生 runner 上构建安装包：mac arm64 / x64、linux arm64 / x64、win x64。打 `launcher-v<版本>` 标签时用工作流自带令牌把安装包挂到 GitHub release，不存长期密钥。

分发两条都走：GitHub release 是主入口、由 CI 发布；APP 分发系统放同样的包，发版后在本机用 `scripts/sync-platform.mjs` 从 release 拉取再上传（详见发版手册）。两条渠道必须指向**同一份包、同一个 sha256**，不能平台一份、GitHub 另一份内容不同。分发平台不用为启动器加产品类型，一条应用记录加多版本就够；那侧真正要补的是 Linux 平台支持（白名单、包格式、数据库枚举、前端下拉、对外文档）。Linux 的 x64/arm64 用 `stable-x64` / `stable-arm64` 两条渠道区分，不动分发平台现有的 ABI 判据。

打开界面时自动检查一次版本清单，有新版就显示版本对比与更新说明（清单里的 `notes`，参与签名），随后自动下载、校验、安装并重启，不需要用户再去点。下载按清单核对 sha256 和大小，清单带签名时用内置公钥验 Ed25519——离线私钥签名、客户端只放公钥，验不过不装。下载 / 验签 / 安装 / 切换分步走，任一步失败都保持旧版可用，并把失败阶段和原因显示出来；上次更新的结果写在 `~/.dsh/launcher/update-status.json`，下次打开展示一次。

平台安装差异：macOS 必须退出后替换 `/Applications` 里的应用再拉起（自动做，用户看不到拖拽步骤）；Windows 退出后用 `msiexec /i` 等安装结束再重启；Linux AppImage 覆盖原文件，deb 走 `pkexec dpkg -i`，没有 polkit 时给手动命令。

`launcher-v<版本>` 标签的 release 工作流在生成清单后用私钥签名；公证工作流回写 sha256 后用同一把私钥重签。公钥固定写死在侧车里，换钥必须发新版。

完整发版步骤（版本坐标、更新说明文件、自检、打 tag、验收、失败处置）见 [docs/release-runbook.md](docs/release-runbook.md)，CI 的触发、并发与降级见 [docs/ci.md](docs/ci.md)。

## macOS 公证：两条轨都发

macOS 安装包走两条轨，同一个版本号：

- **先发未公证版**：tag 一推，`build.yml` 就产出未签名 / 未公证的 DMG，先挂到 release、先上分发清单。用户检测到更新自己装上就行；首次打开按系统提示「右键 → 打开」放行。
- **公证版后台补**：`notarize.yml` 同时用 Developer ID 签名后提交 Apple 公证，慢就慢在后台走，不卡先发。公证通过后把同版本的 DMG 覆盖到 release，清单里的 sha256 同步更新。已经装了未公证版的人不用重装——同一个版本号，功能一样；新下载的人拿到的是干净可开的公证版。

没配公证密钥时 `notarize.yml` 直接跳过，release 上就是未公证版，不影响先发。这意味着早期版本可能长期只有未公证包，用户按上面的方式打开即可。

## 发布前要配的密钥

都在仓库 Actions secrets 里，缺哪样对应的能力就跳过，不挡其他轨先发：

- `LAUNCHER_SIGNING_KEY`：清单签名私钥（PEM）。公钥写死在侧车里，换钥要发新版。
- `MACOS_CERT_P12`、`MACOS_CERT_PASSWORD`、`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_PASSWORD`：macOS 公证；可选 `MACOS_KEYCHAIN_PASSWORD`、`MACOS_SIGNING_IDENTITY`。
- `WINDOWS_CERT_P12`、`WINDOWS_CERT_PASSWORD`：Windows 安装包签名，base64 的 PFX。
- 分发平台：不走 GitHub Actions，发版后在本机跑 `node scripts/sync-platform.mjs --version <版本>`。配置放在 `~/.dsh/launcher/platform.env`（0600，`DIST_BASE_URL` / `DIST_API_TOKEN` / 各平台 App ID）；平台服务器连不上 GitHub，所以由本机拉 release 再上传。Linux 目前没有平台应用记录，只在 GitHub 提供。

Windows 签名这轮不做：安装包照常产出，首次打开会有 SmartScreen 提示。以后买了代码签名证书，把 `WINDOWS_CERT_P12` 和 `WINDOWS_CERT_PASSWORD` 两项加进来即可，工作流已经接好，缺这两项就自动跳过。

## 已定事项

- **连接引擎共享包**：`dsh-remote-engine`，版本 `0.1.0`，源码在公开仓 `WNLUO/dsh-remote-engine`，由该仓的 OIDC 工作流打 `engine-v<版本>` 标签发到 npm。首次发布前需在 npmjs.com 的包设置里登记 GitHub Actions 受信任发布者（repo `WNLUO/dsh-remote-engine`，工作流 `publish.yml`）；登记之前发布会失败，本仓构建走检出共享包仓那条路，不依赖 npm 已经发好。
- **图标**：用官网的 AI-HUB logo（`website/src/assets/ai-hub-logo.png`）按透明包围盒裁成正方形生成四个尺寸，不另画。
- **Linux 分发**：分发平台的 Linux 平台支持代码已在那侧本地提交，暂不推线上；Linux 安装包以 GitHub release 为主要下载入口，平台侧留着能力备用。macOS / Windows 仍走分发平台 + GitHub 双轨同一份包。
