/**
 * 直播播放纯函数集合：无副作用，不碰 DOM / IPC / ElMessage；类型导入不产生运行时依赖。
 * 对应单测见 test/live-stream.test.ts（测试即用法文档）。
 */
import type { OpenLiveStream } from '@renderer/services/api-types'

/** 开放公演流选择：优先高清（streamType 2），其次第一条有地址的流；全空返回 null */
export function pickPreferredStream(streams: OpenLiveStream[] | undefined): OpenLiveStream | null {
  const list = streams || []
  return list.find(s => s.streamType === 2 && s.streamPath)
    || list.find(s => s.streamPath)
    || null
}

/** VOD 流选择：优先超清（streamType 3），回落高清（2）与第一条有地址的流；全空返回 null */
export function pickPreferredVodStream(streams: OpenLiveStream[] | undefined): OpenLiveStream | null {
  const list = streams || []
  return list.find(s => s.streamType === 3 && s.streamPath)
    || list.find(s => s.streamType === 2 && s.streamPath)
    || list.find(s => s.streamPath)
    || null
}

/** 本地 HTTP-FLV 地址：时间戳防缓存 + 重启序号，防止同 URL 被浏览器/mpegts 复用旧连接 */
export function buildPlaybackUrl(url: string, restartToken: number, now = Date.now()): string {
  return `${url}?t=${now}&r=${restartToken}`
}

/** 详情接口的两类终结文案：「回放生成中」= 刚下播（进结束卡）；「已被删除」= 下架（关窗） */
const LIVE_ENDED_MESSAGE = '回放生成中'
const LIVE_REMOVED_MESSAGE = '该成员直播已被删除'

/** 本场已下播、回放尚未生成：不该再重试，应进下播结束态 */
export function isLiveEndedMessage(message: string): boolean {
  return message === LIVE_ENDED_MESSAGE
}

/** 直播已被删除/下架：错误态，关闭浮窗 */
export function isLiveRemovedMessage(message: string): boolean {
  return message === LIVE_REMOVED_MESSAGE
}

/**
 * 详情是否已从直播态转为回放态：进行中是 review=false + rtmp 地址，
 * 下播后是 review=true + https VOD 地址（无 token 也能查，见 getLiveOne）。
 * 仅 user 源可判：open 详情没有 review 概念，归一后恒 true。
 * 地址缺失或异常协议不算结束，留给重试链处理。
 */
export function isEndedLiveDetail(
  view: { review: boolean, playStreamPath: string },
  source: string,
): boolean {
  if (source !== 'user')
    return false
  return view.review === true || /^https?:\/\//i.test(view.playStreamPath)
}

/**
 * 录制取源判决：返回可继续录制的直播地址。
 * - ''：直播已下播（详情已转回放 VOD）/ 已被删除，应结束录制，不能拿 VOD 当直播续录；
 * - null：暂时拿不到地址（详情未返回 / 网络错误），交给主进程按“无人应答”回到旧地址重试；
 * - 其它：仍在直播中的源地址。
 */
export function resolveRecordSourceUrl(
  view: { review: boolean, playStreamPath: string },
  source: string,
): string | null {
  if (isEndedLiveDetail(view, source))
    return ''
  return view.playStreamPath || null
}

/** 电台轮播切换间隔（毫秒）：接口缺省或非法时回退 5 秒 */
export function normalizeCarouselTime(raw: number | string | undefined | null): number {
  if (raw === undefined || raw === null || raw === '')
    return 5000
  const parsed = Number.parseInt(String(raw))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5000
}

/** 电台轮播图列表：有 carousels 时逐个转 URL，否则回退封面单张；非电台模式返回空数组。toSourceUrl 由调用方注入 */
export function resolveCarouselImages(
  isRadio: boolean,
  carousels: string[] | undefined,
  coverPath: string,
  toSourceUrl: (url: string) => string,
): string[] {
  if (!isRadio)
    return []
  if (carousels?.length)
    return carousels.map(toSourceUrl)
  return coverPath ? [toSourceUrl(coverPath)] : []
}

/**
 * 重试决策：未达上限返回下一次尝试序号；已达上限返回 null，由调用方查状态判是否下播。
 */
export function nextRetryAttempt(current: number, maxRetries: number): number | null {
  return current < maxRetries ? current + 1 : null
}

/**
 * 播放饥饿采样：结构匹配媒体元素，单测用普通对象即可构造，不依赖 DOM 类型。
 */
export interface PlaybackProgressSample {
  paused: boolean
  ended: boolean
  currentTime: number
  /** 最后一段已缓冲区间的结束时刻；无缓冲时为 0 */
  bufferedEnd: number
}

/** 两次采样之间 currentTime 差小于该值即视为「画面没动」（1s 采样周期的 5%） */
export const PLAYBACK_FROZEN_EPSILON_SECONDS = 0.05

/** 从媒体元素读取饥饿判定所需的采样（纯读取，无副作用） */
export function readPlaybackProgress(media: {
  paused: boolean
  ended: boolean
  currentTime: number
  buffered: { length: number, end: (index: number) => number }
}): PlaybackProgressSample {
  const { buffered } = media
  return {
    paused: media.paused,
    ended: media.ended,
    currentTime: media.currentTime,
    bufferedEnd: buffered.length > 0 ? buffered.end(buffered.length - 1) : 0,
  }
}

/**
 * 两次采样之间是否处于「该播却没播」的饥饿态。
 *
 * 判据只用 currentTime 是否前进：readyState / 前向缓冲都不稳（追帧与 seek 会让缓冲
 * 短暂见底但位置仍在动）；反过来位置冻住时无论成因是供给断还是解码卡死，都只能重建。
 * 冻结即上报，具体成因交调用方日志。
 */
export function isPlaybackStarving(
  previous: PlaybackProgressSample,
  next: PlaybackProgressSample,
): boolean {
  // 用户暂停 / 已 ended / 尚未起播（起播由播放器组件的 15s 看门狗负责）都不算饥饿
  if (next.paused || next.ended || next.currentTime <= 0)
    return false
  return Math.abs(next.currentTime - previous.currentTime) < PLAYBACK_FROZEN_EPSILON_SECONDS
}

/** 加载失败的来源：流本身 / 首次详情 / 本地网络断开 */
export type LoadFailureKind = 'stream' | 'detail' | 'offline'

/** 失败卡文案；三种来源共用一张卡 */
export interface LoadFailureView {
  title: string
  hint: string
  action: string
}

const LOAD_FAILURE_VIEWS: Record<LoadFailureKind, LoadFailureView> = {
  stream: {
    title: '直播暂时无法加载',
    hint: '主播推流或网络可能暂时异常，稍后可以重试',
    action: '重试',
  },
  detail: {
    title: '直播暂时无法加载',
    hint: '无法获取直播信息，请检查网络后重试',
    action: '重试',
  },
  offline: {
    title: '网络连接已断开',
    hint: '网络恢复后将自动重新连接',
    action: '立即重试',
  },
}

/** 失败态 → 卡片文案；新增来源只需在此登记取值 */
export function describeLoadFailure(kind: LoadFailureKind): LoadFailureView {
  return LOAD_FAILURE_VIEWS[kind]
}
