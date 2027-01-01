import type { PocketEnvelope } from './pocket-auth-core'
import {
  ROOM_ANSWER_VERIFY_URL,
  ROOM_ESSENCE_MESSAGE_URL,
  ROOM_INFO_URL,
  ROOM_LAST_MESSAGE_URL,
  ROOM_MESSAGE_URLS,
  SEINE_SERVER_DETAIL_URL,
  SERVER_JUMP_URL,
  TEAM_SERVER_LIST_URL,
  TEAM_STAR_SERVER_MAP_URL,
  TEAM_TAB_LIST_URL,
} from '@common/pocket-api-urls'
/**
 * 口袋48「房间」频道接口：频道解析、发言权限、频道名、小房间暗号、消息流与末条消息。
 *
 * 与直播间弹幕是两套体系：弹幕走 NIM 聊天室（pocket-danmaku.ts），房间消息走本文件的 HTTP
 * 接口轮询；实时推送是另一条 QChat 长连接（pocket-room-qchat.ts）。
 * 对外入口统一是 `./pocket-auth`（barrel），消费方不要直接引用本文件。
 */
import { revivePocketId, toApiId, toMessageId } from '@common/pocket-ids'
import { isRoomAccessDeniedMessage, isRoomRateLimited, ROOM_ACCESS_DENIED_CODE, RoomAccessChangedError } from '@common/pocket-room-access'
import { ROOM_MESSAGE_LIMIT } from '@common/pocket-rooms'
import { isRecord } from '@common/type-guards'
import { debug, log } from '../logger'
import { seineClientHeaders } from './client-profile'
import { getSessionGeneration, getToken, onSessionReset, postPocket, throwAuthExpired, TOKEN_INVALID_STATUSES } from './pocket-auth-core'

import { countRoomEvent, countRoomRead, roomTraceEnabled } from './room-stats'

function readGroup(url: string) {
  switch (url) {
    case ROOM_MESSAGE_URLS.member:
    case ROOM_MESSAGE_URLS.all:
      return 'messages'
    case ROOM_INFO_URL:
      return 'info'
    case ROOM_LAST_MESSAGE_URL:
      return 'previews'
    case ROOM_ESSENCE_MESSAGE_URL:
      return 'essence'
    case SERVER_JUMP_URL:
      return 'jump'
    default:
      return 'directory'
  }
}

const MAX_RETRY_AFTER_MS = 60 * 60_000

// 同一登录会话内按接口共享限流期限，前台、后台与强制刷新均遵守。写请求不参与。
let readCooldowns = new Map<string, { until: number, failures: number }>()

async function postRoomRead(...args: Parameters<typeof postPocket>) {
  const cooldowns = readCooldowns
  const [url] = args
  const group = readGroup(url)
  const key = group === 'messages' ? group : url
  const previous = cooldowns.get(key)
  const remaining = (previous?.until ?? 0) - Date.now()
  if (remaining > 0) {
    countRoomEvent('cooldownSkips')
    throw rateLimitError(remaining)
  }
  countRoomRead(group)
  try {
    const result = await postPocket<Record<string, unknown>>(...args)
    if (result.status === 429)
      throw Object.assign(new Error('业务限流'), { httpStatus: 429 })
    // 同批较晚成功的请求不能取消另一请求刚建立的冷却。
    if (previous && cooldowns.get(key) === previous)
      cooldowns.delete(key)
    return result
  }
  catch (error) {
    if (!isRoomRateLimited(error))
      throw error
    if (cooldowns === readCooldowns)
      countRoomEvent('rateLimited')
    // 同一批并发请求只增加一档退避，后到的短冷却不能缩短已有期限。
    const now = Date.now()
    const current = cooldowns.get(key)
    const failures = Math.max(current?.failures ?? 0, (previous?.failures ?? 0) + 1)
    const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs
    if (retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_AFTER_MS)
      debug('[pocket-room] Retry-After 超出上限，按 1 小时冷却', group, retryAfterMs)
    const delay = retryAfterMs === undefined
      ? Math.min(300_000, 30_000 * 2 ** (failures - 1))
      : Math.min(MAX_RETRY_AFTER_MS, Math.max(5000, retryAfterMs))
    const until = Math.max(current?.until ?? 0, now + delay)
    cooldowns.set(key, { until, failures })
    throw rateLimitError(until - now)
  }
}

// 渲染层 use-room-load-feedback.ts 依赖「请在 N 秒后重试」解析倒计时，改文案需同步更新正则。
function rateLimitError(retryAfterMs: number): Error {
  return Object.assign(new Error(`请求过于频繁（HTTP 429），请在 ${Math.ceil(retryAfterMs / 1000)} 秒后重试`), { httpStatus: 429, retryAfterMs })
}

/** 频道与 server 详情缓存：渲染层取频道名/图标/资料卡与主进程枚举小房间共用一次 server/detail；5 分钟减少重复请求，失效 / 新频道由 force 纠正 */
const SERVER_CHANNEL_TTL = 5 * 60 * 1000
const serverChannelCache = new Map<string, { detail: PocketServerDetail, at: number }>()
const serverChannelInflight = new Map<string, Promise<PocketServerDetail>>()

/**
 * 关注成员 → serverId 映射（star/server/map/get）：Android 登录后拉一次，替代逐成员 jump 过滤无房间成员。
 * TTL 5 分钟；空对象不缓存（接口异常 / 无映射时回退逐个 jump）。
 */
const STAR_SERVER_MAP_TTL = 5 * 60 * 1000
let starServerMapCache: { map: Record<string, string>, at: number } | null = null
let starServerMapInflight: Promise<Record<string, string>> | null = null
let starServerMapGeneration = 0

/** 清空关注成员映射缓存，并让仍在途的旧映射请求失效（不写回缓存） */
function clearStarServerMapCache(): void {
  starServerMapGeneration++
  starServerMapCache = null
  starServerMapInflight = null
}

/** 关注 / 取关后调用：下一次解析立即重拉映射，避免新关注成员被旧映射挡在外面 */
export function invalidateStarServerMapCache(): void {
  clearStarServerMapCache()
}

/**
 * team server 图标缓存：tab/list 与每个 tab 的 server/list 分开缓存，TTL 30 分钟。
 * 左列按需只查当前房间涉及的 serverId，命中后提前结束；登录态变化由 onSessionReset 清空。
 */
const SERVER_ICON_TTL = 30 * 60 * 1000
const SERVER_TAB_CONCURRENCY = 3
let serverTabsCache: { ids: number[], at: number } | null = null
let serverTabsInflight: Promise<number[]> | null = null
const serverIconsByTab = new Map<number, { icons: Record<string, string>, at: number }>()
const serverIconsTabInflight = new Map<number, Promise<Record<string, string>>>()
/** serverId → serverIcon：server/detail 与 team/server/list 两个来源汇总，供房间页跳过 tab 扫描 */
const serverIconById = new Map<string, { avatar: string, at: number }>()
let serverIconGeneration = 0

/** 清空服务器图标缓存，并让仍在途的旧会话请求失效（不写回缓存） */
function clearServerIconCache(): void {
  serverIconGeneration++
  serverTabsCache = null
  serverTabsInflight = null
  serverIconsByTab.clear()
  serverIconsTabInflight.clear()
  serverIconById.clear()
}

/** 记录单个 server 的图标；空值 / 旧会话回包忽略，避免把一次空回包或串号图标写进缓存 */
function rememberServerIcon(serverId: string, avatar: string, generation = serverIconGeneration): void {
  if (generation !== serverIconGeneration)
    return
  const id = serverId.trim()
  const value = avatar.trim()
  if (id && value)
    serverIconById.set(id, { avatar: value, at: Date.now() })
}

/** server/detail 的 chatServerInfo 也带 serverIcon；与 team/server/list 合并进同一份索引 */
function rememberServerDetailIcon(detail: PocketServerDetail, generation = serverIconGeneration): void {
  rememberServerIcon(detail.serverId, detail.serverIcon || detail.serverDefaultIcon || '', generation)
}

/**
 * room/info 原始回包短缓存 + 在途合并：进房权限、门禁定性、暗号题面、房主反查统一经
 * inspectRoomChannel 走同一份 5s 短缓存（含门禁失败回包），避免重复请求。
 * 写操作（提交暗号通过）、403 重锁与换号会失效缓存；force=true 绕过缓存直读。
 */
const ROOM_INFO_TTL = 5 * 1000
let roomInfoGeneration = 0
const roomInfoCache = new Map<string, { envelope: PocketEnvelope<Record<string, unknown>>, at: number }>()
const roomInfoInflight = new Map<string, Promise<PocketEnvelope<Record<string, unknown>>>>()
/** 单出口监听：每次 room/info 解析完成通知上层（用于同步未读门禁单一真相源） */
type RoomChannelInspectListener = (channelId: string, state: PocketRoomChannelState) => void
let roomChannelInspectListener: RoomChannelInspectListener | null = null

export function setRoomChannelInspectListener(listener: RoomChannelInspectListener | null): void {
  roomChannelInspectListener = listener
}

/** 失效 room/info 短缓存：传 channelId 只清该频道，不传清全部 */
export function invalidateRoomInfoCache(channelId?: string): void {
  if (channelId) {
    roomInfoCache.delete(channelId)
    roomInfoInflight.delete(channelId)
    return
  }
  roomInfoGeneration++
  roomInfoCache.clear()
  roomInfoInflight.clear()
}
/** 同一成员并发 server/jump 合并：房间页批量解析、未读轮询与 IPC 共用一次在途请求 */
const roomChannelInflight = new Map<number, Promise<PocketRoomChannel>>()

// 只接受当前登录周期内普通消息接口确认过的频道。过期后下一页走原接口复核。
const roomAccess = new Map<string, { until: number }>()
const recentPages = new Map<string, Promise<PocketRoomMessages>>()
const pendingPreviews = new Map<string, Promise<PocketRoomLastMessage[]>>()

/** 首订或重连前已经发出的首页不能覆盖交接缺口。原调用仍可完成，新一次补拉单独合并。 */
export function detachPendingRoomPages(serverId: string, channelId: string): void {
  const key = `${serverId}:${channelId}`
  recentPages.delete(`${key}:member`)
  recentPages.delete(`${key}:all`)
}

export function invalidateRoomAccess(serverId: string, channelId: string): void {
  roomAccess.delete(`${serverId}:${channelId}`)
  invalidateRoomInfoCache(channelId)
  detachPendingRoomPages(serverId, channelId)
}

export function hasSessionRoomAccess(serverId: string, channelId: string): boolean {
  return !!roomAccess.get(`${serverId}:${channelId}`)?.until
}

export function hasRecentRoomAccess(serverId: string, channelId: string): boolean {
  return Date.now() < (roomAccess.get(`${serverId}:${channelId}`)?.until ?? 0)
}

/** 只认本次登录的 room/info 正常回包。消息页可读和只读预览都不能证明已通过门禁。 */
export function hasUnlockedRoomGate(serverId: string, channelId: string, userId: number): boolean {
  const envelope = roomInfoCache.get(channelId)?.envelope
  const info = envelope?.content?.channelInfo
  if (!envelope?.success || !isRecord(info))
    return false
  const meta = parseRoomInfoChannelMeta(channelId, info)
  return meta.channelId === channelId && (!meta.serverId || meta.serverId === serverId)
    && meta.ownerId === userId && meta.hasMsgBoard !== false
}

// 换号后缓存必须失效：登出 / 失效时由 core 统一回调（onSessionReset）
onSessionReset(() => {
  readCooldowns = new Map()
  roomAccess.clear()
  recentPages.clear()
  pendingPreviews.clear()
  serverChannelCache.clear()
  serverChannelInflight.clear()
  clearStarServerMapCache()
  invalidateRoomInfoCache()
  roomChannelInflight.clear()
  clearServerIconCache()
})

// ===== 频道解析与归属 =====

/** 消息范围：member = 只看房主发言，all = 全部用户发言 */
export type RoomMessageScope = keyof typeof ROOM_MESSAGE_URLS

export interface PocketRoomChannel {
  serverId: string
  channelId: string
}

/** 单条房间消息：正文 bodys 多为 JSON 字符串，发送者资料在 extInfo.user */
export interface PocketRoomMessage {
  msgIdServer: string
  msgIdClient: string
  msgType: string
  msgTime: number
  bodys: string
  extInfo: string
  /** 发送者 userId（extInfo.user 解出）；主进程未读计数用它剔除官方系统账号，口径需与渲染层一致 */
  userId: string
}

export interface PocketRoomMessages {
  messages: PocketRoomMessage[]
  /** 更早历史的游标（接口返回；0 = 没有更多） */
  nextTime: number
}

async function fetchRoomChannel(userId: number, token: string): Promise<PocketRoomChannel> {
  if (roomTraceEnabled())
    debug('[pocket-auth] 获取频道详情请求：', JSON.stringify({ userId: Number(userId) }))
  const envelope = await postRoomRead(
    SERVER_JUMP_URL,
    { starId: Number(userId), targetType: 1 },
    token,
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取房间频道失败')
  const content = envelope.content || {}
  const channel = {
    serverId: String(content.serverId || '').trim(),
    channelId: String(content.channelId || '').trim(),
  }
  return channel
}

/**
 * 解析成员的房间频道（serverId + channelId）：未登录返回空频道，token 失效抛「登录已过期」。
 * 同一成员的在途请求共用一次 server/jump，失败不缓存，调用方各自处理错误。
 */
export async function getRoomChannel(userId: number): Promise<PocketRoomChannel> {
  const token = getToken()
  if (!token)
    return { serverId: '', channelId: '' }
  const pending = roomChannelInflight.get(userId)
  if (pending)
    return pending
  const task = fetchRoomChannel(userId, token).finally(() => {
    if (roomChannelInflight.get(userId) === task)
      roomChannelInflight.delete(userId)
  })
  roomChannelInflight.set(userId, task)
  return task
}

/** room/info channelInfo + userChatConfig 的通用频道元数据（大/小/官方频道一致） */
export interface PocketRoomChannelMeta {
  channelId: string
  channelName?: string
  serverId?: string
  ownerId?: number
  ownerName?: string
  bgImg?: string
  channelPocketType?: number
  pocketAccessMode?: number
  hasMsgBoard: boolean | null
  functionType?: string
  serverType?: number
  userChatConfigBgImg?: string
  roomBgImg?: string
  bubbleId?: string
}

/**
 * room/info 统一状态契约（可辨识联合）：
 * - ok：频道可进入，携带元数据、发言/送礼权限与是否关闭（hasMsgBoard === false）；
 * - gated：被门禁或业务原因拦截（暗号/鸡腿/贡献/房间关闭中/瞬态业务错），不再靠 Error.cause 传递；
 * - missing：未登录、频道 ID 无效或服务端明确回「频道不存在」。
 */
export type PocketRoomChannelState =
  | { status: 'ok', meta: PocketRoomChannelMeta, permission: PocketRoomPermission, closed: boolean }
  | { status: 'gated', gate: ChannelAccessGate, question: PocketRoomQuestion | null }
  | { status: 'missing', message: string }

/** 统一解析 room/info 的 channelInfo + userChatConfig：房主反查与发言权限共用，大/小/官方频道一致 */
function parseRoomInfoChannelMeta(
  channelId: string,
  channelInfo: Record<string, unknown>,
  content?: Record<string, unknown>,
): PocketRoomChannelMeta {
  const rawId = channelInfo.channelId
  const id = (typeof rawId === 'string' ? rawId.trim() : typeof rawId === 'number' ? String(rawId) : '') || channelId
  const ownerId = Number(channelInfo.ownerId)
  const channelName = readChannelText(channelInfo.channelName)
  const serverId = readChannelText(channelInfo.serverId)
  const ownerName = readChannelText(channelInfo.ownerName)
  const bgImg = readChannelText(channelInfo.bgImg)
  const channelPocketType = readChannelNumber(channelInfo.channelPocketType)
  const pocketAccessMode = readChannelNumber(channelInfo.pocketAccessMode)
  const functionType = readChannelText(channelInfo.functionType)
  const serverType = readChannelNumber(channelInfo.serverType)
  const userChatConfig = content && isRecord(content.userChatConfig) ? content.userChatConfig : {}
  const userChatConfigBgImg = readChannelText(userChatConfig.bgImg)
  const roomSetting = content && isRecord(content.roomSetting) ? content.roomSetting : {}
  const roomBgImg = readChannelText(roomSetting.roomBg)
  const bubbleId = readChannelText(userChatConfig.bubbleId)
  return {
    channelId: id,
    ...(channelName ? { channelName } : {}),
    ...(serverId ? { serverId } : {}),
    ...(Number.isFinite(ownerId) && ownerId > 0 ? { ownerId } : {}),
    ...(ownerName ? { ownerName } : {}),
    ...(bgImg ? { bgImg } : {}),
    ...(channelPocketType !== undefined ? { channelPocketType } : {}),
    ...(pocketAccessMode !== undefined ? { pocketAccessMode } : {}),
    hasMsgBoard: typeof channelInfo.hasMsgBoard === 'number' ? channelInfo.hasMsgBoard > 0 : null,
    ...(functionType ? { functionType } : {}),
    ...(serverType !== undefined ? { serverType } : {}),
    ...(userChatConfigBgImg ? { userChatConfigBgImg } : {}),
    ...(roomBgImg ? { roomBgImg } : {}),
    ...(bubbleId ? { bubbleId } : {}),
  }
}

/** 排查用：打印 room/info 完整回包（请求 channelId + 调用方 + 原始信封），dev 模式生效 */
function debugRoomInfoEnvelope(channelId: string, caller: string, envelope: unknown): void {
  if (roomTraceEnabled())
    debug('[pocket-auth] room/info 完整回包：', JSON.stringify({ channelId: String(channelId), caller, envelope }))
}

/** 仅对已确认的公开大房间允许调用方按需放宽推送复核缓存；小房间、门禁和已关闭频道始终走 5s 短缓存。 */
function isOpenBigRoomEnvelope(channelId: string, envelope: PocketEnvelope<Record<string, unknown>>): boolean {
  if (envelope.success === false || (envelope.status !== undefined && envelope.status !== 200))
    return false
  const content = envelope.content
  if (!isRecord(content) || !isRecord(content.channelInfo))
    return false
  const meta = parseRoomInfoChannelMeta(channelId, content.channelInfo, content)
  return meta.hasMsgBoard === true && meta.pocketAccessMode === 0 && meta.channelPocketType === 0
}

/**
 * room/info 统一出口：5s 短缓存 + 同频道在途合并。token 失效不缓存并上抛；网络异常不缓存。
 * 失败业务回包也缓存（门禁 / 频道不存在等），避免权限、门禁、题面三条链路对同一频道重复探测。
 * bigRoomMaxAgeMs 仅供实时推送复核路径传入，且只对公开大房间成功回包放宽复用时长。
 */
async function postRoomInfo(channelId: string, caller: string, force = false, bigRoomMaxAgeMs?: number): Promise<PocketEnvelope<Record<string, unknown>>> {
  if (!force) {
    const cached = roomInfoCache.get(channelId)
    if (cached) {
      const ttl = bigRoomMaxAgeMs && bigRoomMaxAgeMs > ROOM_INFO_TTL && isOpenBigRoomEnvelope(channelId, cached.envelope)
        ? bigRoomMaxAgeMs
        : ROOM_INFO_TTL
      if (Date.now() - cached.at < ttl)
        return cached.envelope
    }
    const pending = roomInfoInflight.get(channelId)
    if (pending)
      return pending
  }
  else {
    // 强制刷新：旧缓存立即作废，旧的在途请求不得写回；新请求成为在途共享项。
    roomInfoCache.delete(channelId)
  }
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const generation = roomInfoGeneration
  if (roomTraceEnabled())
    debug('[pocket-auth] room/info 请求：', JSON.stringify({ channelId: String(channelId), caller }))
  const task = postRoomRead(
    ROOM_INFO_URL,
    { channelId: String(channelId) },
    token,
    undefined,
    revivePocketId,
  ).then((envelope) => {
    if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
      throwAuthExpired()
    debugRoomInfoEnvelope(channelId, caller, envelope)
    // 失效 / 换号后旧请求不得写回缓存
    if (roomInfoGeneration === generation && roomInfoInflight.get(channelId) === task)
      roomInfoCache.set(channelId, { envelope, at: Date.now() })
    return envelope
  }).finally(() => {
    if (roomInfoInflight.get(channelId) === task)
      roomInfoInflight.delete(channelId)
  })
  roomInfoInflight.set(channelId, task)
  return task
}

/**
 * 房间频道状态统一查询（room/info 单入口）：
 * 权限、门禁、暗号题面、房主归属、房间送礼上下文全部共用本函数与 5s 短缓存。
 * 业务拦截与频道不存在以结构化联合态返回，仅网络异常与 token 失效上抛。
 */
export async function inspectRoomChannel(
  channelId: string,
  options: { force?: boolean, bigRoomMaxAgeMs?: number } = {},
): Promise<PocketRoomChannelState> {
  const token = getToken()
  if (!token || !channelId)
    return { status: 'missing', message: !token ? '未登录口袋48账号' : '频道 ID 无效' }
  const envelope = await postRoomInfo(channelId, 'inspect', options.force === true, options.bigRoomMaxAgeMs)
  // 只有仍是当前缓存回包的请求才允许通知门禁真相源：被 force 刷新/失效作废的旧在途回包
  // 仍可把旧结果返回给原调用方，但不得再改写主进程门禁 / 冷却状态（缓存写入已按同一身份守卫）。
  const isCurrentEnvelope = roomInfoCache.get(channelId)?.envelope === envelope
  let state: PocketRoomChannelState
  if (envelope.success === false || (envelope.status !== undefined && envelope.status !== 200)) {
    const raw = (envelope.message || '').trim()
    if (raw.includes('频道不存在')) {
      state = { status: 'missing', message: raw }
    }
    else {
      const gate = classifyChannelGate(envelope)
      const question = gate.kind === 'question' ? parseQuestionEnvelope(raw) : null
      debug('[pocket-auth] 房间门禁回包：', channelId, gate.status, gate.kind, gate.message.slice(0, 80))
      state = { status: 'gated', gate, question }
    }
  }
  else {
    const content = (envelope.content || {}) as Record<string, unknown>
    const userFunction = (content.userFunction || {}) as Record<string, unknown>
    const channelInfo = (content.channelInfo || {}) as Record<string, unknown>
    const meta = parseRoomInfoChannelMeta(channelId, channelInfo, content)
    const permission: PocketRoomPermission = {
      ...meta,
      // 字段缺失（协议变动）时按可发言处理：宁可让服务端拒绝，也不要误判成禁言把人锁在外面
      sendText: typeof userFunction.sendText === 'boolean' ? userFunction.sendText : true,
      // 送礼涉及扣费，口径相反：协议缺字段时按不可送处理，只有明确的 true 才展示入口。
      sendGift: userFunction.sendGift === true,
      cdTime: Number(userFunction.cdTime) || 0,
      roomRole: String(content.roomRole ?? '0'),
      followFlag: content.followFlag === true,
    }
    state = { status: 'ok', meta, permission, closed: meta.hasMsgBoard === false }
  }
  if (isCurrentEnvelope)
    roomChannelInspectListener?.(channelId, state)
  return state
}

// ===== 关注成员 server 映射 =====

/**
 * 解析 star/server/map/get 回包：content.userServerMap 为 userId → serverId 的字符串映射。
 * 只保留非空 key/value；值兼容数字（服务端有时按数字返回 serverId）。
 */
export function parseStarServerMap(content: unknown): Record<string, string> {
  if (!isRecord(content) || !isRecord(content.userServerMap))
    return {}
  const map: Record<string, string> = {}
  for (const [rawUserId, rawServerId] of Object.entries(content.userServerMap)) {
    const userId = rawUserId.trim()
    if (!userId)
      continue
    const serverId = typeof rawServerId === 'string' || typeof rawServerId === 'number'
      ? String(rawServerId).trim()
      : ''
    if (serverId)
      map[userId] = serverId
  }
  return map
}

async function fetchStarServerMap(token: string): Promise<Record<string, string>> {
  const envelope = await postRoomRead(TEAM_STAR_SERVER_MAP_URL, {}, token)
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取关注成员房间映射失败')
  return parseStarServerMap(envelope.content)
}

/** 拉取关注成员 userId → serverId 映射（带缓存与并发合并）；未登录返回空对象 */
export async function getStarServerMap(): Promise<Record<string, string>> {
  const token = getToken()
  if (!token)
    return {}
  if (starServerMapCache && Date.now() - starServerMapCache.at < STAR_SERVER_MAP_TTL)
    return starServerMapCache.map
  if (starServerMapInflight)
    return starServerMapInflight
  const generation = starServerMapGeneration
  const task = fetchStarServerMap(token).then((map) => {
    // 空映射可能是接口异常或账号暂无关注，不缓存，下次回退逐个解析
    if (generation === starServerMapGeneration && Object.keys(map).length)
      starServerMapCache = { map, at: Date.now() }
    return map
  }).finally(() => {
    if (starServerMapInflight === task)
      starServerMapInflight = null
  })
  starServerMapInflight = task
  return task
}

// ===== 房间服务器图标 =====

/** 房间左列头像：Android 取 server/list 的 serverIcon（QChat server 图标），不是成员资料头像 */
export interface PocketRoomServerIcon {
  serverId: string
  avatar: string
}

/** 解析 team/server/list 回包：优先 serverIcon，缺失时退 serverDefaultIcon；只保留非空 serverId */
export function parseServerIcons(content: unknown): Record<string, string> {
  if (!isRecord(content))
    return {}
  const rawList = Array.isArray(content.serverApiList)
    ? content.serverApiList
    : Array.isArray(content.userTeamServerList) ? content.userTeamServerList : []
  const icons: Record<string, string> = {}
  for (const item of rawList) {
    if (!isRecord(item))
      continue
    const serverId = String(item.serverId ?? '').trim()
    if (!serverId)
      continue
    const icon = [item.serverIcon, item.serverDefaultIcon]
      .find(value => typeof value === 'string' && value.trim())
    if (typeof icon === 'string')
      icons[serverId] = icon.trim()
  }
  return icons
}

/** 解析 team/tab/list 回包：只取合法的 tabId 并去重 */
export function parseServerTabIds(content: unknown): number[] {
  if (!isRecord(content) || !Array.isArray(content.serverTabList))
    return []
  const ids: number[] = []
  const seen = new Set<number>()
  for (const item of content.serverTabList) {
    if (!isRecord(item))
      continue
    const tabId = Number(item.tabId)
    if (!Number.isInteger(tabId) || tabId <= 0 || seen.has(tabId))
      continue
    seen.add(tabId)
    ids.push(tabId)
  }
  return ids
}

async function fetchServerTabIds(token: string): Promise<number[]> {
  const envelope = await postRoomRead(TEAM_TAB_LIST_URL, {}, token)
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取服务端分区失败')
  return parseServerTabIds(envelope.content)
}

async function getServerTabIds(token: string): Promise<number[]> {
  if (serverTabsCache && Date.now() - serverTabsCache.at < SERVER_ICON_TTL)
    return serverTabsCache.ids
  if (serverTabsInflight)
    return serverTabsInflight
  const generation = serverIconGeneration
  const task = fetchServerTabIds(token).then((ids) => {
    if (generation === serverIconGeneration)
      serverTabsCache = { ids, at: Date.now() }
    return ids
  }).finally(() => {
    if (serverTabsInflight === task)
      serverTabsInflight = null
  })
  serverTabsInflight = task
  return task
}

async function fetchServerTabIcons(token: string, tabId: number): Promise<Record<string, string>> {
  const envelope = await postRoomRead(TEAM_SERVER_LIST_URL, { tabId }, token)
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取服务端列表失败')
  return parseServerIcons(envelope.content)
}

async function getServerTabIcons(token: string, tabId: number): Promise<Record<string, string>> {
  const cached = serverIconsByTab.get(tabId)
  if (cached && Date.now() - cached.at < SERVER_ICON_TTL)
    return cached.icons
  const pending = serverIconsTabInflight.get(tabId)
  if (pending)
    return pending
  const generation = serverIconGeneration
  const task = fetchServerTabIcons(token, tabId).then((icons) => {
    if (generation === serverIconGeneration)
      serverIconsByTab.set(tabId, { icons, at: Date.now() })
    return icons
  }).finally(() => {
    if (serverIconsTabInflight.get(tabId) === task)
      serverIconsTabInflight.delete(tabId)
  })
  serverIconsTabInflight.set(tabId, task)
  return task
}

/**
 * 拉取指定房间的服务器图标（serverId → serverIcon）。先用 server/detail 回填的图标直接命中，
 * 其余才查 tab 下 server 列表；找到即提前结束。单分区失败只记日志，登录过期上抛。
 * 未登录 / 无 serverId 返回空数组。
 */
export async function getRoomServerIcons(serverIds: string[]): Promise<PocketRoomServerIcon[]> {
  const token = getToken()
  if (!token)
    return []
  const targets = [...new Set(serverIds.map(id => id.trim()).filter(Boolean))]
  if (!targets.length)
    return []
  const wanted = new Set(targets)
  const found = new Map<string, string>()
  const generation = serverIconGeneration
  const now = Date.now()
  for (const serverId of targets) {
    const cached = serverIconById.get(serverId)
    if (cached && now - cached.at < SERVER_ICON_TTL) {
      found.set(serverId, cached.avatar)
      wanted.delete(serverId)
    }
  }
  if (!wanted.size)
    return [...found].map(([serverId, avatar]) => ({ serverId, avatar }))
  const tabIds = await getServerTabIds(token)
  for (let i = 0; i < tabIds.length && wanted.size > 0; i += SERVER_TAB_CONCURRENCY) {
    const batch = tabIds.slice(i, i + SERVER_TAB_CONCURRENCY)
    const pages = await Promise.all(batch.map(async (tabId): Promise<Record<string, string> | null> => {
      try {
        return await getServerTabIcons(token, tabId)
      }
      catch (error) {
        if (error instanceof Error && error.message.includes('登录已过期'))
          throw error
        log('[pocket-auth] 拉取 team server 列表失败', tabId, error instanceof Error ? error.message : String(error))
        return null
      }
    }))
    for (const icons of pages) {
      if (!icons)
        continue
      for (const serverId of wanted) {
        const avatar = icons[serverId]
        if (avatar) {
          found.set(serverId, avatar)
          rememberServerIcon(serverId, avatar, generation)
          wanted.delete(serverId)
        }
      }
    }
  }
  return [...found].map(([serverId, avatar]) => ({ serverId, avatar }))
}

// ===== 发言权限 =====

/**
 * 房间发言权限（room/info 回包里的 `userFunction`，与反查归属同一个端点）。
 *
 * 实测（2026-10，账号「海市」对照 7 个房间）：「增锅的房间🍳」1311973 房主开了**房间级禁言**
 * （`sendText/sendGif/sendEmoticon/sendForward` 全 false、`cdTime = 30`），同账号在其余房间
 * `sendText = true`、`cdTime = 10`；即它表达「这个房间当前让不让我说话」，不是账号被封。
 * - 判据只取 `sendText`：等级、身份组、个人禁言都被服务端合并进这个布尔值；`inTeamServer` 与
 *   `roomRole` 在两类房间取值相同，不能当判据。
 * - `cdTime` 是**房间级**冷却（秒），与渲染层 `SEND_COOLDOWN_MS`（点击防抖）无关。
 * - **房间关闭看 `channelInfo.hasMsgBoard`**（2026-11 实测「刘增艳」）：关闭后 jump 不退空，而是
 *   退到该 server 的直播频道（`channelName=直播`、`functionType=USER_LIVE`、`hasMsgBoard=0`），
 *   消息恒空页；`userFunction` 与 `channelStatus` 都判不出来。
 */
export interface PocketRoomPermission extends PocketRoomChannelMeta {
  /** 能否发文字；false = 该房间禁止发言（房间级全员禁言或个人禁言） */
  sendText: boolean
  /**
   * 能否在当前房间送礼（`userFunction.sendGift`）：只认明确的 true；
   * 字段缺失 / 非布尔 / 请求失败都不能当作可送礼。与能否发言、是否关注、是否实名无关。
   */
  sendGift?: boolean
  /** 房间级发言冷却（秒）；0 = 服务端未给该字段 */
  cdTime: number
  /** 房间身份："0" = 普通成员（房主/管理另有取值） */
  roomRole: string
  /** 字段含义未确认：实测已关注成员的回包也可能为 false，勿用于关注/权限判断 */
  followFlag: boolean
}

// ===== 频道名 =====

/** 桌面提醒沿用房间页的名称优先级，只读现有缓存，不额外请求频道资料。 */
export function cachedRoomChannelName(serverId: string, channelId: string): string {
  const channel = serverChannelCache.get(serverId)?.detail.channels.find(item => item.channelId === channelId)
  if (channel?.channelName)
    return channel.channelName
  const info = roomInfoCache.get(channelId)?.envelope.content?.channelInfo
  if (!isRecord(info))
    return ''
  const meta = parseRoomInfoChannelMeta(channelId, info)
  if (meta.channelId !== channelId || (meta.serverId && meta.serverId !== serverId))
    return ''
  return meta.channelName || ''
}

/** team server 资料（seine server/detail 的 chatServerInfo；仅保留 UI 用到的字段） */
export interface PocketServerDetail {
  serverId: string
  serverName?: string
  serverIcon?: string
  serverDefaultIcon?: string
  serverBgWallImg?: string
  serverOwner?: string
  serverOwnerName?: string
  /** 成员数（chatServerInfo.fansNum） */
  fansNum?: string
  /** 守护数（chatServerInfo.guardNum） */
  guardNum?: string
  guardIcon?: string
  guardName?: string
  /** 当前登录用户对该 server 的关注天数（visitorInfo.visitorFollowDays） */
  visitorFollowDays?: string
  /** 当前登录用户的连续守护天数（visitorInfo.visitorCardMonthDays） */
  visitorCardMonthDays?: string
  channels: PocketServerChannel[]
}

/** 频道自定义信息（seine 频道详情的 channelCustom）：图标 / 类型 / 功能类型等元数据 */
export interface PocketServerChannelCustom {
  channelPocketType?: string
  channelFunctionType?: string
  channelIcon?: string
  channelStatus?: string
  jumpPath?: string
  minaId?: string
  openType?: string
}

/** 频道（seine 频道详情）：channelId + 服务端频道名，以及可用于过滤探测的元数据 */
export interface PocketServerChannel {
  channelId: string
  channelName: string
  /** 0 = 系统频道，1 = 自定义频道（Seine GroupChannel.type）；缺失 = 回包没给 */
  type?: number
  /** 频道图标（seine GroupChannel.icon） */
  icon?: string
  /** 频道自定义元数据（类型 / 功能 / 图标） */
  channelCustom?: PocketServerChannelCustom
  /**
   * 频道房主 userId。Seine 的 GroupChannel 实体没有这个字段（本机 APK 校验），
   * 仅当回包额外带出时才有值；缺失 = 不能据此判断归属，继续走原有兜底。
   */
  ownerId?: number
}

function readChannelText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const text = value.trim()
    return text || undefined
  }
  if (typeof value === 'number' && Number.isFinite(value))
    return String(value)
  return undefined
}

/** 频道数字字段只认明确的数字 / 数字字符串；null / 空串不能变成 0（否则会被误判成系统频道） */
export function readChannelNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value))
    return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const number = Number(value.trim())
    return Number.isFinite(number) ? number : undefined
  }
  return undefined
}

function parseChannelCustom(raw: unknown): PocketServerChannelCustom | undefined {
  if (!isRecord(raw))
    return undefined
  const custom: PocketServerChannelCustom = {
    channelPocketType: readChannelText(raw.channelPocketType),
    channelFunctionType: readChannelText(raw.channelFunctionType),
    channelIcon: readChannelText(raw.channelIcon),
    channelStatus: readChannelText(raw.channelStatus),
    jumpPath: readChannelText(raw.jumpPath),
    minaId: readChannelText(raw.minaId),
    openType: readChannelText(raw.openType),
  }
  return Object.values(custom).some(value => value !== undefined) ? custom : undefined
}

function parseVisitorInfo(raw: unknown): Pick<PocketServerDetail, 'visitorFollowDays' | 'visitorCardMonthDays'> {
  if (!isRecord(raw))
    return {}
  const followDays = readChannelText(raw.visitorFollowDays)
  const cardMonthDays = readChannelText(raw.visitorCardMonthDays)
  return {
    ...(followDays !== undefined ? { visitorFollowDays: followDays } : {}),
    ...(cardMonthDays !== undefined ? { visitorCardMonthDays: cardMonthDays } : {}),
  }
}

function parseServerInfo(serverId: string, raw: unknown): Omit<PocketServerDetail, 'channels'> {
  const info = isRecord(raw) ? raw : {}
  const serverName = readChannelText(info.serverName)
  const serverIcon = readChannelText(info.serverIcon)
  const serverDefaultIcon = readChannelText(info.serverDefaultIcon)
  const serverBgWallImg = readChannelText(info.serverBgWallImg)
  const serverOwner = readChannelText(info.serverOwner)
  const serverOwnerName = readChannelText(info.serverOwnerName)
  const fansNum = readChannelText(info.fansNum)
  const guardNum = readChannelText(info.guardNum)
  const guardIcon = readChannelText(info.guardIcon)
  const guardName = readChannelText(info.guardName)
  return {
    serverId: readChannelText(info.serverId) || String(serverId),
    ...(serverName ? { serverName } : {}),
    ...(serverIcon ? { serverIcon } : {}),
    ...(serverDefaultIcon ? { serverDefaultIcon } : {}),
    ...(serverBgWallImg ? { serverBgWallImg } : {}),
    ...(serverOwner ? { serverOwner } : {}),
    ...(serverOwnerName ? { serverOwnerName } : {}),
    ...(fansNum ? { fansNum } : {}),
    ...(guardNum ? { guardNum } : {}),
    ...(guardIcon ? { guardIcon } : {}),
    ...(guardName ? { guardName } : {}),
  }
}

/**
 * 拉取 team server 资料与全部频道（channelName / channelIcon / 类型元数据 / server 图标与背景）。
 * 渲染层频道页签与频道资料卡、主进程小房间枚举共用同一份 5 分钟缓存与在途请求。
 * 字段结构无官方文档，失败 / 缺字段由调用方静默回退。
 */
export async function getServerDetail(serverId: string, force = false): Promise<PocketServerDetail> {
  const token = getToken()
  if (!token || !serverId)
    return { serverId, channels: [] }
  const generation = serverIconGeneration
  const cached = serverChannelCache.get(serverId)
  if (!force && cached && Date.now() - cached.at < SERVER_CHANNEL_TTL) {
    rememberServerDetailIcon(cached.detail, generation)
    return cached.detail
  }
  const pending = !force ? serverChannelInflight.get(serverId) : undefined
  if (pending)
    return pending
  const task = fetchServerDetail(serverId).then((detail) => {
    if (generation === serverIconGeneration)
      serverChannelCache.set(serverId, { detail, at: Date.now() })
    rememberServerDetailIcon(detail, generation)
    return detail
  })
  const guarded = task.finally(() => {
    if (serverChannelInflight.get(serverId) === guarded)
      serverChannelInflight.delete(serverId)
  })
  serverChannelInflight.set(serverId, guarded)
  return guarded
}

async function fetchServerDetail(serverId: string): Promise<PocketServerDetail> {
  const token = getToken()
  if (!token || !serverId)
    return { serverId, channels: [] }
  if (roomTraceEnabled())
    debug('[pocket-auth] 拉取频道列表请求：', JSON.stringify({ serverId: String(serverId) }))
  const envelope = await postRoomRead(
    SEINE_SERVER_DETAIL_URL,
    { serverId: toApiId(serverId) },
    token,
    seineClientHeaders(),
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取频道列表失败')
  const content = (envelope.content || {}) as Record<string, unknown>
  const list = Array.isArray(content.channelInfoList) ? content.channelInfoList : []
  const channels = list
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => {
      const channelId = String(item.channelId ?? '').trim()
      const channelName = String(item.channelName ?? '').trim()
      const channelType = readChannelNumber(item.type)
      const ownerId = Number(item.ownerId)
      const icon = readChannelText(item.icon)
      const channelCustom = parseChannelCustom(item.channelCustom)
      const channel: PocketServerChannel = {
        channelId,
        channelName,
        ...(channelType !== undefined ? { type: channelType } : {}),
        ...(Number.isFinite(ownerId) && ownerId > 0 ? { ownerId } : {}),
        ...(icon ? { icon } : {}),
        ...(channelCustom ? { channelCustom } : {}),
      }
      return channel
    })
    .filter(item => item.channelId)
  const detail: PocketServerDetail = {
    ...parseServerInfo(serverId, content.chatServerInfo),
    ...parseVisitorInfo(content.visitorInfo),
    channels,
  }
  // 排查用：字段结构未公开，回包里的频道名列表直接打印对照（verbose）
  if (roomTraceEnabled())
    debug('[pocket-auth] 获取频道列表回包：', JSON.stringify(detail))
  return detail
}

/** 兼容旧调用方：只取 server 下的频道列表（与 getServerDetail 共用缓存） */
export async function getServerChannels(serverId: string, force = false): Promise<PocketServerChannel[]> {
  const detail = await getServerDetail(serverId, force)
  return detail.channels
}

// ===== 小房间门禁 =====

/**
 * 小房间门禁类型（room/info 拦下的业务原因）：`question` 暗号题（2001，可本地作答）、
 * `chicken-leg` 赠送门槛（纯文本，不可作答）、`contribution` 贡献 / 守护门槛（2002 / 2003，界面不必区分）。
 */
export type ChannelAccessGateKind = 'question' | 'chicken-leg' | 'contribution' | 'unknown'

/** 一道门禁的定性结果；`message` 是服务端原文，供界面如实转述 */
export interface ChannelAccessGate {
  kind: ChannelAccessGateKind
  /** 服务端业务码（`status`）；回包没给时 undefined */
  status?: number
  /** 服务端原文（已 trim）；`question` 类型为空串 */
  message: string
}

/** 赠送门槛的原文特征：文案由 App 侧定义、可能改写，按关键字兜底 */
const CHICKEN_LEG_HINTS = ['鸡腿'] as const

/**
 * 把 room/info 的失败回包定性成门禁：暗号信封 → 鸡腿文案 → 业务码 → unknown。
 * 文案必须先于码值：2002 不是贡献专属，鸡腿门槛也回 2002，先按码判会把赠送门槛误报成贡献；
 * 码值分不出贡献与守护，同归 `contribution`。
 */
export function classifyChannelGate(envelope: { status?: number, message?: string }): ChannelAccessGate {
  const raw = (envelope.message || '').trim()
  const status = envelope.status
  if (parseQuestionEnvelope(raw))
    return { kind: 'question', status, message: '' }
  if (CHICKEN_LEG_HINTS.some(hint => raw.includes(hint)))
    return { kind: 'chicken-leg', status, message: raw }
  if (status === 2002 || status === 2003)
    return { kind: 'contribution', status, message: raw }
  return { kind: 'unknown', status, message: raw }
}

// ===== 小房间暗号 =====

/** 小房间（暗号频道）的暗号问题：room/info 被暗号拦下时回包 message 内嵌 JSON 信封 */
export interface PocketRoomQuestion {
  questionId: string
  question: string
}

/** 解析 room/info 拦截信封：message 是内嵌 JSON（含 questionId / question） */
function parseQuestionEnvelope(message: string): PocketRoomQuestion | null {
  const trimmed = message.trim()
  if (!trimmed.startsWith('{'))
    return null
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const questionId = String(parsed.questionId ?? '').trim()
    if (!questionId)
      return null
    return { questionId, question: String(parsed.question ?? '').trim() }
  }
  catch {
    return null
  }
}

/** 暗号提交结果（结构对齐 ipc-contract 的 PocketRoomAnswerResult） */
export interface PocketRoomAnswerResult {
  ok: boolean
  /** ok 时：通过来源（只可能是服务端校验） */
  via?: 'server'
  /** !ok 时：wrong = 服务端明确判错（含未取到题面），unverified = 校验接口不可达 */
  reason?: 'wrong' | 'unverified'
  message?: string
}

/**
 * questionId 服务端声明为 long：纯数字串转数字，其余原样透传——
 * 宁可让服务端报参数错误，也不在本地编造。
 */
function toQuestionId(raw: string): number | string {
  const trimmed = raw.trim()
  return /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed
}

/**
 * 提交小房间暗号：只有校验通过才算解锁；失败一律不放行。
 *
 * 校验端点（2026-10-15 真机验证，改动前请先读）：
 * - `im/api/v1/team/channel/question/answer/verify`，body `{ answer, questionId }`：真题配错答 →
 *   `{status:500, success:false, message:'回答错误'}`；不存在的 questionId（999999 / 0）或缺失 →
 *   `message:'问题不存在'`，判错有明确结论。
 * - `room/info` 给出的 questionId 与该校验端点同一空间（986 / 596 均判「回答错误」），故题面取自
 *   room/info、校验走本端点即可。传数字或数字串都能收（Jackson 转换）。
 * - 官方进房动作是 `seine/server/channel/change`，2001 需答题（同族 2002 需贡献、2003 需守护）；
 *   本应用只读消息、不执行进房动作。
 *
 * 接口不可达 / 断网时返回 unverified，**不冒充「回答错误」**。
 *
 * 2026-12-04 移除本地万能暗号直通：服务端已对 `team/message/list/{homeowner,all}` 按频道鉴权
 * （未授权一律 403「暂无权限访问该频道」），本地放行只会让用户紧接着撞上服务端报错。
 * 该暗号本身也不是服务端凭据——verify 判「回答错误」，room/info 仍停在 2001。
 */
export async function checkRoomAnswer(
  channelId: string,
  questionId: string,
  answer: string,
): Promise<PocketRoomAnswerResult> {
  const trimmed = answer.trim()
  if (!trimmed)
    return { ok: false, reason: 'wrong', message: '请输入暗号' }
  if (!questionId.trim())
    return { ok: false, reason: 'wrong', message: '未取到暗号问题，请稍后重试' }
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  try {
    const envelope = await postPocket<Record<string, unknown>>(
      ROOM_ANSWER_VERIFY_URL,
      { answer: trimmed, questionId: toQuestionId(questionId) },
      token,
    )
    if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
      throwAuthExpired()
    if (envelope.success) {
      // 暗号刚通过：作废 room/info 短缓存，下一次权限 / 门禁查询拿到解锁后的回包
      invalidateRoomInfoCache(channelId)
      return { ok: true, via: 'server' }
    }
    debug('[pocket-auth] 暗号校验未通过', envelope.status)
    return { ok: false, reason: 'wrong', message: envelope.message || '回答错误' }
  }
  catch (error) {
    if (error instanceof Error && error.message.includes('登录已过期'))
      throw error
    debug('[pocket-auth] 暗号校验请求失败：', channelId, error)
    return { ok: false, reason: 'unverified', message: '暗号校验接口不可用，请稍后重试' }
  }
}

// ===== 消息流 =====

/**
 * 从 extInfo 里解出发送者 userId：归一层（renderer/utils/pocket-room-message.ts）走同一条路径，
 * 主进程未读计数按它剔除官方系统账号，两边口径必须一致。
 */
function senderUserId(rawExtInfo: unknown): string {
  let ext: Record<string, unknown> = {}
  if (typeof rawExtInfo === 'string') {
    try {
      ext = JSON.parse(rawExtInfo) as Record<string, unknown>
    }
    catch {
      // extInfo 不是 JSON（纯文本占位）：当作没有发送者资料
      ext = {}
    }
  }
  else if (rawExtInfo && typeof rawExtInfo === 'object') {
    ext = rawExtInfo as Record<string, unknown>
  }
  const user = (ext.user && typeof ext.user === 'object' ? ext.user : {}) as Record<string, unknown>
  const id = user.userId ?? user.id
  return id === undefined || id === null ? '' : String(id)
}

/**
 * 接口消息数组 → 归一前的原始消息（保留 bodys / extInfo 原文）。普通消息与精华消息同构，
 * 两处共用：字段名与兜底顺序只需改这一处。
 */
function toRoomMessages(list: unknown): PocketRoomMessage[] {
  return (Array.isArray(list) ? list : [])
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => {
      const extInfo = typeof item.extInfo === 'string' ? item.extInfo : JSON.stringify(item.extInfo ?? {})
      return {
        msgIdServer: toMessageId(item.msgIdServer),
        msgIdClient: toMessageId(item.msgIdClient),
        msgType: String(item.msgType ?? ''),
        msgTime: Number(item.msgTime) || 0,
        bodys: typeof item.bodys === 'string' ? item.bodys : JSON.stringify(item.bodys ?? ''),
        extInfo,
        userId: senderUserId(extInfo) || String(item.senderUserId ?? item.senderId ?? ''),
      }
    })
}

/** 房间消息接口失败：403「暂无权限访问该频道」挂结构化 code，渲染层据此重锁而不是按普通错误重试 */
function roomMessageError(message: string | undefined, status: number | undefined, fallback: string): Error {
  const error = new Error(message || fallback) as Error & { code?: string, status?: number }
  if (status === 403 || isRoomAccessDeniedMessage(message)) {
    if (!isRoomAccessDeniedMessage(message))
      error.message = '暂无权限访问该频道'
    error.code = ROOM_ACCESS_DENIED_CODE
    error.status = 403
  }
  return error
}

/**
 * 拉取房间频道消息（按 msgTime 倒序，最新在前；nextTime 为更早历史的游标）。
 * nextTime 传 0 拉最近一页——轮询新消息同样传 0，由调用方按 msgTime 增量过滤。
 */
export function getRoomMessages(channelId: string, serverId: string, nextTime = 0, scope: RoomMessageScope = 'member'): Promise<PocketRoomMessages> {
  const key = `${serverId}:${channelId}`
  const pageKey = `${key}:${scope}`
  const pending = !nextTime && recentPages.get(pageKey)
  if (pending)
    return pending
  // 频道各自持有一个凭据对象，拒绝访问 / 换号即摘除，在途旧回包不能重新授权。
  const generation = getSessionGeneration()
  const access = roomAccess.get(key) ?? { until: 0 }
  roomAccess.set(key, access)
  const page = fetchRoomMessages(channelId, serverId, nextTime, scope).then((result) => {
    if (roomAccess.get(key) !== access)
      throw new RoomAccessChangedError()
    access.until = Date.now() + 5 * 60_000
    return result
  }, (error) => {
    if (generation !== getSessionGeneration())
      throw error
    if (roomAccess.get(key) !== access)
      throw new RoomAccessChangedError()
    const failure = error?.httpStatus === 403 ? roomMessageError('暂无权限访问该频道', 403, '获取房间消息失败') : error
    if (failure?.status === 403)
      invalidateRoomAccess(serverId, channelId)
    throw failure
  }).finally(() => {
    if (recentPages.get(pageKey) === page)
      recentPages.delete(pageKey)
  })
  if (!nextTime)
    recentPages.set(pageKey, page)
  return page
}

async function fetchRoomMessages(
  channelId: string,
  serverId: string,
  nextTime = 0,
  scope: RoomMessageScope = 'member',
): Promise<PocketRoomMessages> {
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const request = {
    channelId: toApiId(channelId),
    serverId: toApiId(serverId),
    nextTime: Number(nextTime) || 0,
    limit: ROOM_MESSAGE_LIMIT,
  }
  // debug('[pocket-auth] 获取频道消息请求：', JSON.stringify({ ...request, scope }))
  const envelope = await postRoomRead(
    ROOM_MESSAGE_URLS[scope],
    request,
    token,
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw roomMessageError(envelope.message, envelope.status, '获取房间消息失败')
  const content = (envelope.content || {}) as Record<string, unknown>
  const list = content.message ?? content.messageList
  const messages = toRoomMessages(list)
  const result = { messages, nextTime: Number(content.nextTime) || 0 }
  return result
}

/**
 * 拉取房间精华消息：回包 `content.essenceMessageList` 与普通消息同构，映射与归一化全部复用；
 * nextTime 同为分页游标（0 = 没有更多）。精华是房主 / 管理员挑选的**房间级**内容，与「只看房主 / 全部」无关。
 */
export async function getRoomEssenceMessages(
  channelId: string,
  serverId: string,
  nextTime = 0,
): Promise<PocketRoomMessages> {
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const request = {
    channelId: toApiId(channelId),
    serverId: toApiId(serverId),
    nextTime: Number(nextTime) || 0,
    limit: ROOM_MESSAGE_LIMIT,
  }
  if (roomTraceEnabled())
    debug('[pocket-auth] 获取房间精华消息请求：', JSON.stringify(request))
  const envelope = await postRoomRead(
    ROOM_ESSENCE_MESSAGE_URL,
    request,
    token,
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw roomMessageError(envelope.message, envelope.status, '获取精华消息失败')
  const content = (envelope.content || {}) as Record<string, unknown>
  // `essenceMessageList` 是已确认的字段名，message / messageList 防服务端换壳
  const list = content.essenceMessageList ?? content.message ?? content.messageList
  return { messages: toRoomMessages(list), nextTime: Number(content.nextTime) || 0 }
}

/** 频道最后一条消息（左侧房间列表预览；msgContent 与房间消息 bodys 同构） */
export interface PocketRoomLastMessage {
  channelId: string
  /** 所属 server（回包自带，归属未知频道时可直接入库，不必再跳转解析） */
  serverId: string
  /** 房间所属成员名（starName，是「最后发言人」不是房主） */
  starName: string
  /** 最后一条消息的正文（JSON 字符串或纯文本） */
  msgContent: string
  /**
   * 消息身份键（msgidClient 优先，msgid 系列兜底，最后退到 msgTime:msgContent）。
   * ⚠️ 该接口实测只回 4 个字段，msgidClient 系列与 msgTime 都拿不到，键实际恒退到 `0:正文`，
   * 同一频道连发两条相同文本会漏判一次（接口信息上限）。未读检测只用它判断「是否来了新消息」。
   */
  msgKey: string
  msgTime: number
  /**
   * 服务端记录的该频道真实未读数（官方客户端角标同源）。
   * ⚠️ 实测恒为 null：要服务端回完整档，而 15 组 A/B 探测（pa 三态 × 平台特征头 × 真实 profile）
   * 全部只回 4 个字段。保留解析只为排查；未读计数改走消息列表逐条数，见 pocket-unread.ts。
   */
  unreadCount: number | null
}

/**
 * 批量拉取各 server 下频道的最后一条消息（一次请求覆盖整个关注列表）；
 * 失败抛错，调用方静默降级（无预览）。
 */
export async function getRoomLastMessages(serverIds: string[], fresh = false): Promise<PocketRoomLastMessage[]> {
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const ids = [...new Set(serverIds
    .map(id => Number(id))
    .filter(id => Number.isFinite(id) && id > 0))]
  if (!ids.length)
    return []
  // 房间列表首屏和后台初始化可能按不同顺序查询相同的一组 server。仅合并在途请求。
  const key = [...ids].sort((a, b) => a - b).join(',')
  const pending = !fresh && pendingPreviews.get(key)
  if (pending)
    return pending
  const task = fetchRoomLastMessages(ids, token).finally(() => {
    if (pendingPreviews.get(key) === task)
      pendingPreviews.delete(key)
  })
  pendingPreviews.set(key, task)
  return task
}

async function fetchRoomLastMessages(ids: number[], token: string): Promise<PocketRoomLastMessage[]> {
  if (roomTraceEnabled())
    debug('[pocket-auth] 获取频道预览列表请求：', JSON.stringify({ serverIds: ids }))
  const envelope = await postRoomRead(
    ROOM_LAST_MESSAGE_URL,
    { serverIdList: ids },
    token,
  )
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '获取房间最新消息失败')
  const content = (envelope.content || {}) as Record<string, unknown>
  const list = content.lastMsgList ?? content.messageList ?? content.list
  const items = (Array.isArray(list) ? list : []).filter(
    (item): item is Record<string, unknown> => !!item && typeof item === 'object',
  )

  const result = items.map((item) => {
    const msgTime = Number(item.msgTime) || 0
    const msgContent = typeof item.msgContent === 'string'
      ? item.msgContent
      : JSON.stringify(item.msgContent ?? '')
    return {
      channelId: String(item.channelId ?? '').trim(),
      serverId: String(item.serverId ?? '').trim(),
      starName: String(item.starName ?? '').trim(),
      msgContent,
      msgKey: toMessageId(item.msgidClient)
        || toMessageId(item.msgIdClient)
        || toMessageId(item.msgIdServer)
        || toMessageId(item.msgId)
        || toMessageId(item.messageId)
        || `${msgTime}:${msgContent}`,
      msgTime,
      // 只认字段真实存在的情况：该接口不回该字段，0 与「未读 0 条」必须可区分
      unreadCount: typeof item.unreadCount === 'number' && Number.isFinite(item.unreadCount)
        ? item.unreadCount
        : null,
    }
  })
  if (roomTraceEnabled()) {
    const channels = result.map(({ channelId, serverId, unreadCount, msgTime }) => ({ channelId, serverId, unreadCount, msgTime }))
    debug('[pocket-auth] 获取频道预览列表回包：', JSON.stringify({ count: result.length, channels }))
  }
  return result
}
