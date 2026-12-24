/**
 * 窗口控制与系统休眠阻止的 IPC 通道注册。
 *
 * 窗口控制一律作用于「发起请求的窗口」（BrowserWindow.fromWebContents(event.sender)），
 * 主窗口与独立播放窗共用同一组通道。休眠阻止状态（sleepBlockers）归 app.ts 管理，这里只做接线。
 */
import type { IpcMainInvokeEvent } from 'electron'
import { BrowserWindow } from 'electron'
import { allowSleepForSender, preventSleepForSender } from '../app'
import { openShareWebWindow } from '../window/share-web-window'
import { isTopmostSupported } from '../window/topmost-support'
import { handleTraced } from './trace'

function senderWindow(event: IpcMainInvokeEvent) {
  return BrowserWindow.fromWebContents(event.sender)
}

export function registerWindowIPC(): void {
  // 自定义标题栏控制
  handleTraced('windowMinimize', (event) => {
    senderWindow(event)?.minimize()
  })
  handleTraced('windowToggleMaximize', (event) => {
    const win = senderWindow(event)
    if (!win)
      return
    if (win.isMaximized())
      win.unmaximize()
    else
      win.maximize()
  })
  handleTraced('windowClose', (event) => {
    senderWindow(event)?.close()
  })
  handleTraced('windowIsMaximized', (event) => {
    return senderWindow(event)?.isMaximized() ?? false
  })
  // 置顶能力与具体窗口无关，只看平台：Crostini 的 Ash 不采信置顶请求
  handleTraced('windowTopmostSupported', () => isTopmostSupported())

  // 网页分享：受信任口袋 H5 走应用内 dsbridge 分享窗，其他外链交系统浏览器
  handleTraced('openShareWeb', (event, url: string) => {
    openShareWebWindow(url, senderWindow(event))
  })

  // 阻止/允许系统休眠：id 由主进程按 webContents 维护，渲染进程刷新/崩溃无法回传 id
  handleTraced('preventSleep', event => preventSleepForSender(event.sender))
  handleTraced('allowSleep', (event, _id: number) => {
    allowSleepForSender(event.sender)
  })
}
