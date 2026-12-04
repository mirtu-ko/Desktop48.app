/**
 * 预备生升格的纯逻辑：可选队伍目录 + 展示队伍计算。队伍目录只认成员树里「有官方队徽」的队伍：预备生、
 * 荣誉队伍与已解散队伍都没有队徽，一条判据即可挡掉，且队名 / 队色 / 队徽全部来自同一份 teamInfo。
 */
import type { MemberTeamPromotion } from '@common/member-team-promotion'
import type { MemberTreeGroupPayload } from '@preload/ipc-contract'
import { isTraineeTeam } from '@common/member-team-promotion'
import Tools from '@renderer/utils/tools'

export interface TeamOption {
  teamName: string
  teamColor: string
  teamBadge: string
  groupName: string
}

/** 按 userId 在成员树里定位所属团体，返回该团有队徽的队伍 —— 不依赖名录异步反查，打开弹窗时不会给空选项 */
export function teamOptionsOfMember(
  tree: MemberTreeGroupPayload[],
  userId: number | string | undefined | null,
): TeamOption[] {
  const id = Tools.normalizeUserId(userId)
  if (!Number.isFinite(id))
    return []
  const group = tree.find(item => (item.children || []).some(team =>
    (team.children || []).some(member => Tools.normalizeUserId(member.userId) === id),
  ))
  if (!group)
    return []
  return (group.children || []).flatMap((team) => {
    const teamBadge = Tools.sourceUrl(team.teamBadge || '')
    if (!teamBadge || isTraineeTeam(team.teamName))
      return []
    return [{
      teamName: team.teamName,
      teamColor: team.teamColor || '',
      teamBadge,
      groupName: group.groupName,
    }]
  })
}

export function resolveMemberTeam(
  original: { teamName?: string, teamColor?: string },
  promotion: MemberTeamPromotion | null | undefined,
): { teamName: string, teamColor: string } {
  if (!promotion || !isTraineeTeam(original.teamName))
    return { teamName: original.teamName || '', teamColor: original.teamColor || '' }
  return { teamName: promotion.teamName, teamColor: promotion.teamColor }
}
