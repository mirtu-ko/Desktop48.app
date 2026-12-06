import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'

/**
 * 房间消息流的高频展示派生（纯函数、无 Vue 依赖，便于单测）：
 * - 原生 Date 格式化替代热循环里的 dayjs 解析（800 条消息分隔条重算提速一个量级）；
 * - 图片预览列表按消息 id 序列做引用复用，纯文字消息到达时不触发全量 PreviewImage / RoomAlbum 重渲染。
 */

/** 相邻两条消息间隔超过它才插时刻分隔：按 IM 惯例取 5 分钟 */
export const ROOM_TIME_GAP_MS = 5 * 60 * 1000

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function dayKeyOf(date: Date): number {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate()
}

/** HH:mm:ss（消息行右侧时刻）；空/非法时刻返回空串 */
export function formatClockTime(msgTime: number): string {
  if (!msgTime)
    return ''
  const date = new Date(msgTime)
  if (Number.isNaN(date.getTime()))
    return ''
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** MM-DD HH:mm（直播分享卡时刻行） */
export function formatShortTime(ts: number | string): string {
  if (!ts)
    return ''
  const date = new Date(typeof ts === 'string' && /^\d+$/.test(ts) ? Number(ts) : ts)
  if (Number.isNaN(date.getTime()))
    return ''
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/**
 * 预计算消息列表的时间分隔条（消息下标 → 文案）：
 * - 跨天：今天 / 昨天 / 本年 M月D日 / 跨年 YYYY年M月D日
 * - 同天断档超过 ROOM_TIME_GAP_MS：HH:mm
 */
export function computeMessageDividers(
  list: ReadonlyArray<{ msgTime?: number }>,
  now: Date = new Date(),
): Map<number, string> {
  const map = new Map<number, string>()
  if (!list.length)
    return map

  const nowYear = now.getFullYear()
  const todayKey = dayKeyOf(now)
  const yesterday = new Date(nowYear, now.getMonth(), now.getDate() - 1)
  const yesterdayKey = dayKeyOf(yesterday)

  let prevTime = 0
  let prevDayKey = 0

  for (let index = 0; index < list.length; index += 1) {
    const msgTime = list[index]?.msgTime ?? 0
    if (!msgTime)
      continue
    const date = new Date(msgTime)
    const time = date.getTime()
    if (Number.isNaN(time))
      continue
    const dayKey = dayKeyOf(date)
    if (!prevTime || dayKey !== prevDayKey) {
      let label: string
      if (dayKey === todayKey)
        label = '今天'
      else if (dayKey === yesterdayKey)
        label = '昨天'
      else if (date.getFullYear() === nowYear)
        label = `${date.getMonth() + 1}月${date.getDate()}日`
      else
        label = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
      map.set(index, label)
    }
    else if (msgTime - prevTime > ROOM_TIME_GAP_MS) {
      map.set(index, `${pad2(date.getHours())}:${pad2(date.getMinutes())}`)
    }
    prevTime = msgTime
    prevDayKey = dayKey
  }

  return map
}

export interface MessageImageMeta {
  nickname: string
  timestamp: number
}

export interface MessageImageListState {
  ids: string[]
  urls: string[]
  metas: MessageImageMeta[]
  indexMap: Map<string, number>
}

export const EMPTY_IMAGE_LIST_STATE: MessageImageListState = {
  ids: [],
  urls: [],
  metas: [],
  indexMap: new Map(),
}

/**
 * 同步当前消息流的图片预览索引：若图片消息 id 序列与上一次完全一致，原样返回 `prev` 引用，
 * 让下游 `<PreviewImage>` 的 `:preview-list` / `:name-metas` 保持引用不变，零重渲染。
 */
export function syncMessageImageList(
  list: ReadonlyArray<PocketRoomMessageView>,
  prev: MessageImageListState,
): MessageImageListState {
  let imageCount = 0
  let same = true
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (!message.imageUrl)
      continue
    if (same && prev.ids[imageCount] !== message.id)
      same = false
    imageCount += 1
  }
  if (same && imageCount === prev.ids.length)
    return prev

  const ids: string[] = []
  const urls: string[] = []
  const metas: MessageImageMeta[] = []
  const indexMap = new Map<string, number>()
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (!message.imageUrl)
      continue
    indexMap.set(message.id, ids.length)
    ids.push(message.id)
    urls.push(message.imageUrl)
    metas.push({ nickname: message.nick, timestamp: message.msgTime })
  }
  return { ids, urls, metas, indexMap }
}
