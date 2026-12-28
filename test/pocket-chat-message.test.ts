import type { PocketChatMessage } from '../src/renderer/src/utils/pocket-chat-message'
import { describe, expect, it } from 'vitest'
import { isSelfEcho, normalizePocketChatMessage, parseMessageExtension } from '../src/renderer/src/utils/pocket-chat-message'

/** 口袋文本弹幕的典型形状：业务扩展整体挂在 custom（JSON 字符串）里 */
function makeTextMessage(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'text',
    text: '今天也要加油鸭',
    fromNick: '小河',
    custom: JSON.stringify({
      messageType: 'BARRAGE_NORMAL',
      sourceId: '995010563687649280',
      user: { userId: '711741', nickName: '小河' },
    }),
    ...extra,
  }
}

describe('pocket-chat-message.parseMessageExtension', () => {
  it('解析 custom 里的 JSON 扩展', () => {
    const ext = parseMessageExtension(makeTextMessage())
    expect(ext.messageType).toBe('BARRAGE_NORMAL')
    expect((ext.user as Record<string, unknown>).nickName).toBe('小河')
  })

  it('扩展嵌套在 attach.custom 时也能取到', () => {
    const msg = {
      attach: JSON.stringify({ custom: JSON.stringify({ messageType: 'PRESENT_NORMAL', giftInfo: { giftName: '小心心' } }) }),
    }
    const ext = parseMessageExtension(msg)
    expect(ext.messageType).toBe('PRESENT_NORMAL')
  })

  it('多个候选字段合并，后到不覆盖已有键', () => {
    const msg = {
      custom: JSON.stringify({ messageType: 'A', user: { nickName: '甲' } }),
      ext: JSON.stringify({ sourceId: '1' }),
    }
    const ext = parseMessageExtension(msg)
    expect(ext.messageType).toBe('A')
    expect(ext.sourceId).toBe('1')
  })
})

describe('pocket-chat-message.normalizePocketChatMessage', () => {
  it('文本弹幕：取扩展文本与昵称', () => {
    const result = normalizePocketChatMessage(makeTextMessage())
    expect(result).toEqual({ kind: 'barrage', text: '今天也要加油鸭', nick: '小河', userId: '711741' })
  })

  it('付费弹幕（BARRAGE_PAY）与普通弹幕同类', () => {
    const raw = makeTextMessage({ custom: JSON.stringify({ messageType: 'BARRAGE_PAY', text: '冲鸭', user: { nickName: '乙' } }) })
    expect(normalizePocketChatMessage(raw)?.kind).toBe('barrage')
  })

  it('礼物消息：昵称入 nick，正文为「赠送 N × 「礼物名」🎁」', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'PRESENT_NORMAL',
        sourceId: '995010563687649280',
        user: { userId: '711741', nickName: '小河' },
        giftInfo: { giftName: '小心心', giftNum: 3 },
      }),
    }
    const result = normalizePocketChatMessage(msg)
    expect(result?.kind).toBe('gift')
    expect(result?.text).toBe('赠送 3 × 「小心心」🎁')
    expect(result?.nick).toBe('小河')
  })

  it('礼物数量缺省按 1', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'GIFT_1',
        giftInfo: { giftName: '星愿' },
        user: { nickName: '丙' },
      }),
    }
    expect(normalizePocketChatMessage(msg)?.text).toBe('赠送 1 × 「星愿」🎁')
  })

  it('closeLive 归一为下播系统消息（宿主关播，不进气泡层）', () => {
    const msg = { type: 'custom', custom: JSON.stringify({ messageType: 'CLOSELIVE' }) }
    expect(normalizePocketChatMessage(msg)).toEqual({ kind: 'system', text: '直播已结束', nick: '', userId: '', liveEnd: true })
  })

  it('informPullStream 归一为换流信号（宿主拉详情重建，不进气泡层）', () => {
    const msg = { type: 'custom', custom: JSON.stringify({ messageType: 'INFORM_PULL_STREAM', pullStream: 'rtmp://x' }) }
    expect(normalizePocketChatMessage(msg)).toEqual({ kind: 'system', text: '', nick: '', userId: '', liveRestream: true })
  })

  it('连麦/PK 其余消息静默丢弃（官方交 cohost 模块，不进消息流）', () => {
    for (const messageType of ['MICROPHONE_CONNECTION_AGREE_V2', 'MULTI_MIC_PK_START', 'MULTI_MIC_PK_SCORE', 'SETTLEMENT_HOST_EXIT']) {
      const msg = { type: 'custom', custom: JSON.stringify({ messageType, text: 'x' }) }
      expect(normalizePocketChatMessage(msg), messageType).toBeNull()
    }
  })

  it('disableSpeak 归一为禁言系统消息（宿主门控后提示 + 重取详情）', () => {
    const msg = { type: 'custom', custom: JSON.stringify({ messageType: 'DISABLE_SPEAK', text: 'x' }) }
    // opType/operatorType 缺失：保守按禁言 + 成员操作（报文未实测，保功能优先）
    expect(normalizePocketChatMessage(msg)).toEqual({
      kind: 'system',
      text: '你已被禁言',
      nick: '',
      userId: '',
      disableSpeak: { op: 1, operatorType: 1, operatorId: '', targetId: '' },
    })
  })

  it('disableSpeak opType=2 归一为拉黑（宿主关播，不重取详情）', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'DISABLE_SPEAK',
        opType: 2,
        operatorType: '2',
        operatorId: 167706829,
      }),
    }
    expect(normalizePocketChatMessage(msg)?.disableSpeak).toEqual({ op: 2, operatorType: 2, operatorId: '167706829', targetId: '' })
    expect(normalizePocketChatMessage(msg)?.text).toBe('你已被拉黑')
  })

  it('disableSpeak opType=3 归一为踢出（官方消息版唯一动作：targetId==本人时关播）', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({ messageType: 'DISABLE_SPEAK', opType: 3, targetId: 12345 }),
    }
    expect(normalizePocketChatMessage(msg)?.disableSpeak).toEqual({ op: 3, operatorType: 1, operatorId: '', targetId: '12345' })
    expect(normalizePocketChatMessage(msg)?.text).toBe('你已经被踢出直播间')
  })

  it('liveUpdate 无榜单无实时字段时丢弃', () => {
    const msg = { type: 'custom', custom: JSON.stringify({ messageType: 'LIVEUPDATE', text: 'x' }) }
    expect(normalizePocketChatMessage(msg)).toBeNull()
  })

  it('liveUpdate 榜单归一为 rank 消息（不进气泡，路由榜单面板）', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'LIVEUPDATE',
        liveUpdateInfo: {
          liveId: 995010563687649280,
          online: 159,
          allMoney: 12034,
          topList: [
            { user: { userId: 167706829, userName: '许愿大', avatar: 'https://img.example/a.jpg' } },
            { user: { userId: 42, userName: '路人甲' } },
            // 榜单实测报文（2026-10-14）：头像字段为 userAvatar 且为相对路径
            { user: { userId: 859171, userName: '阿琂是谁🍥', userAvatar: '/avatar/2026/0601/859171.jpg', level: 16 } },
            // level 在 user 里、money 在条目顶层；vip/badgeList 等冗余字段忽略
            { user: { userId: 8050966600, userName: '嘉木相思·木子', userAvatar: '/avatar/2026/0725/8050966600.jpg', level: 13, vip: true, badgeList: ['/mediasource/a.png'], nameplateList: [] }, money: 20 },
          ],
        },
      }),
    }
    const result = normalizePocketChatMessage(msg)
    expect(result?.kind).toBe('rank')
    expect(result?.liveOnline).toBe(159)
    expect(result?.liveAllMoney).toBe(12034)
    expect(result?.rankUsers).toEqual([
      { userId: '167706829', userName: '许愿大', avatar: 'https://img.example/a.jpg' },
      { userId: '42', userName: '路人甲', avatar: '' },
      { userId: '859171', userName: '阿琂是谁🍥', avatar: '/avatar/2026/0601/859171.jpg', level: 16 },
      { userId: '8050966600', userName: '嘉木相思·木子', avatar: '/avatar/2026/0725/8050966600.jpg', level: 13, money: 20 },
    ])
  })

  it('liveUpdate 只有实时字段（无榜单）时也下发：在线人数与礼物流水独立于榜单变化', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({ messageType: 'LIVEUPDATE', liveUpdateInfo: { liveId: 1, online: 165, topList: [] } }),
    }
    const result = normalizePocketChatMessage(msg)
    expect(result?.kind).toBe('rank')
    expect(result?.liveOnline).toBe(165)
    expect(result?.liveAllMoney).toBeUndefined()
    expect(result?.rankUsers).toEqual([])
  })

  it('microphoneConnectionScore 归一为 cohost 消息，按贡献值降序并解析全部成员字段', () => {
    const msg = {
      type: 'text',
      custom: JSON.stringify({
        messageType: 'MICROPHONE_CONNECTION_SCORE',
        module: 'LIVE',
        sourceId: '1343707191875276800',
        multiMicUserInfoList: [
          {
            avatar: 'https://img.example/tan.png',
            nickname: '谭思慧',
            userId: 89653513,
            liveId: '1343707191875276800',
            scoreSwitch: 1,
            score: 53235,
            multiMicId: '7211',
          },
          {
            avatar: '',
            nickname: '曾昕妍',
            userId: 161808452,
            liveId: '1343707191875277000',
            scoreSwitch: 0,
            score: 160683,
            multiMicId: '7211',
          },
          {
            avatar: '',
            nickname: '康楚翊',
            userId: 149356883,
            liveId: '1343707191875278000',
            scoreSwitch: 0,
            score: 63547,
            multiMicId: '7211',
          },
          { nickname: '', userId: '' },
        ],
      }),
    }
    expect(normalizePocketChatMessage(msg, '1343707191875276800')).toEqual({
      kind: 'cohost',
      text: '',
      nick: '',
      userId: '',
      cohostUsers: [
        {
          userId: '161808452',
          userName: '曾昕妍',
          avatar: '',
          score: 160683,
          scoreSwitch: 0,
          liveId: '1343707191875277000',
          multiMicId: '7211',
        },
        {
          userId: '149356883',
          userName: '康楚翊',
          avatar: '',
          score: 63547,
          scoreSwitch: 0,
          liveId: '1343707191875278000',
          multiMicId: '7211',
        },
        {
          userId: '89653513',
          userName: '谭思慧',
          avatar: 'https://img.example/tan.png',
          score: 53235,
          scoreSwitch: 1,
          liveId: '1343707191875276800',
          multiMicId: '7211',
        },
      ],
    })
  })

  it('microphoneConnectionScore 空成员列表仍下发（用于清空连麦榜）', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'MICROPHONE_CONNECTION_SCORE',
        sourceId: '100',
        multiMicUserInfoList: [],
      }),
    }
    expect(normalizePocketChatMessage(msg, '100')).toEqual({
      kind: 'cohost',
      text: '',
      nick: '',
      userId: '',
      cohostUsers: [],
    })
  })

  it('microphoneConnectionScore 的 sourceId 不匹配当前 liveId 时丢弃', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'MICROPHONE_CONNECTION_SCORE',
        sourceId: '100',
        multiMicUserInfoList: [{ userId: '1', nickname: '甲', score: 1 }],
      }),
    }
    expect(normalizePocketChatMessage(msg, '200')).toBeNull()
  })

  it('liveUpdate 实时字段为数字字符串时也能解析', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({ messageType: 'LIVEUPDATE', liveUpdateInfo: { online: '238', allMoney: '0' } }),
    }
    const result = normalizePocketChatMessage(msg)
    expect(result?.liveOnline).toBe(238)
    expect(result?.liveAllMoney).toBe(0)
  })

  it('弹幕扩展带 level 时透传等级，无 level 不携带字段', () => {
    const withLevel = makeTextMessage({ custom: JSON.stringify({ messageType: 'BARRAGE_NORMAL', text: '冲', user: { nickName: '甲', level: 25 } }) })
    const levelResult = normalizePocketChatMessage(withLevel)
    expect(levelResult?.level).toBe(25)

    const withoutLevel = makeTextMessage({ custom: JSON.stringify({ messageType: 'BARRAGE_NORMAL', text: '冲', user: { nickName: '乙' } }) })
    const noLevelResult = normalizePocketChatMessage(withoutLevel)
    expect(noLevelResult?.level).toBeUndefined()
  })

  it('带进场装扮的普通弹幕仍展示聊天正文，文本帧与自定义帧都适用', () => {
    const ext = {
      messageType: 'BARRAGE_NORMAL',
      sourceId: '123',
      liveIntoPromptDescribe: '进入了房间',
      user: { userId: '42', nickName: '小河' },
    }
    const raw = [
      { type: 'text', attach: '晚安', text: '晚安', custom: JSON.stringify(ext) },
      { type: 'custom', attach: JSON.stringify({ ...ext, text: '晚安' }) },
    ]
    for (const msg of raw) {
      expect(normalizePocketChatMessage(msg, '123')).toMatchObject({
        kind: 'barrage',
        text: '晚安',
        nick: '小河',
        userId: '42',
      })
    }
  })

  it('成员和付费弹幕的正文不被进场描述覆盖', () => {
    for (const messageType of ['BARRAGE_MEMBER', 'BARRAGE_PAY', 'BARRAGE_SUPERMAN']) {
      const custom = JSON.stringify({ messageType, liveIntoPromptDescribe: '来了', text: '好听' })
      expect(normalizePocketChatMessage({ type: 'custom', custom })).toMatchObject({ kind: 'barrage', text: '好听' })
    }
  })

  it('成员/星WOO 弹幕只有 giftInfo.attachData.text 时仍显示正文', () => {
    for (const messageType of ['BARRAGE_MEMBER', 'BARRAGE_STARTWO']) {
      const attach = JSON.stringify({ messageType, sourceId: '123', giftInfo: { attachData: { text: '成员弹幕' } } })
      expect(normalizePocketChatMessage({ type: 'custom', attach }, '123')).toMatchObject({ kind: 'barrage', text: '成员弹幕' })
    }
    const memberText = JSON.stringify({ messageType: 'BARRAGE_MEMBER', text: '顶层正文' })
    expect(normalizePocketChatMessage({ type: 'custom', custom: memberText })).toMatchObject({ kind: 'barrage', text: '顶层正文' })
  })

  it('custom 帧正文只在 attach 或 content 时仍能取到', () => {
    const custom = JSON.stringify({ messageType: 'BARRAGE_NORMAL', sourceId: '123', liveIntoPromptDescribe: '进入了房间' })
    expect(normalizePocketChatMessage({ type: 'custom', attach: '晚安', custom }, '123')).toMatchObject({ kind: 'barrage', text: '晚安' })
    const content = JSON.stringify({ messageType: 'BARRAGE_NORMAL', sourceId: '123', content: '早安' })
    expect(normalizePocketChatMessage({ type: 'custom', custom: content }, '123')).toMatchObject({ kind: 'barrage', text: '早安' })
    const noType = JSON.stringify({ sourceId: '123', liveIntoPromptDescribe: '进入了房间' })
    expect(normalizePocketChatMessage({ type: 'custom', attach: '午安', custom: noType }, '123')).toMatchObject({ kind: 'barrage', text: '午安' })
  })

  it.each(['EVENT_VIP_ENTER', 'EVENT_NOHEAD_ENTER', 'EVENT_HAVEHEAD_ENTER'])('%s 有特效 ID 时没有文案显示默认进场提示，有专属文案则保留', (messageType) => {
    const base = { messageType, sourceId: '123', liveIntoPromptId: 'effect-1', user: { userName: '小河', userId: '42' } }
    const msg = { type: 'custom', attach: JSON.stringify(base) }
    expect(normalizePocketChatMessage(msg, '123')).toMatchObject({
      kind: 'system',
      nick: '小河',
      text: '进入了房间',
    })
    expect(normalizePocketChatMessage(msg, '456')).toBeNull()
    const attach = JSON.stringify({ ...base, liveIntoPromptDescribe: '总督降临' })
    expect(normalizePocketChatMessage({ type: 'custom', attach })).toMatchObject({ kind: 'system', text: '总督降临' })
  })

  it.each(['EVENT_VIP_ENTER', 'EVENT_NOHEAD_ENTER', 'EVENT_HAVEHEAD_ENTER'])('%s 既无文案也无特效 ID 时仍展示默认进场提示', (messageType) => {
    const custom = JSON.stringify({ messageType, sourceId: '123', user: { userName: '小河', userId: '42' } })
    expect(normalizePocketChatMessage({ type: 'custom', custom }, '123')).toMatchObject({
      kind: 'system',
      nick: '小河',
      userId: '42',
      text: '进入了房间',
    })
  })

  it('礼物和分享消息不会被发送者的进场描述替换', () => {
    const gift = { messageType: 'PRESENT_NORMAL', liveIntoPromptDescribe: '进入了房间', giftInfo: { giftName: '星星', giftNum: 2 } }
    expect(normalizePocketChatMessage({ type: 'custom', attach: JSON.stringify(gift) })).toMatchObject({
      kind: 'gift',
      text: '赠送 2 × 「星星」🎁',
    })
    const custom = JSON.stringify({ messageType: 'SHARE_LIVE', liveIntoPromptDescribe: '来了', text: '分享了直播' })
    expect(normalizePocketChatMessage({ type: 'custom', custom })?.text).toBe('分享了直播')
  })

  it('未声明类型的聊天有正文时优先显示正文', () => {
    const custom = JSON.stringify({ text: '1', liveIntoPromptDescribe: '进入了房间' })
    expect(normalizePocketChatMessage({ type: 'custom', custom })).toMatchObject({ kind: 'barrage', text: '1' })
  })

  it('付费弹幕只在礼物附言里有正文时仍显示附言，普通文本也不被附带的礼物字段覆盖', () => {
    const giftInfo = { giftName: '星星', attachData: { text: '晚安' } }
    const attach = JSON.stringify({ messageType: 'BARRAGE_PAY', giftInfo, liveIntoPromptDescribe: '1' })
    expect(normalizePocketChatMessage({ type: 'custom', attach })).toMatchObject({ kind: 'barrage', text: '晚安' })
    const custom = JSON.stringify({ messageType: 'TEXT', giftInfo: {}, liveIntoPromptDescribe: '1' })
    expect(normalizePocketChatMessage({ type: 'text', custom, text: '早安' })).toMatchObject({ kind: 'barrage', text: '早安' })
  })

  it('进场消息归一为系统消息：昵称进 nick 字段作作者前缀，正文只留动作', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        liveIntoPromptDescribe: '进入了房间',
        user: { userId: '711741', userName: '许愿大' },
      }),
    }
    expect(normalizePocketChatMessage(msg)).toEqual({
      kind: 'system',
      text: '进入了房间',
      nick: '许愿大',
      userId: '711741',
      entry: {},
    })
  })

  it('富文本通知（BARRAGE_NOTIFY_2023）：剥离 HTML 标签转为系统消息，nick 置空避免重复', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'BARRAGE_NOTIFY_2023',
        time: 10,
        text: '<div><span style="color:ffffff; vertical-align:middle;">欢迎</span><span style="color:3b059a;">香香仔⚈₃⚈</span><span style="color:ffffff;">&nbsp;进入直播间</span></div>',
        user: { userId: 819386, nickName: '香香仔⚈₃⚈', avatar: '/avatar/2026/1118/819386.jpg' },
      }),
    }
    expect(normalizePocketChatMessage(msg)).toEqual({
      kind: 'system',
      text: '欢迎香香仔⚈₃⚈ 进入直播间',
      nick: '',
      userId: '819386',
      avatar: '/avatar/2026/1118/819386.jpg',
    })
  })

  it('富文本通知剥离标签后为空文本时静默丢弃', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'BARRAGE_NOTIFY_2023',
        text: '<div><span>&nbsp;</span></div>',
      }),
    }
    expect(normalizePocketChatMessage(msg)).toBeNull()
  })

  it('未知类型带正文时以系统消息兜底：昵称进 nick 字段', () => {
    const msg = {
      type: 'custom',
      custom: JSON.stringify({ messageType: 'SHARE_LIVE', text: '分享了直播', user: { userName: '路人乙' } }),
    }
    const result = normalizePocketChatMessage(msg)
    expect(result?.kind).toBe('system')
    expect(result?.text).toBe('分享了直播')
    expect(result?.nick).toBe('路人乙')
  })

  it('liveId 过滤：扩展 sourceId 与当前直播不符的串扰消息丢弃', () => {
    const msg = makeTextMessage()
    expect(normalizePocketChatMessage(msg, '995010563687649280')).not.toBeNull()
    expect(normalizePocketChatMessage(msg, '12345')).toBeNull()
  })

  it('弹幕优先按 sourceId 归属，liveId 仅在缺少 sourceId 时兜底', () => {
    const liveId = '1338579072986189824'
    const raw = makeTextMessage({
      custom: '{"messageType":"BARRAGE_NORMAL","sourceId":1338579072986189824,"liveId":0}',
    })
    expect(normalizePocketChatMessage(raw, liveId)?.text).toBe('今天也要加油鸭')
    const plain = makeTextMessage({ custom: JSON.stringify({ messageType: 'TEXT', sourceId: liveId, liveId: '0' }) })
    expect(normalizePocketChatMessage(plain, liveId)?.kind).toBe('barrage')
    const other = makeTextMessage({
      custom: JSON.stringify({ messageType: 'BARRAGE_MEMBER', sourceId: '42', liveId }),
    })
    expect(normalizePocketChatMessage(other, liveId)).toBeNull()
    const fallback = makeTextMessage({ custom: JSON.stringify({ messageType: 'BARRAGE_NORMAL', liveId }) })
    expect(normalizePocketChatMessage(fallback, liveId)?.kind).toBe('barrage')
    expect(normalizePocketChatMessage(fallback, '42')).toBeNull()
  })

  it('控制消息有任一场次字段不符仍拦截', () => {
    for (const messageType of ['CLOSELIVE', 'DISABLE_SPEAK', 'LIVE_ANNOUNCE', 'INFORM_PULL_STREAM']) {
      const custom = JSON.stringify({ messageType, sourceId: '1', liveId: '2', text: '通知' })
      expect(normalizePocketChatMessage({ type: 'text', custom }, '1')).toBeNull()
    }
  })

  it('文本帧的属性 3 是正文，即使是 JSON 也不参与场次、指令和正文解析', () => {
    const text = '{"liveId":"2","messageType":"CLOSELIVE","text":"示例"}'
    const msg = { type: 'text', attach: text, text, custom: '{"sourceId":"1"}' }
    expect(normalizePocketChatMessage(msg, '1')).toMatchObject({ kind: 'barrage', text })
  })

  it('自定义弹幕只有数值正文时也能显示', () => {
    const msg = { type: 'custom', attach: '{"messageType":"BARRAGE_PAY","giftInfo":{"attachData":{"text":666}}}' }
    expect(normalizePocketChatMessage(msg)).toMatchObject({ kind: 'barrage', text: '666' })
  })

  it('扩展无 sourceId 时不做过滤（部分系统消息不带）', () => {
    const msg = {
      type: 'text',
      text: 'hi',
      custom: JSON.stringify({ messageType: 'BARRAGE_NORMAL' }),
    }
    expect(normalizePocketChatMessage(msg, '12345')).not.toBeNull()
  })

  it('无文本且非礼物的未知类型返回 null', () => {
    expect(normalizePocketChatMessage({ type: 'custom', custom: JSON.stringify({ messageType: 'SOMETHING_ELSE' }) })).toBeNull()
  })

  it('非对象输入返回 null', () => {
    expect(normalizePocketChatMessage(null as unknown as Record<string, unknown>)).toBeNull()
  })
})

describe('pocket-chat-message 兜底字段', () => {
  it('扩展缺 user 时回退 SDK 的 fromNick', () => {
    const msg = { type: 'text', text: '好耶', fromNick: '路人丁' }
    const result: PocketChatMessage | null = normalizePocketChatMessage(msg)
    expect(result?.nick).toBe('路人丁')
  })

  it('扩展 text 缺失时回退 msg.text', () => {
    const msg = { type: 'text', text: '兜底文本', custom: JSON.stringify({ messageType: 'BARRAGE_NORMAL' }) }
    expect(normalizePocketChatMessage(msg)?.text).toBe('兜底文本')
  })
})

describe('pocket-chat-message 消息 ID', () => {
  it('归一结果带上云信消息 ID（认领自发回推要用）', () => {
    const msg = makeTextMessage({ uuid: 'msg-1' })
    expect(normalizePocketChatMessage(msg)?.uuid).toBe('msg-1')
  })

  it('报文缺 ID 时不写空串，保持字段缺省', () => {
    expect(normalizePocketChatMessage(makeTextMessage())?.uuid).toBeUndefined()
  })
})

describe('pocket-chat-message.isSelfEcho', () => {
  const claim = { uuid: 'sent-1', userId: '711741', text: '666' }

  it('消息 ID 相同即认领，正文被服务端改写也认', () => {
    expect(isSelfEcho({ uuid: 'sent-1', userId: '711741', text: '666 ' }, claim)).toBe(true)
  })

  it('消息 ID 对不上时，他人发的同文消息不认领（关键：不能吞别人的弹幕）', () => {
    expect(isSelfEcho({ uuid: 'other-9', userId: '999', text: '666' }, claim)).toBe(false)
  })

  it('双方都没有 ID 时，按 userId + 正文认领自己的回推', () => {
    expect(isSelfEcho({ userId: '711741', text: '666' }, claim)).toBe(true)
  })

  it('正文相同但 userId 不同：不认领', () => {
    expect(isSelfEcho({ userId: '999', text: '666' }, claim)).toBe(false)
  })

  it('正文相同但回推缺 userId：不认领（宁可重复，也不误吞）', () => {
    expect(isSelfEcho({ text: '666' }, claim)).toBe(false)
  })

  it('正文不同且 ID 不同：不认领', () => {
    expect(isSelfEcho({ uuid: 'other-9', userId: '711741', text: '777' }, claim)).toBe(false)
  })

  it('本端拿不到 userId 时，只靠 ID 认领', () => {
    const noId = { uuid: 'sent-1', userId: '', text: '666' }
    expect(isSelfEcho({ uuid: 'sent-1', userId: '', text: '666' }, noId)).toBe(true)
    expect(isSelfEcho({ uuid: 'other-9', userId: '', text: '666' }, noId)).toBe(false)
  })
})

describe('pocket-chat-message 发送者装饰', () => {
  /** 抓包富样本（docs/plan/live-chat-capture-analysis.md 附录 C①）字段子集 */
  function makeDecoratedBarrage(overrides: Record<string, unknown> = {}) {
    return {
      type: 'custom',
      uuid: 'deco-1',
      custom: JSON.stringify({
        messageType: 'BARRAGE_NORMAL',
        sourceId: '1343662885311418368',
        text: '那慢慢磨合吧',
        inTop: false,
        liveRank: -1,
        specialBadge: ['/backstage/2026/0810/bqe95vkspp5qr9qbncr5334.png'],
        monthCardBadge: { levelColor: '7A6AE4', textColor: 'ffffff', img: '/backstage/2024/0918/dk6qqwacr4s09hqxyh4ag7l.png', level: 23, setText: '沈馨' },
        nameplateList: [
          {
            categoryId: 2,
            img: '/backstage/2026/0804/1318ehj6kr318wzbcqarb3u.png',
            level: 23,
            levelColor: '7A6AE4',
            levelImg: '/backstage/2026/0724/0pln9uha39pcz6rwbd56gjt.png',
            setText: '沈馨',
            starId: 161808466,
            textColor: 'ffffff',
          },
          { categoryId: 1, img: '/backstage/2026/0818/d7gb1mv8nmnrf8rab6i608g.png', level: 0, levelColor: '', levelImg: '', setText: '沈馨', starId: 161808466, textColor: '' },
        ],
        user: {
          avatar: '/avatar/2026/1109/146931741xlw21er57trt0mzsscs7qn7i.jpg',
          badge: ['/mediasource/badge/small/cxjj_20171213_s.png', '/mediasource/badge/small/jy_1_s.png'],
          level: 12,
          nickName: '爱馨口粮⭐️',
          pfUrl: '/backstage/2023/1227/khiyq0192xy9nrbmbe4e8y9.png',
          roleId: 1,
          seineBadge: ['/mediasource/badge/small/cxjj_20171213_s.png', '/mediasource/badge/small/jy_1_s.png', '/mediasource/badge/small/shz_1_s.png'],
          teamLogo: '',
          userId: '146931741',
          vip: true,
        },
        ...overrides,
      }),
    }
  }

  it('富样本弹幕：通用/专属徽章、粉丝牌、名牌、头像框、VIP 全部提取', () => {
    const result = normalizePocketChatMessage(makeDecoratedBarrage(), '1343662885311418368')
    expect(result?.kind).toBe('barrage')
    expect(result?.level).toBe(12)
    expect(result?.decorations).toEqual({
      badges: ['/mediasource/badge/small/cxjj_20171213_s.png', '/mediasource/badge/small/jy_1_s.png'],
      seineBadges: ['/mediasource/badge/small/cxjj_20171213_s.png', '/mediasource/badge/small/jy_1_s.png', '/mediasource/badge/small/shz_1_s.png'],
      specialBadges: ['/backstage/2026/0810/bqe95vkspp5qr9qbncr5334.png'],
      fanBadge: { text: '沈馨', level: 23, img: '/backstage/2024/0918/dk6qqwacr4s09hqxyh4ag7l.png', levelColor: '7A6AE4', textColor: 'ffffff' },
      nameplates: [
        { starId: '161808466', text: '沈馨', level: 23, img: '/backstage/2026/0804/1318ehj6kr318wzbcqarb3u.png', categoryId: 2, levelImg: '/backstage/2026/0724/0pln9uha39pcz6rwbd56gjt.png', levelColor: '7A6AE4', textColor: 'ffffff' },
        { starId: '161808466', text: '沈馨', level: 0, img: '/backstage/2026/0818/d7gb1mv8nmnrf8rab6i608g.png', categoryId: 1 },
      ],
      avatarFrame: '/backstage/2023/1227/khiyq0192xy9nrbmbe4e8y9.png',
      vip: true,
    })
  })

  it('榜单身份：inTop=true 与 liveRank>0 才携带，false/-1 不携带', () => {
    const plain = normalizePocketChatMessage(makeDecoratedBarrage({ inTop: false, liveRank: -1 }))
    expect(plain?.decorations?.inTop).toBeUndefined()
    expect(plain?.decorations?.liveRank).toBeUndefined()

    const ranked = normalizePocketChatMessage(makeDecoratedBarrage({ inTop: true, liveRank: 1 }))
    expect(ranked?.decorations?.inTop).toBe(true)
    expect(ranked?.decorations?.liveRank).toBe(1)
  })

  it('无任何装饰的消息不携带 decorations 字段（保持旧输出形状）', () => {
    const result = normalizePocketChatMessage(makeTextMessage())
    expect(result).toEqual({ kind: 'barrage', text: '今天也要加油鸭', nick: '小河', userId: '711741' })
    expect(result?.decorations).toBeUndefined()
  })

  it('类型宽松：等级字符串、starId 字符串/数字都归一；空粉丝牌/空名牌被丢弃', () => {
    const raw = makeDecoratedBarrage({
      monthCardBadge: {},
      specialBadge: [],
      nameplateList: [
        { starId: '161808466', img: '/backstage/2026/0827/163n3tgu64rdqgut080pf27.png', level: '0', categoryId: '1', setText: '沈馨' },
        {},
      ],
      user: { userId: '7', nickName: '甲', level: '9', badge: [], seineBadge: [], pfUrl: '' },
    })
    const result = normalizePocketChatMessage(raw)
    expect(result?.level).toBe(9)
    expect(result?.decorations).toEqual({
      badges: [],
      seineBadges: [],
      specialBadges: [],
      nameplates: [{ starId: '161808466', text: '沈馨', level: 0, img: '/backstage/2026/0827/163n3tgu64rdqgut080pf27.png', categoryId: 1 }],
    })
  })

  it('礼物与进场消息同样携带发送者装饰', () => {
    const gift = normalizePocketChatMessage({
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'PRESENT_NORMAL',
        giftInfo: { giftName: '共暖冬日', giftNum: 1 },
        user: { userId: '1', nickName: '甲', vip: true, badge: ['/mediasource/badge/small/jy_1_s.png'] },
        monthCardBadge: { img: '/x.png', level: 3, setText: '主播', levelColor: '7A6AE4', textColor: 'ffffff' },
      }),
    })
    expect(gift?.kind).toBe('gift')
    expect(gift?.decorations?.vip).toBe(true)
    expect(gift?.decorations?.fanBadge?.level).toBe(3)
    expect(gift?.decorations?.badges).toEqual(['/mediasource/badge/small/jy_1_s.png'])

    const enter = normalizePocketChatMessage({
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'EVENT_VIP_ENTER',
        sourceId: '1',
        user: { userId: '2', nickName: '乙', vip: true, pfUrl: '/frame.png', level: '7' },
        liveIntoPromptDescribe: '进入了房间',
      }),
    })
    expect(enter?.kind).toBe('system')
    expect(enter?.text).toBe('进入了房间')
    expect(enter?.level).toBe(7)
    expect(enter?.decorations).toMatchObject({ avatarFrame: '/frame.png', vip: true })
  })
})

describe('pocket-chat-message 气泡皮肤引用', () => {
  it('弹幕携带 liveBubbleId 与双端 zip URL 时进入 decorations.bubble', () => {
    const result = normalizePocketChatMessage({
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'BARRAGE_NORMAL',
        text: '来了',
        liveBubbleId: '338785331586000001',
        liveBubbleIosUrl: '/backstage/2026/0730/p759dia9xx9o86bp1zhmna8.zip',
        liveBubbleAndroidUrl: '/backstage/2021/1213/em83m40fnvfwm0iuxw6ljsf.zip',
        user: { userId: '1', nickName: '甲' },
      }),
    })
    expect(result?.decorations).toEqual({
      badges: [],
      seineBadges: [],
      specialBadges: [],
      nameplates: [],
      bubble: {
        id: '338785331586000001',
        iosUrl: '/backstage/2026/0730/p759dia9xx9o86bp1zhmna8.zip',
        androidUrl: '/backstage/2021/1213/em83m40fnvfwm0iuxw6ljsf.zip',
      },
    })
  })

  it('默认皮肤（id "0" 且无 URL）不携带 bubble；仅有 URL 无 id 仍携带（id 兜底 "0"）', () => {
    const base = { messageType: 'BARRAGE_NORMAL', text: '默认', user: { userId: '1', nickName: '甲' } }
    expect(normalizePocketChatMessage({ type: 'custom', custom: JSON.stringify({ ...base, liveBubbleId: '0' }) })?.decorations).toBeUndefined()

    const urlOnly = normalizePocketChatMessage({ type: 'custom', custom: JSON.stringify({ ...base, liveBubbleIosUrl: '/b.zip' }) })
    expect(urlOnly?.decorations?.bubble).toEqual({ id: '0', iosUrl: '/b.zip', androidUrl: '' })
  })
})

describe('pocket-chat-message 全屏礼物特效', () => {
  /** 抓包真实样本：PRESENT_FULLSCREEN_TWO「皇冠」（刘诗彤直播） */
  function makeFullscreenGift(overrides: Record<string, unknown> = {}) {
    return {
      type: 'custom',
      uuid: 'gift-1',
      custom: JSON.stringify({
        messageType: 'PRESENT_FULLSCREEN_TWO',
        sourceId: '1344104414496755712',
        giftInfo: {
          giftId: 266592614883344400,
          giftName: '皇冠',
          picPath: '/backstage/2023/0815/vgm7b56j7hcfa4wx7bzxm6p.png',
          switchTime: 0,
          click: false,
          special: true,
          giftNum: 1,
          zipPath: '/backstage/2023/1020/g7pccl8ymcmp5i6g194nf01.zip',
          sourceId: '1344104414496755712',
          acceptUser: { userId: 159711309, userAvatar: '/avatar/a.jpg', userName: 'SNH48-刘诗彤', starName: '刘诗彤' },
          resourceType: 3,
          playTime: 7,
          effectStartTime: 0,
          money: 5000,
          zipMd5: '13a3a8b6bdadfde8242fbc68fda5b711',
        },
        user: { userId: '112345', nickName: '再见幽兰' },
        ...overrides,
      }),
    }
  }

  it('全屏礼物：正文保持「赠送 N × 「礼物名」🎁」，并携带 giftEffect 全部字段', () => {
    const result = normalizePocketChatMessage(makeFullscreenGift(), '1344104414496755712')
    expect(result?.kind).toBe('gift')
    expect(result?.text).toBe('赠送 1 × 「皇冠」🎁')
    expect(result?.nick).toBe('再见幽兰')
    expect(result?.giftEffect).toEqual({
      giftName: '皇冠',
      num: 1,
      icon: '/backstage/2023/0815/vgm7b56j7hcfa4wx7bzxm6p.png',
      zipPath: '/backstage/2023/1020/g7pccl8ymcmp5i6g194nf01.zip',
      zipMd5: '13a3a8b6bdadfde8242fbc68fda5b711',
      playTime: 7,
      acceptName: '刘诗彤',
    })
  })

  it('普通礼物（无 zipPath）不携带 giftEffect', () => {
    const result = normalizePocketChatMessage({
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'PRESENT_NORMAL',
        giftInfo: { giftName: '荧光棒-NII', giftNum: 1, picPath: '/x.png', click: true, special: false, zipPath: '' },
        user: { userId: '1', nickName: '甲' },
      }),
    })
    expect(result?.kind).toBe('gift')
    expect(result?.text).toBe('赠送 1 × 「荧光棒-NII」🎁')
    expect(result?.giftEffect).toBeUndefined()
  })

  it('playTime 缺失/非法兜底 5；zipMd5 缺失不携带；acceptName 回退 userName；缺 picPath 为空串', () => {
    const result = normalizePocketChatMessage(makeFullscreenGift({
      giftInfo: {
        giftName: '大饼',
        giftNum: '1',
        zipPath: '/backstage/2023/1020/zio2d2xaurf2lwuzjkv6wbs.zip',
        acceptUser: { userName: 'SNH48-某成员' },
        playTime: 0,
      },
    }))
    expect(result?.giftEffect).toEqual({
      giftName: '大饼',
      num: 1,
      icon: '',
      zipPath: '/backstage/2023/1020/zio2d2xaurf2lwuzjkv6wbs.zip',
      playTime: 5,
      acceptName: 'SNH48-某成员',
    })
  })
})

describe('pocket-chat-message 进场特效与着色横幅', () => {
  it('进场事件提取 liveIntoPrompt* 特效包与文字着色；空特效资源仍标记 entry={}；普通弹幕不挂 entry', () => {
    const rich = normalizePocketChatMessage({
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'EVENT_VIP_ENTER',
        liveIntoPromptId: '1308429631977492480',
        liveIntoPromptIosUrl: '/backstage/2026/0923/5zx8dvk46953q90p6nb97ca.zip',
        liveIntoPromptAndroidUrl: '/backstage/2026/0923/p1yoenvi24cbuz3eq2nbi3y.zip',
        liveIntoPromptDescribe: '来了',
        liveIntoPromptNameTextColor: '#FFE3AC',
        liveIntoPromptDescribeTextColor: '#FFE3AC',
        user: { userId: '100', nickName: '爱馨口粮', avatar: '/avatar/a.jpg', level: '12', vip: true },
      }),
    })
    expect(rich?.kind).toBe('system')
    expect(rich?.text).toBe('来了')
    expect(rich?.avatar).toBe('/avatar/a.jpg')
    expect(rich?.entry).toEqual({
      id: '1308429631977492480',
      iosUrl: '/backstage/2026/0923/5zx8dvk46953q90p6nb97ca.zip',
      androidUrl: '/backstage/2026/0923/p1yoenvi24cbuz3eq2nbi3y.zip',
      nameColor: '#FFE3AC',
      describeColor: '#FFE3AC',
    })

    const plain = normalizePocketChatMessage({
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'EVENT_VIP_ENTER',
        user: { userId: '101', nickName: '路人', vip: true },
      }),
    })
    expect(plain?.text).toBe('进入了房间')
    expect(plain?.entry).toEqual({})

    const barrageWithPrompt = normalizePocketChatMessage({
      type: 'custom',
      custom: JSON.stringify({
        messageType: 'BARRAGE_NORMAL',
        text: '晚上好',
        liveIntoPromptId: '670674533628006400',
        liveIntoPromptIosUrl: '/backstage/2026/0819/m78x24cgt69f48bih1lqbg1.zip',
        liveIntoPromptNameTextColor: '#ffffff',
        user: { userId: '102', nickName: '甲' },
      }),
    })
    expect(barrageWithPrompt?.kind).toBe('barrage')
    expect(barrageWithPrompt?.entry).toBeUndefined()
  })
})
