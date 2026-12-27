import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { normalizeRoomQChatHistoryQuery } from '../src/common/room-qchat-history-dev'
import { decodeRoomQChatHistory } from '../src/main/dev/room-qchat-history'
import { encodeProperties, encodeVarint } from '../src/main/pocket48/nim-common'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('../src/main/electron-platform', () => ({ isDev: true }))

describe('room-qchat-history-dev / 参数归一', () => {
  it('缺省值、trim、limit 夹取与 reverse 严格布尔', () => {
    expect(normalizeRoomQChatHistoryQuery({
      serverId: ' 1001 ',
      channelId: ' 2002 ',
      excludeMsgId: '0',
      limit: 500,
      reverse: true,
    })).toEqual({
      serverId: '1001',
      channelId: '2002',
      beginTime: 0,
      endTime: 0,
      excludeMsgId: '',
      limit: 100,
      reverse: true,
    })
    expect(normalizeRoomQChatHistoryQuery({ serverId: '1', channelId: '2', limit: -5 })).toMatchObject({ limit: 1, reverse: false })
    expect(normalizeRoomQChatHistoryQuery({ serverId: '1', channelId: '2', limit: 2.9 })).toMatchObject({ limit: 2 })
    expect(normalizeRoomQChatHistoryQuery({ serverId: '1', channelId: '2', limit: 0 })).toMatchObject({ limit: 100 })
    expect(normalizeRoomQChatHistoryQuery({ serverId: '1', channelId: '2', reverse: 'true' })).toMatchObject({ reverse: false })
  })

  it('非法参数明确拒绝（不再静默丢字段）', () => {
    expect(() => normalizeRoomQChatHistoryQuery(null)).toThrow('历史消息查询参数无效')
    expect(() => normalizeRoomQChatHistoryQuery({ serverId: '0', channelId: '2002' })).toThrow('缺少有效的房间')
    expect(() => normalizeRoomQChatHistoryQuery({ serverId: '1001', channelId: 'abc' })).toThrow('缺少有效的房间')
    expect(() => normalizeRoomQChatHistoryQuery({ serverId: '1001', channelId: '2002', beginTime: -1 })).toThrow('beginTime 无效')
    expect(() => normalizeRoomQChatHistoryQuery({ serverId: '1001', channelId: '2002', endTime: '10' })).toThrow('endTime 无效')
    expect(() => normalizeRoomQChatHistoryQuery({ serverId: '1001', channelId: '2002', beginTime: 20, endTime: 10 })).toThrow('时间范围无效')
    expect(() => normalizeRoomQChatHistoryQuery({ serverId: '1001', channelId: '2002', excludeMsgId: 123 })).toThrow('excludeMsgId 参数无效')
    expect(() => normalizeRoomQChatHistoryQuery({ serverId: '1001', channelId: '2002', excludeMsgId: 'abc' })).toThrow('excludeMsgId 参数无效')
  })
})

describe('room-qchat-history-dev / 历史回包解码', () => {
  it('varint(条数) + N × 属性表 → 消息数组，与 24/11 推送同构', () => {
    const body = Buffer.concat([
      encodeVarint(2),
      encodeProperties({ 1: 'srv-1', 2: 'ch-1', 3: 'acc-1', 6: '成员甲', 7: 1728000009000, 10: '第一条', 13: 'c1', 14: 's1' }),
      encodeProperties({ 1: 'srv-1', 2: 'ch-1', 3: 'acc-2', 6: '粉丝乙', 7: 1728000008000, 9: 100, 11: '{"messageType":"REPLY"}', 13: 'c2', 14: 's2' }),
    ])

    const list = decodeRoomQChatHistory(body)
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ serverId: 'srv-1', channelId: 'ch-1', body: '第一条', time: 1728000009000 })
    expect(list[1]).toMatchObject({ fromAccount: 'acc-2', type: 100, attachment: '{"messageType":"REPLY"}' })
  })

  it('空回包 / 零条正常返回空数组', () => {
    expect(decodeRoomQChatHistory(Buffer.alloc(0))).toEqual([])
    expect(decodeRoomQChatHistory(encodeVarint(0))).toEqual([])
  })

  it('条数超限 / 截断 / 空属性表明确拒绝，不再静默返回残缺数据', () => {
    expect(() => decodeRoomQChatHistory(encodeVarint(1001))).toThrow('云信历史消息条数无效')
    const truncated = Buffer.concat([encodeVarint(1), encodeProperties({ 1: 'srv-1' }).subarray(0, 3)])
    expect(() => decodeRoomQChatHistory(truncated)).toThrow('云信历史消息属性不完整')
    const emptyProperties = Buffer.concat([encodeVarint(1), encodeVarint(0)])
    expect(() => decodeRoomQChatHistory(emptyProperties)).toThrow('云信历史消息属性无效')
  })
})
