// 文件用途：更新安装计划的纯函数。按平台、安装包扩展名、运行方式（AppImage）与
// 安装目录覆盖决定装法，并把给界面看的步骤文案一并产出；真正的替换由 helper 在应用退出后做。
// 平台、路径、应用名全部由参数传入，单元测试在 macOS 上也能覆盖另外两个平台的计划。

use std::path::PathBuf;

pub const DEFAULT_APP_NAME: &str = "DSH Launcher";
pub const DEFAULT_MACOS_INSTALL_DIR: &str = "/Applications";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallKind {
    MacDmgReplace,
    WindowsMsi,
    WindowsExe,
    LinuxAppImageReplace,
    LinuxDeb,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HelperShell {
    Sh,
    PowerShell,
}

/// 安装计划：装法、helper 用的 shell、应用包名与给用户看的步骤。
/// `install_dir` 只对 macOS 有意义，其余平台为 None。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallPlan {
    pub kind: InstallKind,
    pub helper_shell: HelperShell,
    pub app_name: String,
    pub app_bundle: String,
    pub install_dir: Option<PathBuf>,
    pub steps: Vec<String>,
}

/// 清单里的 appName 可能带 `.app` 后缀；统一去掉，空值回退默认名。
fn display_app_name(app_name: Option<&str>) -> String {
    let trimmed = app_name.unwrap_or("").trim();
    let base = trimmed.strip_suffix(".app").unwrap_or(trimmed).trim();
    if base.is_empty() {
        DEFAULT_APP_NAME.to_string()
    } else {
        base.to_string()
    }
}

/// 清单 appName 转成安装目录里的应用包名，如 `DSH Launcher.app`。
pub fn app_bundle_name(app_name: Option<&str>) -> String {
    format!("{}.app", display_app_name(app_name))
}

/// 纯计划函数：不读环境变量、不碰文件系统，便于按平台逐一测试。
pub fn plan_install(
    os: &str,
    extension: &str,
    app_image: Option<&str>,
    install_dir_override: Option<&str>,
    app_name: Option<&str>,
    version: &str,
) -> Result<InstallPlan, String> {
    let extension = extension.trim().trim_start_matches('.').to_ascii_lowercase();
    let app_name = display_app_name(app_name);
    let app_bundle = app_bundle_name(Some(&app_name));

    match os {
        "macos" => {
            if extension != "dmg" {
                return Err("macOS 更新包必须是 .dmg".into());
            }
            let install_dir = install_dir_override
                .map(str::trim)
                .filter(|dir| !dir.is_empty())
                .unwrap_or(DEFAULT_MACOS_INSTALL_DIR);
            let steps = vec![
                format!("挂载更新包，核对 {app_bundle} 的应用标识与版本 {version}"),
                format!("把新版本复制到 {install_dir} 下的临时目录"),
                "启动器退出后替换旧应用，并确认新版本能重新打开".into(),
                "新版本打不开时把旧应用改回来并重新打开".into(),
            ];
            Ok(InstallPlan {
                kind: InstallKind::MacDmgReplace,
                helper_shell: HelperShell::Sh,
                app_name,
                app_bundle,
                install_dir: Some(PathBuf::from(install_dir)),
                steps,
            })
        }
        "windows" => {
            let kind = match extension.as_str() {
                "msi" => InstallKind::WindowsMsi,
                "exe" => InstallKind::WindowsExe,
                _ => return Err("Windows 更新包必须是 .msi 或 .exe".into()),
            };
            let steps = if kind == InstallKind::WindowsMsi {
                vec![
                    "等待启动器退出".into(),
                    "用 msiexec 安装新版本，按安装程序退出码判断成败".into(),
                    "安装成功后重新打开启动器".into(),
                    "退出码不是 0 时保留旧版本并提示失败".into(),
                ]
            } else {
                vec![
                    "等待启动器退出".into(),
                    "运行新版本安装程序并等待它结束".into(),
                    "安装成功后重新打开启动器".into(),
                    "安装程序失败时保留旧版本并提示失败".into(),
                ]
            };
            Ok(InstallPlan {
                kind,
                helper_shell: HelperShell::PowerShell,
                app_name,
                app_bundle,
                install_dir: None,
                steps,
            })
        }
        "linux" => {
            let app_image = app_image.map(str::trim).filter(|path| !path.is_empty());
            match extension.as_str() {
                "appimage" => {
                    if app_image.is_none() {
                        return Err(
                            "当前不是 AppImage 运行方式，无法就地覆盖；请使用 .deb 安装包".into()
                        );
                    }
                    Ok(InstallPlan {
                        kind: InstallKind::LinuxAppImageReplace,
                        helper_shell: HelperShell::Sh,
                        app_name,
                        app_bundle,
                        install_dir: None,
                        steps: vec![
                            "等待启动器退出".into(),
                            "备份当前 AppImage，覆盖成新文件并补上可执行权限".into(),
                            "覆盖成功后重新打开启动器".into(),
                            "覆盖失败时把备份改回来，重新打开旧版本".into(),
                        ],
                    })
                }
                "deb" => Ok(InstallPlan {
                    kind: InstallKind::LinuxDeb,
                    helper_shell: HelperShell::Sh,
                    app_name,
                    app_bundle,
                    install_dir: None,
                    steps: vec![
                        "等待启动器退出".into(),
                        "用 pkexec dpkg -i 安装新版本".into(),
                        "安装成功后重新打开启动器".into(),
                        "没有 pkexec 或安装失败时保留旧版本，并提示手动安装命令".into(),
                    ],
                }),
                _ => Err("Linux 更新包必须是 .deb 或 .AppImage".into()),
            }
        }
        other => Err(format!("当前系统（{other}）不支持自动安装")),
    }
}

/// 按当前进程所在平台与运行环境出计划；环境变量只在这里读一次。
pub fn plan_for_host(
    extension: &str,
    version: &str,
    app_name: Option<&str>,
) -> Result<InstallPlan, String> {
    let app_image = std::env::var("APPIMAGE").ok();
    let install_dir = std::env::var("DSH_LAUNCHER_INSTALL_DIR").ok();
    plan_install(
        std::env::consts::OS,
        extension,
        app_image.as_deref(),
        install_dir.as_deref(),
        app_name,
        version,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(
        os: &str,
        extension: &str,
        app_image: Option<&str>,
        install_dir: Option<&str>,
        app_name: Option<&str>,
    ) -> Result<InstallPlan, String> {
        plan_install(os, extension, app_image, install_dir, app_name, "0.2.0")
    }

    #[test]
    fn macos_dmg_plan_replaces_app_then_rolls_back_on_failure() {
        let plan = plan("macos", "DMG", None, None, None).expect("macOS dmg 应该能出计划");
        assert_eq!(plan.kind, InstallKind::MacDmgReplace);
        assert_eq!(plan.helper_shell, HelperShell::Sh);
        assert_eq!(plan.app_name, DEFAULT_APP_NAME);
        assert_eq!(plan.app_bundle, "DSH Launcher.app");
        assert_eq!(
            plan.install_dir.as_deref(),
            Some(std::path::Path::new(DEFAULT_MACOS_INSTALL_DIR))
        );
        let steps = plan.steps.join("\n");
        assert!(steps.contains("挂载更新包"), "步骤应说明先挂载更新包");
        assert!(steps.contains("0.2.0"), "步骤应带上新版本号");
        assert!(steps.contains("临时目录"), "步骤应说明先复制到安装目录同卷的临时目录");
        assert!(steps.contains("改回来"), "步骤应说明启动失败要回滚");
    }

    #[test]
    fn macos_install_dir_override_is_honoured() {
        let plan = plan("macos", "dmg", None, Some("/tmp/dsh-install"), None)
            .expect("覆盖安装目录不应该失败");
        assert_eq!(
            plan.install_dir.as_deref(),
            Some(std::path::Path::new("/tmp/dsh-install"))
        );
    }

    #[test]
    fn manifest_app_name_becomes_bundle_name() {
        let plan = plan("macos", "dmg", None, None, Some("DSH Remote")).expect("自定义应用名");
        assert_eq!(plan.app_name, "DSH Remote");
        assert_eq!(plan.app_bundle, "DSH Remote.app");

        let suffixed = app_bundle_name(Some("DSH Remote.app"));
        assert_eq!(suffixed, "DSH Remote.app", "带后缀的应用名不重复加 .app");

        let blank = app_bundle_name(Some("  "));
        assert_eq!(blank, "DSH Launcher.app", "空应用名回退默认值");
    }

    #[test]
    fn macos_rejects_non_dmg_asset() {
        let error = plan("macos", "zip", None, None, None).expect_err("macOS 只认 dmg");
        assert!(error.contains(".dmg"));
    }

    #[test]
    fn windows_msi_plan_waits_for_exit_and_checks_msiexec_code() {
        let plan = plan("windows", "msi", None, None, None).expect("msi 应该能出计划");
        assert_eq!(plan.kind, InstallKind::WindowsMsi);
        assert_eq!(plan.helper_shell, HelperShell::PowerShell);
        assert!(plan.install_dir.is_none());
        let steps = plan.steps.join("\n");
        assert!(steps.contains("等待启动器退出"));
        assert!(steps.contains("msiexec"));
        assert!(steps.contains("退出码"));
    }

    #[test]
    fn windows_exe_plan_runs_installer_and_waits() {
        let plan = plan("windows", "exe", None, None, None).expect("exe 应该能出计划");
        assert_eq!(plan.kind, InstallKind::WindowsExe);
        assert_eq!(plan.helper_shell, HelperShell::PowerShell);
        let steps = plan.steps.join("\n");
        assert!(steps.contains("安装程序"));
        assert!(steps.contains("重新打开启动器"));
    }

    #[test]
    fn windows_rejects_other_extensions() {
        assert!(plan("windows", "dmg", None, None, None).is_err());
        assert!(plan("windows", "msix", None, None, None).is_err());
    }

    #[test]
    fn linux_appimage_plan_overwrites_running_file_with_backup() {
        let plan = plan("linux", "AppImage", Some("/opt/DSH Launcher.AppImage"), None, None)
            .expect("AppImage 运行方式应该能就地覆盖");
        assert_eq!(plan.kind, InstallKind::LinuxAppImageReplace);
        assert_eq!(plan.helper_shell, HelperShell::Sh);
        let steps = plan.steps.join("\n");
        assert!(steps.contains("备份当前 AppImage"));
        assert!(steps.contains("可执行权限"));
        assert!(steps.contains("把备份改回来"));
    }

    #[test]
    fn linux_appimage_without_appimage_env_is_rejected() {
        let error = plan("linux", "appimage", None, None, None).expect_err("非 AppImage 运行不能覆盖");
        assert!(error.contains(".deb"));
    }

    #[test]
    fn linux_deb_plan_installs_with_pkexec_and_hints_manual_command() {
        let plan = plan("linux", "deb", None, None, None).expect("deb 应该能出计划");
        assert_eq!(plan.kind, InstallKind::LinuxDeb);
        assert_eq!(plan.helper_shell, HelperShell::Sh);
        let steps = plan.steps.join("\n");
        assert!(steps.contains("pkexec"));
        assert!(steps.contains("dpkg -i"));
        assert!(steps.contains("手动安装"));
    }

    #[test]
    fn linux_rejects_unsupported_asset() {
        assert!(plan("linux", "rpm", None, None, None).is_err());
        assert!(plan("linux", "dmg", None, None, None).is_err());
    }

    #[test]
    fn unknown_os_is_rejected() {
        let error = plan("freebsd", "dmg", None, None, None).expect_err("未知系统不能自动安装");
        assert!(error.contains("freebsd"));
    }
}
