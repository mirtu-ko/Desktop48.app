import type { MemberDetail } from '@renderer/utils/member-merge'

/** 成员列表排序（纯函数）；分区顺序由 utils/member-list.ts 定，这里只管分区内部 */

/** 排序口径：入团时间 / 总选名次 / 姓名（拼音） */
export type SortKey = 'default' | 'rank' | 'name'

export interface SortOption {
  key: SortKey
  label: string
  title: string
}

export const SORT_OPTIONS: SortOption[] = [
  { key: 'default', label: '默认', title: '按入团时间先后；兼任成员排在所属分区末尾' },
  { key: 'rank', label: '排名', title: '有总选排名的成员优先，按名次升序' },
  { key: 'name', label: '姓名', title: '按姓名拼音排序' },
]

/**
 * 入团时间排序键：兼容 2016-09-15 / 2016年9月15日 / 2016.9.5 / 20160915。必须逐段取数，不能剔掉
 * 非数字字符再拼（「2016-9-5」剔完是 201695，会排到 20160905 后面）。
 */
export function joinTimeKey(value: string | undefined): number {
  const raw = (value || '').trim()
  if (!raw)
    return Number.MAX_SAFE_INTEGER

  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (compact)
    return Number(compact[1]) * 10000 + Number(compact[2]) * 100 + Number(compact[3])

  const separated = raw.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/)
  if (separated)
    return Number(separated[1]) * 10000 + Number(separated[2]) * 100 + Number(separated[3])

  // 只写了年份：按该年年初算，同年内排在具体日期之前
  const yearOnly = raw.match(/(\d{4})/)
  return yearOnly ? Number(yearOnly[1]) * 10000 : Number.MAX_SAFE_INTEGER
}

/** 入团时间缺失时的兜底键：官网成员 id */
export function sidKey(member: MemberDetail): number {
  const sid = Number(member.sid)
  return Number.isFinite(sid) && sid > 0 ? sid : Number.MAX_SAFE_INTEGER
}

/** 复用的中文拼音排序器：避免在千人成员库排序比较器里反复创建 localeCompare 上下文 */
const zhCollator = new Intl.Collator('zh-Hans-CN')

/** 按口径排序并返回副本（members 是响应式源，不可原地排） */
export function sortMembers(list: MemberDetail[], sortKey: SortKey): MemberDetail[] {
  if (sortKey === 'default') {
    // 预计算排序键（O(N) 次正则），避免比较器内 O(N log N) 次重复解析 joinTime
    const keyed = list.map(member => ({
      member,
      adjunct: member.adjunctId === undefined ? 0 : 1,
      time: joinTimeKey(member.joinTime),
      sid: sidKey(member),
    }))
    keyed.sort((a, b) =>
      a.adjunct - b.adjunct
      || (a.time === b.time ? a.sid - b.sid : a.time - b.time),
    )
    return keyed.map(item => item.member)
  }
  if (sortKey === 'rank') {
    // 名次小者在前；`rankB - rankA` 同时把「只有一方有名次」的情况归位（无排名恒为 0）
    const keyed = list.map(member => ({ member, rank: Number(member.ranking) || 0 }))
    keyed.sort((a, b) => (a.rank && b.rank ? a.rank - b.rank : b.rank - a.rank))
    return keyed.map(item => item.member)
  }
  // zh-Hans-CN 即拼音序
  return [...list].sort((a, b) => zhCollator.compare(a.realName || '', b.realName || ''))
}
