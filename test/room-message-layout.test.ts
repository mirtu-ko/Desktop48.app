import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import {
  computeMessageDividers,
  EMPTY_IMAGE_LIST_STATE,
  formatClockTime,
  formatShortTime,
  ROOM_TIME_GAP_MS,
  syncMessageImageList,
} from '@renderer/utils/room-message-layout'
import { describe, expect, it } from 'vitest'

function mockMessage(overrides: Partial<PocketRoomMessageView> & { id: string }): PocketRoomMessageView {
  return {
    msgIdServer: overrides.id,
    msgIdClient: overrides.id,
    kind: 'text',
    msgTime: 0,
    userId: '1',
    nick: '成员',
    avatar: '',
    avatarFrame: '',
    bubbleId: '',
    isMember: true,
    level: 0,
    text: 'hello',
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
    liveCover: '',
    liveType: 0,
    liveMode: 0,
    liveStartTime: 0,
    liveIsPlayback: false,
    shareCover: '',
    shareDesc: '',
    shareUrl: '',
    quote: null,
    ...overrides,
  }
}

describe('room-message-layout', () => {
  it('formatClockTime 与 formatShortTime 正确格式化并兜底空值', () => {
    const ts = new Date(2026, 4, 8, 9, 5, 3).getTime()
    expect(formatClockTime(ts)).toBe('09:05:03')
    expect(formatClockTime(0)).toBe('')
    expect(formatShortTime(ts)).toBe('05-08 09:05')
    expect(formatShortTime(String(ts))).toBe('05-08 09:05')
    expect(formatShortTime('')).toBe('')
  })

  it('computeMessageDividers 区分今天、昨天、本年、跨年与 5 分钟断档', () => {
    const now = new Date(2026, 11, 6, 16, 0, 0) // 2026-12-06
    const lastYear = new Date(2025, 11, 31, 23, 0, 0).getTime()
    const thisYear = new Date(2026, 2, 5, 10, 0, 0).getTime()
    const yesterday = new Date(2026, 11, 5, 20, 0, 0).getTime()
    const today1 = new Date(2026, 11, 6, 9, 0, 0).getTime()
    const today2 = today1 + ROOM_TIME_GAP_MS // 刚好等于阈值：不插分隔
    const today3 = today2 + ROOM_TIME_GAP_MS + 1000 // 超过阈值：插 HH:mm

    const dividers = computeMessageDividers([
      { msgTime: 0 },
      { msgTime: lastYear },
      { msgTime: thisYear },
      { msgTime: yesterday },
      { msgTime: today1 },
      { msgTime: today2 },
      { msgTime: today3 },
    ], now)

    expect(dividers.has(0)).toBe(false)
    expect(dividers.get(1)).toBe('2025年12月31日')
    expect(dividers.get(2)).toBe('3月5日')
    expect(dividers.get(3)).toBe('昨天')
    expect(dividers.get(4)).toBe('今天')
    expect(dividers.has(5)).toBe(false)
    expect(dividers.get(6)).toBe('09:10')
  })

  it('syncMessageImageList 在追加纯文字消息时保持完全相同的引用', () => {
    const img1 = mockMessage({ id: 'img-1', kind: 'image', imageUrl: 'https://example.com/1.jpg', msgTime: 1000 })
    const text1 = mockMessage({ id: 'txt-1', msgTime: 2000 })
    const text2 = mockMessage({ id: 'txt-2', msgTime: 3000 })
    const img2 = mockMessage({ id: 'img-2', kind: 'image', imageUrl: 'https://example.com/2.jpg', msgTime: 4000 })

    const s1 = syncMessageImageList([img1, text1], EMPTY_IMAGE_LIST_STATE)
    expect(s1.urls).toEqual(['https://example.com/1.jpg'])
    expect(s1.indexMap.get('img-1')).toBe(0)

    // 追加纯文字消息：必须返回同一个对象引用，下游 PreviewImage 零重渲染
    const s2 = syncMessageImageList([img1, text1, text2], s1)
    expect(s2).toBe(s1)
    expect(s2.urls).toBe(s1.urls)
    expect(s2.metas).toBe(s1.metas)

    // 追加图片消息：生成新快照并更新下标
    const s3 = syncMessageImageList([img1, text1, text2, img2], s2)
    expect(s3).not.toBe(s2)
    expect(s3.urls).toEqual(['https://example.com/1.jpg', 'https://example.com/2.jpg'])
    expect(s3.indexMap.get('img-2')).toBe(1)
  })
})
