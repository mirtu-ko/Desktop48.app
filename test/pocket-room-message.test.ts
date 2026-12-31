import type { PocketRoomQChatMessage } from '@preload/ipc-contract'
import { describe, expect, it } from 'vitest'
/**
 * 房间频道消息归一化（CustomMessageV2 → PocketRoomMessageView）：msgType 分支、extInfo 解析与兜底；
 * 左列预览（lastMsgList.msgContent）与消息流共用同一套类型分发；
 * QChat 推送改写成 HTTP 链路原始形状后复用同一套归一。
 */

import { canDeleteRoomMessage, canReplyRoomMessage, isPlaceholderText, liveShareTitle, normalizePocketRoomMessage, normalizePocketRoomPreview, normalizePocketRoomQChatMessage, POCKET_ROOM_COPY_LABELS, pocketRoomCopyTargets, resolvePocketRoomQuoteTone, webShareTitle } from '../src/renderer/src/utils/pocket-room-message'

/** 构造一条房间消息：bodys 可传对象（自动 JSON 化），extInfo 随 user 一并拼成 JSON 串 */
function roomMessage(msgType: string, options: {
  bodys?: unknown
  user?: Record<string, unknown>
  msgIdClient?: string
  msgTime?: number
  extUser?: Record<string, unknown>
  bubbleId?: string
} = {}) {
  return {
    msgIdServer: '100',
    msgIdClient: options.msgIdClient ?? 'c-1',
    msgType,
    msgTime: options.msgTime ?? 1728000000000,
    bodys: typeof options.bodys === 'string' ? options.bodys : JSON.stringify(options.bodys ?? {}),
    extInfo: JSON.stringify({
      user: options.extUser ?? { userId: 42, nickName: '粉丝甲', avatar: '/a.jpg', level: 12 },
      ...(options.bubbleId !== undefined ? { bubbleId: options.bubbleId } : {}),
    }),
  }
}

describe('pocket-room-message / 文本与多媒体', () => {
  it('text 类型 bodys 为纯文本时直接作正文', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '大家晚安' }))!
    expect(view.kind).toBe('text')
    expect(view.text).toBe('大家晚安')
    expect(view.nick).toBe('粉丝甲')
    expect(view.userId).toBe('42')
    expect(view.level).toBe(12)
    expect(view.isMember).toBe(false)
  })

  it('text 类型 bodys 为 JSON 时取 text 字段', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: { text: 'JSON 正文' } }))!
    expect(view.text).toBe('JSON 正文')
  })

  it('text 正文只含内嵌对象占位符（U+FFFC）时剔空并兜底 [未识别的表情]，不渲染空气泡', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '\uFFFC' }))!
    expect(view.kind).toBe('text')
    expect(view.text).toBe('[未识别的表情]')
    expect(isPlaceholderText(view.text)).toBe(true)
    expect(pocketRoomCopyTargets(view)).toEqual([])
  })

  it('text 正文夹杂内嵌对象占位符：只剔除占位符，保留其余文字', () => {
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '看这个\uFFFC' }))!.text).toBe('看这个')
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: { text: '\uFFFC好的' } }))!.text).toBe('好的')
  })

  it('image/expressimage/audio/video 占位文案', () => {
    expect(normalizePocketRoomMessage(roomMessage('IMAGE'))!.text).toBe('[图片消息]')
    expect(normalizePocketRoomMessage(roomMessage('IMAGE'))!.kind).toBe('image')
    expect(normalizePocketRoomMessage(roomMessage('EXPRESSIMAGE'))!.kind).toBe('image')
    expect(normalizePocketRoomMessage(roomMessage('AUDIO'))!.text).toBe('[语音消息]')
    expect(normalizePocketRoomMessage(roomMessage('VIDEO'))!.kind).toBe('video')
  })

  it('image 提取 bodys.url：相对路径补 source.48.cn，完整 URL 原样', () => {
    const relative = normalizePocketRoomMessage(roomMessage('IMAGE', {
      bodys: { url: '/mediasource/image/2026/1014/abc.jpg' },
    }))!
    expect(relative.imageUrl).toBe('https://source.48.cn/mediasource/image/2026/1014/abc.jpg')

    const absolute = normalizePocketRoomMessage(roomMessage('IMAGE', {
      bodys: { url: 'https://source.48.cn/mediasource/x.jpg' },
    }))!
    expect(absolute.imageUrl).toBe('https://source.48.cn/mediasource/x.jpg')
  })

  it('image 提取宽高（字段宽容匹配）供 aspect-ratio 占位；缺省 0', () => {
    const sized = normalizePocketRoomMessage(roomMessage('IMAGE', {
      bodys: { url: '/a.jpg', imgWidth: 800, imgHeight: 600 },
    }))!
    expect(sized.imageWidth).toBe(800)
    expect(sized.imageHeight).toBe(600)

    const unsized = normalizePocketRoomMessage(roomMessage('IMAGE', { bodys: { url: '/b.jpg' } }))!
    expect(unsized.imageWidth).toBe(0)
    expect(unsized.imageHeight).toBe(0)
  })

  it('expressimage 从 expressImgInfo.emotionRemote 取图', () => {
    const view = normalizePocketRoomMessage(roomMessage('EXPRESSIMAGE', {
      bodys: { expressImgInfo: { emotionRemote: '/emotion/1.png' } },
    }))!
    expect(view.imageUrl).toBe('https://source.48.cn/emotion/1.png')
  })

  it('expressimage 宽高宽容匹配（expressImgInfo / bodys），缺省 0（相册小图过滤靠实测兜底）', () => {
    const inInfo = normalizePocketRoomMessage(roomMessage('EXPRESSIMAGE', {
      bodys: { expressImgInfo: { emotionRemote: '/emotion/1.png', w: 120, h: 120 } },
    }))!
    expect(inInfo.imageWidth).toBe(120)
    expect(inInfo.imageHeight).toBe(120)

    const inBody = normalizePocketRoomMessage(roomMessage('EXPRESSIMAGE', {
      bodys: { expressImgInfo: { emotionRemote: '/emotion/2.png' }, imgWidth: 200, imgHeight: 160 },
    }))!
    expect(inBody.imageWidth).toBe(200)
    expect(inBody.imageHeight).toBe(160)

    const unsized = normalizePocketRoomMessage(roomMessage('EXPRESSIMAGE', {
      bodys: { expressImgInfo: { emotionRemote: '/emotion/3.png' } },
    }))!
    expect(unsized.imageWidth).toBe(0)
    expect(unsized.imageHeight).toBe(0)
  })

  it('audio 提取 bodys.url：相对路径补 mp4.48.cn', () => {
    const view = normalizePocketRoomMessage(roomMessage('AUDIO', {
      bodys: { url: '/MediaSource/Voice/2026/1014/xyz.m4a' },
    }))!
    expect(view.audioUrl).toBe('https://mp4.48.cn/MediaSource/Voice/2026/1014/xyz.m4a')
    expect(view.imageUrl).toBe('')
    expect(view.videoUrl).toBe('')
  })

  it('video 提取 url 与封面', () => {
    const view = normalizePocketRoomMessage(roomMessage('VIDEO', {
      bodys: { url: '/MediaSource/Video/2026/1014/v.mp4', coverUrl: '/mediasource/cover/c.jpg' },
    }))!
    expect(view.videoUrl).toBe('https://mp4.48.cn/MediaSource/Video/2026/1014/v.mp4')
    expect(view.videoPoster).toBe('https://source.48.cn/mediasource/cover/c.jpg')
  })

  it('video 提取 w/h 尺寸（线上实测字段 w/h）供比例占位；缺省 0', () => {
    const sized = normalizePocketRoomMessage(roomMessage('VIDEO', {
      bodys: {
        url: 'https://kd48-nosdn.yunxinsvr.com/NDA5MzEwOA==/bmltYV8zMzE0ODc4MjY3OTk',
        md5: 'c42ba651085d602befd4704b8221ca08',
        ext: 'mp4',
        w: 1080,
        h: 1920,
        size: 18610086,
        dur: 19380,
      },
    }))!
    expect(sized.videoWidth).toBe(1080)
    expect(sized.videoHeight).toBe(1920)

    const unsized = normalizePocketRoomMessage(roomMessage('VIDEO', {
      bodys: { url: '/MediaSource/Video/b.mp4' },
    }))!
    expect(unsized.videoWidth).toBe(0)
    expect(unsized.videoHeight).toBe(0)
  })

  it('audioReply 从 replyInfo.voiceUrl 取语音', () => {
    const view = normalizePocketRoomMessage(roomMessage('AUDIO_REPLY', {
      bodys: { replyInfo: { replyName: '成员丁', replyText: '听听这个', voiceUrl: '/MediaSource/Voice/a.m4a' } },
    }))!
    expect(view.audioUrl).toBe('https://mp4.48.cn/MediaSource/Voice/a.m4a')
    expect(view.kind).toBe('reply')
  })

  it('flipCardAudio 从 answer JSON 取语音 url', () => {
    const view = normalizePocketRoomMessage(roomMessage('FLIPCARD_AUDIO', {
      bodys: { flipCardAudioInfo: { question: '点歌', answer: JSON.stringify({ url: '/MediaSource/Voice/f.m4a' }) } },
    }))!
    expect(view.audioUrl).toBe('https://mp4.48.cn/MediaSource/Voice/f.m4a')
  })

  it('非媒体类型媒体字段恒空', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '嗨' }))!
    expect(view.imageUrl).toBe('')
    expect(view.audioUrl).toBe('')
    expect(view.videoUrl).toBe('')
    expect(view.videoPoster).toBe('')
  })
})

describe('pocket-room-message / 回复与翻牌', () => {
  it('reply 正文取 replyInfo.text（回复自己的话），被引用内容进 quote', () => {
    const view = normalizePocketRoomMessage(roomMessage('REPLY', {
      bodys: { replyInfo: { replyName: '成员乙', replyText: '谢谢应援', replyMessageId: 'target-1', text: '不客气～' } },
    }))!
    expect(view.kind).toBe('reply')
    expect(view.text).toBe('不客气～')
    expect(view.quote).toEqual({ nick: '成员乙', text: '谢谢应援', isGift: false, messageId: 'target-1' })
  })

  it('giftReply 归 reply，quote 同样从 giftReplyInfo 取', () => {
    const view = normalizePocketRoomMessage(roomMessage('GIFTREPLY', {
      bodys: { giftReplyInfo: { replyName: '成员丙', replyText: '送你花花', text: '收到小心心' } },
    }))!
    expect(view.kind).toBe('reply')
    expect(view.text).toBe('收到小心心')
    // giftReplyInfo 即礼物回复：即使没有内嵌 giftInfo，也应取礼物色
    expect(view.quote).toMatchObject({ nick: '成员丙', text: '送你花花', isGift: true })
  })

  it('replyInfo.text 缺失时正文兜底占位，不再拿被引用内容充数', () => {
    const view = normalizePocketRoomMessage(roomMessage('REPLY', {
      bodys: { replyInfo: { replyName: '成员乙', replyText: '原消息' } },
    }))!
    expect(view.text).toBe('[回复消息]')
    expect(view.quote?.text).toBe('原消息')
  })

  it('audioReply 无文本时兜底语音回复占位；只有昵称的引用保留（内容未知）', () => {
    const view = normalizePocketRoomMessage(roomMessage('AUDIO_REPLY', {
      bodys: { replyInfo: { replyName: '成员丁' } },
    }))!
    expect(view.kind).toBe('reply')
    expect(view.text).toBe('[语音回复消息]')
    expect(view.quote).toEqual({ nick: '成员丁', text: '', isGift: false, messageId: '' })
  })

  it('被引用礼物消息：replyText 为空时 quote 用 giftInfo 生成摘要并标记 isGift', () => {
    const view = normalizePocketRoomMessage(roomMessage('GIFTREPLY', {
      bodys: { giftReplyInfo: {
        replyName: '成员丙',
        text: '谢谢姐姐',
        giftInfo: { giftName: '荧光棒', giftNum: 3 },
      } },
    }))!
    expect(view.text).toBe('谢谢姐姐')
    expect(view.quote).toEqual({ nick: '成员丙', text: '[礼物] 荧光棒 x3', isGift: true, messageId: '' })
  })

  it('被引用礼物：giftReplyInfo 带非空 replyText 且无 giftInfo 时仍标记 isGift', () => {
    const view = normalizePocketRoomMessage(roomMessage('GIFTREPLY', {
      bodys: { giftReplyInfo: {
        replyName: '存星星',
        replyText: '送给 贺宇晨 1个荧光棒-NIII',
        replyMessageId: '67cf02bb-72b5-4525-9859-d6413266abcb',
        text: '谢谢存星星小宝的荧光棒呀',
      } },
    }))!
    expect(view.quote).toEqual({
      nick: '存星星',
      text: '送给 贺宇晨 1个荧光棒-NIII',
      isGift: true,
      messageId: '67cf02bb-72b5-4525-9859-d6413266abcb',
    })
    // 原消息不在窗口内也能独立判定礼物色
    expect(resolvePocketRoomQuoteTone(view.quote!, null, 184483894)).toBe('gift')
  })

  it('replyInfo 全空 / 非回复消息：quote 为 null，不渲染空引用块', () => {
    expect(normalizePocketRoomMessage(roomMessage('REPLY', { bodys: { replyInfo: {} } }))!.quote).toBeNull()
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '嗨' }))!.quote).toBeNull()
    expect(normalizePocketRoomMessage(roomMessage('IMAGE'))!.quote).toBeNull()
  })

  it('flipCard 优先展示答案文本', () => {
    const view = normalizePocketRoomMessage(roomMessage('FLIPCARD', {
      bodys: { flipCardInfo: { answer: '今天也要加油' } },
    }))!
    expect(view.kind).toBe('flip')
    expect(view.text).toBe('今天也要加油')
    expect(view.quote).toBeNull()
  })

  it('flipCard 答案为对象时兜底占位', () => {
    const view = normalizePocketRoomMessage(roomMessage('FLIPCARD_VIDEO', {
      bodys: { flipCardVideoInfo: { answer: { nested: true } } },
    }))!
    expect(view.text).toBe('[翻牌回复]')
  })

  it('三类翻牌：被翻提问进引用块，昵称位固定「提问」', () => {
    const text = normalizePocketRoomMessage(roomMessage('FLIPCARD', {
      bodys: { flipCardInfo: { question: '今晚几点睡', answer: '不睡' } },
    }))!
    expect(text.text).toBe('不睡')
    expect(text.quote).toEqual({ nick: '提问', text: '今晚几点睡', isGift: false, messageId: '' })

    // 语音/视频翻牌：正文只剩占位（内容在语音条 / 视频里），提问就是唯一的文字上下文
    const audio = normalizePocketRoomMessage(roomMessage('FLIPCARD_AUDIO', {
      bodys: { flipCardAudioInfo: { question: '点歌', answer: JSON.stringify({ url: '/MediaSource/Voice/f.m4a' }) } },
    }))!
    expect(audio.text).toBe('[翻牌回复]')
    expect(audio.audioUrl).toBe('https://mp4.48.cn/MediaSource/Voice/f.m4a')
    expect(audio.quote?.text).toBe('点歌')

    const video = normalizePocketRoomMessage(roomMessage('FLIPCARD_VIDEO', {
      bodys: { flipCardVideoInfo: { question: '看看猫', answer: JSON.stringify({ url: '/MediaSource/Video/c.mp4' }) } },
    }))!
    expect(video.text).toBe('[翻牌回复]')
    expect(video.videoUrl).toBe('https://mp4.48.cn/MediaSource/Video/c.mp4')
    expect(video.quote?.text).toBe('看看猫')
  })

  it('翻牌缺 question：quote 为 null，不渲染空引用块', () => {
    expect(normalizePocketRoomMessage(roomMessage('FLIPCARD', {
      bodys: { flipCardInfo: { answer: '好' } },
    }))!.quote).toBeNull()
    expect(normalizePocketRoomMessage(roomMessage('FLIPCARD_AUDIO', {
      bodys: { flipCardAudioInfo: { answer: JSON.stringify({ url: '/a.m4a' }) } },
    }))!.quote).toBeNull()
  })

  it('翻牌提问是用户原文，表情照常还原', () => {
    const view = normalizePocketRoomMessage(roomMessage('FLIPCARD', {
      bodys: { flipCardInfo: { question: '晚安[爱心]', answer: '晚安' } },
    }))!
    expect(view.quote?.text).toBe('晚安❤️')
  })
})

describe('pocket-room-message / 分享、礼物与系统通知', () => {
  it('shareLive 展示 [直播分享] 标题并提取 liveId（jumpPath 正则）/liveType/封面', () => {
    // 真实报文：SHARE_LIVE 的 liveId 常藏在 jumpPath（…id=9001…），封面是 sharePic
    const view = normalizePocketRoomMessage(roomMessage('SHARE_LIVE', {
      bodys: {
        shareInfo: {
          shareTitle: '成员的电台直播',
          sharePic: '/mediasource/share/p.jpg',
          liveType: 2,
          ctime: '1728000000000',
          jumpPath: 'snh48live://live/detail?id=9001&from=room',
        },
      },
    }))!
    expect(view.kind).toBe('live')
    expect(view.text).toBe('[直播分享] 成员的电台直播')
    expect(view.liveId).toBe('9001')
    expect(view.liveType).toBe(2)
    expect(view.liveStartTime).toBe(1728000000000)
    expect(view.liveCover).toBe('https://source.48.cn/mediasource/share/p.jpg')
    expect(view.liveIsPlayback).toBe(false)
  })

  it('livePush 提取封面（相对路径补 source.48.cn）与录屏标记', () => {
    const view = normalizePocketRoomMessage(roomMessage('LIVEPUSH', {
      bodys: {
        livePushInfo: {
          shareTitle: '小猫咪来了',
          liveId: '9002',
          liveType: 1,
          liveMode: 1,
          liveCover: '/mediasource/cover/x.jpg',
          ctime: 1728000000000,
        },
      },
    }))!
    expect(view.liveCover).toBe('https://source.48.cn/mediasource/cover/x.jpg')
    expect(view.liveMode).toBe(1)
    expect(view.liveIsPlayback).toBe(false)
  })

  it('review / SHARE_PLAYBACK 标记的分享指向录播/回放', () => {
    const flagged = normalizePocketRoomMessage(roomMessage('SHARE_LIVE', {
      bodys: { shareInfo: { shareTitle: '上次的直播', liveId: '9003', review: 1 } },
    }))!
    expect(flagged.liveIsPlayback).toBe(true)

    const typed = normalizePocketRoomMessage(roomMessage('SHARE_PLAYBACK', {
      bodys: { shareInfo: { shareTitle: '回放来了', liveId: '9004' } },
    }))!
    expect(typed.kind).toBe('live')
    expect(typed.liveIsPlayback).toBe(true)
  })

  it('shareLive 缺分享正文时 liveId 为空（卡片降级为只读）', () => {
    const view = normalizePocketRoomMessage(roomMessage('OPEN_LIVE', {
      bodys: { livePushInfo: { shareTitle: '只有标题' } },
    }))!
    expect(view.text).toBe('[直播分享] 只有标题')
    expect(view.liveId).toBe('')
    expect(view.liveType).toBe(0)
    expect(view.liveStartTime).toBe(0)
  })

  it('shareWeb 展示 [分享] 标题并提取封面/摘要/http(s) 链接（真实年度报告报文）', () => {
    const view = normalizePocketRoomMessage(roomMessage('SHARE_WEB', {
      bodys: {
        messageType: 'SHARE_WEB',
        shareInfo: {
          shareTitle: '杨心渝的年度星光报告',
          shareDesc: '营业劳模',
          sharePic: '/backstage/2026/1215/e9el0wz3zlf37r56r7yuzo7.png',
          jumpType: 'APP_WEB',
          jumpPath: 'https://h5.48.cn/2026apppage/christmas/report_star.html?starId=103679171',
        },
      },
    }))!
    expect(view.kind).toBe('share')
    expect(view.text).toBe('[分享] 杨心渝的年度星光报告')
    expect(webShareTitle(view.text)).toBe('杨心渝的年度星光报告')
    expect(view.shareCover).toBe('https://source.48.cn/backstage/2026/1215/e9el0wz3zlf37r56r7yuzo7.png')
    expect(view.shareDesc).toBe('营业劳模')
    expect(view.shareUrl).toBe('https://h5.48.cn/2026apppage/christmas/report_star.html?starId=103679171')
  })

  it('shareWeb 缺字段降级只读：无标题兜底 [分享]，非 http(s) 链接不落入 shareUrl', () => {
    const bare = normalizePocketRoomMessage(roomMessage('SHARE_WEB', {
      bodys: { messageType: 'SHARE_WEB', shareInfo: {} },
    }))!
    expect(bare.kind).toBe('share')
    expect(bare.text).toBe('[分享]')
    expect(bare.shareCover).toBe('')
    expect(bare.shareDesc).toBe('')
    expect(bare.shareUrl).toBe('')

    const unsafe = normalizePocketRoomMessage(roomMessage('SHARE_WEB', {
      bodys: { shareInfo: { shareTitle: '本地文件', jumpPath: 'file:///etc/passwd' } },
    }))!
    expect(unsafe.shareUrl).toBe('')
    expect(normalizePocketRoomMessage(roomMessage('SHARE_WEB', {
      bodys: { shareInfo: { jumpPath: 'javascript:alert(1)' } },
    }))!.shareUrl).toBe('')
  })

  it('liveShareTitle 剥掉 [直播分享] 前缀；无标题返回空串', () => {
    expect(liveShareTitle('[直播分享] 小猫咪来了')).toBe('小猫咪来了')
    expect(liveShareTitle('[直播分享]')).toBe('')
  })

  it('presentNormal 展示礼物名与数量', () => {
    const view = normalizePocketRoomMessage(roomMessage('PRESENT_NORMAL', {
      bodys: { giftInfo: { giftName: '小心心', giftNum: 3 } },
    }))!
    expect(view.kind).toBe('gift')
    expect(view.text).toBe('[礼物] 小心心 x3')
    expect(view.giftImage).toBe('')
  })

  it('礼物图片取自 giftInfo.picPath（相对路径补 source.48.cn），兼容 giftPic / 嵌套 gift 与完整 URL', () => {
    const pic = normalizePocketRoomMessage(roomMessage('GIFT_TEXT', {
      bodys: { giftInfo: { giftName: '小心心', giftNum: 1, picPath: '/mediasource/live/gift/1.png' } },
    }))!
    expect(pic.giftImage).toBe('https://source.48.cn/mediasource/live/gift/1.png')

    const nested = normalizePocketRoomMessage(roomMessage('PRESENT_NORMAL', {
      bodys: { giftInfo: { giftName: '荧光棒', gift: { picPath: '/gift/2.png' } } },
    }))!
    expect(nested.giftImage).toBe('https://source.48.cn/gift/2.png')

    const full = normalizePocketRoomMessage(roomMessage('GIFT_TEXT', {
      bodys: { giftInfo: { giftName: '星愿', giftPic: 'https://cdn.example.com/g.png' } },
    }))!
    expect(full.giftImage).toBe('https://cdn.example.com/g.png')
  })

  it('礼物对象只有 presentInfo 时文案与图片口径一致', () => {
    const view = normalizePocketRoomMessage(roomMessage('PRESENT_NORMAL', {
      bodys: { presentInfo: { giftName: '小心心', giftNum: 2, picPath: '/mediasource/live/gift/present.png' } },
    }))!
    expect(view.kind).toBe('gift')
    expect(view.text).toBe('[礼物] 小心心 x2')
    expect(view.giftImage).toBe('https://source.48.cn/mediasource/live/gift/present.png')
  })

  it('disableSpeak/closeRoomChat 归为系统通知', () => {
    expect(normalizePocketRoomMessage(roomMessage('DISABLE_SPEAK'))!.kind).toBe('system')
    expect(normalizePocketRoomMessage(roomMessage('CLOSE_ROOM_CHAT'))!.text).toBe('[房间聊天已关闭]')
  })

  it('delete 删除通知不展示，返回 null', () => {
    expect(normalizePocketRoomMessage(roomMessage('DELETE'))).toBeNull()
  })
})

describe('pocket-room-message / 发送者与兜底', () => {
  it('extInfo.user 提供成员标识（roleId > 1）', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', {
      bodys: '嗨',
      extUser: { userId: 7, nickName: '成员甲', level: 30, roleId: 3 },
    }))!
    expect(view.isMember).toBe(true)
    expect(view.nick).toBe('成员甲')
    expect(view.level).toBe(30)
  })

  it('extInfo.user.pfUrl 提取为头像框 URL（相对路径原样保留，渲染层再归一）', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', {
      bodys: '嗨',
      extUser: { userId: 7, nickName: '成员甲', avatar: '/a.jpg', pfUrl: '/backstage/frame.png' },
    }))!
    expect(view.avatarFrame).toBe('/backstage/frame.png')
    const noFrame = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '嗨' }))!
    expect(noFrame.avatarFrame).toBe('')
  })

  it('extInfo.bubbleId 提取为气泡皮肤 ID，0/空串/缺失视为默认', () => {
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '嗨', bubbleId: '123' }))!.bubbleId).toBe('123')
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '嗨', bubbleId: '0' }))!.bubbleId).toBe('')
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '嗨', bubbleId: '' }))!.bubbleId).toBe('')
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '嗨' }))!.bubbleId).toBe('')
  })

  it('extInfo 缺失时回退顶层 sender 字段', () => {
    const view = normalizePocketRoomMessage({
      msgIdClient: 'c-9',
      msgType: 'TEXT',
      msgTime: 1,
      bodys: '嗨',
      senderUserId: '99',
      senderName: '顶层用户',
    })!
    expect(view.userId).toBe('99')
    expect(view.nick).toBe('顶层用户')
  })

  it('未识别类型：有 text 用 text，无文本兜底 [新消息]', () => {
    expect(normalizePocketRoomMessage(roomMessage('POST_INFO', { bodys: { text: '发了动态' } }))!.text).toBe('发了动态')
    expect(normalizePocketRoomMessage(roomMessage('UNKNOWN_TYPE', { bodys: {} }))!.text).toBe('[新消息]')
  })

  it('去重键优先 msgIdClient，缺失退 msgIdServer / msgTime', () => {
    expect(normalizePocketRoomMessage(roomMessage('TEXT', { bodys: 'x', msgIdClient: 'abc' }))!.id).toBe('abc')
    expect(normalizePocketRoomMessage({
      msgIdServer: 'srv-1',
      msgType: 'TEXT',
      msgTime: 5,
      bodys: 'x',
    })!.id).toBe('srv-1')
    expect(normalizePocketRoomMessage({
      msgType: 'TEXT',
      msgTime: 5,
      bodys: 'x',
    })!.id).toBe('5')
  })

  it('占位 id 0 视为「无 id」：不进去重键，也不参与按 id 定位', () => {
    const view = normalizePocketRoomMessage({ msgIdServer: 0, msgIdClient: '0', msgType: 'TEXT', msgTime: 5, bodys: 'x' })!
    expect(view.msgIdServer).toBe('')
    expect(view.msgIdClient).toBe('')
    expect(view.id).toBe('5')
  })

  it('非对象输入不炸', () => {
    expect(normalizePocketRoomMessage(null)?.text).toBe('[新消息]')
    expect(normalizePocketRoomMessage('oops')?.text).toBe('[新消息]')
  })
})

describe('pocket-room-message / 左列最新消息预览', () => {
  it('text 类型：JSON msgContent 取 text 字段', () => {
    expect(normalizePocketRoomPreview(JSON.stringify({ messageType: 'TEXT', text: '大家晚安' }))).toBe('大家晚安')
  })

  it('text 类型：纯文本 msgContent 原样展示', () => {
    expect(normalizePocketRoomPreview('在吗')).toBe('在吗')
  })

  it('多媒体与互动类型走同一套占位文案', () => {
    expect(normalizePocketRoomPreview(JSON.stringify({ messageType: 'IMAGE' }))).toBe('[图片消息]')
    expect(normalizePocketRoomPreview(JSON.stringify({ messageType: 'AUDIO' }))).toBe('[语音消息]')
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'GIFT_TEXT',
      giftInfo: { giftName: '荧光棒', giftNum: 3 },
    }))).toBe('[礼物] 荧光棒 x3')
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'SHARE_LIVE',
      shareInfo: { shareTitle: '深夜电台' },
    }))).toBe('[直播分享] 深夜电台')
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'SHARE_WEB',
      shareInfo: { shareTitle: '杨心渝的年度星光报告' },
    }))).toBe('[分享] 杨心渝的年度星光报告')
    expect(normalizePocketRoomPreview(JSON.stringify({ messageType: 'FLIPCARD', flipCardInfo: { answer: '答好了' } }))).toBe('答好了')
  })

  it('回复类预览带「回复 昵称」前缀，正文取回复自己的话', () => {
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'REPLY',
      replyInfo: { replyName: '甲', replyText: '翻个牌', text: '不客气～' },
    }))).toBe('[回复 甲] 不客气～')
  })

  it('回复无自己的正文（空回复）时预览退回被引用内容', () => {
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'REPLY',
      replyInfo: { replyName: '甲', replyText: '翻个牌' },
    }))).toBe('[回复 甲] 翻个牌')
  })

  it('翻牌预览：「[提问 xxx]」前缀带被翻提问，后面接答案正文', () => {
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'FLIPCARD',
      flipCardInfo: { question: '今晚几点睡', answer: '不睡' },
    }))).toBe('[提问 今晚几点睡] 不睡')
  })

  it('翻牌预览：答案无正文（语音/视频翻牌）时只留提问', () => {
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'FLIPCARD_AUDIO',
      flipCardAudioInfo: { question: '点歌', answer: '{"url":"/MediaSource/Voice/f.m4a"}' },
    }))).toBe('[提问 点歌]')
    // 无 question 时退回答案正文，不凭空拼前缀
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'FLIPCARD',
      flipCardInfo: { answer: '答好了' },
    }))).toBe('答好了')
  })

  it('空输入返回空串（UI 决定占位）', () => {
    expect(normalizePocketRoomPreview(null)).toBe('')
    expect(normalizePocketRoomPreview(undefined)).toBe('')
    expect(normalizePocketRoomPreview('')).toBe('')
    expect(normalizePocketRoomPreview('{}')).toBe('[新消息]')
  })

  it('预览：正文是内嵌对象占位符（U+FFFC）时兜底 [未识别的表情]', () => {
    expect(normalizePocketRoomPreview('\uFFFC')).toBe('[未识别的表情]')
    expect(normalizePocketRoomPreview(JSON.stringify({ messageType: 'TEXT', text: '\uFFFC' }))).toBe('[未识别的表情]')
  })
})

describe('pocket-room-message / 表情占位符还原', () => {
  it('正文里的表情占位符换成 emoji，其余文字不动', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '大家晚安[爱心][玫瑰]' }))!
    expect(view.text).toBe('大家晚安❤️🌹')
  })

  it('未收录的占位符原样保留（不吞字、不报错）', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '[新表情来了] 在吗' }))!
    expect(view.text).toBe('[新表情来了] 在吗')
  })

  it('归一化自己拼的占位文案不过表情表（[礼物] 前缀不能被换成 🎁）', () => {
    expect(normalizePocketRoomMessage(roomMessage('IMAGE'))!.text).toBe('[图片消息]')
    expect(normalizePocketRoomMessage(roomMessage('GIFT_TEXT', {
      bodys: { giftInfo: { giftName: '荧光棒', giftNum: 3 } },
    }))!.text).toBe('[礼物] 荧光棒 x3')
  })

  it('引用摘要与回复正文里的表情都要还原', () => {
    const view = normalizePocketRoomMessage(roomMessage('REPLY', {
      bodys: { replyInfo: { replyName: '甲', replyText: '送你[玫瑰]', text: '[爱心]收到' } },
    }))!
    expect(view.text).toBe('❤️收到')
    expect(view.quote?.text).toBe('送你🌹')
  })

  it('翻牌答案是用户原文，同样还原表情', () => {
    const view = normalizePocketRoomMessage(roomMessage('FLIPCARD', {
      bodys: { flipCardInfo: { answer: '加油[强]' } },
    }))!
    expect(view.text).toBe('加油👍')
  })

  it('左列预览与消息流口径一致', () => {
    expect(normalizePocketRoomPreview(JSON.stringify({ messageType: 'TEXT', text: '[爱心]晚安' }))).toBe('❤️晚安')
    expect(normalizePocketRoomPreview(JSON.stringify({
      messageType: 'REPLY',
      replyInfo: { replyName: '甲', replyText: '原话', text: '[亲亲]' },
    }))).toBe('[回复 甲] 😚')
  })
})

/**
 * 消息卡「复制」的取材清单（pocketRoomCopyTargets）：正文优先、媒体退化为直链；只复制用户原文，
 * 归一化自己拼的占位文案与礼物 / 分享文案都不进清单。
 */
describe('pocket-room-message / 可复制内容', () => {
  it('占位文案判定：拼出来的类型文案算占位，空串同判', () => {
    expect(isPlaceholderText('[图片消息]')).toBe(true)
    expect(isPlaceholderText('[分享]')).toBe(true)
    expect(isPlaceholderText('[语音回复消息]')).toBe(true)
    expect(isPlaceholderText('[新消息]')).toBe(true)
    expect(isPlaceholderText('')).toBe(true)
    expect(isPlaceholderText('大家晚安')).toBe(false)
    // 还原后的表情属于用户原文，不是占位
    expect(isPlaceholderText('❤️晚安')).toBe(false)
  })

  it('文本消息：只有正文一项，复制的是用户原文', () => {
    const view = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '[爱心]晚安' }))!
    expect(pocketRoomCopyTargets(view)).toEqual([{ key: 'text', text: '❤️晚安' }])
  })

  it('图片消息：占位正文不进清单，只给图片直链', () => {
    const view = normalizePocketRoomMessage(roomMessage('IMAGE', {
      bodys: { url: '/img/a.jpg', w: 800, h: 600 },
    }))!
    expect(view.text).toBe('[图片消息]')
    expect(pocketRoomCopyTargets(view)).toEqual([{ key: 'image', text: view.imageUrl }])
  })

  it('网页分享卡：可复制目标链接，标题只是归一层拼的展示文案不进清单', () => {
    const view = normalizePocketRoomMessage(roomMessage('SHARE_WEB', {
      bodys: { shareInfo: { shareTitle: '年度报告', jumpPath: 'https://h5.48.cn/report' } },
    }))!
    expect(view.kind).toBe('share')
    expect(pocketRoomCopyTargets(view)).toEqual([{ key: 'link', text: 'https://h5.48.cn/report' }])
    expect(canReplyRoomMessage(view)).toBe(false)

    // 缺链接的只读分享卡没有可复制内容
    const bare = normalizePocketRoomMessage(roomMessage('SHARE_WEB', {
      bodys: { shareInfo: { shareTitle: '没有链接' } },
    }))!
    expect(pocketRoomCopyTargets(bare)).toEqual([])
  })

  it('语音回复：正文与语音直链都给（语音条下的真实回复语同样可复制）', () => {
    const view = normalizePocketRoomMessage(roomMessage('AUDIO_REPLY', {
      bodys: {
        replyInfo: { replyName: '甲', replyText: '原话', text: '这条是回复语', voiceUrl: '/audio/a.mp3' },
      },
    }))!
    expect(view.audioUrl).toBe('https://mp4.48.cn/audio/a.mp3')
    expect(pocketRoomCopyTargets(view).map(item => item.key)).toEqual(['text', 'audio'])
  })

  it('礼物与直播分享的合成文案不进清单，且本身无媒体时清单为空', () => {
    const gift = normalizePocketRoomMessage(roomMessage('GIFT_TEXT', {
      bodys: { giftInfo: { giftName: '荧光棒', giftNum: 3 } },
    }))!
    expect(gift.text).toBe('[礼物] 荧光棒 x3')
    expect(pocketRoomCopyTargets(gift)).toEqual([])

    const system = normalizePocketRoomMessage(roomMessage('DISABLE_SPEAK'))!
    expect(pocketRoomCopyTargets(system)).toEqual([])
  })
})

/**
 * 消息操作资格（canReplyRoomMessage / canDeleteRoomMessage）与复制文案（POCKET_ROOM_COPY_LABELS）：
 * 行组件、编排层与页面共用同一份规则 / 常量，避免三处各写一套后漂移。
 */
describe('pocket-room-message / 消息操作资格与复制文案', () => {
  it('可回复：有客户端 ID 且正文非占位的文本 / 回复 / 礼物才可回复', () => {
    const text = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '你好' }))!
    expect(canReplyRoomMessage(text)).toBe(true)
    const reply = normalizePocketRoomMessage(roomMessage('REPLY', {
      bodys: { replyInfo: { replyName: '甲', replyText: '原话', text: '回复正文' } },
    }))!
    expect(canReplyRoomMessage(reply)).toBe(true)
    const gift = normalizePocketRoomMessage(roomMessage('GIFT_TEXT', {
      bodys: { giftInfo: { giftName: '荧光棒', giftNum: 1 } },
    }))!
    expect(canReplyRoomMessage(gift)).toBe(true)

    const noClient = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '你好', msgIdClient: '' }))!
    expect(canReplyRoomMessage(noClient)).toBe(false)
    const image = normalizePocketRoomMessage(roomMessage('IMAGE', { bodys: { url: '/img/a.jpg' } }))!
    expect(canReplyRoomMessage(image)).toBe(false)
    expect(canReplyRoomMessage({ msgIdClient: 'c-1', kind: 'text', text: '[图片消息]' })).toBe(false)
  })

  it('可删除：只有自己发的、带客户端 ID 且时刻有效的消息可删除', () => {
    const mine = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '你好', msgIdClient: 'c-9' }))!
    expect(canDeleteRoomMessage(mine, '42')).toBe(true)
    expect(canDeleteRoomMessage(mine, '99')).toBe(false)
    expect(canDeleteRoomMessage(mine, '')).toBe(false)

    const noClient = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '你好', msgIdClient: '' }))!
    expect(canDeleteRoomMessage(noClient, '42')).toBe(false)
    const noTime = normalizePocketRoomMessage(roomMessage('TEXT', { bodys: '你好', msgIdClient: 'c-10', msgTime: 0 }))!
    expect(canDeleteRoomMessage(noTime, '42')).toBe(false)
  })

  it('复制文案：全部 key 与页面右键菜单 / 行内快捷条共用同一份', () => {
    expect(POCKET_ROOM_COPY_LABELS).toEqual({
      text: '复制文字',
      image: '复制图片链接',
      audio: '复制语音链接',
      video: '复制视频链接',
      link: '复制链接',
    })
  })
})

/**
 * QChat 实时推送归一化（normalizePocketRoomQChatMessage）：推送 / 发送回显 / HTTP 回包
 * 三源共用同一套类型分发，按 msgIdClient 同一 id 键去重。
 */
describe('pocket-room-message / QChat 实时推送（24/11）', () => {
  /** 传输层消息（主进程 nim-qchat.ts 解码出的形状） */
  function qchatMessage(overrides: Partial<PocketRoomQChatMessage> = {}): PocketRoomQChatMessage {
    return {
      serverId: 'srv-1',
      channelId: 'ch-1',
      fromAccount: 'acc-1',
      fromClientType: 0,
      fromNick: '粉丝甲',
      time: 1728000009,
      type: 0,
      body: '',
      attachment: '',
      ext: '',
      msgIdClient: 'qc-1',
      msgIdServer: 'qs-1',
      ...overrides,
    }
  }

  it('线路类型 0 = 文本：body 即正文，发送者资料取顶层字段', () => {
    const view = normalizePocketRoomQChatMessage(qchatMessage({
      body: '大家晚安',
      ext: JSON.stringify({ user: { userId: 42, nickName: '粉丝甲', level: 12 } }),
    }))!

    expect(view.kind).toBe('text')
    expect(view.text).toBe('大家晚安')
    expect(view.nick).toBe('粉丝甲')
    expect(view.userId).toBe('42')
    expect(view.level).toBe(12)
  })

  it('qChat ext 同时提供头像框与气泡 ID（与 HTTP extInfo 同构）', () => {
    const view = normalizePocketRoomQChatMessage(qchatMessage({
      body: '大家晚安',
      ext: JSON.stringify({
        user: { userId: 42, nickName: '粉丝甲', level: 12, pfUrl: '/frame/qchat.png' },
        bubbleId: '987654',
      }),
    }))!
    expect(view.avatarFrame).toBe('/frame/qchat.png')
    expect(view.bubbleId).toBe('987654')
  })

  it('time 是协议原值（秒）：小于 1e12 乘 1000 归一成毫秒', () => {
    expect(normalizePocketRoomQChatMessage(qchatMessage({ time: 1728000009, body: 'x' }))!.msgTime)
      .toBe(1728000009000)
    // 已是毫秒（>= 1e12）不放大：老回包 / 混合量纲都不炸
    expect(normalizePocketRoomQChatMessage(qchatMessage({ time: 1728000009000, body: 'x' }))!.msgTime)
      .toBe(1728000009000)
  })

  it('线路类型 100 = 自定义回复：正文在 attachment，引用块照常解析', () => {
    const view = normalizePocketRoomQChatMessage(qchatMessage({
      type: 100,
      attachment: JSON.stringify({
        messageType: 'REPLY',
        replyInfo: { replyName: '成员乙', replyText: '谢谢应援', text: '不客气～' },
      }),
    }))!

    expect(view.kind).toBe('reply')
    expect(view.text).toBe('不客气～')
    expect(view.quote).toEqual({ nick: '成员乙', text: '谢谢应援', isGift: false, messageId: '' })
  })

  it('线路类型 100 = 礼物回复：giftReplyInfo → 礼物摘要引用', () => {
    const view = normalizePocketRoomQChatMessage(qchatMessage({
      type: 100,
      attachment: JSON.stringify({
        messageType: 'GIFTREPLY',
        giftReplyInfo: {
          replyName: '成员丙',
          replyText: '',
          text: '收到小心心',
          giftInfo: { giftName: '小心心', giftNum: 3 },
        },
      }),
    }))!

    expect(view.kind).toBe('reply')
    expect(view.text).toBe('收到小心心')
    expect(view.quote).toEqual({ nick: '成员丙', text: '[礼物] 小心心 x3', isGift: true, messageId: '' })
  })

  it('线路类型 100 = 网页分享：SHARE_WEB 走同一套分享卡归一', () => {
    const view = normalizePocketRoomQChatMessage(qchatMessage({
      type: 100,
      attachment: JSON.stringify({
        messageType: 'SHARE_WEB',
        shareInfo: {
          shareTitle: '杨心渝的年度星光报告',
          shareDesc: '营业劳模',
          sharePic: '/backstage/2026/1215/e9el0wz3zlf37r56r7yuzo7.png',
          jumpPath: 'https://h5.48.cn/2026apppage/christmas/report_star.html?starId=103679171',
        },
      }),
    }))!
    expect(view.kind).toBe('share')
    expect(view.text).toBe('[分享] 杨心渝的年度星光报告')
    expect(view.shareUrl).toContain('report_star.html')
  })

  it('线路类型 1/2/3 = 图片/语音/视频：正文在 attachment，媒体直链照常提取', () => {
    const image = normalizePocketRoomQChatMessage(qchatMessage({
      type: 1,
      attachment: JSON.stringify({ url: '/mediasource/a.jpg', w: 800, h: 600 }),
    }))!
    expect(image.kind).toBe('image')
    expect(image.text).toBe('[图片消息]')
    expect(image.imageUrl).toBe('https://source.48.cn/mediasource/a.jpg')
    expect(image.imageWidth).toBe(800)

    const audio = normalizePocketRoomQChatMessage(qchatMessage({
      type: 2,
      attachment: JSON.stringify({ url: '/MediaSource/Voice/a.m4a' }),
    }))!
    expect(audio.kind).toBe('audio')
    expect(audio.audioUrl).toBe('https://mp4.48.cn/MediaSource/Voice/a.m4a')

    const video = normalizePocketRoomQChatMessage(qchatMessage({
      type: 3,
      attachment: JSON.stringify({ url: '/MediaSource/Video/v.mp4', coverUrl: '/cover.jpg' }),
    }))!
    expect(video.kind).toBe('video')
    expect(video.videoUrl).toBe('https://mp4.48.cn/MediaSource/Video/v.mp4')
    expect(video.videoPoster).toBe('https://source.48.cn/cover.jpg')
  })

  it('dELETE 删除通知：实时链路同样过滤，不展示', () => {
    expect(normalizePocketRoomQChatMessage(qchatMessage({
      type: 100,
      attachment: JSON.stringify({ messageType: 'DELETE' }),
    }))).toBeNull()
  })

  it('attachment 解不出 JSON（协议演进）：走占位文案，不把原始串当正文', () => {
    const view = normalizePocketRoomQChatMessage(qchatMessage({ type: 100, attachment: 'not-json' }))!

    expect(view.text).toBe('[新消息]')
  })

  it('id 键与 HTTP 侧一致：同 msgIdClient 的消息不管哪条链路回来都只显示一次', () => {
    const viaQChat = normalizePocketRoomQChatMessage(qchatMessage({ msgIdClient: 'same-id', body: '同一条' }))!
    const viaHttp = normalizePocketRoomMessage({
      msgIdServer: 'qs-1',
      msgIdClient: 'same-id',
      msgType: 'TEXT',
      msgTime: 1728000009000,
      bodys: '同一条',
    })!

    expect(viaQChat.id).toBe(viaHttp.id)
    expect(viaQChat.msgIdClient).toBe('same-id')
    // 正文两边同源（推送 body 即 HTTP bodys 的纯文本形态）
    expect(viaQChat.text).toBe(viaHttp.text)
  })

  it('缺字段兜底：空 ext / 空昵称不炸，userId 回退 fromAccount', () => {
    const view = normalizePocketRoomQChatMessage(qchatMessage({ body: 'hi', fromNick: '', ext: '' }))!

    expect(view.text).toBe('hi')
    expect(view.nick).toBe('口袋用户')
    expect(view.userId).toBe('acc-1')
  })

  it('文本消息内容恰好是 JSON 片段时保留原文，不渲染为空白气泡', () => {
    const objView = normalizePocketRoomQChatMessage(qchatMessage({ body: '{"a": 1}' }))!
    const arrView = normalizePocketRoomQChatMessage(qchatMessage({ body: '[1, 2, 3]' }))!
    const emptyShell = normalizePocketRoomMessage({ msgType: 'TEXT', msgTime: 1728000009000, bodys: '{}' })!

    expect(objView.text).toBe('{"a": 1}')
    expect(arrView.text).toBe('[1, 2, 3]')
    expect(emptyShell.text).toBe('')
  })
})

describe('pocket-room-message / 引用块配色', () => {
  const quote = { nick: '成员甲', text: '原消息', isGift: false, messageId: 'm1' }

  it('按被回复消息的身份取色：房主 / 串门成员 / 粉丝', () => {
    expect(resolvePocketRoomQuoteTone(quote, { kind: 'text', isMember: true, userId: '42' }, 42)).toBe('host')
    expect(resolvePocketRoomQuoteTone(quote, { kind: 'text', isMember: true, userId: '7' }, 42)).toBe('member')
    expect(resolvePocketRoomQuoteTone(quote, { kind: 'text', isMember: false, userId: '9' }, 42)).toBe('fan')
  })

  it('被回复的是礼物消息时优先取礼物色', () => {
    expect(resolvePocketRoomQuoteTone({ ...quote, isGift: true }, null, 42)).toBe('gift')
    expect(resolvePocketRoomQuoteTone(quote, { kind: 'gift', isMember: true, userId: '42' }, 42)).toBe('gift')
  })

  it('原消息不在窗口内时保守落到粉丝色（协议只给昵称，无法判定身份）', () => {
    expect(resolvePocketRoomQuoteTone(quote, null, 42)).toBe('fan')
    expect(resolvePocketRoomQuoteTone(quote, null, null)).toBe('fan')
  })
})
