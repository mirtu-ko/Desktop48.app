import { expect, it } from 'vitest'
import { ref } from 'vue'
import { useLiveAnnouncement } from '../src/renderer/src/composables/use-live-announcement'
import { normalizePocketChatMessage } from '../src/renderer/src/utils/pocket-chat-message'

it('解析公告正文和时间，区分清空和字段缺失，过滤其他场次', () => {
  const custom = JSON.stringify({ messageType: 'LIVE_ANNOUNCE', sourceId: '1' })
  const raw = { type: 'text', custom, text: '  新公告 ', time: 123 }
  expect(normalizePocketChatMessage(raw, '1')?.announcement).toEqual({ text: '新公告', time: 123 })
  expect(normalizePocketChatMessage(raw, '2')).toBeNull()
  expect(normalizePocketChatMessage({ ...raw, text: ' ' })?.announcement?.text).toBe('')
  expect(normalizePocketChatMessage({ custom })).toBeNull()
})

it('数值和字符串场次 ID 都过滤，超长数字从原始报文无损解析', () => {
  for (const field of ['sourceId', 'liveId']) {
    const raw = { custom: JSON.stringify({ messageType: 'LIVE_ANNOUNCE', [field]: 2 }), text: '通知' }
    expect(normalizePocketChatMessage(raw, '1')).toBeNull()
    expect(normalizePocketChatMessage(raw, '2')?.announcement?.text).toBe('通知')
  }
  const raw = { custom: '{"messageType":"LIVE_ANNOUNCE","sourceId":1234567890123456789}', text: '通知' }
  expect(normalizePocketChatMessage(raw, '1234567890123456789')?.announcement?.text).toBe('通知')
  expect(normalizePocketChatMessage(raw, '1234567890123456790')).toBeNull()
})

it('明确清空会挡住旧回包和重放，缺少字段不清空', () => {
  const notice = useLiveAnnouncement(() => '1')
  notice.fromChat({ text: '第一条', time: 10 })
  notice.beginDetail()(undefined)
  expect(notice.announcement.value?.text).toBe('第一条')
  const pending = notice.beginDetail()
  notice.beginDetail()('')
  pending('旧详情')
  notice.fromChat({ text: '第一条', time: 10 })
  expect(notice.announcement.value).toBeUndefined()
  notice.fromChat({ text: '第二条', time: 11 })
  const stale = notice.beginDetail()
  notice.fromChat({ text: '', time: 12 })
  stale('第二条')
  notice.fromChat({ text: '第二条', time: 11 })
  notice.fromChat({ text: '同一时间重放', time: 12 })
  expect(notice.announcement.value).toBeUndefined()
})

it('推送淘汰在途详情，换场清空并拒收旧场次回包', () => {
  const id = ref('1')
  const notice = useLiveAnnouncement(() => id.value)
  const initial = notice.beginDetail()
  initial('初始')
  expect(notice.announcement.value?.text).toBe('初始')
  const pending = notice.beginDetail()
  notice.fromChat({ text: '更新', time: 2 })
  pending('初始')
  notice.fromChat({ text: '旧', time: 1 })
  notice.fromChat({ text: '更新', time: 2 })
  expect(notice.announcement.value?.text).toBe('更新')
  const previousRoom = notice.beginDetail()
  id.value = '2'
  previousRoom('上一场')
  expect(notice.announcement.value).toBeUndefined()
  const nextRoom = notice.beginDetail()
  nextRoom('下一场')
  expect(notice.announcement.value?.text).toBe('下一场')
})

it('推送后断线，重连补回漏掉的公告，同内容保留推送时间', () => {
  const notice = useLiveAnnouncement(() => '1')
  const push = { text: '直播中', time: 10 }
  notice.fromChat(push)
  const unchanged = notice.beginDetail()
  unchanged(push.text)
  expect(notice.announcement.value).toEqual(push)

  const reconnect = notice.beginDetail()
  reconnect('断线期间更新')
  expect(notice.announcement.value).toEqual({ text: '断线期间更新' })
  notice.fromChat(push)
  expect(notice.announcement.value?.text).toBe('断线期间更新')
})

it('重连补拉与换流并发，迟到的旧回包不能覆盖更新的详情或推送', () => {
  const notice = useLiveAnnouncement(() => '1')
  const earlier = notice.beginDetail()
  const later = notice.beginDetail()
  later('新详情')
  earlier('过期详情')
  expect(notice.announcement.value?.text).toBe('新详情')
  const reconnect = notice.beginDetail()
  notice.fromChat({ text: '实时更新', time: 20 })
  reconnect('过期补拉')
  expect(notice.announcement.value?.text).toBe('实时更新')
})
