// 文件用途：更新 IPC 命令、上次更新结果与安装编排。
// 应用活着时只做检查和准备：macOS 先挂载 DMG、核对 Info.plist、ditto 到安装目录同卷的
// staging，然后把替换/安装、重启、回滚和状态落盘交给退出后独立运行的 helper。
// 阻塞的网络与文件操作全部放在 spawn_blocking 里，不占 UI 线程。

use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::helper_script::{self, HelperParams};
use crate::install_plan::{self, HelperShell, InstallKind, InstallPlan};

const STATUS_FILE_NAME: &str = "update-status.json";

/// 清单里的 appName 由 check_update 记下来，install_update 用来决定应用包名。
static MANIFEST_APP_NAME: Mutex<Option<String>> = Mutex::new(None);

/// 更新检查结果只暴露版本、说明和应用名；清单内容、下载地址都不进 IPC。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    current_version: String,
    manifest_version: String,
    available: bool,
    notes: String,
    app_name: String,
}

/// helper 写下的上次更新结果，前端取一次后删除文件，不重复弹。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    status: String,
    version: String,
    message: String,
    at: String,
}

/// 状态文件跟绑定目录同一处；DSH_LAUNCHER_DIR 与侧车绑定目录用同一个覆盖变量。
fn status_dir() -> PathBuf {
    if let Ok(dir) = env::var("DSH_LAUNCHER_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir.trim());
        }
    }
    let home = env::var("HOME")
        .or_else(|_| env::var("USERPROFILE"))
        .unwrap_or_default();
    Path::new(&home).join(".dsh").join("launcher")
}

fn status_path() -> PathBuf {
    status_dir().join(STATUS_FILE_NAME)
}

/// 更新链路失败留一行本机日志：只记阶段和可读原因，不记下载地址、清单内容和凭据。
fn log_update_failure(stage: &str, message: &str) {
    let dir = status_dir();
    let _ = fs::create_dir_all(&dir);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or_default();
    let line = format!("{stamp} {stage} {}\n", message.replace(['\n', '\r'], " "));
    if let Ok(mut file) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("update.log"))
    {
        let _ = file.write_all(line.as_bytes());
    }
}

fn set_manifest_app_name(name: &str) {
    let name = name.trim();
    if name.is_empty() {
        return;
    }
    if let Ok(mut guard) = MANIFEST_APP_NAME.lock() {
        *guard = Some(name.to_string());
    }
}

fn manifest_app_name() -> Option<String> {
    MANIFEST_APP_NAME
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

/// 清单没给应用名时，从当前进程所在的 `.app` 包名反推，再不行用默认名。
fn current_app_name() -> Option<String> {
    let exe = env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if ancestor.extension().and_then(|ext| ext.to_str()) == Some("app") {
            return ancestor
                .file_stem()
                .map(|stem| stem.to_string_lossy().to_string());
        }
    }
    None
}

/// 让侧车优先挑本平台最合适的资产：macOS 总用 dmg，Linux AppImage 用户优先 AppImage。
fn preferred_extension() -> Option<&'static str> {
    match env::consts::OS {
        "macos" => Some("dmg"),
        "windows" => Some("msi"),
        "linux" => {
            if env::var("APPIMAGE").map(|path| !path.is_empty()).unwrap_or(false) {
                Some("appimage")
            } else {
                Some("deb")
            }
        }
        _ => None,
    }
}

fn response_has_error(value: &serde_json::Value) -> bool {
    value.get("error").is_some()
}

/// 查一次更新。TCP 请求和 JSON 解析都在阻塞线程池里做。
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<UpdateView, String> {
    let result = tauri::async_runtime::spawn_blocking(move || check_update_blocking(&app))
        .await
        .map_err(|error| format!("检查更新任务中断：{error}"))?;
    if let Err(error) = &result {
        log_update_failure("check", error);
    }
    result
}

fn check_update_blocking(app: &AppHandle) -> Result<UpdateView, String> {
    let (address, token) = crate::ensure_sidecar(app)?;
    let payload = serde_json::json!({ "currentVersion": crate::current_version() }).to_string();
    let response = crate::post_control(address, &token, "update.check", &payload)?;
    let value = crate::json_body(&response)?;
    if response_has_error(&value) {
        return Err(crate::control_error(&response));
    }
    let manifest_version = value
        .get("manifestVersion")
        .and_then(|version| version.as_str())
        .ok_or_else(|| "更新检查响应缺少版本号".to_string())?
        .to_string();
    let current = value
        .get("currentVersion")
        .and_then(|version| version.as_str())
        .unwrap_or(crate::current_version());
    let notes = value
        .get("notes")
        .and_then(|notes| notes.as_str())
        .unwrap_or("")
        .to_string();
    let app_name = value
        .get("appName")
        .and_then(|name| name.as_str())
        .unwrap_or("")
        .to_string();
    set_manifest_app_name(&app_name);
    Ok(UpdateView {
        current_version: current.to_string(),
        manifest_version,
        available: value
            .get("available")
            .and_then(|flag| flag.as_bool())
            .unwrap_or(false),
        notes,
        app_name,
    })
}

/// 下载、验签、准备安装包，然后交给 helper 并在退出后完成安装。
/// 这个命令正常不会返回；它先让启动器退出，再由 helper 拉起新版本。出错时返回可读原因。
#[tauri::command]
pub async fn install_update(app: AppHandle, version: String) -> Result<String, String> {
    let result = tauri::async_runtime::spawn_blocking(move || install_update_blocking(&app, version))
        .await
        .map_err(|error| format!("安装更新任务中断：{error}"))?;
    if let Err(error) = &result {
        log_update_failure("install", error);
    }
    result
}

fn install_update_blocking(app: &AppHandle, version: String) -> Result<String, String> {
    let (address, token) = crate::ensure_sidecar(app)?;
    let mut payload = serde_json::json!({
        "version": version,
        "currentVersion": crate::current_version(),
    });
    if let Some(extension) = preferred_extension() {
        payload["preferredExtension"] = serde_json::Value::String(extension.to_string());
    }
    let response = crate::post_control_with_timeout(
        address,
        &token,
        "update.install",
        &payload.to_string(),
        crate::CONTROL_UPDATE_TIMEOUT,
    )?;
    let value = crate::json_body(&response)?;
    if response_has_error(&value) {
        return Err(crate::control_error(&response));
    }
    let file = value
        .get("file")
        .and_then(|item| item.as_str())
        .ok_or_else(|| "侧车未回传更新包路径".to_string())?;
    let installed_version = value
        .get("version")
        .and_then(|item| item.as_str())
        .unwrap_or(&version)
        .to_string();
    let install_file = PathBuf::from(file);
    let metadata = fs::metadata(&install_file)
        .map_err(|_| "更新包已失效，请重新检查更新".to_string())?;
    if !metadata.is_file() {
        return Err("更新包不是普通文件".into());
    }
    let extension = install_file
        .extension()
        .and_then(|item| item.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let app_name = manifest_app_name().or_else(current_app_name);
    let plan = install_plan::plan_for_host(&extension, &installed_version, app_name.as_deref())?;
    let prepared = prepare_update(&plan, &install_file, &installed_version)?;
    if let Err(error) = spawn_helper(&prepared) {
        cleanup_staging(&plan);
        let _ = fs::remove_dir_all(
            prepared
                .helper_file
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_default(),
        );
        return Err(error);
    }

    crate::stop_sidecar();
    app.exit(0);
    Ok("更新包已下载并校验，启动器正在退出并安装新版本".into())
}

/// 读取一次上次更新结果并删掉状态文件，避免下次启动重复提示。
#[tauri::command]
pub fn take_update_status() -> Option<UpdateStatus> {
    let path = status_path();
    let text = fs::read_to_string(&path).ok()?;
    let _ = fs::remove_file(&path);
    serde_json::from_str::<UpdateStatus>(&text).ok()
}

struct PreparedHelper {
    helper_file: PathBuf,
    shell: HelperShell,
}

/// macOS 解包结果：staging 里的 .app 和包内可执行文件名（用来确认新进程）。
#[cfg(target_os = "macos")]
struct StagedApp {
    app: PathBuf,
    exec: String,
}

/// 准备 helper 与平台差异部分；失败时清理临时目录和 staging，旧版本不受影响。
fn prepare_update(
    plan: &InstallPlan,
    install_file: &Path,
    new_version: &str,
) -> Result<PreparedHelper, String> {
    let status_file = status_path();
    if let Some(dir) = status_file.parent() {
        let _ = fs::create_dir_all(dir);
    }

    let work_dir = env::temp_dir().join(format!("dsh-launcher-update-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work_dir);
    fs::create_dir_all(&work_dir).map_err(|error| format!("创建更新临时目录失败：{error}"))?;

    let (staging_app, app_exec) = match stage_platform(plan, install_file, new_version) {
        Ok(staged) => staged,
        Err(error) => {
            let _ = fs::remove_dir_all(&work_dir);
            return Err(error);
        }
    };

    let log_file = work_dir.join("install.log");
    let restart_exe = env::current_exe().ok();
    let appimage = env::var("APPIMAGE")
        .ok()
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from);

    let params = HelperParams {
        kind: plan.kind,
        app_bundle: &plan.app_bundle,
        app_exec: &app_exec,
        install_dir: plan.install_dir.as_deref(),
        staging_app: staging_app.as_deref(),
        install_file,
        appimage: appimage.as_deref(),
        old_pid: std::process::id(),
        restart_exe: restart_exe.as_deref(),
        status_file: &status_file,
        log_file: &log_file,
        current_version: crate::current_version(),
        new_version,
    };
    let content = helper_script::build_script(&params);
    let helper_file = work_dir.join(format!(
        "install.{}",
        helper_script::script_extension(plan.helper_shell)
    ));
    if let Err(error) = write_helper(&helper_file, plan.helper_shell, &content) {
        cleanup_staging(plan);
        let _ = fs::remove_dir_all(&work_dir);
        return Err(format!("写入更新 helper 失败：{error}"));
    }

    Ok(PreparedHelper {
        helper_file,
        shell: plan.helper_shell,
    })
}

fn cleanup_staging(plan: &InstallPlan) {
    if let Some(dir) = plan.install_dir.as_deref() {
        let staging_root = dir.join(format!(".dsh-launcher-staging-{}", std::process::id()));
        let _ = fs::remove_dir_all(staging_root);
    }
}

fn write_helper(path: &Path, shell: HelperShell, content: &str) -> Result<(), String> {
    match shell {
        HelperShell::Sh => {
            fs::write(path, content).map_err(|error| error.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        }
        HelperShell::PowerShell => {
            // Windows PowerShell 5.1 按 ANSI 读无 BOM 的 .ps1，带 BOM 中文提示才不会乱码。
            let mut bytes = Vec::with_capacity(content.len() + 3);
            bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            bytes.extend_from_slice(content.as_bytes());
            fs::write(path, bytes).map_err(|error| error.to_string())
        }
    }
}

fn spawn_helper(prepared: &PreparedHelper) -> Result<(), String> {
    match prepared.shell {
        HelperShell::Sh => {
            let mut command = Command::new("/bin/sh");
            command
                .arg(&prepared.helper_file)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                // 独立进程组：启动器退出后 helper 不受终端信号影响。
                command.process_group(0);
            }
            command
                .spawn()
                .map(|_| ())
                .map_err(|error| format!("启动安装 helper 失败：{error}"))
        }
        HelperShell::PowerShell => {
            let mut command = Command::new("powershell");
            command
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-WindowStyle",
                    "Hidden",
                    "-File",
                ])
                .arg(&prepared.helper_file)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const DETACHED_PROCESS: u32 = 0x0000_0008;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                command.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
            }
            command
                .spawn()
                .map(|_| ())
                .map_err(|error| format!("启动安装 helper 失败：{error}"))
        }
    }
}

/// 平台差异就在这一步：macOS 先把 DMG 里的应用解到安装目录同卷的 staging；
/// Windows / Linux 直接用侧车下载好的安装包。
#[cfg(target_os = "macos")]
fn stage_platform(
    plan: &InstallPlan,
    install_file: &Path,
    version: &str,
) -> Result<(Option<PathBuf>, String), String> {
    if plan.kind != InstallKind::MacDmgReplace {
        return Ok((None, String::new()));
    }
    let staged = stage_macos_app(plan, install_file, version)?;
    Ok((Some(staged.app), staged.exec))
}

#[cfg(not(target_os = "macos"))]
fn stage_platform(
    plan: &InstallPlan,
    _install_file: &Path,
    _version: &str,
) -> Result<(Option<PathBuf>, String), String> {
    if plan.kind == InstallKind::MacDmgReplace {
        return Err("当前系统不支持 DMG 安装".into());
    }
    Ok((None, String::new()))
}

#[cfg(target_os = "macos")]
fn stage_macos_app(
    plan: &InstallPlan,
    install_file: &Path,
    version: &str,
) -> Result<StagedApp, String> {
    let install_dir = plan
        .install_dir
        .clone()
        .ok_or_else(|| "缺少 macOS 安装目录".to_string())?;
    let staging_root = install_dir.join(format!(".dsh-launcher-staging-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging_root);
    let result = stage_macos_app_inner(plan, install_file, version, &staging_root);
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging_root);
    }
    result
}

#[cfg(target_os = "macos")]
fn stage_macos_app_inner(
    plan: &InstallPlan,
    install_file: &Path,
    version: &str,
    staging_root: &Path,
) -> Result<StagedApp, String> {
    let mount = env::temp_dir().join(format!("dsh-launcher-dmg-{}", std::process::id()));
    let _ = fs::remove_dir_all(&mount);
    fs::create_dir_all(&mount).map_err(|error| format!("创建临时挂载点失败：{error}"))?;

    let output = Command::new("hdiutil")
        .args(["attach", "-nobrowse", "-noverify", "-readonly", "-mountpoint"])
        .arg(&mount)
        .arg(install_file)
        .output()
        .map_err(|error| format!("挂载更新包失败：{error}"))?;
    if !output.status.success() {
        let _ = fs::remove_dir_all(&mount);
        return Err(format!("挂载更新包失败：{}", command_message(&output)));
    }
    // guard 在函数返回（含出错）时卸载并删掉挂载点。
    let _mount_guard = MountGuard(mount.clone());

    let source_app = fs::read_dir(&mount)
        .map_err(|error| format!("读取挂载目录失败：{error}"))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|path| path.is_dir() && path.extension().and_then(|ext| ext.to_str()) == Some("app"))
        .ok_or_else(|| "更新包里没有应用".to_string())?;

    let identifier = plist_value(&source_app, "CFBundleIdentifier")?;
    if identifier != "com.dsh.launcher" {
        return Err("更新包不是本启动器，已放弃安装".into());
    }
    let short_version = plist_value(&source_app, "CFBundleShortVersionString")?;
    if short_version != version {
        return Err(format!(
            "更新包版本（{short_version}）与清单版本（{version}）不一致"
        ));
    }
    // 未公证包不拿签名当门槛；这里只核对标识与版本，保证换的是同一个应用。
    let app_exec = plist_value(&source_app, "CFBundleExecutable")
        .unwrap_or_else(|_| plan.app_name.clone());

    fs::create_dir_all(staging_root).map_err(|error| {
        format!("无法在安装目录创建临时目录，可能需要管理员权限：{error}")
    })?;
    let staging_app = staging_root.join(&plan.app_bundle);
    let output = Command::new("ditto")
        .arg(&source_app)
        .arg(&staging_app)
        .output()
        .map_err(|error| format!("复制新版本失败：{error}"))?;
    if !output.status.success() {
        return Err(format!("复制新版本到临时目录失败：{}", command_message(&output)));
    }
    Ok(StagedApp {
        app: staging_app,
        exec: app_exec,
    })
}

#[cfg(target_os = "macos")]
struct MountGuard(PathBuf);

#[cfg(target_os = "macos")]
impl Drop for MountGuard {
    fn drop(&mut self) {
        let _ = Command::new("hdiutil")
            .args(["detach"])
            .arg(&self.0)
            .output();
        let _ = Command::new("hdiutil")
            .args(["detach", "-force"])
            .arg(&self.0)
            .output();
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(target_os = "macos")]
fn plist_value(app: &Path, key: &str) -> Result<String, String> {
    let info = app.join("Contents").join("Info.plist");
    let output = Command::new("plutil")
        .args(["-extract", key, "raw", "-o", "-"])
        .arg(&info)
        .output()
        .map_err(|error| format!("读取应用信息失败：{error}"))?;
    if !output.status.success() {
        return Err(format!("更新包缺少 {key}，不是完整的应用包"));
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if value.is_empty() {
        return Err(format!("更新包的 {key} 为空"));
    }
    Ok(value)
}

#[cfg(target_os = "macos")]
fn command_message(output: &std::process::Output) -> String {
    let text = String::from_utf8_lossy(&output.stderr);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return format!("退出码 {}", output.status);
    }
    trimmed.lines().next().unwrap_or(trimmed).to_string()
}
