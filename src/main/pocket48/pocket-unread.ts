/**
 * 房间未读检测服务（主进程唯一真相）：未读在页面没开 / 窗口最小化时照样积累，渲染层
 * （stores/pocket-unread.ts）只做镜像，经 pocketUnreadBatch 全量广播一致。成员范围 = 口袋关注 ∪
 * 本地关注 − 本地屏蔽（与渲染层房间页同口径，被屏蔽成员不计未读、不占解析名额，缓存与未读按
 * 「取关清理」同一条路径清掉）。
 *
 * 已拆分为五个无环单向依赖模块：
 * - pocket-unread-store.ts：持久化底座、运行时状态表、聚合与托盘/IPC 广播
 * - pocket-room-registry.ts：频道解析、取关清理、归属自愈、小房间枚举与门禁同步
 * - pocket-room-alert-prefs.ts：大小房间可读/解锁判据、大房间名补齐、提醒偏好管理
 * - pocket-unread-marks.ts：未读计数、实时推送未读累加、在看缓冲、进房首页水位交接与已读对齐
 * - 本文件：关注订阅、HTTP 初始化与补漏调度、QChat 实时接线与统一门面
 */
import type { PocketLiveAlert, PocketMarkAllReadResult, PocketRoomReadMark, PocketUnreadBatch } from '@preload/ipc-contract'
import type { PocketRoomLastMessage, PocketRoomMessage, PocketRoomMessages, RoomMessageScope } from './pocket-auth'
import type { EntryPage, RoomWindow } from './pocket-unread-marks'
import type { AccountIdentityChange, PreviewMessage } from './pocket-unread-store'
import type { AlertPorts, AlertTarget } from './room-alerts'
import { mapWithConcurrency } from '@common/concurrency'
import { isTemporaryRoomFailure, RoomAccessChangedError } from '@common/pocket-room-access'
import { mergeFollowedIds } from '@common/pocket-rooms'
import { Database } from '../database'
import { debug, log, perfLog } from '../logger'
import {
  detachPendingRoomPages,
  getAuthState,
  getFollowedIds,
  getRoomLastMessages,
  getRoomMessages,
  getToken,
  hasSessionRoomAccess,
  hasUnlockedRoomGate,
  inspectRoomChannel,
} from './pocket-auth'
import {
  isOpenBigRoom,
  prepareBigRoomAlert,
  smallAlertReady,
  unlockedSmallChannel,
  verifySmallAlert,
} from './pocket-room-alert-prefs'
import {
  ACCESS_DENIED_COOLDOWN_MS,
  clearChannelFailure,
  discoverSmallChannels,
  dropSmallChannelByChannelId,
  ensureChannels,
  healChannelOwners,
  isChannelGone,
  isClosedSmallChannelId,
  isPermissionDenied,
  isSmallChannelId,
  noteChannelFailure,
  recheckExpiredChannels,
  recheckStaleChannels,
  SMALL_CHANNEL_ERROR_COOLDOWN_MS,
} from './pocket-room-registry'
import {
  beginEntryPage,
  completeEntryPage,
  countableMessages,
  countNewer,
  markAllChannelsRead,
  markChannelRead,
  recordRealtimePush,
  resetReadMarkState,
} from './pocket-unread-marks'
import {
  accessDeniedUntil,
  activeAccountId,
  aggregate,
  alignPending,
  clearAccountUnread,
  closedChannels,
  getAccountRevision,
  getCurrentAccountId,
  getLatestPreviews,
  getProbeRound,
  lastProbeAt,
  markEpoch,
  nextProbeRound,
  pendingInitialAt,
  persist,
  previewSignature,
  publish,
  resetPendingInitialTime,
  sameSnapshot,
  setLatestPreviews,
  setActiveAccount as setStoredAccount,
  setUnreadAlertHooks,
  snapshot,
  stableAnnouncements,
  store,
  trayRoomLabel,
} from './pocket-unread-store'
import { RoomAlerts } from './room-alerts'
import { startRoomStats, stopRoomStats } from './room-stats'

let alerts: RoomAlerts | undefined
let alertFocused = () => false
let alertFollows: Set<number> | undefined
const livePreviews = new Map<string, PocketRoomLastMessage>()
let previewTimer: ReturnType<typeof setTimeout> | undefined
let refreshTimer: ReturnType<typeof setTimeout> | undefined

interface PendingProbe {
  reason: 'queue' | 'reconnect' | 'permission' | 'initial'
  page?: { serverId: string, epoch: number, messages: PocketRoomMessage[], entry?: EntryPage }
}

// 重连补拉失败留给下一轮。初次探测仅在本轮批量预览和排队期间接收前台结果。
const catchUp = new Map<string, PendingProbe>()
const initialProbes = new Map<string, PendingProbe>()

function pendingProbe(channelId: string): PendingProbe | undefined {
  return catchUp.get(channelId) ?? initialProbes.get(channelId)
}

setUnreadAlertHooks({ reset: resetAlerts, refresh: refreshAlertTargets })

/** 同步关注与频道目录。仅对没有实时覆盖或需要恢复的频道检查消息。 */
const POLL_MS = 60_000
/** 常态轮最多拉取的房间消息列表数：一页几十 KB，关注多时按 lastProbeAt 轮转摊平（见 tick） */
const MAX_MESSAGE_PROBES = 12
/**
 * 首轮名额：lastProbeAt 只在本进程内，重启后全空，按常态名额排队会让排在后面的房间等上好几分钟
 * （关注 60 人 ≈ 6 轮 ≈ 6 分钟）。首轮一次拉够，之后照常按 12 个轮转。
 */
const BOOT_MAX_MESSAGE_PROBES = 60
/** 消息列表并发上限：一轮最多 12 个房间，分 3 路拉完 */
const PROBE_CONCURRENCY = 3
/** 首轮并发：名额放宽后仍要限速，避免开屏瞬间打出几十个列表请求 */
const BOOT_PROBE_CONCURRENCY = 6
/** 小房间探测的轮次间隔（每 N 轮≈5 分钟，大房间每轮照常）：跳过的不推进 seenKey，下轮补上 */
const SMALL_PROBE_EVERY_ROUNDS = 5
/** 有未读却超过这么久没探测的频道强制补探一次：触发锚在频道停更后会冻住，未读会挂在旧计数上 */
const STALE_UNREAD_PROBE_MS = 30 * 60 * 1000

let timer: NodeJS.Timeout | null = null
/** 同一会话只跑一轮，换号或重新登录不必等待旧请求返回。 */
let tickingRevision: number | undefined
/** 合并在途和防抖期间的补查。普通刷新优先于首订校对。 */
let pendingTick: 'regular' | 'subscription' | undefined

/** 待探测的房间：channelId + serverId + 本轮预览里的身份键（探测成功后用它推进触发锚） */
interface ProbeCandidate {
  smallOwner?: number
  channelId: string
  serverId: string
  previewKey: string
  /** 预览里的最新消息时刻：首轮没有 lastProbeAt 可轮转，按它从新到旧排（对齐/补探填 0） */
  previewTime: number
}

/** 拉取消息列表计数；常态名额（MAX_MESSAGE_PROBES）按「上次探测时刻」轮转，被挤掉的本轮不推进触发锚 */
async function probeChannels(candidates: ProbeCandidate[], concurrency = PROBE_CONCURRENCY): Promise<boolean> {
  const revision = getAccountRevision()
  const data = store()
  let dirty = false
  await mapWithConcurrency(candidates, concurrency, async ({ channelId, serverId, previewKey, previewTime, smallOwner }) => {
    if (revision !== getAccountRevision())
      return
    if (isClosedSmallChannelId(channelId))
      return
    const epoch = markEpoch.get(channelId) ?? 0
    lastProbeAt.set(channelId, Date.now())
    try {
      // 权限复核出错时，补漏也须先复核成功。重启时不能沿用上次运行的小房间解锁结果。
      const request = pendingProbe(channelId)
      initialProbes.delete(channelId)
      const checkGate = request?.reason === 'permission'
        || (smallOwner && (data.smallChannels[smallOwner]?.gate || !hasUnlockedRoomGate(serverId, channelId, smallOwner)))
      if (checkGate) {
        const state = await inspectRoomChannel(channelId)
        if (revision !== getAccountRevision() || (smallOwner && data.smallChannels[smallOwner]?.channelId !== channelId))
          return
        if (state.status !== 'ok' || state.closed) {
          resetPendingInitialTime(channelId)
          if (state.status === 'gated' && state.gate.status === 403)
            accessDeniedUntil.set(channelId, Date.now() + ACCESS_DENIED_COOLDOWN_MS)
          return
        }
        if (state.permission.channelId !== channelId || (state.permission.serverId && state.permission.serverId !== serverId)
          || (smallOwner && !hasUnlockedRoomGate(serverId, channelId, smallOwner))) {
          return
        }
      }
      // 复核门禁、已读对齐、预览更新或再次掉线均需要新页。
      const shared = request?.page
      if (request)
        delete request.page
      const covered = shared && !checkGate && shared.serverId === serverId && shared.epoch === epoch
        && (request?.reason === 'initial' || alerts?.isRealtime(channelId))
        && (shared.messages[0]?.msgTime ?? 0) >= previewTime
        && !alignPending.has(channelId) && hasSessionRoomAccess(serverId, channelId)
      const { messages } = covered ? shared : await getRoomMessages(channelId, serverId, 0, 'member')
      // 探测在途期间发生了 markRead：本轮结果基于旧水位，放弃写回以免已读复活
      if (revision !== getAccountRevision() || (markEpoch.get(channelId) ?? 0) !== epoch || !hasSessionRoomAccess(serverId, channelId))
        return
      accessDeniedUntil.delete(channelId)
      if (clearChannelFailure(channelId))
        dirty = true
      alerts?.reconcile(channelId, messages)
      const list = countableMessages(messages)
      const newest = list[0]
      let mark = data.readMarks[channelId]
      // 新推送可能比 HTTP 副本更新，不能用旧页抹掉它的计数。
      const previous = data.unreadChannels[channelId]
      if (previous?.pushed && (newest?.msgTime ?? 0) < previous.latestTime && Date.now() - previous.latestTime < POLL_MS)
        return
      // 首订可能在初始化请求途中成功。旧页可以建立初始水位，不能清掉之后才排入的补查。
      if (request === catchUp.get(channelId))
        catchUp.delete(channelId)
      const discoveredAt = pendingInitialAt.get(channelId)
      // 首次读取可能已排队多轮。仅在确认可读后使用发现时间，把等待期间的发言计入未读。
      if (!mark && typeof discoveredAt === 'number' && newest && newest.msgTime > discoveredAt && !alignPending.has(channelId)) {
        mark = { msgTime: discoveredAt, msgIdServer: '' }
        data.readMarks[channelId] = mark
      }
      if (!mark || alignPending.has(channelId)) {
        // 首见锚定 / 上一轮 markRead 对齐失败：把水位推到当下，本轮不计未读
        if (newest)
          data.readMarks[channelId] = { msgTime: newest.msgTime, msgIdServer: newest.msgIdServer }
        // 已确认首页为空，交接期间的首条发言也要计入未读。
        else if (!mark && alerts && !alignPending.has(channelId))
          data.readMarks[channelId] = { msgTime: 0, msgIdServer: '' }
        data.unreadChannels[channelId] = { count: 0, latestTime: newest?.msgTime ?? 0 }
        alignPending.delete(channelId)
        debug('[pocket-unread] 锚定已读水位', channelId, '=', mark?.msgTime ?? '-', '->', newest?.msgTime ?? '-')
      }
      else {
        const count = countNewer(list, mark)
        data.unreadChannels[channelId] = { count, latestTime: newest?.msgTime ?? mark.msgTime }
        if (count > 0)
          debug('[pocket-unread] 计未读（消息列表数条数）', channelId, '=', count)
      }
      if (data.readMarks[channelId])
        pendingInitialAt.delete(channelId)
      // 触发锚只在探测成功后推进（预览缺条时保留旧锚，下一轮再触发）
      if (previewKey)
        data.seenKeys[channelId] = previewKey
      dirty = true
    }
    catch (error) {
      if (revision !== getAccountRevision() || error instanceof RoomAccessChangedError)
        return
      // token 失效上抛：整轮放弃；其余失败不推进触发锚，下一轮重试同一频道
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      // 限流与网络故障不说明频道失效，不撤销归属或实时订阅。
      if (isTemporaryRoomFailure(error))
        return
      // 小房间频道已被房主更新：作废归属，下一轮自愈重新发现，
      // 否则每轮都要对着死频道重打一次请求
      if (isChannelGone(error) && dropSmallChannelByChannelId(channelId))
        return
      // 门禁拒绝（鸡腿 / 贡献 / 守护…）或「暂无权限访问该频道」不是「频道坏了」：频道活着只是
      // 本账号进不去，作废重解析也换不来能读的频道。不吃失败额度，改进入冷却期
      if (isPermissionDenied(error)) {
        resetPendingInitialTime(channelId)
        accessDeniedUntil.set(channelId, Date.now() + ACCESS_DENIED_COOLDOWN_MS)
        refreshAlertTargets()
        debug('[pocket-unread] 暂无权限访问频道，进入冷却', channelId, error instanceof Error ? error.message : String(error))
        return
      }
      // 小房间（门禁频道）走短冷却重试，不参与大房间失败计数，也只打单行日志避免刷堆栈
      if (isSmallChannelId(channelId)) {
        accessDeniedUntil.set(channelId, Date.now() + SMALL_CHANNEL_ERROR_COOLDOWN_MS)
        log('[pocket-unread] 拉取小房间消息失败，短冷却重试', channelId, error instanceof Error ? error.message : String(error))
        return
      }
      // 大房间：成员换房 / 关房后旧频道会一直失败，连续失败达上限即作废重解析
      if (noteChannelFailure(channelId))
        dirty = true
      log('[pocket-unread] 拉取房间消息失败（下一轮重试）', channelId, error instanceof Error ? error.message : String(error))
    }
  })
  return dirty
}

/** 单轮检测：登录态 → 关注名单 → 频道补齐 → 批量预览（触发）→ 拉列表计数 → 未归属频道自愈 */
async function tick(subscriptionCheck = false): Promise<void> {
  const revision = getAccountRevision()
  if (tickingRevision === revision)
    return
  tickingRevision = revision
  const recoveries = new Map(catchUp)
  try {
    const startedAt = performance.now()
    let phaseAt = startedAt
    let resolveMs = 0
    let previewMs = 0
    let probeMs = 0
    let maintainMs = 0
    let staleMs = 0
    let recheckMs = 0
    let healMs = 0
    let discoverMs = 0
    let persistMs = 0
    const lap = () => {
      const now = performance.now()
      const elapsed = Math.round(now - phaseAt)
      phaseAt = now
      return elapsed
    }
    const data = store()

    // 未登录：未读与水位/触发锚都是账号相关状态，一并清空（与登出同一条路径）
    if (!getToken()) {
      debug('[pocket-unread] 未登录，跳过本轮检测并清空账号状态')
      clearAccountUnread()
      return
    }
    // 屏蔽优先（本地可见性偏好，与关注正交）：被屏蔽成员从关注名单剔除——既不该计数，也不该占
    // 解析名额；剔除后 ensureChannels 顺带清掉它们的缓存与未读，走的正是「取关清理」那条路径。
    const pocketIds = await getFollowedIds()
    if (revision !== getAccountRevision())
      return
    const blockedIds = new Set(Database.instance().getMemberFlagIds('blocked'))
    const localIds = Database.instance().getMemberFlagIds('followed')
    const followedIds = mergeFollowedIds(pocketIds, localIds, id => blockedIds.has(id)).ids
    // 渲染层房间页按两者并集建，这里必须同口径，否则只在本地关注的成员「房间页看得到、
    // 未读与小房间却永远没有」。
    const pocketSet = new Set(pocketIds)
    alertFollows = pocketSet
    const { dirty: channelDirty, unreadChanged: unfollowChanged } = await ensureChannels(followedIds)
    if (revision !== getAccountRevision())
      return
    refreshAlertTargets()
    resolveMs = lap()
    let dirty = channelDirty

    // serverId 去重（同一 team server 下多个成员频道）；channelId → userId 反查
    // 大房间与小房间（暗号频道）都挂在成员名下，小房间新消息同样计入该成员未读
    const serverIds = new Set<string>()
    const channelOwner = new Map<string, string>()
    const channelServer = new Map<string, string>()
    for (const [userId, channel] of Object.entries(data.channels)) {
      if (!channel.channelId)
        continue
      serverIds.add(channel.serverId)
      channelOwner.set(channel.channelId, userId)
      channelServer.set(channel.channelId, channel.serverId)
    }
    for (const [userId, channel] of Object.entries(data.smallChannels)) {
      if (!channel.channelId)
        continue
      serverIds.add(channel.serverId)
      channelOwner.set(channel.channelId, userId)
      channelServer.set(channel.channelId, channel.serverId)
    }
    if (!serverIds.size) {
      const previewsCleared = getLatestPreviews().length > 0
      setLatestPreviews([])
      if (dirty || unfollowChanged)
        persist()
      if (unfollowChanged || previewsCleared)
        publish()
      return
    }

    // 同一个 server 可挂多个房间。只查询缺少实时覆盖的 server，并保留健康频道的实时预览。
    const fallback = new Set<string>()
    const fallbackServers = new Set<string>()
    let deferredAnnouncements = 0
    const announcements = new Map<string, string>()
    const smallRound = !subscriptionCheck && getProbeRound() % SMALL_PROBE_EVERY_ROUNDS === 0
    for (const [id, serverId] of channelServer) {
      if (alerts?.isRealtime(id) && !catchUp.has(id) && !alignPending.has(id))
        continue
      const small = data.smallChannels[channelOwner.get(id) ?? '']
      if (alerts && small?.channelId === id && (small.closed || (small.gate && small.gate !== 'unknown')))
        continue
      // 官方只读公告不会订阅。连续两次命中已探测的预览后，与小房间五轮补查对齐。
      // 不影响同 server 主频道断线、首订补查及手动已读对齐。
      if (small?.channelId === id && small.serverType === 2 && small.channelPocketType === 1
        && small.hasMsgBoard === false && small.closed === false && !small.gate
        && !catchUp.has(id) && !alignPending.has(id) && !pendingInitialAt.has(id)
        && data.readMarks[id] && data.seenKeys[id]) {
        announcements.set(id, serverId)
        if (!smallRound && stableAnnouncements.get(id) === 2)
          continue
      }
      else {
        stableAnnouncements.delete(id)
      }
      fallback.add(id)
      fallbackServers.add(serverId)
      if (!lastProbeAt.has(id) && !catchUp.has(id) && !accessDeniedUntil.has(id))
        initialProbes.set(id, { reason: 'initial' })
    }
    // 同服其他频道需要查询时，直接使用这次回包，不额外发请求。
    for (const [id, serverId] of announcements) {
      if (fallbackServers.has(serverId))
        fallback.add(id)
      else
        deferredAnnouncements++
    }
    let lastMessages: PocketRoomLastMessage[] = []
    if (fallbackServers.size) {
      try {
        // 首订补查不能复用订阅前开始的批量预览。
        const checkSubscriptions = [...recoveries.values()].some(request => request.reason === 'queue')
        lastMessages = await getRoomLastMessages([...fallbackServers], checkSubscriptions)
      }
      catch (error) {
        // 预览接口失败不能阻断首次读权限确认或断线补漏。沿用上次的预览。
        if (!alerts || (error instanceof Error && error.message.includes('登录已过期')))
          throw error
        fallback.clear()
        debug('[pocket-unread] 批量预览暂不可用，继续同步频道', String(error))
      }
    }
    if (revision !== getAccountRevision())
      return
    previewMs = lap()
    const pending = new Map<string, ProbeCandidate>()
    const unchangedAnnouncements = new Set<string>()
    for (const item of lastMessages) {
      if (!fallback.has(item.channelId))
        continue
      const msgKey = item.msgKey || `${item.msgTime}:${item.msgContent}`
      const serverId = item.serverId || channelServer.get(item.channelId) || ''
      // serverId 缺失（jump 回包没给全）时拉不了列表，跳过以免每轮打一次注定失败的请求
      if (!serverId)
        continue
      const seenKey = data.seenKeys[item.channelId]
      if (seenKey === undefined || seenKey !== msgKey) {
        pending.set(item.channelId, { channelId: item.channelId, serverId, previewKey: msgKey, previewTime: item.msgTime })
      }
      else if (announcements.has(item.channelId)) {
        unchangedAnnouncements.add(item.channelId)
      }
      else if (recoveries.get(item.channelId)?.reason === 'queue' && recoveries.get(item.channelId) === catchUp.get(item.channelId)) {
        // 仅本轮开始前已订阅的频道可以按未变的预览键跳过整页查询。
        catchUp.delete(item.channelId)
      }
    }
    // 预览缺失、查询失败或内容变化均恢复常规检查。预览变更当轮就补消息页。
    for (const [id, serverId] of announcements) {
      if (!fallbackServers.has(serverId))
        continue
      if (unchangedAnnouncements.has(id) && !pending.has(id))
        stableAnnouncements.set(id, Math.min(2, (stableAnnouncements.get(id) ?? 0) + 1))
      else
        stableAnnouncements.delete(id)
    }
    // 已确认访问权限不代表已经建立水位。没有预览、首订未完成时也必须重排未完成的初始化。
    for (const id of pendingInitialAt.keys()) {
      if (!channelServer.has(id) || data.readMarks[id])
        pendingInitialAt.delete(id)
    }
    // 访问确认按关注频道进行，与是否弹通知无关。门禁与消息页读权限分别确认。
    if (alerts) {
      for (const [key, c] of Object.entries(data.channels)) {
        if (c.channelId && !pending.has(c.channelId) && !closedChannels.has(c.channelId) && !c.closed && c.hasMsgBoard !== false
          && (pendingInitialAt.has(c.channelId) || accessDeniedUntil.has(c.channelId) || !hasSessionRoomAccess(c.serverId, c.channelId))) {
          pending.set(c.channelId, { channelId: c.channelId, serverId: c.serverId, previewKey: '', previewTime: 0 })
        }
        const small = data.smallChannels[key]
        if (!small?.channelId || small.closed || small.hasMsgBoard === false
          || (small.gate && small.gate !== 'unknown') || (!pendingInitialAt.has(small.channelId) && smallAlertReady(Number(key)))) {
          continue
        }
        const { channelId, serverId } = small
        const probe = pending.get(channelId) ?? { channelId, serverId, previewKey: '', previewTime: 0 }
        pending.set(channelId, { ...probe, smallOwner: Number(key) })
      }
    }
    // 对齐挂起的频道即使预览没回条也要探测（水位还欠着）
    for (const channelId of [...alignPending, ...catchUp.keys()]) {
      if (pending.has(channelId))
        continue
      const serverId = channelServer.get(channelId)
      if (serverId)
        pending.set(channelId, { channelId, serverId, previewKey: '', previewTime: 0 })
    }

    // 补探：频道停更后预览键不再变化，计数会冻在旧值上，有未读又久未探测的一律重探一次
    // （频道已无内容时这一探会把计数归零）。同时记下这些频道——停更也可能是成员换房（见下）。
    const staleBefore = Date.now() - STALE_UNREAD_PROBE_MS
    const staleChannels = new Set<string>()
    for (const [channelId, entry] of Object.entries(data.unreadChannels)) {
      if (entry.count <= 0 || pending.has(channelId) || alerts?.isRealtime(channelId))
        continue
      if ((lastProbeAt.get(channelId) ?? 0) > staleBefore)
        continue
      const serverId = channelServer.get(channelId)
      // previewKey 留空：补探不推进触发锚，只重算计数
      if (serverId) {
        pending.set(channelId, { channelId, serverId, previewKey: '', previewTime: 0 })
        staleChannels.add(channelId)
      }
    }

    // 小房间降频：非小房间轮次把已探过的小房间从队列摘掉（不推进 seenKey，留给下一轮）
    // 首订额外补查不推进其他小房间的五轮复核周期。
    const round = subscriptionCheck ? -1 : nextProbeRound()
    // 本进程内的首轮（lastProbeAt 全空、轮转没有依据）：名额与并发放宽，一次拉够
    const bootRound = round === 0
    const smallChannelIds = new Set(Object.values(data.smallChannels).map(channel => channel.channelId))
    // 从未探测过（刚发现）或已读对齐挂起（alignPending）的小房间不降频：都要尽快锚定 / 补对齐
    if (!smallRound) {
      for (const channelId of [...pending.keys()]) {
        if (smallChannelIds.has(channelId) && !announcements.has(channelId) && lastProbeAt.has(channelId)
          && !alignPending.has(channelId) && !catchUp.has(channelId)) {
          pending.delete(channelId)
        }
      }
    }

    // 冷却到期只允许重试，成功读到消息页才解除限制。名额不足或超时都不能直接恢复提醒。
    const now = Date.now()
    for (const channelId of [...pending.keys()]) {
      const until = accessDeniedUntil.get(channelId)
      const owner = channelOwner.get(channelId)
      const small = owner && smallChannelIds.has(channelId) ? data.smallChannels[owner] : undefined
      if ((until !== undefined && until > now) || (alerts && small?.gate && small.gate !== 'unknown'))
        pending.delete(channelId)
    }

    // 批量重连和启动一样有积压，放宽单轮覆盖量，但重连仍使用正常并发。
    const probeLimit = bootRound || catchUp.size > MAX_MESSAGE_PROBES ? BOOT_MAX_MESSAGE_PROBES : MAX_MESSAGE_PROBES
    const probes = [...pending.values()]
      // 首轮没有 lastProbeAt 可轮转：按预览时间从新到旧，先点亮房间里最上面那几行
      .sort(bootRound
        ? (a, b) => b.previewTime - a.previewTime
        : (a, b) => (lastProbeAt.get(a.channelId) ?? 0) - (lastProbeAt.get(b.channelId) ?? 0))
      .slice(0, probeLimit)
    if (pending.size > probes.length)
      debug('[pocket-unread] 本轮房间超出名额，顺延下一轮：', pending.size, '->', probes.length)
    const probeConcurrency = bootRound ? BOOT_PROBE_CONCURRENCY : PROBE_CONCURRENCY
    if (probes.length && await probeChannels(probes, probeConcurrency))
      dirty = true
    if (revision !== getAccountRevision())
      return
    refreshAlertTargets()
    probeMs = lap()

    // 只校对本轮入选的补探，避免未入选或已被门禁拦截的频道触发额外 jump。
    const staleToCheck = probes.map(probe => probe.channelId)
      .filter(id => staleChannels.has(id) && !accessDeniedUntil.has(id))
    if (await recheckStaleChannels(staleToCheck, channelOwner, revision))
      dirty = true
    if (revision !== getAccountRevision())
      return
    staleMs = lap()

    if (await recheckExpiredChannels(revision))
      dirty = true
    if (revision !== getAccountRevision())
      return
    recheckMs = lap()

    // 归属补全先于聚合：heal 处理 lastMsgList 里的未登记频道，discover 枚举频道列表补上
    // 「还没人说话、不在 lastMsgList 里」的新建小房间。两者都可能改变成员→频道归属
    const healed = await healChannelOwners(lastMessages, new Set(channelOwner.keys()), followedIds)
    if (revision !== getAccountRevision())
      return
    if (healed.changed)
      dirty = true
    // 关闭频道集合与未读计数无关，需单独触发快照广播
    const closedChanged = healed.closedChanged
    healMs = lap()
    if (await discoverSmallChannels(undefined, false, lastMessages))
      dirty = true
    if (revision !== getAccountRevision())
      return
    discoverMs = lap()
    maintainMs = staleMs + recheckMs + healMs + discoverMs

    // 立即给新发现的频道补齐权限和水位。小房间经常没有批量预览条目。
    let probeCount = probes.length
    if (bootRound || alerts) {
      const tail: ProbeCandidate[] = []
      for (const [key, channel] of [...Object.entries(data.channels), ...Object.entries(data.smallChannels)]) {
        const { channelId, serverId } = channel
        if (!channelId || !serverId || channelServer.has(channelId))
          continue
        const small = data.smallChannels[key]
        const smallOwner = alerts && small === channel ? Number(key) : undefined
        if (alerts && (channel.closed || channel.hasMsgBoard === false || closedChannels.has(channelId)
          || (smallOwner && small.gate && small.gate !== 'unknown'))) {
          continue
        }
        // 即使名额用完，也要登记其余频道。下轮仍共享正常探测预算和门禁检查。
        if (alerts && !data.readMarks[channelId] && !pendingInitialAt.has(channelId))
          pendingInitialAt.set(channelId, accessDeniedUntil.has(channelId) ? null : Date.now())
        if (tail.length >= probeLimit - probeCount || (accessDeniedUntil.get(channelId) ?? 0) > Date.now())
          continue
        tail.push({ channelId, serverId, previewKey: '', previewTime: 0, smallOwner })
      }
      const tailStartedAt = performance.now()
      probeCount += tail.length
      if (tail.length && await probeChannels(tail, probeConcurrency))
        dirty = true
      if (revision !== getAccountRevision())
        return
      probeMs += Math.round(performance.now() - tailStartedAt)
    }

    // 按成员聚合（大房间 + 小房间都记在成员头上）并与旧快照比对
    let unreadChanged = false
    const aggregated = aggregate()
    if (!sameSnapshot(aggregated, data.unread)) {
      data.unread = aggregated
      unreadChanged = true
    }

    // 未读累加也必须落盘：dirty 只覆盖频道解析/触发锚，不含计数路径，漏了会「重启丢未读」；
    // 取关清理同属结构变化，一并落盘并广播
    const persistStartedAt = performance.now()
    if (dirty || unreadChanged || unfollowChanged)
      persist()
    refreshAlertTargets()
    const previews = new Map<string, PreviewMessage>(lastMessages.map(item => [item.channelId, item]))
    for (const item of getLatestPreviews()) {
      if (channelServer.has(item.channelId) && !fallback.has(item.channelId))
        previews.set(item.channelId, item)
    }
    for (const [id, preview] of livePreviews) {
      if (!channelServer.has(id) || (fallback.has(id) && Date.now() - preview.msgTime > POLL_MS)) {
        livePreviews.delete(id)
        continue
      }
      if ((previews.get(id)?.msgTime ?? 0) < preview.msgTime)
        previews.set(id, preview)
    }
    // 批量接口可能包含本轮刚发现的小房间，只让它参与计数和频道发现。
    for (const small of Object.values(data.smallChannels))
      previews.delete(small.channelId)
    const nextPreviews = [...previews.values()]
    const previewChanged = previewSignature(nextPreviews) !== previewSignature(getLatestPreviews())
    setLatestPreviews(nextPreviews)
    if (unreadChanged || unfollowChanged || closedChanged || previewChanged)
      publish()
    persistMs = Math.round(performance.now() - persistStartedAt)
    perfLog('room-unread', {
      totalMs: Math.round(performance.now() - startedAt),
      resolveMs,
      previewMs,
      probeMs,
      maintainMs,
      staleMs,
      recheckMs,
      healMs,
      discoverMs,
      persistMs,
      followed: followedIds.length,
      servers: serverIds.size,
      previewServers: fallbackServers.size,
      deferredAnnouncements,
      previews: lastMessages.length,
      probes: probeCount,
      pending: pending.size,
      unread: snapshot().total,
    })
  }
  catch (error) {
    // token 失效 / 网络异常：registry 冻结等下一轮，未读不丢
    log('[pocket-unread] 未读检测本轮跳过', error)
  }
  finally {
    // 本轮失败或排队未轮到时只保留补拉需求，不跨轮持有正文。轮中发生的新重连另算。
    for (const request of recoveries.values())
      delete request.page
    if (tickingRevision === revision) {
      initialProbes.clear()
      tickingRevision = undefined
      flushPendingTick()
    }
  }
}

// ===== 对渲染层暴露（对端：register-pocket-ipc.ts） =====

function resetAlerts(): void {
  stopRoomStats()
  alerts?.reset()
  alertFollows = undefined
  resetReadMarkState()
  clearTimeout(refreshTimer)
  refreshTimer = undefined
  pendingTick = undefined
  catchUp.clear()
  initialProbes.clear()
  clearTimeout(previewTimer)
  previewTimer = undefined
  livePreviews.clear()
  stableAnnouncements.clear()
}

function flushPendingTick(): void {
  if (!timer || tickingRevision === getAccountRevision() || refreshTimer || !pendingTick)
    return
  const subscriptionCheck = pendingTick === 'subscription'
  pendingTick = undefined
  if (!subscriptionCheck || catchUp.size)
    void tick(subscriptionCheck)
}

/** 合并批量关注变更和一批恢复事件，避免逐频道重跑目录查询。 */
function scheduleRefresh(subscriptionCheck = false): void {
  if (!timer)
    return
  if (!subscriptionCheck || !pendingTick)
    pendingTick = subscriptionCheck ? 'subscription' : 'regular'
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    flushPendingTick()
  }, 1000)
}

export function roomFollowsChanged(): void {
  if (!timer)
    return
  refreshAlertTargets()
  scheduleRefresh()
}

export function installRoomAlerts(ports: Omit<AlertPorts, 'preview' | 'allowed' | 'prepare' | 'catchUp'>, focused: () => boolean): void {
  alertFocused = focused
  alerts = new RoomAlerts({
    ...ports,
    allowed: alertAllowed,
    prepare: target => target.kind === 'small' ? verifySmallAlert(target) : prepareBigRoomAlert(target.userId),
    preview: updateAlertPreview,
    catchUp: ({ serverId, channelId }, reason) => {
      // 多次中断合并，不能被较晚的普通重连降级为免复核补拉。
      detachPendingRoomPages(serverId, channelId)
      if (catchUp.get(channelId)?.reason !== 'permission')
        catchUp.set(channelId, { reason })
      if (reason !== 'queue')
        markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
      scheduleRefresh(reason === 'queue')
    },
  }, focused)
}

function alertAllowed(target: AlertTarget, directory?: { followed: Set<number>, blocked: Set<number>, smallIds: Set<string> }): boolean {
  const { serverId, channelId, userId, kind } = target
  const c = kind === 'small' ? store().smallChannels[userId] : store().channels[userId]
  if (!getCurrentAccountId() || getCurrentAccountId() !== activeAccountId() || String(userId) === getAuthState().userId
    || c?.channelId !== channelId || c.serverId !== serverId || !hasSessionRoomAccess(serverId, channelId)) {
    return false
  }
  const readable = kind === 'small'
    ? !!unlockedSmallChannel(userId)
    : isOpenBigRoom(c) && !(directory?.smallIds.has(channelId) ?? isSmallChannelId(channelId))
  if (!readable)
    return false
  const blocked = directory?.blocked.has(userId) ?? Database.instance().getMemberFlagIds('blocked').includes(userId)
  return !blocked && (!!alertFollows?.has(userId) || (directory?.followed.has(userId) ?? Database.instance().getMemberFlagIds('followed').includes(userId)))
}

/** 用户主动读取普通消息首页成功，也可结束该频道的后台冷却。 */
export function confirmRoomPage(serverId: string, channelId: string): void {
  stableAnnouncements.delete(channelId)
  if (hasSessionRoomAccess(serverId, channelId))
    accessDeniedUntil.delete(channelId)
  refreshAlertTargets()
}

/** 窗口始终立即读最新页。只把同一轮可用的结果交给待执行的补拉和进房已读。 */
export async function getWindowRoomPage(
  sender: RoomWindow,
  channelId: string,
  serverId: string,
  scope: RoomMessageScope = 'member',
): Promise<PocketRoomMessages> {
  const unread = store().unreadChannels[channelId]
  const revision = getAccountRevision()
  const epoch = markEpoch.get(channelId) ?? 0
  const request = pendingProbe(channelId)
  const canShare = request?.reason === 'initial' || request?.reason === 'reconnect' || request?.reason === 'queue'
  const entry = beginEntryPage(sender, channelId, serverId, epoch, unread, scope === 'member' && Boolean(unread?.count || canShare) && !unread?.pushed)

  const page = await getRoomMessages(channelId, serverId, 0, scope)
  if (revision !== getAccountRevision())
    throw new RoomAccessChangedError()
  confirmRoomPage(serverId, channelId)
  if (scope !== 'member' || (markEpoch.get(channelId) ?? 0) !== epoch || !hasSessionRoomAccess(serverId, channelId))
    return page
  if (canShare && request === pendingProbe(channelId) && (request.reason === 'initial' || alerts?.isRealtime(channelId))) {
    request.page = { serverId, epoch, messages: page.messages, entry }
  }
  completeEntryPage(sender, entry, channelId, unread, page.messages)
  return page
}

export function refreshAlertTargets(): void {
  if (!alerts || !alertFollows || !getCurrentAccountId())
    return
  const targets: AlertTarget[] = []
  const data = store()
  // 广播一次快照只扫描一次名单。实际投递时仍会重新校验，避免取关或屏蔽后泄漏。
  const directory = {
    followed: new Set(Database.instance().getMemberFlagIds('followed')),
    blocked: new Set(Database.instance().getMemberFlagIds('blocked')),
    smallIds: new Set(Object.values(data.smallChannels).map(channel => channel.channelId)),
  }
  for (const key of Object.keys(data.channels)) {
    const prefs = data.alerts[key]
    const userId = Number(key)
    const visitor = !alertFollows.has(userId)
    for (const kind of ['room', 'small'] as const) {
      const channel = kind === 'small' ? data.smallChannels[key] : data.channels[key]
      const room = kind === 'small' ? !!prefs?.small : !!prefs?.room
      const live = kind === 'room' && !!prefs?.live
      if (!channel?.channelId)
        continue
      const target = { kind, room, live, userId, serverId: channel.serverId, channelId: channel.channelId, visitor }
      if (alertAllowed(target, directory))
        targets.push(target)
    }
  }
  const channels = new Set(targets.map(t => t.channelId))
  for (const channelId of catchUp.keys()) {
    if (!channels.has(channelId))
      catchUp.delete(channelId)
  }
  // 已开启提醒的频道优先占后台名额，其余频道排在后面。
  targets.sort((a, b) => Number(b.room || b.live) - Number(a.room || a.live))
  alerts.sync(targets)
}

export function removeAlertFollow(userId: number): void {
  alertFollows?.delete(userId)
  roomFollowsChanged()
}

export function confirmAlertLive(live: PocketLiveAlert): void {
  alerts?.confirm(live)
}

function updateAlertPreview(target: AlertTarget, message: PocketRoomMessage): void {
  const { channelId, serverId, userId } = target
  recordRealtimePush(target, message, alertFocused())
  // 小房间只同步计数，不把私密正文放进全局预览快照。
  if (target.kind === 'room') {
    const preview: PocketRoomLastMessage = {
      serverId,
      channelId,
      msgTime: message.msgTime,
      msgKey: message.msgIdServer || message.msgIdClient,
      starName: trayRoomLabel(userId, []),
      msgContent: message.bodys,
      unreadCount: null,
    }
    if ((livePreviews.get(channelId)?.msgTime ?? 0) <= message.msgTime) {
      livePreviews.set(channelId, preview)
      setLatestPreviews([preview, ...getLatestPreviews().filter(item => item.channelId !== channelId)])
    }
  }
  // 短时间内的连续发言共用一次未读快照、落盘和托盘菜单刷新。
  if (!previewTimer) {
    previewTimer = setTimeout(() => {
      previewTimer = undefined
      persist()
      publish()
    }, 300)
  }
}

/** 全量未读快照（启动时回取一次；后续变化走 pocketUnreadBatch 事件） */
export function getState(): PocketUnreadBatch {
  return snapshot()
}

export async function markRead(userId: number, target: 'room' | 'small' = 'room', entryWindow?: RoomWindow): Promise<PocketRoomReadMark | null> {
  alerts?.markRead(userId, target)
  return markChannelRead(userId, target, entryWindow, channelId => ({
    permissionPending: catchUp.get(channelId)?.reason === 'permission',
    acceptSharedEntry: (entry, nextEpoch) => {
      const shared = pendingProbe(channelId)?.page
      if (shared?.entry !== entry)
        return false
      shared.epoch = nextEpoch
      return true
    },
  }))
}

export async function markAllRead(): Promise<PocketMarkAllReadResult> {
  alerts?.markRead()
  return markAllChannelsRead()
}

// ===== 生命周期（对端：app.ts） =====

/** 登录或切换账号后立即同步关注和订阅，不等下一次定时轮询。 */
export function setActiveAccount(accountId: string | null, force = false, clearUnread = false, identity?: AccountIdentityChange): void {
  const revision = getAccountRevision()
  setStoredAccount(accountId, force, clearUnread, identity)
  if (timer && revision !== getAccountRevision() && accountId && accountId === activeAccountId()) {
    startRoomStats(() => alerts?.onlineCount() ?? 0)
    void tick()
  }
}

/** 启动关注订阅并恢复离线未读，之后定期同步目录和兜底频道。 */
export function startPocketUnread(): void {
  if (timer)
    return
  // 首次启动：按当前激活账号挂载对应未读文件（登录态此前已 ensureAuthLoaded）
  if (!getCurrentAccountId())
    setActiveAccount(activeAccountId())
  if (getCurrentAccountId())
    startRoomStats(() => alerts?.onlineCount() ?? 0)
  timer = setInterval(() => void tick(), POLL_MS)
  // 启动先发布一次持久化快照，重启后角标不用等第一轮网络轮询才恢复
  publish()
  if (tickingRevision === getAccountRevision())
    pendingTick = 'regular'
  else
    void tick()
  log('[pocket-unread] 未读检测已启动')
}

export function stopPocketUnread(): void {
  resetAlerts()
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

export {
  getRoomAlertMembers,
  isKnownBigRoom,
  prepareBigRoomAlert,
  rememberBigRoomNames,
  roomAlertTitle,
  setRoomAlerts,
  smallAlertChannel,
  smallAlertReady,
} from './pocket-room-alert-prefs'
export {
  getRoomChannelsBatch,
  getSmallChannel,
  invalidateSmallChannel,
  markSmallChannelAccessDenied,
  reconcileRoomChannel,
  refreshSmallChannel,
  syncSmallChannelGate,
} from './pocket-room-registry'
export { setAlertView } from './pocket-unread-marks'
export { clearAccountUnread, removeAccountUnread } from './pocket-unread-store'
export type { AccountIdentityChange } from './pocket-unread-store'
