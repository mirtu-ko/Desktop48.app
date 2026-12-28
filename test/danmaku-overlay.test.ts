import type { DanmakuOverlayEntry } from '../src/renderer/src/composables/use-danmaku-overlay'
import { describe, expect, it } from 'vitest'
import { findBarrageIndex, LIVE_DANMAKU_HARD_MAX_ITEMS, LIVE_DANMAKU_MAX_ITEMS, useDanmakuOverlay, useLiveDanmakuOverlay } from '../src/renderer/src/composables/use-danmaku-overlay'

/** 直播侧独有的待投放积压上限（push 只排队，投放交给 tick） */
const MAX_PENDING = 300

/** 造升序弹幕源，content 按序编号便于断言 */
function makeEntries(seconds: number[]): DanmakuOverlayEntry[] {
  return seconds.map((second, index) => ({
    seconds: second,
    content: `c${index}`,
    username: `u${index}`,
  }))
}

function setup(seconds: number[]) {
  const entries = makeEntries(seconds)
  return {
    entries,
    ...useDanmakuOverlay({ getEntries: () => entries }),
  }
}

/** 便于断言的紧凑形态：最新在前 */
function contents(items: { content: string }[]) {
  return items.map(item => item.content)
}

describe('findBarrageIndex', () => {
  it('空列表返回 0', () => {
    expect(findBarrageIndex([], 5)).toBe(0)
  })

  it('精确命中返回该条下标', () => {
    expect(findBarrageIndex(makeEntries([1, 3, 5]), 3)).toBe(1)
  })

  it('落在两条之间返回后一条下标（即第一条 >= target）', () => {
    expect(findBarrageIndex(makeEntries([1, 3, 5]), 4)).toBe(2)
  })

  it('小于全部返回 0，大于全部返回 length', () => {
    const list = makeEntries([1, 3, 5])
    expect(findBarrageIndex(list, 0.5)).toBe(0)
    expect(findBarrageIndex(list, 99)).toBe(3)
  })

  it('同秒重复时返回最前一条，游标不会跳过它们', () => {
    expect(findBarrageIndex(makeEntries([2, 2, 2]), 2)).toBe(0)
  })
})

describe('useDanmakuOverlay / advanceTo', () => {
  it('只投放 seconds <= time 的弹幕，按时间正序排列并携带 seconds 字段', () => {
    const { items, advanceTo } = setup([1, 2, 3])

    advanceTo(2)

    expect(contents(items.value)).toEqual(['c0', 'c1'])
    expect(items.value.map(item => item.seconds)).toEqual([1, 2])
  })

  it('同一时刻重复推进不会重复投放', () => {
    const { items, advanceTo } = setup([1, 2])

    advanceTo(2)
    advanceTo(2)

    expect(items.value).toHaveLength(2)
  })

  it('录播弹幕投放后不按时间过期消失（推进到任意远时刻仍保留）', () => {
    const { items, advanceTo } = setup([0])

    advanceTo(0)
    expect(items.value).toHaveLength(1)

    advanceTo(3600)
    expect(contents(items.value)).toEqual(['c0'])
  })

  it('进度静止（暂停）不回收已投放的弹幕', () => {
    const { items, advanceTo } = setup([0])

    advanceTo(0)
    advanceTo(0)

    expect(items.value).toHaveLength(1)
  })

  it('超过常规上限 LIVE_DANMAKU_MAX_ITEMS 时裁剪头部，只保留最新项', () => {
    const total = LIVE_DANMAKU_MAX_ITEMS + 5
    const { items, advanceTo } = setup(Array.from<number>({ length: total }).fill(0))

    advanceTo(0)

    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
    expect(items.value[0].content).toBe('c5')
    expect(items.value[LIVE_DANMAKU_MAX_ITEMS - 1].content).toBe(`c${total - 1}`)
  })

  it('上翻回看期间暂缓常规裁剪（受硬上限兜底），回底后 trim 裁回常规上限', () => {
    let canTrim = false
    const entries = makeEntries(Array.from<number>({ length: 650 }).map((_, index) => index))
    const { items, advanceTo, trim } = useDanmakuOverlay({
      getEntries: () => entries,
      canTrim: () => canTrim,
    })

    advanceTo(LIVE_DANMAKU_MAX_ITEMS + 9)
    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS + 10)
    expect(items.value[0].content).toBe('c0')

    advanceTo(649)
    expect(items.value).toHaveLength(LIVE_DANMAKU_HARD_MAX_ITEMS)
    expect(items.value[LIVE_DANMAKU_HARD_MAX_ITEMS - 1].content).toBe('c649')

    trim()
    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
    expect(items.value[LIVE_DANMAKU_MAX_ITEMS - 1].content).toBe('c649')

    canTrim = true
    advanceTo(649)
    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
  })

  it('空内容不投放（引擎侧兜底，正常已在解析阶段过滤）', () => {
    const entries: DanmakuOverlayEntry[] = [{ seconds: 0, content: '', username: 'u' }]
    const { items, advanceTo } = useDanmakuOverlay({ getEntries: () => entries })

    advanceTo(0)

    expect(items.value).toHaveLength(0)
  })

  it('投放到列表的 id 互不相同（模板 :key 依赖它）', () => {
    const { items, advanceTo } = setup([1, 2, 3])

    advanceTo(3)

    const ids = items.value.map(item => item.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('useDanmakuOverlay / seekTo', () => {
  it('回跳后只保留 seconds <= target 的历史弹幕（正序），清除未来未播放条目', () => {
    const { items, advanceTo, seekTo } = setup([1, 2, 3, 4])

    advanceTo(4)
    expect(items.value).toHaveLength(4)

    seekTo(2)

    expect(contents(items.value)).toEqual(['c0', 'c1'])
    expect(items.value.map(item => item.seconds)).toEqual([1, 2])
  })

  it('seek 到任意时刻立即恢复此前最近 LIVE_DANMAKU_MAX_ITEMS 条弹幕', () => {
    const total = LIVE_DANMAKU_MAX_ITEMS + 30
    const { items, seekTo } = setup(Array.from({ length: total }, (_, index) => index + 1))

    seekTo(total)

    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
    expect(items.value[0].content).toBe('c30')
    expect(items.value[LIVE_DANMAKU_MAX_ITEMS - 1].content).toBe(`c${total - 1}`)
  })

  it('seek 到早于首条的时刻结果为空', () => {
    const { items, seekTo } = setup([10, 11, 12, 20])

    seekTo(9)

    expect(items.value).toHaveLength(0)
  })

  it('seek 到超过最后一条的时刻仍保留历史弹幕不清空', () => {
    const { items, seekTo } = setup([1, 2])

    seekTo(999)

    expect(contents(items.value)).toEqual(['c0', 'c1'])
  })

  it('seek 到 0（重播）仅含 0s 弹幕', () => {
    const { items, seekTo } = setup([0, 1, 2])

    seekTo(0)

    expect(contents(items.value)).toEqual(['c0'])
  })

  it('重复 seek 到同一时刻结果稳定（幂等）', () => {
    const { items, seekTo } = setup([1, 2, 3])

    seekTo(3)
    const first = contents(items.value)
    seekTo(3)

    expect(contents(items.value)).toEqual(first)
  })

  it('回退后不重复投放：游标随目标时刻前移', () => {
    const { items, seekTo } = setup([1, 2, 3, 4, 5])

    seekTo(5)
    expect(items.value).toHaveLength(5)

    seekTo(3)

    expect(contents(items.value)).toEqual(['c0', 'c1', 'c2'])
  })

  it('seek 之后继续推进不漏投放也不重复', () => {
    const { items, seekTo, advanceTo } = setup([1, 2, 3, 4, 5])

    seekTo(2)
    expect(contents(items.value)).toEqual(['c0', 'c1'])

    advanceTo(3)
    expect(contents(items.value)).toEqual(['c0', 'c1', 'c2'])
  })
})

describe('useLiveDanmakuOverlay / tick', () => {
  it('push 只是排队，不到点不出现', () => {
    const { items, push } = useLiveDanmakuOverlay()

    push('迟到', 'u', 5)

    expect(items.value).toHaveLength(0)
  })

  it('tick 到 showAt 才投放，等于边界时投放', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    push('a', 'u', 5)

    tick(4.9)
    expect(items.value).toHaveLength(0)

    tick(5)
    expect(contents(items.value)).toEqual(['a'])
  })

  it('同一时刻重复 tick 不重复投放', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    push('a', 'u', 0)

    tick(0)
    tick(0)

    expect(items.value).toHaveLength(1)
  })

  it('同一批内按入队正序追加（最新一条在末尾，渲染在底部）', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    push('先到', 'u', 3)
    push('后到', 'u', 3)

    tick(3)

    expect(contents(items.value)).toEqual(['先到', '后到'])
  })

  it('直播弹幕投放后不按时间过期消失，且透传 isSelf 标记', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    push('普通消息', 'u', 0)
    push('我的消息', '我', 1, { isSelf: true })
    tick(0)
    tick(1)
    tick(3600)

    expect(contents(items.value)).toEqual(['普通消息', '我的消息'])
    expect(items.value[0].isSelf).toBeUndefined()
    expect(items.value[1].isSelf).toBe(true)
  })

  it('push 透传发送者装饰到投放条目与历史缓冲（徽章/榜单身份随消息快照走）', () => {
    const { items, history, push, tick } = useLiveDanmakuOverlay()
    const decorations = {
      badges: ['/mediasource/badge/small/jy_1_s.png'],
      seineBadges: [],
      specialBadges: [],
      nameplates: [],
      inTop: true,
    }
    push('上了榜', 'u', 0, { level: 12, decorations })
    tick(0)

    expect(items.value[0].level).toBe(12)
    expect(items.value[0].decorations).toBe(decorations)
    expect(history.value[0].decorations).toBe(decorations)
  })

  it('中途调小补偿后新排的弹幕不会被先前排的挡住（乱序容忍）', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    // 先按大补偿排一条远的，再把补偿调小排一条近的 —— 队列不再按 showAt 有序
    push('远', 'u', 20)
    push('近', 'u', 5)

    tick(5)
    expect(contents(items.value)).toEqual(['近'])

    tick(20)
    expect(contents(items.value)).toEqual(['近', '远'])
  })

  it('默认超过常规上限 LIVE_DANMAKU_MAX_ITEMS 时裁剪头部，保留最新项', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    for (let index = 0; index < LIVE_DANMAKU_MAX_ITEMS + 5; index++)
      push(`c${index}`, 'u', 0)

    tick(0)

    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
    expect(items.value[0].content).toBe('c5')
    expect(items.value[LIVE_DANMAKU_MAX_ITEMS - 1].content).toBe(`c${LIVE_DANMAKU_MAX_ITEMS + 4}`)
  })

  it('上翻回看期间暂缓常规裁剪（受硬上限兜底），回底后 trim 裁回常规上限', () => {
    let canTrim = false
    const { items, push, tick, trim } = useLiveDanmakuOverlay({ canTrim: () => canTrim })
    for (let index = 0; index < LIVE_DANMAKU_MAX_ITEMS + 10; index++)
      push(`c${index}`, 'u', 0)

    tick(0)
    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS + 10)
    expect(items.value[0].content).toBe('c0')

    // 分批推送突破硬上限时仍裁回 HARD_MAX_ITEMS
    for (let batch = 0; batch < 2; batch++) {
      for (let index = 0; index < 200; index++)
        push(`extra-${batch}-${index}`, 'u', 0)
      tick(0)
    }
    expect(items.value).toHaveLength(LIVE_DANMAKU_HARD_MAX_ITEMS)

    // 显式 trim 立即裁回常规上限
    trim()
    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
    expect(items.value[LIVE_DANMAKU_MAX_ITEMS - 1].content).toBe('extra-1-199')

    // 恢复 canTrim 后 tick 也会保持常规上限
    canTrim = true
    push('after-return', 'u', 1)
    tick(1)
    expect(items.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
    expect(items.value[LIVE_DANMAKU_MAX_ITEMS - 1].content).toBe('after-return')
  })

  it('待投放积压有上限：超出时丢排队最久的那条（保住最新）', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    for (let index = 0; index <= MAX_PENDING; index++)
      push(`c${index}`, 'u', 0)

    tick(0)

    expect(contents(items.value)).not.toContain('c0')
    expect(items.value[items.value.length - 1].content).toBe(`c${MAX_PENDING}`)
  })

  it('空内容不排入（引擎侧兜底，正常已在解析阶段过滤）', () => {
    const { items, push, tick } = useLiveDanmakuOverlay()
    push('', 'u', 0)

    tick(0)

    expect(items.value).toHaveLength(0)
  })

  it('reset 同时清空已投放与待投放（会话切换时时间轴原点会重置）', () => {
    const { items, push, tick, reset } = useLiveDanmakuOverlay()
    push('已投放', 'u', 0)
    tick(0)
    push('待投放', 'u', 100)

    reset()

    expect(items.value).toHaveLength(0)
    tick(1000)
    expect(items.value).toHaveLength(0)
  })
})
