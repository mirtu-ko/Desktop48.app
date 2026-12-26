/**
 * 开发调试：小房间 QChat 24/16 历史直读的请求/响应类型与参数归一。
 *
 * 与 `pocket-danmaku-dev.ts` 同约定：开发专用类型不放进生产 IPC 契约，
 * preload、主进程 dev 模块、渲染层 dev 模块共同引用这一份，随时可整体剥离。
 */
import type { PocketRoomQChatMessage } from '@preload/ipc-contract'

const QCHAT_POSITIVE_ID_RE = /^[1-9]\d{0,18}$/
const HISTORY_PAGE_SIZE_MAX = 100
const HISTORY_PAGE_SIZE_DEFAULT = 100

/** 开发调试：QChat 历史查询入参（24/16，时间窗口为毫秒） */
export interface RoomQChatHistoryQuery {
  serverId: string
  channelId: string
  beginTime?: number
  endTime?: number
  excludeMsgId?: string
  limit?: number
  reverse?: boolean
}

/** 开发调试：QChat 历史分页回包（最新在前；hasMore=false 时 nextTime=0） */
export interface RoomQChatHistoryPage {
  messages: PocketRoomQChatMessage[]
  hasMore: boolean
  nextTime: number
}

export interface NormalizedRoomQChatHistoryQuery {
  serverId: string
  channelId: string
  beginTime: number
  endTime: number
  excludeMsgId: string
  limit: number
  reverse: boolean
}

function readTime(value: unknown, field: 'beginTime' | 'endTime'): number {
  if (value === undefined || value === null)
    return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${field} 无效`)
  return value
}

/** 校验入参：时间缺省 0；limit 缺省/0 → 100，其余夹到 1..100 */
export function normalizeRoomQChatHistoryQuery(raw: unknown): NormalizedRoomQChatHistoryQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('历史消息查询参数无效')
  const value = raw as Record<string, unknown>
  const serverId = typeof value.serverId === 'string' ? value.serverId.trim() : ''
  const channelId = typeof value.channelId === 'string' ? value.channelId.trim() : ''
  if (!QCHAT_POSITIVE_ID_RE.test(serverId) || !QCHAT_POSITIVE_ID_RE.test(channelId))
    throw new Error('缺少有效的房间 serverId / channelId')

  const beginTime = readTime(value.beginTime, 'beginTime')
  const endTime = readTime(value.endTime, 'endTime')
  if (endTime > 0 && beginTime > endTime)
    throw new Error('历史消息时间范围无效')

  if (value.excludeMsgId !== undefined && value.excludeMsgId !== null && typeof value.excludeMsgId !== 'string')
    throw new Error('excludeMsgId 参数无效')
  const rawExclude = typeof value.excludeMsgId === 'string' ? value.excludeMsgId.trim() : ''
  const excludeMsgId = rawExclude === '0' ? '' : rawExclude
  if (excludeMsgId && !QCHAT_POSITIVE_ID_RE.test(excludeMsgId))
    throw new Error('excludeMsgId 参数无效')

  const rawLimit = value.limit === undefined || value.limit === null
    ? HISTORY_PAGE_SIZE_DEFAULT
    : Number(value.limit)
  const limit = Number.isFinite(rawLimit)
    ? Math.min(HISTORY_PAGE_SIZE_MAX, Math.max(1, Math.trunc(rawLimit) || HISTORY_PAGE_SIZE_DEFAULT))
    : HISTORY_PAGE_SIZE_DEFAULT

  return {
    serverId,
    channelId,
    beginTime,
    endTime,
    excludeMsgId,
    limit,
    reverse: value.reverse === true,
  }
}
