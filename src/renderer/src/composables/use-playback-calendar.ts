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
}

// 页面重建也保留预算和缓存。只存日期与游标，不持有卡片或媒体地址。
const cache = new Map<string, Month>()
const MAX_PAGES = 3
const busy = ref(false)
let availableAt = 0

function getMonth(id: string, date: Date) {
  const { start, end, upper } = playbackMonthBounds(date)
  const key = `${id}:${start}`
  let month = cache.get(key)
  if (!month || month.expires <= Date.now()) {
    month = reactive({
      days: new Set<number>(),
      cursor: end > Date.now() ? '0' : String(upper),
      pages: 0,
      expires: Date.now() + (end > Date.now() ? 10 * 60_000 : 24 * 3600_000),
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
  appendPage(id, month, today, page, month.cursor === '0')
}

function appendPage(id: string, month: Month, date: Date, page: LiveListContent, advance = true) {
  const { start, end, lower, upper } = playbackMonthBounds(date)
  for (const item of page.liveList ?? []) {
    const time = Number(item.ctime)
    if (!Number.isFinite(time) || time <= 0 || time > Date.now())
      continue
    // 跨月记录先点亮对应日期，不推进其他月份的游标。
    const day = new Date(time)
    const target = time >= start && time < end ? month : getMonth(id, day)
    target.days.add(day.getDate())
  }
  if (!advance)
    return
  const next = /^\d+$/.test(page.next) ? BigInt(page.next) : 0n
  const previous = month.cursor === '0' ? upper : BigInt(month.cursor)
  month.cursor = page.liveList?.length && next > 0n && next > lower && next < previous ? page.next : ''
}

export function usePlaybackCalendar(
  member: Ref<string | null>,
  selected: Ref<Date | null>,
  loading: Ref<boolean>,
  fetchPage: (id: string, next: string) => Promise<LiveListContent>,
) {
  const panel = ref<Date | null>(null)
  const current = computed(() => {
    const date = panel.value
    if (!date || !member.value)
      return null
    const { start, end } = playbackMonthBounds(date)
    if (start > Date.now() || isPlaybackDateDisabled(new Date(Math.min(end - 1, Date.now()))))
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
    if (month.pages >= MAX_PAGES)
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
    if (!month?.cursor || month.pages >= MAX_PAGES || !date || !id || !settled.value || busy.value || loading.value)
      return
    const timer = setTimeout(async () => {
      busy.value = true
      // 请求耗时计入两秒间隔，busy 仍保证串行。
      const started = Date.now()
      availableAt = started + 2000
      month.failed = false
      const label = `${date.getFullYear()}年${date.getMonth() + 1}月 第${month.pages + 1}页`
      debugLog('playback-calendar', label, '开始查询')
      try {
        const page = await fetchPage(id, month.cursor)
        appendPage(id, month, date, page)
        debugLog('playback-calendar', label, `${month.days.size} 天有回放，耗时 ${Date.now() - started}ms`, !month.cursor ? '查询完成' : month.pages + 1 >= MAX_PAGES ? '达到分页上限' : '还有下一页')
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
    panel.value = open ? new Date(selected.value ?? Date.now()) : null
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
  return { visibleChange, panelChange, cellClass, status }
}
