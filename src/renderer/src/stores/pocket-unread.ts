/**
 * 房间未读镜像（模块级单例，同 stores/tasks.ts）。唯一真相在主进程（main/pocket48/pocket-unread.ts）：
 * 主进程 60s 轮询检测，未读变化经 pocketUnreadBatch 全量广播，本 store 只做镜像；
 * 检测轮的 lastMsgList 预览随同一份广播下来（roomPreviews），房间页左列预览据此更新。
 * markRead 走 invoke 由主进程推进已读水位后广播回来（本地乐观清零只为避免数字闪现）。
 */
import type { PocketMarkAllReadResult, PocketRoomAlerts, PocketRoomChannel, PocketRoomLastMessage, PocketRoomReadMark, PocketUnreadBatch, PocketUnreadRoomState } from '@preload/ipc-contract'
import { computed, ref } from 'vue'

/** 未读快照（字符串 userId → 单房间状态） */
const roomAlerts = ref<Record<string, PocketRoomAlerts>>({})
const unreadRooms = ref<Record<string, PocketUnreadRoomState>>({})

/** 全部房间未读总数（Dock「房间」角标用） */
const totalUnread = computed(() =>
  Object.values(unreadRooms.value).reduce((sum, item) => sum + item.count, 0))

/** 「房间关闭中」的旧留言频道（主进程快照镜像）：房间页据此标记左列并恢复按日期查看 */
const closedChannels = ref<PocketRoomChannel[]>([])

/**
 * 各频道最新一条消息镜像（channelId 为键）：主进程检测轮随快照广播，房间页左列预览据此更新
 * （替代页面自有轮询）。每次广播整 Map 换新以触发 watch。
 */
const roomPreviews = ref<Map<string, PocketRoomLastMessage>>(new Map())

function applyState(state: PocketUnreadBatch): void {
  roomAlerts.value = state.alerts ?? {}
  unreadRooms.value = state.rooms
  closedChannels.value = state.closedChannels ?? []
  roomPreviews.value = new Map(
    (state.previews ?? []).filter(item => item.channelId).map(item => [item.channelId, item]),
  )
}

let installed = false

/** 应用级安装：订阅未读广播并回取一次快照；幂等，每个窗口调用一次 */
export function installPocketUnread(): void {
  if (installed)
    return
  installed = true
  window.mainAPI.pocketUnreadBatch(applyState)
  void window.mainAPI.pocketUnreadState()
    .then(applyState)
    .catch((error) => {
      console.error('[pocket-unread] 未读快照回取失败:', error)
    })
}

/** 某房间未读数（无未读为 0），左列角标用 */
export function unreadCountOf(userId: number): number {
  return unreadRooms.value[String(userId)]?.count ?? 0
}

/** 大/小房间各自未读数，频道 tab 的点点用 */
export function unreadChannelOf(userId: number): { big: number, small: number } {
  const entry = unreadRooms.value[String(userId)]
  return { big: entry?.bigCount ?? 0, small: entry?.smallCount ?? 0 }
}

/**
 * 某房间最新一条未读的时刻（无未读为 0），左列「谁刚说话」排序用；取两频道最大值（与主进程 aggregate 同口径）。
 */
export function latestUnreadTimeOf(userId: number): number {
  return unreadRooms.value[String(userId)]?.latestTime ?? 0
}

/**
 * 标记房间已读（点进房间 / 贴底看到新消息时调用）。target 区分大房间 / 小房间：各有查看入口，进哪个清哪个。
 * 返回**清零前**的已读水位（null = 频道未解析 / 从未锚定 / 调用失败）供分割线定位；主进程同一次调用里
 * 先截水位再推水位。进房只告知主进程可复用刚取到的首页，不传渲染层消息 ID。
 */
export async function markRoomRead(userId: number, target: 'room' | 'small' = 'room', entering = false): Promise<PocketRoomReadMark | null> {
  const key = String(userId)
  const entry = unreadRooms.value[key]
  // 乐观清零：只清目标频道，另一路保留（主进程同样按频道拆分，广播稍后到达，值一致）
  if (entry && (target === 'small' ? entry.smallCount : entry.bigCount) > 0) {
    const kept = target === 'small' ? entry.bigCount : entry.smallCount
    const next = { ...unreadRooms.value }
    if (kept > 0) {
      next[key] = {
        ...entry,
        count: kept,
        bigCount: target === 'small' ? kept : 0,
        smallCount: target === 'small' ? 0 : kept,
      }
    }
    else {
      delete next[key]
    }
    unreadRooms.value = next
  }
  try {
    return await window.mainAPI.pocketMarkRead(userId, target, entering)
  }
  catch (error) {
    console.error('[pocket-unread] 标记已读失败:', error)
    return null
  }
}

/**
 * 一键已读：把主进程当前所有未读（大 / 小房间都算）一次清掉。与 markRoomRead 不同——
 * 不截分割线锚点，也不逐房间循环调用：主进程一次清零并广播，避免角标逐个消失 / 只清一半。
 * 先乐观清空镜像；主进程失败则回取快照还原，不让镜像与主进程分叉。
 */
export async function markAllRoomsRead(): Promise<PocketMarkAllReadResult | null> {
  const previous = unreadRooms.value
  unreadRooms.value = {}
  try {
    return await window.mainAPI.pocketMarkAllRead()
  }
  catch (error) {
    console.error('[pocket-unread] 一键已读失败:', error)
    // 先退回点击前的镜像；快照回取成功再用主进程权威值校准（回取也失败时界面至少不空着）
    unreadRooms.value = previous
    try {
      applyState(await window.mainAPI.pocketUnreadState())
    }
    catch (refreshError) {
      console.error('[pocket-unread] 一键已读失败后回取快照失败:', refreshError)
    }
    return null
  }
}

/** 房间未读全局镜像与已读标记（模块级单例） */
export function usePocketUnreadStore() {
  return { roomAlerts, unreadRooms, closedChannels, roomPreviews, totalUnread, unreadCountOf, unreadChannelOf, latestUnreadTimeOf, markRoomRead, markAllRoomsRead }
}

export default usePocketUnreadStore
