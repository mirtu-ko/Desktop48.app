import type { PocketMarkAllReadResult, PocketRoomChannel, PocketRoomReadMark, PocketUnreadBatch } from '@preload/ipc-contract'
import type { OfficialInfoItem } from '../data'
import type { TrayUnreadRoom } from '../tray'
import type { PocketRoomLastMessage, PocketRoomMessage, PocketServerChannel } from './pocket-auth'
import type { ChannelAccessGate, ChannelAccessGateKind } from './pocket-room-api'
/**
 * 房间未读检测服务（主进程唯一真相）：未读在页面没开 / 窗口最小化时照样积累，渲染层
 * （stores/pocket-unread.ts）只做镜像，经 pocketUnreadBatch 全量广播一致。成员范围 = 口袋关注 ∪
 * 本地关注 − 本地屏蔽（与渲染层房间页同口径，被屏蔽成员不计未读、不占解析名额，缓存与未读按
 * 「取关清理」同一条路径清掉）。
 * 每轮 60s：预览接口 im/team/classic/last/message/get 的 msgKey 与上轮不同即触发（只作判据），
 * 再拉一页 im/team/message/list/homeowner 数出比水位新的条数（口径同渲染层成员视图，剔除官方
 * 系统账号，故与服务端角标同源）。水位只在首见锚定与 markRead 推进，检测轮绝不推进——否则未读
 * 退化成「本轮增量」，无人阅读时角标自己消失。
 * 持久化 userData/pocket48-unread/<accountId>.json（频道解析随水位落盘，重启不重解析，按
 * CHANNEL_RECHECK_TTL 复核换房）；token 失效 / 断网跳过一轮。
 */
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { mapWithConcurrency } from '@common/concurrency'
import { toMessageId } from '@common/pocket-ids'
import { isRoomAccessDeniedMessage } from '@common/pocket-room-access'
import { mergeFollowedIds, OFFICIAL_POCKET_USER_ID, ROOM_MESSAGE_LIMIT } from '@common/pocket-rooms'
import { app } from 'electron'
import { Database } from '../database'
import { broadcastIpc } from '../ipc/send'
import { debug, log, perfLog } from '../logger'
import { SafeJSONFileSync } from '../safe-json-file-sync'
import { setTrayUnread } from '../tray'
import {
  getAuthState,
  getFollowedIds,
  getRoomChannel,
  getRoomChannelOwner,
  getRoomLastMessages,
  getRoomMessages,
  getServerChannels,
  getStarServerMap,
  getToken,
  readChannelNumber,
} from './pocket-auth'

/** 轮询间隔：低频检测（每轮一次批量预览），又不至于让角标迟滞超过一分钟 */
const POLL_MS = 60_000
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
/** 每个 server 两次「拉频道列表 + 试门禁」的最小间隔；换房由 invalidateSmallChannel 立即纠正 */
const SMALL_DISCOVER_TTL = 30 * 60 * 1000
/** 小房间候选探测遇到瞬态错误（500 / 网络）时的缩短重试间隔，不占用整轮 30 分钟间隔 */
const SMALL_DISCOVER_RETRY_MS = 5 * 60 * 1000
/** 各 server 发现时间戳错开窗口：避免 30 分钟到期后所有 server 在同一轮集中重新枚举 */
const SMALL_DISCOVER_JITTER_MS = 10 * 60 * 1000
/** 每轮主动发现最多枚举的 server 数：启动/到期集中时平滑到后续轮次，避免单轮 30+ 请求 */
const MAX_DISCOVER_SERVERS_PER_ROUND = 8
/** 小房间消息探测遇到瞬态错误时的短冷却，避免每轮重打并刷堆栈 */
const SMALL_CHANNEL_ERROR_COOLDOWN_MS = 2 * 60 * 1000
/** 小房间主动发现的并发上限：按成员 server 分组，一次最多查 3 个 server */
const SMALL_DISCOVER_CONCURRENCY = 3
/** 频道连续探测失败达这个次数即作废重解析：成员换房 / 关房后旧频道会一直失败 */
const CHANNEL_FAIL_LIMIT = 3
/** 暂无权限 / 门禁拒绝探测时的冷却时长：频道活着但当前账号进不去，拉长重试避免每轮打接口 */
const ACCESS_DENIED_COOLDOWN_MS = 30 * 60 * 1000
/** 有未读却超过这么久没探测的频道强制补探一次：触发锚在频道停更后会冻住，未读会挂在旧计数上 */
const STALE_UNREAD_PROBE_MS = 30 * 60 * 1000
/** 有效频道的归属复核间隔：换房后零未读的成员只能靠它自愈（stale 补探只覆盖有未读的频道） */
const CHANNEL_RECHECK_TTL = 60 * 60 * 1000
/** 每轮最多复核的频道数：与探测名额同型，保证单轮接口预算有界 */
const CHANNEL_RECHECK_PER_TICK = 2

/** 单个房间的未读快照 */
interface UnreadRoomState {
  /** 未读条数（大房间 + 小房间合计；单频道上限 ROOM_MESSAGE_LIMIT） */
  count: number
  /** 大房间频道的未读贡献（房间 tab 的点点） */
  bigCount: number
  /** 小房间（暗号频道）的未读贡献（小房间 tab 的点点） */
  smallCount: number
  /** 最新一条未读消息时刻（ms） */
  latestTime: number
}

/** 房间频道缓存条目：server/jump 解析结果 + 解析时刻（空频道占位按 TTL 重试） */
interface StoredChannel {
  serverId: string
  channelId: string
  resolvedAt: number
  /** 连续探测失败次数（探测成功即清零）；达 CHANNEL_FAIL_LIMIT 作废重解析 */
  failCount?: number
  /** 空占位来源：star-map = 关注成员映射里没有（短 TTL 重试）；缺省 = jump 结果（按 EMPTY_CHANNEL_TTL 重试） */
  negativeSource?: 'star-map'
  /** room/info 频道名（server/detail 未取到时的兜底） */
  channelName?: string
  /** room/info 频道形态：0 主房间 / 1 小房间/额外频道 */
  channelPocketType?: number
  /** room/info 访问策略：0 默认开放 / 1 口令 / 2 最近赠送过礼物 */
  pocketAccessMode?: number
  /** room/info hasMsgBoard：false = 已关闭/无留言板 */
  hasMsgBoard?: boolean | null
  /** 小房间是否已关闭（hasMsgBoard=false） */
  closed?: boolean
  /** room/info serverType：1 成员 server / 2 官方 server */
  serverType?: number
  /** room/info 频道背景 / 当前用户聊天背景 / 气泡皮肤 */
  bgImg?: string
  userChatConfigBgImg?: string
  bubbleId?: string
}

/** 单个频道的未读（channelId 为键）：由消息列表数出，markRead 时归零 */
interface ChannelUnread {
  /** 已数出的条数（列表接口一页封顶） */
  count: number
  /** 该频道最新一条计数消息的时刻（ms），聚合到房间快照用 */
  latestTime: number
}

/** 已读水位（channelId 为键）：优先按 id 定位水位那条（同毫秒多条不会错位），id 缺失时退回时刻比较 */
interface ReadMark {
  msgTime: number
  msgIdServer: string
}

/** pocket48-unread.json 持久化结构（userId 十进制字符串键，与接口返回一致） */
interface StoredUnread {
  /**
   * 预览接口的身份键锚（**channelId 为键**，一个成员有小房间 + 大房间两个频道）：只作触发判据且
   * **探测成功后才推进**——被名额挤掉的下一轮仍是「有更新」。渲染层不写此字段。
   */
  seenKeys: Record<string, string>
  /** 各频道的未读数（由消息列表数出，markRead 归零） */
  unreadChannels: Record<string, ChannelUnread>
  /** 各频道的已读水位；只有首见锚定与 markRead 会推进它 */
  readMarks: Record<string, ReadMark>
  /** 大房间频道缓存（userId 为键）；channelId 为空串 = 解析过但无房间（或解析失败）的占位 */
  channels: Record<string, StoredChannel>
  /**
   * 小房间缓存（userId 为键）：room/info 被门禁拦下的频道，与大房间同 server，按
   * 「同 server 唯一关注成员」归属（大房间不存在时无从归属）。`gate` 记门禁种类，供渲染层
   * 说明「为什么进不去」——读不到内容不等于房间是空的。
   */
  smallChannels: Record<string, StoredChannel & { gate?: ChannelAccessGateKind }>
  /** 未归属频道的房主反查缓存（channelId 为键）：0 = 非成员房间（按 TTL 重试），> 0 终身复用 */
  roomOwners: Record<string, {
    ownerId: number
    resolvedAt: number
    /** 负缓存到期时刻（明确的「频道不存在」/ 元数据非聊天频道用更长 TTL）；缺省按 EMPTY_CHANNEL_TTL */
    expiresAt?: number
    channelName?: string
    ownerName?: string
    functionType?: string
    channelPocketType?: number
    pocketAccessMode?: number
    hasMsgBoard?: boolean | null
    serverType?: number
    bgImg?: string
    userChatConfigBgImg?: string
    bubbleId?: string
  }>
  /** 各 server 上次主动发现小房间的时刻（serverId 为键，持久化后重启不重复全量枚举） */
  smallDiscoverAt: Record<string, number>
  /** 未读快照（只有 count>0 的条目），重启不丢 */
  unread: Record<string, UnreadRoomState>
}

let storeFile: SafeJSONFileSync<StoredUnread> | null = null
let stored: StoredUnread | null = null
let timer: NodeJS.Timeout | null = null
/** 轮询重入护栏：上一轮请求还没回来时直接跳过本轮 */
let ticking = false
/** 已进入探测阶段的轮次计数：用于 SMALL_PROBE_EVERY_ROUNDS 的小房间降频 */
let probeRound = 0
/** start 时上一轮还没结束：等它释放护栏后立即补跑，而不是落到下一个 60s 定时器 */
let startRequested = false
/** 清空账号状态时作废上一账号在途的轮询与水位写回 */
let accountRevision = 0
/** 各频道上次探测时刻（仅本进程内）：超过每轮名额时按它轮转，先挑最久没查的；重启后全视为最久没查 */
const lastProbeAt = new Map<string, number>()
/** 门禁拒绝 / 暂无权限访问的频道冷却截止时刻（仅本进程内）：冷却期跳过探测，到期自动重试一次 */
const accessDeniedUntil = new Map<string, number>()
/** 待对齐水位的频道（仅本进程内）：markRead 对齐失败时挂起，下一轮先对齐再计数（期间不计数） */
const alignPending = new Set<string>()
/** 频道 markRead 世代号：递增后使在途的 probeChannels 回包作废，防止已读角标复活 */
const markEpoch = new Map<string, number>()
/** 各 server 上次主动发现小房间的时刻（持久化于 StoredUnread.smallDiscoverAt） */
function discoverJitterMs(serverId: string): number {
  let hash = 0
  for (let i = 0; i < serverId.length; i += 1)
    hash = (hash * 31 + serverId.charCodeAt(i)) >>> 0
  return (hash % 10) * (SMALL_DISCOVER_JITTER_MS / 10)
}
/**
 * 本轮主动发现遇到过瞬态失败（500 / 网络）的 server（仅本进程内）：后台轮询仍等 5 分钟缩短间隔，
 * 但用户点进该成员房间时允许 refreshSmallChannel 立即重试，避免小房间入口被失败结果挡在门外。
 */
const uncertainDiscoverServers = new Set<string>()
/** 已判定「房间关闭中」的旧留言频道（→ serverId + 复核时刻）：只存内存，随快照广播 */
const closedChannels = new Map<string, { serverId: string, rank: number, resolvedAt: number }>()

/** 最近一轮检测的 lastMsgList（仅本进程内）：随快照广播给渲染层做左列预览，替代房间页自有轮询 */
let latestPreviews: PocketRoomLastMessage[] = []

/** 预览身份键签名（channelId → msgKey）：变了才广播，未变不额外打扰渲染层 */
function previewSignature(items: PocketRoomLastMessage[]): string {
  return items
    .map(item => `${item.channelId}=${item.msgKey || `${item.msgTime}:${item.msgContent}`}`)
    .sort()
    .join('|')
}

/** 当前未读状态所属账号；null = 未登录（内存空快照，不写盘） */
let currentAccountId: string | null = null

function emptyStored(): StoredUnread {
  return {
    seenKeys: {},
    unreadChannels: {},
    readMarks: {},
    channels: {},
    smallChannels: {},
    roomOwners: {},
    smallDiscoverAt: {},
    unread: {},
  }
}

/** 每个账号独立未读文件：userData/pocket48-unread/<accountId>.json */
function unreadFilePath(accountId: string): string {
  return path.join(app.getPath('userData'), 'pocket48-unread', `${accountId.replace(/[^\w-]/g, '_')}.json`)
}

/** 旧版单文件 userData/pocket48-unread.json 迁移到首个激活账号文件 */
function migrateLegacyUnread(targetPath: string): void {
  try {
    const legacyPath = path.join(app.getPath('userData'), 'pocket48-unread.json')
    if (existsSync(targetPath) || !existsSync(legacyPath))
      return
    const legacyFile = new SafeJSONFileSync<StoredUnread>(legacyPath)
    const loaded = legacyFile.read()
    if (!loaded)
      return
    const target = new SafeJSONFileSync<StoredUnread>(targetPath)
    target.write(loaded)
    legacyFile.remove()
    log('[pocket-unread] 旧版未读文件已迁移到当前账号')
  }
  catch (error) {
    log('[pocket-unread] 旧版未读文件迁移失败，保留旧文件', error)
  }
}

/** 切到指定账号的运行时状态：丢弃旧文件句柄、快照与轮询缓存 */
function resetRuntimeState(accountId: string | null): void {
  currentAccountId = accountId
  storeFile = null
  stored = null
  probeRound = 0
  latestPreviews = []
  alignPending.clear()
  lastProbeAt.clear()
  accessDeniedUntil.clear()
  markEpoch.clear()
  uncertainDiscoverServers.clear()
  closedChannels.clear()
}

/** 首次读写前按当前激活账号挂载未读文件（不广播，供 getState / 频道解析等同步入口） */
function ensureActiveAccount(): void {
  if (currentAccountId)
    return
  const state = getAuthState()
  // 未登录时即使凭证仓库残留 accountId 也不能挂载账号文件
  const accountId = state.loggedIn ? (state.accountId || null) : null
  if (!accountId)
    return
  accountRevision++
  resetRuntimeState(accountId)
}

/** 首次启动 / 未登录时只按真实登录态取账号，避免把悬空 accountId 当成已登录 */
function activeAccountId(): string | null {
  const state = getAuthState()
  return state.loggedIn && state.accountId ? state.accountId : null
}

/** 惰性加载持久化状态（app.getPath 在应用 ready 前不可用，与 pocket-auth 同款时机） */
function store(): StoredUnread {
  ensureActiveAccount()
  if (!stored) {
    if (!currentAccountId) {
      stored = emptyStored()
      return stored
    }
    if (!storeFile) {
      const filePath = unreadFilePath(currentAccountId)
      try {
        mkdirSync(path.dirname(filePath), { recursive: true })
      }
      catch (error) {
        log('[pocket-unread] 创建未读目录失败', error)
      }
      storeFile = new SafeJSONFileSync<StoredUnread>(filePath)
      migrateLegacyUnread(filePath)
    }
    const loaded = storeFile.read()
    stored = {
      seenKeys: loaded?.seenKeys ?? {},
      unreadChannels: loaded?.unreadChannels ?? {},
      readMarks: loaded?.readMarks ?? {},
      channels: loaded?.channels ?? {},
      smallChannels: loaded?.smallChannels ?? {},
      roomOwners: loaded?.roomOwners ?? {},
      smallDiscoverAt: loaded?.smallDiscoverAt ?? {},
      unread: loaded?.unread ?? {},
    }
  }
  return stored
}

function persist(): void {
  if (!currentAccountId)
    return
  try {
    storeFile?.write(store())
  }
  catch (error) {
    log('[pocket-unread] 未读状态落盘失败（内存中不受影响）', error)
  }
}

/**
 * 切换当前未读所属账号（accountId=null 表示未登录）：
 * 作废在途轮询、清空运行时缓存与内存快照，重新加载目标账号的未读文件并广播。
 * clearUnread=true 用于同一条目换身份（大/小号原地切换）：清掉旧身份的未读 / 水位 / 触发锚，
 * 但保留与账号身份无关的频道解析缓存。
 */
export function setActiveAccount(accountId: string | null, force = false, clearUnread = false): void {
  const next = accountId || null
  if (!force && !clearUnread && next === currentAccountId && (storeFile !== null || next === null))
    return
  accountRevision++
  if (clearUnread && next) {
    try {
      const file = new SafeJSONFileSync<StoredUnread>(unreadFilePath(next))
      const loaded = file.read()
      if (loaded) {
        file.write({
          ...loaded,
          unread: {},
          seenKeys: {},
          unreadChannels: {},
          readMarks: {},
          smallDiscoverAt: {},
        })
      }
    }
    catch (error) {
      log('[pocket-unread] 清理同条目换身份的未读状态失败', next, error)
    }
  }
  resetRuntimeState(next)
  publish()
}

/** 账号条目被移除后删掉它的未读文件，避免残留旧账号水位与频道归属 */
export function removeAccountUnread(accountId: string): void {
  if (!accountId)
    return
  try {
    new SafeJSONFileSync<StoredUnread>(unreadFilePath(accountId)).remove()
  }
  catch (error) {
    log('[pocket-unread] 删除账号未读文件失败', accountId, error)
  }
  if (currentAccountId === accountId) {
    accountRevision++
    resetRuntimeState(null)
    publish()
  }
}

/** 对外暴露的全量快照：只有 count>0 的房间会出现（userId 字符串键） */
function snapshot(): PocketUnreadBatch {
  const rooms: PocketUnreadBatch['rooms'] = {}
  let total = 0
  for (const [userId, entry] of Object.entries(store().unread)) {
    if (entry.count > 0) {
      rooms[userId] = entry
      total += entry.count
    }
  }
  return {
    rooms,
    total,
    // 同一 server 可能有多个已关闭频道（成员换过大房间）：按 lastMsgList 回包序号排，
    // 渲染层取首个即最新那个；不能依赖探测完成顺序。
    closedChannels: [...closedChannels.entries()]
      .sort((a, b) => a[1].rank - b[1].rank)
      .map(([channelId, info]) => ({ channelId, serverId: info.serverId })),
    previews: latestPreviews.map(({ channelId, starName, msgContent, msgTime, unreadCount }) => ({
      channelId,
      starName,
      msgContent,
      msgTime,
      unreadCount,
    })),
  }
}

/** 未读房间在菜单栏的显示名：成员档案优先，官方账号回落，最后兜底 userId */
function trayRoomLabel(userId: number, officials: OfficialInfoItem[]): string {
  const member = Database.instance().getMemberInfo(userId)
  const official = officials.find(item => Number(item.userId) === userId)
  return member?.realName || member?.nickname
    || official?.realName || official?.nickname
    || `口袋用户 ${userId}`
}

/** 未读快照 → 托盘房间列表；按最新消息倒序，名称在此一次解析完 */
function trayRooms(state: PocketUnreadBatch): TrayUnreadRoom[] {
  const officials = Database.instance().getAllMembers().officials
  return Object.entries(state.rooms)
    .map(([userId, entry]) => {
      const id = Number(userId)
      return {
        userId: id,
        name: trayRoomLabel(id, officials),
        count: entry.count,
        latestTime: entry.latestTime,
      }
    })
    .sort((a, b) => b.latestTime - a.latestTime || a.userId - b.userId)
}

/** 未读变化统一出口：全量广播（多窗镜像）+ 任务栏/Dock 角标（Windows overlay 图标留给 M2） */
function publish(): void {
  const state = snapshot()
  debug('[pocket-unread] 广播未读快照 total:', state.total, 'rooms:', JSON.stringify(state.rooms))
  broadcastIpc('pocketUnreadBatch', state)
  try {
    app.setBadgeCount(state.total)
  }
  catch (error) {
    log('[pocket-unread] 应用角标设置失败', error)
  }

  // 托盘 / 菜单栏未读提示：角标、tooltip 与房间菜单共用同一份明细（非托盘场景为 no-op）
  setTrayUnread(trayRooms(state))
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
 * 完整关注名单的检测轮能做）。token 失效上抛，其余失败记空占位按 TTL 重试。
 */
async function resolveMissingChannels(missing: number[]): Promise<{ attempted: number, failed: number, firstError: unknown, touched: boolean }> {
  const data = store()
  const revision = accountRevision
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
    if (revision !== accountRevision)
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
    if (revision !== accountRevision)
      return { attempted, failed, firstError, touched }
    if (error instanceof Error && error.message.includes('登录已过期'))
      throw error
    log('[pocket-unread] 获取关注成员房间映射失败，回退逐成员解析', error)
  }

  attempted = candidates.length
  await mapWithConcurrency(candidates, RESOLVE_CONCURRENCY, async (userId) => {
    if (revision !== accountRevision)
      return
    const key = String(userId)
    // 并发窗口内可能已被同批解析填上，回包后按 key 复核，不覆盖新结果
    if (data.channels[key] && data.channels[key].channelId)
      return
    try {
      // getRoomChannel 自带按用户的在途合并：房间页 / 未读 tick / IPC 共用一次 server/jump
      const channel = await getRoomChannel(userId)
      if (revision !== accountRevision)
        return
      if (data.channels[key] && data.channels[key].channelId)
        return
      debug('[pocket-unread] 频道解析成功', userId, '->', channel.serverId, channel.channelId)
      data.channels[key] = { ...channel, resolvedAt: Date.now() }
      touched = true
    }
    catch (error) {
      if (revision !== accountRevision)
        return
      // token 失效上抛：调用方整轮/整页放弃；其余失败记空占位，按 TTL 再试
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      log('[pocket-unread] 房间频道解析失败，按无房间占位', userId, error)
      data.channels[key] = { serverId: '', channelId: '', resolvedAt: Date.now() }
      failed++
      if (!firstError)
        firstError = error
      touched = true
    }
  })
  return { attempted, failed, firstError, touched }
}

/**
 * 确保关注成员的房间频道都已解析（server/jump）：只解析缺失 / 空占位过期的条目，有效频道的归属
 * 由检测轮按 CHANNEL_RECHECK_TTL 复核。返回是否有结构变化（决定落盘）。
 */

async function ensureChannels(followedIds: number[]): Promise<{ dirty: boolean, unreadChanged: boolean }> {
  const data = store()
  const known = new Set(Object.keys(data.channels))
  let dirty = false
  let unreadChanged = false

  // 已取关成员：频道缓存与未读/水位一并清掉——房间已不在列表，markRead 无从触发，
  // 残留未读会永远计入 Dock 总数。注意后三者都以 channelId 为键，须按频道 id 逐个删
  for (const key of known) {
    if (!followedIds.includes(Number(key))) {
      debug('[pocket-unread] 成员已取关，清理频道缓存与未读状态', key)
      const hadUnread = !!data.unread[key]
      const channelIds = [data.channels[key]?.channelId, data.smallChannels[key]?.channelId]
        .filter((cid): cid is string => !!cid)
      delete data.channels[key]
      delete data.smallChannels[key]
      delete data.unread[key]
      for (const channelId of channelIds) {
        delete data.seenKeys[channelId]
        delete data.unreadChannels[channelId]
        delete data.readMarks[channelId]
        lastProbeAt.delete(channelId)
        accessDeniedUntil.delete(channelId)
        alignPending.delete(channelId)
        markEpoch.delete(channelId)
      }
      dirty = true
      if (hadUnread)
        unreadChanged = true
    }
  }

  const missing = missingChannelIds(followedIds)
  debug(
    '[pocket-unread] 频道解析：待解析',
    missing.length,
    '个 / 关注',
    followedIds.length,
    '个；无房间占位成员：',
    Object.entries(data.channels)
      .filter(([, c]) => !c.channelId)
      .map(([k]) => k)
      .join(',') || '无',
  )

  if (!missing.length)
    return { dirty, unreadChanged }

  const { touched } = await resolveMissingChannels(missing)
  return { dirty: dirty || touched, unreadChanged }
}

/**
 * 未归属频道自愈：lastMsgList 里同 server 下未登记的频道（可能是解析失败的关注成员房间，也可能是
 * 互动 / 未关注成员频道）用 room/info 反查房主：命中关注名单就补进归属表；ownerId>0 记正向缓存终身复用，
 * ownerId=0（无房主 / 频道不存在 / 归属不唯一）才记负缓存按 TTL 重试。
 * 返回结构变化，以及关闭频道集合是否变化（后者需单独触发广播）。
 */
async function healChannelOwners(
  lastMessages: PocketRoomLastMessage[],
  attributedChannelIds: Set<string>,
  followedIds: number[],
): Promise<{ changed: boolean, closedChanged: boolean }> {
  const data = store()
  const revision = accountRevision
  const now = Date.now()
  const unknown = [...new Set(lastMessages.map(item => item.channelId).filter(cid => cid && !attributedChannelIds.has(cid)))]
  const toResolve = unknown.filter((channelId) => {
    const closed = closedChannels.get(channelId)
    if (closed)
      return now - closed.resolvedAt > EMPTY_CHANNEL_TTL
    const cached = data.roomOwners[channelId]
    if (!cached)
      return true
    // 正向归属终身复用；负缓存（非房间频道）按 TTL 重试（明确的负缓存有更长的 expiresAt）
    return cached.ownerId === 0 && now > (cached.expiresAt ?? cached.resolvedAt + EMPTY_CHANNEL_TTL)
  })
  // 已关闭频道到期也要复核：房间重开后旧频道从 lastMsgList 消失就不再进 unknown，
  // 干等它出现便永远轮不到，渲染层的「已关闭」标记会永久残留。
  for (const [channelId, info] of closedChannels) {
    if (now - info.resolvedAt > EMPTY_CHANNEL_TTL && !toResolve.includes(channelId))
      toResolve.push(channelId)
  }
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
      if (revision !== accountRevision)
        return
      try {
        const channels = await getServerChannels(serverId)
        if (revision !== accountRevision)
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
  if (revision !== accountRevision)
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
    if (revision !== accountRevision)
      return
    try {
      const info = await getRoomChannelOwner(channelId)
      if (revision !== accountRevision)
        return
      // 复核时房间已重开：关闭集合里的旧记录作废，渲染层标记随快照消失
      if (closedChannels.delete(channelId))
        closedChanged = true
      data.roomOwners[channelId] = {
        ownerId: info.ownerId,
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
      const ownerKey = String(info.ownerId)
      if (info.ownerId && followedIds.includes(info.ownerId)) {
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
      else if (info.ownerId) {
        debug('[pocket-unread] 未归属频道属于未关注成员', channelId, '->', info.ownerId)
      }
      else {
        debug('[pocket-unread] 未归属频道无房主（非房间频道），记负缓存', channelId)
      }
    }
    catch (error) {
      if (revision !== accountRevision)
        return
      // token 失效上抛：整轮放弃
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      const message = error instanceof Error ? error.message : String(error)
      const gate = readRoomGate(error)
      if (gate && isSmallRoomGate(gate)) {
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
      else if (message.includes('关闭')) {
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
      else if (message.includes('频道不存在')) {
        // 翻牌/礼物回复等非成员房间：记负缓存按 TTL 重试，避免每轮重打必失败请求；已关闭的
        // 旧频道被删（房间重开换新频道）也走这里，标记一并作废。
        if (closedChannels.delete(channelId))
          closedChanged = true
        data.roomOwners[channelId] = { ownerId: 0, resolvedAt: Date.now(), expiresAt: Date.now() + NEGATIVE_CHANNEL_TTL }
        dirty = true
        debug('[pocket-unread] 非成员房间，记负缓存', channelId, message.slice(0, 60))
      }
      else {
        // 网络类失败不记缓存，下轮重试
        log('[pocket-unread] 频道归属反查失败（下轮重试）', channelId, error)
      }
    }
  })
  return { changed: dirty, closedChanged }
}

/**
 * 主动发现小房间：拉成员 server 的频道列表，对「大房间之外」的频道试 `room/info`，被
 * `questionId` 或赠送鸡腿门槛拦下的即小房间（公告等普通频道正常回包，一律不算）。lastMsgList 只在有新消息时
 * 回条，没人说话的新建小房间只能靠这个入口看见。归属按「server → 唯一关注成员」确定，多个成员时不猜。
 */
async function discoverSmallChannels(
  targets?: number[],
  force = false,
  lastMessages?: PocketRoomLastMessage[],
  extraChannels?: Map<number, PocketRoomChannel>,
): Promise<boolean> {
  const data = store()
  const revision = accountRevision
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
  const skipped: string[] = []
  // 指定成员却连大房间记录都没有（不在未读轮询的关注名单里）：永远不会进入下面的枚举
  if (targets) {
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
        skipped.push(`${userId}(大房间未解析)`)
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
      targets.includes(Number(owner)) && officialIds.has(owner) && !data.smallChannels[owner],
    )
    if (!force && !userRetry && !officialUnresolved && checkedAt !== undefined && now - checkedAt <= SMALL_DISCOVER_TTL) {
      skipped.push(`${entry.targetOwners.join('+')}(server ${entry.serverId} 距上次枚举 ${Math.round((now - checkedAt) / 1000)}s，未到 ${SMALL_DISCOVER_TTL / 1000}s)`)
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
    if (revision !== accountRevision)
      return
    const { serverId, owners, targetOwners, mainChannels } = entry
    const displayOwner = targetOwners.join('+')
    setDiscoverAt(serverId, freshDiscoverAt(serverId))
    try {
      let list = await getServerChannels(serverId, force)
      if (!list.length) {
        // server/detail 对未加入 / 受限 server 可能回空频道列表，退回复用预览回包里同 server 的频道：
        // 至少能把「有新消息的门禁频道」探测出来，不至于整个 server 永远无法发现小房间
        const fallback: PocketServerChannel[] = []
        const seenFallback = new Set<string>()
        for (const item of lastMessages ?? latestPreviews) {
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
        if (revision !== accountRevision)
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
          const info = await getRoomChannelOwner(candidate.channelId)
          // 正常回包：公告/互动等普通频道不是小房间；已解锁的小房间也会正常返回，
          // 需按 functionType + 房主匹配且唯一进一步识别（部分 server/detail 只给 ID/名称）
          normalCandidates.add(candidate.channelId)
          markAccessible(ownerKey, candidate, info)
          debug('[pocket-unread] 候选非小房间：room/info 正常回包', candidate.channelId, candidate.channelName || '无名字', 'owner', info.ownerId)
        }
        catch (error) {
          if (error instanceof Error && error.message.includes('登录已过期'))
            throw error
          const message = error instanceof Error ? error.message : String(error)
          const gate = readRoomGate(error)
          if (gate && isSmallRoomGate(gate)) {
            found.set(ownerKey, {
              channelId: candidate.channelId,
              ...(candidate.channelName ? { channelName: candidate.channelName } : {}),
              gate: gate.kind,
            })
            debug('[pocket-unread] 候选命中小房间：room/info 要求门禁', candidate.channelId, candidate.channelName || '无名字', gate.kind, gate.status)
            if (found.size >= targetSet.size)
              break
            continue
          }
          // 瞬态服务端错误（500 / 网络）不能当成「这个频道不是小房间」：标记本轮不确定，
          // 结束时不占用 30 分钟发现间隔，缩短重试避免漏掉新小房间
          const definitive = (gate !== null && gate.kind !== 'unknown')
            || message.includes('频道不存在')
            || message.includes('关闭')
          if (!definitive) {
            uncertain = true
            log('[pocket-unread] 候选探测瞬态失败（缩短重试）', candidate.channelId, candidate.channelName || '无名字', message.slice(0, 80))
            continue
          }
          // 频道不存在等：列表里可能残留已删频道，继续看下一个候选
          debug('[pocket-unread] 候选不可用（跳过）', candidate.channelId, candidate.channelName || '无名字', message.slice(0, 80))
        }
      }
      if (revision !== accountRevision)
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
          else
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
      if (revision !== accountRevision)
        return
      if (error instanceof Error && error.message.includes('登录已过期'))
        throw error
      log('[pocket-unread] 小房间主动发现失败（下轮重试）', displayOwner, serverId, error)
      // 失败不占用间隔：下一轮重试同一 server
      clearDiscoverAt(serverId)
      uncertainDiscoverServers.delete(serverId)
    }
  })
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
  return dirty || timestampsChanged
}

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

/** 房间接口回「频道不存在」：小房间被房主更新/删除后旧频道即此结局（原文见 healChannelOwners） */
function isChannelGone(error: unknown): boolean {
  return error instanceof Error && error.message.includes('频道不存在')
}

/** 取回 room/info 失败的定性结果（`getRoomChannelOwner` 挂在 `cause` 上）；拿不到 = 真网络异常 */
function readRoomGate(error: unknown): ChannelAccessGate | null {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
  if (!cause || typeof cause !== 'object')
    return null
  const gate = cause as Partial<ChannelAccessGate>
  return typeof gate.kind === 'string' ? gate as ChannelAccessGate : null
}

/** 只认暗号与赠送鸡腿（已实测）：贡献 / 守护与 unknown 不并入——认错会把别人的频道记成他的小房间 */
function isSmallRoomGate(gate: ChannelAccessGate): boolean {
  return gate.kind === 'question' || gate.kind === 'chicken-leg'
}

/**
 * room/info 元数据是否像「大房间主频道」：小房间（pocketType=1）、明确非聊天频道、
 * 以及官方 server 的非主频道都不能顶替大房间归属；字段缺失时保持兼容、按可归属处理。
 */
function isLikelyBigRoomChannel(info: { functionType?: string, channelPocketType?: number, serverType?: number }): boolean {
  if (info.functionType !== undefined && info.functionType !== 'CHAT_CHANNEL')
    return false
  if (info.channelPocketType === 1)
    return false
  if (info.serverType === 2 && info.channelPocketType !== 0)
    return false
  return true
}

/**
 * 已确认的非聊天频道功能类型（口袋48 7.1.44 GroupChannel 常量：
 * CHAT_CHANNEL / H5_INFO / ANSWER_INFO / USER_LIVE，后三个不是聊天频道）。
 * 只排除明确已知的值，未知 / 新枚举按候选保留，宁可多探一次 room/info，也不要漏掉小房间。
 */
const NON_CHAT_CHANNEL_FUNCTION_TYPES = new Set(['H5_INFO', 'ANSWER_INFO', 'USER_LIVE'])

/**
 * seine 频道元数据可提前排除的非房间频道：系统频道（type=0）或已知非聊天功能。
 * 元数据缺失或值不认识时一律保留探测。
 */
function isRoomProbeCandidate(candidate: PocketServerChannel): boolean {
  if (candidate.type === 0)
    return false
  const functionType = candidate.channelCustom?.channelFunctionType
  if (functionType && NON_CHAT_CHANNEL_FUNCTION_TYPES.has(functionType))
    return false
  return true
}

/** 频道活着、只是被门禁挡在外面（鸡腿 / 贡献 / 守护等）：跳过探测但不记失败，见 `probeChannels` */
function isAccessGate(error: unknown): boolean {
  return readRoomGate(error) !== null
}

/** 频道活着只是本账号无权访问：不计入连续失败作废，改走冷却重试（ACCESS_DENIED_COOLDOWN_MS） */
function isPermissionDenied(error: unknown): boolean {
  return isAccessGate(error) || (error instanceof Error && isRoomAccessDeniedMessage(error.message))
}

/** 按 channelId 作废小房间归属（房主更新后旧频道失效），返回是否命中；大房间的失效另属一摊 */
function dropSmallChannelByChannelId(channelId: string): boolean {
  const hit = Object.entries(store().smallChannels)
    .find(([, channel]) => channel.channelId === channelId)
  if (!hit)
    return false
  invalidateSmallChannel(Number(hit[0]))
  return true
}

/** 该频道是否为已登记的小房间（小房间不在 data.channels 里，失败计数逻辑另走一套） */
function isSmallChannelId(channelId: string): boolean {
  return Object.values(store().smallChannels).some(channel => channel.channelId === channelId)
}

/** 该小房间是否已关闭（hasMsgBoard=false）：关闭期间不再探测消息未读，等发现轮复核重开 */
function isClosedSmallChannelId(channelId: string): boolean {
  return Object.values(store().smallChannels).some(channel => channel.channelId === channelId && channel.closed === true)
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
function noteChannelFailure(channelId: string): boolean {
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
function clearChannelFailure(channelId: string): boolean {
  const data = store()
  for (const channel of [...Object.values(data.channels), ...Object.values(data.smallChannels)]) {
    if (channel.channelId === channelId && channel.failCount) {
      delete channel.failCount
      return true
    }
  }
  return false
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
  const revision = accountRevision
  const data = store()
  let dirty = false
  await mapWithConcurrency(candidates, concurrency, async ({ channelId, serverId, previewKey }) => {
    if (revision !== accountRevision)
      return
    if (isClosedSmallChannelId(channelId))
      return
    const epoch = markEpoch.get(channelId) ?? 0
    lastProbeAt.set(channelId, Date.now())
    try {
      const { messages } = await getRoomMessages(channelId, serverId, 0, 'member')
      // 探测在途期间发生了 markRead：本轮结果基于旧水位，放弃写回以免已读复活
      if (revision !== accountRevision || (markEpoch.get(channelId) ?? 0) !== epoch)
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
      if (revision !== accountRevision)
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

/** 由「按频道的未读」聚合出「按成员的房间快照」（markRead 局部清零后也复用它） */
function aggregate(): Record<string, UnreadRoomState> {
  const data = store()
  const smallChannelIds = new Set(Object.values(data.smallChannels).map(channel => channel.channelId))
  const ownerByChannel = new Map<string, string>()
  for (const [userId, channel] of Object.entries(data.channels)) {
    if (channel.channelId)
      ownerByChannel.set(channel.channelId, userId)
  }
  for (const [userId, channel] of Object.entries(data.smallChannels)) {
    if (channel.channelId)
      ownerByChannel.set(channel.channelId, userId)
  }
  const aggregated: Record<string, UnreadRoomState> = {}
  for (const [channelId, channel] of Object.entries(data.unreadChannels)) {
    if (channel.count <= 0)
      continue
    const ownerId = ownerByChannel.get(channelId)
    if (!ownerId)
      continue
    const entry = aggregated[ownerId] ?? { count: 0, bigCount: 0, smallCount: 0, latestTime: 0 }
    entry.count += channel.count
    if (smallChannelIds.has(channelId))
      entry.smallCount += channel.count
    else
      entry.bigCount += channel.count
    entry.latestTime = Math.max(entry.latestTime, channel.latestTime)
    aggregated[ownerId] = entry
  }
  return aggregated
}

/** 两份房间快照是否等价（决定是否需要广播 / 落盘） */
function sameSnapshot(a: Record<string, UnreadRoomState>, b: Record<string, UnreadRoomState>): boolean {
  const ids = Object.keys(a)
  if (ids.length !== Object.keys(b).length)
    return false
  return ids.every((id) => {
    const before = b[id]
    const after = a[id]
    return !!before
      && before.count === after.count
      && before.bigCount === after.bigCount
      && before.smallCount === after.smallCount
      && before.latestTime === after.latestTime
  })
}

/** 清空账号相关未读（未读 / 水位 / 触发锚）：有变化时落盘，有未读或预览时广播归零；频道缓存与账号无关，保留 */
export function clearAccountUnread(): void {
  accountRevision++
  const data = store()
  const hadUnread = Object.keys(data.unread).length > 0
  const hadPreviews = latestPreviews.length > 0
  const hadAccountState = hadUnread
    || Object.keys(data.seenKeys).length > 0
    || Object.keys(data.unreadChannels).length > 0
    || Object.keys(data.readMarks).length > 0
    || Object.keys(data.smallDiscoverAt).length > 0
  data.unread = {}
  data.seenKeys = {}
  data.unreadChannels = {}
  data.readMarks = {}
  data.smallDiscoverAt = {}
  uncertainDiscoverServers.clear()
  latestPreviews = []
  alignPending.clear()
  lastProbeAt.clear()
  accessDeniedUntil.clear()
  markEpoch.clear()
  // 轮次计数归零：新账号的首轮同样享受首轮名额与并发（lastProbeAt 刚清空，轮转也没依据了）
  probeRound = 0
  if (hadAccountState)
    persist()
  // 预览不持久化（重启由首轮检测重建），但渲染层镜像必须收到清空广播；
  // 故 publish 的门控独立于持久化状态，单独纳入 hadPreviews。
  if (hadUnread || hadPreviews)
    publish()
}

/** 单轮检测：登录态 → 关注名单 → 频道补齐 → 批量预览（触发）→ 拉列表计数 → 未归属频道自愈 */
async function tick(): Promise<void> {
  if (ticking)
    return
  ticking = true
  const revision = accountRevision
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
    if (revision !== accountRevision)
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
    if (revision !== accountRevision)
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
      const previewsCleared = latestPreviews.length > 0
      latestPreviews = []
      if (dirty || unfollowChanged)
        persist()
      if (unfollowChanged || previewsCleared)
        publish()
      return
    }

    // 批量预览只为判断「哪个频道有新消息」：首见（无触发锚）/ 身份键变化 → 进本轮探测队列
    const lastMessages = await getRoomLastMessages([...serverIds])
    if (revision !== accountRevision)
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
    const smallRound = probeRound % SMALL_PROBE_EVERY_ROUNDS === 0
    // 本进程内的首轮（lastProbeAt 全空、轮转没有依据）：名额与并发放宽，一次拉够
    const bootRound = probeRound === 0
    probeRound++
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
    if (revision !== accountRevision)
      return
    probeMs = lap()

    // 校对归属：旧频道只要还能读历史消息，探测就不会失败、失败自愈永远等不到。必须排在 probe
    // 之后——probe 会把旧频道重新写成「有未读」，校验晚一步才清得干净。
    const staleToCheck = smallRound
      ? staleChannels
      : staleChannels.filter(channelId => !smallChannelIds.has(channelId))
    await Promise.all(staleToCheck.map(async (channelId) => {
      const ownerKey = channelOwner.get(channelId)
      if (!ownerKey)
        return
      const before = data.channels[ownerKey]
      try {
        const channel = await getRoomChannel(Number(ownerKey))
        if (revision === accountRevision)
          reconcileRoomChannel(Number(ownerKey), channel)
      }
      catch (error) {
        debug('[pocket-unread] 补探频道归属校对失败（下一轮再试）', channelId, error)
      }
      // 补探已尝试校验归属：无变化 / 失败时 reconcile 不碰 resolvedAt，这里原地推后，
      // 免得本轮定期复核再为该成员打一次 jump（换房/关闭时 reconcile 已写入新条目，跳过）
      if (revision === accountRevision && before && data.channels[ownerKey] === before) {
        before.resolvedAt = Date.now()
        dirty = true
      }
    }))
    if (revision !== accountRevision)
      return
    staleMs = lap()

    // 有效频道定期复核：成员换房后旧频道若没有未读，补探永远轮不到它。每轮只复核最久未复核的
    // 几个，失败保留缓存并把 resolvedAt 顺延，不形成重试风暴。
    const recheckBefore = Date.now() - CHANNEL_RECHECK_TTL
    const rechecks = Object.entries(data.channels)
      .filter(([, channel]) => !!channel.channelId && channel.resolvedAt <= recheckBefore)
      .sort((a, b) => a[1].resolvedAt - b[1].resolvedAt)
      .slice(0, CHANNEL_RECHECK_PER_TICK)
    await Promise.all(rechecks.map(async ([userId, channel]) => {
      try {
        const updated = await getRoomChannel(Number(userId))
        if (revision === accountRevision)
          reconcileRoomChannel(Number(userId), updated)
      }
      catch (error) {
        debug('[pocket-unread] 频道归属定期复核失败（按 TTL 再试）', userId, error)
      }
      // 复核结果无变化时 reconcile 不会碰 resolvedAt：原地推后，避免同一批成员每轮重试
      if (revision === accountRevision && data.channels[userId] === channel) {
        channel.resolvedAt = Date.now()
        dirty = true
      }
    }))
    if (revision !== accountRevision)
      return
    recheckMs = lap()

    // 归属补全先于聚合：heal 处理 lastMsgList 里的未登记频道，discover 枚举频道列表补上
    // 「还没人说话、不在 lastMsgList 里」的新建小房间。两者都可能改变成员→频道归属
    const healed = await healChannelOwners(lastMessages, new Set(channelOwner.keys()), followedIds)
    if (revision !== accountRevision)
      return
    if (healed.changed)
      dirty = true
    // 关闭频道集合与未读计数无关，需单独触发快照广播
    const closedChanged = healed.closedChanged
    healMs = lap()
    if (await discoverSmallChannels(undefined, false, lastMessages))
      dirty = true
    if (revision !== accountRevision)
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
      if (revision !== accountRevision)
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
    const previewChanged = previewSignature(lastMessages) !== previewSignature(latestPreviews)
    latestPreviews = lastMessages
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
 * 把某频道的已读水位推到「当下」（拉一页最新消息取最新一条）。失败不回滚已清零的结果，改为挂起
 * ——下一轮先对齐再计数，免得刚读过的消息被当未读复活（挂起期间不计数）。
 */
async function alignReadMark(channel: StoredChannel): Promise<void> {
  const revision = accountRevision
  const data = store()
  try {
    const { messages } = await getRoomMessages(channel.channelId, channel.serverId, 0, 'member')
    if (revision !== accountRevision)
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
    if (revision !== accountRevision)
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
  const revision = accountRevision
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
    if (!channel || revision !== accountRevision)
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
      if (revision !== accountRevision)
        return
      if (error instanceof Error && error.message.includes('登录已过期'))
        authExpired = true
      alignPending.add(channel.channelId)
      log('[pocket-unread] 一键已读后对齐水位失败（下一轮补对齐）', channel.channelId, error)
    }
  })
  return { rooms, channels: targets.length }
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
  if (await discoverSmallChannels([userId], force, undefined, extraChannels))
    persist()
  return getSmallChannel(userId)
}

/** 清掉某频道的未读 / 水位 / 触发锚：频道失效或换成新频道时调用，大房间不走这里 */
function clearChannelRuntimeState(channelId: string): void {
  const data = store()
  delete data.unreadChannels[channelId]
  delete data.readMarks[channelId]
  delete data.seenKeys[channelId]
  lastProbeAt.delete(channelId)
  accessDeniedUntil.delete(channelId)
  alignPending.delete(channelId)
  markEpoch.delete(channelId)
}

/**
 * 同步小房间门禁的单一真相源：room/info 正常回包（null）清门禁并解除 403 冷却，
 * 拦截回包按 kind 落盘；变更时重算聚合、落盘并广播。只更新已登记的小房间，不动未读水位。
 */
export function syncSmallChannelGate(channelId: string, gate: ChannelAccessGateKind | null): void {
  if (!channelId)
    return
  const data = store()
  let changed = false
  for (const channel of Object.values(data.smallChannels)) {
    if (channel.channelId !== channelId)
      continue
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
  if (gate === null)
    accessDeniedUntil.delete(channelId)
  if (!changed)
    return
  data.unread = aggregate()
  persist()
  publish()
}

/** 消息接口返回 403 时同步主进程检测冷却：不要再按普通失败轮询探测该频道 */
export function markSmallChannelAccessDenied(channelId: string): void {
  if (!channelId)
    return
  accessDeniedUntil.set(channelId, Date.now() + ACCESS_DENIED_COOLDOWN_MS)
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

// ===== 生命周期（对端：app.ts） =====

/** 启动未读检测：立即跑一轮，之后按 POLL_MS 低频轮询；幂等 */
export function startPocketUnread(): void {
  if (timer)
    return
  // 首次启动：按当前激活账号挂载对应未读文件（登录态此前已 ensureAuthLoaded）
  if (!currentAccountId)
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
