import type { BrowserWindow } from 'electron'
import { app } from 'electron'

/** 开发模式：未打包运行（替代 @electron-toolkit/utils 的 is.dev） */
export const isDev = !app.isPackaged

/**
 * Windows 任务栏分组标识：dev 用执行文件自身路径（开发期通知依赖这个 AUMID），打包版用应用 ID。
 * 非 win32 上原样返回，无需调用方过滤。
 * 注意：该进程级 AUMID 会让 dev 的任务栏按钮取 electron.exe 的图标；窗口侧用 setAppDetails 单独设置
 * 应用 ID，见 app.ts 的 browser-window-created。
 */
export function setAppUserModelId(id: string): void {
  if (process.platform === 'win32')
    app.setAppUserModelId(isDev ? process.execPath : id)
}

/**
 * 窗口快捷键策略（替代 @electron-toolkit/utils 的 optimizer.watchWindowShortcuts 默认档）：
 * 打包版屏蔽 Ctrl/⌘+R 与 Ctrl+Shift+I / ⌥⌘I，开发版 F12 开关 DevTools；缩放快捷键一律屏蔽。
 */
export function watchWindowShortcuts(window: BrowserWindow | null): void {
  if (!window)
    return
  const { webContents } = window
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown')
      return
    if (!isDev) {
      if (input.code === 'KeyR' && (input.control || input.meta))
        event.preventDefault()
      if (input.code === 'KeyI' && ((input.alt && input.meta) || (input.control && input.shift)))
        event.preventDefault()
    }
    else if (input.code === 'F12') {
      if (webContents.isDevToolsOpened())
        webContents.closeDevTools()
      else
        webContents.openDevTools({ mode: 'undocked' })
    }
    const withMod = input.control || input.meta
    if (withMod && input.code === 'Minus')
      event.preventDefault()
    if (withMod && input.shift && input.code === 'Equal')
      event.preventDefault()
  })
}
