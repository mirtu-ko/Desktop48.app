/**
 * 房间未读计数、实时推送未读累加、在看缓冲、进房首页水位交接与已读对齐（从 pocket-unread.ts 拆出）。
 *
 * 与 pocket-unread-store.ts / pocket-room-registry.ts / pocket-room-alert-prefs.ts / pocket-unread.ts
 * 构成无环单向依赖；口袋接口统一从 `./pocket-auth`（barrel）导入，确保单测 mock 生效。
 */
import type { PocketMarkAllReadResult, PocketRoomReadMark } from '@preload/ipc-contract'
import type { WebContents } from 'electron'
import type { PocketRoomMessage } from './pocket-auth'
import type { ChannelUnread, ReadMark, StoredChannel } from './pocket-unread-store'
import type { AlertTarget } from './room-alerts'
import { mapWithConcurrency } from '@common/concurrency'
import { toMessageId } from '@common/pocket-ids'
import { OFFICIAL_POCKET_USER_ID, ROOM_MESSAGE_LIMIT } from '@common/pocket-rooms'
import { debug, log } from '../logger'
import { getRoomMessages, hasSessionRoomAccess } from './pocket-auth'
import { isOpenBigRoom, unlockedSmallChannel } from './pocket-room-alert-prefs'
import { dropSmallChannelByChannelId, isChannelGone, isPermissionDenied, markSmallChannelAccessDenied } from './pocket-room-registry'
import { aggregate, alignPending, getAccountRevision, lastProbeAt, markEpoch, persist, publish, store } from './pocket-unread-store'

// 进房只暂存主进程取到的水位，不信任渲染层消息 ID，也不把正文留给下一次进房。
export type RoomWindow = Pick<WebContents, 'id'>

export interface EntryPage {
  serverId: string
  channelId: string
  epoch: number
  unread?: ChannelUnread
  mark?: ReadMark
  receivedAt?: number
}

export interface EntryProbeContext {
  permissionPending: boolean
  /** 若当前在途补拉正共享这次进房首页，由调度层推进其世代号并返回 true */
  acceptSharedEntry?: (entry: EntryPage, nextEpoch: number) => boolean
}

const ENTRY_CONFIRM_MS = 2000
/** 聚焦在看房间时等待渲染层贴底确认已读的宽限窗口（与 previewTimer 的 300ms 预览防抖解耦） */
const VIEWED_FLUSH_MS = 2000
/** 一键已读后逐频道对齐水位的并发：与常态探测同量级，不因一次清很多房间同时打出一串消息页 */
const MARK_ALL_ALIGN_CONCURRENCY = 3

let viewing: {
  userId: number
  kind: AlertTarget['kind']
  pending?: { channelId: string, mark: ReadMark, count: number }
} | null = null
let viewedFlushTimer: ReturnType<typeof setTimeout> | undefined
let entryPages = new WeakMap<RoomWindow, EntryPage>()

function clearViewedFlushTimer(): void {
  if (!viewedFlushTimer)
    return
  clearTimeout(viewedFlushTimer)
  viewedFlushTimer = undefined
}

export function resetReadMarkState(): void {
  clearViewedFlushTimer()
  viewing = null
  entryPages = new WeakMap()
}

/** 计数口径同渲染层成员视图：homeowner 接口混入的官方系统账号发言不计入，否则角标会多出看不见的未读 */
export function countableMessages(messages: PocketRoomMessage[]): PocketRoomMessage[] {
  return messages.filter(message => message.userId !== OFFICIAL_POCKET_USER_ID)
}

/**
 * 列表按 msgTime 倒序，水位 ID 之前的都是未读。列表水位找不到通常代表整页都比它新，
 * 实时推送的水位则可能比列表更新。
 */
export function countNewer(messages: PocketRoomMessage[], mark: ReadMark): number {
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

export function setAlertView(userId: number | null, kind: AlertTarget['kind'] = 'room'): void {
  if (!viewing || viewing.userId !== userId || viewing.kind !== kind) {
    const flushed = flushViewedMessages()
    viewing = userId === null ? null : { userId, kind }
    if (flushed) {
      persist()
      publish()
    }
  }
}

function addUnread(channelId: string, pushed: ReadMark, count: number): boolean {
  const data = store()
  const entry = data.unreadChannels[channelId]
  // 初次访问为空房间时没有可用于锚定的历史消息，第一条实时发言也应计入。
  const mark = data.readMarks[channelId] ??= { msgTime: pushed.msgTime - 1, msgIdServer: '' }
  const sameTime = pushed.msgTime === mark.msgTime
  if (alignPending.has(channelId) || pushed.msgTime < mark.msgTime
    || (sameTime && (!pushed.msgIdServer || !mark.msgIdServer || pushed.msgIdServer === mark.msgIdServer))) {
    return false
  }
  const newest = pushed.msgTime >= (entry?.latestTime ?? 0)
  data.unreadChannels[channelId] = {
    count: Math.min(ROOM_MESSAGE_LIMIT, (entry?.count ?? 0) + count),
    latestTime: newest ? pushed.msgTime : entry.latestTime,
    pushed: newest ? pushed : entry.pushed,
  }
  data.unread = aggregate()
  markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
  return true
}

/** 前台翻历史时没有贴底确认，不能再依赖下一轮 HTTP 探测找回这批未读。 */
export function flushViewedMessages(): boolean {
  clearViewedFlushTimer()
  if (!viewing?.pending)
    return false
  const { channelId, mark, count } = viewing.pending
  viewing.pending = undefined
  const data = store()
  const channel = (viewing.kind === 'small' ? data.smallChannels : data.channels)[viewing.userId]
  if (channel?.channelId === channelId)
    return addUnread(channelId, mark, count)
  return false
}

export function recordRealtimePush(target: AlertTarget, message: PocketRoomMessage, mainWindowFocused: boolean): void {
  const { channelId, userId } = target
  const pushed = { msgTime: message.msgTime, msgIdServer: toMessageId(message.msgIdServer), fromPush: true }
  if (viewing?.userId === userId && viewing.kind === target.kind && mainWindowFocused) {
    // 窗口聚焦时用户也可能在翻历史。先记录推送位置，等页面贴底确认已读后才推进水位。
    const prior = viewing.pending?.channelId === channelId ? viewing.pending : undefined
    viewing.pending = {
      channelId,
      mark: prior && prior.mark.msgTime > pushed.msgTime ? prior.mark : pushed,
      count: (prior?.count ?? 0) + 1,
    }
    markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
    // 独立于 300ms 预览防抖：留足贴底确认窗口，超时未确认（如正在翻历史）再转入未读并广播。
    clearViewedFlushTimer()
    viewedFlushTimer = setTimeout(() => {
      viewedFlushTimer = undefined
      if (flushViewedMessages()) {
        persist()
        publish()
      }
    }, VIEWED_FLUSH_MS)
  }
  else {
    addUnread(channelId, pushed, 1)
  }
}

export function beginEntryPage(
  sender: RoomWindow,
  channelId: string,
  serverId: string,
  epoch: number,
  unread: ChannelUnread | undefined,
  eligible: boolean,
): EntryPage | undefined {
  entryPages.delete(sender)
  if (!eligible)
    return undefined
  const entry: EntryPage = { serverId, channelId, epoch, unread }
  entryPages.set(sender, entry)
  return entry
}

export function completeEntryPage(
  sender: RoomWindow,
  entry: EntryPage | undefined,
  channelId: string,
  unread: ChannelUnread | undefined,
  messages: PocketRoomMessage[],
): void {
  if (!entry || entryPages.get(sender) !== entry)
    return
  const newest = countableMessages(messages)[0]
  if (newest && newest.msgTime >= Math.max(unread?.latestTime ?? 0, store().readMarks[channelId]?.msgTime ?? 0)) {
    entry.mark = { msgTime: newest.msgTime, msgIdServer: newest.msgIdServer }
    entry.receivedAt = Date.now()
  }
}

function takeEntryMark(
  sender: RoomWindow,
  channel: StoredChannel,
  userId: number,
  small: boolean,
  probe?: EntryProbeContext,
): ReadMark | undefined {
  const page = entryPages.get(sender)
  entryPages.delete(sender)
  const { serverId, channelId } = channel
  if (!page?.mark || page.receivedAt === undefined || Date.now() - page.receivedAt > ENTRY_CONFIRM_MS
    || page.serverId !== serverId || page.channelId !== channelId || page.epoch !== (markEpoch.get(channelId) ?? 0)
    || alignPending.has(channelId) || probe?.permissionPending
    || page.unread !== store().unreadChannels[channelId] || !hasSessionRoomAccess(serverId, channelId)
    || (small ? !unlockedSmallChannel(userId) : !isOpenBigRoom(channel))) {
    return
  }
  // 仅这次进房确认的同一页可以按新水位重新计数。其他在途探测仍随 markEpoch 作废。
  const sharedConfirmed = probe?.acceptSharedEntry?.(page, page.epoch + 1) ?? false
  return page.unread?.count || sharedConfirmed ? page.mark : undefined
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
export async function markChannelRead(
  userId: number,
  target: 'room' | 'small' = 'room',
  entryWindow?: RoomWindow,
  getEntryProbe?: (channelId: string) => EntryProbeContext,
): Promise<PocketRoomReadMark | null> {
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
  const entryMark = entryWindow && takeEntryMark(entryWindow, clearChannel, userId, target === 'small', getEntryProbe?.(channelId))
  // 无论有无未读都先递增世代号：在途的 probeChannels 基于旧水位算出的回包须作废，避免已读复活
  markEpoch.set(channelId, (markEpoch.get(channelId) ?? 0) + 1)
  const unread = data.unreadChannels[channelId]
  let confirmed = unread?.pushed ?? entryMark
  if (viewing?.userId === userId && viewing.kind === target && viewing.pending?.channelId === channelId) {
    const pushed = viewing.pending.mark
    viewing.pending = undefined
    clearViewedFlushTimer()
    if (pushed.msgTime >= Math.max(mark?.msgTime ?? 0, unread?.latestTime ?? 0))
      confirmed = pushed
  }
  const markChanged = confirmed && (mark?.msgTime !== confirmed.msgTime
    || mark.msgIdServer !== confirmed.msgIdServer || mark.fromPush !== confirmed.fromPush || data.seenKeys[channelId] !== undefined)
  if (confirmed) {
    data.readMarks[channelId] = confirmed
    delete data.seenKeys[channelId]
    alignPending.delete(channelId)
  }
  // 同一成员另一频道有未读时，聚合条目仍存在，不能据此判定本频道需要清零。
  if (!unread?.count) {
    if (markChanged)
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
  if (!confirmed)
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
export async function markAllChannelsRead(): Promise<PocketMarkAllReadResult> {
  flushViewedMessages()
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
