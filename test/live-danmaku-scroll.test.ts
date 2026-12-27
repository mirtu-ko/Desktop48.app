import type { DanmakuOverlayItem } from '../src/renderer/src/composables/use-danmaku-overlay'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, shallowRef } from 'vue'
import {
  LIVE_DANMAKU_AUTO_RETURN_MS,
  useLiveDanmakuScroll,
} from '../src/renderer/src/composables/live/use-live-danmaku-scroll'

interface FakeScroller {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

function makeItem(id: number, content = `m${id}`, isSelf = false): DanmakuOverlayItem {
  return {
    id,
    content,
    username: isSelf ? '我' : `u${id}`,
    isSelf: isSelf || undefined,
    segments: [{ type: 'text', text: content }],
  }
}

function createFakeRaf() {
  let seq = 0
  const queue = new Map<number, (now: number) => void>()
  return {
    requestFrame: (cb: (now: number) => void) => {
      const id = ++seq
      queue.set(id, cb)
      return id
    },
    cancelFrame: (id: number) => {
      queue.delete(id)
    },
    stepAll: () => {
      const callbacks = [...queue.values()]
      queue.clear()
      for (const cb of callbacks)
        cb(Date.now())
    },
    pendingCount: () => queue.size,
  }
}

const scopes: ReturnType<typeof effectScope>[] = []

function setup(options: {
  initialItems?: DanmakuOverlayItem[]
  scrollHeight?: number
  clientHeight?: number
  scrollTop?: number
  reducedMotion?: boolean
} = {}) {
  const items = shallowRef<DanmakuOverlayItem[]>(options.initialItems ?? [makeItem(0), makeItem(1)])
  const visible = ref(true)
  const resetToken = ref(0)
  const trimChanges: boolean[] = []
  const raf = createFakeRaf()
  const scroller: FakeScroller = {
    scrollTop: options.scrollTop ?? 400,
    scrollHeight: options.scrollHeight ?? 600,
    clientHeight: options.clientHeight ?? 200,
  }

  const scope = effectScope()
  scopes.push(scope)
  const state = scope.run(() => useLiveDanmakuScroll({
    getItems: () => items.value,
    visible: () => visible.value,
    resetToken: () => resetToken.value,
    onTrimAllowanceChange: allowed => trimChanges.push(allowed),
    prefersReducedMotion: () => options.reducedMotion ?? true,
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  }))!
  state.scrollerRef.value = scroller as unknown as HTMLElement

  return {
    items,
    visible,
    resetToken,
    scroller,
    trimChanges,
    raf,
    ...state,
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  vi.useRealTimers()
})

describe('useLiveDanmakuScroll', () => {
  it('初始贴底态收到新弹幕自动跟随到底部，不计未读', async () => {
    const ctx = setup()
    ctx.scroller.scrollHeight = 680
    ctx.items.value = [...ctx.items.value, makeItem(2), makeItem(3)]
    await nextTick()
    await nextTick()

    expect(ctx.scroller.scrollTop).toBe(680)
    expect(ctx.atBottom.value).toBe(true)
    expect(ctx.unreadCount.value).toBe(0)
  })

  it('上翻离开底部后暂停跟随、关闭裁剪门控、开启顶部渐隐并累计未读数', async () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 120
    ctx.onScroll()

    expect(ctx.atBottom.value).toBe(false)
    expect(ctx.canScrollUp.value).toBe(true)
    expect(ctx.trimChanges).toEqual([false])

    ctx.scroller.scrollHeight = 720
    ctx.items.value = [...ctx.items.value, makeItem(2), makeItem(3), makeItem(4)]
    await nextTick()

    expect(ctx.scroller.scrollTop).toBe(120)
    expect(ctx.unreadCount.value).toBe(3)
  })

  it('离开底部满 10s 无操作自动回底，清零未读并恢复裁剪门控', () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 100
    ctx.onScroll()
    ctx.items.value = [...ctx.items.value, makeItem(2)]

    vi.advanceTimersByTime(LIVE_DANMAKU_AUTO_RETURN_MS - 1)
    expect(ctx.atBottom.value).toBe(false)

    vi.advanceTimersByTime(1)
    expect(ctx.atBottom.value).toBe(true)
    expect(ctx.unreadCount.value).toBe(0)
    expect(ctx.scroller.scrollTop).toBe(ctx.scroller.scrollHeight)
    expect(ctx.trimChanges).toEqual([false, true])
  })

  it('真实交互（wheel / scroll / ≥2px pointermove / keydown）会重置 10s 倒计时', () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 100
    ctx.onScroll()

    // wheel
    vi.advanceTimersByTime(8000)
    ctx.onUserWheel(-40)
    vi.advanceTimersByTime(8000)
    expect(ctx.atBottom.value).toBe(false)

    // 用户 scroll
    ctx.scroller.scrollTop = 80
    ctx.onScroll()
    vi.advanceTimersByTime(8000)
    expect(ctx.atBottom.value).toBe(false)

    // pointermove 初始坐标 + 大位移
    ctx.onPointerMove(10, 10)
    vi.advanceTimersByTime(8000)
    ctx.onPointerMove(14, 10)
    vi.advanceTimersByTime(8000)
    expect(ctx.atBottom.value).toBe(false)

    // keydown
    ctx.onKeyDown()
    vi.advanceTimersByTime(9999)
    expect(ctx.atBottom.value).toBe(false)
    vi.advanceTimersByTime(1)
    expect(ctx.atBottom.value).toBe(true)
  })

  it('同坐标合成 pointermove（位移 < 2px）不得误重置 10s 倒计时', () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 100
    ctx.onScroll()

    ctx.onPointerMove(50, 50)
    vi.advanceTimersByTime(6000)
    ctx.onPointerMove(51, 50)
    ctx.onPointerMove(50, 51)
    vi.advanceTimersByTime(4000)

    expect(ctx.atBottom.value).toBe(true)
  })

  it('按住指针（拖拽滚动条）期间挂起自动回底，松开后重新起算 10s', () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 100
    ctx.onScroll()

    vi.advanceTimersByTime(5000)
    ctx.onPointerDown()
    vi.advanceTimersByTime(30_000)
    expect(ctx.atBottom.value).toBe(false)

    ctx.onPointerUp()
    vi.advanceTimersByTime(LIVE_DANMAKU_AUTO_RETURN_MS - 1)
    expect(ctx.atBottom.value).toBe(false)
    vi.advanceTimersByTime(1)
    expect(ctx.atBottom.value).toBe(true)
  })

  it('手动滚回底部会取消计时器并清零未读；滚回顶部取消顶部渐隐', async () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 0
    ctx.onScroll()
    expect(ctx.canScrollUp.value).toBe(false)
    expect(ctx.atBottom.value).toBe(false)

    ctx.items.value = [...ctx.items.value, makeItem(2)]
    await nextTick()
    expect(ctx.unreadCount.value).toBe(1)

    ctx.scroller.scrollTop = ctx.scroller.scrollHeight - ctx.scroller.clientHeight - 5
    ctx.onScroll()
    expect(ctx.atBottom.value).toBe(true)
    expect(ctx.unreadCount.value).toBe(0)
    expect(ctx.canScrollUp.value).toBe(true)
    expect(ctx.trimChanges).toEqual([false, true])
  })

  it('本人发送 isSelf 弹幕即使处于上翻历史态也立即强制回底', async () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 50
    ctx.onScroll()
    expect(ctx.atBottom.value).toBe(false)

    ctx.scroller.scrollHeight = 700
    ctx.items.value = [...ctx.items.value, makeItem(2, '我的弹幕', true)]
    await nextTick()
    await nextTick()

    expect(ctx.atBottom.value).toBe(true)
    expect(ctx.unreadCount.value).toBe(0)
    expect(ctx.scroller.scrollTop).toBe(700)
  })

  it('平滑回底动画中途用户反向滚轮 / 拖动可打断并重新计时 10s', () => {
    const ctx = setup({ reducedMotion: false })
    ctx.scroller.scrollTop = 100
    ctx.onScroll()

    vi.advanceTimersByTime(LIVE_DANMAKU_AUTO_RETURN_MS)
    expect(ctx.raf.pendingCount()).toBe(1)

    // 先推进一帧让动画往前走
    vi.advanceTimersByTime(100)
    ctx.raf.stepAll()
    const afterFirstStep = ctx.scroller.scrollTop
    expect(afterFirstStep).toBeGreaterThan(100)

    // 模拟用户向上拖拽滚动条
    ctx.scroller.scrollTop = Math.max(0, afterFirstStep - 50)
    ctx.raf.stepAll()
    expect(ctx.raf.pendingCount()).toBe(0)
    expect(ctx.atBottom.value).toBe(false)

    // 重新计时 10s
    vi.advanceTimersByTime(LIVE_DANMAKU_AUTO_RETURN_MS - 1)
    expect(ctx.atBottom.value).toBe(false)
    vi.advanceTimersByTime(1)
    expect(ctx.raf.pendingCount()).toBe(1)
  })

  it('列表清空时复位 canScrollUp、unreadCount 与 atBottom', async () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 80
    ctx.onScroll()
    ctx.items.value = [...ctx.items.value, makeItem(2)]
    await nextTick()
    expect(ctx.unreadCount.value).toBe(1)

    ctx.items.value = []
    await nextTick()
    expect(ctx.atBottom.value).toBe(true)
    expect(ctx.canScrollUp.value).toBe(false)
    expect(ctx.unreadCount.value).toBe(0)
  })

  it('录播 seek 触发 resetToken 变更时立即贴底且不把重建的历史条目计入未读', async () => {
    const ctx = setup()
    ctx.scroller.scrollTop = 80
    ctx.onScroll()
    ctx.items.value = [...ctx.items.value, makeItem(2)]
    await nextTick()
    expect(ctx.atBottom.value).toBe(false)
    expect(ctx.unreadCount.value).toBe(1)

    // 模拟 seek 重建为更晚时刻的一批历史条目并递增 resetToken
    ctx.scroller.scrollHeight = 820
    ctx.items.value = [makeItem(10), makeItem(11), makeItem(12)]
    ctx.resetToken.value += 1
    await nextTick()
    await nextTick()

    expect(ctx.atBottom.value).toBe(true)
    expect(ctx.unreadCount.value).toBe(0)
    expect(ctx.scroller.scrollTop).toBe(820)
    expect(ctx.trimChanges).toEqual([false, true])
  })
})
