import type { DanmakuEmoteMap } from '@common/live-danmaku'
import type { DanmakuSegment } from '@renderer/utils/danmaku-content'
import { MAX_DANMAKU_ITEMS } from '@common/app-config'
import { splitDanmakuContent } from '@renderer/utils/danmaku-content'
import { shallowRef } from 'vue'

/** 作者名色调：区分消息类型（礼物金 / 系统灰），缺省为弹幕默认的品牌色 */
export type DanmakuAuthorTone = 'gift' | 'system'

/** 弹幕条目：seconds 为预计算的播放时刻（已排序） */
export interface DanmakuOverlayEntry {
  seconds: number
  content: string
  username: string
  /** 表情表 */
  emots?: DanmakuEmoteMap
}

export interface DanmakuOverlayItem {
  id: number
  content: string
  username: string
  tone?: DanmakuAuthorTone
  /** 发送者等级；缺省不显示等级徽章 */
  level?: number
  segments: DanmakuSegment[]
  // 气泡可被回收的时刻，使用宿主的时间轴
  expireAt: number
}

interface UseDanmakuOverlayOptions {
  /** 全量弹幕数据源（按 seconds 升序） */
  getEntries: () => DanmakuOverlayEntry[]
  /** 没有新弹幕时保留最近几条气泡 */
  getRetainedCount?: () => number
}

// 与录播分开：两边密度差一个数量级，要能各自调
const PLAYBACK_DISPLAY_SECONDS = 6
const LIVE_DISPLAY_SECONDS = 6

/** 二分查找第一条 seconds >= target 的弹幕下标 */
export function findBarrageIndex(entries: Array<{ seconds: number }>, target: number): number {
  let low = 0
  let high = entries.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (entries[mid].seconds < target)
      low = mid + 1
    else
      high = mid
  }
  return low
}

/**
 * 掐掉数组尾部已过期的气泡（最新一条在 [0]），保留指定数量的最新气泡。
 * 无需移除时原样返回同一个数组：引用不变，shallowRef 不触发重渲染。
 */
function dropExpired(items: DanmakuOverlayItem[], time: number, retainedCount = 0): DanmakuOverlayItem[] {
  let drop = 0
  while (drop < items.length - retainedCount && items[items.length - 1 - drop].expireAt < time)
    drop++
  return drop > 0 ? items.slice(0, items.length - drop) : items
}

/**
 * 录播弹幕叠加层引擎（左下角玻璃条）：数组即全部可见气泡，最新一条在 [0]（渲染于底部）。
 * 不自带渲染循环，宿主在 timeupdate 调 advanceTo 推进，seek/重播走 seekTo。
 */
export function useDanmakuOverlay(options: UseDanmakuOverlayOptions) {
  const { getEntries, getRetainedCount = () => 0 } = options

  // 可见气泡，[0] 为最新；旧的自数组尾部挤出
  const items = shallowRef<DanmakuOverlayItem[]>([])
  // getEntries() 的游标：advanceTo 推进、seekTo 二分重置
  let cursor = 0
  let nextId = 0

  function spawn(entry: DanmakuOverlayEntry) {
    if (!entry.content)
      return

    const item: DanmakuOverlayItem = {
      id: nextId++,
      content: entry.content,
      username: entry.username,
      segments: splitDanmakuContent(entry.content, entry.emots),
      expireAt: entry.seconds + PLAYBACK_DISPLAY_SECONDS,
    }
    items.value = [item, ...items.value].slice(0, MAX_DANMAKU_ITEMS)
  }

  function processUpTo(time: number) {
    const list = getEntries()
    while (cursor < list.length && list[cursor].seconds <= time) {
      spawn(list[cursor])
      cursor++
    }
  }

  /** 推进进度（timeupdate 唯一入口）；反向跳转一律走 seekTo */
  function advanceTo(time: number) {
    processUpTo(time)
    items.value = dropExpired(items.value, time, getRetainedCount())
  }

  /**
   * seek / 重播时恢复展示窗口内的弹幕。启用保留时，从窗口起点再往前取几条，
   * 确保跳到长时间无新弹幕的位置时也能恢复当时可见的气泡。
   */
  function seekTo(time: number) {
    items.value = []
    const windowStart = findBarrageIndex(getEntries(), time - PLAYBACK_DISPLAY_SECONDS)
    cursor = Math.max(0, windowStart - getRetainedCount())
    advanceTo(time)
  }

  return { items, advanceTo, seekTo }
}

/** 待投放弹幕：showAt 为宿主时钟下的应显示时刻（秒） */
interface PendingDanmaku {
  content: string
  username: string
  tone?: DanmakuAuthorTone
  level?: number
  segments: DanmakuSegment[]
  showAt: number
}

// 待投放队列上限：兜住宿主定时器停摆或瞬时爆发；超出时丢排队最久的那条
const MAX_PENDING = 300

/**
 * 直播弹幕叠加层引擎。与录播引擎的关键差别：条目到达即排入待投放队列，不保留历史条目 ——
 * 录播用游标索引数组，头部裁剪会让游标错位，两者不能共用同一份状态。
 */
export function useLiveDanmakuOverlay(getRetainedCount: () => number = () => 0) {
  // 可见气泡，[0] 为最新；旧的自数组尾部挤出
  const items = shallowRef<DanmakuOverlayItem[]>([])
  let pending: PendingDanmaku[] = []
  let nextId = 0

  /** 排入一条弹幕；showAt 到点后由 tick 投放 */
  function push(
    content: string,
    username: string,
    showAt: number,
    meta?: { emots?: DanmakuEmoteMap, tone?: DanmakuAuthorTone, level?: number },
  ) {
    if (!content)
      return

    // 切分在入队时做一次：放渲染期会被反复 patch，白烧 CPU
    pending.push({
      content,
      username,
      tone: meta?.tone,
      level: meta?.level,
      segments: splitDanmakuContent(content, meta?.emots),
      showAt,
    })
    if (pending.length > MAX_PENDING)
      pending.shift()
  }

  /**
   * 宿主定时器唯一入口：先投放到点弹幕，再回收逾期气泡。投放须整表扫描——showAt 由调用方给，
   * 后入队的可以更早，队列不保证有序。
   */
  function tick(time: number) {
    if (pending.length > 0) {
      const due: PendingDanmaku[] = []
      const waiting: PendingDanmaku[] = []
      for (const item of pending)
        (item.showAt <= time ? due : waiting).push(item)
      pending = waiting

      if (due.length > 0) {
        // 后到的排在前（items[0] 渲染在底部），故 due 反转后整体前插
        const spawned: DanmakuOverlayItem[] = due.reverse().map(item => ({
          id: nextId++,
          content: item.content,
          username: item.username,
          tone: item.tone,
          level: item.level,
          segments: item.segments,
          expireAt: time + LIVE_DISPLAY_SECONDS,
        }))
        items.value = [...spawned, ...items.value].slice(0, MAX_DANMAKU_ITEMS)
      }
    }

    items.value = dropExpired(items.value, time, getRetainedCount())
  }

  /** 会话切换时清空：时间轴原点会重置，遗留的待投放弹幕在新轴上全是错时刻 */
  function reset() {
    pending = []
    items.value = []
  }

  return { items, push, tick, reset }
}
