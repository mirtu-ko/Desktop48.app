/**
 * 房间未读持久化底座、运行时状态表与快照广播（从 pocket-unread.ts 拆出）。
 *
 * 与 pocket-room-registry.ts / pocket-unread.ts 构成无环单向依赖：
 * pocket-unread → pocket-room-registry → pocket-unread-store。
 * 口袋接口统一从 `./pocket-auth`（barrel）导入，确保单测 mock 生效。
 */
import type { PocketRoomAlerts, PocketRoomLastMessage, PocketUnreadBatch } from '@preload/ipc-contract'
import type { OfficialInfoItem } from '../data'
import type { TrayUnreadRoom } from '../tray'
import type { ChannelAccessGateKind } from './pocket-room-api'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { Database } from '../database'
import { broadcastIpc } from '../ipc/send'
import { debug, log } from '../logger'
import { SafeJSONFileSync } from '../safe-json-file-sync'
import { setTrayUnread } from '../tray'
import { getAuthState } from './pocket-auth'
import { countRoomEvent } from './room-stats'

/** 单个房间的未读快照 */
export interface UnreadRoomState {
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
export interface StoredChannel {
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
export interface ChannelUnread {
  /** 实时收到的最后一条发言，可直接用于已读对齐，无需再次拉页。 */
  pushed?: ReadMark
  /** 已数出的条数（列表接口一页封顶） */
  count: number
  /** 该频道最新一条计数消息的时刻（ms），聚合到房间快照用 */
  latestTime: number
}

/** 已读水位（channelId 为键）：优先按 id 定位水位那条（同毫秒多条不会错位），id 缺失时退回时刻比较 */
export interface ReadMark {
  msgTime: number
  msgIdServer: string
  /** 主进程实时推送可能先于 HTTP 列表到达，找不到该 ID 时按时刻比对。 */
  fromPush?: boolean
}

/** 关闭频道运行时信息（只存内存，随快照广播） */
export interface ClosedChannelInfo {
  serverId: string
  rank: number
  resolvedAt: number
}

/** 当前身份的未读状态，alerts 只包含当前登录者的提醒，按成员 ID 索引。 */
export interface StoredUnread {
  alerts: Record<string, PocketRoomAlerts>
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

/** 同一本机账号条目可以原地切换多个口袋身份，旧版只有一份平铺的 alerts。 */
interface UnreadFile extends Omit<StoredUnread, 'alerts'> {
  alertsByUserId?: Record<string, StoredUnread['alerts']>
  pendingAlerts?: { savedAt: number, alerts: StoredUnread['alerts'] }
  alerts?: StoredUnread['alerts']
}

export interface AccountIdentityChange {
  previousUserId: string
  sameSession: boolean
}

export type PreviewMessage = PocketRoomLastMessage & { serverId?: string, msgKey?: string }

let storeFile: SafeJSONFileSync<UnreadFile> | null = null
let stored: StoredUnread | null = null
// 落盘必须沿用挂载时的身份，此时凭证仓库可能已经切到了另一个用户。
let alertOwner = ''
let alertSavedAt = 0
let alertGroups = new Map<string, StoredUnread['alerts']>()
/** 已进入探测阶段的轮次计数：用于 SMALL_PROBE_EVERY_ROUNDS 的小房间降频 */
let probeRound = 0
/** 清空账号状态时作废上一账号在途的轮询与水位写回 */
let accountRevision = 0
/** 当前未读状态所属账号；null = 未登录（内存空快照，不写盘） */
let currentAccountId: string | null = null

// 由未读服务注册，存储层和频道注册表无需反向依赖订阅服务。
let alertHooks: { reset: () => void, refresh: () => void } | undefined

export function setUnreadAlertHooks(hooks: NonNullable<typeof alertHooks>): void {
  alertHooks = hooks
}

export function refreshStoredAlerts(): void {
  alertHooks?.refresh()
}
/** 最近一轮检测的 lastMsgList（仅本进程内）：随快照广播给渲染层做左列预览，替代房间页自有轮询 */
let latestPreviews: PreviewMessage[] = []

/** 各频道上次探测时刻（仅本进程内）：超过每轮名额时按它轮转，先挑最久没查的；重启后全视为最久没查 */
export const lastProbeAt = new Map<string, number>()
/** 只读官方副频道连续命中已确认预览的次数，仅当前会话有效。 */
export const stableAnnouncements = new Map<string, number>()
/** 等待首次水位的新频道及发现时刻。被拒后仍需初始化，但不能按原发现时刻回算未读。 */
export const pendingInitialAt = new Map<string, number | null>()

export function resetPendingInitialTime(channelId: string): void {
  if (pendingInitialAt.has(channelId))
    pendingInitialAt.set(channelId, null)
}

/** 临时故障的复核期限与上次成功解析时间分开，补探与定期复核共用。 */
export const ownerRetry = new Map<string, { at: number, failures: number }>()
/** 预览中待反查的未知频道。仅保存排队顺序，不跨账号或重启保留。 */
export const ownerCheckQueue = new Set<string>()
/** 门禁拒绝 / 暂无权限访问的频道冷却截止时刻（仅本进程内）：冷却期跳过探测，到期自动重试一次 */
export const accessDeniedUntil = new Map<string, number>()
/** 待对齐水位的频道（仅本进程内）：markRead 对齐失败时挂起，下一轮先对齐再计数（期间不计数） */
export const alignPending = new Set<string>()
/** 频道 markRead 世代号：递增后使在途的 probeChannels 回包作废，防止已读角标复活 */
export const markEpoch = new Map<string, number>()
/**
 * 本轮主动发现遇到过瞬态失败（500 / 网络）的 server（仅本进程内）：后台轮询仍等 5 分钟缩短间隔，
 * 但用户点进该成员房间时允许 refreshSmallChannel 立即重试，避免小房间入口被失败结果挡在门外。
 */
export const uncertainDiscoverServers = new Set<string>()
/** 已判定「房间关闭中」的旧留言频道（→ serverId + 复核时刻）：只存内存，随快照广播 */
export const closedChannels = new Map<string, ClosedChannelInfo>()

export function getAccountRevision(): number {
  return accountRevision
}

export function bumpAccountRevision(): number {
  accountRevision++
  return accountRevision
}

export function getCurrentAccountId(): string | null {
  return currentAccountId
}

export function getProbeRound(): number {
  return probeRound
}

export function nextProbeRound(): number {
  const current = probeRound
  probeRound++
  return current
}

export function resetProbeRound(): void {
  probeRound = 0
}

export function getLatestPreviews(): PreviewMessage[] {
  return latestPreviews
}

export function setLatestPreviews(items: PreviewMessage[]): void {
  latestPreviews = items
}

/** 预览身份键签名（channelId → msgKey）：变了才广播，未变不额外打扰渲染层 */
export function previewSignature(items: PreviewMessage[]): string {
  return items
    .map(item => `${item.channelId}=${item.msgKey || `${item.msgTime}:${item.msgContent}`}`)
    .sort()
    .join('|')
}

function emptyStored(): StoredUnread {
  return {
    alerts: {},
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
    const legacyFile = new SafeJSONFileSync<UnreadFile>(legacyPath)
    const loaded = legacyFile.read()
    if (!loaded)
      return
    const target = new SafeJSONFileSync<UnreadFile>(targetPath)
    target.write(loaded)
    legacyFile.remove()
    log('[pocket-unread] 旧版未读文件已迁移到当前账号')
  }
  catch (error) {
    log('[pocket-unread] 旧版未读文件迁移失败，保留旧文件', error)
  }
}

/** 切到指定账号的运行时状态：丢弃旧文件句柄、快照与轮询缓存 */
export function resetRuntimeState(accountId: string | null): void {
  alertHooks?.reset()
  currentAccountId = accountId
  storeFile = null
  stored = null
  alertOwner = ''
  alertSavedAt = 0
  alertGroups.clear()
  probeRound = 0
  latestPreviews = []
  alignPending.clear()
  lastProbeAt.clear()
  stableAnnouncements.clear()
  pendingInitialAt.clear()
  ownerRetry.clear()
  ownerCheckQueue.clear()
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
export function activeAccountId(): string | null {
  const state = getAuthState()
  return state.loggedIn && state.accountId ? state.accountId : null
}

function loadAlerts(loaded: UnreadFile | null, change?: AccountIdentityChange): StoredUnread['alerts'] {
  const state = getAuthState()
  alertOwner = state.loggedIn && state.accountId === currentAccountId ? state.userId || '' : ''
  alertSavedAt = state.savedAt || 0
  alertGroups = new Map(Object.entries(loaded?.alertsByUserId ?? {}))
  // 升级后第一次读文件也可能已经切号，此时旧设置属于切换前的用户。
  const legacyOwner = change ? change.previousUserId : alertOwner
  if (legacyOwner && loaded?.alerts && !alertGroups.has(legacyOwner))
    alertGroups.set(legacyOwner, loaded.alerts)

  // 登录时可能尚未拿到用户资料。临时设置仅在同一次登录校验补齐身份时转给本人。
  const pending = loaded?.pendingAlerts?.savedAt === alertSavedAt ? loaded.pendingAlerts.alerts : undefined
  if (!alertOwner)
    return change ? {} : pending ?? loaded?.alerts ?? {}
  const alerts = alertGroups.get(alertOwner) ?? {}
  return change?.sameSession && !change.previousUserId ? { ...alerts, ...(pending ?? loaded?.alerts) } : alerts
}

/** 惰性加载持久化状态（app.getPath 在应用 ready 前不可用，与 pocket-auth 同款时机） */
export function store(change?: AccountIdentityChange): StoredUnread {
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
      storeFile = new SafeJSONFileSync<UnreadFile>(filePath)
      migrateLegacyUnread(filePath)
    }
    const loaded = storeFile.read()
    stored = {
      alerts: loadAlerts(loaded, change),
      seenKeys: loaded?.seenKeys ?? {},
      unreadChannels: loaded?.unreadChannels ?? {},
      readMarks: loaded?.readMarks ?? {},
      channels: loaded?.channels ?? {},
      smallChannels: loaded?.smallChannels ?? {},
      roomOwners: loaded?.roomOwners ?? {},
      smallDiscoverAt: loaded?.smallDiscoverAt ?? {},
      unread: loaded?.unread ?? {},
    }
    if (change) {
      // 先在内存隔离身份，再尝试落盘。写入失败也不能重新读出旧身份的未读。
      clearUnreadData(stored)
      persist()
    }
    else if (loaded?.alerts || (loaded?.pendingAlerts && (alertOwner || loaded.pendingAlerts.savedAt !== alertSavedAt))) {
      persist()
    }
  }
  return stored
}

export function persist(): void {
  if (!currentAccountId || !storeFile || !stored)
    return
  try {
    const { alerts, ...data } = stored
    const enabled = Object.keys(alerts).length > 0
    if (alertOwner && enabled)
      alertGroups.set(alertOwner, alerts)
    else if (alertOwner)
      alertGroups.delete(alertOwner)
    storeFile.write({
      ...data,
      alertsByUserId: Object.fromEntries(alertGroups),
      pendingAlerts: !alertOwner && enabled ? { savedAt: alertSavedAt, alerts } : undefined,
    })
    countRoomEvent('unreadWrites')
  }
  catch (error) {
    log('[pocket-unread] 未读状态落盘失败（内存中不受影响）', error)
  }
}

/** 清掉某频道的未读 / 水位 / 触发锚：频道失效、换房或取关时调用 */
export function clearChannelRuntimeState(channelId: string): void {
  const data = store()
  delete data.unreadChannels[channelId]
  delete data.readMarks[channelId]
  delete data.seenKeys[channelId]
  lastProbeAt.delete(channelId)
  stableAnnouncements.delete(channelId)
  pendingInitialAt.delete(channelId)
  ownerRetry.delete(channelId)
  accessDeniedUntil.delete(channelId)
  alignPending.delete(channelId)
  markEpoch.delete(channelId)
}

/** 由「按频道的未读」聚合出「按成员的房间快照」（markRead 局部清零后也复用它） */
export function aggregate(): Record<string, UnreadRoomState> {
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
export function sameSnapshot(a: Record<string, UnreadRoomState>, b: Record<string, UnreadRoomState>): boolean {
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

/** 对外暴露的全量快照：只有 count>0 的房间会出现（userId 字符串键） */
export function snapshot(): PocketUnreadBatch {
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
    ...(Object.keys(store().alerts).length ? { alerts: store().alerts } : {}),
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
export function trayRoomLabel(userId: number, officials: OfficialInfoItem[]): string {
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
export function publish(): void {
  refreshStoredAlerts()
  const state = snapshot()
  debug('[pocket-unread] 广播未读快照 total:', state.total, 'rooms:', Object.keys(state.rooms).length)
  broadcastIpc('pocketUnreadBatch', state)
  countRoomEvent('unreadBroadcasts')
  try {
    app.setBadgeCount(state.total)
  }
  catch (error) {
    log('[pocket-unread] 应用角标设置失败', error)
  }

  // 托盘 / 菜单栏未读提示：角标、tooltip 与房间菜单共用同一份明细（非托盘场景为 no-op）
  setTrayUnread(trayRooms(state))
}

/**
 * 切换当前未读所属账号（accountId=null 表示未登录）：
 * 作废在途轮询、清空运行时缓存与内存快照，重新加载目标账号的未读文件并广播。
 * clearUnread=true 用于同一条目换身份（大/小号原地切换）：清掉旧身份的未读 / 水位 / 触发锚，
 * 但保留与账号身份无关的频道解析缓存。
 */
export function setActiveAccount(accountId: string | null, force = false, clearUnread = false, identity?: AccountIdentityChange): void {
  const next = accountId || null
  if (!force && !clearUnread && next === currentAccountId && (storeFile !== null || next === null))
    return
  accountRevision++
  const previousUserId = next === currentAccountId ? alertOwner : ''
  resetRuntimeState(next)
  if (clearUnread && next)
    store(identity ?? { previousUserId, sameSession: false })
  publish()
}

/** 账号条目被移除后删掉它的未读文件，避免残留旧账号水位与频道归属 */
export function removeAccountUnread(accountId: string): void {
  if (!accountId)
    return
  try {
    new SafeJSONFileSync<UnreadFile>(unreadFilePath(accountId)).remove()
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

function clearUnreadData(data: StoredUnread): void {
  data.unread = {}
  data.seenKeys = {}
  data.unreadChannels = {}
  data.readMarks = {}
  data.smallDiscoverAt = {}
}

/** 清空账号相关未读（未读 / 水位 / 触发锚）：有变化时落盘，有未读或预览时广播归零；频道缓存与账号无关，保留 */
export function clearAccountUnread(): void {
  alertHooks?.reset()
  accountRevision++
  const data = store()
  const hadUnread = Object.keys(data.unread).length > 0
  const hadPreviews = latestPreviews.length > 0
  const hadAccountState = hadUnread
    || Object.keys(data.seenKeys).length > 0
    || Object.keys(data.unreadChannels).length > 0
    || Object.keys(data.readMarks).length > 0
    || Object.keys(data.smallDiscoverAt).length > 0
  clearUnreadData(data)
  uncertainDiscoverServers.clear()
  latestPreviews = []
  alignPending.clear()
  lastProbeAt.clear()
  stableAnnouncements.clear()
  pendingInitialAt.clear()
  ownerRetry.clear()
  ownerCheckQueue.clear()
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
