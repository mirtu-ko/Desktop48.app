import type { LiveListContent, LiveListItem } from '../src/renderer/src/services/api-types'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { seedPlaybackCalendar, usePlaybackCalendar } from '../src/renderer/src/composables/use-playback-calendar'
import { HttpError } from '../src/renderer/src/services/request'

const today = new Date(2025, 3, 15)
const march = new Date(2025, 2, 15)
let scope = effectScope()
let clock = +today

function page(date: Date, next = '0'): LiveListContent {
  return { liveList: [{ ctime: String(+date) } as LiveListItem], next }
}

function setup(id: string | null) {
  const member = ref(id)
  const fetch = vi.fn(async (_id: string, _cursor: string) => page(march))
  const calendar = scope.run(() => usePlaybackCalendar(member, ref(null), ref(false), fetch))!
  calendar.visibleChange(true)
  return { ...calendar, member, fetch }
}

beforeEach(() => {
  vi.useFakeTimers()
  // 日历的请求间隔和冷却时间跨实例共享，避免上一条用例的时间戳影响下一条。
  vi.setSystemTime(clock)
  clock += 3600_000
  scope = effectScope()
})
afterEach(() => {
  scope.stop()
  vi.useRealTimers()
})

it('未选成员不查，复用成员首屏，关闭后取消排队请求', async () => {
  const cal = setup(null)
  expect(cal.status.value).toBe('选择成员后可查看回放日期')
  await vi.advanceTimersByTimeAsync(10000)
  seedPlaybackCalendar('a', page(today))
  cal.member.value = 'a'
  await vi.advanceTimersByTimeAsync(10000)
  expect(cal.cellClass(today)).toBe('has-playback')
  cal.member.value = 'b'
  expect(cal.cellClass(today)).toBe('')
  await vi.advanceTimersByTimeAsync(300)
  cal.visibleChange(false)
  expect(cal.status.value).toBe('')
  await vi.advanceTimersByTimeAsync(10000)
  expect(cal.fetch).not.toHaveBeenCalled()
})

it('按本月日期去重，复用首屏，区分空月和查询中', async () => {
  const first = page(today)
  first.liveList.push(...page(today).liveList, ...page(new Date(2025, 3, 2)).liveList, ...page(march).liveList)
  seedPlaybackCalendar('count', first)
  const cal = setup('count')
  expect(cal.status.value).toBe('已查到 2 天有回放')
  cal.member.value = 'empty'
  expect(cal.status.value).toBe('查询中…')
  seedPlaybackCalendar('empty', page(march))
  expect(cal.status.value).toBe('当月暂无回放')
})

it('翻月立即显示首屏中的跨月记录，不额外预取', async () => {
  seedPlaybackCalendar('cross', page(march))
  const cal = setup('cross')
  cal.panelChange(march, 'month', 'date')
  expect(cal.cellClass(march)).toBe('has-playback')
  expect(cal.fetch).not.toHaveBeenCalled()
})

it('快速翻月只查最后一月，限制分页频率和总量，重开复用', async () => {
  const cal = setup('c')
  cal.fetch.mockImplementation(async (_, cursor) => page(march, String(BigInt(cursor) - 1n)))
  await vi.advanceTimersByTimeAsync(200)
  cal.panelChange(march, 'month', 'date')
  await vi.advanceTimersByTimeAsync(150)
  expect(cal.fetch).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(100)
  expect(cal.fetch).toHaveBeenCalledTimes(1)
  expect(cal.status.value).toBe('查询中…已查到 1 天有回放')
  expect(cal.cellClass(march)).toBe('has-playback')
  expect(cal.cellClass(today)).toBe('')
  await vi.advanceTimersByTimeAsync(10000)
  cal.visibleChange(false)
  await vi.advanceTimersByTimeAsync(1000)
  cal.visibleChange(true)
  cal.panelChange(march, 'month', 'date')
  await vi.advanceTimersByTimeAsync(10000)
  expect(cal.fetch).toHaveBeenCalledTimes(3)
  expect(cal.status.value).toBe('已查到 1 天有回放，结果可能不全')
})

it('收到 HTTP 429 后不自动重试，切换成员仍需等满 60 秒', async () => {
  const cal = setup('d')
  cal.fetch.mockRejectedValueOnce(new HttpError(429, '/list'))
  await vi.advanceTimersToNextTimerAsync() // 面板停留
  await vi.advanceTimersToNextTimerAsync() // 首次请求
  await vi.advanceTimersByTimeAsync(10000)
  expect(cal.status.value).toBe('查询失败，请稍后重试')
  expect(cal.fetch).toHaveBeenCalledTimes(1)
  cal.member.value = 'e'
  expect(cal.status.value).toBe('查询中…')
  await vi.advanceTimersByTimeAsync(49999)
  expect(cal.fetch).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(cal.fetch).toHaveBeenCalledTimes(2)
})

it.each([
  ['HTTP 500', new HttpError(500, '/list')],
  ['普通异常', new Error('429')],
] as const)('%s 停止本轮补页，切换成员只需遵守 2 秒间隔', async (id, error) => {
  const cal = setup(id)
  cal.fetch.mockRejectedValueOnce(error)
  await vi.advanceTimersToNextTimerAsync()
  await vi.advanceTimersToNextTimerAsync()
  expect(cal.status.value).toBe('查询失败，请稍后重试')
  cal.member.value = `${id}-next`
  await vi.advanceTimersByTimeAsync(1999)
  expect(cal.fetch).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(cal.fetch).toHaveBeenCalledTimes(2)
})
