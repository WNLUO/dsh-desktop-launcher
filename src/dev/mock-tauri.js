/**
 * 文件用途：纯浏览器开发用的 Tauri IPC 假体。只在 Vite DEV 构建、且页面上没有真 Tauri 桥时由
 * app.js 动态加载；假数据只放本页内存与 sessionStorage，不会真的下载或安装任何东西。
 */

const APP_VERSION = '0.1.2'
const UPDATE_VERSION = '0.1.3'
const APP_NAME = 'DSH Launcher'
const LAST_UPDATE_KEY = 'dsh-launcher-mock-last-update'
const INSTALLED_VERSION_KEY = 'dsh-launcher-mock-installed-version'
const UPDATE_NOTES = [
  '本次更新：',
  '· 更新说明直接显示在更新面板里，长文本可滚动查看。',
  '· 下载、校验、准备安装分阶段展示，失败时保留旧版。',
  '· 修复设备窗口偶发打不开的问题。',
].join('\n')

let currentVersion = readInstalledVersion() || APP_VERSION
let nextDeviceId = 1
let devices = [
  { instanceId: 'mock-device-1', name: '浏览器模拟设备', status: 'online' },
]

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readLastUpdate() {
  try {
    const raw = sessionStorage.getItem(LAST_UPDATE_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeLastUpdate(status) {
  try {
    sessionStorage.setItem(LAST_UPDATE_KEY, JSON.stringify(status))
  } catch {
    // 存不下就算了，下次加载只是少一条上次结果。
  }
}

function readInstalledVersion() {
  try {
    return sessionStorage.getItem(INSTALLED_VERSION_KEY) || ''
  } catch {
    return ''
  }
}

function writeInstalledVersion(version) {
  try {
    sessionStorage.setItem(INSTALLED_VERSION_KEY, version)
  } catch {
    // 存不下就算了，下次加载按初始版本处理。
  }
}

function checkUpdate() {
  const available = currentVersion !== UPDATE_VERSION
  return {
    currentVersion,
    manifestVersion: UPDATE_VERSION,
    available,
    notes: available ? UPDATE_NOTES : '',
    appName: APP_NAME,
  }
}

async function mockInvoke(command, args = {}) {
  switch (command) {
    case 'app_version':
      return currentVersion
    case 'list_devices':
      await delay(120)
      return devices.map((device) => ({ ...device }))
    case 'add_device': {
      await delay(300)
      const invitation = typeof args.invitation === 'string' ? args.invitation : ''
      if (!invitation) throw new Error('邀请串为空（mock）')
      if (invitation.includes('expired')) throw new Error('邀请串已过期（mock）')
      const device = {
        instanceId: `mock-device-${++nextDeviceId}`,
        name: `浏览器模拟设备 ${nextDeviceId}`,
        status: 'online',
      }
      devices = [...devices, device]
      return null
    }
    case 'open_device':
      await delay(150)
      return null
    case 'remove_device': {
      await delay(150)
      devices = devices.filter((device) => device.instanceId !== args.instanceId)
      return null
    }
    case 'check_update':
      await delay(250)
      return checkUpdate()
    case 'install_update': {
      await delay(1200)
      const version = typeof args.version === 'string' ? args.version : UPDATE_VERSION
      currentVersion = version
      writeInstalledVersion(version)
      writeLastUpdate({
        status: 'installed',
        version,
        message: '',
        at: new Date().toISOString(),
      })
      return `mock 模式已完成 ${version} 的下载与校验（不会真的退出重启）`
    }
    case 'take_update_status':
      return readLastUpdate()
    default:
      throw new Error(`mock 模式没有实现命令：${command}`)
  }
}

function showBanner() {
  if (document.querySelector('#mock-banner')) return
  const banner = document.createElement('p')
  banner.id = 'mock-banner'
  banner.className = 'hint'
  banner.textContent = '浏览器 mock 模式：设备与更新数据均为本地假数据，不会真的下载或安装。'
  banner.style.border = '1px dashed #999'
  banner.style.padding = '6px 8px'
  banner.style.marginBottom = '12px'
  const lead = document.querySelector('main > p.hint')
  if (lead) lead.after(banner)
  else document.querySelector('main')?.prepend(banner)
}

export function installMockTauri() {
  window.__TAURI_INTERNALS__ = { invoke: mockInvoke }
  showBanner()
}
