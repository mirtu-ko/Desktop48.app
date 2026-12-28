import type { RoomQChatHistoryPage } from '@common/room-qchat-history-dev'
import type { WebContents } from 'electron'
/**
 * 开发调试：小房间 QChat 历史只读预览（服务 24 / 指令 16）。
 *
 * 只读预览的权限与认证失效映射留在 dev 模块；
 * 仅通过 withRoomQChatClient 复用账号会话，生产构建由 isDev 阻止通道注册。
 * 预览必须先以只读订阅进入频道再读历史；历史请求自身失败不会清除登录态（按 PR #9）。
 */
import { normalizeRoomQChatHistoryQuery } from '@common/room-qchat-history-dev'
import { ipcMain } from 'electron'
import { isDev } from '../electron-platform'
import { isFatalAuthError } from '../pocket48/nim-qchat'
import { expireStoredAuth, getImCredentials, getSessionGeneration } from '../pocket48/pocket-auth'
import { hasRoomQChatSubscription, withRoomQChatClient } from '../pocket48/pocket-room-qchat'
import { requestRoomHistory } from '../pocket48/room-qchat-history'

export { decodeRoomQChatHistory } from '../pocket48/room-qchat-history'

export const DEV_ROOM_QCHAT_HISTORY_CHANNEL = 'dev:pocket-room-qchat-history'

const HISTORY_SESSION_IDLE_MS = 60_000

/**
 * 开发调试专用：通过 QChat 24/16 只读拉取频道历史消息。
 * 渲染层先用 `readOnly=true` 订阅该频道（复用同一账号 QChat 会话，主进程不投递实时推送、
 * 拒绝写操作），再调用这里读历史；历史请求自身的 403 等业务错误只回失败，不会清除登录态。
 * 仅由 dev-only IPC 暴露，生产构建不注册入口。
 */
export async function fetchRoomQChatHistory(raw: unknown, sender?: WebContents): Promise<RoomQChatHistoryPage> {
  const query = normalizeRoomQChatHistoryQuery(raw)
  if (sender && !hasRoomQChatSubscription(query.serverId, query.channelId, sender, true))
    throw new Error('房间历史预览尚未订阅，请重试')
  const authGeneration = getSessionGeneration()
  const credentials = await getImCredentials()
  if (getSessionGeneration() !== authGeneration)
    throw new Error('登录状态已变更，请重试')

  let connectAuthExpired = false
  try {
    return await withRoomQChatClient(credentials, async (client) => {
      if (getSessionGeneration() !== authGeneration)
        throw new Error('登录状态已变更，请重试')
      return requestRoomHistory(client, query)
    }, {
      idleDestroyMs: HISTORY_SESSION_IDLE_MS,
      onConnectError: (error) => {
        if (isFatalAuthError(error))
          connectAuthExpired = true
      },
    })
  }
  catch (error) {
    if (connectAuthExpired) {
      if (getSessionGeneration() === authGeneration)
        expireStoredAuth()
      throw new Error('登录已过期，请重新登录口袋48账号')
    }
    throw error
  }
}

export function registerDevRoomQChatHistoryIPC(): void {
  if (!isDev)
    return
  ipcMain.handle(DEV_ROOM_QCHAT_HISTORY_CHANNEL, (event, raw: unknown) =>
    fetchRoomQChatHistory(raw, event.sender))
}
