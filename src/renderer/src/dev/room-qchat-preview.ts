/**
 * 开发调试：小房间 QChat 24/16 历史只读预览。
 *
 * 仅提供开关判定、频道路由与历史分页；是否进入预览、门禁锁定态与写操作拦截
 * 由编排层和主进程共同控制。预览不解除门禁、不订阅频道、不接收实时推送。
 */
import type { RoomQChatHistoryPage } from '@common/room-qchat-history-dev'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { isDevSmallRoomQChatPreviewEnabled } from '@renderer/utils/dev-flags'
import { normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import { computed } from 'vue'

export interface RoomQChatPreviewChannel {
  serverId: string
  channelId: string
  closed?: boolean
}

export interface RoomQChatHistoryPageViews {
  views: PocketRoomMessageView[]
  nextTime: number
}

export interface RoomQChatPreviewOptions<Channel extends RoomQChatPreviewChannel> {
  getSelectedUserId: () => number | null
  getSmallChannel: () => Channel | null
  getMessages: () => readonly PocketRoomMessageView[]
  isOwnMessage: (message: PocketRoomMessageView) => boolean
}

export interface RoomQChatHistoryFetchParams {
  mode: 'replace' | 'prepend'
  cursor: number
  scope: 'member' | 'all'
}

/**
 * 小房间 QChat 只读历史预览：
 * - replace / prepend：beginTime=0、endTime=游标（毫秒）；只看房主时最多连翻 4 页凑 12 条成员消息；
 * - 只看房主按现有实时链路同口径过滤（房主本人或自己），与 HTTP /homeowner 的取数结果对齐；
 * - 不支持 append 轮询：预览态不接收实时消息，也不发起 HTTP 消息请求。
 */
export function createRoomQChatPreview<Channel extends RoomQChatPreviewChannel>(
  options: RoomQChatPreviewOptions<Channel>,
) {
  const enabled = computed(() => isDevSmallRoomQChatPreviewEnabled())

  /** 当前频道是否命中「小房间 QChat 只读预览」（仅小房间且开关开启） */
  function isPreviewChannel(channel: { channelId: string }): boolean {
    return enabled.value
      && !!options.getSmallChannel()
      && options.getSmallChannel()!.channelId === channel.channelId
  }

  async function fetchPage(
    channel: { serverId: string, channelId: string },
    params: RoomQChatHistoryFetchParams,
  ): Promise<RoomQChatHistoryPageViews> {
    const bridge = window.__desktop48Dev
    if (!bridge)
      throw new Error('开发调试桥不可用，无法使用 QChat 历史预览')
    const memberOnly = params.scope === 'member'
    const selectedUserId = options.getSelectedUserId()
    const ownerId = selectedUserId === null ? '' : String(selectedUserId)
    const keepMessage = (view: PocketRoomMessageView) =>
      !memberOnly || view.userId === ownerId || options.isOwnMessage(view)
    const decode = (messages: RoomQChatHistoryPage['messages']) => messages
      .map(normalizePocketRoomQChatMessage)
      .filter((item): item is PocketRoomMessageView => item !== null)
      .filter(keepMessage)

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

  return { enabled, isPreviewChannel, fetchPage }
}
