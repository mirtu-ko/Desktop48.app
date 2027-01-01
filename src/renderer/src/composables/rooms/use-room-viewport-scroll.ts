/**
 * 房间消息流视口滚动控制器：
 * - atBottom 钉底开关（仅用户主动上滚时退钉，媒体撑高/新消息追加保持贴底）；
 * - RAF 帧合并滚动监听、触顶自动翻历史；
 * - 可中断平滑回底（每帧重算目标并检测用户接管）；
 * - KeepAlive onDeactivated / onActivated 视口还原；
 * - 容器内原生 <video> 互斥播放与离屏暂停。
 */
import type { PocketRoomChatStatus, PocketRoomViewMode } from '@renderer/composables/rooms/types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ComputedRef, Ref, ShallowRef } from 'vue'
import { claimVideoSolo, pauseOffscreenVideos, releaseVideoSolo } from '@renderer/utils/video-solo'
import { ElMessage } from 'element-plus'
import { getCurrentInstance, nextTick, onActivated, onDeactivated, ref, watch } from 'vue'

export interface UseRoomViewportScrollOptions {
  messages: ShallowRef<PocketRoomMessageView[]>
  messageTrimAllowed: Ref<boolean>
  selectedUserId: Ref<number | null>
  viewMode: Ref<PocketRoomViewMode>
  chatStatus: Ref<PocketRoomChatStatus>
  pageVisible: ComputedRef<boolean>
  loadingMore: Ref<boolean>
  historyExhausted: Ref<boolean>
  historyError: Ref<string>
  loadMoreHistory: () => Promise<void>
  markRead: (userId: number, target: PocketRoomViewMode) => Promise<unknown>
  isEntryBusy: () => boolean
  onUserScrollUp: () => void
  onMeasureNewMessages: () => void
  onResetCardState: () => void
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function useRoomViewportScroll(options: UseRoomViewportScrollOptions) {
  const listRef = ref<HTMLElement | null>(null)
  const atBottom = ref(true)
  const newCount = ref(0)

  let lastSeenScrollTop = -1
  let preservingScroll = false
  let scrollEpoch = 0
  let savedScrollTop = 0
  let savedAtBottom = true
  let restoringScroll = false
  let smoothRaf = 0
  let smoothToken = 0
  let scrollRaf = 0

  watch(atBottom, (value) => {
    options.messageTrimAllowed.value = value
  }, { immediate: true })

  function cancelSmoothScroll(): void {
    smoothToken += 1
    if (smoothRaf !== 0) {
      cancelAnimationFrame(smoothRaf)
      smoothRaf = 0
    }
  }

  function flushPendingScroll(): void {
    if (scrollRaf === 0)
      return
    cancelAnimationFrame(scrollRaf)
    scrollRaf = 0
  }

  function markBottomReached(): void {
    const wasAtBottom = atBottom.value
    atBottom.value = true
    newCount.value = 0
    if (!wasAtBottom && options.pageVisible.value && !options.isEntryBusy()
      && options.chatStatus.value === 'ready'
      && options.selectedUserId.value !== null && options.messages.value.length) {
      void options.markRead(options.selectedUserId.value, options.viewMode.value)
    }
  }

  function smoothScrollToBottom(el: HTMLElement): void {
    cancelSmoothScroll()
    const token = smoothToken
    let from = el.scrollTop
    const distance = el.scrollHeight - el.clientHeight - from
    if (distance < 2) {
      el.scrollTop = el.scrollHeight
      lastSeenScrollTop = el.scrollTop
      markBottomReached()
      return
    }
    const duration = Math.min(520, 200 + distance * 0.15)
    const start = performance.now()
    let expected = from
    const step = (now: number) => {
      smoothRaf = 0
      if (token !== smoothToken || !el.isConnected)
        return
      const target = el.scrollHeight - el.clientHeight
      if (el.scrollTop >= target - 2) {
        el.scrollTop = el.scrollHeight
        expected = el.scrollTop
        lastSeenScrollTop = el.scrollTop
        markBottomReached()
        return
      }
      const drift = el.scrollTop - expected
      if (drift < -2)
        return
      const progress = Math.max(0, Math.min(1, (now - start) / duration))
      if (progress >= 1) {
        el.scrollTop = el.scrollHeight
        expected = el.scrollTop
        lastSeenScrollTop = el.scrollTop
        markBottomReached()
        return
      }
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2
      if (drift > 2) {
        if (eased < 0.99)
          from = (el.scrollTop - target * eased) / (1 - eased)
        else
          from += drift
      }
      el.scrollTop = Math.max(el.scrollTop, from + (target - from) * eased)
      expected = el.scrollTop
      smoothRaf = requestAnimationFrame(step)
    }
    smoothRaf = requestAnimationFrame(step)
  }

  function scrollToBottom(smooth = false): void {
    const el = listRef.value
    if (!el)
      return
    if (smooth && !prefersReducedMotion()) {
      smoothScrollToBottom(el)
      return
    }
    cancelSmoothScroll()
    el.scrollTop = el.scrollHeight
    lastSeenScrollTop = el.scrollTop
    if (smooth)
      markBottomReached()
  }

  async function loadHistory(trigger: 'manual' | 'scroll' | 'unread'): Promise<void> {
    if (options.loadingMore.value || options.historyExhausted.value || options.chatStatus.value !== 'ready'
      || (trigger !== 'manual' && options.historyError.value)) {
      return
    }
    const el = listRef.value
    if (!el) {
      await options.loadMoreHistory()
      return
    }
    const epoch = scrollEpoch
    const prevHeight = el.scrollHeight
    const prevTop = el.scrollTop
    const wasShort = prevHeight <= el.clientHeight
    preservingScroll = true
    try {
      await options.loadMoreHistory()
      await nextTick()
    }
    finally {
      if (epoch === scrollEpoch)
        preservingScroll = false
    }
    if (epoch !== scrollEpoch || listRef.value !== el || options.historyError.value)
      return
    if (smoothRaf === 0) {
      if (trigger === 'manual' && wasShort && el.scrollHeight > el.clientHeight) {
        // 短列表没有滚动事件，主动翻页后让用户看到新加载的历史。
        atBottom.value = false
        options.onUserScrollUp()
        el.scrollTop = 0
        lastSeenScrollTop = 0
      }
      else if (atBottom.value) {
        scrollToBottom()
      }
      else {
        el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
        lastSeenScrollTop = el.scrollTop
      }
    }
    if (trigger !== 'unread' && options.historyExhausted.value)
      ElMessage.info('没有更早的消息了')
  }

  function evaluateListScroll(): void {
    const el = listRef.value
    if (!el || !el.isConnected)
      return
    pauseOffscreenVideos(el)
    if (restoringScroll) {
      lastSeenScrollTop = el.scrollTop
      return
    }
    const prevSeen = lastSeenScrollTop
    lastSeenScrollTop = el.scrollTop
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    if (!nearBottom && prevSeen >= 0 && el.scrollTop < prevSeen - 1) {
      atBottom.value = false
      options.onUserScrollUp()
    }
    else if (nearBottom) {
      markBottomReached()
    }
    if (atBottom.value)
      newCount.value = 0
    if (!preservingScroll && smoothRaf === 0 && el.scrollTop < 60
      && options.chatStatus.value === 'ready' && !options.loadingMore.value && !options.historyExhausted.value) {
      void loadHistory('scroll')
    }
  }

  function onListScroll(): void {
    if (scrollRaf !== 0)
      return
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0
      evaluateListScroll()
    })
  }

  function onMediaLoad(): void {
    const el = listRef.value
    if (el)
      pauseOffscreenVideos(el)
    if (preservingScroll || !atBottom.value)
      return
    scrollToBottom()
  }

  function onListVideoPlay(event: Event): void {
    if (event.target instanceof HTMLVideoElement)
      claimVideoSolo(event.target)
  }

  function onListVideoPause(event: Event): void {
    if (event.target instanceof HTMLVideoElement)
      releaseVideoSolo(event.target)
  }

  function resetForRoomSwitch(): void {
    atBottom.value = true
    newCount.value = 0
    cancelSmoothScroll()
    lastSeenScrollTop = -1
  }

  watch(options.chatStatus, (status) => {
    if (status !== 'ready') {
      // 切换频道或消息范围会替换整页，旧视图的滚动状态和新消息数不能带过去。
      resetForRoomSwitch()
      scrollEpoch++
      preservingScroll = false
      flushPendingScroll()
    }
  }, { flush: 'sync' })

  watch(options.viewMode, cancelSmoothScroll)

  // 监听数组引用而非 length：消息窗口饱和后 800 → 800 仍须贴底 / 测长文 / 标已读
  watch(options.messages, async (list, prev) => {
    const len = list.length
    const oldLen = prev?.length
    void nextTick(() => options.onMeasureNewMessages())
    if (preservingScroll)
      return
    if (!atBottom.value) {
      if (oldLen !== undefined && len > oldLen)
        newCount.value += len - oldLen
      return
    }
    newCount.value = 0
    if (options.pageVisible.value && !options.isEntryBusy()
      && options.chatStatus.value === 'ready'
      && options.selectedUserId.value !== null && options.messages.value.length) {
      void options.markRead(options.selectedUserId.value, options.viewMode.value)
    }
    await nextTick()
    scrollToBottom()
  })

  // 首屏 replace 在 chatStatus 置为 ready 之前写入 messages；对不走 beginEntryMark 的路径
  // （如小房间解锁、切换消息范围），等首屏真正就绪后再补标已读，避免缓存预填提前吞掉未读。
  watch(options.chatStatus, (status, prev) => {
    if (status !== 'ready' || prev === 'ready' || !atBottom.value || preservingScroll)
      return
    if (options.pageVisible.value && !options.isEntryBusy()
      && options.selectedUserId.value !== null && options.messages.value.length) {
      void options.markRead(options.selectedUserId.value, options.viewMode.value)
    }
  })

  if (getCurrentInstance()) {
    onDeactivated(() => {
      const el = listRef.value
      savedAtBottom = atBottom.value
      savedScrollTop = el && el.isConnected ? el.scrollTop : lastSeenScrollTop
      flushPendingScroll()
      cancelSmoothScroll()
      options.onResetCardState()
    })

    onActivated(async () => {
      restoringScroll = true
      try {
        await nextTick()
        const el = listRef.value
        if (!el || !el.isConnected)
          return
        el.scrollTop = savedAtBottom ? el.scrollHeight : savedScrollTop
        lastSeenScrollTop = el.scrollTop
        if (savedAtBottom)
          markBottomReached()
      }
      finally {
        restoringScroll = false
      }
    })
  }

  return {
    listRef,
    atBottom,
    newCount,
    prefersReducedMotion,
    onListScroll,
    onMediaLoad,
    onLoadMore: () => loadHistory('manual'),
    fillLoadPage: () => loadHistory('unread'),
    scrollToBottom,
    cancelSmoothScroll,
    onListVideoPlay,
    onListVideoPause,
    resetForRoomSwitch,
  }
}
