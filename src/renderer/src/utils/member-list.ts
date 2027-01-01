import type { MemberDetail } from '@renderer/utils/member-merge'
import type { SortKey } from '@renderer/utils/member-sort'
import { MEMBER_FIXES } from '@renderer/data/member-fixes'
import Constants from '@renderer/utils/constants'
import { sortMembers } from '@renderer/utils/member-sort'
import { pinyinLine } from '@renderer/utils/member-text'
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

/**
 * 命中判定：姓名 / 昵称 / 拼音（全拼与缩写）任一包含关键词即命中；成员 ID 只做隐藏检索条件。
 * 拼音同时比对「带空格」与「去掉空格」两种形态：拼音常被连写输入（zhangyuge），
 * 且过滤必须与卡片第二行的展示文本同源（pinyinLine），否则会出现照着卡片搜不到的情况。
 * 入参关键词需已过 normalizeKeyword（trim + 小写）——过滤循环里每条成员都重算一遍算是白做，
 * 归一化交给调用方做一次（见 composables/use-member-sections.ts）。
 */
export function memberMatchesNormalized(member: MemberDetail, normalizedKw: string): boolean {
  if (!normalizedKw)
    return true
  const pinyin = pinyinLine(member).toLowerCase()
  const compactKw = normalizedKw.replace(/\s+/g, '')
  return (member.realName ? member.realName.toLowerCase().includes(normalizedKw) : false)
    || (member.nickname ? member.nickname.toLowerCase().includes(normalizedKw) : false)
    || (member.abbr ? member.abbr.toLowerCase().includes(normalizedKw) : false)
    || (!!pinyin && (pinyin.includes(normalizedKw) || (!!compactKw && pinyin.replace(/\s+/g, '').includes(compactKw))))
    || (member.userId !== undefined && String(member.userId).includes(normalizedKw))
    || (member.sid ? member.sid.toLowerCase().includes(normalizedKw) : false)
}

/** 房间搜索沿用成员页匹配，关注优先，同组内保持名录顺序。 */
export function roomMemberMatches(
  members: readonly MemberDetail[],
  normalizedKw: string,
  isFollowed: (id: number) => boolean,
  isBlocked: (id: number) => boolean,
) {
  if (!normalizedKw)
    return []
  const matches = members
    .filter(member => memberMatchesNormalized(member, normalizedKw) && (!member.userId || !isBlocked(member.userId)))
    .map(member => ({ member, followed: !!member.userId && isFollowed(member.userId) }))
  return matches.sort((a, b) => Number(b.followed) - Number(a.followed))
}

/**
 * 级联选项（成员树叶节点）的命中判定：姓名 / 拼音 / 缩写任一命中即可。
 * 与 memberMatchesNormalized 同一套口径——先过勘误表（上游 abbr / pinyin 有脏值，见 data/member-fixes.ts），
 * 拼音同时比对「带空格」与「连写」两种形态（`tan sihui` 与 `tansihui` 都能搜到）。
 * node 形态对齐 Element Plus 级联的 filter-method 入参：显示文本在 text（或 label）、原始数据在 data。
 */
export function memberOptionMatches(
  node: { label?: string, text?: string, data?: { userId?: number | string, pinyin?: string, abbr?: string } },
  keyword: string,
): boolean {
  const label = node.text || node.label || ''
  const searchText = keyword.trim().toLowerCase()
  if (!searchText)
    return true
  const fix = MEMBER_FIXES[Number(node.data?.userId)]
  const pinyin = (fix?.pinyin || node.data?.pinyin || '').replace(/\s+/g, '').toLowerCase()
  const abbr = (fix?.abbr || node.data?.abbr || '').replace(/\s+/g, '').toLowerCase()
  const compactKw = searchText.replace(/\s+/g, '')
  return (!!label && label.toLowerCase().includes(searchText))
    || (!!pinyin && (pinyin.includes(searchText) || (!!compactKw && pinyin.includes(compactKw))))
    || (!!abbr && abbr.includes(searchText))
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
