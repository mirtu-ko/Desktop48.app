import type { PocketRoomMessageView } from '../src/renderer/src/utils/pocket-room-message'
import { describe, expect, it } from 'vitest'
import {
  advanceRoomHistoryState,
  HISTORY_MISS_LIMIT,
  mergeRoomMessageStream,
  MESSAGE_WINDOW_SIZE,
  pickFreshMessages,
  resetHistoryStateAfterTrim,
  resolveMessageQueryCursor,
  trimRoomMessageWindow,
} from '../src/renderer/src/utils/room-message-stream'

function msg(id: string, msgTime: number, text = id): PocketRoomMessageView {
  return {
    id,
    msgIdClient: id,
    msgIdServer: `srv-${id}`,
    kind: 'text',
    text,
    userId: '1',
    nick: '用户',
    avatar: '',
    avatarFrame: '',
    bubbleId: '',
    level: 0,
    isMember: false,
    msgTime,
    quote: null,
    imageUrl: '',
    giftImage: '',
    imageWidth: 0,
    imageHeight: 0,
    audioUrl: '',
    videoUrl: '',
    videoPoster: '',
    videoWidth: 0,
    videoHeight: 0,
    liveId: '',
    liveType: 0,
    liveMode: 0,
    liveStartTime: 0,
    liveCover: '',
    liveIsPlayback: false,
    shareCover: '',
    shareDesc: '',
    shareUrl: '',
  }
}

const none = new Set<string>()

describe('room-message-stream / 合并与去重', () => {
  it('replace：空页也返回新数组，升序排列并过滤已见/已删/同批重复 id', () => {
    const current = [msg('old', 1)]
    const result = mergeRoomMessageStream({
      current,
      incoming: [msg('b', 20), msg('a', 10), msg('b', 20), msg('deleted', 15), msg('seen', 12)],
      mode: 'replace',
      seenIds: new Set(['seen']),
      deletedIds: new Set(['deleted']),
    })
    expect(result.messages.map(item => item.id)).toEqual(['a', 'b'])
    expect(result.fresh.map(item => item.id)).toEqual(['b', 'a'])
    expect(result.messages).not.toBe(current)

    const empty = mergeRoomMessageStream({
      current,
      incoming: [],
      mode: 'replace',
      seenIds: none,
      deletedIds: none,
    })
    expect(empty.messages).toEqual([])
    expect(empty.messages).not.toBe(current)
  })

  it('append/prepend 无新增时保持原数组引用；有新增时按 msgTime 升序拼接', () => {
    const current = [msg('a', 10), msg('b', 20)]
    const noop = mergeRoomMessageStream({
      current,
      incoming: [msg('a', 10)],
      mode: 'append',
      seenIds: new Set(['a']),
      deletedIds: none,
    })
    expect(noop.messages).toBe(current)
    expect(noop.fresh).toEqual([])

    const prepend = mergeRoomMessageStream({
      current,
      incoming: [msg('p2', 5), msg('p1', 1)],
      mode: 'prepend',
      seenIds: new Set(['a', 'b']),
      deletedIds: none,
    })
    expect(prepend.messages.map(item => item.id)).toEqual(['p1', 'p2', 'a', 'b'])

    const append = mergeRoomMessageStream({
      current,
      incoming: [msg('d', 40), msg('c', 30)],
      mode: 'append',
      seenIds: new Set(['a', 'b']),
      deletedIds: none,
    })
    expect(append.messages.map(item => item.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('append：先收到 a、c，再补回 b、c，只将 b 插回原位', () => {
    const current = [msg('a', 10), msg('c', 30)]
    const result = mergeRoomMessageStream({
      current,
      incoming: [msg('b', 20), msg('c', 30)],
      mode: 'append',
      seenIds: new Set(['a', 'c']),
      deletedIds: none,
    })
    expect(result.messages.map(item => item.id)).toEqual(['a', 'b', 'c'])
    expect(result.fresh.map(item => item.id)).toEqual(['b'])
    expect(current.map(item => item.id)).toEqual(['a', 'c'])
  })

  it.each(['append', 'prepend'] as const)('%s：重叠分页按时间合并，同一时刻沿用拼接顺序，fresh 保留输入顺序', (mode) => {
    const result = mergeRoomMessageStream({
      current: [msg('a', 10), msg('b', 20), msg('c', 30)],
      incoming: [msg('d', 25), msg('b', 20), msg('x', 20), msg('y', 20), msg('e', 5)],
      mode,
      seenIds: new Set(['a', 'b', 'c']),
      deletedIds: none,
      trimAllowed: false,
    })
    const ties = mode === 'prepend' ? ['x', 'y', 'b'] : ['b', 'x', 'y']
    expect(result.messages.map(item => item.id)).toEqual(['e', 'a', ...ties, 'd', 'c'])
    expect(result.fresh.map(item => item.id)).toEqual(['d', 'x', 'y', 'e'])
  })

  it('pickFreshMessages 同批重复只保留第一条', () => {
    const fresh = pickFreshMessages([msg('a', 1, '第一条'), msg('a', 1, '第二条')], none, none)
    expect(fresh).toHaveLength(1)
    expect(fresh[0]!.text).toBe('第一条')
  })
})

describe('room-message-stream / 窗口裁剪', () => {
  it('trimRoomMessageWindow：未超上限不变；超出保留尾部并返回被裁 id', () => {
    const list = [msg('a', 1), msg('b', 2), msg('c', 3)]
    expect(trimRoomMessageWindow(list, 3)).toEqual({ messages: list, trimmedIds: [], trimmed: false })
    const trimmed = trimRoomMessageWindow(list, 2)
    expect(trimmed.messages.map(item => item.id)).toEqual(['b', 'c'])
    expect(trimmed.trimmedIds).toEqual(['a'])
    expect(trimmed.trimmed).toBe(true)
  })

  it('append 仅在上限且 trimAllowed 时裁剪；上翻浏览时（trimAllowed=false）不裁', () => {
    const current = [msg('a', 1), msg('b', 2), msg('c', 3)]
    const result = mergeRoomMessageStream({
      current,
      incoming: [msg('d', 4)],
      mode: 'append',
      seenIds: new Set(['a', 'b', 'c']),
      deletedIds: none,
      trimAllowed: true,
      maxSize: 3,
    })
    expect(result.messages.map(item => item.id)).toEqual(['b', 'c', 'd'])
    expect(result.trimmedIds).toEqual(['a'])
    expect(result.trimmed).toBe(true)

    const browsing = mergeRoomMessageStream({
      current,
      incoming: [msg('d', 4)],
      mode: 'append',
      seenIds: new Set(['a', 'b', 'c']),
      deletedIds: none,
      trimAllowed: false,
      maxSize: 3,
    })
    expect(browsing.messages.map(item => item.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(browsing.trimmed).toBe(false)
  })

  it('迟到的消息先归位再裁剪，不挤掉窗口内更新的消息', () => {
    const current = [msg('b', 20), msg('c', 30)]
    const result = mergeRoomMessageStream({
      current,
      incoming: [msg('a', 10)],
      mode: 'append',
      seenIds: new Set(['b', 'c']),
      deletedIds: none,
      maxSize: 2,
    })
    expect(result.messages).toEqual(current)
    expect(result.trimmedIds).toEqual(['a'])
  })

  it('默认窗口上限为 MESSAGE_WINDOW_SIZE', () => {
    expect(MESSAGE_WINDOW_SIZE).toBe(800)
    const over = Array.from({ length: MESSAGE_WINDOW_SIZE + 1 }, (_, index) => msg(`m${index}`, index))
    const result = mergeRoomMessageStream({
      current: over,
      incoming: [msg('new', MESSAGE_WINDOW_SIZE + 1)],
      mode: 'append',
      seenIds: new Set(over.map(item => item.id)),
      deletedIds: none,
    })
    expect(result.messages).toHaveLength(MESSAGE_WINDOW_SIZE)
    expect(result.messages[0]!.id).toBe('m2')
    expect(result.messages.at(-1)!.id).toBe('new')
    expect(result.trimmedIds).toEqual(['m0', 'm1'])
  })
})

describe('room-message-stream / 历史游标', () => {
  it('prepend 且游标为 0 时退回最早持有消息的 msgTime；其它模式原样返回', () => {
    expect(resolveMessageQueryCursor('prepend', 0, 12345)).toBe(12345)
    expect(resolveMessageQueryCursor('prepend', 500, 12345)).toBe(500)
    expect(resolveMessageQueryCursor('append', 0, 12345)).toBe(0)
    expect(resolveMessageQueryCursor('replace', 0, 12345)).toBe(0)
  })

  it('append 不改历史状态；replace 只写游标；prepend 仅在有进展时归零 miss，连续无进展判到头', () => {
    const state = { cursor: 500, missStreak: 1, exhausted: false }
    expect(advanceRoomHistoryState({
      mode: 'append',
      state,
      requestedCursor: 0,
      responseNextTime: 100,
      freshCount: 5,
    })).toBe(state)

    expect(advanceRoomHistoryState({
      mode: 'replace',
      state,
      requestedCursor: 0,
      responseNextTime: 900,
      freshCount: 3,
    })).toEqual({ cursor: 900, missStreak: 1, exhausted: false })

    const progressed = advanceRoomHistoryState({
      mode: 'prepend',
      state: { cursor: 500, missStreak: HISTORY_MISS_LIMIT - 1, exhausted: false },
      requestedCursor: 500,
      responseNextTime: 300,
      freshCount: 0,
    })
    expect(progressed).toEqual({ cursor: 300, missStreak: 0, exhausted: false })

    const missOnce = advanceRoomHistoryState({
      mode: 'prepend',
      state: { cursor: 500, missStreak: 0, exhausted: false },
      requestedCursor: 500,
      responseNextTime: 500,
      freshCount: 0,
    })
    expect(missOnce).toEqual({ cursor: 0, missStreak: 1, exhausted: false })

    const missTwice = advanceRoomHistoryState({
      mode: 'prepend',
      state: missOnce,
      requestedCursor: 500,
      responseNextTime: 0,
      freshCount: 0,
    })
    expect(missTwice).toEqual({ cursor: 0, missStreak: 2, exhausted: true })
  })

  it('裁剪窗口后历史状态必须复位', () => {
    expect(resetHistoryStateAfterTrim({ cursor: 500, missStreak: 1, exhausted: true })).toEqual({
      cursor: 0,
      missStreak: 0,
      exhausted: false,
    })
  })
})
