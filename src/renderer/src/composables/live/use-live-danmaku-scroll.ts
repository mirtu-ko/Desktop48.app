import type { DanmakuOverlayItem } from '@renderer/composables/use-danmaku-overlay'
import { nextTick, onScopeDispose, ref, watch } from 'vue'

/** 离开底部后无操作自动回底的延迟（毫秒） */
export const LIVE_DANMAKU_AUTO_RETURN_MS = 10_000
/** 距底不超过此像素视为已贴底（兼容 DPI 缩放与亚像素取整） */
export const LIVE_DANMAKU_BOTTOM_THRESHOLD_PX = 14
/** scrollTop 超过此像素时启用顶部渐隐遮罩 */
export const LIVE_DANMAKU_TOP_FADE_THRESHOLD_PX = 4
/** 过滤 DOM 追加引发的同坐标合成 pointermove，避免 10s 倒计时被新弹幕误重置 */
const MIN_POINTER_MOVE_DELTA_PX = 2

export interface UseLiveDanmakuScrollOptions {
  getItems: () => DanmakuOverlayItem[]
  visible: () => boolean
  /** 录播 seek / 换源重置序号：变化时立即贴底且不把重建的历史条目计入未读 */
  resetToken?: () => number
  /** 贴底 / 离底变化时通知数据层是否允许裁剪头部历史 */
  onTrimAllowanceChange?: (allowed: boolean) => void
  /** 可选注入，便于纯 Node 单测 */
  prefersReducedMotion?: () => boolean
  requestFrame?: (cb: (now: number) => void) => number
  cancelFrame?: (id: number) => void
}

function defaultPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function')
    return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * 直播弹幕滚动与 10s 自动回底状态机：
 * - 贴底态自动跟随新弹幕，并允许数据层裁剪超出常规上限的头部历史；
 * - 用户上翻后暂停跟随、统计未读新弹幕数、暂停头部裁剪，并启动 10s 无操作自动回底计时；
 * - 按住指针（如拖拽滚动条）期间挂起自动回底，松手后重新计时 10s；
 * - 本人发送新弹幕（isSelf）时立即强制平滑回底并清零未读。
 */
export function useLiveDanmakuScroll(options: UseLiveDanmakuScrollOptions) {
  const prefersReducedMotion = options.prefersReducedMotion ?? defaultPrefersReducedMotion
  const requestFrame = options.requestFrame ?? ((cb: (now: number) => void) => {
    if (typeof globalThis.requestAnimationFrame === 'function')
      return globalThis.requestAnimationFrame(cb)
    return globalThis.setTimeout(() => cb(Date.now()), 16) as unknown as number
  })
  const cancelFrame = options.cancelFrame ?? ((id: number) => {
    if (typeof globalThis.cancelAnimationFrame === 'function')
      globalThis.cancelAnimationFrame(id)
    else
      globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
  })

  const scrollerRef = ref<HTMLElement | null>(null)
  const atBottom = ref(true)
  const canScrollUp = ref(false)
  const unreadCount = ref(0)
  const pointerDown = ref(false)

  let autoReturnTimer: ReturnType<typeof setTimeout> | null = null
  let smoothRaf = 0
  let smoothToken = 0
  let programmaticScroll = false
  let lastPointerX: number | null = null
  let lastPointerY: number | null = null
  let lastMaxId = -1
  let trimAllowedReported = true

  function reportTrimAllowed(allowed: boolean) {
    if (trimAllowedReported === allowed)
      return
    trimAllowedReported = allowed
    options.onTrimAllowanceChange?.(allowed)
  }

  function clearAutoReturn() {
    if (autoReturnTimer !== null) {
      clearTimeout(autoReturnTimer)
      autoReturnTimer = null
    }
  }

  function cancelSmooth() {
    smoothToken += 1
    if (smoothRaf !== 0) {
      cancelFrame(smoothRaf)
      smoothRaf = 0
    }
  }

  function armAutoReturn() {
    clearAutoReturn()
    if (atBottom.value || pointerDown.value)
      return
    autoReturnTimer = setTimeout(() => {
      autoReturnTimer = null
      if (!atBottom.value && !pointerDown.value)
        scrollToBottom(true)
    }, LIVE_DANMAKU_AUTO_RETURN_MS)
  }

  function updateCanScrollUp(el: HTMLElement) {
    canScrollUp.value = el.scrollTop > LIVE_DANMAKU_TOP_FADE_THRESHOLD_PX
  }

  function reachBottom() {
    clearAutoReturn()
    atBottom.value = true
    unreadCount.value = 0
    reportTrimAllowed(true)
  }

  function leaveBottom() {
    atBottom.value = false
    reportTrimAllowed(false)
    armAutoReturn()
  }

  function scrollToBottom(smooth = false) {
    const el = scrollerRef.value
    if (!el) {
      reachBottom()
      return
    }
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
    const distance = maxScrollTop - el.scrollTop

    if (!smooth || prefersReducedMotion() || distance < 2) {
      cancelSmooth()
      programmaticScroll = true
      el.scrollTop = el.scrollHeight
      updateCanScrollUp(el)
      programmaticScroll = false
      reachBottom()
      return
    }

    cancelSmooth()
    clearAutoReturn()
    const token = smoothToken
    let from = el.scrollTop
    const duration = Math.min(380, Math.max(220, 180 + distance * 0.2))
    const start = Date.now()
    let expected = from

    const step = () => {
      smoothRaf = 0
      if (token !== smoothToken)
        return
      const targetEl = scrollerRef.value
      if (!targetEl) {
        reachBottom()
        return
      }
      const target = Math.max(0, targetEl.scrollHeight - targetEl.clientHeight)
      // 用户反向滚动接管：立即打断自动回底，交还控制权并重新计时 10s
      if (targetEl.scrollTop < expected - 2) {
        leaveBottom()
        return
      }
      if (targetEl.scrollTop >= target - 2) {
        programmaticScroll = true
        targetEl.scrollTop = targetEl.scrollHeight
        updateCanScrollUp(targetEl)
        programmaticScroll = false
        reachBottom()
        return
      }
      const progress = Math.max(0, Math.min(1, (Date.now() - start) / duration))
      if (progress >= 1) {
        programmaticScroll = true
        targetEl.scrollTop = targetEl.scrollHeight
        updateCanScrollUp(targetEl)
        programmaticScroll = false
        reachBottom()
        return
      }
      const eased = 1 - (1 - progress) ** 3
      const drift = targetEl.scrollTop - expected
      if (drift > 2) {
        if (eased < 0.99)
          from = (targetEl.scrollTop - target * eased) / (1 - eased)
        else
          from += drift
      }
      const nextTop = Math.max(targetEl.scrollTop, from + (target - from) * eased)
      programmaticScroll = true
      targetEl.scrollTop = nextTop
      updateCanScrollUp(targetEl)
      programmaticScroll = false
      expected = targetEl.scrollTop
      smoothRaf = requestFrame(step)
    }

    smoothRaf = requestFrame(step)
  }

  function notifyUserActivity() {
    if (!atBottom.value)
      armAutoReturn()
  }

  function onPointerDown() {
    pointerDown.value = true
    cancelSmooth()
    clearAutoReturn()
  }

  function onPointerUp() {
    if (!pointerDown.value)
      return
    pointerDown.value = false
    if (!atBottom.value)
      armAutoReturn()
  }

  function onPointerMove(clientX: number, clientY: number) {
    const moved = lastPointerX === null
      || lastPointerY === null
      || Math.abs(clientX - lastPointerX) >= MIN_POINTER_MOVE_DELTA_PX
      || Math.abs(clientY - lastPointerY) >= MIN_POINTER_MOVE_DELTA_PX
    lastPointerX = clientX
    lastPointerY = clientY
    if (!moved)
      return
    notifyUserActivity()
  }

  function onUserWheel(deltaY = 0) {
    if (smoothRaf !== 0 && deltaY < 0)
      cancelSmooth()
    notifyUserActivity()
  }

  function onKeyDown() {
    if (smoothRaf !== 0)
      cancelSmooth()
    notifyUserActivity()
  }

  function onScroll() {
    const el = scrollerRef.value
    if (!el)
      return
    updateCanScrollUp(el)
    if (programmaticScroll || smoothRaf !== 0)
      return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distance <= LIVE_DANMAKU_BOTTOM_THRESHOLD_PX) {
      reachBottom()
      return
    }
    leaveBottom()
  }

  function syncToBottomIfPinned() {
    if (atBottom.value)
      scrollToBottom(false)
    else if (scrollerRef.value)
      updateCanScrollUp(scrollerRef.value)
  }

  // 初始化末尾 ID 与重置序号，避免首次非空列表误计入旧项
  let lastResetToken = options.resetToken?.() ?? 0
  const initialItems = options.getItems()
  if (initialItems.length > 0)
    lastMaxId = initialItems[initialItems.length - 1].id

  function resetToLatest(list: DanmakuOverlayItem[]) {
    lastMaxId = list.length > 0 ? list[list.length - 1].id : -1
    if (list.length === 0)
      canScrollUp.value = false
    cancelSmooth()
    reachBottom()
    void nextTick(() => scrollToBottom(false))
  }

  watch(options.getItems, (list) => {
    const token = options.resetToken?.() ?? 0
    if (token !== lastResetToken) {
      lastResetToken = token
      resetToLatest(list)
      return
    }

    if (list.length === 0) {
      lastMaxId = -1
      canScrollUp.value = false
      cancelSmooth()
      reachBottom()
      return
    }

    const prevMaxId = lastMaxId
    const nextMaxId = list[list.length - 1].id
    let addedCount = 0
    let hasSelf = false
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i]
      if (item.id <= prevMaxId)
        break
      addedCount += 1
      if (item.isSelf)
        hasSelf = true
    }
    lastMaxId = Math.max(prevMaxId, nextMaxId)

    if (hasSelf) {
      reachBottom()
      void nextTick(() => scrollToBottom(true))
      return
    }
    if (atBottom.value) {
      void nextTick(() => scrollToBottom(false))
      return
    }
    if (addedCount > 0)
      unreadCount.value += addedCount
  })

  watch(() => options.resetToken?.() ?? 0, (token) => {
    if (token === lastResetToken)
      return
    lastResetToken = token
    resetToLatest(options.getItems())
  })

  watch(options.visible, (visible) => {
    if (visible) {
      reachBottom()
      void nextTick(() => scrollToBottom(false))
      return
    }
    clearAutoReturn()
    cancelSmooth()
  })

  onScopeDispose(() => {
    clearAutoReturn()
    cancelSmooth()
  })

  return {
    scrollerRef,
    atBottom,
    canScrollUp,
    unreadCount,
    pointerDown,
    scrollToBottom,
    onScroll,
    onPointerDown,
    onPointerUp,
    onPointerMove,
    onUserWheel,
    onKeyDown,
    notifyUserActivity,
    syncToBottomIfPinned,
  }
}
