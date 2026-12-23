import type { LiveListContent, LiveListItem } from '../src/renderer/src/services/api-types'
import { describe, expect, it, vi } from 'vitest'
import { isLegacyPlaybackDate, isPlaybackDateDisabled, loadPlaybackPage, playbackMonthBounds } from '../src/renderer/src/utils/playback-date'

const date = new Date(2024, 11, 31, 12)
const start = new Date(2024, 11, 31).getTime()
const end = new Date(2025, 0, 1).getTime()

// 实测北京时间 2025-01-01 零点游标，按运行环境时区修正。
const midnightCursor = 1081003003084800000n + BigInt(end - 1735660800000) * 4194304n

function page(next: string, ...times: number[]): LiveListContent {
  return { next, liveList: times.map(ctime => ({ ctime: String(ctime) } as LiveListItem)) }
}

describe('回放开播日期筛选', () => {
  it('清除日期后原样透传分页，不依赖游标格式', async () => {
    const result = page('another', start - 1, end)
    const fetch = vi.fn().mockResolvedValue(result)
    expect(await loadPlaybackPage(null, 'original', fetch)).toBe(result)
    expect(fetch).toHaveBeenCalledWith('original')
  })

  it('以本地次日零点加余量定位首屏，按开播时间过滤乱序记录', async () => {
    const fetch = vi.fn().mockResolvedValue(page('0', end, end - 1, start - 1, start))
    const result = await loadPlaybackPage(date, '0', fetch)
    expect(fetch).toHaveBeenCalledWith(String(midnightCursor + 5000n * 4194304n))
    expect(result).toEqual(page('0', end - 1, start))
  })

  it('跳过全为次日的边界页，续页保留完整精度，越过下界后停止', async () => {
    const first = String(midnightCursor + 1n)
    const second = String(midnightCursor - 1n)
    const fetch = vi.fn()
      .mockResolvedValueOnce(page(first, end))
      .mockResolvedValueOnce(page(second, end - 1))
      .mockResolvedValueOnce(page('1', start, start - 10000))
    const result = await loadPlaybackPage(date, '0', fetch)
    expect(result).toEqual(page(second, end - 1))
    expect(await loadPlaybackPage(date, result.next, fetch)).toEqual(page('0', start))
    expect(fetch.mock.calls.slice(1)).toEqual([[first], [second]])
  })

  it.each([String(midnightCursor), String(midnightCursor + 1n)])('游标未前进时保留命中记录并停止 (%s)', async (next) => {
    const fetch = vi.fn().mockResolvedValue(page(next, start))
    expect(await loadPlaybackPage(date, String(midnightCursor), fetch)).toEqual(page('0', start))
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('空页直接结束', async () => {
    expect(await loadPlaybackPage(date, '0', async () => page('123'))).toEqual(page('0'))
  })

  it('上游连续返回不匹配的记录时限制补拉并报告失败', async () => {
    const fetch = vi.fn(async (cursor: string) => page(String(BigInt(cursor) - 1n), end))
    await expect(loadPlaybackPage(date, '0', fetch)).rejects.toThrow('连续多页未命中')
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('旧记录日期从迁移游标上沿开始扫描，允许跨多页命中并越过当天后停止', async () => {
    const legacyDate = new Date(2017, 3, 16, 12)
    const target = new Date(2017, 3, 16, 10).getTime()
    const older = new Date(2017, 3, 15, 10).getTime()
    const legacyCursor = '324482346516480000'
    const fetch = vi.fn()
      .mockResolvedValueOnce(page('300000000000000000', new Date(2018, 0, 1).getTime()))
      .mockResolvedValueOnce(page('250000000000000000', new Date(2017, 8, 1).getTime()))
      .mockResolvedValueOnce(page('200000000000000000', new Date(2017, 6, 1).getTime()))
      .mockResolvedValueOnce(page('150000000000000000', target, older))
    expect(await loadPlaybackPage(legacyDate, '0', fetch)).toEqual(page('0', target))
    expect(fetch.mock.calls.map(call => call[0])).toEqual([
      legacyCursor,
      '300000000000000000',
      '250000000000000000',
      '200000000000000000',
    ])
  })

  it('旧月份使用迁移游标上沿，普通月份仍使用时间推算游标', () => {
    const legacy = playbackMonthBounds(new Date(2017, 3, 15))
    expect(legacy.legacy).toBe(true)
    expect(legacy.upper).toBe(324482346516480000n)
    const modern = playbackMonthBounds(new Date(2024, 11, 15))
    expect(modern.legacy).toBe(false)
    expect(modern.upper).toBe(midnightCursor + 5000n * 4194304n)
  })

  it('按天判断是否属于旧 liveId 区间，覆盖迁移前一天边界', () => {
    expect(isLegacyPlaybackDate(new Date(2017, 3, 16))).toBe(true)
    expect(isLegacyPlaybackDate(new Date(2019, 3, 14))).toBe(true)
    expect(isLegacyPlaybackDate(new Date(2019, 3, 15))).toBe(false)
  })

  it('禁止未来日期和游标起点之前的日期', () => {
    expect(isPlaybackDateDisabled(new Date(2015, 0, 1))).toBe(true)
    expect(isPlaybackDateDisabled(new Date())).toBe(false)
    expect(isPlaybackDateDisabled(new Date(Date.now() + 86400000))).toBe(true)
  })
})
