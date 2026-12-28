/**
 * 房间提醒偏好、小房间解锁/可读判据与大房间名补齐（从 pocket-unread.ts 拆出）。
 *
 * 与 pocket-unread-store.ts / pocket-room-registry.ts / pocket-unread-marks.ts / pocket-unread.ts
 * 构成无环单向依赖；口袋接口统一从 `./pocket-auth`（barrel）导入，确保单测 mock 生效。
 */
import type { PocketRoomAlertMember, PocketRoomAlerts } from '@preload/ipc-contract'
import type { StoredChannel } from './pocket-unread-store'
import type { AlertTarget } from './room-alerts'
import { debug } from '../logger'
import {
  cachedRoomChannelName,
  getRoomMessages,
  getServerChannels,
  hasSessionRoomAccess,
  hasUnlockedRoomGate,
  inspectRoomChannel,
} from './pocket-auth'
import { isPermissionDenied, isSmallChannelId, markSmallChannelAccessDenied } from './pocket-room-registry'
import {
  accessDeniedUntil,
  closedChannels,
  getAccountRevision,
  getCurrentAccountId,
  persist,
  publish,
  store,
  trayRoomLabel,
} from './pocket-unread-store'

export function isOpenBigRoom(c: StoredChannel): boolean {
  return !!c.serverId && !!c.channelId && !c.closed && c.hasMsgBoard !== false && !c.pocketAccessMode && !c.channelPocketType
    && !closedChannels.has(c.channelId) && !accessDeniedUntil.has(c.channelId)
}

export function isKnownBigRoom(serverId: string, channelId: string): boolean {
  return !isSmallChannelId(channelId)
    && Object.values(store().channels).some(c => c.serverId === serverId && c.channelId === channelId && isOpenBigRoom(c))
}

/** 门禁通过与消息权限分开确认。没有门禁记录不代表已经解锁。 */
export function unlockedSmallChannel(userId: number): StoredChannel | undefined {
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

export async function verifySmallAlert(target: AlertTarget): Promise<boolean> {
  // room/info 自带 5 秒短缓存和同频道在途合并。只有后台新发言才需要复核。
  const revision = getAccountRevision()
  const state = await inspectRoomChannel(target.channelId)
  return revision === getAccountRevision() && state.status === 'ok' && !state.closed && smallAlertReady(target.userId)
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
