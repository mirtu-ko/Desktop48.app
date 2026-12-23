/** 回放页关注成员快速筛选的最近选择偏好：纯展示排序，落 localStorage */
export const QUICK_FILTER_RECENT_KEY = 'playbacks:quick-filter-recent:v1'
export const QUICK_FILTER_RECENT_LIMIT = 30

/** 解析存量：只接受非空字符串 / 数字 id，去重并截断上限；脏值按空名单处理 */
export function parseRecentUserIds(raw: string | null | undefined): string[] {
  if (!raw)
    return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return []
  }
  if (!Array.isArray(parsed))
    return []
  const ids: string[] = []
  for (const value of parsed) {
    if (typeof value !== 'string' && typeof value !== 'number')
      continue
    const id = String(value).trim()
    if (!id || ids.includes(id))
      continue
    ids.push(id)
    if (ids.length >= QUICK_FILTER_RECENT_LIMIT)
      break
  }
  return ids
}

/** 把本次选中的成员移到最前，保留其余顺序并去重、截断上限；不修改入参 */
export function rememberRecentUserId(
  ids: readonly string[],
  userId: string,
  limit = QUICK_FILTER_RECENT_LIMIT,
): string[] {
  const id = String(userId ?? '').trim()
  if (!id)
    return [...ids]
  return [id, ...ids.filter(item => item !== id)].slice(0, limit)
}

/** 最近选过的成员按选择时间倒序排在前面，未选过的保持原有相对顺序 */
export function sortByRecent<T extends { userId: string }>(
  members: readonly T[],
  recentIds: readonly string[],
): T[] {
  if (!recentIds.length)
    return [...members]
  const rank = new Map(recentIds.map((id, index) => [id, index]))
  return [...members].sort((a, b) =>
    (rank.get(a.userId) ?? rank.size) - (rank.get(b.userId) ?? rank.size),
  )
}
