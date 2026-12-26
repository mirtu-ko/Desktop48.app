/**
 * 开发模式：口袋聊天室推送模拟的 IPC 通道（设置 → 开发分组使用）。
 *
 * 真实聊天室会话建在独立播放窗的 WebContents 下，由主进程 `pocket-danmaku.ts` 统一在册；
 * 设置页在主窗口（独立渲染上下文，本地 entries 为空），故会话枚举与报文注入必须走这里。
 * 生产构建不注册任何通道。
 */
import { ipcMain } from 'electron'
import { isDev } from '../electron-platform'
import { getPocketDanmakuCaptureDevState, injectPocketDanmakuRawForDev, listPocketDanmakuDevSessions, setPocketDanmakuCaptureEnabled } from '../pocket48/pocket-danmaku'

export const DEV_POCKET_DANMAKU_SESSIONS_CHANNEL = 'dev:pocket-danmaku:sessions'
export const DEV_POCKET_DANMAKU_INJECT_CHANNEL = 'dev:pocket-danmaku:inject'
export const DEV_POCKET_DANMAKU_CAPTURE_CHANNEL = 'dev:pocket-danmaku:capture'
export const DEV_POCKET_DANMAKU_CAPTURE_SET_CHANNEL = 'dev:pocket-danmaku:capture-set'

export function registerDevPocketDanmakuIPC(): void {
  if (!isDev)
    return
  ipcMain.handle(DEV_POCKET_DANMAKU_SESSIONS_CHANNEL, () => listPocketDanmakuDevSessions())
  ipcMain.handle(DEV_POCKET_DANMAKU_INJECT_CHANNEL, (_event, raw: unknown, chatroomId?: string) =>
    injectPocketDanmakuRawForDev(raw, chatroomId))
  ipcMain.handle(DEV_POCKET_DANMAKU_CAPTURE_CHANNEL, () => getPocketDanmakuCaptureDevState())
  ipcMain.handle(DEV_POCKET_DANMAKU_CAPTURE_SET_CHANNEL, (_event, enabled: unknown) =>
    setPocketDanmakuCaptureEnabled(enabled === true))
}
