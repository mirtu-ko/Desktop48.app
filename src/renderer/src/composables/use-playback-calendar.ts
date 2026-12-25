import type { LiveListContent } from '@renderer/services/api-types'
import type { Ref } from 'vue'
import { HttpError } from '@renderer/services/request'
import { debugLog } from '@renderer/utils/debug'
import { isPlaybackDateDisabled, playbackMonthBounds } from '@renderer/utils/playback-date'
import { computed, reactive, ref, watch, watchEffect } from 'vue'

interface Month {
  failed?: boolean
  days: Set<number>
  cursor: string
  pages: number
  expires: number
  legacy: boolean
}

type ScanOrigin = 'none' | 'all' | 'legacy'

// 页面重建也保留预算和缓存。只存日期与游标，不持有卡片或媒体地址。
const cache = new Map<string, Month>()
const MAX_PAGES = 3
const MAX_LEGACY_PAGES = 20
const busy = ref(false)
let availableAt = 0

function maxPages(month: Month) {
  return month.legacy ? MAX_LEGACY_PAGES : MAX_PAGES
}

function nextCursorInRange(
  next: bigint,
  rawNext: string,
  itemCount: number,
  reachedStart: boolean,
  lower: bigint,
  upper: bigint,
): string {
  return !reachedStart && itemCount > 0 && next > 0n && next > lower && next < upper ? rawNext : ''
}

function getMonth(id: string, date: Date) {
  const { start, end, upper, legacy } = playbackMonthBounds(date)
  const key = `${id}:${start}`
  const now = Date.now()
  let month = cache.get(key)
  if (!month || month.expires <= now) {
    const isCurrent = end > now
    month = reactive({
      days: new Set<number>(),
      cursor: isCurrent ? '0' : String(upper),
      pages: 0,
      expires: now + (isCurrent ? 10 * 60_000 : 24 * 3600_000),
      legacy,
    })
    cache.set(key, month)
    if (cache.size > 100)
      cache.delete(cache.keys().next().value!)
  }
  return month
}

export function seedPlaybackCalendar(id: string, page: LiveListContent) {
  const today = new Date()
  const month = getMonth(id, today)
  appendPage(id, month, today, page, month.cursor === '0', 'all')
}

function appendPage(id: string, month: Month, date: Date, page: LiveListContent, advance = true, origin: ScanOrigin = 'none') {
  const items = page.liveList ?? []
  const { start, end, lower, upper } = playbackMonthBounds(date)
  const touched = new Map<Month, { lower: bigint, upper: bigint, start: number, unseeded: boolean }>()
  let reachedStart = false
  let oldestTime = Number.POSITIVE_INFINITY
  for (const item of items) {
    const time = Number(item.ctime)
    if (!Number.isFinite(time) || time <= 0 || time > Date.now())
      continue
    if (time < start)
      reachedStart = true
    oldestTime = Math.min(oldestTime, time)
    const day = new Date(time)
    const inMonth = time >= start && time < end
    const target = inMonth ? month : getMonth(id, day)
    // 从最新回放或旧记录区间上沿开始扫描的页，能覆盖到其他月份更靠后的位置，
    // 因此可以一并推进这些月份的游标；按月补页只推进当前查看的月份。
    if (origin !== 'none' && !inMonth && !touched.has(target)) {
      const bounds = playbackMonthBounds(day)
      if (origin === 'all' || bounds.legacy) {
        touched.set(target, {
          lower: bounds.lower,
          upper: bounds.upper,
          start: bounds.start,
          unseeded: target.pages === 0 && target.cursor === String(bounds.upper),
        })
      }
    }
    target.days.add(day.getDate())
  }
  const next = /^\d+$/.test(page.next) ? BigInt(page.next) : 0n
  if (origin !== 'none') {
    for (const [target, bounds] of touched) {
      if (!bounds.unseeded)
        continue
      const crossedStart = oldestTime < bounds.start
      target.cursor = nextCursorInRange(
        next,
        page.next,
        items.length,
        crossedStart,
        bounds.lower,
        bounds.upper,
      )
    }
  }
  if (!advance)
    return
  const previous = month.cursor === '0' ? upper : BigInt(month.cursor)
  month.cursor = nextCursorInRange(next, page.next, items.length, reachedStart, lower, previous)
}

export function usePlaybackCalendar(
  member: Ref<string | null>,
  selected: Ref<Date | null>,
  loading: Ref<boolean>,
  fetchPage: (id: string, next: string) => Promise<LiveListContent>,
  firstPlaybackDate?: Ref<Date | null>,
) {
  const panel = ref<Date | null>(null)
  // 关闭时保持定位月同步；Element Plus 的 default-value 挂在持久化面板上，
  // 打开期间冻结可避免异步列表变化把用户正在看的月份顶走。
  const pickerAnchor = ref(new Date())
  const targetAnchor = () => firstPlaybackDate?.value ?? selected.value ?? new Date()
  watch([firstPlaybackDate, selected], () => {
    if (!panel.value)
      pickerAnchor.value = new Date(targetAnchor())
  }, { immediate: true })
  const current = computed(() => {
    const date = panel.value
    if (!date || !member.value)
      return null
    const now = Date.now()
    const { start, end } = playbackMonthBounds(date)
    if (start > now || isPlaybackDateDisabled(new Date(Math.min(end - 1, now))))
      return null
    return getMonth(member.value, date)
  })

  const status = computed(() => {
    if (!panel.value)
      return ''
    if (!member.value)
      return '选择成员后可查看回放日期'
    const month = current.value
    if (!month)
      return ''
    const count = month.days.size
    const found = `已查到 ${count} 天有回放`
    if (!month.cursor)
      return count ? found : '当月暂无回放'
    if (month.failed)
      return count ? `${found}，后续查询失败` : '查询失败，请稍后重试'
    if (month.pages >= maxPages(month))
      return count ? `${found}，结果可能不全` : '暂未查到回放，结果可能不全'
    return count ? `查询中…${found}` : '查询中…'
  })

  // 仅在日期面板停留时补页。切换月份、成员或关闭面板都会撤销待发请求。
  const settled = ref(false)
  watch([panel, member], ([date, id], [previous, previousId], cleanup) => {
    settled.value = false
    if (!date || !id)
      return
    const month = current.value
    if (month && (month.days.size || month.pages || !month.cursor))
      debugLog('playback-calendar', '复用缓存', date.getFullYear(), date.getMonth() + 1, status.value)
    const timer = setTimeout(() => {
      settled.value = true
    }, previous && previousId === id ? 220 : 500)
    cleanup(() => clearTimeout(timer))
  })
  watchEffect((cleanup) => {
    const month = current.value
    const date = panel.value
    const id = member.value
    if (!month?.cursor || month.pages >= maxPages(month) || !date || !id || !settled.value || busy.value || loading.value)
      return
    const timer = setTimeout(async () => {
      busy.value = true
      // 请求耗时计入两秒间隔，busy 仍保证串行。
      const started = Date.now()
      availableAt = started + 2000
      month.failed = false
      const cursor = month.cursor
      const origin: ScanOrigin = cursor === '0' ? 'all' : month.legacy ? 'legacy' : 'none'
      const label = `${date.getFullYear()}年${date.getMonth() + 1}月 第${month.pages + 1}页`
      debugLog('playback-calendar', label, '开始查询')
      try {
        const page = await fetchPage(id, cursor)
        appendPage(id, month, date, page, true, origin)
        debugLog('playback-calendar', label, `${month.days.size} 天有回放，耗时 ${Date.now() - started}ms`, !month.cursor ? '查询完成' : month.pages + 1 >= maxPages(month) ? '达到分页上限' : '还有下一页')
      }
      catch (error) {
        month.failed = true
        const rateLimited = error instanceof HttpError && error.status === 429
        debugLog('playback-calendar', label, `查询失败，耗时 ${Date.now() - started}ms`, rateLimited ? 'HTTP 429，冷却 60 秒' : error instanceof Error ? error.name : 'Error')
        if (current.value === month)
          settled.value = false
        if (rateLimited)
          availableAt = Date.now() + 60_000
      }
      finally {
        month.pages += 1
        busy.value = false
      }
    }, Math.max(0, availableAt - Date.now()))
    cleanup(() => clearTimeout(timer))
  })

  function visibleChange(open: boolean) {
    if (open) {
      panel.value = new Date(pickerAnchor.value)
      return
    }
    panel.value = null
    // 换新引用，让隐藏中的面板重置内部月份（手动翻月后重开也能回到定位月）。
    pickerAnchor.value = new Date(targetAnchor())
  }
  function panelChange(date: Date, _mode: string, view: string) {
    panel.value = view === 'date' ? date : null
  }
  function cellClass(date: Date) {
    const shown = panel.value
    return shown && shown.getFullYear() === date.getFullYear() && shown.getMonth() === date.getMonth()
      && current.value?.days.has(date.getDate())
      ? 'has-playback'
      : ''
  }
  return { visibleChange, panelChange, cellClass, status, pickerAnchor }
}
