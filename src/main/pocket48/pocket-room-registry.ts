/**
 * 房间频道拓扑注册表（从 pocket-unread.ts 拆出）：
 * 负责大房间频道批量解析与取关清理、未归属频道自愈、小房间枚举发现、
 * 关闭历史频道追踪以及门禁单一真相源同步。
 *
 * 口袋接口统一从 `./pocket-auth`（barrel）导入，确保单测 mock 生效。
 */
import type { PocketRoomChannel } from '@preload/ipc-contract'
import type { PocketRoomLastMessage, PocketServerChannel } from './pocket-auth'
import type { ChannelAccessGate, ChannelAccessGateKind } from './pocket-room-api'
import type { StoredChannel } from './pocket-unread-store'
import { mapWithConcurrency } from '@common/concurrency'
import { isRoomAccessDeniedError, isTemporaryRoomFailure } from '@common/pocket-room-access'
import { Database } from '../database'
import { debug, log } from '../logger'
import {
  getRoomChannel,
  getServerChannels,
  getStarServerMap,
  getToken,
  inspectRoomChannel,
  readChannelNumber,
} from './pocket-auth'
import {
  accessDeniedUntil,
  aggregate,
  clearChannelRuntimeState,
  closedChannels,
  getAccountRevision,
  getLatestPreviews,
  ownerCheckQueue,
  ownerRetry,
  persist,
  publish,
  refreshStoredAlerts,
  resetPendingInitialTime,
  store,
  uncertainDiscoverServers,
} from './pocket-unread-store'
import { roomTraceEnabled } from './room-stats'

/** 频道解析并发上限：关注几十人时首轮不打爆 server/jump */
const RESOLVE_CONCURRENCY = 4
/** 无房间占位 / 归属反查失败的默认重试间隔：占位成员日后可能开通房间，过期后重试一次 */
const EMPTY_CHANNEL_TTL = 30 * 60 * 1000
/**
 * 明确的负缓存 TTL（频道不存在 / 元数据已判定非聊天频道）：这类频道不会很快变回成员房间，
 * 30 分钟重查一次纯属浪费；拉长到 6 小时，仍保留日后变更的纠正机会。
 */
const NEGATIVE_CHANNEL_TTL = 6 * 60 * 60 * 1000
/**
 * 关注成员映射里没有该成员时写的空占位只按短 TTL 重试：
 * 映射本身缓存 5 分钟，映射可能漏掉刚关注 / 刚开房的成员，不能把占位锁 30 分钟。
 */
const STAR_MAP_MISS_TTL = 5 * 60 * 1000
/** 每个 server 两次「拉频道列表 + 试门禁」的最小间隔；换房由 invalidateSmallChannel 立即纠正 */
const SMALL_DISCOVER_TTL = 30 * 60 * 1000
/** 小房间候选探测遇到瞬态错误（500 / 网络）时的缩短重试间隔，不占用整轮 30 分钟间隔 */
const SMALL_DISCOVER_RETRY_MS = 5 * 60 * 1000
/** 各 server 发现时间戳错开窗口：避免 30 分钟到期后所有 server 在同一轮集中重新枚举 */
const SMALL_DISCOVER_JITTER_MS = 10 * 60 * 1000
/** 每轮主动发现最多枚举的 server 数：启动/到期集中时平滑到后续轮次，避免单轮 30+ 请求 */
const MAX_DISCOVER_SERVERS_PER_ROUND = 8
/** 小房间消息探测遇到瞬态错误时的短冷却，避免每轮重打并刷堆栈 */
export const SMALL_CHANNEL_ERROR_COOLDOWN_MS = 2 * 60 * 1000
/** 小房间主动发现的并发上限：按成员 server 分组，一次最多查 3 个 server */
const SMALL_DISCOVER_CONCURRENCY = 3
/** 频道连续探测失败达这个次数即作废重解析：成员换房 / 关房后旧频道会一直失败 */
const CHANNEL_FAIL_LIMIT = 3
/** 暂无权限 / 门禁拒绝探测时的冷却时长：频道活着但当前账号进不去，拉长重试避免每轮打接口 */
export const ACCESS_DENIED_COOLDOWN_MS = 30 * 60 * 1000
/** 有效频道的归属复核间隔：换房后零未读的成员只能靠它自愈（stale 补探只覆盖有未读的频道） */
const CHANNEL_RECHECK_TTL = 60 * 60 * 1000
/** 每轮最多复核的频道数：与探测名额同型，保证单轮接口预算有界 */
const CHANNEL_RECHECK_PER_TICK = 2
/** 未归属频道先限量再查 server/detail 和 room/info。 */
const OWNER_CHECKS_PER_TICK = 12

/**
 * 已确认的非聊天频道功能类型（口袋48 7.1.44 GroupChannel 常量：
 * CHAT_CHANNEL / H5_INFO / ANSWER_INFO / USER_LIVE，后三个不是聊天频道）。
 * 只排除明确已知的值，未知 / 新枚举按候选保留，宁可多探一次 room/info，也不要漏掉小房间。
 */
const NON_CHAT_CHANNEL_FUNCTION_TYPES = new Set(['H5_INFO', 'ANSWER_INFO', 'USER_LIVE'])

/** 各 server 发现时间戳错开偏移（确定性 hash，避免重启后同时到期） */
function discoverJitterMs(serverId: string): number {
  let hash = 0
  for (let i = 0; i < serverId.length; i += 1)
    hash = (hash * 31 + serverId.charCodeAt(i)) >>> 0
  return (hash % 10) * (SMALL_DISCOVER_JITTER_MS / 10)
}

/** 房间接口回「频道不存在」：小房间被房主更新/删除后旧频道即此结局（原文见 healChannelOwners） */
export function isChannelGone(error: unknown): boolean {
  return error instanceof Error && error.message.includes('频道不存在')
}

/** 只认暗号与赠送鸡腿（已实测）：贡献 / 守护与 unknown 不并入——认错会把别人的频道记成他的小房间 */
export function isSmallRoomGate(gate: ChannelAccessGate): boolean {
  return gate.kind === 'question' || gate.kind === 'chicken-leg'
}

/**
 * room/info 元数据是否像「大房间主频道」：小房间（pocketType=1）、明确非聊天频道、
 * 以及官方 server 的非主频道都不能顶替大房间归属；字段缺失时保持兼容、按可归属处理。
 */
export function isLikelyBigRoomChannel(info: { functionType?: string, channelPocketType?: number, serverType?: number }): boolean {
  if (info.functionType !== undefined && info.functionType !== 'CHAT_CHANNEL')
    return false
  if (info.channelPocketType === 1)
    return false
  if (info.serverType === 2 && info.channelPocketType !== 0)
    return false
  return true
}

/**
 * seine 频道元数据可提前排除的非房间频道：系统频道（type=0）或已知非聊天功能。
 * 元数据缺失或值不认识时一律保留探测。
 */
export function isRoomProbeCandidate(candidate: PocketServerChannel): boolean {
  if (candidate.type === 0)
    return false
  const functionType = candidate.channelCustom?.channelFunctionType
  if (functionType && NON_CHAT_CHANNEL_FUNCTION_TYPES.has(functionType))
    return false
  return true
}

/** 消息接口的门禁拒绝不挂结构化错误码：按文案判定（鸡腿门槛 / 暗号 JSON 信封） */
function isGateDeniedMessage(message: string): boolean {
  if (message.includes('鸡腿'))
    return true
  const trimmed = message.trim()
  if (!trimmed.startsWith('{'))
    return false
  try {
    const parsed = JSON.parse(trimmed) as { questionId?: unknown }
    return String(parsed.questionId ?? '').trim() !== ''
  }
  catch {
    return false
  }
}

/** 频道活着只是本账号无权访问：不计入连续失败作废，改走冷却重试（ACCESS_DENIED_COOLDOWN_MS） */
export function isPermissionDenied(error: unknown): boolean {
  if (isRoomAccessDeniedError(error))
    return true
  return error instanceof Error && isGateDeniedMessage(error.message)
}

/** 该频道是否为已登记的小房间（小房间不在 data.channels 里，失败计数逻辑另走一套） */
export function isSmallChannelId(channelId: string): boolean {
  return Object.values(store().smallChannels).some(channel => channel.channelId === channelId)
}

/** 该小房间是否已关闭（hasMsgBoard=false）：关闭期间不再探测消息未读，等发现轮复核重开 */
export function isClosedSmallChannelId(channelId: string): boolean {
  return Object.values(store().smallChannels).some(channel => channel.channelId === channelId && channel.closed === true)
}

/** 需要补解析的成员：无缓存，或空占位（无房间 / 上次解析失败）已过对应 TTL；有效频道由检测轮按 CHANNEL_RECHECK_TTL 复核归属 */
function missingChannelIds(userIds: number[]): number[] {
  const data = store()
  const now = Date.now()
  return userIds.filter((id) => {
    const entry = data.channels[String(id)]
    if (!entry)
      return true
    if (entry.channelId)
      return false
    const ttl = entry.negativeSource === 'star-map' ? STAR_MAP_MISS_TTL : EMPTY_CHANNEL_TTL
    return now - entry.resolvedAt > ttl
  })
}

/**
 * 并发补解析缺失频道并写回缓存（**只解析，不做取关清理**——那会删名单外成员的缓存，只有拿着
 * 完整关注名单的检测轮能做）。token 失效上抛，临时故障不写空占位。
 */
async function resolveMissingChannels(missing: number[]): Promise<{ attempted: number, failed: number, firstError: unknown, touched: boolean }> {
  const data = store()
  const revision = getAccountRevision()
  let attempted = 0
  let failed = 0
  let firstError: unknown = null
  let touched = false

  // 一次取关注成员 → serverId 映射：映射非空时，不在映射里的成员本轮跳过 jump，省掉逐个
  // server/jump；映射为空或失败则回退原逻辑（不能因优化影响可用性）。空占位只按短 TTL 重试，
  // 避免映射缓存过期前刚关注 / 刚开房的成员被锁 30 分钟。
  let candidates = missing
  try {
    const starMap = await getStarServerMap()
    if (revision !== getAccountRevision())
      return { attempted, failed, firstError, touched }
    if (starMap && Object.keys(starMap).length) {
      const resolvable: number[] = []
      for (const userId of missing) {
        if (starMap[String(userId)]) {
          resolvable.push(userId)
          continue
        }
        const key = String(userId)
        const existing = data.channels[key]
        if (!existing?.channelId) {
          // 已有同源空占位只静默续期（内存 resolvedAt 推进，仍按短 TTL 重试），不置 touched：
          // 否则每 5 分钟会为同一批无房间成员重复打日志并落盘一次
          const alreadyMiss = existing?.negativeSource === 'star-map'
          if (!alreadyMiss)
            debug('[pocket-unread] 成员不在 server 映射中，按短 TTL 无房间占位', userId)
          data.channels[key] = { serverId: '', channelId: '', resolvedAt: Date.now(), negativeSource: 'star-map' }
          if (!alreadyMiss)
            touched = true
        }
      }
      candidates = resolvable
    }
  }
  catch (error) {
    if (revision !== getAccountRevision())
      return { attempted, failed, firstError, touched }
    if (error instanceof Error && error.message.includes('登录已过期'))
      throw error
    log('[pocket-unread] 获取关注成员房间映射失败，回退逐成员解析', error)
  }

  attempted = candidates.length
  await mapWithConcurrency(candidates, RESOLVE_CONCURRENCY, async (userId) => {
    if (revision !== getAccountRevision())
      return
    const key = String(userId)
    // 并发窗口内可能已被同批解析填上，回包后按 key 复核，不覆盖新结果
    if (data.channels[key] && data.channels[key].channelId)
      return
    try {
      // getRoomChannel 自带按用户的在途合并：房间页 / 未读 tick / IPC 共用一次 server/jump
      const channel = await getRoomChannel(userId)
      if (revision !== getAccountRevision())
        return
      if (data.channels[key] && data.channels[key].channelId)
        return
      debug('[pocket-unread] 频道解析成功', userId, '->', channel.serverId, channel.channelId)
      data.channels[key] = { ...channel, resolvedAt: Date.now() }
      touched = true
    }
    catch (error) {
      if (revision !== getAccountRevision())
        return
      // token 失效上抛，临时故障不能当成成员没有房间。
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      failed++
      if (!firstError)
        firstError = error
      if (isTemporaryRoomFailure(error))
        return
      log('[pocket-unread] 房间频道解析失败，按无房间占位', userId, error)
      data.channels[key] = { serverId: '', channelId: '', resolvedAt: Date.now() }
      touched = true
    }
  })
  return { attempted, failed, firstError, touched }
}

/**
 * 确保关注成员的房间频道都已解析（server/jump）：只解析缺失 / 空占位过期的条目，有效频道的归属
 * 由检测轮按 CHANNEL_RECHECK_TTL 复核。返回是否有结构变化（决定落盘）。
 */
export async function ensureChannels(followedIds: number[]): Promise<{ dirty: boolean, unreadChanged: boolean }> {
  const data = store()
  // 另一个绑定身份可能已清掉共享的频道缓存，取关仍应清理当前身份的提醒。
  const known = new Set([...Object.keys(data.channels), ...Object.keys(data.alerts)])
  let dirty = false
  let unreadChanged = false

  // 已取关成员：频道缓存与未读/水位一并清掉——房间已不在列表，markRead 无从触发，
  // 残留未读会永远计入 Dock 总数。注意后三者都以 channelId 为键，须按频道 id 逐个删
  for (const key of known) {
    if (!followedIds.includes(Number(key))) {
      debug('[pocket-unread] 成员已取关，清理频道缓存与未读状态', key)
      const hadUnread = !!data.unread[key] || !!data.alerts[key]
      const channelIds = [data.channels[key]?.channelId, data.smallChannels[key]?.channelId]
        .filter((cid): cid is string => !!cid)
      delete data.channels[key]
      delete data.alerts[key]
      delete data.smallChannels[key]
      delete data.unread[key]
      for (const channelId of channelIds)
        clearChannelRuntimeState(channelId)
      dirty = true
      if (hadUnread)
        unreadChanged = true
    }
  }

  const missing = missingChannelIds(followedIds)
  if (!missing.length)
    return { dirty, unreadChanged }

  const { touched } = await resolveMissingChannels(missing)
  return { dirty: dirty || touched, unreadChanged }
}

/**
 * 批量取成员房间频道（渲染层房间页首灌一次 IPC）：命中缓存直接回，缺失 / 空占位过期的并发补解析。
 * 与检测轮共用 resolveMissingChannels，但**不做取关清理**（子集调用不得删他人缓存）。待解析全失败
 * **且**名单内没有任何有效频道才上抛（接口故障 ≠ 真的都没房间）；token 失效原样上抛。
 */
export async function getRoomChannelsBatch(userIds: number[]): Promise<Array<{ userId: number, channel: PocketRoomChannel }>> {
  const ids = [...new Set(userIds.filter(id => Number.isFinite(id) && id > 0))]
  const data = store()
  const missing = missingChannelIds(ids)
  if (missing.length) {
    const { attempted, failed, firstError, touched } = await resolveMissingChannels(missing)
    if (touched)
      persist()
    // 已缓存的有效频道不受本轮失败影响：名单内连一个有效频道都没有才算接口故障
    // 映射里明确没有的成员会计入 missing 但不进入候选，不能用 missing.length 判断「候选全失败」
    if (attempted > 0 && failed === attempted && !ids.some(id => !!data.channels[String(id)]?.channelId))
      throw firstError instanceof Error ? firstError : new Error('房间频道解析失败')
  }
  return ids.map((userId) => {
    const entry = data.channels[String(userId)]
    return { userId, channel: { serverId: entry?.serverId ?? '', channelId: entry?.channelId ?? '' } }
  })
}

/**
 * 未归属频道自愈：lastMsgList 里同 server 下未登记的频道（可能是解析失败的关注成员房间，也可能是
 * 互动 / 未关注成员频道）用 room/info 反查房主：命中关注名单就补进归属表；ownerId>0 记正向缓存终身复用，
 * ownerId=0（无房主 / 频道不存在 / 归属不唯一）才记负缓存按 TTL 重试。
 * 返回结构变化，以及关闭频道集合是否变化（后者需单独触发广播）。
 */
export async function healChannelOwners(
  lastMessages: PocketRoomLastMessage[],
  attributedChannelIds: Set<string>,
  followedIds: number[],
): Promise<{ changed: boolean, closedChanged: boolean }> {
  const data = store()
  const revision = getAccountRevision()
  const now = Date.now()
  const unknown = [...new Set(lastMessages.map(item => item.channelId).filter(cid => cid && !attributedChannelIds.has(cid)))]
  const candidates = new Set(unknown.filter((channelId) => {
    const closed = closedChannels.get(channelId)
    if (closed)
      return now - closed.resolvedAt > EMPTY_CHANNEL_TTL
    const cached = data.roomOwners[channelId]
    if (!cached)
      return true
    // 正向归属终身复用；负缓存（非房间频道）按 TTL 重试（明确的负缓存有更长的 expiresAt）
    return cached.ownerId === 0 && now > (cached.expiresAt ?? cached.resolvedAt + EMPTY_CHANNEL_TTL)
  }))
  // 已关闭频道到期也要复核：房间重开后旧频道从 lastMsgList 消失就不再进 unknown，
  // 干等它出现便永远轮不到，渲染层的「已关闭」标记会永久残留。
  for (const [channelId, info] of closedChannels) {
    if (now - info.resolvedAt > EMPTY_CHANNEL_TTL)
      candidates.add(channelId)
  }
  // 先保留上一轮等待的频道。失败项下轮重新排到末尾，不让前几个异常频道长期占满名额。
  for (const id of ownerCheckQueue) {
    if (!candidates.has(id))
      ownerCheckQueue.delete(id)
  }
  for (const id of candidates)
    ownerCheckQueue.add(id)
  const toResolve = [...ownerCheckQueue].slice(0, OWNER_CHECKS_PER_TICK)
  for (const id of toResolve)
    ownerCheckQueue.delete(id)
  if (!toResolve.length)
    return { changed: false, closedChanged: false }
  const serverByChannel = new Map<string, string>()
  for (const item of lastMessages) {
    if (item.channelId && item.serverId)
      serverByChannel.set(item.channelId, item.serverId)
  }
  for (const [channelId, info] of closedChannels) {
    if (info.serverId && !serverByChannel.has(channelId))
      serverByChannel.set(channelId, info.serverId)
  }
  // 先用 server/detail 的频道元数据排除系统 / 非聊天频道：这些频道不该逐个打 room/info 反查房主
  const nonRoomChannels = new Set<string>()
  const serverIds = [...new Set(toResolve.map(channelId => serverByChannel.get(channelId) || '').filter(Boolean))]
  if (serverIds.length) {
    await mapWithConcurrency(serverIds, RESOLVE_CONCURRENCY, async (serverId) => {
      if (revision !== getAccountRevision())
        return
      try {
        const channels = await getServerChannels(serverId)
        if (revision !== getAccountRevision())
          return
        for (const channel of channels) {
          if (channel.channelId && !isRoomProbeCandidate(channel))
            nonRoomChannels.add(channel.channelId)
        }
      }
      catch (error) {
        if (error instanceof Error && error.message.includes('登录已过期'))
          throw error
        // 元数据失败不影响自愈：退回逐个 room/info 探测
        debug('[pocket-unread] 频道元数据拉取失败，自愈保持逐个探测', serverId, error)
      }
    })
  }
  if (revision !== getAccountRevision())
    return { changed: false, closedChanged: false }
  let dirty = false
  let closedChanged = false
  const filtered = toResolve.filter((channelId) => {
    if (!nonRoomChannels.has(channelId))
      return true
    // 系统频道 / 明确非聊天频道不是成员小房间：记负缓存，避免下轮再为它拉元数据并反查
    data.roomOwners[channelId] = { ownerId: 0, resolvedAt: now, expiresAt: now + NEGATIVE_CHANNEL_TTL }
    if (closedChannels.delete(channelId))
      closedChanged = true
    dirty = true
    debug('[pocket-unread] 频道非聊天类型（元数据排除），跳过房主反查并记负缓存', channelId)
    return false
  })
  if (!filtered.length)
    return { changed: dirty, closedChanged }
  debug('[pocket-unread] 未归属频道自愈：', filtered.join(','))
  await mapWithConcurrency(filtered, RESOLVE_CONCURRENCY, async (channelId) => {
    if (revision !== getAccountRevision())
      return
    try {
      const state = await inspectRoomChannel(channelId)
      if (revision !== getAccountRevision())
        return
      if (state.status === 'ok') {
        const info = state.meta
        const ownerId = info.ownerId ?? 0
        // 复核时房间已重开：关闭集合里的旧记录作废，渲染层标记随快照消失
        if (closedChannels.delete(channelId))
          closedChanged = true
        data.roomOwners[channelId] = {
          ownerId,
          resolvedAt: Date.now(),
          ...(info.channelName ? { channelName: info.channelName } : {}),
          ...(info.ownerName ? { ownerName: info.ownerName } : {}),
          ...(info.functionType ? { functionType: info.functionType } : {}),
          ...(info.channelPocketType !== undefined ? { channelPocketType: info.channelPocketType } : {}),
          ...(info.pocketAccessMode !== undefined ? { pocketAccessMode: info.pocketAccessMode } : {}),
          ...(info.hasMsgBoard !== undefined ? { hasMsgBoard: info.hasMsgBoard } : {}),
          ...(info.serverType !== undefined ? { serverType: info.serverType } : {}),
          ...(info.bgImg ? { bgImg: info.bgImg } : {}),
          ...(info.userChatConfigBgImg ? { userChatConfigBgImg: info.userChatConfigBgImg } : {}),
          ...(info.bubbleId ? { bubbleId: info.bubbleId } : {}),
        }
        dirty = true
        const ownerKey = String(ownerId)
        if (ownerId && followedIds.includes(ownerId)) {
          // 这里必须也允许补空占位：owner 解析失败时 channels 里已存在 channelId=''，
          // 若只补「不存在」的 key，自愈会被旧占位永久挡住
          if (!data.channels[ownerKey] || !data.channels[ownerKey].channelId) {
            // room/info 的频道元数据也要约束大房间归属：小房间 / 非聊天频道 / 官方副频道不能顶替大房间
            if (!isLikelyBigRoomChannel(info)) {
              debug(
                '[pocket-unread] 频道不是主房间，跳过归属补全',
                ownerKey,
                channelId,
                `pocketType=${info.channelPocketType ?? '-'}`,
                `functionType=${info.functionType ?? '-'}`,
                `serverType=${info.serverType ?? '-'}`,
              )
            }
            else {
              // serverId 优先用 room/info 的，缺了从回包条目里拿（两者都有就无需再跳转解析）
              const fromResponse = lastMessages.find(item => item.channelId === channelId)?.serverId || ''
              debug('[pocket-unread] 频道归属补全', ownerKey, '->', info.serverId || fromResponse, channelId)
              data.channels[ownerKey] = {
                serverId: info.serverId || fromResponse,
                channelId,
                resolvedAt: Date.now(),
                ...(info.channelName ? { channelName: info.channelName } : {}),
                ...(info.channelPocketType !== undefined ? { channelPocketType: info.channelPocketType } : {}),
                ...(info.pocketAccessMode !== undefined ? { pocketAccessMode: info.pocketAccessMode } : {}),
                ...(info.hasMsgBoard !== undefined ? { hasMsgBoard: info.hasMsgBoard } : {}),
                ...(info.serverType !== undefined ? { serverType: info.serverType } : {}),
              }
            }
          }
          else {
            debug('[pocket-unread] 归属反查命中已登记成员，忽略', channelId, '->', ownerKey)
          }
        }
        else if (ownerId) {
          debug('[pocket-unread] 未归属频道属于未关注成员', channelId, '->', ownerId)
        }
        else {
          debug('[pocket-unread] 未归属频道无房主（非房间频道），记负缓存', channelId)
        }
      }
      else if (state.status === 'gated') {
        const { gate } = state
        if (isSmallRoomGate(gate)) {
          // 门禁拦下 = 成员的小房间（拿不到 ownerId 的不只暗号：赠送鸡腿 / 贡献 / 守护同样拦）：
          // 小房间与成员大房间同 server，按「同 server 的唯一关注成员」归属
          const fromResponse = lastMessages.find(item => item.channelId === channelId)?.serverId || ''
          const owners = Object.entries(data.channels)
            .filter(([, channel]) => channel.channelId && channel.serverId === fromResponse)
            .map(([userId]) => userId)
          if (owners.length === 1 && !data.smallChannels[owners[0]]) {
            debug('[pocket-unread] 小房间（门禁频道）归属补全', owners[0], '->', channelId, gate.kind, gate.status)
            data.smallChannels[owners[0]] = { serverId: fromResponse, channelId, resolvedAt: Date.now(), gate: gate.kind }
          }
          else {
            debug('[pocket-unread] 小房间归属不唯一或已登记，记负缓存', channelId, gate.kind, gate.status, owners.join(',') || '无同 server 成员')
            data.roomOwners[channelId] = { ownerId: 0, resolvedAt: Date.now() }
          }
          dirty = true
        }
        else if (gate.message.includes('关闭')) {
          // 房间关闭中：旧留言频道仍可读历史，登记后供渲染层按日期查看。复核时频道可能已不在
          // 回包里，沿用上次的 serverId / rank（rank 决定同 server 多候选的优先级）。
          const index = lastMessages.findIndex(item => item.channelId === channelId)
          const previous = closedChannels.get(channelId)
          const serverId = (index >= 0 ? lastMessages[index].serverId : '') || previous?.serverId || ''
          const rank = index >= 0 ? index : previous?.rank ?? 0
          if (serverId) {
            if (!previous || previous.serverId !== serverId || previous.rank !== rank)
              closedChanged = true
            closedChannels.set(channelId, { serverId, rank, resolvedAt: Date.now() })
          }
          debug('[pocket-unread] 房间已关闭，登记历史频道', channelId, serverId, `rank=${rank}`)
        }
        else {
          // 未知/瞬态业务失败不记缓存，下轮重试
          log('[pocket-unread] 频道归属反查失败（下轮重试）', channelId, gate.status, gate.message)
        }
      }
      else {
        // 翻牌/礼物回复等非成员房间（频道不存在）：记负缓存按 TTL 重试，避免每轮重打必失败请求；
        // 已关闭的旧频道被删（房间重开换新频道）也走这里，标记一并作废。
        if (closedChannels.delete(channelId))
          closedChanged = true
        data.roomOwners[channelId] = { ownerId: 0, resolvedAt: Date.now(), expiresAt: Date.now() + NEGATIVE_CHANNEL_TTL }
        dirty = true
        debug('[pocket-unread] 非成员房间，记负缓存', channelId, state.message.slice(0, 60))
      }
    }
    catch (error) {
      if (revision !== getAccountRevision())
        return
      // token 失效上抛：整轮放弃
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      // 网络类失败不记缓存，下轮重试
      log('[pocket-unread] 频道归属反查失败（下轮重试）', channelId, error)
    }
  })
  return { changed: dirty, closedChanged }
}

/**
 * 主动发现小房间：拉成员 server 的频道列表，对「大房间之外」的频道试 `room/info`，被
 * `questionId` 或赠送鸡腿门槛拦下的即小房间（公告等普通频道正常回包，一律不算）。lastMsgList 只在有新消息时
 * 回条，没人说话的新建小房间只能靠这个入口看见。归属按「server → 唯一关注成员」确定，多个成员时不猜。
 */
export async function discoverSmallChannels(
  targets?: number[],
  force = false,
  lastMessages?: PocketRoomLastMessage[],
  extraChannels?: Map<number, PocketRoomChannel>,
): Promise<boolean> {
  const data = store()
  const revision = getAccountRevision()
  const now = Date.now()
  // 官方账号（袋王 / 各团官方号）的 serverType=2 是官方 server，其 channelPocketType=1 的
  // 公告/副频道在官方 App 里同样作为第二个频道展示；且官方频道 hasMsgBoard=0 表示禁言，不是关闭。
  const officialIds = new Set(
    (Database.instance().getAllMembers().officials ?? []).map(item => String(item.userId)),
  )
  // 临时房间 / 未进入关注名单的成员：用本轮临时解析的大房间频道参与枚举，不写入 data.channels
  const channels: Record<string, { serverId: string, channelId: string }> = { ...data.channels }
  if (extraChannels) {
    for (const [userId, channel] of extraChannels) {
      if (!channels[String(userId)] && channel.serverId && channel.channelId)
        channels[String(userId)] = { serverId: channel.serverId, channelId: channel.channelId }
    }
  }
  const ownersByServer = new Map<string, string[]>()
  for (const [userId, channel] of Object.entries(channels)) {
    if (!channel.serverId || !channel.channelId)
      continue
    const owners = ownersByServer.get(channel.serverId) ?? []
    owners.push(userId)
    ownersByServer.set(channel.serverId, owners)
  }
  // 被跳过的成员一并记下原因：排查「某人没小房间页签」时第一眼看的就是这里
  const skipped: string[] | undefined = roomTraceEnabled() ? [] : undefined
  // 指定成员却连大房间记录都没有（不在未读轮询的关注名单里）：永远不会进入下面的枚举
  if (targets && skipped) {
    const unresolved = targets.filter(id => !channels[String(id)])
    if (unresolved.length)
      debug('[pocket-unread] 小房间发现跳过：这些成员没有大房间记录（不在轮询关注名单 / 解析失败）', unresolved.join(','))
  }
  interface DiscoverEntry {
    serverId: string
    owners: string[]
    targetOwners: string[]
    mainChannels: Set<string>
  }
  const byServer = new Map<string, DiscoverEntry>()
  for (const [userId, channel] of Object.entries(channels)) {
    if (!channel.serverId || !channel.channelId) {
      if (!targets || targets.includes(Number(userId)))
        skipped?.push(`${userId}(大房间未解析)`)
      continue
    }
    if (targets && !targets.includes(Number(userId)))
      continue
    const owners = ownersByServer.get(channel.serverId) ?? []
    let entry = byServer.get(channel.serverId)
    if (!entry) {
      const mainChannels = new Set<string>()
      for (const ownerId of owners) {
        const main = channels[ownerId]?.channelId
        if (main)
          mainChannels.add(main)
      }
      entry = { serverId: channel.serverId, owners, targetOwners: [], mainChannels }
      byServer.set(channel.serverId, entry)
    }
    if (!entry.targetOwners.includes(userId))
      entry.targetOwners.push(userId)
  }
  const eligible: DiscoverEntry[] = []
  for (const entry of byServer.values()) {
    const checkedAt = data.smallDiscoverAt[entry.serverId]
    // 用户点选成员（targets）触发的发现：若上次是瞬态失败，绕过 5 分钟间隔立即重试
    const userRetry = !!targets && uncertainDiscoverServers.has(entry.serverId)
    // 官方账号的副频道以前被误排除，可能留下「刚枚举过但没记录」的 30 分钟缓存：
    // 点选官方账号且尚无小房间记录时绕过一次间隔，让公告等副频道能立即出现
    const officialUnresolved = !!targets && entry.targetOwners.some(owner =>
      targets.includes(Number(owner)) && officialIds.has(owner) && !data.smallChannels[owner])
    if (!force && !userRetry && !officialUnresolved && checkedAt !== undefined && now - checkedAt <= SMALL_DISCOVER_TTL) {
      skipped?.push(`${entry.targetOwners.join('+')}(server ${entry.serverId} 距上次枚举 ${Math.round((now - checkedAt) / 1000)}s，未到 ${SMALL_DISCOVER_TTL / 1000}s)`)
      continue
    }
    eligible.push(entry)
  }
  const entries = eligible.slice(0, MAX_DISCOVER_SERVERS_PER_ROUND)
  if (eligible.length > entries.length)
    debug('[pocket-unread] 小房间枚举本轮达上限，其余顺延下一轮', eligible.length, '->', entries.length)
  let dirty = false
  let hits = 0
  let timestampsChanged = false
  const setDiscoverAt = (serverId: string, at: number) => {
    if (data.smallDiscoverAt[serverId] !== at) {
      data.smallDiscoverAt[serverId] = at
      timestampsChanged = true
    }
  }
  const clearDiscoverAt = (serverId: string) => {
    if (serverId in data.smallDiscoverAt) {
      delete data.smallDiscoverAt[serverId]
      timestampsChanged = true
    }
  }
  const freshDiscoverAt = (serverId: string) => Date.now() - discoverJitterMs(serverId)
  await mapWithConcurrency(entries, SMALL_DISCOVER_CONCURRENCY, async (entry) => {
    if (revision !== getAccountRevision())
      return
    const { serverId, owners, targetOwners, mainChannels } = entry
    const displayOwner = targetOwners.join('+')
    setDiscoverAt(serverId, freshDiscoverAt(serverId))
    try {
      let list = await getServerChannels(serverId, force)
      // 复用已有的频道枚举结果，重启后即使尚未打开房间，也能显示真实房名。
      if (revision !== getAccountRevision())
        return
      for (const owner of owners) {
        const main = data.channels[owner]
        if (!main || main.serverId !== serverId)
          continue
        const name = list.find(item => item.channelId === main.channelId)?.channelName
        if (name && main.channelName !== name) {
          main.channelName = name
          dirty = true
        }
      }
      if (!list.length) {
        // server/detail 对未加入 / 受限 server 可能回空频道列表，退回复用预览回包里同 server 的频道：
        // 至少能把「有新消息的门禁频道」探测出来，不至于整个 server 永远无法发现小房间
        const fallback: PocketServerChannel[] = []
        const seenFallback = new Set<string>()
        for (const item of lastMessages ?? getLatestPreviews()) {
          if (item.serverId !== serverId || !item.channelId || mainChannels.has(item.channelId) || seenFallback.has(item.channelId))
            continue
          seenFallback.add(item.channelId)
          fallback.push({ channelId: item.channelId, channelName: item.starName })
        }
        if (fallback.length) {
          list = fallback
          debug('[pocket-unread] 频道列表为空，改用预览回包兜底候选', displayOwner, serverId, list.length, '个')
        }
      }
      if (skipped && roomTraceEnabled()) {
        debug(
          '[pocket-unread] 枚举小房间：成员',
          displayOwner,
          'server',
          serverId,
          '关注成员',
          owners.join('+'),
          '大房间',
          [...mainChannels].join(','),
          '频道列表',
          list.length,
          '个',
          list.map(item => `${item.channelId}(${item.channelName || '无名字'})`).join(' '),
        )
      }
      if (!list.length) {
        log('[pocket-unread] 小房间枚举拿到空频道列表（server 可能不属于当前账号）', displayOwner, serverId)
        return
      }
      interface AccessibleSmallRoom {
        channelId: string
        channelName?: string
        gate?: ChannelAccessGateKind
        channelPocketType?: number
        pocketAccessMode?: number
        hasMsgBoard?: boolean | null
        closed?: boolean
        serverType?: number
        bgImg?: string
        userChatConfigBgImg?: string
        bubbleId?: string
      }
      const found = new Map<string, AccessibleSmallRoom>()
      const normalCandidates = new Set<string>()
      const accessibleCandidates = new Set<string>()
      const accessible = new Map<string, AccessibleSmallRoom | null>()
      const targetSet = new Set(targetOwners)
      let unprobedShared = false
      let uncertain = false
      const markAccessible = (
        ownerKey: string,
        candidate: PocketServerChannel,
        info: {
          channelId: string
          serverId?: string
          ownerId: number
          channelName?: string
          functionType?: string
          channelPocketType?: number
          pocketAccessMode?: number
          hasMsgBoard?: boolean | null
          serverType?: number
          bgImg?: string
          userChatConfigBgImg?: string
          bubbleId?: string
        },
      ) => {
        const functionType = info.functionType ?? candidate.channelCustom?.channelFunctionType
        const channelPocketType = info.channelPocketType ?? readChannelNumber(candidate.channelCustom?.channelPocketType)
        const officialOwner = officialIds.has(ownerKey)
        // 只认聊天频道 + 房主匹配；官方 server（serverType=2）的额外频道只对官方账号本人放行
        // （如袋王公告频道），避免把非成员账号的官方 server 频道误认成成员小房间
        if (functionType !== 'CHAT_CHANNEL'
          || info.channelId !== candidate.channelId
          || String(info.ownerId) !== ownerKey
          || (info.serverId && info.serverId !== serverId)
          || (info.serverType === 2 && !officialOwner)) {
          return
        }
        // channelPocketType 明确时只有 1 才是小房间；缺失时退回 functionType + 唯一性判断
        if (channelPocketType !== undefined && channelPocketType !== 1)
          return
        accessibleCandidates.add(candidate.channelId)
        const channelName = info.channelName || candidate.channelName || undefined
        const entry: AccessibleSmallRoom = {
          channelId: candidate.channelId,
          ...(channelName ? { channelName } : {}),
          channelPocketType,
          pocketAccessMode: info.pocketAccessMode,
          hasMsgBoard: info.hasMsgBoard,
          serverType: info.serverType,
          bgImg: info.bgImg,
          userChatConfigBgImg: info.userChatConfigBgImg,
          bubbleId: info.bubbleId,
          // 官方频道的 hasMsgBoard=0 是「禁言/只读公告」，不能按成员小房间判成已关闭
          closed: officialOwner
            ? false
            : info.hasMsgBoard === false ? true : info.hasMsgBoard === true ? false : undefined,
        }
        const previous = accessible.get(ownerKey)
        if (previous === undefined)
          accessible.set(ownerKey, entry)
        else if (previous === null || previous.channelId !== candidate.channelId)
          accessible.set(ownerKey, null)
      }
      for (const candidate of list) {
        if (revision !== getAccountRevision())
          return
        if (!candidate.channelId || mainChannels.has(candidate.channelId))
          continue
        if (!isRoomProbeCandidate(candidate)) {
          debug(
            '[pocket-unread] 候选非聊天频道，跳过 room/info 探测',
            candidate.channelId,
            candidate.channelName || '无名字',
            `type=${candidate.type ?? '-'}`,
            candidate.channelCustom?.channelFunctionType || '-',
          )
          continue
        }
        const candidateOwner = candidate.ownerId && candidate.ownerId > 0 ? String(candidate.ownerId) : ''
        if (candidateOwner && !owners.includes(candidateOwner)) {
          debug('[pocket-unread] 候选属于未关注成员，跳过 room/info 探测', candidate.channelId, candidateOwner)
          continue
        }
        if (owners.length > 1 && !candidateOwner) {
          if (!unprobedShared) {
            debug('[pocket-unread] server 下有多个关注成员且频道缺 ownerId，无法归属，跳过候选探测', serverId, owners.join('+'))
            unprobedShared = true
          }
          continue
        }
        const ownerKey = candidateOwner || owners[0]
        if (!ownerKey || !targetSet.has(ownerKey) || found.has(ownerKey))
          continue
        // 同一轮 heal 刚探过的结果直接复用，避免重复打 room/info：
        // 关闭历史频道 / 负缓存（非成员或频道不存在）跳过，刚正常回包过的补进 normalCandidates
        const cachedOwner = data.roomOwners[candidate.channelId]
        if (closedChannels.has(candidate.channelId)) {
          debug('[pocket-unread] 候选已登记为关闭历史频道，跳过 room/info 探测', candidate.channelId)
          continue
        }
        if (cachedOwner && cachedOwner.ownerId === 0 && now <= (cachedOwner.expiresAt ?? cachedOwner.resolvedAt + EMPTY_CHANNEL_TTL)) {
          debug('[pocket-unread] 候选命中负缓存，跳过 room/info 探测', candidate.channelId)
          continue
        }
        if (cachedOwner && cachedOwner.ownerId > 0 && now - cachedOwner.resolvedAt < 5_000) {
          normalCandidates.add(candidate.channelId)
          markAccessible(ownerKey, candidate, {
            channelId: candidate.channelId,
            serverId,
            ownerId: cachedOwner.ownerId,
            channelName: cachedOwner.channelName,
            functionType: cachedOwner.functionType,
            channelPocketType: cachedOwner.channelPocketType,
            pocketAccessMode: cachedOwner.pocketAccessMode,
            hasMsgBoard: cachedOwner.hasMsgBoard,
            serverType: cachedOwner.serverType,
            bgImg: cachedOwner.bgImg,
            userChatConfigBgImg: cachedOwner.userChatConfigBgImg,
            bubbleId: cachedOwner.bubbleId,
          })
          continue
        }
        try {
          const state = await inspectRoomChannel(candidate.channelId)
          if (state.status === 'ok') {
            const info = { ...state.meta, ownerId: state.meta.ownerId ?? 0 }
            // 正常回包：公告/互动等普通频道不是小房间；已解锁的小房间也会正常返回，
            // 需按 functionType + 房主匹配且唯一进一步识别（部分 server/detail 只给 ID/名称）
            normalCandidates.add(candidate.channelId)
            markAccessible(ownerKey, candidate, info)
            if (roomTraceEnabled())
              debug('[pocket-unread] 候选频道 room/info 正常回包', candidate.channelId, candidate.channelName || '无名字', 'owner', info.ownerId)
          }
          else if (state.status === 'gated') {
            const { gate } = state
            if (isSmallRoomGate(gate)) {
              found.set(ownerKey, {
                channelId: candidate.channelId,
                ...(candidate.channelName ? { channelName: candidate.channelName } : {}),
                gate: gate.kind,
              })
              if (roomTraceEnabled())
                debug('[pocket-unread] 候选命中小房间：room/info 要求门禁', candidate.channelId, candidate.channelName || '无名字', gate.kind, gate.status)
              if (found.size >= targetSet.size)
                break
              continue
            }
            // 瞬态服务端错误（500）不能当成「这个频道不是小房间」：标记本轮不确定，
            // 结束时不占用 30 分钟发现间隔，缩短重试避免漏掉新小房间
            const definitive = gate.kind !== 'unknown' || gate.message.includes('关闭')
            if (!definitive) {
              uncertain = true
              log('[pocket-unread] 候选探测瞬态失败（缩短重试）', candidate.channelId, candidate.channelName || '无名字', gate.message.slice(0, 80))
              continue
            }
            debug('[pocket-unread] 候选不可用（跳过）', candidate.channelId, candidate.channelName || '无名字', gate.message.slice(0, 80))
          }
          else {
            // 频道不存在等：列表里可能残留已删频道，继续看下一个候选
            debug('[pocket-unread] 候选不可用（跳过）', candidate.channelId, candidate.channelName || '无名字', state.message.slice(0, 80))
          }
        }
        catch (error) {
          if (error instanceof Error && error.message.includes('登录已过期'))
            throw error
          const message = error instanceof Error ? error.message : String(error)
          uncertain = true
          log('[pocket-unread] 候选探测瞬态失败（缩短重试）', candidate.channelId, candidate.channelName || '无名字', message.slice(0, 80))
        }
      }
      if (revision !== getAccountRevision())
        return
      for (const [ownerKey, item] of accessible) {
        if (item && !found.has(ownerKey))
          found.set(ownerKey, item)
      }
      for (const [ownerKey, item] of found) {
        const existing = data.smallChannels[ownerKey]
        const meta: Partial<StoredChannel> = {}
        if (item.channelName)
          meta.channelName = item.channelName
        if (item.channelPocketType !== undefined)
          meta.channelPocketType = item.channelPocketType
        if (item.pocketAccessMode !== undefined)
          meta.pocketAccessMode = item.pocketAccessMode
        if (item.hasMsgBoard !== undefined)
          meta.hasMsgBoard = item.hasMsgBoard
        if (item.serverType !== undefined)
          meta.serverType = item.serverType
        if (item.closed !== undefined)
          meta.closed = item.closed
        if (item.bgImg)
          meta.bgImg = item.bgImg
        if (item.userChatConfigBgImg)
          meta.userChatConfigBgImg = item.userChatConfigBgImg
        if (item.bubbleId)
          meta.bubbleId = item.bubbleId
        if (existing?.channelId === item.channelId) {
          let changed = false
          // 门禁种类可能变（成员在「暗号 / 赠送鸡腿」之间改了权限，或变为已解锁/已关闭）
          if (existing.gate !== item.gate) {
            existing.gate = item.gate
            changed = true
            debug('[pocket-unread] 小房间门禁变化', ownerKey, item.channelId, item.gate)
          }
          if (item.closed !== undefined && existing.closed !== item.closed) {
            existing.closed = item.closed
            changed = true
            if (item.closed) {
              delete data.unreadChannels[item.channelId]
              data.unread = aggregate()
            }
            debug('[pocket-unread] 小房间关闭状态变化', ownerKey, item.channelId, item.closed)
          }
          else if (item.closed === undefined && item.gate !== undefined && existing.closed !== undefined) {
            delete existing.closed
            changed = true
            debug('[pocket-unread] 小房间门禁重新生效，清除旧关闭状态', ownerKey, item.channelId, item.gate)
          }
          for (const [key, value] of Object.entries(meta) as Array<[keyof StoredChannel, StoredChannel[keyof StoredChannel]]>) {
            if (key === 'closed')
              continue
            if (existing[key] !== value) {
              ;(existing as unknown as Record<string, unknown>)[key] = value
              changed = true
            }
          }
          if (changed)
            dirty = true
          else if (roomTraceEnabled())
            debug('[pocket-unread] 小房间无变化', ownerKey, item.channelId)
          continue
        }
        const previous = existing?.channelId
        if (previous)
          clearChannelRuntimeState(previous)
        data.smallChannels[ownerKey] = {
          serverId,
          channelId: item.channelId,
          resolvedAt: Date.now(),
          gate: item.gate,
          ...meta,
        }
        dirty = true
        hits++
        debug('[pocket-unread] 小房间主动发现', ownerKey, ':', previous || '-', '->', item.channelId)
      }
      // 旧频道已不在 server 的频道列表里 = 确实被删了。房主「只删不建」时它
      // 也不再出现在 lastMsgList 里，探测永远等不到「频道不存在」，只能靠这里作废。
      let invalidated = false
      for (const ownerKey of targetOwners) {
        if (found.has(ownerKey))
          continue
        const stale = data.smallChannels[ownerKey]?.channelId
        if (!stale)
          continue
        if (!list.some(item => item.channelId === stale)) {
          invalidateSmallChannel(Number(ownerKey))
          invalidated = true
          dirty = true
          debug('[pocket-unread] 小房间已不存在（列表中已无该频道），作废旧记录', ownerKey, stale)
        }
        else if (normalCandidates.has(stale) && !accessibleCandidates.has(stale)) {
          // 频道还在列表里但 room/info 正常回包且不是可归属的聊天频道 = 不再是小房间，旧归属一并作废
          invalidateSmallChannel(Number(ownerKey))
          invalidated = true
          dirty = true
          debug('[pocket-unread] 小房间已不是可归属聊天频道，作废旧记录', ownerKey, stale)
        }
      }
      // 作废会放开该 server 的发现间隔（为了尽快重找），这里重新占用：
      // 已经枚举过一遍且确认没有，不必下一轮再打一次。
      if (invalidated)
        setDiscoverAt(serverId, freshDiscoverAt(serverId))
      if (uncertain) {
        // 瞬态失败不按整轮 TTL 锁死：把上次枚举时刻往前拨，5 分钟后重试
        setDiscoverAt(serverId, Date.now() - SMALL_DISCOVER_TTL + SMALL_DISCOVER_RETRY_MS)
        uncertainDiscoverServers.add(serverId)
        debug('[pocket-unread] 候选探测存在瞬态失败，缩短该 server 的重试间隔', displayOwner, serverId)
      }
      else {
        uncertainDiscoverServers.delete(serverId)
        if (!found.size && !invalidated)
          debug('[pocket-unread] 该 server 未发现小房间（列表里没有要求暗号 / 赠送鸡腿的频道）', displayOwner, serverId)
      }
    }
    catch (error) {
      if (revision !== getAccountRevision())
        return
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      log('[pocket-unread] 小房间主动发现失败（下轮重试）', displayOwner, serverId, error)
      // 失败不占用间隔：下一轮重试同一 server
      clearDiscoverAt(serverId)
      uncertainDiscoverServers.delete(serverId)
    }
  })
  if (skipped && roomTraceEnabled()) {
    debug(
      '[pocket-unread] 小房间枚举结束：变更',
      hits,
      '个；枚举',
      entries.length,
      '个；跳过',
      skipped.length,
      '个',
      skipped.length ? `（${skipped.join('；')}）` : '',
    )
  }
  return dirty || timestampsChanged
}

/** 按 channelId 作废小房间归属（房主更新后旧频道失效），返回是否命中；大房间的失效另属一摊 */
export function dropSmallChannelByChannelId(channelId: string): boolean {
  const hit = Object.entries(store().smallChannels)
    .find(([, channel]) => channel.channelId === channelId)
  if (!hit)
    return false
  invalidateSmallChannel(Number(hit[0]))
  return true
}

/**
 * 作废成员的大房间频道归属（连续探测失败：换房 / 关房）：置空占位且 resolvedAt=0，
 * 下一轮 ensureChannels 立即重解析，不必等 TTL。
 */
function invalidateBigChannel(userId: number): void {
  const data = store()
  const key = String(userId)
  const channel = data.channels[key]
  if (!channel?.channelId)
    return
  data.channels[key] = { serverId: '', channelId: '', resolvedAt: 0 }
  clearChannelRuntimeState(channel.channelId)
  data.unread = aggregate()
  persist()
  publish()
  log('[pocket-unread] 大房间频道连续探测失败，作废重解析', key, channel.channelId)
}

/**
 * 用实时解析结果校正大房间频道缓存：`server/jump` 才是权威，缓存只为省掉每轮重解析。
 * 成员换房 / 房间重建后 channelId 会变，而旧频道还能读到历史消息、探测不会失败，未读就一直算在
 * 它头上（角标挂着旧计数、房间里却是空页）。调用方：渲染层进房解析（IPC）与检测轮的定期复核 /
 * 补探（见 tick，不点房间也能自愈）。解析回空 = 房间已关闭，同样按失效处理。
 */
export function reconcileRoomChannel(
  userId: number,
  channel: { serverId?: string, channelId?: string },
): void {
  const data = store()
  const key = String(userId)
  const serverId = String(channel.serverId || '').trim()
  const channelId = String(channel.channelId || '').trim()
  const stored = data.channels[key]
  // 未登记（未关注成员 / 临时房间）：没有缓存与未读可校正。别顺手写一条进去——
  // 下一轮 ensureChannels 会把它当「已取关」删掉，白写一次盘还广播一轮
  if (!stored)
    return
  // 解析成功但没有频道：房间已关闭 / 已不存在。未读对应的内容再也读不到，
  // 留着只会变成点不掉的红点；置空占位交给 ensureChannels 按 TTL 重试
  if (!serverId || !channelId) {
    if (!stored.channelId)
      return
    data.channels[key] = { serverId: '', channelId: '', resolvedAt: Date.now() }
    clearChannelRuntimeState(stored.channelId)
    data.unread = aggregate()
    persist()
    publish()
    log('[pocket-unread] 房间已不存在，清掉频道缓存与未读', key, stored.channelId)
    return
  }
  if (stored?.channelId === channelId && stored.serverId === serverId)
    return
  if (stored?.channelId)
    clearChannelRuntimeState(stored.channelId)
  data.channels[key] = { serverId, channelId, resolvedAt: Date.now() }
  data.unread = aggregate()
  persist()
  publish()
  log('[pocket-unread] 房间频道已变更，未读改挂新频道', key, stored?.channelId || '-', '->', channelId)
}

/** 探测失败累计：大房间连续失败达上限即作废重解析；小房间另有「频道不存在」判据与重发现路径 */
export function noteChannelFailure(channelId: string): boolean {
  const data = store()
  const hit = Object.entries(data.channels).find(([, channel]) => channel.channelId === channelId)
  if (!hit)
    return false
  const [userId, channel] = hit
  const failCount = (channel.failCount ?? 0) + 1
  if (failCount < CHANNEL_FAIL_LIMIT) {
    channel.failCount = failCount
    return true
  }
  invalidateBigChannel(Number(userId))
  return true
}

/** 探测成功即清零失败计数；返回是否真的写过（决定落盘） */
export function clearChannelFailure(channelId: string): boolean {
  const data = store()
  for (const channel of [...Object.values(data.channels), ...Object.values(data.smallChannels)]) {
    if (channel.channelId === channelId && channel.failCount) {
      delete channel.failCount
      return true
    }
  }
  return false
}

// 只在成功或非临时失败时顺延常规复核。临时失败按 5、10、20、40、60 分钟退避。
async function recheckOwner(key: string, revision: number): Promise<boolean> {
  if (revision !== getAccountRevision())
    return false
  const data = store()
  const before = data.channels[key]
  if (!before?.channelId)
    return false
  const { channelId } = before
  const retry = ownerRetry.get(channelId)
  if (retry && retry.at > Date.now())
    return false
  const current = () => revision === getAccountRevision() && data.channels[key] === before
  try {
    const channel = await getRoomChannel(Number(key))
    if (!current())
      return false
    reconcileRoomChannel(Number(key), channel)
  }
  catch (error) {
    if (!current())
      return false
    if (isTemporaryRoomFailure(error)) {
      const failures = (retry?.failures ?? 0) + 1
      const retryAfter = (error as { retryAfterMs?: number })?.retryAfterMs ?? 0
      const delay = Math.min(CHANNEL_RECHECK_TTL, Math.max(5 * 60_000 * 2 ** (failures - 1), retryAfter))
      ownerRetry.set(channelId, { at: Date.now() + delay, failures })
      debug('[pocket-unread] 频道归属暂时无法复核，稍后重试', key, failures)
      return false
    }
    debug('[pocket-unread] 频道归属复核失败（按 TTL 再试）', key, error)
  }
  // 换房或关闭时 reconcile 已经写入新条目并清理旧频道。
  if (!current())
    return false
  ownerRetry.delete(channelId)
  before.resolvedAt = Date.now()
  return true
}

/** 补探后校对频道归属，避免旧频道仍能读历史导致未读长期残留。 */
export async function recheckStaleChannels(
  staleChannels: string[],
  channelOwner: Map<string, string>,
  revision: number,
): Promise<boolean> {
  const owners = new Set(staleChannels.map(id => channelOwner.get(id)).filter((key): key is string => !!key))
  let dirty = false
  await mapWithConcurrency([...owners], RESOLVE_CONCURRENCY, async (key) => {
    if (await recheckOwner(key, revision))
      dirty = true
  })
  return dirty
}

/** 归属复核与到期重试共享每轮名额，不依赖未读数或上次消息探测时间。 */
export async function recheckExpiredChannels(revision: number): Promise<boolean> {
  const now = Date.now()
  const rechecks = Object.entries(store().channels)
    .map(([key, channel]) => ({
      key,
      channelId: channel.channelId,
      due: ownerRetry.get(channel.channelId)?.at ?? channel.resolvedAt + CHANNEL_RECHECK_TTL,
    }))
    .filter(item => item.channelId && item.due <= now)
    .sort((a, b) => a.due - b.due)
    .slice(0, CHANNEL_RECHECK_PER_TICK)
  const changes = await Promise.all(rechecks.map(({ key }) => recheckOwner(key, revision)))
  return changes.some(Boolean)
}

/** 成员当前的小房间频道；null = 尚未发现（由 discoverSmallChannels 枚举成员 server 发现） */
export function getSmallChannel(userId: number): PocketRoomChannel | null {
  const channel = store().smallChannels[String(userId)]
  if (!channel?.channelId)
    return null
  return {
    serverId: channel.serverId,
    channelId: channel.channelId,
    ...(channel.channelName ? { channelName: channel.channelName } : {}),
    ...(channel.channelPocketType !== undefined ? { channelPocketType: channel.channelPocketType } : {}),
    ...(channel.pocketAccessMode !== undefined ? { pocketAccessMode: channel.pocketAccessMode } : {}),
    ...(channel.closed !== undefined ? { closed: channel.closed } : {}),
    ...(channel.bgImg ? { bgImg: channel.bgImg } : {}),
    ...(channel.userChatConfigBgImg ? { userChatConfigBgImg: channel.userChatConfigBgImg } : {}),
    ...(channel.bubbleId ? { bubbleId: channel.bubbleId } : {}),
  }
}

/**
 * 重新发现成员的小房间（选中成员 / 打开旧频道失败时调用）：force=false 走 server 级间隔；
 * force=true 用于频道刚失效——立刻枚举，不等检测轮。
 */
export async function refreshSmallChannel(userId: number, force = false): Promise<PocketRoomChannel | null> {
  if (!getToken())
    return null
  // 临时房间 / 未关注成员没有大房间缓存：临时解析一次参与本轮枚举，不写入关注频道缓存
  let extraChannels: Map<number, PocketRoomChannel> | undefined
  if (!store().channels[String(userId)]) {
    try {
      const channel = await getRoomChannel(userId)
      if (channel.serverId && channel.channelId)
        extraChannels = new Map([[userId, channel]])
    }
    catch (error) {
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      debug('[pocket-unread] 临时成员大房间解析失败，跳过小房间发现', userId, error)
    }
  }
  if (await discoverSmallChannels([userId], force, undefined, extraChannels)) {
    persist()
    refreshStoredAlerts()
  }
  return getSmallChannel(userId)
}

/**
 * 同步小房间门禁的单一真相源：room/info 正常回包（null）清门禁并解除 403 冷却，
 * 拦截回包按 kind 落盘；变更时重算聚合、落盘并广播。只更新已登记的小房间，不动未读水位。
 */
export function syncSmallChannelGate(channelId: string, gate: ChannelAccessGateKind | null): void {
  if (!channelId)
    return
  const data = store()
  let matched = false
  let changed = false
  for (const channel of Object.values(data.smallChannels)) {
    if (channel.channelId !== channelId)
      continue
    matched = true
    if (gate === null) {
      if (channel.gate !== undefined) {
        delete channel.gate
        changed = true
      }
    }
    else if (channel.gate !== gate) {
      channel.gate = gate
      changed = true
    }
  }
  if (!matched)
    return
  if (gate === null)
    accessDeniedUntil.delete(channelId)
  else if (gate !== 'unknown')
    resetPendingInitialTime(channelId)
  if (!changed) {
    refreshStoredAlerts()
    return
  }
  data.unread = aggregate()
  persist()
  publish()
}

/** 消息接口返回 403 时同步主进程检测冷却：不要再按普通失败轮询探测该频道 */
export function markSmallChannelAccessDenied(channelId: string): void {
  if (!channelId)
    return
  resetPendingInitialTime(channelId)
  accessDeniedUntil.set(channelId, Date.now() + ACCESS_DENIED_COOLDOWN_MS)
  refreshStoredAlerts()
}

/** 作废小房间归属：清该频道的未读 / 水位 / 触发锚，并让下一轮检测立即重枚举该 server（不占间隔） */
export function invalidateSmallChannel(userId: number): void {
  const data = store()
  const key = String(userId)
  const channel = data.smallChannels[key]
  if (!channel?.channelId)
    return
  delete data.smallChannels[key]
  clearChannelRuntimeState(channel.channelId)
  // 不占发现间隔：下一轮检测立即重枚举，房主刚换的新频道不用再等满 TTL
  delete data.smallDiscoverAt[channel.serverId]
  data.unread = aggregate()
  persist()
  publish()
  log('[pocket-unread] 小房间频道已失效，重新枚举该 server 的频道', key, channel.channelId)
}
