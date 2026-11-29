<!-- 文件用途：无界面调试 CLI 的命令、退出码、控制口契约与典型排查流程。 -->

# 无界面调试（CLI）

`scripts/launcher-cli.mjs` 让开发者在终端里完成「起侧车 → 添加设备 → 打开设备 → 看状态 / 线路 → 诊断 → 检查更新 → 看日志」，全程不需要打开 Tauri 桌面壳。它只调本机回环控制口，不自己实现配对、选路或网关。

```bash
node scripts/launcher-cli.mjs sidecar start --port 47821
node scripts/launcher-cli.mjs status
node scripts/launcher-cli.mjs device add -
node scripts/launcher-cli.mjs device open <instanceId>
node scripts/launcher-cli.mjs route status
```

默认每个子命令输出一行 JSON；加 `--human` 输出人读文本。stdout 只放结果，进度和错误只走 stderr。邀请串、票据、凭据、设备密钥、总控令牌都不会被打印。

## 子命令

| 命令 | 作用 | 说明 |
| --- | --- | --- |
| `sidecar start [--port N] [--dir DIR]` | 后台起侧车 | detached 运行，日志追加到 `~/.dsh/launcher/sidecar.log`；等 control.json 出现后输出 `{pid, port}` |
| `sidecar stop` | 停侧车 | 给 control.json 里的 pid 发 SIGTERM，等进程退出并清状态文件 |
| `sidecar status` | 看侧车是否在运行 | 输出 `{running, pid, port, startedAt, control}`；没在运行时退出码 3 |
| `status` | 调控制口 `status` 路由 | 侧车、绑定、网关、订阅总览 |
| `device list` | 调 `device.list` | 已绑定设备、状态、线路 |
| `device add <邀请串\|->` | 调 `device.add` | `-` 表示从 stdin 读邀请串；不回显邀请串 |
| `device open <instanceId>` | 调 `device.open` 并校验本机入口 | 拿到一次性 URL 后按浏览器导航头访问，跟随 303 带 cookie 校验 200 HTML，输出 `{ok, url, status, title}` |
| `device close <instanceId>` | 调 `device.close` | 关闭该设备的窗口网关 |
| `device remove <instanceId>` | 调 `device.remove` | 移除绑定与凭据 |
| `diag <instanceId> [--probe]` | 调 `diag` | `--probe` 让侧车实测线路 |
| `route status` | 调 `route.status` | 线路快照与总控订阅 |
| `update check [--current 0.1.2]` | 调 `update.check` | 不传 `--current` 时由侧车读当前版本 |
| `update install --version X` | 调 `update.install` | 只下载并校验更新包、回传文件路径，不启动系统安装器 |
| `logs [-n N]` | tail 日志 | 默认 50 行，读 `~/.dsh/launcher/sidecar.log` |
| `--help` | 打印用法 | 退出码 0 |

全局选项：

- `--control <path>`：控制口状态文件，默认 `~/.dsh/launcher/control.json`。
- `--dir <DIR>`：覆盖绑定目录（`sidecar start` 用），等价于侧车的 `DSH_LAUNCHER_DIR`。
- `--human`：人读输出。
- `--probe`：`diag` 的线路实测开关。

## 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 内部错误（控制口返回未知错误、请求失败、状态文件损坏等） |
| `2` | 用法错误（子命令、参数或取值不对） |
| `3` | 未绑定或找不到设备（没有 control.json、控制口不可达、`device_not_found`） |
| `4` | 线路全不通（`route_unavailable` / `REMOTE_CONNECT`，`device open` 会把每条线路的 errorCode 打在结果里） |
| `5` | 设备离线（`device_offline`） |

`device open` 失败时仍会在 stdout 给结构化结果：`{ok:false, url, status, error:{code,message}, routes:[{channel,errorCode}]}`，`routes` 来自控制口 `details`；人读模式会逐行列出通道和错误码。

## 控制口契约

CLI 只按下面的契约调用，路由本身由侧车实现：

- `status` → `{ok, sidecar:{pid,port,startedAt,engine}, bindings, gateways, subscriptions}`
- `diag` → `{ok, device:{instanceId,name,status,routes}, directory:{reachable,online,addresses}, connections?}`；请求体 `{instanceId, probe?}`
- `device.open` → `{url}`；线路失败时回 `{error:'route_unavailable', message, details}`，`details` 是 `"通道:错误码"` 数组
- `device.list` → `{devices:[{instanceId,name,status,routes,windowUrl}]}`
- `device.add` → `{device:{instanceId,name,status}}`
- `device.close` / `device.remove` → `{ok:true}`
- `route.status` → 与 `device open` 的线路快照同源
- `update.check` → `{currentVersion, manifestVersion, available}`
- `update.install` → `{version, file}`

控制口仍然只允许 `127.0.0.1`。请求必须 POST，并带本机控制令牌请求头（令牌来自 control.json）。

## 侧车寻址

- `DSH_CONTROL_PORT`：固定控制口端口（仍是 `127.0.0.1`，不能配成公网地址）；不设则系统随机分配。
- `DSH_CONTROL_TOKEN_FILE`：从文件读控制令牌；与 `DSH_CONTROL_TOKEN` 同时存在时环境变量优先。
- `sidecar start` 会在没有显式令牌时现场生成一枚，只经环境变量传给侧车进程，并写进 0600 的 control.json，不出现在命令行或日志里。
- 监听成功后侧车把 `{pid, port, token, startedAt}` 写到 `~/.dsh/launcher/control.json`（目录 0700、文件 0600，已存在就覆盖）；退出时按 pid 比对后删除。SIGTERM / SIGINT 会先关网关和会话再退出。

## 典型排查流程

1. **起侧车**：`sidecar start --port 47821`，再 `sidecar status` 确认 `running:true`。起不来先看 `logs`。
2. **添加设备**：`device add -` 从剪贴板 / stdin 粘邀请串。失败先看退出码：邀请串无效是用法或内部错误，不是「未绑定」。
3. **打开设备**：`device open <instanceId>`。成功会回标题；失败时看 `routes` 里每条线路的 errorCode。
4. **诊断**：`diag <instanceId>` 看设备状态、总控是否可达 / 在线、当前地址；需要实测时加 `--probe`。
5. **看线路**：`route status` 或 `device list`，对照 `routes[].channel` 和 `url`；线路全不通通常是本机网络、总控或远端插件的问题。
6. **看日志**：`logs -n 200`。日志只写设备事件和控制口地址，不写邀请串、票据和凭据。

常见错误码：

- `device_not_found`（退出码 3）：还没添加，或 instanceId 写错。
- `device_offline`（退出码 5）：总控说设备离线，先确认远端那台机器和插件在线。
- `route_unavailable` / `REMOTE_CONNECT`（退出码 4）：所有候选线路都拨不通，看 `routes` 明细和 `diag --probe`。
- `unauthorized`（退出码 1）：control.json 里的令牌和侧车不一致（常见于侧车重启后旧 CLI 进程还在跑），重读一遍状态文件重试。
- `unknown_route`（退出码 1）：侧车版本比 CLI 旧，缺对应路由；先更新侧车代码。

## 和桌面壳的边界

- 只给 CLI：无界面起停侧车、批量看状态 / 线路 / 日志、只下载更新包并回路径、脚本化 JSON 输出。
- 只给桌面壳：创建 / 管理设备窗口（显示壳）、系统安装器的启动与更新切换、托盘和窗口交互。
- CLI 的 `update install` 只下载和校验，不会替 Tauri 启动系统安装器；也不会创建或关闭桌面窗口。
- 所有权和凭据仍由侧车管理：CLI 不读绑定凭据文件，只读 control.json。
