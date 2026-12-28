/**
 * 房间未读检测服务（主进程唯一真相）：未读在页面没开 / 窗口最小化时照样积累，渲染层
 * （stores/pocket-unread.ts）只做镜像，经 pocketUnreadBatch 全量广播一致。成员范围 = 口袋关注 ∪
 * 本地关注 − 本地屏蔽（与渲染层房间页同口径，被屏蔽成员不计未读、不占解析名额，缓存与未读按
 * 「取关清理」同一条路径清掉）。
 *
 * 已拆分为三个单向依赖模块：
 * - pocket-unread-store.ts：持久化底座、运行时状态表、聚合与托盘/IPC 广播
 * - pocket-room-registry.ts：频道解析、取关清理、归属自愈、小房间枚举与门禁同步
 * - 本文件：关注订阅、实时未读、HTTP 初始化与补漏、水位对齐
 */
import type { PocketLiveAlert, PocketMarkAllReadResult, PocketRoomAlertMember, PocketRoomAlerts, PocketRoomReadMark, PocketUnreadBatch } from '@preload/ipc-contract'
import type { WebContents } from 'electron'
import type { PocketRoomLastMessage, PocketRoomMessage, PocketRoomMessages, RoomMessageScope } from './pocket-auth'
import type { AccountIdentityChange, ChannelUnread, PreviewMessage, ReadMark, StoredChannel } from './pocket-unread-store'
import type { AlertPorts, AlertTarget } from './room-alerts'
import { mapWithConcurrency } from '@common/concurrency'
import { toMessageId } from '@common/pocket-ids'
import { RoomAccessChangedError } from '@common/pocket-room-access'
import { mergeFollowedIds, OFFICIAL_POCKET_USER_ID, ROOM_MESSAGE_LIMIT } from '@common/pocket-rooms'
import { Database } from '../database'
import { debug, log, perfLog } from '../logger'
import {
  cachedRoomChannelName,
  detachPendingRoomPages,
  getAuthState,
  getFollowedIds,
  getRoomLastMessages,
  getRoomMessages,
  getServerChannels,
  getToken,
  hasSessionRoomAccess,
  hasUnlockedRoomGate,
  inspectRoomChannel,
} from './pocket-auth'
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
  markSmallChannelAccessDenied,
  noteChannelFailure,
  recheckExpiredChannels,
  recheckStaleChannels,
  SMALL_CHANNEL_ERROR_COOLDOWN_MS,
} from './pocket-room-registry'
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
  lastProbeAt,
  markEpoch,
  nextProbeRound,
  persist,
  previewSignature,
  publish,
  sameSnapshot,
  setLatestPreviews,
  setActiveAccount as setStoredAccount,
  setUnreadAlertHooks,
  snapshot,
  store,
  trayRoomLabel,
} from './pocket-unread-store'
import { RoomAlerts } from './room-alerts'

let alerts: RoomAlerts | undefined
let alertFocused = () => false
let alertFollows: Set<number> | undefined
const livePreviews = new Map<string, PocketRoomLastMessage>()
let viewing: {
  userId: number
  kind: AlertTarget['kind']
  pending?: { channelId: string, mark: ReadMark, count: number }
} | null = null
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

// 进房只暂存主进程取到的水位，不信任渲染层消息 ID，也不把正文留给下一次进房。
type RoomWindow = Pick<WebContents, 'id'>
const ENTRY_CONFIRM_MS = 2000
interface EntryPage {
  serverId: string
  channelId: string
  epoch: number
  unread?: ChannelUnread
  mark?: ReadMark
  receivedAt?: number
}
let entryPages = new WeakMap<RoomWindow, EntryPage>()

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
/** 一键已读后逐频道对齐水位的并发：与常态探测同量级，不因一次清很多房间同时打出一串消息页 */
const MARK_ALL_ALIGN_CONCURRENCY = 3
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

/** 计数口径同渲染层成员视图：homeowner 接口混入的官方系统账号发言不计入，否则角标会多出看不见的未读 */
function countableMessages(messages: PocketRoomMessage[]): PocketRoomMessage[] {
  return messages.filter(message => message.userId !== OFFICIAL_POCKET_USER_ID)
}

/**
 * 列表按 msgTime 倒序，水位 ID 之前的都是未读。列表水位找不到通常代表整页都比它新，
 * 实时推送的水位则可能比列表更新。
 */
function countNewer(messages: PocketRoomMessage[], mark: ReadMark): number {
  if (!messages.length)
    return 0
  // 落盘水位可能是旧版本写入的占位 id '0'，归一成「无 id」；回包无 id 时退回时刻比较
  const markId = toMessageId(mark.msgIdServer)
  if (markId && messages[0].msgIdServer) {
    const index = messages.findIndex(message => message.msgIdServer === markId)
    if (index >= 0)
      return index
    // 推送已读时列表可能还没追上，不能把旧页当成整页新消息。
    if (!mark.fromPush)
      return Math.min(messages.length, ROOM_MESSAGE_LIMIT)
  }
  const newer = messages.filter(message => message.msgTime > mark.msgTime).length
  return Math.min(newer, ROOM_MESSAGE_LIMIT)
}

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
      const mark = data.readMarks[channelId]
      // 新推送可能比 HTTP 副本更新，不能用旧页抹掉它的计数。
      const previous = data.unreadChannels[channelId]
      if (previous?.pushed && (newest?.msgTime ?? 0) < previous.latestTime && Date.now() - previous.latestTime < POLL_MS)
        return
      // 首订可能在初始化请求途中成功。旧页可以建立初始水位，不能清掉之后才排入的补查。
      if (request === catchUp.get(channelId))
        catchUp.delete(channelId)
      if (!mark || alignPending.has(channelId)) {
        // 首见锚定 / 上一轮 markRead 对齐失败：把水位推到当下，本轮不计未读
        if (newest)
          data.readMarks[channelId] = { msgTime: newest.msgTime, msgIdServer: newest.msgIdServer }
        // 已确认首页为空，交接期间的首条发言也要计入未读。
        else if (!mark && request?.reason === 'initial' && alerts && !alignPending.has(channelId))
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
      // 小房间频道已被房主更新：作废归属，下一轮自愈重新发现，
      // 否则每轮都要对着死频道重打一次请求
      if (isChannelGone(error) && dropSmallChannelByChannelId(channelId))
        return
      // 门禁拒绝（鸡腿 / 贡献 / 守护…）或「暂无权限访问该频道」不是「频道坏了」：频道活着只是
      // 本账号进不去，作废重解析也换不来能读的频道。不吃失败额度，改进入冷却期
      if (isPermissionDenied(error)) {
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
    const localOnly = localIds.filter(id => !pocketSet.has(id) && !blockedIds.has(id))
    debug(
      '[pocket-unread] 本轮关注名单',
      followedIds.length,
      '人（口袋',
      pocketIds.length,
      '+ 本地',
      localIds.length,
      '，已剔除屏蔽',
      blockedIds.size,
      '）：',
      followedIds.join(','),
      localOnly.length ? `；仅本地关注 ${localOnly.length} 人：${localOnly.join(',')}` : '',
    )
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
    debug(
      '[pocket-unread] 本轮查询',
      serverIds.size,
      '个 server；频道归属：',
      [...channelOwner.entries()].map(([cid, uid]) => `${cid}=${uid}`).join(' ') || '空',
    )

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
    for (const [id, serverId] of channelServer) {
      if (alerts?.isRealtime(id) && !catchUp.has(id) && !alignPending.has(id))
        continue
      const small = data.smallChannels[channelOwner.get(id) ?? '']
      if (alerts && small?.channelId === id && (small.closed || (small.gate && small.gate !== 'unknown')))
        continue
      fallback.add(id)
      fallbackServers.add(serverId)
      if (!lastProbeAt.has(id) && !catchUp.has(id) && !accessDeniedUntil.has(id))
        initialProbes.set(id, { reason: 'initial' })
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
    debug('[pocket-unread] lastMsgList 回包', lastMessages.length, '条')
    const pending = new Map<string, ProbeCandidate>()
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
      else if (recoveries.get(item.channelId)?.reason === 'queue' && recoveries.get(item.channelId) === catchUp.get(item.channelId)) {
        // 仅本轮开始前已订阅的频道可以按未变的预览键跳过整页查询。
        catchUp.delete(item.channelId)
      }
    }
    // 访问确认按关注频道进行，与是否弹通知无关。门禁与消息页读权限分别确认。
    if (alerts) {
      for (const [key, c] of Object.entries(data.channels)) {
        if (c.channelId && !pending.has(c.channelId) && !closedChannels.has(c.channelId) && !c.closed && c.hasMsgBoard !== false
          && (accessDeniedUntil.has(c.channelId) || !hasSessionRoomAccess(c.serverId, c.channelId))) {
          pending.set(c.channelId, { channelId: c.channelId, serverId: c.serverId, previewKey: '', previewTime: 0 })
        }
        const small = data.smallChannels[key]
        if (!small?.channelId || small.closed || small.hasMsgBoard === false
          || (small.gate && small.gate !== 'unknown') || smallAlertReady(Number(key))) {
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
    const staleChannels: string[] = []
    for (const [channelId, entry] of Object.entries(data.unreadChannels)) {
      if (entry.count <= 0 || pending.has(channelId) || alerts?.isRealtime(channelId))
        continue
      if ((lastProbeAt.get(channelId) ?? 0) > staleBefore)
        continue
      const serverId = channelServer.get(channelId)
      // previewKey 留空：补探不推进触发锚，只重算计数
      if (serverId) {
        pending.set(channelId, { channelId, serverId, previewKey: '', previewTime: 0 })
        staleChannels.push(channelId)
      }
    }

    // 小房间降频：非小房间轮次把已探过的小房间从队列摘掉（不推进 seenKey，留给下一轮）
    // 首订额外补查不推进其他小房间的五轮复核周期。
    const round = subscriptionCheck ? -1 : nextProbeRound()
    const smallRound = round % SMALL_PROBE_EVERY_ROUNDS === 0
    // 本进程内的首轮（lastProbeAt 全空、轮转没有依据）：名额与并发放宽，一次拉够
    const bootRound = round === 0
    const smallChannelIds = new Set(Object.values(data.smallChannels).map(channel => channel.channelId))
    // 从未探测过（刚发现）或已读对齐挂起（alignPending）的小房间不降频：都要尽快锚定 / 补对齐
    if (!smallRound) {
      for (const channelId of [...pending.keys()]) {
        if (smallChannelIds.has(channelId) && lastProbeAt.has(channelId) && !alignPending.has(channelId) && !catchUp.has(channelId))
          pending.delete(channelId)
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

    const staleToCheck = smallRound
      ? staleChannels
      : staleChannels.filter(channelId => !smallChannelIds.has(channelId))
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
    if (bootRound || alerts) {
      const knownAtStart = new Set(channelServer.keys())
      const tail: ProbeCandidate[] = []
      for (const [key, channel] of [...Object.entries(data.channels), ...Object.entries(data.smallChannels)]) {
        if (!channel.channelId || knownAtStart.has(channel.channelId))
          continue
        const small = data.smallChannels[key]
        const smallOwner = alerts && small === channel ? Number(key) : undefined
        if (smallOwner && (channel.closed || (small.gate && small.gate !== 'unknown')))
          continue
        const until = accessDeniedUntil.get(channel.channelId)
        if (until !== undefined && until > Date.now())
          continue
        tail.push({ channelId: channel.channelId, serverId: channel.serverId, previewKey: '', previewTime: 0, smallOwner })
      }
      debug('[pocket-unread] 收尾探测新发现的频道', tail.length, '个')
      const tailStartedAt = performance.now()
      if (tail.length && await probeChannels(tail.slice(0, probeLimit), probeConcurrency))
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
    debug(
      '[pocket-unread] 本轮结束 dirty:',
      dirty,
      'unreadChanged:',
      unreadChanged,
      'unfollowChanged:',
      unfollowChanged,
      '当前未读总数:',
      snapshot().total,
    )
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
      servers: serverIds.size,
      previews: lastMessages.length,
      probes: probes.length,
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
  alerts?.reset()
  alertFollows = undefined
  viewing = null
  clearTimeout(refreshTimer)
  refreshTimer = undefined
  pendingTick = undefined
  catchUp.clear()
  initialProbes.clear()
  entryPages = new WeakMap()
  clearTimeout(previewTimer)
  previewTimer = undefined
  livePreviews.clear()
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

export function setAlertView(userId: number | null, kind: AlertTarget['kind'] = 'room'): void {
  if (!viewing || viewing.userId !== userId || viewing.kind !== kind) {
    flushViewedMessages()
    viewing = userId === null ? null : { userId, kind }
  }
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

async function verifySmallAlert(target: AlertTarget): Promise<boolean> {
  // room/info 自带 5 秒短缓存和同频道在途合并。只有后台新发言才需要复核。
  const revision = getAccountRevision()
  const state = await inspectRoomChannel(target.channelId)
  return revision === getAccountRevision() && state.status === 'ok' && !state.closed && smallAlertReady(target.userId)
}

/** 门禁通过与消息权限分开确认。没有门禁记录不代表已经解锁。 */
function unlockedSmallChannel(userId: number): StoredChannel | undefined {
  const c = store().smallChannels[userId]
  if (!c?.channelId || !c.serverId || c.gate || c.closed || c.hasMsgBoard === false
    || closedChannels.has(c.channelId) || accessDeniedUntil.has(c.channelId)
    || !hasUnlockedRoomGate(c.serverId, c.channelId, userId)) {
    return
  }
  return c
}

export function smallAlertChannel(userId: number): string | undefined {
  const c = unlockedSmallChannel(userId)
  return c && hasSessionRoomAccess(c.serverId, c.channelId) ? c.channelId : undefined
}

export function smallAlertReady(userId: number): boolean {
  return !!smallAlertChannel(userId)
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
  entryPages.delete(sender)
  const entry: EntryPage | undefined = scope === 'member' && (unread?.count || canShare) && !unread?.pushed
    ? { serverId, channelId, epoch, unread }
    : undefined
  if (entry)
    entryPages.set(sender, entry)

  const page = await getRoomMessages(channelId, serverId, 0, scope)
  if (revision !== getAccountRevision())
    throw new RoomAccessChangedError()
  confirmRoomPage(serverId, channelId)
  if (scope !== 'member' || (markEpoch.get(channelId) ?? 0) !== epoch || !hasSessionRoomAccess(serverId, channelId))
    return page
  if (canShare && request === pendingProbe(channelId) && (request.reason === 'initial' || alerts?.isRealtime(channelId))) {
    request.page = { serverId, epoch, messages: page.messages, entry }
  }
  if (entry && entryPages.get(sender) === entry) {
    const newest = countableMessages(page.messages)[0]
    if (newest && newest.msgTime >= Math.max(unread?.latestTime ?? 0, store().readMarks[channelId]?.msgTime ?? 0)) {
      entry.mark = { msgTime: newest.msgTime, msgIdServer: newest.msgIdServer }
      entry.receivedAt = Date.now()
    }
  }
  return page
}

function takeEntryMark(sender: RoomWindow, channel: StoredChannel, userId: number, small: boolean): ReadMark | undefined {
  const page = entryPages.get(sender)
  entryPages.delete(sender)
  const { serverId, channelId } = channel
  if (!page?.mark || page.receivedAt === undefined || Date.now() - page.receivedAt > ENTRY_CONFIRM_MS
    || page.serverId !== serverId || page.channelId !== channelId || page.epoch !== (markEpoch.get(channelId) ?? 0)
    || alignPending.has(channelId) || catchUp.get(channelId)?.reason === 'permission'
    || page.unread !== store().unreadChannels[channelId] || !hasSessionRoomAccess(serverId, channelId)
    || (small ? !unlockedSmallChannel(userId) : !isOpenBigRoom(channel))) {
    return
  }
  // 仅这次进房确认的同一页可以按新水位重新计数。其他在途探测仍随 markEpoch 作废。
  const shared = pendingProbe(channelId)?.page
  if (shared?.entry === page)
    shared.epoch = page.epoch + 1
  return page.unread?.count || shared?.entry === page ? page.mark : undefined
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

/** 房间页的频道资料与权限可能晚于开关到达。只把同一频道的非空名称写回账号缓存。 */
export function rememberBigRoomNames({ serverId, channelId }: { serverId?: string, channelId?: string }): void {
  if (!getCurrentAccountId() || (!serverId && !channelId))
    return
  let changed = false
  for (const channel of Object.values(store().channels)) {
    if (!channel.channelId || (serverId && channel.serverId !== serverId) || (channelId && channel.channelId !== channelId))
      continue
    const name = cachedRoomChannelName(channel.serverId, channel.channelId)
    if (name && name !== channel.channelName) {
      channel.channelName = name
      changed = true
    }
  }
  if (changed)
    persist()
}

// 记录绑定当前账号的频道对象。换号或换房后，旧请求不会写到新频道上。
const roomNameLookups = new WeakMap<StoredChannel, { until: number, ready: Promise<boolean> }>()

/** 只在真要发通知却缺名时查一次，复用房间页的 server/detail 缓存和在途请求。 */
export function prepareBigRoomAlert(userId: number): boolean | Promise<boolean> {
  const data = store()
  const channel = data.channels[userId]
  if (!channel?.channelId || !channel.serverId)
    return true
  const { serverId, channelId } = channel
  if (channel.channelName || data.roomOwners[channelId]?.channelName || cachedRoomChannelName(serverId, channelId))
    return true
  const previous = roomNameLookups.get(channel)
  if (previous && Date.now() < previous.until)
    return previous.ready
  const revision = getAccountRevision()
  const current = () => revision === getAccountRevision() && data.channels[userId] === channel
  const lookup = getServerChannels(serverId).then(async (list) => {
    if (!current())
      return
    let name = list.find(item => item.channelId === channelId)?.channelName?.trim()
    if (!name && !channel.channelName) {
      // 部分 server 只给频道 ID，与房间页一样再取 room/info 的名称。
      const state = await inspectRoomChannel(channelId)
      if (state.status !== 'ok')
        return
      const info = state.meta
      if (!current() || info.channelId !== channelId || (info.serverId && info.serverId !== serverId)
        || (info.ownerId && info.ownerId !== userId)) {
        return
      }
      name = info.channelName?.trim()
    }
    if (name && !channel.channelName) {
      channel.channelName = name
      persist()
    }
  }).catch(error => debug('[room-alerts] 获取大房间名失败', channelId, String(error)))
  // 网络慢时先用通用标题，晚到的结果仍能供下一条使用。失败后五分钟内不重试。
  const ready = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(current()), 1200)
    void lookup.then(() => {
      clearTimeout(timer)
      resolve(current())
    })
  })
  roomNameLookups.set(channel, { until: Date.now() + 5 * 60_000, ready })
  return ready
}

export function roomAlertTitle(userId: number, kind: AlertTarget['kind'] = 'room'): string {
  const data = store()
  const channel = kind === 'small' ? data.smallChannels[userId] : data.channels[userId]
  const room = channel?.channelId && (cachedRoomChannelName(channel.serverId, channel.channelId)
    || channel.channelName || data.roomOwners[channel.channelId]?.channelName)
  return `${trayRoomLabel(userId, [])} · ${room || (kind === 'small' ? '小房间' : '大房间')}`
}

/** 设置弹窗打开时只读本地名单和本次登录的门禁缓存，不逐个访问成员房间。 */
export function getRoomAlertMembers(): PocketRoomAlertMember[] {
  return Object.entries(store().alerts)
    .filter(([, prefs]) => prefs.room || prefs.small || prefs.live)
    .map(([key]) => {
      const userId = Number(key)
      return { userId, name: trayRoomLabel(userId, []), smallUnlocked: !!unlockedSmallChannel(userId) }
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
}

export async function setRoomAlerts(userId: number, prefs: PocketRoomAlerts): Promise<void> {
  const data = store()
  if (!getCurrentAccountId() || !Number.isSafeInteger(userId) || userId <= 0 || typeof prefs?.room !== 'boolean'
    || typeof prefs.live !== 'boolean' || (prefs.small !== undefined && typeof prefs.small !== 'boolean')) {
    throw new Error('提醒设置无效')
  }
  if (prefs.small && !data.alerts[userId]?.small) {
    const channel = unlockedSmallChannel(userId)
    if (!channel)
      throw new Error('请先解锁该成员的小房间')
    // 从大房间首次开启时可能还没读过小房间。只确认普通消息接口可读，不推进已读水位。
    if (!hasSessionRoomAccess(channel.serverId, channel.channelId)) {
      const revision = getAccountRevision()
      const before = data.alerts[userId]
      const current = () => revision === getAccountRevision() && data.smallChannels[userId] === channel
      try {
        await getRoomMessages(channel.channelId, channel.serverId, 0, 'member')
      }
      catch (error) {
        if (current() && isPermissionDenied(error))
          markSmallChannelAccessDenied(channel.channelId)
        throw error
      }
      if (!current() || !smallAlertReady(userId))
        throw new Error('小房间或访问权限已变化，请重新确认解锁状态')
      // 权限请求期间可能在另一个页面改了提醒，只把本次开启的小房间合入最新设置。
      const latest = data.alerts[userId]
      if (latest !== before)
        prefs = { room: !!latest?.room, live: !!latest?.live, small: true }
    }
  }
  if (prefs.room || prefs.live || prefs.small) {
    for (const channel of [data.channels[userId], data.smallChannels[userId]]) {
      if (channel?.channelId)
        channel.channelName = cachedRoomChannelName(channel.serverId, channel.channelId) || channel.channelName
    }
    data.alerts[userId] = { room: prefs.room, live: prefs.live, ...(prefs.small ? { small: true } : {}) }
  }
  else {
    delete data.alerts[userId]
  }
  persist()
  publish()
}

export function confirmAlertLive(live: PocketLiveAlert): void {
  alerts?.confirm(live)
}

function addUnread(channelId: string, pushed: ReadMark, count: number): void {
  const data = store()
  const entry = data.unreadChannels[channelId]
  // 初次访问为空房间时没有可用于锚定的历史消息，第一条实时发言也应计入。
  const mark = data.readMarks[channelId] ??= { msgTime: pushed.msgTime - 1, msgIdServer: '' }
  const sameTime = pushed.msgTime === mark.msgTime
  if (alignPending.has(channelId) || pushed.msgTime < mark.msgTime
    || (sameTime && (!pushed.msgIdServer || !mark.msgIdServer || pushed.msgIdServer === mark.msgIdServer))) {
    return
  }
  const newest = pushed.msgTime >= (entry?.latestTime ?? 0)
  data.unreadChannels[channelId] = {
    count: Math.min(ROOM_MESSAGE_LIMIT, (entry?.count ?? 0) + count),
    latestTime: newest ? pushed.msgTime : entry.latestTime,
    pushed: newest ? pushed : entry.pushed,
  }
  data.unread = aggregate()
  markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
}

/** 前台翻历史时没有贴底确认，不能再依赖下一轮 HTTP 探测找回这批未读。 */
function flushViewedMessages(): void {
  if (!viewing?.pending)
    return
  const { channelId, mark, count } = viewing.pending
  viewing.pending = undefined
  const data = store()
  const channel = (viewing.kind === 'small' ? data.smallChannels : data.channels)[viewing.userId]
  if (channel?.channelId === channelId)
    addUnread(channelId, mark, count)
}

function updateAlertPreview(target: AlertTarget, message: PocketRoomMessage): void {
  const { channelId, serverId, userId } = target
  const pushed = { msgTime: message.msgTime, msgIdServer: toMessageId(message.msgIdServer), fromPush: true }
  if (viewing?.userId === userId && viewing.kind === target.kind && alertFocused()) {
    // 窗口聚焦时用户也可能在翻历史。先记录推送位置，等页面贴底确认已读后才推进水位。
    const prior = viewing.pending?.channelId === channelId ? viewing.pending : undefined
    viewing.pending = {
      channelId,
      mark: prior && prior.mark.msgTime > pushed.msgTime ? prior.mark : pushed,
      count: (prior?.count ?? 0) + 1,
    }
    markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
  }
  else {
    addUnread(channelId, pushed, 1)
  }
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
      flushViewedMessages()
      persist()
      publish()
    }, 300)
  }
}

function isOpenBigRoom(c: StoredChannel): boolean {
  return !!c.serverId && !!c.channelId && !c.closed && c.hasMsgBoard !== false && !c.pocketAccessMode && !c.channelPocketType
    && !closedChannels.has(c.channelId) && !accessDeniedUntil.has(c.channelId)
}

export function isKnownBigRoom(serverId: string, channelId: string): boolean {
  return !isSmallChannelId(channelId)
    && Object.values(store().channels).some(c => c.serverId === serverId && c.channelId === channelId && isOpenBigRoom(c))
}

/** 全量未读快照（启动时回取一次；后续变化走 pocketUnreadBatch 事件） */
export function getState(): PocketUnreadBatch {
  return snapshot()
}

/**
 * 把某频道的已读水位推到「当下」（拉一页最新消息取最新一条）。失败不回滚已清零的结果，改为挂起
 * ——下一轮先对齐再计数，免得刚读过的消息被当未读复活（挂起期间不计数）。
 */
async function alignReadMark(channel: StoredChannel): Promise<void> {
  const revision = getAccountRevision()
  const data = store()
  const previous = data.readMarks[channel.channelId]
  // 对齐期间可能又确认了更新的实时消息，旧请求不能回退水位。
  const current = () => revision === getAccountRevision() && data.readMarks[channel.channelId] === previous
  try {
    const { messages } = await getRoomMessages(channel.channelId, channel.serverId, 0, 'member')
    if (!current())
      return
    const newest = countableMessages(messages)[0]
    if (newest)
      data.readMarks[channel.channelId] = { msgTime: newest.msgTime, msgIdServer: newest.msgIdServer }
    // 失效触发锚：预览接口 msgTime 恒 0 时同文新消息会得到相同 msgKey，下一轮允许重探一次
    delete data.seenKeys[channel.channelId]
    // 请求成功即解除挂起：频道确实没有房主发言时不必下一轮强行再拉一页
    alignPending.delete(channel.channelId)
    lastProbeAt.set(channel.channelId, Date.now())
    persist()
    debug('[pocket-unread] 已读水位对齐完成', channel.channelId, '=', newest?.msgTime ?? '-')
  }
  catch (error) {
    if (!current())
      return
    if (error instanceof Error && error.message.includes('登录已过期'))
      throw error
    // 频道已删除（小房间被房主更新）：作废归属，别把水位对齐挂在死频道上反复重试
    if (isChannelGone(error) && dropSmallChannelByChannelId(channel.channelId)) {
      alignPending.delete(channel.channelId)
      return
    }
    if (isPermissionDenied(error))
      markSmallChannelAccessDenied(channel.channelId)
    alignPending.add(channel.channelId)
    log('[pocket-unread] 已读水位对齐失败（下一轮检测对齐）', channel.channelId, error)
  }
}

/**
 * 标记房间已读（target 指定大房间或小房间）：返回**清零前**的已读水位（分割线锚点），再清零该频道、
 * 把水位推到「此刻」并广播。截锚点与推水位同一次调用完成，调用方不必打两次 IPC。大小房间是独立
 * 频道、各有入口，进哪个清哪个。不接收渲染层的消息键：那套 id 来自渲染层分页列表，与检测侧水位
 * 不是同一次取数，混写会让已读复活。
 */
export async function markRead(userId: number, target: 'room' | 'small' = 'room', entryWindow?: RoomWindow): Promise<PocketRoomReadMark | null> {
  alerts?.markRead(userId, target)
  const data = store()
  const key = String(userId)
  const entry = data.unread[key]
  debug('[pocket-unread] markRead', key, target, '未读条数:', entry?.count ?? 0)
  // 目标频道不存在（如小房间还没被归属自愈发现）：无从对齐，无事可做
  const clearChannel = (target === 'small' ? data.smallChannels[key] : data.channels[key]) ?? null
  const channelId = clearChannel?.channelId ?? ''
  // 清零前的水位带回；频道未解析或从未锚定时为 null。落盘的占位 id '0' 一并归一
  const mark = channelId ? data.readMarks[channelId] : undefined
  const prev: PocketRoomReadMark | null = mark ? { msgTime: mark.msgTime, msgIdServer: toMessageId(mark.msgIdServer) } : null
  if (!channelId)
    return prev
  const entryMark = entryWindow && takeEntryMark(entryWindow, clearChannel, userId, target === 'small')
  // 无论有无未读都先递增世代号：在途的 probeChannels 基于旧水位算出的回包须作废，避免已读复活
  markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
  const unread = data.unreadChannels[channelId]
  let confirmed = unread?.pushed ?? entryMark
  if (viewing?.userId === userId && viewing.kind === target && viewing.pending?.channelId === channelId) {
    const pushed = viewing.pending.mark
    viewing.pending = undefined
    if (pushed.msgTime >= Math.max(mark?.msgTime ?? 0, unread?.latestTime ?? 0))
      confirmed = pushed
  }
  if (confirmed) {
    data.readMarks[channelId] = confirmed
    delete data.seenKeys[channelId]
    alignPending.delete(channelId)
  }
  if (!entry) {
    if (confirmed)
      persist()
    return prev
  }
  // 只抹目标通道的计数（另一路原样保留），清完立即重建快照并广播，与渲染层乐观清零值一致，
  // 避免「角标整块消失、对齐后小房间未读又冒回来」的闪烁
  delete data.unreadChannels[channelId]
  data.unread = aggregate()
  persist()
  publish()
  // 推送或进房首页已确认具体消息时无需再拉页。
  if (!confirmed && unread?.count > 0)
    await alignReadMark(clearChannel)
  return prev
}

/**
 * 一键已读：把所有有未读的频道（同一成员的大 / 小房间都算）一次清零、落盘并广播，
 * 再逐频道拉一页把水位推到当下（与 markRead 同口径）。返回清掉的房间 / 频道数。
 *
 * 必须在主进程批量做：逐房间调 markRead 会每次 persist + 广播 + 拉页，角标逐个闪掉，
 * 中途失败还会只清一半。这里先统一清零并广播让角标同时消失，再按并发上限补水位——
 * 在途探测由 markEpoch 作废，没对完水位的频道由下一轮先对齐再计数，不会「已读复活」。
 */
export async function markAllRead(): Promise<PocketMarkAllReadResult> {
  flushViewedMessages()
  alerts?.markRead()
  const data = store()
  const channelsById = new Map<string, StoredChannel>()
  for (const channel of [...Object.values(data.channels), ...Object.values(data.smallChannels)]) {
    if (channel.channelId)
      channelsById.set(channel.channelId, channel)
  }
  const targets: Array<{ channelId: string, channel: StoredChannel | null }> = []
  for (const [channelId, entry] of Object.entries(data.unreadChannels)) {
    if (entry.count > 0)
      targets.push({ channelId, channel: channelsById.get(channelId) ?? null })
  }
  if (!targets.length)
    return { rooms: 0, channels: 0 }

  const rooms = Object.values(data.unread).filter(entry => entry.count > 0).length
  const revision = getAccountRevision()
  for (const target of targets) {
    const { channelId } = target
    // 与 markRead 同款：递增世代号，作废在途探测基于旧水位的回包，避免清完又复活
    markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
    const pushed = data.unreadChannels[channelId].pushed
    if (pushed) {
      data.readMarks[channelId] = pushed
      delete data.seenKeys[channelId]
      alignPending.delete(channelId)
      target.channel = null
    }
    delete data.unreadChannels[channelId]
  }
  data.unread = aggregate()
  persist()
  publish()

  let authExpired = false
  await mapWithConcurrency(targets, MARK_ALL_ALIGN_CONCURRENCY, async ({ channel }) => {
    // 清完到对齐之间可能已切号：旧频道的请求不能把水位写进新账号
    if (!channel || revision !== getAccountRevision())
      return
    if (authExpired) {
      alignPending.add(channel.channelId)
      return
    }
    try {
      await alignReadMark(channel)
    }
    catch (error) {
      // 登录过期等异常只影响水位对齐（计数已清零）：不让整批已读报失败；挂起后下一轮先对齐再计数
      if (revision !== getAccountRevision())
        return
      if (error instanceof Error && error.message.includes('登录已过期'))
        authExpired = true
      alignPending.add(channel.channelId)
      log('[pocket-unread] 一键已读后对齐水位失败（下一轮补对齐）', channel.channelId, error)
    }
  })
  return { rooms, channels: targets.length }
}

// ===== 生命周期（对端：app.ts） =====

/** 登录或切换账号后立即同步关注和订阅，不等下一次定时轮询。 */
export function setActiveAccount(accountId: string | null, force = false, clearUnread = false, identity?: AccountIdentityChange): void {
  const revision = getAccountRevision()
  setStoredAccount(accountId, force, clearUnread, identity)
  if (timer && revision !== getAccountRevision() && accountId && accountId === activeAccountId())
    void tick()
}

/** 启动关注订阅并恢复离线未读，之后定期同步目录和兜底频道。 */
export function startPocketUnread(): void {
  if (timer)
    return
  // 首次启动：按当前激活账号挂载对应未读文件（登录态此前已 ensureAuthLoaded）
  if (!getCurrentAccountId())
    setActiveAccount(activeAccountId())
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
  getRoomChannelsBatch,
  getSmallChannel,
  invalidateSmallChannel,
  markSmallChannelAccessDenied,
  reconcileRoomChannel,
  refreshSmallChannel,
  syncSmallChannelGate,
} from './pocket-room-registry'
export { clearAccountUnread, removeAccountUnread } from './pocket-unread-store'
export type { AccountIdentityChange } from './pocket-unread-store'
