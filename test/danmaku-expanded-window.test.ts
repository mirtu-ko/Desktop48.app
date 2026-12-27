import type { ExpandedDanmakuEntry } from '@renderer/composables/use-danmaku-expanded-window'
import { resolveDanmakuAnchorIndex, useDanmakuExpandedWindow } from '@renderer/composables/use-danmaku-expanded-window'
import { describe, expect, it } from 'vitest'
import { effectScope, nextTick, ref, shallowRef } from 'vue'

function makeVodEntries(count: number): ExpandedDanmakuEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    seconds: index * 2,
    username: `user${index}`,
    content: index % 10 === 0 ? `高能瞬间 #${index}` : `普通弹幕 ${index}`,
  }))
}

function makeLiveEntries(count: number, startId = 0): ExpandedDanmakuEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: startId + index,
    receivedAt: 1_700_000_000_000 + (startId + index) * 1000,
    username: `fan${startId + index}`,
    content: (startId + index) % 5 === 0 ? `打call #${startId + index}` : `直播弹幕 ${startId + index}`,
  }))
}

describe('useDanmakuExpandedWindow', () => {
  it('录播模式：展开时按播放头锚定窗口并计算进度分隔线，seek 后自动跟随', async () => {
    const entries = shallowRef(makeVodEntries(1000))
    const loaded = ref(true)
    const expanded = ref(false)
    let now = 500 // 对应下标 250

    const scope = effectScope()
    const state = scope.run(() => useDanmakuExpandedWindow({
      mode: () => 'vod',
      getEntries: () => entries.value,
      loaded: () => loaded.value,
      expanded: () => expanded.value,
      getCurrentTime: () => now,
    }))!

    expect(state.windowEntries.value).toHaveLength(0)
    expect(state.progressAnchorIndex.value).toBe(-1)

    expanded.value = true
    await nextTick()

    expect(resolveDanmakuAnchorIndex(entries.value, now)).toBe(249)
    expect(state.windowStart.value).toBe(149)
    expect(state.windowEnd.value).toBe(549)
    expect(state.windowEntries.value).toHaveLength(400)
    expect(state.progressAnchorIndex.value).toBe(249)
    expect(state.topSpacerHeight.value).toBeGreaterThan(0)
    expect(state.bottomSpacerHeight.value).toBeGreaterThan(0)

    now = 1600
    await state.followAfterSeek(1600)
    expect(state.windowStart.value).toBe(699)
    expect(state.windowEnd.value).toBe(1000)
    expect(state.progressAnchorIndex.value).toBe(799)

    expanded.value = false
    await nextTick()
    expect(state.windowEntries.value).toHaveLength(0)
    expect(state.progressAnchorIndex.value).toBe(-1)

    scope.stop()
  })

  it('录播模式：搜索过滤全量弹幕且隐藏进度分隔线，清空后恢复播放头窗口', async () => {
    const entries = shallowRef(makeVodEntries(500))
    const loaded = ref(true)
    const expanded = ref(true)
    const now = 400

    const scope = effectScope()
    const state = scope.run(() => useDanmakuExpandedWindow({
      mode: () => 'vod',
      getEntries: () => entries.value,
      loaded: () => loaded.value,
      expanded: () => expanded.value,
      getCurrentTime: () => now,
    }))!

    await nextTick()
    expect(state.progressAnchorIndex.value).toBe(199)

    state.keyword.value = '高能瞬间'
    await nextTick()
    expect(state.displayEntries.value).toHaveLength(50)
    expect(state.windowStart.value).toBe(0)
    expect(state.windowEnd.value).toBe(50)
    expect(state.progressAnchorIndex.value).toBe(-1)

    await state.followAfterSeek(100)
    expect(state.windowStart.value).toBe(0)
    expect(state.progressAnchorIndex.value).toBe(-1)

    state.keyword.value = ''
    await nextTick()
    expect(state.displayEntries.value).toHaveLength(500)
    expect(state.windowStart.value).toBe(99)
    expect(state.progressAnchorIndex.value).toBe(199)

    scope.stop()
  })

  it('直播模式：展开贴底跟随新弹幕，上翻后累计未读且不显示录播进度分隔线', async () => {
    const entries = shallowRef(makeLiveEntries(600))
    const loaded = ref(true)
    const expanded = ref(true)

    const scope = effectScope()
    const state = scope.run(() => useDanmakuExpandedWindow({
      mode: () => 'live',
      getEntries: () => entries.value,
      loaded: () => loaded.value,
      expanded: () => expanded.value,
      getCurrentTime: () => 0,
    }))!

    await nextTick()
    expect(state.progressAnchorIndex.value).toBe(-1)
    expect(state.windowStart.value).toBe(200)
    expect(state.windowEnd.value).toBe(600)
    expect(state.atBottom.value).toBe(true)
    expect(state.unreadCount.value).toBe(0)

    // 贴底时收到新弹幕：窗口尾端跟随推进，不计未读
    entries.value = [...entries.value, ...makeLiveEntries(3, 600)]
    await nextTick()
    expect(state.windowEnd.value).toBe(603)
    expect(state.unreadCount.value).toBe(0)

    // 模拟用户上翻离底后收到 4 条新弹幕：累计未读数
    state.atBottom.value = false
    entries.value = [...entries.value, ...makeLiveEntries(4, 603)]
    await nextTick()
    expect(state.unreadCount.value).toBe(4)

    // 离底态下本人发弹幕：强制回底并清零未读
    entries.value = [
      ...entries.value,
      { id: 607, receivedAt: 1_700_000_700_000, username: '我', content: '自发弹幕', isSelf: true },
    ]
    await nextTick()
    expect(state.atBottom.value).toBe(true)
    expect(state.unreadCount.value).toBe(0)
    expect(state.windowEnd.value).toBe(608)

    // 再次离底后点击回到底部：恢复贴底并清零未读
    state.atBottom.value = false
    entries.value = [...entries.value, ...makeLiveEntries(2, 608)]
    await nextTick()
    expect(state.unreadCount.value).toBe(2)

    state.scrollToBottom()
    await nextTick()
    expect(state.atBottom.value).toBe(true)
    expect(state.unreadCount.value).toBe(0)
    expect(state.windowEnd.value).toBe(610)

    // 直播搜索：过滤本场历史
    state.keyword.value = '打call'
    await nextTick()
    expect(state.displayEntries.value.length).toBeGreaterThan(100)
    expect(state.windowStart.value).toBe(0)

    scope.stop()
  })
})
