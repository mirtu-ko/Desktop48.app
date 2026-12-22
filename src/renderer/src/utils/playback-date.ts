import type { LiveListContent } from '@renderer/services/api-types'
import dayjs from 'dayjs'

// 根据回放列表实测，游标是末条 liveId，高位为相对 2016-11-01 00:00（北京时间）的毫秒数。
// ID 超出 Number 安全整数范围，仅在请求边界转成十进制字符串。
const LIVE_ID_EPOCH = 1477929600000
const LIVE_ID_SHIFT = 22n
// ID 生成时间和开播时间可能相差数秒。两端多查一段，最终以卡片显示的 ctime 为准。
const CLOCK_MARGIN_MS = 5000

function cursorAt(time: number): bigint {
  return BigInt(time - LIVE_ID_EPOCH) << LIVE_ID_SHIFT
}

export function isPlaybackDateDisabled(date: Date): boolean {
  return date.getTime() > Date.now() || dayjs(date).endOf('day').valueOf() < LIVE_ID_EPOCH
}

/** 按回放卡片使用的本地自然日取一页。未选日期时保持原始请求和响应。 */
export async function loadPlaybackPage(
  date: Date | null,
  next: string,
  fetchPage: (cursor: string) => Promise<LiveListContent>,
): Promise<LiveListContent> {
  if (!date)
    return fetchPage(next)

  const day = dayjs(date).startOf('day')
  const start = day.valueOf()
  const end = day.add(1, 'day').startOf('day').valueOf()
  const lower = cursorAt(start - CLOCK_MARGIN_MS)
  let cursor = next === '0' ? cursorAt(end + CLOCK_MARGIN_MS) : BigInt(next)

  // 通用分页把空页视为结束。跨午夜时跳过整页都在余量内的记录，
  // 限制单次补拉次数，避免上游游标规则变化后持续请求。
  for (let attempt = 0; attempt < 3; attempt++) {
    const page = await fetchPage(cursor.toString())
    const items = page.liveList ?? []
    const liveList = items.filter(({ ctime }) => {
      const time = Number(ctime)
      return time >= start && time < end
    })

    if (!items.length || !page.next || page.next === '0')
      return { liveList, next: '0' }

    const following = BigInt(page.next)
    if (following <= lower || following >= cursor)
      return { liveList, next: '0' }
    if (liveList.length)
      return { liveList, next: page.next }
    cursor = following
  }
  throw new Error('回放日期筛选连续多页未命中，请检查分页游标')
}

export function playbackMonthBounds(date: Date) {
  const start = dayjs(date).startOf('month')
  const end = start.add(1, 'month')
  return {
    start: start.valueOf(),
    end: end.valueOf(),
    lower: cursorAt(start.valueOf() - CLOCK_MARGIN_MS),
    upper: cursorAt(end.valueOf() + CLOCK_MARGIN_MS),
  }
}
