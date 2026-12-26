/**
 * 开发调试：小房间 QChat 24/16 历史直读（绕过暗号 / 贡献门禁 + 直读消息流）。
 *
 * 所有绕过判定、开关切换重开、分页抓取与过滤都留在 dev 模块；
 * 正常 composable 只注入少量回调并按页面源调用 fetchPage。
 */
import type { RoomQChatHistoryPage } from '@common/room-qchat-history-dev'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { isDevSmallRoomQChatBypassEnabled } from '@renderer/utils/dev-flags'
import { normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import { computed, watch } from 'vue'

export interface RoomQChatBypassChannel {
  serverId: string
  channelId: string
  closed?: boolean
}

export interface RoomQChatHistoryPageViews {
  views: PocketRoomMessageView[]
  nextTime: number
}

export interface RoomQChatBypassOptions<Channel extends RoomQChatBypassChannel> {
  getSelectedUserId: () => number | null
  getViewMode: () => 'room' | 'small'
  getSmallChannel: () => Channel | null
  getMessages: () => readonly PocketRoomMessageView[]
  isOwnMessage: (message: PocketRoomMessageView) => boolean
  clearChat: () => void
  resetSmallGate: () => void
  ensureSmallQuestion: () => Promise<void>
  openChannel: (userId: number, channel: Channel) => Promise<void>
  isSmallLocked: () => boolean
}

export interface RoomQChatHistoryFetchParams {
  mode: 'replace' | 'prepend' | 'append'
  cursor: number
  scope: 'member' | 'all'
}

/**
 * 小房间 QChat 直读：开关、频道命中、历史分页，以及开关切换后立即重开当前小房间。
 * - replace / prepend：beginTime=0、endTime=游标（毫秒）；只看房主时最多连翻 4 页凑 12 条成员消息；
 * - append（轮询）：以最新持有消息向前 1s 作 beginTime 增量拉取；
 * - 只看房主按现有实时链路同口径过滤（房主本人或自己），与 HTTP /homeowner 的取数结果对齐。
 */
export function createRoomQChatBypass<Channel extends RoomQChatBypassChannel>(
  options: RoomQChatBypassOptions<Channel>,
) {
  const enabled = computed(() => isDevSmallRoomQChatBypassEnabled())

  /** 当前拉取频道是否命中「开发调试：小房间 QChat 直读」（仅小房间且开关开启） */
  function isBypassChannel(channel: { channelId: string }): boolean {
    return enabled.value
      && !!options.getSmallChannel()
      && options.getSmallChannel()!.channelId === channel.channelId
  }

  function latestHeldMsgTime(): number {
    let max = 0
    for (const item of options.getMessages()) {
      if (item.msgTime > 0 && item.msgTime > max)
        max = item.msgTime
    }
    return max
  }

  async function fetchPage(
    channel: { serverId: string, channelId: string },
    params: RoomQChatHistoryFetchParams,
  ): Promise<RoomQChatHistoryPageViews> {
    const bridge = window.__desktop48Dev
    if (!bridge)
      throw new Error('开发调试桥不可用，无法使用 QChat 历史直读')
    const memberOnly = params.scope === 'member'
    const selectedUserId = options.getSelectedUserId()
    const ownerId = selectedUserId === null ? '' : String(selectedUserId)
    const keepMessage = (view: PocketRoomMessageView) =>
      !memberOnly || view.userId === ownerId || options.isOwnMessage(view)
    const decode = (messages: RoomQChatHistoryPage['messages']) => messages
      .map(normalizePocketRoomQChatMessage)
      .filter((item): item is PocketRoomMessageView => item !== null)
      .filter(keepMessage)

    if (params.mode === 'append') {
      const newest = latestHeldMsgTime()
      const page = await bridge.roomQChatHistory({
        serverId: channel.serverId,
        channelId: channel.channelId,
        beginTime: newest > 1000 ? newest - 1000 : 0,
        endTime: 0,
        limit: 100,
      })
      return { views: decode(page.messages), nextTime: 0 }
    }

    const maxPages = memberOnly ? 4 : 1
    const targetMemberMsgs = 12
    const seenIds = new Set<string>()
    const collected: PocketRoomMessageView[] = []
    let endTime = params.mode === 'prepend' ? params.cursor : 0
    if (params.mode === 'prepend' && endTime <= 0) {
      const earliest = options.getMessages().reduce((min, item) => (item.msgTime > 0 && item.msgTime < min ? item.msgTime : min), Number.POSITIVE_INFINITY)
      endTime = Number.isFinite(earliest) ? earliest : 0
    }
    let nextTime = 0
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const page = await bridge.roomQChatHistory({
        serverId: channel.serverId,
        channelId: channel.channelId,
        beginTime: 0,
        endTime,
        limit: 100,
      })
      for (const view of decode(page.messages)) {
        if (seenIds.has(view.id))
          continue
        seenIds.add(view.id)
        collected.push(view)
      }
      nextTime = page.hasMore ? page.nextTime : 0
      if (!nextTime)
        break
      if (memberOnly && collected.length >= targetMemberMsgs)
        break
      if (pageIndex === maxPages - 1)
        break
      endTime = page.nextTime
    }
    return { views: collected, nextTime }
  }

  // 开发开关切换时重置门禁缓存并立即重开当前小房间（toggleVersion 防异步切换串台）
  let toggleVersion = 0
  watch(enabled, async (on) => {
    const version = ++toggleVersion
    options.resetSmallGate()
    const userId = options.getSelectedUserId()
    const channel = options.getSmallChannel()
    if (userId === null || !channel || channel.closed)
      return
    if (options.getViewMode() !== 'small') {
      // 大房间视图下关闭开关：重查门禁以恢复页签锁图标
      if (!on)
        void options.ensureSmallQuestion()
      return
    }
    options.clearChat()
    if (on) {
      await options.openChannel(userId, channel)
      return
    }
    await options.ensureSmallQuestion()
    if (toggleVersion !== version)
      return
    if (options.getViewMode() === 'small'
      && options.getSelectedUserId() === userId
      && options.getSmallChannel()?.channelId === channel.channelId
      && !options.isSmallLocked()) {
      await options.openChannel(userId, channel)
    }
  }, { flush: 'sync' })

  return { enabled, isBypassChannel, fetchPage }
}
