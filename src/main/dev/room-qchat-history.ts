import type { NormalizedRoomQChatHistoryQuery, RoomQChatHistoryPage } from '@common/room-qchat-history-dev'
/**
 * 开发调试：小房间 QChat 历史直读（服务 24 / 指令 16）。
 *
 * 全部历史协议编解码、参数校验、认证失效映射都留在 dev 模块；
 * 仅通过 withRoomQChatClient 复用账号会话，生产构建由 isDev 阻止通道注册。
 */
import type { Buffer } from 'node:buffer'
import { normalizeRoomQChatHistoryQuery } from '@common/room-qchat-history-dev'
import { ipcMain } from 'electron'
import { isDev } from '../electron-platform'
import { decodePropertiesAt, readVarint } from '../pocket48/nim-common'
import { isFatalAuthError, qchatMessageFromProperties } from '../pocket48/nim-qchat'
import { expireStoredAuth, getImCredentials, getSessionGeneration } from '../pocket48/pocket-auth'
import { withRoomQChatClient } from '../pocket48/pocket-room-qchat'

export const DEV_ROOM_QCHAT_HISTORY_CHANNEL = 'dev:pocket-room-qchat-history'

const SERVICE_QCHAT = 24
const CMD_QCHAT_HISTORY = 16
const HISTORY_REQUEST_TIMEOUT_MS = 12_000
const HISTORY_SESSION_IDLE_MS = 60_000
const PROPERTY_LIST_MAX_COUNT = 2048

/** 24/16 历史回包：varint(条数) + N × 消息属性表（属性表与 24/11 推送同构） */
function decodePropertyList(body: Buffer): Map<number, Buffer>[] {
  const count = readVarint(body)
  if (!count || count.value > PROPERTY_LIST_MAX_COUNT)
    return []
  let offset = count.size
  const list: Map<number, Buffer>[] = []
  for (let index = 0; index < count.value; index++) {
    const entry = decodePropertiesAt(body, offset)
    if (!entry)
      break
    list.push(entry.properties)
    offset = entry.next
  }
  return list
}

export function decodeRoomQChatHistory(body: Buffer) {
  return decodePropertyList(body).map(qchatMessageFromProperties)
}

function buildHistoryProperties(query: NormalizedRoomQChatHistoryQuery): Record<number, string | number> {
  const properties: Record<number, string | number> = {
    1: query.serverId,
    2: query.channelId,
    3: query.beginTime,
    4: query.endTime,
    6: query.limit,
    7: query.reverse ? 1 : 0,
  }
  if (query.excludeMsgId)
    properties[5] = query.excludeMsgId
  return properties
}

/**
 * 开发调试专用：通过 QChat 24/16 直读频道历史消息。
 * 与进房订阅共享账号会话，不检查小房间暗号 / 贡献门禁；仅由 dev-only IPC 暴露，
 * 生产构建不注册入口。返回分页结果供渲染层按现有消息流合并。
 */
export async function fetchRoomQChatHistory(raw: unknown): Promise<RoomQChatHistoryPage> {
  const query = normalizeRoomQChatHistoryQuery(raw)
  const authGeneration = getSessionGeneration()
  const credentials = await getImCredentials()
  if (getSessionGeneration() !== authGeneration)
    throw new Error('登录状态已变更，请重试')

  let authExpired = false
  try {
    return await withRoomQChatClient(credentials, async (client) => {
      if (getSessionGeneration() !== authGeneration)
        throw new Error('登录状态已变更，请重试')
      let body: Buffer
      try {
        body = await client.requestService(
          SERVICE_QCHAT,
          CMD_QCHAT_HISTORY,
          buildHistoryProperties(query),
          '读取房间历史消息失败',
          HISTORY_REQUEST_TIMEOUT_MS,
        )
      }
      catch (error) {
        if (isFatalAuthError(error))
          authExpired = true
        throw error
      }
      const messages = decodeRoomQChatHistory(body)
        .filter(message => (!message.serverId || message.serverId === query.serverId)
          && (!message.channelId || message.channelId === query.channelId))
      const sorted = [...messages].sort((left, right) =>
        right.time - left.time || String(right.msgIdServer).localeCompare(String(left.msgIdServer)))
      const oldestTime = sorted.length ? sorted[sorted.length - 1].time : 0
      const hasMore = sorted.length >= query.limit && oldestTime > 0
      return { messages: sorted, hasMore, nextTime: hasMore ? oldestTime : 0 }
    }, {
      idleDestroyMs: HISTORY_SESSION_IDLE_MS,
      onConnectError: (error) => {
        if (isFatalAuthError(error))
          authExpired = true
      },
    })
  }
  catch (error) {
    if (authExpired) {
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
  ipcMain.handle(DEV_ROOM_QCHAT_HISTORY_CHANNEL, (_event, raw: unknown) =>
    fetchRoomQChatHistory(raw))
}
