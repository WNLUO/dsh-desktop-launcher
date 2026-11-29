// 文件用途：启动器进程入口。只拉起设备管理窗与侧车生命周期，不含协议实现。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // TODO: 启动并回收 Node 侧车进程，拿到它仅监听 127.0.0.1 的控制口地址。
    // TODO: 把侧车事件接到前端（设备变化、线路变化、掉线、撤销）。
    // TODO: 打开设备时拉起随包携带的桌面显示壳，只传一次性回环地址，不传凭据。
    dsh_desktop_launcher_lib::run()
}
