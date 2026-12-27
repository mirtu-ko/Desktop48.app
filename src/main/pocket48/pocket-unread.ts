/**
 * 房间未读检测服务（主进程唯一真相）：未读在页面没开 / 窗口最小化时照样积累，渲染层
 * （stores/pocket-unread.ts）只做镜像，经 pocketUnreadBatch 全量广播一致。成员范围 = 口袋关注 ∪
 * 本地关注 − 本地屏蔽（与渲染层房间页同口径，被屏蔽成员不计未读、不占解析名额，缓存与未读按
 * 「取关清理」同一条路径清掉）。
 *
 * 已拆分为三个单向依赖模块：
 * - pocket-unread-store.ts：持久化底座、运行时状态表、聚合与托盘/IPC 广播
 * - pocket-room-registry.ts：频道解析、取关清理、归属自愈、小房间枚举与门禁同步
 * - 本文件：60s 轮询调度、探测计数、水位对齐、markRead / markAllRead 与对外 re-export
 */
import type { PocketMarkAllReadResult, PocketRoomReadMark, PocketUnreadBatch } from '@preload/ipc-contract'
import type { PocketRoomMessage } from './pocket-auth'
import type { ReadMark, StoredChannel } from './pocket-unread-store'
import { mapWithConcurrency } from '@common/concurrency'
import { toMessageId } from '@common/pocket-ids'
import { mergeFollowedIds, OFFICIAL_POCKET_USER_ID, ROOM_MESSAGE_LIMIT } from '@common/pocket-rooms'
import { Database } from '../database'
import { debug, log, perfLog } from '../logger'
import {
  getFollowedIds,
  getRoomLastMessages,
  getRoomMessages,
  getToken,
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
  setActiveAccount,
  setLatestPreviews,
  snapshot,
  store,
} from './pocket-unread-store'

/** 轮询间隔：低频检测（每轮一次批量预览），又不至于让角标迟滞超过一分钟 */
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
/** 轮询重入护栏：上一轮请求还没回来时直接跳过本轮 */
let ticking = false
/** start 时上一轮还没结束：等它释放护栏后立即补跑，而不是落到下一个 60s 定时器 */
let startRequested = false

/** 计数口径同渲染层成员视图：homeowner 接口混入的官方系统账号发言不计入，否则角标会多出看不见的未读 */
function countableMessages(messages: PocketRoomMessage[]): PocketRoomMessage[] {
  return messages.filter(message => message.userId !== OFFICIAL_POCKET_USER_ID)
}

/**
 * 数出比已读水位更新的条数（列表按 msgTime 倒序）：按 id 找到水位那条，它前面的就是未读；找不到
 * 说明它已沉到本页之外、整页都比它新，条数封顶 ROOM_MESSAGE_LIMIT（渲染层显示 50+）。
 */
function countNewer(messages: PocketRoomMessage[], mark: ReadMark): number {
  if (!messages.length)
    return 0
  // 落盘水位可能是旧版本写入的占位 id '0'，归一成「无 id」；回包无 id 时退回时刻比较
  const markId = toMessageId(mark.msgIdServer)
  if (markId && messages[0].msgIdServer) {
    const index = messages.findIndex(message => message.msgIdServer === markId)
    return index >= 0 ? index : Math.min(messages.length, ROOM_MESSAGE_LIMIT)
  }
  const newer = messages.filter(message => message.msgTime > mark.msgTime).length
  return Math.min(newer, ROOM_MESSAGE_LIMIT)
}

/** 待探测的房间：channelId + serverId + 本轮预览里的身份键（探测成功后用它推进触发锚） */
interface ProbeCandidate {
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
  await mapWithConcurrency(candidates, concurrency, async ({ channelId, serverId, previewKey }) => {
    if (revision !== getAccountRevision())
      return
    if (isClosedSmallChannelId(channelId))
      return
    const epoch = markEpoch.get(channelId) ?? 0
    lastProbeAt.set(channelId, Date.now())
    try {
      const { messages } = await getRoomMessages(channelId, serverId, 0, 'member')
      // 探测在途期间发生了 markRead：本轮结果基于旧水位，放弃写回以免已读复活
      if (revision !== getAccountRevision() || (markEpoch.get(channelId) ?? 0) !== epoch)
        return
      accessDeniedUntil.delete(channelId)
      if (clearChannelFailure(channelId))
        dirty = true
      const list = countableMessages(messages)
      const newest = list[0]
      const mark = data.readMarks[channelId]
      if (!mark || alignPending.has(channelId)) {
        // 首见锚定 / 上一轮 markRead 对齐失败：把水位推到当下，本轮不计未读
        if (newest)
          data.readMarks[channelId] = { msgTime: newest.msgTime, msgIdServer: newest.msgIdServer }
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
      if (revision !== getAccountRevision())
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
async function tick(): Promise<void> {
  if (ticking)
    return
  ticking = true
  const revision = getAccountRevision()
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
    const blockedIds = new Set(Database.instance().getMemberFlagIds('blocked'))
    const pocketIds = await getFollowedIds()
    if (revision !== getAccountRevision())
      return
    const localIds = Database.instance().getMemberFlagIds('followed')
    const followedIds = mergeFollowedIds(pocketIds, localIds, id => blockedIds.has(id)).ids
    // 渲染层房间页按两者并集建，这里必须同口径，否则只在本地关注的成员「房间页看得到、
    // 未读与小房间却永远没有」。
    const pocketSet = new Set(pocketIds)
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

    // 批量预览只为判断「哪个频道有新消息」：首见（无触发锚）/ 身份键变化 → 进本轮探测队列
    const lastMessages = await getRoomLastMessages([...serverIds])
    if (revision !== getAccountRevision())
      return
    previewMs = lap()
    debug('[pocket-unread] lastMsgList 回包', lastMessages.length, '条')
    const pending = new Map<string, ProbeCandidate>()
    for (const item of lastMessages) {
      if (!channelOwner.has(item.channelId)) {
        // 回包里的频道不在归属表（缓存缺失/已取关竞态）：记下来方便对线
        debug('[pocket-unread] 回包频道无法归属，跳过', item.channelId)
        continue
      }
      const msgKey = item.msgKey || `${item.msgTime}:${item.msgContent}`
      const serverId = item.serverId || channelServer.get(item.channelId) || ''
      // serverId 缺失（jump 回包没给全）时拉不了列表，跳过以免每轮打一次注定失败的请求
      if (!serverId)
        continue
      const seenKey = data.seenKeys[item.channelId]
      if (seenKey === undefined || seenKey !== msgKey) {
        pending.set(item.channelId, { channelId: item.channelId, serverId, previewKey: msgKey, previewTime: item.msgTime })
      }
    }
    // 对齐挂起的频道即使预览没回条也要探测（水位还欠着）
    for (const channelId of alignPending) {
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
      if (entry.count <= 0 || pending.has(channelId))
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
    const round = nextProbeRound()
    const smallRound = round % SMALL_PROBE_EVERY_ROUNDS === 0
    // 本进程内的首轮（lastProbeAt 全空、轮转没有依据）：名额与并发放宽，一次拉够
    const bootRound = round === 0
    const smallChannelIds = new Set(Object.values(data.smallChannels).map(channel => channel.channelId))
    // 从未探测过（刚发现）或已读对齐挂起（alignPending）的小房间不降频：都要尽快锚定 / 补对齐
    if (!smallRound) {
      for (const channelId of [...pending.keys()]) {
        if (smallChannelIds.has(channelId) && lastProbeAt.has(channelId) && !alignPending.has(channelId))
          pending.delete(channelId)
      }
    }

    // 暂无权限 / 门禁拒绝的频道在冷却期内跳过探测，到期自动恢复重试
    const now = Date.now()
    for (const channelId of [...pending.keys()]) {
      const until = accessDeniedUntil.get(channelId)
      if (until === undefined)
        continue
      if (until > now)
        pending.delete(channelId)
      else
        accessDeniedUntil.delete(channelId)
    }

    const probeLimit = bootRound ? BOOT_MAX_MESSAGE_PROBES : MAX_MESSAGE_PROBES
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

    // 首轮收尾：本轮才被发现 / 自愈出来的频道还没探过（小房间通常没有预览条目，触发锚永远等不到），
    // 而下一轮探测要等满 POLL_MS。趁首轮名额宽裕一并锚定，否则「首次打开要等第二轮才数到小房间」。
    if (bootRound) {
      const knownAtStart = new Set(channelServer.keys())
      const tail: ProbeCandidate[] = []
      for (const channel of [...Object.values(data.channels), ...Object.values(data.smallChannels)]) {
        if (!channel.channelId || knownAtStart.has(channel.channelId))
          continue
        const until = accessDeniedUntil.get(channel.channelId)
        if (until !== undefined && until > Date.now())
          continue
        tail.push({ channelId: channel.channelId, serverId: channel.serverId, previewKey: '', previewTime: 0 })
      }
      debug('[pocket-unread] 首轮收尾探测新发现的频道', tail.length, '个')
      const tailStartedAt = performance.now()
      if (tail.length && await probeChannels(tail.slice(0, BOOT_MAX_MESSAGE_PROBES), BOOT_PROBE_CONCURRENCY))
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
    const previewChanged = previewSignature(lastMessages) !== previewSignature(getLatestPreviews())
    setLatestPreviews(lastMessages)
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
    ticking = false
    if (timer && startRequested) {
      startRequested = false
      void tick()
    }
  }
}

// ===== 对渲染层暴露（对端：register-pocket-ipc.ts） =====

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
  try {
    const { messages } = await getRoomMessages(channel.channelId, channel.serverId, 0, 'member')
    if (revision !== getAccountRevision())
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
    if (revision !== getAccountRevision())
      return
    if (error instanceof Error && error.message.includes('登录已过期'))
      throw error
    // 频道已删除（小房间被房主更新）：作废归属，别把水位对齐挂在死频道上反复重试
    if (isChannelGone(error) && dropSmallChannelByChannelId(channel.channelId)) {
      alignPending.delete(channel.channelId)
      return
    }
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
export async function markRead(userId: number, target: 'room' | 'small' = 'room'): Promise<PocketRoomReadMark | null> {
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
  // 无论有无未读都先递增世代号：在途的 probeChannels 基于旧水位算出的回包须作废，避免已读复活
  markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
  if (!entry)
    return prev
  // 只抹目标通道的计数（另一路原样保留），清完立即重建快照并广播，与渲染层乐观清零值一致，
  // 避免「角标整块消失、对齐后小房间未读又冒回来」的闪烁
  const hadUnread = (data.unreadChannels[channelId]?.count ?? 0) > 0
  delete data.unreadChannels[channelId]
  data.unread = aggregate()
  persist()
  publish()
  // 本就没未读的频道不必再拉一页列表：水位还在原处，新消息照常由检测轮数出来
  if (hadUnread)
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
  for (const { channelId } of targets) {
    // 与 markRead 同款：递增世代号，作废在途探测基于旧水位的回包，避免清完又复活
    markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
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

/** 启动未读检测：立即跑一轮，之后按 POLL_MS 低频轮询；幂等 */
export function startPocketUnread(): void {
  if (timer)
    return
  // 首次启动：按当前激活账号挂载对应未读文件（登录态此前已 ensureAuthLoaded）
  if (!getCurrentAccountId())
    setActiveAccount(activeAccountId())
  timer = setInterval(() => void tick(), POLL_MS)
  // 启动先发布一次持久化快照，重启后角标不用等第一轮网络轮询才恢复
  publish()
  if (ticking)
    startRequested = true
  else
    void tick()
  log('[pocket-unread] 未读检测已启动')
}

export function stopPocketUnread(): void {
  startRequested = false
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
export { clearAccountUnread, removeAccountUnread, setActiveAccount } from './pocket-unread-store'
