/**
 * 口袋48账号维度的社交接口：关注列表读写、直播间查询（聊天室 id、直播复盘）。
 *
 * 对外入口统一是 `./pocket-auth`（barrel），消费方不要直接引用本文件。
 */
import { pocketAccountKey } from '@common/pocket-accounts'
import {
  FRIEND_ADD_URL,
  FRIEND_REMOVE_URL,
  FRIENDS_IDS_URL,
  LIVE_ONE_URL,
  LIVE_RESULT_URL,
} from '@common/pocket-api-urls'
import { debug } from '../logger'
import { getAuthState, getToken, onSessionReset, postPocket, throwAuthExpired, TOKEN_INVALID_STATUSES } from './pocket-auth-core'
import { invalidateStarServerMapCache } from './pocket-room-api'

// ===== 关注列表（账号维度） =====

/** 关注对象类型：1=成员；0=队伍（本应用只同步成员） */
const FOLLOW_TO_TYPE_MEMBER = 1
const FOLLOW_IDS_TTL = 5 * 60_000

interface FollowCache {
  owner: string
  ids: Set<number>
  expiresAt: number
  pending?: { task: Promise<void>, changes: Map<number, boolean> }
}

let followCache: FollowCache | undefined
onSessionReset(() => {
  followCache = undefined
})

function applyFollow(ids: Set<number>, userId: number, followed: boolean): void {
  if (followed)
    ids.add(userId)
  else
    ids.delete(userId)
}

/**
 * 后台订阅和各窗口共用当前账号的关注名单。手动刷新绕过缓存，仍复用在途请求。
 * 返回副本，避免调用方改动名单。未登录返回空数组，token 失效抛「登录已过期」。
 */
export async function getFollowedIds(fresh = false): Promise<number[]> {
  const token = getToken()
  if (!token)
    return []
  const owner = pocketAccountKey(getAuthState())
  if (followCache?.owner !== owner)
    followCache = { owner, ids: new Set(), expiresAt: 0 }
  const cache = followCache
  if (!cache.pending && (fresh || Date.now() >= cache.expiresAt)) {
    const changes = new Map<number, boolean>()
    const task = fetchFollowedIds(token).then((ids) => {
      if (cache !== followCache || owner !== pocketAccountKey(getAuthState()))
        throw new Error('登录状态已变更，请重试')
      // 读请求发出后成功的关注 / 取关，优先于较早的服务端快照。
      for (const [id, followed] of changes)
        applyFollow(ids, id, followed)
      cache.ids = ids
      cache.expiresAt = Date.now() + FOLLOW_IDS_TTL
    }).finally(() => {
      cache.pending = undefined
    })
    cache.pending = { task, changes }
  }
  if (cache.pending)
    await cache.pending.task
  return [...cache.ids]
}

async function fetchFollowedIds(token: string): Promise<Set<number>> {
  const envelope = await postPocket<Record<string, unknown>>(FRIENDS_IDS_URL, {}, token)
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取关注列表失败')
  const data = (envelope.content as Record<string, unknown> | undefined)?.data
  const ids = (Array.isArray(data) ? data : [])
    .map(id => Number(id))
    .filter(id => Number.isFinite(id) && id > 0)
  debug('[pocket-auth] 获取关注成员列表回包：', JSON.stringify({ count: ids.length, userIds: ids }))
  return new Set(ids)
}

/** 关注成员（桌面端 toggle 双写）：失败抛错，调用方降级 */
export async function followMember(userId: number): Promise<void> {
  await postFollow(FRIEND_ADD_URL, userId, '关注')
}

/** 取消关注成员：失败抛错，调用方静默降级 */
export async function unfollowMember(userId: number): Promise<void> {
  await postFollow(FRIEND_REMOVE_URL, userId, '取消关注')
}

async function postFollow(url: string, userId: number, action: string): Promise<void> {
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const owner = pocketAccountKey(getAuthState())
  const envelope = await postPocket<Record<string, unknown>>(
    url,
    { toSourceId: userId, toType: FOLLOW_TO_TYPE_MEMBER },
    token,
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || `${action}失败`)
  if (followCache?.owner === owner) {
    const followed = url === FRIEND_ADD_URL
    applyFollow(followCache.ids, userId, followed)
    followCache.pending?.changes.set(userId, followed)
  }
  // 关注名单变了：成员 → server 映射立即作废，下一次解析重拉，避免新关注成员被旧映射当成无房间
  invalidateStarServerMapCache()
}

/**
 * 补取直播的网易云信聊天室 id 和公告。
 * 无 token 的 getLiveOne 不返回 chatroomId（roomId 恒 0），必须带登录 token 请求；
 * 未登录返回 null，token 失效抛「登录已过期」。
 */
export async function getLiveRoom(liveId: string) {
  const token = getToken()
  if (!token)
    return null
  const envelope = await postPocket<Record<string, unknown>>(
    LIVE_ONE_URL,
    { type: 1, userId: '0', liveId: String(liveId) },
    token,
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取直播聊天室 ID 失败')
  const content = envelope.content || {}
  const chatroomId = String(content.chatroomId || '').trim()
  // 兜底 roomId（yaya 同款）：0 表示无聊天室，绝不能当真值——'0' 去连聊天室必然失败
  const roomId = Number(content.roomId)
  return {
    chatroomId: chatroomId || (Number.isFinite(roomId) && roomId > 0 ? String(roomId) : ''),
    announcement: typeof content.announcement === 'string' ? content.announcement.trim() : undefined,
  }
}

/**
 * 拉直播结束复盘（live/result）：浮窗结束卡的总观看 / 本场时长 / 礼物流水 / 榜单前三。
 * 必须带 token（实测无 token 服务端报 400「缺少请求参数」）；进行中也可查，下播即时可用。
 * 未登录抛错（调用方降级简版结束卡），token 失效抛「登录已过期」。
 * 字段类型以报文为准：liveTime / totalMoney / liveId 实测都是字符串，故原样回传 content，
 * 宽松解析归渲染层 live-result.ts。
 */
export async function getLiveResult(liveId: string): Promise<Record<string, unknown>> {
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const envelope = await postPocket<Record<string, unknown>>(
    LIVE_RESULT_URL,
    { liveId: String(liveId) },
    token,
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取直播复盘失败')
  return envelope.content || {}
}
