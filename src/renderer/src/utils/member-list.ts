import type { MemberDetail } from '@renderer/utils/member-merge'
import type { SortKey } from '@renderer/utils/member-sort'
import Constants from '@renderer/utils/constants'
import { sortMembers } from '@renderer/utils/member-sort'
import { normalizeKeyword } from '@renderer/utils/text-highlight'
import Tools from '@renderer/utils/tools'

/** 成员列表的命中判定 + 分区组织（纯函数）。分区内部排序见 utils/member-sort.ts */

export interface MemberSection {
  /** 分区标识（团体 + 队伍 / 状态分区名） */
  key: string
  title: string
  /** 队伍徽章（合并时已归一化） */
  teamBadge: string
  /** 分区标题主题色：跟随队伍 teamColor；暂休/退团走弱化灰变体 */
  accent?: string
  /** 分团官方 logo；查不到团体时走 Constants.GroupLogoFallback，故必有值 */
  groupLogo: string
  muted?: boolean
  members: MemberDetail[]
}

/** 分团 id → logoPng 查表索引，避免分组时对每个新分区线性扫 GroupTabs */
const GROUP_LOGO_BY_KEY = new Map(
  Constants.GroupTabs.map(item => [item.key, item.logoPng]),
)

/** 命中判定：姓名 / 昵称 / 拼音缩写任一包含关键词即命中；成员 ID 只做隐藏检索条件 */
export function memberMatches(member: MemberDetail, keyword: string): boolean {
  const kw = normalizeKeyword(keyword)
  if (!kw)
    return true
  return memberMatchesNormalized(member, kw)
}

/** 已归一化关键词的快速命中判定：供列表过滤循环复用，避免每条成员重复 trim/toLowerCase */
export function memberMatchesNormalized(member: MemberDetail, normalizedKw: string): boolean {
  if (!normalizedKw)
    return true
  return (member.realName ? member.realName.toLowerCase().includes(normalizedKw) : false)
    || (member.nickname ? member.nickname.toLowerCase().includes(normalizedKw) : false)
    || (member.abbr ? member.abbr.toLowerCase().includes(normalizedKw) : false)
    || (member.userId !== undefined && String(member.userId).includes(normalizedKw))
    || (member.sid ? member.sid.toLowerCase().includes(normalizedKw) : false)
}

/** 按队伍分区：入参已按树的顺序排好，用 Map 保住首现顺序；徽章缺失时用分团 logo 兜底 */
export function groupByTeam(list: MemberDetail[], withGroup: boolean): MemberSection[] {
  const sections = new Map<string, MemberSection>()
  for (const member of list) {
    const key = `${member.groupName}/${member.teamName}`
    const existing = sections.get(key)
    if (existing) {
      existing.members.push(member)
      continue
    }
    sections.set(key, {
      key,
      title: withGroup ? `${member.groupName} · ${member.teamName}` : member.teamName,
      teamBadge: member.teamBadge,
      accent: Tools.toHex(member.teamColor),
      groupLogo: GROUP_LOGO_BY_KEY.get(String(member.groupId)) || Constants.GroupLogoFallback,
      members: [member],
    })
  }
  return [...sections.values()]
}

/** 先分组后排序：分区顺序不随排序口径变化（先排后分会整页重排） */
export function buildSections(list: MemberDetail[], withGroup: boolean, sortKey: SortKey): MemberSection[] {
  const grouped = groupByTeam(list, withGroup)
  for (const section of grouped)
    section.members = sortMembers(section.members, sortKey)
  return grouped
}

/** 卡片 key：兼任记录用兼职档案主键（加前缀免得与 userId 数值相撞），其余用 userId / sid */
export function memberCardKey(member: MemberDetail): string | number {
  if (member.adjunctId !== undefined)
    return `adjunct-${member.adjunctId}`
  return member.userId ?? member.sid
}
