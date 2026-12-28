import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'

/**
 * 房间消息流的状态机（纯函数，无 Vue 依赖）。关键不变量集中在这里，调用方只负责把结果写回响应式状态：
 * 1. 去重键：`seenIds` + `deletedIds` 共同过滤；同一批 incoming 内的重复 id 也只保留第一条。
 * 2. 排序：消息流始终按 msgTime 升序（旧在上、新在下）。
 * 3. 窗口裁剪：只在 append 且允许贴底跟播时生效；被裁掉的 id 必须同步从 seenIds 撤除，
 *    同时游标归零、清 exhausted（被裁段相对当前窗口就是更早历史）。
 * 4. 游标：只有 replace/prepend 会写历史游标；append 与推送不碰游标。
 * 5. prepend 失速：只有连续「无新增且游标未前移」达到 HISTORY_MISS_LIMIT 才判到头。
 */

export const MESSAGE_WINDOW_SIZE = 800
export const HISTORY_MISS_LIMIT = 2

export type RoomMessageStreamMode = 'replace' | 'prepend' | 'append'

export interface RoomMessageMergeInput {
  current: readonly PocketRoomMessageView[]
  incoming: readonly PocketRoomMessageView[]
  mode: RoomMessageStreamMode
  /** 当前已登记的消息 id（调用方拿到结果后把 fresh 的 id 加进去） */
  seenIds: ReadonlySet<string>
  /** 已删除消息 id（传播延迟内不回屏） */
  deletedIds: ReadonlySet<string>
  /** 贴底时允许裁剪窗口；上翻浏览历史时为 false */
  trimAllowed?: boolean
  maxSize?: number
}

export interface RoomMessageMergeResult {
  messages: PocketRoomMessageView[]
  /** 本批真正新增的消息（保留 incoming 顺序，用于判断是否追加/上翻有进展与更新预览） */
  fresh: PocketRoomMessageView[]
  /** 因窗口裁剪被移除的消息 id（调用方须从 seenIds 删除） */
  trimmedIds: string[]
  /** 本次是否发生裁剪；发生时游标与到头状态须重置 */
  trimmed: boolean
}

function byTime(a: PocketRoomMessageView, b: PocketRoomMessageView): number {
  return a.msgTime - b.msgTime
}

function ascending(list: readonly PocketRoomMessageView[]): PocketRoomMessageView[] {
  const page = [...list]
  if (page.some((item, i) => i > 0 && page[i - 1].msgTime > item.msgTime))
    page.sort(byTime)
  return page
}

/** 过滤已见/已删/同批重复 id，返回真正新增的消息 */
export function pickFreshMessages(
  incoming: readonly PocketRoomMessageView[],
  seenIds: ReadonlySet<string>,
  deletedIds: ReadonlySet<string>,
): PocketRoomMessageView[] {
  const accepted = new Set<string>()
  const fresh: PocketRoomMessageView[] = []
  for (const item of incoming) {
    if (seenIds.has(item.id) || deletedIds.has(item.id) || accepted.has(item.id))
      continue
    accepted.add(item.id)
    fresh.push(item)
  }
  return fresh
}

/** 按窗口上限裁剪消息流：返回保留部分与被裁 id */
export function trimRoomMessageWindow(
  list: readonly PocketRoomMessageView[],
  maxSize: number = MESSAGE_WINDOW_SIZE,
): { messages: PocketRoomMessageView[], trimmedIds: string[], trimmed: boolean } {
  if (maxSize <= 0 || list.length <= maxSize)
    return { messages: list as PocketRoomMessageView[], trimmedIds: [], trimmed: false }
  const kept = list.slice(list.length - maxSize)
  return {
    messages: kept,
    trimmedIds: list.slice(0, list.length - maxSize).map(item => item.id),
    trimmed: true,
  }
}

/** 合并一页/一条推送；replace 始终返回新数组（空页也清空），append/prepend 无新增时返回原数组 */
export function mergeRoomMessageStream(input: RoomMessageMergeInput): RoomMessageMergeResult {
  const fresh = pickFreshMessages(input.incoming, input.seenIds, input.deletedIds)
  if (input.mode === 'replace')
    return { messages: ascending(fresh), fresh, trimmedIds: [], trimmed: false }
  if (!fresh.length)
    return { messages: input.current as PocketRoomMessageView[], fresh: [], trimmedIds: [], trimmed: false }
  const page = fresh.length === 1 ? fresh : ascending(fresh)
  const prepend = input.mode === 'prepend'
  const left = prepend ? page : input.current
  const right = prepend ? input.current : page
  const combined = [...left, ...right]
  // 两段内部已有序。只有交界处逆序才重排整个窗口，同一时刻保留原拼接顺序。
  if (left.length && right.length && left[left.length - 1].msgTime > right[0].msgTime)
    combined.sort(byTime)
  if (prepend || input.trimAllowed === false) {
    return { messages: combined, fresh, trimmedIds: [], trimmed: false }
  }
  const trimmed = trimRoomMessageWindow(combined, input.maxSize ?? MESSAGE_WINDOW_SIZE)
  return {
    messages: trimmed.messages,
    fresh,
    trimmedIds: trimmed.trimmedIds,
    trimmed: trimmed.trimmed,
  }
}

/** 实际请求使用的游标：prepend 且游标为 0 时退回最早持有消息的 msgTime 兜底探测 */
export function resolveMessageQueryCursor(
  mode: RoomMessageStreamMode,
  requestedCursor: number,
  earliestHeldMsgTime: number,
): number {
  if (mode === 'prepend' && requestedCursor <= 0)
    return earliestHeldMsgTime
  return requestedCursor
}

export interface RoomHistoryState {
  cursor: number
  missStreak: number
  exhausted: boolean
}

/** 裁剪窗口后历史游标必须复位：下次上翻以当前最早消息重新锚定 */
export function resetHistoryStateAfterTrim(state: RoomHistoryState): RoomHistoryState {
  return { ...state, cursor: 0, missStreak: 0, exhausted: false }
}

/**
 * 页请求完成后的历史状态推进：
 * - append 不改变历史状态（轮询只追逐消息）；
 * - replace 只把游标写到服务端返回值；
 * - prepend 以「游标严格前移或有新增」为有进展，否则累计 miss；连续 HISTORY_MISS_LIMIT 次无进展判到头。
 */
export function advanceRoomHistoryState(input: {
  mode: RoomMessageStreamMode
  state: RoomHistoryState
  requestedCursor: number
  responseNextTime: number
  freshCount: number
}): RoomHistoryState {
  const { mode, state } = input
  if (mode === 'append')
    return state
  if (mode === 'replace')
    return { ...state, cursor: input.responseNextTime }
  const cursorAdvanced = input.responseNextTime > 0 && input.responseNextTime < input.requestedCursor
  const missStreak = input.freshCount > 0 || cursorAdvanced ? 0 : state.missStreak + 1
  return {
    cursor: cursorAdvanced ? input.responseNextTime : 0,
    missStreak,
    exhausted: state.exhausted || missStreak >= HISTORY_MISS_LIMIT,
  }
}
