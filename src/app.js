/**
 * 文件用途：设备管理窗与更新入口。所有设备操作走 Tauri IPC 到侧车控制口，界面不持有凭据；
 * 浏览器开发时先装 dev/mock-tauri.js 的假 IPC（仅 DEV 构建，生产构建里整段被消除）。
 * 窗口由主程序按设备独立创建。
 */

const listElement = document.querySelector('#devices')
const statusElement = document.querySelector('#status')
const form = document.querySelector('#add-form')
const invitationInput = document.querySelector('#invitation')
const versionElement = document.querySelector('#app-version')
const checkUpdateButton = document.querySelector('#check-update')
const installUpdateButton = document.querySelector('#install-update')
const updateStatusElement = document.querySelector('#update-status')
const updateStagesElement = document.querySelector('#update-stages')
const updateDetailElement = document.querySelector('#update-detail')
const updateVersionElement = document.querySelector('#update-version')
const updateNotesElement = document.querySelector('#update-notes')
const lastUpdateElement = document.querySelector('#last-update')

const STAGE_ORDER = ['check', 'found', 'download', 'verify', 'prepare']
const STAGE_LABELS = {
  check: '检查更新',
  found: '发现新版本',
  download: '正在下载更新包',
  verify: '校验更新包',
  prepare: '准备安装（即将退出并重启）',
}
const stageElements = new Map(
  STAGE_ORDER.map((stage) => [stage, document.querySelector(`#update-stages [data-stage="${stage}"]`)]),
)

let invoke = null
let devices = []
let busy = false
let updateInfo = null
let updateBusy = false
// 检查更新遇到瞬时网络失败时自动重试一次，避免刚开机网络没就绪就报错。
let checkRetried = false
let lastUpdateShown = false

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

// Tauri 2 默认只挂 __TAURI_INTERNALS__；显式开了 withGlobalTauri 时才有 __TAURI__。
function resolveInvoke() {
  if (typeof window.__TAURI__?.invoke === 'function') {
    return window.__TAURI__.invoke.bind(window.__TAURI__)
  }
  if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
    return window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__)
  }
  return null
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

function setStage(stage, state) {
  const element = stageElements.get(stage)
  if (element) element.dataset.state = state
}

function resetStages() {
  for (const element of stageElements.values()) element.dataset.state = 'pending'
  updateStagesElement.hidden = false
}

function clearUpdateDetail() {
  updateDetailElement.hidden = true
  updateVersionElement.textContent = ''
  updateNotesElement.textContent = ''
}

function showUpdateDetail(info) {
  updateVersionElement.textContent = `当前版本 ${info.currentVersion} → 新版本 ${info.manifestVersion}`
  // 更新说明是纯文本，用 textContent 渲染，避免把远端清单里的内容当 HTML。
  const notes = typeof info.notes === 'string' ? info.notes.trim() : ''
  updateNotesElement.textContent = notes || '本次更新未提供说明'
  updateDetailElement.hidden = false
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

// 上次更新结果由 take_update_status 一次性取走，页面加载时展示一次，之后不再重复弹。
async function showLastUpdateResult() {
  if (lastUpdateShown) return
  lastUpdateShown = true
  try {
    const result = await call('take_update_status')
    const text = describeUpdateStatus(result)
    if (text) {
      lastUpdateElement.textContent = text
      lastUpdateElement.hidden = false
    }
  } catch {
    // 读不到上次结果不影响设备与更新主流程。
  }
}

function describeUpdateStatus(result) {
  if (!result || typeof result !== 'object') return ''
  const version = typeof result.version === 'string' ? result.version : ''
  const message = typeof result.message === 'string' ? result.message.trim() : ''
  switch (result.status) {
    case 'installed':
      return `上次更新结果：已更新到 ${version || '新版本'}`
    case 'failed':
      return `上次更新结果：更新失败：${message || '原因未知'}，旧版仍可继续使用`
    case 'rolled-back':
      return `上次更新结果：已回滚到 ${version || '原版本'}${message ? `（${message}）` : ''}，旧版仍可继续使用`
    default:
      return `上次更新结果：${result.status}${version ? ` ${version}` : ''}`
  }
}

async function checkUpdates() {
  if (updateBusy) return
  updateBusy = true
  checkUpdateButton.disabled = true
  installUpdateButton.hidden = true
  clearUpdateDetail()
  resetStages()
  setStage('check', 'active')
  setUpdateStatus('正在检查更新…')
  try {
    updateInfo = await call('check_update')
    setStage('check', 'done')
    if (updateInfo.available) {
      setStage('found', 'active')
      setUpdateStatus(`发现新版本 ${updateInfo.manifestVersion}`)
      showUpdateDetail(updateInfo)
      // 有更新就直接下载安装，用户可以点同一个按钮重试失败的情况。
      installUpdateButton.hidden = false
      updateBusy = false
      checkUpdateButton.disabled = false
      await installUpdate()
      return
    }
    setUpdateStatus('已是最新版本')
  } catch (error) {
    updateInfo = null
    setStage('check', 'failed')
    if (!checkRetried) {
      checkRetried = true
      setUpdateStatus(`检查更新失败：${errorMessage(error)}，5 秒后自动重试`)
      window.setTimeout(() => { void checkUpdates() }, 5000)
      return
    }
    setUpdateStatus(`失败阶段：${STAGE_LABELS.check}：${errorMessage(error)}`)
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
  setStage('found', 'done')
  setStage('download', 'active')
  setUpdateStatus(`正在下载更新包（${updateInfo.manifestVersion}）…`)
  try {
    // 下载、校验、召唤安装器都在这一条命令里；成功返回时进程通常已经准备退出。
    const message = await call('install_update', { version: updateInfo.manifestVersion })
    setStage('download', 'done')
    setStage('verify', 'done')
    setStage('prepare', 'active')
    const text = typeof message === 'string' ? message.trim() : ''
    setUpdateStatus(text || '更新包已下载并校验，准备安装（即将退出并重启）')
    installUpdateButton.hidden = true
  } catch (error) {
    setStage('download', 'failed')
    setUpdateStatus(`失败阶段：正在下载更新包或校验更新包：${errorMessage(error)}，旧版仍可继续使用`)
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

function disableForNoBridge() {
  form.querySelector('button[type="submit"]').disabled = true
  invitationInput.disabled = true
  checkUpdateButton.disabled = true
  versionElement.textContent = '当前版本未知'
  setUpdateStatus('更新检查不可用')
  setStatus('当前不在 Tauri 启动器中，设备接口不可用；请从启动器打开本界面。')
}

async function bootstrap() {
  invoke = resolveInvoke()
  if (!invoke && import.meta.env.DEV) {
    // 纯浏览器开发用假 IPC；数据只在内存与 sessionStorage 里，生产构建不包含这段代码。
    const mock = await import('./dev/mock-tauri.js')
    mock.installMockTauri()
    invoke = resolveInvoke()
  }
  if (!invoke) {
    disableForNoBridge()
    render()
    return
  }
  render()
  await loadVersion()
  await showLastUpdateResult()
  await refresh()
  await checkUpdates()
}

void bootstrap()
