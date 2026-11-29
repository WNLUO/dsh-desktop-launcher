<!-- 文件用途：四个 GitHub Actions 工作流的触发、依赖、并发与降级规则，避免重复踩坑。 -->
# CI 说明

## 工作流与触发

| 工作流 | 触发 | 作用 |
| --- | --- | --- |
| `build.yml` 启动器五平台构建 | push（分支 `**`、tag `launcher-v*`）、手动 | 五平台安装包；tag 时统一资产名、核对齐全、生成并签名清单、挂 release |
| `test.yml` 骨架自检 | push（含 tag）、PR、手动 | 版本坐标、Node 自检、`cargo check --locked`、Windows 腿跑不依赖引擎的测试 |
| `notarize.yml` macOS 后台公证 | `workflow_run`（build 完成）、手动 | 重编并公证 macOS 两架构，覆盖同名资产、回写 sha256 并重签清单 |
| `upload-platform.yml` 同步安装包到分发平台 | 仅手动 | 把 release 资产推到分发平台；GitHub runner 到平台网络不稳，不挂在发版流程上 |

## 依赖顺序

```
五平台 build（并行 matrix） → release（唯一清单写者） → 公证（改 sha256/标记后重签）
分发平台同步：不自动触发，需要时手动跑 workflow_dispatch
```

- 五平台 matrix 本来就是一腿一 runner 并行，`fail-fast: false`；跨工作流没有声明式依赖，靠 `workflow_run` 串联。
- release 腿必须先完成 `verify`（五平台资产齐全）再生成清单；公证覆盖后必须重签，否则更新器验签失败。

## 并发与缓存

- `build.yml` 顶层 `concurrency: build-<ref>`：分支连推取消旧构建；tag 构建不取消（`cancel-in-progress` 对 tag 为 false）。
- Rust 用 `Swatinem/rust-cache`，`shared-key` 带平台；公证与 test 各自独立 key，互不污染。
- 每个 job 都有 `timeout-minutes`，挂死不会长期占 runner。

## 权限

- workflow 级只给 `contents: read`；release 腿、公证腿在 job 级单独给 `contents: write`（公证另需 `actions: write`）。
- 不存长期克隆密钥，release 用 `GITHUB_TOKEN`；清单签名私钥只从 secret 读，公钥写死在侧车。

## 密钥缺失时的降级

| 缺什么 | 结果 |
| --- | --- |
| 清单签名私钥 | 清单不签名，更新器只做 sha256/大小校验 |
| macOS 证书 / 公证账号 / 钥匙串口令 / 签名身份任一项 | 跳过公证，release 上就是未公证 DMG；更新器仍可安装 |
| Windows 证书 | 安装包照常产出，首次运行有 SmartScreen 提示 |
| 分发平台三项 / Linux 的 App ID | 只影响平台同步，GitHub 下载与更新检查不受影响；Linux 未配 ID 时该平台跳过 |

## 重跑规则

- 普通分支：随便重跑。
- tag 发布后：只允许重跑公证或分发平台同步；**不要重跑 build**（会用未公证包覆盖已公证资产并重新生成清单）。
- 真要重发同版本：抬版本号重新打 tag。

## 文件命名

资产统一 `DSH.Launcher_<版本>_<arch>.<ext>`（arch 取值 `aarch64`/`x64`/`arm64`），规范由 `scripts/ci-normalize-assets.mjs` 执行，清单 key 为 `平台/文件名`，`downloadName` 与 release 资产名相同。

## 本地能验的与只能靠真 CI 的

- 本地可验：Node 全部测试、`cargo test`/`cargo check`、清单生成与签名链路（假资产目录 + 临时 Ed25519 密钥）、资产规范化与齐全性断言、YAML 结构。
- 只能靠真实 CI：五平台 Tauri 编译与打包文件名、rust-cache 命中、Windows runner 的 Git Bash/PowerShell 行为、公证与 `gh release` 交互、`workflow_run` 检出语义。
