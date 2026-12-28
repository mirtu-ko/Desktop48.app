/** 聊天气泡、房间列表预览与桌面通知共用的正文解析。 */
import { replacePocketEmoji } from './pocket-emojis'
import { revivePocketId } from './pocket-ids'

export function parseJson(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object')
    return value as Record<string, unknown>
  if (typeof value !== 'string' || !value.trim())
    return null
  try {
    const parsed = JSON.parse(value, revivePocketId)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  }
  catch {
    return null
  }
}

export function str(value: unknown): string {
  if (typeof value === 'string')
    return value.trim()
  if (typeof value === 'number' && Number.isFinite(value))
    return String(value)
  return ''
}

export function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/** 取 JSON 里的文本字段：空串/纯空白视为缺失 */
export function jsonText(source: Record<string, unknown> | null, key: string): string {
  const value = source?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** 依次取第一个非空字符串字段；source 为 null 时返回空串 */
export function firstStr(source: Record<string, unknown> | null | undefined, keys: string[]): string {
  for (const key of keys) {
    const value = str(source?.[key])
    if (value)
      return value
  }
  return ''
}

/**
 * 富文本内嵌对象占位符（U+FFFC, OBJECT REPLACEMENT CHARACTER）：官方端把内联表情 /
 * 图片 / @ 当作富文本对象塞进输入框，发到服务端只剩这一个字符，对象数据不随 bodys 下发。
 * 它在气泡里不可见，留着只会得到空气泡，故统一剔除；正文被剔空时退回 [未识别的表情]。
 */
const OBJECT_REPLACEMENT_CHAR = '\uFFFC'

/** 有没有内嵌对象占位符（决定文本被剔空后要不要兜底文案） */
function hasObjectPlaceholder(msg: Record<string, unknown>): boolean {
  return typeof msg.bodys === 'string' && msg.bodys.includes(OBJECT_REPLACEMENT_CHAR)
}

/**
 * bodys 兜底正文：能解析成 JSON 的优先取 text 字段（'{}' 这类空壳不当正文）。
 * preserveJsonLiteral 时，用户原文是不含 messageType、解析结果为数组或非空对象的 JSON 文本
 * （如 `{"a": 1}` 或 `[1, 2]`）则保留原文，避免渲染成空白气泡。U+FFFC 一律剔除。
 */
function bodyText(msg: Record<string, unknown>, body: Record<string, unknown> | null, preserveJsonLiteral = false): string {
  let raw = ''
  if (!body) {
    raw = typeof msg.bodys === 'string' ? msg.bodys.trim() : ''
  }
  else {
    const extracted = jsonText(body, 'text')
    if (extracted) {
      raw = extracted
    }
    else if (
      preserveJsonLiteral
      && typeof msg.bodys === 'string'
      && !('messageType' in body)
      && (Array.isArray(body) || Object.keys(body).length > 0)
    ) {
      raw = msg.bodys.trim()
    }
  }
  const filled = replacePocketEmoji(raw)
  return filled.includes(OBJECT_REPLACEMENT_CHAR)
    ? filled.split(OBJECT_REPLACEMENT_CHAR).join('').trim()
    : filled
}

/** 房间消息的礼物对象：不同客户端/消息类型分别在 giftInfo、presentInfo 等字段 */
export function giftInfoOf(body: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return parseJson(body?.giftInfo) || parseJson(body?.presentInfo)
    || parseJson(body?.present) || parseJson(body?.gift) || body || {}
}

/** 礼物摘要：[礼物] 名 / [礼物] 名 xN；取不到礼物名返回空串。正文与引用摘要共用。 */
export function giftSummary(gift: Record<string, unknown> | null): string {
  if (!gift)
    return ''
  const giftName = str(gift.giftName)
  if (!giftName)
    return ''
  const giftNum = num(gift.giftNum) || num(gift.num)
  return giftNum > 1 ? `[礼物] ${giftName} x${giftNum}` : `[礼物] ${giftName}`
}

/** 回复类消息自己的正文：replyInfo.text 优先，bodys 裸文本兜底；空串 = 无正文。 */
export function replyOwnText(info: Record<string, unknown>, msg: Record<string, unknown>, body: Record<string, unknown> | null): string {
  return replacePocketEmoji(jsonText(info, 'text')) || bodyText(msg, body)
}

/**
 * 翻牌 info 解析：文本 / 语音 / 视频翻牌各有一套键，协议里 flipCard 与 filpCard
 * 两种拼写并存（实测同时带多套同构键）。正文、媒体直链、被翻提问共用这一处口径。
 */
export function flipCardInfo(body: Record<string, unknown> | null): Record<string, unknown> {
  return parseJson(body?.flipCardAudioInfo) || parseJson(body?.flipCardVideoInfo)
    || parseJson(body?.filpCardAudioInfo) || parseJson(body?.filpCardVideoInfo)
    || parseJson(body?.flipCardInfo) || parseJson(body?.filpCardInfo)
    || body || {}
}

/**
 * 翻牌答案正文：answer 是纯文本才算正文——语音 / 视频翻牌的 answer 是带 url 的 JSON 串，
 * 内容在语音条 / 视频里。空串 = 无正文。
 */
export function flipAnswerText(info: Record<string, unknown>): string {
  const answer = firstStr(info, ['answer'])
  return answer && !answer.startsWith('{') ? replacePocketEmoji(answer) : ''
}

/**
 * msgType + bodys JSON → 展示文案。消息流与左侧列表预览共用同一套类型语义；
 * 预览场景把 msgContent 原样塞进 bodys 即可复用。
 */
export function messageText(msgType: string, msg: Record<string, unknown>, body: Record<string, unknown> | null): string {
  switch (msgType) {
    case 'TEXT': {
      const text = bodyText(msg, body, true)
      return text || (hasObjectPlaceholder(msg) ? '[未识别的表情]' : text)
    }
    case 'IMAGE':
    case 'EXPRESSIMAGE':
      return '[图片消息]'
    case 'AUDIO':
      return '[语音消息]'
    case 'VIDEO':
      return '[视频消息]'
    case 'REPLY':
    case 'GIFTREPLY':
    case 'AUDIO_REPLY':
    case 'AUDIO_GIFT_REPLY': {
      const info = parseJson(body?.replyInfo) || parseJson(body?.giftReplyInfo) || body || {}
      // 被引用内容在 replyText，已单独解析为引用块（parseReplyQuote），不拼进正文前缀
      const own = replyOwnText(info, msg, body)
      if (own)
        return own
      return msgType.startsWith('AUDIO') ? '[语音回复消息]' : '[回复消息]'
    }
    case 'FLIPCARD':
    case 'FLIPCARD_AUDIO':
    case 'FLIPCARD_VIDEO':
      return flipAnswerText(flipCardInfo(body)) || '[翻牌回复]'

    case 'LIVE_PUSH':
    case 'LIVEPUSH':
    case 'OPEN_LIVE':
    case 'SHARE_LIVE':
    case 'SHARE_PLAYBACK':
    case 'PLAYBACK_SHARE': {
      const info = parseJson(body?.shareInfo) || parseJson(body?.livePushInfo) || body || {}
      const title = str(info.shareTitle) || str(info.liveTitle) || str(info.title)
      return title ? `[直播分享] ${title}` : '[直播分享]'
    }
    case 'SHARE_WEB': {
      const info = parseJson(body?.shareInfo) || body || {}
      const title = replacePocketEmoji(str(info.shareTitle) || str(info.title))
      return title ? `[分享] ${title}` : '[分享]'
    }
    case 'PRESENT_NORMAL':
    case 'PRESENT_TEXT':
    case 'GIFT_TEXT':
    case 'RED_PACKET_2024':
    case 'ZHONGQIU_ACTIVITY_LANTERN_FANS': {
      return giftSummary(giftInfoOf(body)) || '[礼物]'
    }
    case 'VOTE':
      return '[投票]'
    case 'DISABLE_SPEAK':
      return '[禁言通知]'
    case 'CLOSE_ROOM_CHAT':
      return '[房间聊天已关闭]'
    default:
      // 未识别类型不丢：extMsgType 动态消息（POST_INFO 等）与兜底文本
      return bodyText(msg, body) || (hasObjectPlaceholder(msg) ? '[未识别的表情]' : '[新消息]')
  }
}
