// 文件用途：Tauri 应用装配处。四个命令是设备管理的 IPC 契约占位，真正实现走侧车控制口。
// 这里刻意不实现配对、加解密、选路和窗口会合；那半边后续抽成插件与启动器共用的包。

/// 列出已绑定的设备。
#[tauri::command]
fn list_devices() -> Result<Vec<String>, String> {
    // TODO: 从侧车的 binding store 读取，不返回令牌和历史密钥。
    Err("list_devices 待实现".into())
}

/// 用一次性邀请串添加设备。
#[tauri::command]
fn add_device(invitation: String) -> Result<(), String> {
    let _ = invitation;
    // TODO: 调侧车配对接口；邀请串不落盘、不写日志。
    Err("add_device 待实现".into())
}

/// 打开一台设备的独立窗口。
#[tauri::command]
fn open_device(instance_id: String) -> Result<(), String> {
    let _ = instance_id;
    // TODO: 让侧车开一次性回环入口，再拉起随包的显示壳二进制。
    Err("open_device 待实现".into())
}

/// 删除绑定并断开该设备的窗口。
#[tauri::command]
fn remove_device(instance_id: String) -> Result<(), String> {
    let _ = instance_id;
    // TODO: 通知侧车撤销绑定、关闭入口和窗口。
    Err("remove_device 待实现".into())
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            list_devices,
            add_device,
            open_device,
            remove_device
        ])
        .run(tauri::generate_context!())
        .expect("启动器启动失败");
}
