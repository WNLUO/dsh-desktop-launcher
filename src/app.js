/**
 * 文件用途：设备管理窗与更新入口。所有设备操作走 Tauri IPC 到侧车控制口，界面不持有凭据；
 * 没有 Tauri 桥时明确降级，不拿示例数据假装成功。窗口由主程序按设备独立创建。
 */

const listElement = document.querySelector('#devices')
const statusElement = document.querySelector('#status')
const form = document.querySelector('#add-form')
const invitationInput = document.querySelector('#invitation')
const versionElement = document.querySelector('#app-version')
const checkUpdateButton = document.querySelector('#check-update')
const installUpdateButton = document.querySelector('#install-update')
const updateStatusElement = document.querySelector('#update-status')

// Tauri 2 默认只挂 __TAURI_INTERNALS__；显式开了 withGlobalTauri 时才有 __TAURI__。
const invoke = (() => {
  if (typeof window.__TAURI__?.invoke === 'function') {
    return window.__TAURI__.invoke.bind(window.__TAURI__)
  }
  if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
    return window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__)
  }
  return null
})()

let devices = []
let busy = false
let updateInfo = null
let updateBusy = false

function setStatus(text) {
  statusElement.textContent = text
}

function setUpdateStatus(text) {
  updateStatusElement.textContent = text
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

async function call(command, args = {}) {
  if (!invoke) throw new Error('Tauri IPC 不可用，请在启动器里打开设备管理窗')
  return invoke(command, args)
}

function button(label, onClick) {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = label
  element.addEventListener('click', () => { void onClick() })
  return element
}

function render() {
  listElement.replaceChildren()
  if (!invoke) {
    const empty = document.createElement('li')
    empty.textContent = '无法读取设备列表：当前不在 Tauri 启动器中'
    listElement.append(empty)
    return
  }
  if (devices.length === 0) {
    const empty = document.createElement('li')
    empty.textContent = '暂无设备'
    listElement.append(empty)
    return
  }
  for (const device of devices) {
    const item = document.createElement('li')
    const name = document.createElement('span')
    name.textContent = `${device.name || device.instanceId}（${device.status || 'unknown'}）`
    const instanceId = device.instanceId
    const open = button('打开', async () => {
      await runAction(`打开 ${device.name || instanceId}`, async () => {
        await call('open_device', { instanceId })
        setStatus(`已打开 ${device.name || instanceId} 的设备窗口`)
      })
    })
    const remove = button('删除', async () => {
      await runAction(`删除 ${device.name || instanceId}`, async () => {
        await call('remove_device', { instanceId })
        await refresh()
        setStatus(`已删除 ${device.name || instanceId}`)
      })
    })
    item.append(name, open, remove)
    listElement.append(item)
  }
}

async function runAction(label, action) {
  if (busy) {
    setStatus('上一操作还没完成，请稍等')
    return
  }
  busy = true
  setStatus(`${label}…`)
  try {
    await action()
  } catch (error) {
    setStatus(`错误：${label}失败：${errorMessage(error)}`)
  } finally {
    busy = false
    render()
  }
}

async function refresh() {
  try {
    devices = await call('list_devices')
    setStatus(`已加载 ${devices.length} 台设备`)
  } catch (error) {
    devices = []
    setStatus(`错误：读取设备列表失败：${errorMessage(error)}`)
  }
  render()
}

async function loadVersion() {
  try {
    versionElement.textContent = `当前版本 ${await call('app_version')}`
  } catch {
    versionElement.textContent = '当前版本未知'
  }
}

async function checkUpdates() {
  if (updateBusy) return
  updateBusy = true
  checkUpdateButton.disabled = true
  installUpdateButton.hidden = true
  setUpdateStatus('正在检查更新…')
  try {
    updateInfo = await call('check_update')
    if (updateInfo.available) {
      setUpdateStatus(`发现新版本 ${updateInfo.manifestVersion}`)
      installUpdateButton.hidden = false
    } else {
      setUpdateStatus('已是最新版本')
    }
  } catch (error) {
    updateInfo = null
    setUpdateStatus(`检查更新失败：${errorMessage(error)}`)
  } finally {
    updateBusy = false
    checkUpdateButton.disabled = false
  }
}

async function installUpdate() {
  if (updateBusy || !updateInfo?.available) return
  updateBusy = true
  checkUpdateButton.disabled = true
  installUpdateButton.disabled = true
  setUpdateStatus('正在下载并安装…')
  try {
    setUpdateStatus(await call('install_update', { version: updateInfo.manifestVersion }))
    installUpdateButton.hidden = true
  } catch (error) {
    setUpdateStatus(`安装失败：${errorMessage(error)}`)
  } finally {
    updateBusy = false
    checkUpdateButton.disabled = false
    installUpdateButton.disabled = false
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  const invitation = invitationInput.value.trim()
  if (!invitation) return
  void runAction('添加设备', async () => {
    // 邀请串只经 IPC 传给侧车，不进状态栏、不落盘、不写日志。
    await call('add_device', { invitation })
    invitationInput.value = ''
    await refresh()
    setStatus('设备已添加')
  })
})

checkUpdateButton.addEventListener('click', () => { void checkUpdates() })
installUpdateButton.addEventListener('click', () => { void installUpdate() })

if (!invoke) {
  form.querySelector('button[type="submit"]').disabled = true
  invitationInput.disabled = true
  checkUpdateButton.disabled = true
  versionElement.textContent = '当前版本未知'
  setUpdateStatus('更新检查不可用')
  setStatus('当前不在 Tauri 启动器中，设备接口不可用；请从启动器打开本界面。')
}
render()
if (invoke) {
  void (async () => {
    await loadVersion()
    await refresh()
    await checkUpdates()
  })()
}
