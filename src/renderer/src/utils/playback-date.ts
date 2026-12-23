import type { LiveListContent } from '@renderer/services/api-types'
import dayjs from 'dayjs'

// 根据回放列表实测，游标是末条 liveId，高位为相对 2016-11-01 00:00（北京时间）的毫秒数。
// ID 超出 Number 安全整数范围，仅在请求边界转成十进制字符串。
const LIVE_ID_EPOCH = 1477929600000
const LIVE_ID_SHIFT = 22n
// ID 生成时间和开播时间可能相差数秒。两端多查一段，最终以卡片显示的 ctime 为准。
const CLOCK_MARGIN_MS = 5000
// 2019-04-15 老回放迁移时，旧记录被集中重排到北京时间 09:35:53–09:36:06 的 liveId 区间，
// 不再与 ctime 对应，但仍按 ctime 倒序排列。早于该时间点的日期只能从旧记录区间上沿开始顺序扫描。
const LEGACY_BOUNDARY_MS = 1555292220000 // 2019-04-15 09:37:00 +08:00
const LEGACY_CURSOR = cursorAt(LEGACY_BOUNDARY_MS)
// 旧记录以本地日历日期「2019-04-15 之前」为界，不依赖运行环境时区：
// 否则非 +08:00 时区下，本地日界与北京时间的迁移时刻相交，会把整天归到错误的游标区间。
const LEGACY_FIRST_DAY_START = new Date(2019, 3, 15).getTime()
const LEGACY_FIRST_MONTH_START = new Date(2019, 3, 1).getTime()
const MAX_SCAN_PAGES = 3
const MAX_LEGACY_SCAN_PAGES = 20

function cursorAt(time: number): bigint {
  return BigInt(time - LIVE_ID_EPOCH) << LIVE_ID_SHIFT
}

export function isPlaybackDateDisabled(date: Date): boolean {
  const start = dayjs(date).startOf('day').valueOf()
  const end = dayjs(date).add(1, 'day').startOf('day').valueOf()
  return start > Date.now() || end <= LIVE_ID_EPOCH
}

/** 该日期是否落在 2019-04-15 迁移前的旧 liveId 区间 */
export function isLegacyPlaybackDate(date: Date): boolean {
  return dayjs(date).startOf('day').valueOf() < LEGACY_FIRST_DAY_START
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
  // 穿过 liveId 起点的本地日，下界游标需要钳到 0，避免传入负数游标。
  const lower = cursorAt(Math.max(start - CLOCK_MARGIN_MS, LIVE_ID_EPOCH))
  const syntheticUpper = cursorAt(end + CLOCK_MARGIN_MS)
  const legacy = isLegacyPlaybackDate(date)
  let cursor = next === '0' ? (legacy ? LEGACY_CURSOR : syntheticUpper) : BigInt(next)
  const maxAttempts = legacy ? MAX_LEGACY_SCAN_PAGES : MAX_SCAN_PAGES

  // 通用分页把空页视为结束。跨午夜时跳过整页都在余量内的记录，
  // 限制单次补拉次数，避免上游游标规则变化后持续请求。
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const page = await fetchPage(cursor.toString())
    const items = page.liveList ?? []
    const liveList = items.filter(({ ctime }) => {
      const time = Number(ctime)
      return time >= start && time < end
    })
    // 旧记录的 liveId 不再与时间成正比，按 ctime 倒序翻过当天后直接结束，
    // 避免游标下界失效后继续扫描更早的页面。
    const reachedStart = items.some(({ ctime }) => {
      const time = Number(ctime)
      return Number.isFinite(time) && time > 0 && time < start
    })

    if (!items.length || reachedStart || !/^\d+$/.test(page.next || '') || page.next === '0')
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
  const syntheticUpper = cursorAt(end.valueOf() + CLOCK_MARGIN_MS)
  const legacy = start.valueOf() < LEGACY_FIRST_MONTH_START
  return {
    start: start.valueOf(),
    end: end.valueOf(),
    lower: cursorAt(Math.max(start.valueOf() - CLOCK_MARGIN_MS, LIVE_ID_EPOCH)),
    upper: legacy ? LEGACY_CURSOR : syntheticUpper,
    legacy,
  }
}
