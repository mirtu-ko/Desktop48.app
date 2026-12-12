/**
 * 直播 / 回放详情加载：把 open / user 两个上游接口与 live / vod 两条选流规则归一成
 * 扁平的 LiveDetailView，各链路拿到模型后自行决定怎么用；无响应式状态，可在 node 直接单测。
 *
 * ⚠️ 内层零 try/catch，异常必须原样穿透：「直播已终结」是业务错误（Apis 抛 Error 带固定文案），
 * 调用方据此进结束卡或关窗；在此吞掉或改写会把临时故障当永久终结，反复重试。
 */
import type { OpenLiveDetail } from '@renderer/services/api-types'
import Apis from '@renderer/services/apis'
import { normalizeCarouselTime, pickPreferredStream, pickPreferredVodStream } from '@renderer/utils/live-stream'
import Tools from '@renderer/utils/tools'

/** 数据源：user=个人直播/回放，open=开放公演/公演回放 */
export type LiveDetailSource = 'user' | 'open'

/** 选流档位：live=优先高清(2)；vod=优先超清(3)，回落高清(2) */
export type StreamPreference = 'live' | 'vod'

/**
 * 归一后的详情：只描述「这场直播/回放是什么」，不含任何播放行为（转流 / 起播 / 弹幕）。
 */
export interface LiveDetailView {
  liveId: string
  /**
   * 远程源地址：直播为 rtmp（喂主进程 FFmpeg），回放为 VOD http(s)（浏览器直放）。
   * 选不到流时为空串，由调用方决定报错还是降级。
   */
  playStreamPath: string
  /** 选中的清晰度档位；user 源恒 undefined */
  streamType?: number
  /** 封面（已归一） */
  coverUrl: string
  /** 主播名 / 公演标题兜底 */
  realName: string
  /** 头像（已归一），优先取 avatarUrl */
  userAvatar: string
  /** 在线人数；上游未带时为 undefined */
  onlineNum?: number
  /** 1=视频 2=电台；缺失时为 undefined */
  liveType?: number
  /** 电台轮播图（已逐个归一）；无则空数组。**不含封面回退**，回退由调用方决定 */
  carouselImages: string[]
  /** 轮播间隔（毫秒）；缺省或非法回退 5000 */
  carouselTime: number
  /** 弹幕文件地址；直播源恒空串 */
  barrageUrl: string
  /** 回放是否已生成；open 源恒 true */
  review: boolean
  /**
   * 口袋聊天室 ID（网易云信 chatroom）：仅 user 源的进行中直播携带，是互动消息弹幕的会话锚点；
   * 缺失 / 公演恒 undefined。
   */
  chatroomId?: string
  announcement?: string
  /** 房主 userId（仅 user 源）：禁言/拉黑通知门控比对管理员操作者用 */
  ownerUserId?: string
}

export interface LoadLiveDetailOptions {
  liveId: string
  source: LiveDetailSource
  /** 选流档位；user 源忽略 */
  stream: StreamPreference
  /** open 模式的顶部头像（公演封面，完整 URL），优先于详情主播头像 */
  avatarUrl?: string
  /** 开播时间（毫秒）：一直播 HLS 路径按此日期重写，仅 source=user 生效 */
  startTime?: number
  /** 静默请求：失败不弹统一提示，仅 source=user 生效 */
  silent?: boolean
}

/** 聊天室 id 归一：0 / 负数 / 空都是「无」。无 token 的详情 roomId 恒 0，绝不能当真值（'0' 去连聊天室必然失败） */
function toChatroomId(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!text)
    return ''
  const num = Number(text)
  if (Number.isFinite(num) && num <= 0)
    return ''
  return text
}

/** user 源：把 LiveDetail 归一到视图模型 */
function fromUserLive(
  liveId: string,
  raw: Awaited<ReturnType<typeof Apis.live>>,
  startTime: number | undefined,
): LiveDetailView {
  // 非一直播域名时 streamPathHandle 原样返回
  const playStreamPath = startTime === undefined
    ? raw.playStreamPath
    : Tools.streamPathHandle(raw.playStreamPath, startTime)
  return {
    liveId: raw.liveId || liveId,
    playStreamPath,
    streamType: undefined,
    coverUrl: Tools.sourceUrl(raw.coverPath),
    realName: raw.user.userName,
    userAvatar: Tools.sourceUrl(raw.user.userAvatar),
    onlineNum: raw.onlineNum,
    announcement: typeof raw.announcement === 'string' ? raw.announcement.trim() : undefined,
    liveType: raw.liveType,
    carouselImages: (raw.carousels?.carousels || []).map(url => Tools.sourceUrl(url)),
    carouselTime: normalizeCarouselTime(raw.carousels?.carouselTime),
    barrageUrl: raw.msgFilePath || '',
    review: Boolean(raw.review),
    // 聊天室 id 服务端字段名不统一（chatroomId / roomId），双兜底并过滤 0；仅进行中的直播带，
    // 无 token 的 getLiveOne 两者都拿不到真值，真正取数靠 use-live-session 补拉的带 token 接口
    chatroomId: toChatroomId((raw as { chatroomId?: unknown }).chatroomId)
      || toChatroomId((raw as { roomId?: unknown }).roomId)
      || undefined,
    ownerUserId: String(raw.user.userId ?? '').trim() || undefined,
  }
}

/** open 源：多档清晰度数组按偏好选流 */
function fromOpenLive(
  liveId: string,
  raw: OpenLiveDetail,
  avatarUrl: string | undefined,
  stream: StreamPreference,
): LiveDetailView {
  const picked = stream === 'vod' ? pickPreferredVodStream(raw.playStreams) : pickPreferredStream(raw.playStreams)
  return {
    liveId: raw.liveId || liveId,
    playStreamPath: picked?.streamPath || '',
    streamType: picked?.streamType,
    coverUrl: Tools.sourceUrl(raw.coverPath || ''),
    realName: raw.subTitle || raw.title || '开放公演',
    userAvatar: Tools.sourceUrl(avatarUrl || ''),
    onlineNum: undefined,
    liveType: undefined,
    carouselImages: [],
    carouselTime: normalizeCarouselTime(undefined),
    barrageUrl: raw.msgFilePath || '',
    review: true,
  }
}

/** 拉详情并归一；异常原样上抛（见文件头约束），本函数不打任何日志 */
export async function loadLiveDetail({
  liveId,
  source,
  stream,
  avatarUrl,
  startTime,
  silent,
}: LoadLiveDetailOptions): Promise<LiveDetailView> {
  if (source === 'open')
    return fromOpenLive(liveId, await Apis.openLive(liveId), avatarUrl, stream)
  return fromUserLive(liveId, await Apis.live(liveId, { silent }), startTime)
}
