import type { DanmakuEmoteMap } from '@common/live-danmaku'
import type { DanmakuSegment } from '@renderer/utils/danmaku-content'
import type { PocketEntryBanner, PocketSenderDecorations } from '@renderer/utils/pocket-chat-message'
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
  /** 本人发送的弹幕标记：用于高亮气泡并在发送后强制回底 */
  isSelf?: boolean
  /** 录播弹幕出现时刻（秒）；供悬停时间戳跳转进度 */
  seconds?: number
  /** 直播弹幕收到时刻（墙钟毫秒）；供展开历史面板显示时间 */
  receivedAt?: number
  /** 发送者头像 URL（进场横幅展示用） */
  avatar?: string
  /** 进场横幅与着色配置（仅进场事件携带） */
  entry?: PocketEntryBanner
  /** 发送者装饰（徽章/粉丝牌/名牌/榜单身份）；B 站源与缺省消息不携带 */
  decorations?: PocketSenderDecorations
  segments: DanmakuSegment[]
}

interface UseDanmakuOverlayOptions {
  /** 全量弹幕数据源（按 seconds 升序） */
  getEntries: () => DanmakuOverlayEntry[]
  /** 是否允许将列表裁回 LIVE_DANMAKU_MAX_ITEMS；上翻浏览历史时返回 false 防止视口抖动 */
  canTrim?: () => boolean
}

/** 弹幕贴底时的常规保留条数（直播与录播共用） */
export const LIVE_DANMAKU_MAX_ITEMS = 200
/** 用户上翻回看历史期间暂缓常规裁剪，仅以此硬上限防止极端洪峰失控 */
export const LIVE_DANMAKU_HARD_MAX_ITEMS = 500
/** 直播展开历史/检索面板的独立有界缓冲上限，避免热门房间 200 条气泡被迅速冲掉 */
export const LIVE_DANMAKU_HISTORY_MAX_ITEMS = 3000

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

/** 二分查找第一条 seconds > target 的弹幕下标（上界，用于收集 seconds <= target 的条目） */
function findAfterBarrageIndex(entries: Array<{ seconds: number }>, target: number): number {
  let low = 0
  let high = entries.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (entries[mid].seconds <= target)
      low = mid + 1
    else
      high = mid
  }
  return low
}

/**
 * 录播弹幕叠加层引擎（正序常驻滚动流，与直播体验一致）：
 * - [0] 为最旧，[length - 1] 为最新（渲染在底部）；
 * - 弹幕上屏后不自动过期消失，仅按有界缓冲裁剪头部；
 * - 用户上翻浏览历史期间（canTrim() === false）暂缓常规裁剪，回底后调用 trim() 收回。
 * 不自带渲染循环，宿主在 timeupdate 调 advanceTo 推进，seek/重播走 seekTo。
 */
export function useDanmakuOverlay(options: UseDanmakuOverlayOptions) {
  const { getEntries, canTrim = () => true } = options

  // 已投放弹幕，正序排列（[0] 最旧，末尾最新）
  const items = shallowRef<DanmakuOverlayItem[]>([])
  // getEntries() 的游标：advanceTo 推进、seekTo 二分重置
  let cursor = 0
  let nextId = 0

  function collectRecent(entries: DanmakuOverlayEntry[], from: number, end: number, limit: number): DanmakuOverlayItem[] {
    const collected: DanmakuOverlayEntry[] = []
    for (let i = end - 1; i >= from && collected.length < limit; i--) {
      const entry = entries[i]
      if (entry.content)
        collected.push(entry)
    }
    collected.reverse()
    return collected.map(entry => ({
      id: nextId++,
      content: entry.content,
      username: entry.username,
      seconds: entry.seconds,
      segments: splitDanmakuContent(entry.content, entry.emots),
    }))
  }

  /** 将已投放列表立即裁回常规上限（用户回到底部时调用） */
  function trim() {
    if (items.value.length > LIVE_DANMAKU_MAX_ITEMS)
      items.value = items.value.slice(-LIVE_DANMAKU_MAX_ITEMS)
  }

  /** 推进进度（timeupdate 唯一入口）；反向跳转一律走 seekTo */
  function advanceTo(time: number) {
    const list = getEntries()
    if (cursor > list.length)
      cursor = list.length

    if (cursor >= list.length || list[cursor].seconds > time) {
      if (canTrim() && items.value.length > LIVE_DANMAKU_MAX_ITEMS)
        items.value = items.value.slice(-LIVE_DANMAKU_MAX_ITEMS)
      return
    }

    const end = findAfterBarrageIndex(list, time)
    if (end <= cursor) {
      if (canTrim() && items.value.length > LIVE_DANMAKU_MAX_ITEMS)
        items.value = items.value.slice(-LIVE_DANMAKU_MAX_ITEMS)
      return
    }

    const limit = canTrim() ? LIVE_DANMAKU_MAX_ITEMS : LIVE_DANMAKU_HARD_MAX_ITEMS
    const spawned = collectRecent(list, cursor, end, limit)
    cursor = end
    if (spawned.length === 0) {
      if (canTrim() && items.value.length > LIVE_DANMAKU_MAX_ITEMS)
        items.value = items.value.slice(-LIVE_DANMAKU_MAX_ITEMS)
      return
    }

    const next = [...items.value, ...spawned]
    items.value = next.length > limit ? next.slice(-limit) : next
  }

  /**
   * seek / 重播时恢复 target 及之前的最近 LIVE_DANMAKU_MAX_ITEMS 条弹幕（正序），
   * 清除未来未播放条目并允许用户立即上翻回看。
   */
  function seekTo(time: number) {
    const list = getEntries()
    const end = findAfterBarrageIndex(list, time)
    cursor = end
    items.value = end > 0 ? collectRecent(list, 0, end, LIVE_DANMAKU_MAX_ITEMS) : []
  }

  return { items, advanceTo, seekTo, trim }
}

/** 待投放弹幕：showAt 为宿主时钟下的应显示时刻（秒） */
interface PendingDanmaku {
  content: string
  username: string
  tone?: DanmakuAuthorTone
  level?: number
  isSelf?: boolean
  avatar?: string
  entry?: PocketEntryBanner
  decorations?: PocketSenderDecorations
  segments: DanmakuSegment[]
  showAt: number
}

// 待投放队列上限：兜住宿主定时器停摆或瞬时爆发；超出时丢排队最久的那条
const MAX_PENDING = 300

export interface UseLiveDanmakuOverlayOptions {
  /** 是否允许将列表裁回 LIVE_DANMAKU_MAX_ITEMS；上翻浏览历史时返回 false 防止视口抖动 */
  canTrim?: () => boolean
}

/**
 * 直播弹幕叠加层引擎（正序常驻滚动流）。
 * - [0] 为最旧，[length - 1] 为最新（渲染在底部）；
 * - 弹幕上屏后不自动过期消失，仅按有界缓冲裁剪头部；
 * - 用户上翻浏览历史期间（canTrim() === false）暂缓常规裁剪，回底后调用 trim() 收回。
 */
export function useLiveDanmakuOverlay(options: UseLiveDanmakuOverlayOptions = {}) {
  const canTrim = options.canTrim ?? (() => true)
  // 已投放弹幕，正序排列（[0] 最旧，末尾最新）
  const items = shallowRef<DanmakuOverlayItem[]>([])
  // 本场直播历史缓冲（供展开态检索与回看，独立于 200 条气泡上限）
  const history = shallowRef<DanmakuOverlayItem[]>([])
  let pending: PendingDanmaku[] = []
  let nextId = 0

  /** 排入一条弹幕；showAt 到点后由 tick 投放 */
  function push(
    content: string,
    username: string,
    showAt: number,
    meta?: { emots?: DanmakuEmoteMap, tone?: DanmakuAuthorTone, level?: number, isSelf?: boolean, avatar?: string, entry?: PocketEntryBanner, decorations?: PocketSenderDecorations },
  ) {
    if (!content)
      return

    // 切分在入队时做一次：放渲染期会被反复 patch，白烧 CPU
    pending.push({
      content,
      username,
      tone: meta?.tone,
      level: meta?.level,
      isSelf: meta?.isSelf,
      avatar: meta?.avatar,
      entry: meta?.entry,
      decorations: meta?.decorations,
      segments: splitDanmakuContent(content, meta?.emots),
      showAt,
    })
    if (pending.length > MAX_PENDING)
      pending.shift()
  }

  /** 将已投放列表立即裁回常规上限（用户回到底部时调用） */
  function trim() {
    if (items.value.length > LIVE_DANMAKU_MAX_ITEMS)
      items.value = items.value.slice(-LIVE_DANMAKU_MAX_ITEMS)
  }

  /**
   * 宿主定时器唯一入口：投放到点弹幕并按当前裁剪上限保留末尾最新项。
   * 投放须整表扫描——showAt 由调用方给，后入队的可以更早，队列不保证有序。
   */
  function tick(time: number) {
    if (pending.length > 0) {
      const due: PendingDanmaku[] = []
      const waiting: PendingDanmaku[] = []
      for (const item of pending)
        (item.showAt <= time ? due : waiting).push(item)
      pending = waiting

      if (due.length > 0) {
        const nowMs = Date.now()
        // 正序追加到末尾（最新一条在底部）
        const spawned: DanmakuOverlayItem[] = due.map(item => ({
          id: nextId++,
          content: item.content,
          username: item.username,
          tone: item.tone,
          level: item.level,
          isSelf: item.isSelf,
          receivedAt: nowMs,
          avatar: item.avatar,
          entry: item.entry,
          decorations: item.decorations,
          segments: item.segments,
        }))
        const next = [...items.value, ...spawned]
        const limit = canTrim() ? LIVE_DANMAKU_MAX_ITEMS : LIVE_DANMAKU_HARD_MAX_ITEMS
        items.value = next.length > limit ? next.slice(-limit) : next

        const nextHistory = [...history.value, ...spawned]
        history.value = nextHistory.length > LIVE_DANMAKU_HISTORY_MAX_ITEMS
          ? nextHistory.slice(-LIVE_DANMAKU_HISTORY_MAX_ITEMS)
          : nextHistory
        return
      }
    }

    if (canTrim() && items.value.length > LIVE_DANMAKU_MAX_ITEMS)
      items.value = items.value.slice(-LIVE_DANMAKU_MAX_ITEMS)
  }

  /** 会话切换时清空：时间轴原点会重置，遗留的待投放弹幕在新轴上全是错时刻 */
  function reset() {
    pending = []
    items.value = []
    history.value = []
  }

  return { items, history, push, tick, trim, reset }
}
