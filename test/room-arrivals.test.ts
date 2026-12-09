import { describe, expect, it } from 'vitest'
import { arrivalIdsAfter } from '../src/renderer/src/utils/room-arrivals'

/** 消息列表按 id 的简写：判定只看 id 顺序 */
const list = (...ids: string[]) => ids.map(id => ({ id }))
const OPTS = { replaced: false, atBottom: true }

describe('arrivalIdsAfter', () => {
  it('追加：旧尾条仍在列表里，它之后的都算新到', () => {
    expect(arrivalIdsAfter('b', list('a', 'b', 'c', 'd'), OPTS)).toEqual(['c', 'd'])
  })

  it('没有旧尾条（首屏 / 列表刚被清空）不算新到', () => {
    expect(arrivalIdsAfter(null, list('a', 'b'), OPTS)).toEqual([])
  })

  it('整批替换：旧尾条恰好还在，也不能把它后面的全当成新到', () => {
    // 「只看房主」→「全部」：房主发言在前、粉丝发言在后，旧尾条 'b' 仍在新列表中间
    expect(arrivalIdsAfter('b', list('a', 'b', 'f1', 'f2', 'f3'), { replaced: true, atBottom: true })).toEqual([])
  })

  it('上翻历史（新消息插在头部）：旧尾条在末尾，没有新增', () => {
    expect(arrivalIdsAfter('c', list('x', 'y', 'a', 'b', 'c'), OPTS)).toEqual([])
  })

  it('旧尾条已被顶掉 / 裁掉：无法断定哪几条是新的，不高亮', () => {
    expect(arrivalIdsAfter('gone', list('a', 'b'), OPTS)).toEqual([])
  })

  it('上翻浏览历史时不高亮（交给浮标计数）', () => {
    expect(arrivalIdsAfter('b', list('a', 'b', 'c'), { replaced: false, atBottom: false })).toEqual([])
  })
})
