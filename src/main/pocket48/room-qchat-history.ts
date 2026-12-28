import type { NormalizedRoomQChatHistoryQuery, RoomQChatHistoryPage } from '@common/room-qchat-history'
import type { Buffer } from 'node:buffer'
import type { NimQChatClient } from './nim-qchat'
import { decodePropertiesAt, readVarint } from './nim-common'
import { qchatMessageFromProperties } from './nim-qchat'

const SERVICE_QCHAT = 24
const CMD_QCHAT_HISTORY = 16
const HISTORY_REQUEST_TIMEOUT_MS = 12_000
const PROPERTY_LIST_MAX_COUNT = 1000

/** 24/16 历史回包：varint(条数) + N × 消息属性表（属性表与 24/11 推送同构） */
function decodePropertyList(body: Buffer): Map<number, Buffer>[] {
  if (!body.length)
    return []
  const count = readVarint(body)
  if (!count || count.value > PROPERTY_LIST_MAX_COUNT)
    throw new Error('云信历史消息条数无效')
  let offset = count.size
  const list: Map<number, Buffer>[] = []
  for (let index = 0; index < count.value; index++) {
    const entry = decodePropertiesAt(body, offset)
    if (!entry)
      throw new Error('云信历史消息属性不完整')
    if (entry.properties.size === 0)
      throw new Error('云信历史消息属性无效')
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

/** 权限由各自的入口检查，这里只负责协议、频道校验和分页。 */
export async function requestRoomHistory(client: NimQChatClient, query: NormalizedRoomQChatHistoryQuery, timeoutMs = HISTORY_REQUEST_TIMEOUT_MS): Promise<RoomQChatHistoryPage> {
  const body = await client.requestService(
    SERVICE_QCHAT,
    CMD_QCHAT_HISTORY,
    buildHistoryProperties(query),
    '读取房间历史消息失败',
    timeoutMs,
  )
  const messages = decodeRoomQChatHistory(body)
  if (messages.some(message => message.serverId !== query.serverId || message.channelId !== query.channelId))
    throw new Error('云信历史消息与当前频道不一致')
  const sorted = [...messages].sort((left, right) =>
    right.time - left.time || String(right.msgIdServer).localeCompare(String(left.msgIdServer)))
  const oldestTime = sorted.length ? sorted[sorted.length - 1].time : 0
  const hasMore = sorted.length >= query.limit && oldestTime > 0
  return { messages: sorted, hasMore, nextTime: hasMore ? oldestTime : 0 }
}
