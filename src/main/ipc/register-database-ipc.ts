/**
 * 数据库相关 IPC 通道的集中注册（应用配置已独立到 ipc/register-config-ipc.ts）。
 *
 * 独立成模块，database.ts 才不必自行注册通道（否则 import 即有副作用，
 * 依赖方 app.ts 也看不到有哪些通道）。
 */
import type { MemberFlagKind } from '@common/member-flags'
import type { MemberTeamPromotion } from '@common/member-team-promotion'
import { promotionOwnerId } from '@common/member-team-promotion'
import { Database } from '../database'
import { getAuthState } from '../pocket48/pocket-auth'
import { handleTraced } from './trace'

/** 升格归属只认主进程的登录凭证；身份不全时拒绝写入 */
function requireOwnerId(): string {
  const owner = promotionOwnerId(getAuthState())
  if (!owner)
    throw new Error('登录口袋账号后才能设置升格')
  return owner
}

export function registerDatabaseIPC(onFollowsChanged?: () => void): void {
  const db = () => Database.instance()
  const changed = (kind: MemberFlagKind) => {
    if (kind === 'followed' || kind === 'blocked')
      onFollowsChanged?.()
  }

  handleTraced('saveMemberData', async (_event, content) => db().saveMemberData(content))
  handleTraced('getAllMembers', async () => db().getAllMembers())
  handleTraced('hasMembers', async () => db().hasMembers())
  handleTraced('getMemberInfo', async (_event, userId) => db().getMemberInfo(userId))
  handleTraced('getMemberFlags', async (_event, kind: MemberFlagKind) => db().getMemberFlags(kind))
  handleTraced('setMemberFlags', async (_event, kind: MemberFlagKind, ids: Array<number | string>) => {
    db().setMemberFlags(kind, ids)
    changed(kind)
  })
  handleTraced('addMemberFlag', async (_event, kind: MemberFlagKind, userId: number) => {
    db().addMemberFlag(kind, userId)
    changed(kind)
  })
  handleTraced('addMemberFlags', async (_event, kind: MemberFlagKind, userIds: number[]) => {
    db().addMemberFlags(kind, userIds)
    changed(kind)
  })
  handleTraced('removeMemberFlag', async (_event, kind: MemberFlagKind, userId: number) => {
    db().removeMemberFlag(kind, userId)
    changed(kind)
  })
  handleTraced('getMemberTeamPromotions', async () => {
    const owner = promotionOwnerId(getAuthState())
    return owner ? db().getMemberTeamPromotions(owner) : []
  })
  handleTraced('setMemberTeamPromotion', async (_event, promotion: MemberTeamPromotion) => db().setMemberTeamPromotion(promotion, requireOwnerId()))
  handleTraced('removeMemberTeamPromotion', async (_event, userId: number) => db().removeMemberTeamPromotion(requireOwnerId(), userId))
  // memberTree 是内存派生数据（不落盘），直接返回内存字段
  handleTraced('getMemberTree', async () => db().memberTree)
}
