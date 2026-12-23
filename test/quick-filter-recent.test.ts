import { describe, expect, it } from 'vitest'
import { parseRecentUserIds, QUICK_FILTER_RECENT_LIMIT, rememberRecentUserId, sortByRecent } from '../src/renderer/src/utils/quick-filter-recent'

describe('parseRecentUserIds（快速筛选最近选择存量解析）', () => {
  it('按写入顺序还原字符串与数字 id，并去重', () => {
    expect(parseRecentUserIds('["19", 10001, "19"]')).toEqual(['19', '10001'])
  })

  it('缺失 / 非 JSON / 非数组 / 脏元素：忽略非法项', () => {
    expect(parseRecentUserIds(null)).toEqual([])
    expect(parseRecentUserIds('not json')).toEqual([])
    expect(parseRecentUserIds('{"userId":"19"}')).toEqual([])
    expect(parseRecentUserIds('["19", "", null, {}, " ", "20"]')).toEqual(['19', '20'])
  })

  it('超过上限时截断', () => {
    const all = Array.from({ length: QUICK_FILTER_RECENT_LIMIT + 5 }, (_, i) => `u${i}`)
    expect(parseRecentUserIds(JSON.stringify(all))).toHaveLength(QUICK_FILTER_RECENT_LIMIT)
  })
})

describe('rememberRecentUserId（最近选择置顶）', () => {
  it('新选中的移到最前并去重', () => {
    expect(rememberRecentUserId(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b'])
    expect(rememberRecentUserId(['a', 'b'], 'd')).toEqual(['d', 'a', 'b'])
  })

  it('空 id 原样返回且不改动入参', () => {
    const input = ['a', 'b']
    const next = rememberRecentUserId(input, '  ')
    expect(next).toEqual(['a', 'b'])
    expect(next).not.toBe(input)
  })

  it('限制最大长度', () => {
    expect(rememberRecentUserId(['a', 'b', 'c'], 'd', 2)).toEqual(['d', 'a'])
  })
})

describe('sortByRecent（最近选择优先排序）', () => {
  const members = [
    { userId: 'a', name: 'A' },
    { userId: 'b', name: 'B' },
    { userId: 'c', name: 'C' },
    { userId: 'd', name: 'D' },
  ]

  it('最近选过的按时间倒序在前，其余保持原相对顺序', () => {
    expect(sortByRecent(members, ['c', 'a']).map(m => m.userId)).toEqual(['c', 'a', 'b', 'd'])
  })

  it('没有最近记录时保持原顺序并返回新数组', () => {
    const result = sortByRecent(members, [])
    expect(result).toEqual(members)
    expect(result).not.toBe(members)
  })

  it('忽略不在当前列表中的历史 id', () => {
    expect(sortByRecent(members, ['x', 'b']).map(m => m.userId)).toEqual(['b', 'a', 'c', 'd'])
  })
})
