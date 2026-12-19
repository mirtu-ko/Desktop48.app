/**
 * 公演 → B 站官方直播间号：离线线索只用来排候选优先级，是否该接弹幕由实时房间信息裁决。
 *
 * 房间号表（GROUP_ROOMS）是团体房间，同一团体的多个队伍共用一间：旧策略「groupId / 标题命中
 * 团体就返回房间号」会在该房间正播别场公演时把别场的弹幕接进来，也会在房间没开播时给一层空
 * 弹幕。现在改成：房间标题必须拿公演名（书名号段 / 长词）佐证，佐证不了就宁可不接弹幕。
 */
import type { BilibiliRoomHint, BilibiliRoomInfo } from '@common/bilibili-rooms'
import { GROUP_ROOMS } from '@common/bilibili-rooms'
import Constants from './constants'

/** 队伍名 → 团体名；含判断前两边都归一，长名优先避免 TEAM NIII 被 TEAM NII 抢中 */
const TEAM_GROUP: Record<string, string> = {
  'TEAM SII': 'SNH48',
  'TEAM NII': 'SNH48',
  'TEAM HII': 'SNH48',
  'TEAM X': 'SNH48',
  'TEAM B': 'BEJ48',
  'TEAM E': 'BEJ48',
  'TEAM J': 'BEJ48',
  'TEAM NIII': 'GNZ48',
  'TEAM G': 'GNZ48',
  'TEAM Z': 'GNZ48',
  'TEAM K': 'CKG48',
}
const TEAM_NAMES = Object.keys(TEAM_GROUP).sort((a, b) => b.length - a.length)

/** 空白与标点：比对前两边都抹掉，「CKG48《域》·第二场」才有机会撞上「CKG48《域》 第二场」 */
const DECORATION_RE = /[\s《》〈〉【】「」『』·・:：;；、,，.。!！?？\-—_/\\|()（）[\]{}'"“”‘’]+/g
const FULL_WIDTH_RE = /[\uFF01-\uFF5E]/g
/** 长词下限：再短的片段（「第二场」「首演」）在任何房间标题里都可能出现，不构成证据 */
const MIN_PHRASE_LENGTH = 4
/** 首词下限：副标题开头的公演名可以只有 2 字（如「拾忆：TEAM G·第四十一场」的「拾忆」） */
const MIN_LEAD_PHRASE_LENGTH = 2
/** 公演类型通用词：出现在任何团体的房间标题里都不说明是「哪一场」 */
const GENERIC_PHRASES = new Set(['剧场公演', '生日公演', '特别公演', '联合公演', '原创公演', '剧目公演'])
/** 场次序号：《第二场》单独成段时只说明是复刻的第几场，别的公演也有 */
const ORDINAL_SEGMENT_RE = /^第.{1,3}场$|^[上下]半场$|^首演$|^末场$|^巡演$/

/** 归一化：全角转半角 → 大写 → 去空白与标点；比较双方都必须先过这一道 */
export function normalizeRoomText(text: string): string {
  return text
    .replace(FULL_WIDTH_RE, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .toUpperCase()
    .replace(DECORATION_RE, '')
}

const GROUP_LABELS = Constants.GroupTabs.map(tab => tab.label)
const NORMALIZED_GROUPS = GROUP_LABELS.map(label => normalizeRoomText(label))
const NORMALIZED_TEAMS = TEAM_NAMES.map(team => normalizeRoomText(team))
/** 队伍名按空白切开后的残片（如 TEAM NIII 拆出的 "TEAM" 与 "NIII"），不算公演名证据 */
const TEAM_FRAGMENTS = new Set(['TEAM', ...NORMALIZED_TEAMS.map(team => team.replace(/^TEAM/, ''))])

/** 单房间的匹配证据：逐级比较（见 compareEvidence），全零表示标题没有佐证 */
interface RoomEvidence {
  /** 书名号段命中数（公演名，最强证据） */
  segmentHits: number
  /** 候选优先级：2=groupId 的房间 1=文本/队伍名命中的团体房间 0=其他 */
  rank: 0 | 1 | 2
  /** 队伍名命中数 */
  teamHits: number
  /** 长词命中数（书名号外的公演名） */
  phraseHits: number
}

/** groupId → 团体名（取值见 Constants.GroupTabs） */
function groupLabelOf(groupId: number | undefined): string | undefined {
  if (groupId === undefined)
    return undefined
  return Constants.GroupTabs.find(tab => tab.key === String(groupId))?.label
}

function roomIdOfGroupLabel(label: string | undefined): number | undefined {
  return label ? GROUP_ROOMS[label] : undefined
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value))
    list.push(value)
}

/** 线索文本（标题 / 副标题 / 队伍名）归一后拼成的大串 */
function hintHaystack(hint: BilibiliRoomHint): string {
  const parts = [...(hint.texts ?? []), ...(hint.teamNames ?? [])].filter((text): text is string => !!text)
  return normalizeRoomText(parts.join(' '))
}

/** 《》段（公演名）；房间标题里不带书名号也能比，因为两边已去标点 */
function stageSegments(texts: string[]): string[] {
  const segments: string[] = []
  for (const text of texts) {
    for (const match of text.matchAll(/《([^》]+)》/g)) {
      const segment = normalizeRoomText(match[1])
      if (GENERIC_PHRASES.has(segment) || ORDINAL_SEGMENT_RE.test(segment))
        continue
      pushUnique(segments, segment)
    }
  }
  return segments
}

/** 房间此刻在播一场「有名字」的公演：书名号里是真正的公演名，不是类型词或场次序号 */
function hasNamedStage(title: string): boolean {
  for (const match of title.matchAll(/《([^》]+)》/g)) {
    const segment = normalizeRoomText(match[1])
    if (segment && !GENERIC_PHRASES.has(segment) && !ORDINAL_SEGMENT_RE.test(segment))
      return true
  }
  return false
}

/** 长词：书名号外的公演名（「燃烧吧团魂」）靠这层；通用类型词与团体/队伍名不算证据 */
function stagePhrases(texts: string[]): string[] {
  const phrases: string[] = []
  for (const text of texts) {
    let index = 0
    for (const raw of text.split(DECORATION_RE)) {
      const phrase = normalizeRoomText(raw)
      if (!phrase)
        continue
      // 仅正文首词放宽到 2 字：副标题常是「拾忆：TEAM G·第四十一场」，短公演名就在开头；
      // 其余片段仍按长词下限，避免把场次/类型等短词当成公演名
      const minLength = index === 0 ? MIN_LEAD_PHRASE_LENGTH : MIN_PHRASE_LENGTH
      index += 1
      if (phrase.length < minLength)
        continue
      if (GENERIC_PHRASES.has(phrase) || ORDINAL_SEGMENT_RE.test(phrase) || NORMALIZED_GROUPS.includes(phrase) || NORMALIZED_TEAMS.includes(phrase))
        continue
      // 「TEAM」与「NIII」这类队伍名残片：本身只点明队伍，不能当公演名长词
      if (TEAM_FRAGMENTS.has(phrase))
        continue
      pushUnique(phrases, phrase)
    }
  }
  return phrases
}

/** 队伍名：hint 显式带了用 hint 的，文本里认得出来的也补上（teamName 不含团体名） */
function stageTeams(hint: BilibiliRoomHint, texts: string[]): string[] {
  const teams: string[] = []
  for (const name of hint.teamNames ?? []) {
    const team = normalizeRoomText(name)
    if (/^TEAM[A-Z0-9]+$/.test(team))
      pushUnique(teams, team)
  }
  const haystack = normalizeRoomText(texts.join(' '))
  for (const team of NORMALIZED_TEAMS) {
    if (haystack.includes(team))
      pushUnique(teams, team)
  }
  return teams
}

/** 候选优先级（见 RoomEvidence.rank）：只影响同分裁决，不作准入条件 */
function candidateRank(roomId: number, hint: BilibiliRoomHint, haystack: string): 0 | 1 | 2 {
  if (roomIdOfGroupLabel(groupLabelOf(hint.groupId)) === roomId)
    return 2
  for (const label of GROUP_LABELS) {
    if (GROUP_ROOMS[label] === roomId && haystack.includes(normalizeRoomText(label)))
      return 1
  }
  for (const team of TEAM_NAMES) {
    if (GROUP_ROOMS[TEAM_GROUP[team]] === roomId && haystack.includes(normalizeRoomText(team)))
      return 1
  }
  return 0
}

const GROUP_ORDER = new Map(Object.values(GROUP_ROOMS).map((roomId, index) => [roomId, index]))

/** 同分裁决用的固定次序（团体表顺序）；表外房间排最后 */
function groupOrder(roomId: number): number {
  return GROUP_ORDER.get(roomId) ?? GROUP_ORDER.size
}

/** 逐级比较：公演名段 > 候选优先级 > 队伍名 > 长词 */
function compareEvidence(a: RoomEvidence, b: RoomEvidence): number {
  return a.segmentHits - b.segmentHits
    || a.rank - b.rank
    || a.teamHits - b.teamHits
    || a.phraseHits - b.phraseHits
}

/**
 * 从实时房间信息里挑出该公演的房间；没有证据 / 全部落空返回 undefined。
 *
 * 准入规则：
 * - 只考虑开播中（1）与轮播（2）的房间：开播前后官方先切轮播，标题对得上就是这一场；
 * - 公演名（书名号段 / 长词 / 副标题首词）命中的房间优先：标题对得上一定是这一场；
 * - 标题都没命中时退回团体 / 队伍房间（groupId 或文本里的团体名 / 队伍名）：B 站各团官方
 *   直播间绝大多数时候就在播本团，不能因为标题还没改成当场公演名就整场没弹幕；但该房间此刻
 *   若在播一场有名字的别场公演（标题带书名号）仍判无，避免把别场弹幕接进来；
 * - 同分按团体表顺序（GROUP_ROOMS 即 GroupTabs 顺序）取靠前的，与房间信息的下发顺序无关。
 *   能走到同分的只有两种情况：
 *   线索里同时点名了两个团体的联合公演，或线索里没有团体名而两个房间都被同一公演名佐证——
 *   两者都是「同一场」的不同机位，取哪间都不算接错场。
 */
export function pickBilibiliRoom(
  infos: BilibiliRoomInfo[],
  hint: BilibiliRoomHint,
  options?: { liveOnly?: boolean },
): number | undefined {
  const texts = (hint.texts ?? []).filter((text): text is string => !!text?.trim())
  const segments = stageSegments(texts)
  const phrases = stagePhrases(texts)
  const teams = stageTeams(hint, texts)
  const haystack = hintHaystack(hint)
  /** 公演名是否可用于佐证：没有的话只能退回团体/队伍房间 */
  const hasTitleEvidence = segments.length > 0 || phrases.length > 0

  let bestTitle: { roomId: number, evidence: RoomEvidence } | undefined
  let bestFallback: { roomId: number, evidence: RoomEvidence } | undefined

  function consider(best: { roomId: number, evidence: RoomEvidence } | undefined, roomId: number, evidence: RoomEvidence) {
    if (!best)
      return { roomId, evidence }
    const compared = compareEvidence(evidence, best.evidence)
    // 只有更高分才换，同分按团体表顺序（见函数注释），与房间信息的下发顺序无关
    if (compared > 0 || (compared === 0 && groupOrder(roomId) < groupOrder(best.roomId)))
      return { roomId, evidence }
    return best
  }

  for (const info of infos) {
    // liveOnly：视频源必须直播中，轮播态的 playurl 为空；弹幕匹配仍接受 1/2
    const statusAllowed = options?.liveOnly ? info.liveStatus === 1 : info.liveStatus === 1 || info.liveStatus === 2
    if (!info.title || !statusAllowed)
      continue
    const title = normalizeRoomText(info.title)
    const evidence: RoomEvidence = {
      segmentHits: segments.filter(segment => title.includes(segment)).length,
      rank: candidateRank(info.roomId, hint, haystack),
      teamHits: teams.filter(team => title.includes(team)).length,
      phraseHits: phrases.filter(phrase => title.includes(phrase)).length,
    }
    const titleMatched = hasTitleEvidence && evidence.segmentHits + evidence.phraseHits > 0
    if (titleMatched) {
      bestTitle = consider(bestTitle, info.roomId, evidence)
      continue
    }
    // 团体 / 队伍兜底：只认线索指向的房间，且房间此刻没在播别的有名字公演（见函数注释）
    if (evidence.rank > 0 && !hasNamedStage(info.title))
      bestFallback = consider(bestFallback, info.roomId, evidence)
  }

  return (bestTitle ?? bestFallback)?.roomId
}
