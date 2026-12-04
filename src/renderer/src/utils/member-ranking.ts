/**
 * 成员「总选排名」的唯一来源：随包的历届总选结果（data/elections.ts）。
 *
 * 官网 allmembers 的 `ranking` 字段不稳定（实测 2026-10-22 直接 502）且只有 14 人；用历届总选表反算
 * 离线可用、覆盖 211 人。口径是**最近一次参加的总选名次**，不是「最新一届」：已退团 / 荣誉毕业生
 * 保留最后一次参赛成绩，所以年份要跟名次一起带出去，展示时标清届次避免误读。
 */
import type { Election } from '@renderer/data/elections'
import type { MemberDetail } from '@renderer/utils/member-merge'
import { ELECTIONS } from '@renderer/data/elections'

export interface ElectionRank {
  rank: number
  year: number
  ordinal: number
}

/**
 * userId → 最近一次参加的总选成绩。elections 须按届数升序（data/elections.ts 的 ELECTIONS 即此序），
 * 后者覆盖前者。
 */
export function latestElectionRanks(elections: Election[]): Map<number, ElectionRank> {
  const ranks = new Map<number, ElectionRank>()
  for (const election of elections) {
    for (const member of election.members) {
      ranks.set(member.userId, { rank: member.rank, year: election.year, ordinal: election.ordinal })
    }
  }
  return ranks
}

/** 模块级派生一次：纯数据派生，不必每次合并成员时重算 */
export const ELECTION_RANKS = latestElectionRanks(ELECTIONS)

/**
 * 给合并后的成员名录补排名：**只填本地空着的**，官网名单有值时一律以它为准。
 *
 * 名录的生产方只有两处（Members.vue 与 stores/member-directory），合并完都得过一遍，否则「官网名单
 * 不可用」时排名会整片缺失。`ranks` 只为可测性留注入口。
 */
export function applyElectionRanks(
  members: MemberDetail[],
  ranks: ReadonlyMap<number, ElectionRank> = ELECTION_RANKS,
): MemberDetail[] {
  return members.map((member) => {
    if (member.ranking || member.userId === undefined)
      return member
    const rank = ranks.get(member.userId)
    // 名次与年份同源增减：官网那份排名不带年份，只有这里补的才带
    return rank ? { ...member, ranking: String(rank.rank), rankingYear: rank.year } : member
  })
}
