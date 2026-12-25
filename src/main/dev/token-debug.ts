import { clipboard, ipcMain } from 'electron'
import { isDev } from '../electron-platform'
import { log } from '../logger'
import { getToken } from '../pocket48/pocket-auth'

/** 开发模式复制口袋48 Token 的快捷键展示文案（macOS 用符号，其余平台用 Ctrl） */
export const DEV_TOKEN_COPY_SHORTCUT = process.platform === 'darwin' ? '⌘⇧T' : 'Ctrl+Shift+T'

export interface DevPocketTokenCopyResult {
  ok: boolean
  reason?: string
}

/** 仅开发模式可用的调试能力：把当前账号 Token 复制到剪贴板；不打印、不落盘 */
export function copyPocketTokenToClipboard(): DevPocketTokenCopyResult {
  if (!isDev)
    return { ok: false, reason: '仅开发模式可用' }
  try {
    const token = getToken()
    if (!token)
      return { ok: false, reason: '当前未登录口袋48账号' }
    clipboard.writeText(token)
    return { ok: true }
  }
  catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** 注册 dev-only IPC；生产构建不注册，启动时在终端留下可发现提示（不含 Token） */
export function registerDevTokenDebugIPC(): void {
  if (!isDev)
    return
  ipcMain.handle('dev:pocket-token:copy', () => copyPocketTokenToClipboard())
  log(`[dev] 复制当前口袋48 Token：设置 → 开发 → 复制调试 Token，或 ${DEV_TOKEN_COPY_SHORTCUT}`)
}
