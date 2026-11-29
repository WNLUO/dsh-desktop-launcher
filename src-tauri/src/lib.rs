// 文件用途：Tauri 应用装配与设备管理 IPC。四个设备命令真实走侧车回环控制口，
// 侧车进程由这里拉起并回收；窗口只指向侧车给的一次性回环地址，不传凭据。
// 更新命令同样走控制口：检查版本、下发下载验签任务，拿到路径后按平台交给系统安装器。

use std::collections::hash_map::RandomState;
use std::env;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

const SIDECAR_SCRIPT: &str = "sidecar/src/index.js";
const CONTROL_READY_TIMEOUT: Duration = Duration::from_secs(10);
// 配对要现场连一条线路，可能几秒；超时不能设得太短。
const CONTROL_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
// 下载安装包可能走几分钟，不能被普通控制口请求的超时截断。
const CONTROL_UPDATE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// 前端只能看到这三个字段；令牌、历史密钥、总控地址在这里被丢掉。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    instance_id: String,
    name: String,
    status: String,
}

/// 更新检查结果只暴露版本号与布尔值；清单内容、下载地址都不进 IPC。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    current_version: String,
    manifest_version: String,
    available: bool,
}

struct Sidecar {
    child: Option<Child>,
    address: Option<SocketAddr>,
    token: String,
}

static SIDECAR: OnceLock<Arc<Mutex<Sidecar>>> = OnceLock::new();

/// 控制口令牌只经环境变量进侧车进程、经请求头发本机回环口；不写日志、不回前端。
fn control_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = u128::from(std::process::id());
    let mut first = RandomState::new().build_hasher();
    first.write(&nanos.to_be_bytes());
    first.write(&pid.to_be_bytes());
    let mut second = RandomState::new().build_hasher();
    second.write(&first.finish().to_be_bytes());
    format!("{:016x}{:016x}", first.finish(), second.finish())
}

fn script_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(dir) = app.path().resource_dir() {
        let bundled = dir.join(SIDECAR_SCRIPT);
        if bundled.is_file() {
            return Ok(bundled);
        }
    }
    // 开发态从清单目录回到仓根，打包后走上面的随包资源路径。
    let local = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(SIDECAR_SCRIPT);
    if local.is_file() {
        return Ok(local);
    }
    Err("找不到随包侧车入口 sidecar/src/index.js".into())
}

fn node_command(app: &AppHandle) -> Command {
    let candidates: Vec<PathBuf> = [
        env::var("DSH_LAUNCHER_NODE").ok().map(PathBuf::from),
        app.path().resource_dir().ok().map(|dir| dir.join("node-runtime/bin/node")),
        app.path().resource_dir().ok().map(|dir| dir.join("node-runtime/node.exe")),
        app.path().resource_dir().ok().map(|dir| dir.join("node/bin/node")),
        app.path().resource_dir().ok().map(|dir| dir.join("node/node.exe")),
    ]
    .into_iter()
    .flatten()
    .collect();
    for candidate in candidates {
        if candidate.is_file() {
            return Command::new(candidate);
        }
    }
    // TODO: 随包 Node 运行时落地后由上面的候选命中；在此之前退回系统 node。
    Command::new("node")
}

fn parse_control_address(line: &str) -> Option<SocketAddr> {
    let marker = "127.0.0.1:";
    let start = line.find(marker)? + marker.len();
    let digits: String = line[start..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    let port: u16 = digits.parse().ok()?;
    if port == 0 {
        return None;
    }
    Some(SocketAddr::from(([127, 0, 0, 1], port)))
}

/// 懒启动侧车并从 stdout 读它自报的回环控制口；返回地址与本进程的控制令牌。
fn ensure_sidecar(app: &AppHandle) -> Result<(SocketAddr, String), String> {
    let state = SIDECAR.get_or_init(|| {
        Arc::new(Mutex::new(Sidecar {
            child: None,
            address: None,
            token: control_token(),
        }))
    });
    {
        let guard = state.lock().map_err(|_| "侧车状态锁不可用".to_string())?;
        if let Some(address) = guard.address {
            return Ok((address, guard.token.clone()));
        }
    }

    let token = state
        .lock()
        .map_err(|_| "侧车状态锁不可用".to_string())?
        .token
        .clone();
    let script = script_path(app)?;
    let mut command = node_command(app);
    command
        .arg(&script)
        .env("DSH_CONTROL_TOKEN", &token)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|error| format!("启动侧车失败：{error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "侧车 stdout 不可读，拿不到控制口地址".to_string())?;
    state
        .lock()
        .map_err(|_| "侧车状态锁不可用".to_string())?
        .child = Some(child);

    let reader_state = Arc::clone(state);
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(address) = parse_control_address(&line) {
                if let Ok(mut guard) = reader_state.lock() {
                    guard.address = Some(address);
                }
                break;
            }
        }
    });

    let deadline = Instant::now() + CONTROL_READY_TIMEOUT;
    loop {
        {
            let mut guard = state
                .lock()
                .map_err(|_| "侧车状态锁不可用".to_string())?;
            if let Some(address) = guard.address {
                return Ok((address, guard.token.clone()));
            }
            if guard
                .child
                .as_mut()
                .and_then(|child| child.try_wait().ok().flatten())
                .is_some()
            {
                return Err("侧车进程提前退出，控制口未就绪".into());
            }
        }
        if Instant::now() >= deadline {
            return Err("等待侧车控制口超时".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn stop_sidecar() {
    if let Some(state) = SIDECAR.get() {
        if let Ok(mut guard) = state.lock() {
            if let Some(child) = guard.child.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
            guard.address = None;
        }
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|part| part == needle)
}

fn decode_chunked(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    let mut rest = input;
    loop {
        let end = find_bytes(rest, b"\r\n").ok_or_else(|| "侧车分块响应格式错误".to_string())?;
        let text = std::str::from_utf8(&rest[..end])
            .map_err(|_| "侧车分块长度不是 ASCII")?;
        let size_text = text.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| "侧车分块长度无效".to_string())?;
        rest = &rest[end + 2..];
        if size == 0 {
            break;
        }
        if rest.len() < size + 2 {
            return Err("侧车分块响应被截断".into());
        }
        output.extend_from_slice(&rest[..size]);
        rest = &rest[size + 2..];
    }
    Ok(output)
}

/// 错误响应只取 error code；sidecar 的 message 可能带内部细节，不往前端和日志里带。
fn control_error(body: &str) -> String {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "侧车控制口返回错误".into())
}

fn post_control(address: SocketAddr, token: &str, route: &str, body: &str) -> Result<String, String> {
    post_control_with_timeout(address, token, route, body, CONTROL_REQUEST_TIMEOUT)
}

fn post_control_with_timeout(
    address: SocketAddr,
    token: &str,
    route: &str,
    body: &str,
    timeout: Duration,
) -> Result<String, String> {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))
        .map_err(|error| format!("连接侧车控制口失败：{error}"))?;
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(timeout)).ok();
    let request = format!(
        "POST /{route} HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-Dsh-Control-Token: {token}\r\nConnection: close\r\n\r\n{body}",
        body.as_bytes().len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("写侧车控制口失败：{error}"))?;
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|error| format!("读侧车控制口失败：{error}"))?;

    let split = find_bytes(&raw, b"\r\n\r\n").ok_or_else(|| "侧车响应缺少 HTTP 头".to_string())?;
    let headers = String::from_utf8_lossy(&raw[..split]);
    let chunked = headers.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    let payload = if chunked {
        decode_chunked(&raw[split + 4..])?
    } else {
        raw[split + 4..].to_vec()
    };
    let body_text = String::from_utf8(payload).map_err(|_| "侧车响应不是 UTF-8".to_string())?;
    let status: u16 = headers
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| "侧车响应状态码无效".to_string())?;
    if !(200..300).contains(&status) {
        return Err(format!("侧车控制口错误：{}", control_error(&body_text)));
    }
    Ok(body_text)
}

fn json_body(body: &str) -> Result<serde_json::Value, String> {
    serde_json::from_str(body).map_err(|_| "侧车响应不是合法 JSON".into())
}

/// 只取 instanceId / name / status，其余字段（尤其凭据）不进 IPC。
fn device_view(value: &serde_json::Value) -> Result<DeviceView, String> {
    let object = value.as_object().ok_or_else(|| "设备数据格式错误".to_string())?;
    let field = |key: &str| -> String {
        object
            .get(key)
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_string()
    };
    let instance_id = field("instanceId");
    if instance_id.is_empty() {
        return Err("设备缺少 instanceId".into());
    }
    let status = field("status");
    Ok(DeviceView {
        instance_id,
        name: field("name"),
        status: if status.is_empty() { "unknown" } else { status.as_str() }.to_string(),
    })
}

/// 一台设备一个窗口标签，窗口 opened 时聚焦已有窗口，不重复创建。
fn window_label(instance_id: &str) -> String {
    let mut label = String::from("device-");
    for ch in instance_id.chars().take(64) {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            label.push(ch);
        } else {
            label.push('_');
        }
    }
    label
}

/// 列出已绑定的设备。
#[tauri::command]
fn list_devices(app: AppHandle) -> Result<Vec<DeviceView>, String> {
    let (address, token) = ensure_sidecar(&app)?;
    let response = post_control(address, &token, "device.list", "{}")?;
    let value = json_body(&response)?;
    let devices = value
        .get("devices")
        .and_then(|devices| devices.as_array())
        .ok_or_else(|| "设备列表格式错误".to_string())?;
    devices.iter().map(device_view).collect()
}

/// 用一次性邀请串添加设备；邀请串只过 HTTP body，不落盘、不写日志。
#[tauri::command]
fn add_device(app: AppHandle, invitation: String) -> Result<DeviceView, String> {
    let (address, token) = ensure_sidecar(&app)?;
    let payload = serde_json::json!({ "invitation": invitation }).to_string();
    let response = post_control(address, &token, "device.add", &payload)?;
    let value = json_body(&response)?;
    let device = value.get("device").ok_or_else(|| "添加设备响应缺少 device".to_string())?;
    device_view(device)
}

/// 让侧车开一次性回环入口，再开独立窗口指向它。
#[tauri::command]
async fn open_device(app: AppHandle, instance_id: String) -> Result<(), String> {
    let (address, token) = ensure_sidecar(&app)?;
    let payload = serde_json::json!({ "instanceId": instance_id }).to_string();
    let response = post_control(address, &token, "device.open", &payload)?;
    let value = json_body(&response)?;
    let raw_url = value
        .get("url")
        .and_then(|url| url.as_str())
        .ok_or_else(|| "侧车未回传窗口地址".to_string())?;
    let parsed = tauri::Url::parse(raw_url).map_err(|_| "窗口地址不是合法 URL".to_string())?;
    if parsed.scheme() != "http" || parsed.host_str() != Some("127.0.0.1") {
        return Err("窗口地址不是本机回环地址".into());
    }
    let url = WebviewUrl::External(parsed);

    let label = window_label(&instance_id);
    if app.get_webview_window(&label).is_some() {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.set_focus();
        }
        return Ok(());
    }

    let handle = app.clone();
    let title = format!("设备 {instance_id}");
    let (sender, receiver) = mpsc::channel();
    // Windows 上同步创建窗口会卡 Webview2，放到独立线程并把结果传回命令。
    std::thread::spawn(move || {
        let created = WebviewWindowBuilder::new(&handle, label, url)
            .title(title)
            .inner_size(1100.0, 720.0)
            .build()
            .map(|_| ())
            .map_err(|error| error.to_string());
        let _ = sender.send(created);
    });
    receiver
        .recv_timeout(CONTROL_REQUEST_TIMEOUT)
        .map_err(|_| "创建设备窗口超时".to_string())??;
    Ok(())
}

/// 撤销绑定并关掉对应窗口。
#[tauri::command]
fn remove_device(app: AppHandle, instance_id: String) -> Result<(), String> {
    let (address, token) = ensure_sidecar(&app)?;
    let payload = serde_json::json!({ "instanceId": instance_id }).to_string();
    let response = post_control(address, &token, "device.remove", &payload)?;
    let _ = json_body(&response)?;
    if let Some(window) = app.get_webview_window(&window_label(&instance_id)) {
        window
            .close()
            .map_err(|error| format!("关闭设备窗口失败：{error}"))?;
    }
    Ok(())
}

/// 前端展示的版本与传给侧车判新的版本同源，打包后不依赖随包 version.json。
fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// 当前版本，由界面直接展示。
#[tauri::command]
fn app_version() -> String {
    current_version().to_string()
}

/// 查一次更新；清单内容不出控制口，只把版本与是否有新版给界面。
#[tauri::command]
fn check_update(app: AppHandle) -> Result<UpdateView, String> {
    let (address, token) = ensure_sidecar(&app)?;
    let payload = serde_json::json!({ "currentVersion": current_version() }).to_string();
    let response = post_control(address, &token, "update.check", &payload)?;
    let value = json_body(&response)?;
    let manifest_version = value
        .get("manifestVersion")
        .and_then(|version| version.as_str())
        .ok_or_else(|| "更新检查响应缺少版本号".to_string())?;
    let current = value
        .get("currentVersion")
        .and_then(|version| version.as_str())
        .unwrap_or(current_version());
    Ok(UpdateView {
        current_version: current.to_string(),
        manifest_version: manifest_version.to_string(),
        available: value.get("available").and_then(|flag| flag.as_bool()).unwrap_or(false),
    })
}

fn spawn_installer(command: &mut Command) -> Result<(), String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|_| "启动安装程序失败".into())
}

/// 路径来自侧车回传且已确认是普通文件；这里只按扩展名交给系统，不自行替换现有版本。
fn launch_installer(file: &Path) -> Result<(), String> {
    let extension = file
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    #[cfg(target_os = "macos")]
    {
        match extension.as_str() {
            // updater 已把公证版排在前面，常规路径就是 dmg，交给系统挂载安装。
            "dmg" => spawn_installer(Command::new("open").arg(file)),
            "app" => {
                let name = file
                    .file_name()
                    .ok_or_else(|| "更新包文件名无效".to_string())?;
                let target = Path::new("/Applications").join(name);
                if target.exists() {
                    return Err("Applications 里已有同名应用，未覆盖".into());
                }
                let status = Command::new("cp")
                    .arg("-R")
                    .arg("-n")
                    .arg(file)
                    .arg(&target)
                    .status()
                    .map_err(|_| "复制应用失败".to_string())?;
                if !status.success() {
                    return Err("复制应用失败".into());
                }
                spawn_installer(Command::new("open").arg(&target))
            }
            _ => Err("暂不支持这种 macOS 更新包".into()),
        }
    }

    #[cfg(target_os = "windows")]
    {
        match extension.as_str() {
            // 不带 /quiet，让用户看得到安装界面。
            "msi" => spawn_installer(Command::new("msiexec").arg("/i").arg(file)),
            "exe" => spawn_installer(&mut Command::new(file)),
            _ => Err("暂不支持这种 Windows 更新包".into()),
        }
    }

    #[cfg(target_os = "linux")]
    {
        if !matches!(extension.as_str(), "deb" | "appimage") {
            return Err("暂不支持这种 Linux 更新包".into());
        }
        if extension == "appimage" {
            use std::os::unix::fs::PermissionsExt;
            let permissions = std::fs::metadata(file)
                .map_err(|_| "更新包不可读".to_string())?
                .permissions();
            std::fs::set_permissions(
                file,
                std::fs::Permissions::from_mode(permissions.mode() | 0o755),
            )
            .map_err(|_| "更新包无法设为可执行".to_string())?;
        }
        spawn_installer(Command::new("xdg-open").arg(file))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (file, extension);
        Err("当前系统不支持自动安装".into())
    }
}

/// 让侧车重新拉清单、下载并验签；拿到路径后启动系统安装器，不等待安装完成。
#[tauri::command]
fn install_update(app: AppHandle, version: String) -> Result<String, String> {
    let (address, token) = ensure_sidecar(&app)?;
    let payload = serde_json::json!({
        "version": version,
        "currentVersion": current_version(),
    })
    .to_string();
    let response = post_control_with_timeout(
        address,
        &token,
        "update.install",
        &payload,
        CONTROL_UPDATE_TIMEOUT,
    )?;
    let value = json_body(&response)?;
    let file = value
        .get("file")
        .and_then(|item| item.as_str())
        .ok_or_else(|| "侧车未回传更新包路径".to_string())?;
    let path = Path::new(file);
    let metadata = std::fs::metadata(path)
        .map_err(|_| "更新包已失效，请重新检查更新".to_string())?;
    if !metadata.is_file() {
        return Err("更新包不是普通文件".into());
    }
    launch_installer(path)?;
    Ok("安装程序已打开，按系统提示完成安装".into())
}

pub fn run() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            list_devices,
            add_device,
            open_device,
            remove_device,
            app_version,
            check_update,
            install_update
        ])
        .build(tauri::generate_context!())
        .expect("启动器构建失败");
    app.run(|_app, event| {
        if matches!(event, RunEvent::Exit) {
            stop_sidecar();
        }
    });
}
