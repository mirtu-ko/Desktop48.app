/**
 * 屏蔽 / 关注名单的通用纯函数：id 归一化、幂等增删、按名单解析成员。
 *
 * 两类名单只存在语义与持久化字段上的差异，计算规则完全一致。
 * 变更落库留在 Database 类；本模块无状态、无 IO，可直接单测。
 */
import type { MemberRecord } from './member-tree'

/** 判断 userId 是否已在名单（Number 归一化，兼容历史字符串 id） */
export function hasMemberFlagId(
  memberIds: Array<number | string> | undefined,
  userId: number,
): boolean {
  return (memberIds || []).some(id => Number(id) === Number(userId))
}

/** 幂等添加；已存在返回 null 表示无需落库，否则返回新数组（不改动入参） */
export function addMemberFlagId(
  memberIds: Array<number | string> | undefined,
  userId: number,
): Array<number | string> | null {
  const list = memberIds || []
  if (hasMemberFlagId(list, userId))
    return null
  return [...list, userId]
}

/** 批量幂等合并（口袋关注同步用）：一次读改写，无变化返回 null 免写盘 */
export function addMemberFlagIds(
  memberIds: Array<number | string> | undefined,
  userIds: number[],
): Array<number | string> | null {
  const list = memberIds || []
  if (!userIds.length)
    return null
  const seen = new Set(list.map(id => Number(id)))
  const added: number[] = []
  for (const userId of userIds) {
    const normalized = Number(userId)
    if (seen.has(normalized))
      continue
    seen.add(normalized)
    added.push(userId)
  }
  return added.length ? [...list, ...added] : null
}

/** 返回移除后的数组（不改动入参）；名单未初始化视为空 */
export function removeMemberFlagId(
  memberIds: Array<number | string> | undefined,
  userId: number,
): Array<number | string> {
  return (memberIds || []).filter(id => Number(id) !== Number(userId))
}

/** 按名单解析成员详情；支持直接传入预建索引 Map（O(M)）或数组（O(N+M)），查不到的 id 与空成员表都返回空数组 */
export function resolveMemberFlags<T extends MemberRecord>(
  memberIds: Array<number | string> | undefined,
  starInfo: T[] | ReadonlyMap<number, T> | undefined,
): T[] {
  if (!starInfo || !memberIds?.length)
    return []
  let byId: ReadonlyMap<number, T>
  if (!Array.isArray(starInfo)) {
    byId = starInfo
  }
  else {
    const map = new Map<number, T>()
    for (const member of starInfo) {
      const id = Number(member.userId)
      if (!map.has(id))
        map.set(id, member)
    }
    byId = map
  }
  const result: T[] = []
  for (const id of memberIds) {
    const member = byId.get(Number(id))
    if (member !== undefined)
      result.push(member)
  }
  return result
}
