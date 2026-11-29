/**
 * 文件用途：设备管理窗的占位交互。
 *
 * 只在内存里维护示例列表，四个入口对应侧车控制口未来的四条命令；本轮不调 IPC，
 * 不解析邀请串，不保存令牌或历史密钥。设备窗口也不在这里创建。
 */

const devices = []
const listElement = document.querySelector('#devices')
const statusElement = document.querySelector('#status')

function setStatus(text) {
  statusElement.textContent = text
}

function render() {
  listElement.replaceChildren()
  if (devices.length === 0) {
    const empty = document.createElement('li')
    empty.textContent = '暂无设备'
    listElement.append(empty)
    return
  }
  for (const device of devices) {
    const item = document.createElement('li')
    const name = document.createElement('span')
    name.textContent = `${device.name}（${device.status}）`
    const open = document.createElement('button')
    open.type = 'button'
    open.textContent = '打开'
    open.addEventListener('click', () => {
      // TODO: 调侧车开一次性回环入口，再让显示壳开独立窗口。
      device.status = '窗口占位，未打开'
      setStatus(`打开 ${device.name}：待接入侧车`)
      render()
    })
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.textContent = '删除'
    remove.addEventListener('click', () => {
      // TODO: 调侧车撤销绑定并关掉对应窗口。
      devices.splice(devices.indexOf(device), 1)
      setStatus(`已移除 ${device.name}（仅内存示例）`)
      render()
    })
    item.append(name, open, remove)
    listElement.append(item)
  }
}

document.querySelector('#add-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const input = document.querySelector('#invitation')
  const text = input.value.trim()
  if (!text) return
  // TODO: 交给侧车配对；邀请串不落盘、不进日志，长期凭据只在加密回包里取。
  devices.push({ name: text, status: '待接入', window: null })
  input.value = ''
  setStatus('已加入占位列表，未做配对')
  render()
})

render()
