/**
 * 房间未读分割线、进房水位捕获、自动补页（最多 4 页）、跳转浮标与贴底自愈守卫。
 */
import type { PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode } from '@renderer/composables/rooms/types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ComponentPublicInstance, ComputedRef, Ref, ShallowRef } from 'vue'
import { useUnreadSeenGuard } from '@renderer/composables/use-unread-seen'
import { markRoomRead, unreadChannelOf } from '@renderer/stores/pocket-unread'
import { unreadShownText } from '@renderer/utils/room-unread'
import { useIntersectionObserver } from '@vueuse/core'
import { computed, nextTick, ref, watch } from 'vue'

/** 补页触顶上限：水位仍在更早窗口外时标记 beyond */
const UNREAD_FILL_MAX_PAGES = 4
/** 跳转后分割线距视口顶的比例 */
const UNREAD_ANCHOR_TOP_RATIO = 0.25

export interface UnreadAnchorState {
  userId: number
  target: 'room' | 'small'
  msgIdServer: string
  msgTime: number
  count: number
  beyond: boolean
}

export interface UseRoomUnreadDividerOptions {
  listRef: Ref<HTMLElement | null>
  messages: ShallowRef<PocketRoomMessageView[]>
  selectedUserId: Ref<number | null>
  viewMode: Ref<PocketRoomViewMode>
  messageScope: Ref<PocketRoomMessageScope>
  chatStatus: Ref<PocketRoomChatStatus>
  roomClosed: ComputedRef<boolean>
  historyExhausted: Ref<boolean>
  atBottom: Ref<boolean>
  pageVisible: ComputedRef<boolean>
  getRouteMemberQuery: () => unknown
  cancelSmoothScroll: () => void
  scrollToBottom: (smooth?: boolean) => void
  fillLoadPage: () => Promise<void>
  prefersReducedMotion: () => boolean
}

export function useRoomUnreadDivider(options: UseRoomUnreadDividerOptions) {
  const unreadAnchor = ref<UnreadAnchorState | null>(null)
  const unreadJumped = ref(false)
  let entryMarkDepth = 0

  function beginEntryMark(): void {
    entryMarkDepth += 1
  }

  function endEntryMark(): void {
    entryMarkDepth = Math.max(0, entryMarkDepth - 1)
  }

  function isEntryBusy(): boolean {
    return entryMarkDepth > 0
  }

  function resetUnreadAnchor(): void {
    unreadAnchor.value = null
    unreadJumped.value = false
  }

  const unreadIndex = computed(() => {
    const anchor = unreadAnchor.value
    if (!anchor || anchor.userId !== options.selectedUserId.value || anchor.target !== options.viewMode.value)
      return -1
    const list = options.messages.value
    if (anchor.msgIdServer) {
      const byId = list.findIndex(message => message.msgIdServer === anchor.msgIdServer)
      if (byId >= 0)
        return byId + 1 < list.length ? byId + 1 : -1
    }
    return list.findIndex(message => message.msgTime > anchor.msgTime)
  })

  const unreadRegionCount = computed(() =>
    unreadIndex.value >= 0 ? options.messages.value.length - unreadIndex.value : 0,
  )

  const unreadAnchorEl = ref<HTMLElement | null>(null)
  function setUnreadAnchorEl(el: Element | ComponentPublicInstance | null): void {
    unreadAnchorEl.value = el instanceof HTMLElement ? el : null
  }

  const unreadAnchorBeyond = computed(() =>
    unreadAnchor.value?.beyond === true && unreadIndex.value === 0,
  )

  const unreadShownLabel = computed(() =>
    unreadShownText({
      region: unreadRegionCount.value,
      snapshot: unreadAnchor.value?.count ?? 0,
      beyond: unreadAnchorBeyond.value,
    }),
  )

  const unreadDividerText = computed(() => {
    if (!unreadAnchor.value)
      return ''
    return unreadAnchorBeyond.value
      ? `新消息从更早开始（${unreadShownLabel.value} 条），上翻继续查看`
      : `以下是 ${unreadShownLabel.value} 条新消息`
  })

  const activeUnreadCount = computed(() => {
    const userId = options.selectedUserId.value
    if (userId === null)
      return 0
    const unread = unreadChannelOf(userId)
    return options.viewMode.value === 'small' ? unread.small : unread.big
  })

  useUnreadSeenGuard({
    unread: activeUnreadCount,
    selectedUserId: options.selectedUserId,
    viewMode: options.viewMode,
    atBottom: options.atBottom,
    pageVisible: options.pageVisible,
    hasMessages: computed(() => options.messages.value.length > 0),
    entryBusy: isEntryBusy,
    markRead: (userId, target) => void markRoomRead(userId, target),
  })

  const unreadAnchorIntersecting = ref(false)
  useIntersectionObserver(
    unreadAnchorEl,
    ([entry]) => { unreadAnchorIntersecting.value = entry?.isIntersecting === true },
    { root: options.listRef, rootMargin: '-24px 0px' },
  )
  const unreadAnchorVisible = computed(() => unreadAnchorEl.value !== null && unreadAnchorIntersecting.value)

  async function markRoomReadCapturing(userId: number, target: 'room' | 'small', count: number, entering = false): Promise<boolean> {
    if (options.selectedUserId.value !== userId || options.viewMode.value !== target)
      return false
    unreadJumped.value = false
    const prev = await markRoomRead(userId, target, entering && options.messageScope.value === 'member')
    if (options.selectedUserId.value !== userId || options.viewMode.value !== target)
      return false
    if (count <= 0 || !prev) {
      unreadAnchor.value = null
      return false
    }
    unreadAnchor.value = {
      userId,
      target,
      msgIdServer: String(prev.msgIdServer ?? ''),
      msgTime: prev.msgTime,
      count,
      beyond: false,
    }
    return true
  }

  async function settleRoomEnter(userId: number, unreadCount: number, mode: PocketRoomViewMode = 'room'): Promise<void> {
    if (options.selectedUserId.value !== userId || options.viewMode.value !== mode)
      return
    if (options.chatStatus.value !== 'ready') {
      unreadAnchor.value = null
      return
    }
    const hasContent = options.messages.value.length > 0
    const emptyRoom = !hasContent && (options.roomClosed.value || options.messageScope.value === 'all')
    if (!hasContent && !emptyRoom) {
      unreadAnchor.value = null
      return
    }
    await markRoomReadCapturing(userId, mode, hasContent ? unreadCount : 0, hasContent)
    if (unreadCount <= 0 || !hasContent)
      return
    if (options.selectedUserId.value !== userId)
      return
    await nextTick()
    options.scrollToBottom()
  }

  function jumpToUnread(): void {
    options.cancelSmoothScroll()
    unreadJumped.value = true
    const el = options.listRef.value
    const anchor = unreadAnchorEl.value
    if (!el || !anchor)
      return
    const anchorTop = el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top
    el.scrollTo({
      top: Math.max(0, anchorTop - el.clientHeight * UNREAD_ANCHOR_TOP_RATIO),
      behavior: options.prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }

  let fillRunningFor: UnreadAnchorState | null = null
  async function fillUnreadWindow(): Promise<void> {
    const anchor = unreadAnchor.value
    if (!anchor || fillRunningFor === anchor)
      return
    fillRunningFor = anchor
    try {
      for (let page = 0; page < UNREAD_FILL_MAX_PAGES; page++) {
        if (options.historyExhausted.value)
          return
        if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
          return
        const before = options.messages.value.length
        await options.fillLoadPage()
        if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
          return
        // 第 N 页补完才发现历史到头：此时全部历史已在窗口内，不能在第 4 页收尾时误标 beyond
        if (options.historyExhausted.value)
          return
        if (options.messages.value.length === before)
          return
      }
      if (unreadAnchor.value === anchor && unreadIndex.value === 0)
        unreadAnchor.value = { ...anchor, beyond: true }
    }
    finally {
      if (fillRunningFor === anchor)
        fillRunningFor = null
    }
  }

  watch(unreadIndex, (index) => {
    if (index === 0)
      void fillUnreadWindow()
  })

  watch(options.messageScope, () => {
    options.cancelSmoothScroll()
    resetUnreadAnchor()
  })

  watch(options.pageVisible, async (visible) => {
    if (!visible)
      return
    const rawQueryMember = options.getRouteMemberQuery()
    const queryMember = Number(Array.isArray(rawQueryMember) ? rawQueryMember[0] : rawQueryMember)
    if (Number.isFinite(queryMember) && queryMember > 0 && queryMember !== options.selectedUserId.value)
      return
    const userId = options.selectedUserId.value
    if (isEntryBusy() || userId === null || !options.messages.value.length || !options.atBottom.value)
      return
    const target = options.viewMode.value
    const hadUnread = activeUnreadCount.value
    if (hadUnread <= 0) {
      void markRoomRead(userId, target)
      return
    }
    beginEntryMark()
    try {
      await markRoomReadCapturing(userId, target, hadUnread)
    }
    finally {
      endEntryMark()
    }
  })

  return {
    unreadAnchor,
    unreadJumped,
    unreadIndex,
    unreadShownLabel,
    unreadDividerText,
    unreadAnchorVisible,
    beginEntryMark,
    endEntryMark,
    isEntryBusy,
    resetUnreadAnchor,
    setUnreadAnchorEl,
    markRoomReadCapturing,
    settleRoomEnter,
    jumpToUnread,
  }
}
