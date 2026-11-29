// 文件用途：更新 helper 脚本生成。启动器退出后由独立进程执行：等旧 PID 消失、按平台替换或
// 安装新版本、成功则重新打开并把结果写进状态文件，失败则回滚旧版本。
// 脚本只含生成时填好的绝对路径与版本号，不读清单、不回网络；两种 shell 都是纯字符串拼装，
// 关键分支由单元测试核对，macOS 上另有可单独触发的整套演练（见文件末尾 drill 模块）。

use std::fmt::Write as _;
use std::path::Path;

use crate::install_plan::{HelperShell, InstallKind};

pub struct HelperParams<'a> {
    pub kind: InstallKind,
    /// 安装目录里的应用包名，如 `DSH Launcher.app`。
    pub app_bundle: &'a str,
    /// 应用包内 `Contents/MacOS` 下的可执行文件名，用来确认新进程真的起来了。
    pub app_exec: &'a str,
    pub install_dir: Option<&'a Path>,
    /// macOS 已解包到安装目录同卷的临时 `.app`。
    pub staging_app: Option<&'a Path>,
    /// 侧车下载并校验通过的安装包。
    pub install_file: &'a Path,
    /// 当前正在运行的 AppImage 路径（仅 Linux 就地覆盖用）。
    pub appimage: Option<&'a Path>,
    pub old_pid: u32,
    /// 退出前记下的可执行路径，用于安装完成后重新打开。
    pub restart_exe: Option<&'a Path>,
    pub status_file: &'a Path,
    pub log_file: &'a Path,
    pub current_version: &'a str,
    pub new_version: &'a str,
}

pub fn build_script(params: &HelperParams) -> String {
    match params.kind {
        InstallKind::MacDmgReplace => macos_script(params),
        InstallKind::LinuxAppImageReplace | InstallKind::LinuxDeb => linux_script(params),
        InstallKind::WindowsMsi | InstallKind::WindowsExe => windows_script(params),
    }
}

pub fn script_extension(shell: HelperShell) -> &'static str {
    match shell {
        HelperShell::Sh => "sh",
        HelperShell::PowerShell => "ps1",
    }
}

fn sh_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn ps_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn sh_assign(name: &str, value: &str) -> String {
    format!("{name}={}\n", sh_quote(value))
}

const SH_HEADER: &str = "#!/bin/sh\n\
# DSH 启动器更新 helper（安装时自动生成）：应用已退出，这里负责替换/安装并重启。\n\
set -u\n";

/// sh 共用的等待与状态落盘函数：状态文件是 JSON，权限尽量收到 0600。
const SH_HELPERS: &str = r#"
write_status() {
  mkdir -p "$(dirname "$STATUS_FILE")" >/dev/null 2>&1 || true
  printf '{"status":"%s","version":"%s","message":"%s","at":"%s"}\n' "$1" "$2" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STATUS_FILE" 2>/dev/null || true
  chmod 600 "$STATUS_FILE" >/dev/null 2>&1 || true
}

wait_for_old_process() {
  waited=0
  while kill -0 "$OLD_PID" >/dev/null 2>&1; do
    if [ "$waited" -ge 120 ]; then
      return 0
    fi
    waited=$((waited + 1))
    sleep 1
  done
}

relaunch_app() {
  if open -a "$TARGET" >/dev/null 2>&1; then
    return 0
  fi
  if [ -n "$RESTART_EXE" ] && [ -x "$RESTART_EXE" ]; then
    nohup "$RESTART_EXE" >/dev/null 2>&1 &
    return 0
  fi
  return 1
}

new_process_running() {
  for pid in $(pgrep -f "Contents/MacOS/$APP_EXEC" 2>/dev/null); do
    if [ "$pid" != "$OLD_PID" ]; then
      return 0
    fi
  done
  return 1
}
"#;

fn macos_script(p: &HelperParams) -> String {
    let install_dir = p
        .install_dir
        .expect("macOS 安装计划必须带安装目录")
        .to_string_lossy()
        .to_string();
    let staging_app = p
        .staging_app
        .expect("macOS 更新必须先解包到临时目录")
        .to_string_lossy()
        .to_string();
    let target = Path::new(&install_dir).join(p.app_bundle);

    let mut script = String::from(SH_HEADER);
    script.push_str(&sh_assign("OLD_PID", &p.old_pid.to_string()));
    script.push_str(&sh_assign("VERSION", p.new_version));
    script.push_str(&sh_assign("CURRENT_VERSION", p.current_version));
    script.push_str(&sh_assign("APP_BUNDLE", p.app_bundle));
    script.push_str(&sh_assign("APP_EXEC", p.app_exec));
    script.push_str(&sh_assign("INSTALL_DIR", &install_dir));
    script.push_str(&sh_assign("INSTALL_FILE", &p.install_file.to_string_lossy()));
    script.push_str(&sh_assign("STAGING_APP", &staging_app));
    script.push_str(&sh_assign("TARGET", &target.to_string_lossy()));
    script.push_str(&sh_assign(
        "RESTART_EXE",
        &p.restart_exe
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_default(),
    ));
    script.push_str(&sh_assign("STATUS_FILE", &p.status_file.to_string_lossy()));
    script.push_str(&sh_assign("LOG_FILE", &p.log_file.to_string_lossy()));
    script.push_str(
        r#"
BACKUP="$TARGET.old-$(date +%s)"

"#,
    );
    script.push_str(SH_HELPERS);
    script.push_str(
        r#"
exec >> "$LOG_FILE" 2>&1

echo "helper 开始：等待旧进程 $OLD_PID 退出，安装包 $INSTALL_FILE"
wait_for_old_process

if [ ! -d "$STAGING_APP" ]; then
  write_status failed "$VERSION" '暂存目录里没有完整的新版本，旧版本未改动'
  exit 0
fi

if [ -e "$TARGET" ] && ! mv "$TARGET" "$BACKUP"; then
  write_status failed "$VERSION" '无法移走旧版本，旧版本未改动'
  exit 0
fi

if ! mv "$STAGING_APP" "$TARGET"; then
  if [ -e "$BACKUP" ]; then mv "$BACKUP" "$TARGET"; fi
  write_status rolled-back "$CURRENT_VERSION" '新版本复制失败，已恢复旧版本'
  relaunch_app || true
  exit 0
fi

# 自己下载的包带着隔离标记，自动重启前去掉，否则未公证包会被系统拦下。
xattr -dr com.apple.quarantine "$TARGET" >/dev/null 2>&1 || true
relaunch_app || true

tries=0
while [ "$tries" -lt 15 ]; do
  tries=$((tries + 1))
  sleep 1
  if new_process_running; then
    rm -rf "$BACKUP"
    # 暂存目录已经空了，顺手清掉，别在 /Applications 里留一个空目录。
    rm -rf "$(dirname "$STAGING_APP")"
    write_status installed "$VERSION" '新版本已启动'
    exit 0
  fi
done

rm -rf "$TARGET"
if [ -e "$BACKUP" ]; then mv "$BACKUP" "$TARGET"; fi
relaunch_app || true
write_status rolled-back "$CURRENT_VERSION" '新版本没能启动，已恢复旧版本'
"#,
    );
    script
}

fn linux_script(p: &HelperParams) -> String {
    let mut script = String::from(SH_HEADER);
    script.push_str(&sh_assign("OLD_PID", &p.old_pid.to_string()));
    script.push_str(&sh_assign("VERSION", p.new_version));
    script.push_str(&sh_assign("CURRENT_VERSION", p.current_version));
    script.push_str(&sh_assign("INSTALL_FILE", &p.install_file.to_string_lossy()));
    script.push_str(&sh_assign(
        "APPIMAGE",
        &p.appimage
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_default(),
    ));
    script.push_str(&sh_assign(
        "RESTART_EXE",
        &p.restart_exe
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_default(),
    ));
    script.push_str(&sh_assign("STATUS_FILE", &p.status_file.to_string_lossy()));
    script.push_str(&sh_assign("LOG_FILE", &p.log_file.to_string_lossy()));
    // status 函数与等待函数复用 macOS 那份，去掉只有 macOS 才有的 pgrep 检查。
    script.push_str(
        r#"
write_status() {
  mkdir -p "$(dirname "$STATUS_FILE")" >/dev/null 2>&1 || true
  printf '{"status":"%s","version":"%s","message":"%s","at":"%s"}\n' "$1" "$2" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STATUS_FILE" 2>/dev/null || true
  chmod 600 "$STATUS_FILE" >/dev/null 2>&1 || true
}

wait_for_old_process() {
  waited=0
  while kill -0 "$OLD_PID" >/dev/null 2>&1; do
    if [ "$waited" -ge 120 ]; then
      return 0
    fi
    waited=$((waited + 1))
    sleep 1
  done
}

exec >> "$LOG_FILE" 2>&1
echo "helper 开始：等待旧进程 $OLD_PID 退出"
wait_for_old_process
"#,
    );

    match p.kind {
        InstallKind::LinuxAppImageReplace => {
            script.push_str(
                r#"
if [ -z "$APPIMAGE" ] || [ ! -f "$APPIMAGE" ]; then
  write_status failed "$VERSION" '找不到正在运行的 AppImage 文件，旧版本未改动'
  exit 0
fi

BACKUP="$APPIMAGE.old-$(date +%s)"
if ! cp -p "$APPIMAGE" "$BACKUP"; then
  write_status failed "$VERSION" '备份当前 AppImage 失败，旧版本未改动'
  exit 0
fi

if cp -f "$INSTALL_FILE" "$APPIMAGE" && chmod +x "$APPIMAGE"; then
  rm -f "$BACKUP"
  nohup "$APPIMAGE" >/dev/null 2>&1 &
  write_status installed "$VERSION" '新版本已启动'
  exit 0
fi

cp -f "$BACKUP" "$APPIMAGE" >/dev/null 2>&1 || true
chmod +x "$APPIMAGE" >/dev/null 2>&1 || true
nohup "$APPIMAGE" >/dev/null 2>&1 &
write_status rolled-back "$CURRENT_VERSION" '覆盖 AppImage 失败，已恢复旧版本'
"#,
            );
        }
        _ => {
            script.push_str(
                r#"
if ! command -v pkexec >/dev/null 2>&1; then
  write_status failed "$VERSION" '缺少 pkexec，无法自动安装 deb；请手动执行 sudo dpkg -i 安装包'
  exit 0
fi

if pkexec dpkg -i "$INSTALL_FILE"; then
  if [ -n "$RESTART_EXE" ] && [ -x "$RESTART_EXE" ]; then
    nohup "$RESTART_EXE" >/dev/null 2>&1 &
    write_status installed "$VERSION" '新版本已安装并启动'
  else
    write_status failed "$VERSION" '新版本已安装，但找不到重启入口，请手动打开启动器'
  fi
else
  write_status failed "$VERSION" 'pkexec dpkg 安装失败，旧版本未改动'
fi
"#,
            );
        }
    }
    script
}

fn windows_script(p: &HelperParams) -> String {
    let mut script = String::from(
        "# DSH 启动器更新 helper（安装时自动生成）：等旧进程退出后安装，失败保留旧版本。\n\
$ErrorActionPreference = 'Stop'\n",
    );
    let _ = writeln!(script, "$OldPid = {}", p.old_pid);
    let _ = writeln!(script, "$Version = {}", ps_quote(p.new_version));
    let _ = writeln!(
        script,
        "$CurrentVersion = {}",
        ps_quote(p.current_version)
    );
    let _ = writeln!(
        script,
        "$InstallFile = {}",
        ps_quote(&p.install_file.to_string_lossy())
    );
    let _ = writeln!(
        script,
        "$RestartExe = {}",
        ps_quote(&p.restart_exe.map(|path| path.to_string_lossy().to_string()).unwrap_or_default())
    );
    let _ = writeln!(
        script,
        "$StatusFile = {}",
        ps_quote(&p.status_file.to_string_lossy())
    );
    let _ = writeln!(script, "$LogFile = {}", ps_quote(&p.log_file.to_string_lossy()));
    let _ = writeln!(
        script,
        "$IsMsi = {}",
        if p.kind == InstallKind::WindowsMsi { "$true" } else { "$false" }
    );
    script.push_str(
        r#"
function Write-Log([string]$Line) {
  try { Add-Content -LiteralPath $LogFile -Value ((Get-Date).ToString('s') + ' ' + $Line) -ErrorAction Stop } catch {}
}

function Write-Status([string]$StatusName, [string]$StatusVersion, [string]$Message) {
  $directory = Split-Path -Parent $StatusFile
  if ($directory -and -not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
  }
  $payload = [ordered]@{
    status = $StatusName
    version = $StatusVersion
    message = $Message
    at = [DateTimeOffset]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($StatusFile, $payload)
}

Write-Log ('等待旧进程 ' + $OldPid + ' 退出')
$deadline = (Get-Date).AddSeconds(120)
while ((Get-Process -Id $OldPid -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
  Start-Sleep -Milliseconds 500
}

try {
  if ($IsMsi) {
    $installer = Start-Process -FilePath 'msiexec.exe' -ArgumentList ('/i "' + $InstallFile + '"') -Wait -PassThru
  } else {
    $installer = Start-Process -FilePath $InstallFile -Wait -PassThru
  }
} catch {
  Write-Status 'failed' $Version ('安装程序启动失败：' + $_.Exception.Message)
  exit 0
}

if ($installer.ExitCode -ne 0) {
  Write-Status 'failed' $Version ('安装程序返回退出码 ' + $installer.ExitCode)
  exit 0
}

try {
  Start-Process -FilePath $RestartExe
  Write-Status 'installed' $Version '新版本已安装并启动'
} catch {
  Write-Status 'failed' $Version '新版本已安装，但重新打开启动器失败，请手动打开'
}
"#,
    );
    script
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn params<'a>(kind: InstallKind, install_dir: Option<&'a Path>, next: &'a Path) -> HelperParams<'a> {
        HelperParams {
            kind,
            app_bundle: "DSH Launcher.app",
            app_exec: "dsh-desktop-launcher",
            install_dir,
            staging_app: Some(next),
            install_file: next,
            appimage: None,
            old_pid: 4321,
            restart_exe: Some(next),
            status_file: next,
            log_file: next,
            current_version: "0.1.2",
            new_version: "0.2.0",
        }
    }

    #[test]
    fn macos_script_covers_replace_confirm_and_rollback() {
        let install_dir = PathBuf::from("/tmp/Applications");
        let staging = PathBuf::from("/tmp/Applications/.dsh-launcher-staging-1/DSH Launcher.app");
        let mut p = params(InstallKind::MacDmgReplace, Some(&install_dir), &staging);
        p.appimage = None;
        let script = build_script(&p);
        assert!(script.starts_with("#!/bin/sh"), "macOS 用 sh 执行");
        assert!(script.contains("mv \"$TARGET\" \"$BACKUP\""), "先移走旧应用");
        assert!(script.contains("mv \"$STAGING_APP\" \"$TARGET\""), "再把新应用换进来");
        assert!(script.contains("pgrep -f"), "用 pgrep 确认新进程起来");
        assert!(script.contains("com.apple.quarantine"), "自动重启前去掉隔离标记");
        assert!(script.contains("write_status installed"), "成功写 installed");
        assert!(script.contains("write_status rolled-back"), "回滚写 rolled-back");
        assert!(script.contains("write_status failed"), "失败写 failed");
        assert!(script.contains("chmod 600"), "状态文件权限 0600");
        assert!(script.contains("/tmp/Applications/DSH Launcher.app"), "目标是安装目录里的应用包");
    }

    #[test]
    fn linux_appimage_script_backs_up_before_overwrite() {
        let appimage = PathBuf::from("/opt/DSH Launcher.AppImage");
        let file = PathBuf::from("/tmp/Dsh_0.2.0.AppImage");
        let mut p = params(InstallKind::LinuxAppImageReplace, None, &file);
        p.appimage = Some(&appimage);
        let script = build_script(&p);
        assert!(script.contains("BACKUP=\"$APPIMAGE.old-"), "先备份原 AppImage");
        assert!(script.contains("cp -f \"$INSTALL_FILE\" \"$APPIMAGE\""), "覆盖原 AppImage");
        assert!(script.contains("chmod +x"), "补上可执行权限");
        assert!(script.contains("write_status rolled-back"), "覆盖失败要回滚");
    }

    #[test]
    fn linux_deb_script_uses_pkexec_and_hints_manual_command() {
        let file = PathBuf::from("/tmp/dsh_0.2.0_amd64.deb");
        let p = params(InstallKind::LinuxDeb, None, &file);
        let script = build_script(&p);
        assert!(script.contains("pkexec dpkg -i \"$INSTALL_FILE\""));
        assert!(script.contains("缺少 pkexec"), "没有 pkexec 时提示手动命令");
        assert!(script.contains("sudo dpkg -i"), "提示里给出可照着敲的命令");
        assert!(!script.contains("xdg-open"), "不退回浏览器或软件中心");
    }

    #[test]
    fn windows_script_installs_and_checks_exit_code() {
        let file = PathBuf::from("C:\\Users\\me\\Downloads\\dsh.msi");
        let mut p = params(InstallKind::WindowsMsi, None, &file);
        p.status_file = Path::new("C:\\Users\\me\\.dsh\\launcher\\update-status.json");
        let script = build_script(&p);
        assert!(script.contains("Start-Process -FilePath 'msiexec.exe'"), "msi 走 msiexec");
        assert!(script.contains("-Wait -PassThru"), "等安装程序结束并取退出码");
        assert!(script.contains("$installer.ExitCode -ne 0"), "非 0 退出码判失败");
        assert!(script.contains("Write-Status 'installed'"), "成功写 installed");
        assert!(script.contains("Write-Status 'failed'"), "失败写 failed");
    }

    #[test]
    fn windows_script_runs_exe_asset_directly() {
        let file = PathBuf::from("C:\\Users\\me\\Downloads\\dsh-setup.exe");
        let p = params(InstallKind::WindowsExe, None, &file);
        let script = build_script(&p);
        assert!(script.contains("$IsMsi = $false"));
        assert!(script.contains("Start-Process -FilePath $InstallFile -Wait -PassThru"));
    }

    /// 生成的 sh helper 只做语法检查（sh -n），不执行；防止拼装出的分支把整段脚本弄坏。
    #[cfg(unix)]
    #[test]
    fn generated_sh_helpers_parse() {
        use std::path::Path;
        use std::process::Command;

        let dir = std::env::temp_dir().join(format!("dsh-launcher-script-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        let installer = dir.join("installer.pkg");
        let appimage = dir.join("DSH-Launcher.AppImage");

        for (index, kind) in [
            InstallKind::MacDmgReplace,
            InstallKind::LinuxAppImageReplace,
            InstallKind::LinuxDeb,
        ]
        .into_iter()
        .enumerate()
        {
            let install_dir = dir.join(format!("Applications-{index}"));
            let staging = dir
                .join(format!("staging-{index}"))
                .join("DSH Launcher.app");
            let status_file = dir.join(format!("status-{index}.json"));
            let log_file = dir.join(format!("install-{index}.log"));
            let is_mac = kind == InstallKind::MacDmgReplace;
            let is_appimage = kind == InstallKind::LinuxAppImageReplace;
            let p = HelperParams {
                kind,
                app_bundle: "DSH Launcher.app",
                app_exec: "dsh-desktop-launcher",
                install_dir: if is_mac {
                    Some(install_dir.as_path())
                } else {
                    None
                },
                staging_app: Some(staging.as_path()),
                install_file: installer.as_path(),
                appimage: if is_appimage {
                    Some(appimage.as_path())
                } else {
                    None
                },
                old_pid: 1234,
                restart_exe: Some(Path::new("/usr/bin/true")),
                status_file: status_file.as_path(),
                log_file: log_file.as_path(),
                current_version: "0.1.2",
                new_version: "0.2.0",
            };
            let script_path = dir.join(format!("install-{index}.sh"));
            std::fs::write(&script_path, build_script(&p)).expect("写脚本");
            let output = Command::new("/bin/sh")
                .arg("-n")
                .arg(&script_path)
                .output()
                .expect("运行 sh -n");
            assert!(
                output.status.success(),
                "生成的脚本语法应能通过 sh -n：{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod drill {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// 造一个能被 `open -a` 拉起来的最小 .app：Info.plist + 一个常驻的 shell 可执行文件。
    fn write_app(path: &Path, executable: &str, body: &str, version: &str) {
        let macos = path.join("Contents").join("MacOS");
        fs::create_dir_all(&macos).expect("创建 .app 目录");
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.dsh.launcher.drill</string>
<key>CFBundleExecutable</key><string>{executable}</string>
<key>CFBundleName</key><string>DSH Launcher</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>{version}</string>
</dict></plist>
"#
        );
        fs::write(path.join("Contents").join("Info.plist"), plist).expect("写 Info.plist");
        let exe = macos.join(executable);
        fs::write(&exe, body).expect("写可执行文件");
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).expect("chmod");
    }

    fn app_version(path: &Path) -> String {
        let text = fs::read_to_string(path.join("Contents").join("Info.plist"))
            .expect("读 Info.plist");
        let line = text
            .lines()
            .find(|line| line.contains("CFBundleShortVersionString"))
            .unwrap_or("");
        line.split("<string>")
            .nth(1)
            .and_then(|rest| rest.split("</string>").next())
            .unwrap_or("")
            .to_string()
    }

    fn read_status(path: &Path) -> serde_json::Value {
        let text = fs::read_to_string(path).expect("helper 应该写出状态文件");
        serde_json::from_str(&text).expect("状态文件必须是合法 JSON")
    }

    fn kill_app(executable: &str) {
        let _ = Command::new("pkill")
            .arg("-f")
            .arg(format!("Contents/MacOS/{executable}"))
            .status();
    }

    fn params<'a>(
        install_dir: &'a Path,
        staging_app: &'a Path,
        status_file: &'a Path,
        log_file: &'a Path,
        app_exec: &'a str,
    ) -> HelperParams<'a> {
        HelperParams {
            kind: InstallKind::MacDmgReplace,
            app_bundle: "DSH Launcher.app",
            app_exec,
            install_dir: Some(install_dir),
            staging_app: Some(staging_app),
            install_file: staging_app,
            appimage: None,
            // 演练里没有旧进程，用一个不存在的 PID 让等待立即结束。
            old_pid: 999_999,
            restart_exe: None,
            status_file,
            log_file,
            current_version: "0.1.2",
            new_version: "0.2.0",
        }
    }

    fn run_helper(script_path: &Path, params: &HelperParams) {
        fs::write(script_path, build_script(params)).expect("写 helper 脚本");
        let status = Command::new("/bin/sh")
            .arg(script_path)
            .status()
            .expect("执行 helper");
        assert!(status.success(), "helper 自身不应该以错误码退出");
    }

    fn drill_base(tag: &str) -> PathBuf {
        // 演练优先落在 DSH_LAUNCHER_INSTALL_DIR 指向的临时目录，和正式安装用同一个覆盖变量。
        let root = std::env::var("DSH_LAUNCHER_INSTALL_DIR")
            .ok()
            .map(PathBuf::from)
            .filter(|path| path.is_dir())
            .unwrap_or_else(|| std::env::temp_dir().join("dsh-launcher-drill"));
        let dir = root.join(format!("run-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建演练目录");
        dir
    }

    /// 手动触发的整套演练：替换成功、失败未动旧版、回滚三个分支。
    /// cargo test --lib macos_helper_drill -- --ignored --nocapture
    #[test]
    #[ignore = "需要 open/pgrep 的 real macOS 演练，按需单独运行"]
    fn macos_helper_drill() {
        // 分支一：staging 完好，新版本能起来 → 替换成功、删备份、写 installed。
        let base = drill_base("ok");
        let install_dir = base.join("Applications");
        fs::create_dir_all(&install_dir).expect("创建假安装目录");
        let target = install_dir.join("DSH Launcher.app");
        write_app(&target, "dsh-drill-old", "#!/bin/sh\nsleep 20\n", "0.1.2");
        let staging_dir = base.join(".dsh-launcher-staging-drill");
        let staging_app = staging_dir.join("DSH Launcher.app");
        write_app(&staging_app, "dsh-drill-new", "#!/bin/sh\nsleep 20\n", "0.2.0");
        let status_file = base.join("update-status.json");
        let log_file = base.join("install.log");
        let script_path = base.join("install.sh");
        run_helper(
            &script_path,
            &params(&install_dir, &staging_app, &status_file, &log_file, "dsh-drill-new"),
        );
        let state = read_status(&status_file);
        assert_eq!(state["status"], "installed", "成功分支应写 installed");
        assert_eq!(state["version"], "0.2.0");
        assert_eq!(app_version(&target), "0.2.0", "安装目录里应该已经是新版本");
        assert!(!staging_app.exists(), "staging 里的新版本应该被移走");
        let leftovers: Vec<_> = fs::read_dir(&install_dir)
            .expect("读安装目录")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.contains(".old-"))
            .collect();
        assert!(leftovers.is_empty(), "成功启动后旧版本备份应该被删掉");
        kill_app("dsh-drill-new");
        let _ = fs::remove_dir_all(&base);

        // 分支二：staging 缺失 → 写 failed，旧版本原地不动。
        let base = drill_base("failed");
        let install_dir = base.join("Applications");
        fs::create_dir_all(&install_dir).expect("创建假安装目录");
        let target = install_dir.join("DSH Launcher.app");
        write_app(&target, "dsh-drill-old2", "#!/bin/sh\nsleep 20\n", "0.1.2");
        let staging_app = base.join("missing").join("DSH Launcher.app");
        let status_file = base.join("update-status.json");
        let log_file = base.join("install.log");
        let script_path = base.join("install.sh");
        run_helper(
            &script_path,
            &params(&install_dir, &staging_app, &status_file, &log_file, "dsh-drill-old2"),
        );
        let state = read_status(&status_file);
        assert_eq!(state["status"], "failed", "缺失 staging 应写 failed");
        assert_eq!(state["version"], "0.2.0");
        assert_eq!(app_version(&target), "0.1.2", "旧版本必须原地不动");
        kill_app("dsh-drill-old2");
        let _ = fs::remove_dir_all(&base);

        // 分支三：新版本起来了但确认不到（PGREP 名字对不上）→ 回滚旧版并写 rolled-back。
        let base = drill_base("rollback");
        let install_dir = base.join("Applications");
        fs::create_dir_all(&install_dir).expect("创建假安装目录");
        let target = install_dir.join("DSH Launcher.app");
        write_app(&target, "dsh-drill-old3", "#!/bin/sh\nsleep 20\n", "0.1.2");
        let staging_dir = base.join(".dsh-launcher-staging-drill");
        let staging_app = staging_dir.join("DSH Launcher.app");
        write_app(&staging_app, "dsh-drill-new3", "#!/bin/sh\nsleep 20\n", "0.2.0");
        let status_file = base.join("update-status.json");
        let log_file = base.join("install.log");
        let script_path = base.join("install.sh");
        run_helper(
            &script_path,
            // 故意传入对不上的可执行名，让 pgrep 确认失败，覆盖回滚路径。
            &params(&install_dir, &staging_app, &status_file, &log_file, "dsh-drill-never"),
        );
        let state = read_status(&status_file);
        assert_eq!(state["status"], "rolled-back", "确认不到新进程应写 rolled-back");
        assert_eq!(state["version"], "0.1.2", "回滚后版本号应写回旧版本");
        assert_eq!(app_version(&target), "0.1.2", "安装目录里应该恢复成旧版本");
        let leftovers: Vec<_> = fs::read_dir(&install_dir)
            .expect("读安装目录")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.contains(".old-"))
            .collect();
        assert!(leftovers.is_empty(), "回滚成功后备份应该被改回原名");
        kill_app("dsh-drill-old3");
        kill_app("dsh-drill-new3");
        let _ = fs::remove_dir_all(&base);
    }
}
