/**
 * 新消息到达高亮：只认「追加」——旧尾条仍原样在列表里，它之后的才算新到。
 * replaced = 整批替换（换消息范围）：旧尾条只是恰好还在，不能把它后面的一片都当新到。
 */

/** 列表里比 prevTailId 更新的那一段 id；不该高亮时返回空数组 */
export function arrivalIdsAfter(
  prevTailId: string | null,
  list: ReadonlyArray<{ id: string }>,
  options: { replaced: boolean, atBottom: boolean },
): string[] {
  // 上翻浏览历史时不打扰阅读，交给浮标计数
  if (!prevTailId || options.replaced || !options.atBottom)
    return []
  const index = list.findIndex(item => item.id === prevTailId)
  // 旧尾条已不在（列表被顶掉/被裁）：无法断定哪几条是新的
  if (index < 0)
    return []
  return list.slice(index + 1).map(item => item.id)
}
