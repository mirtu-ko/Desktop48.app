/**
 * 窗口状态 → 渲染端事件接线（最大化 / 还原）与 Linux 重绘兜底；主窗口与播放窗共用（都是无边框
 * + 自定义标题栏）。⚠️ 用 sendIpc 而非 broadcastIpc：最大化状态各窗口独立，广播会串窗。
 */
import type { BrowserWindow } from 'electron'
import { sendIpc } from '../ipc/send'

const REPAINT_DELAY = 120

/**
 * 强制整窗重绘。ChromeOS 的 Sommelier 在最大化 / 全屏切换时偶尔只把旧表面拉伸到新尺寸，客户端
 * 收不到绘制请求，画面停在拉伸后的旧帧（内容被拉变形）。invalidate 只是重排一次绘制，对未换
 * 尺寸的窗口无害；只在 Linux 上挂。
 */
function scheduleRepaint(win: BrowserWindow): void {
  if (process.platform !== 'linux')
    return
  setTimeout(() => {
    if (!win.isDestroyed())
      win.webContents.invalidate()
  }, REPAINT_DELAY)
}

/** 把最大化 / 还原 / 全屏变化推给该窗口的渲染进程；Linux 上补一次重绘 */
export function wireWindowStateEvents(win: BrowserWindow): void {
  const send = () => sendIpc(win.webContents, 'windowOnMaximizeChange', win.isMaximized())
  win.on('maximize', () => {
    send()
    scheduleRepaint(win)
  })
  win.on('unmaximize', () => {
    send()
    scheduleRepaint(win)
  })
  // 全屏同样会换尺寸：独立播放窗的容器全屏由 Electron 转成窗口级全屏，走这里
  win.on('enter-full-screen', () => scheduleRepaint(win))
  win.on('leave-full-screen', () => scheduleRepaint(win))
}
