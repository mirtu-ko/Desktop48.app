import type { BrowserWindow } from 'electron'
import { isDev } from '../electron-platform'
import { log } from '../logger'

/**
 * 开发模式把渲染进程的 console 输出转发到主进程终端：默认 Electron 渲染层日志只进 DevTools，
 * 终端里只能看到主进程 [DBG]/[PERF]，房间页与播放窗的性能/状态日志根本看不到。
 * 只转发 [DBG]/[PERF] 与 warning/error，避免页面里杂项日志淹没终端。
 */
export function wireRendererConsole(win: BrowserWindow, label: string): void {
  if (!isDev)
    return
  win.webContents.on('console-message', (details) => {
    const { level, message, sourceId, lineNumber } = details
    const ours = message.startsWith('[DBG]') || message.startsWith('[PERF]')
    if (!ours && level !== 'warning' && level !== 'error')
      return
    if (level === 'error' || level === 'warning')
      log(`[renderer:${label}] ${message} (${sourceId}:${lineNumber})`)
    else
      log(`[renderer:${label}] ${message}`)
  })
}
