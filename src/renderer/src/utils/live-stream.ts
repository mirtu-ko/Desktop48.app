/**
 * 直播播放纯函数集合：无副作用，不碰 DOM / IPC / ElMessage；类型导入不产生运行时依赖。
 * 对应单测见 test/live-stream.test.ts（测试即用法文档）。
 */
import type { BilibiliLiveErrorInfo } from '@common/bilibili-rooms'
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

/**
 * B 站实际画质上限：请求画质被服务端降级（如匿名请求原画只返回 250）时，
 * 说明该档位及以上当前不可用；上限只降不升，避免切到低档后把不可用档位重新放出来。
 */
export function resolveBilibiliQnCap(
  previousCap: number | null,
  requestedQn: number,
  actualQn: number | null,
): number | null {
  if (actualQn === null || !Number.isFinite(actualQn) || actualQn <= 0)
    return previousCap
  if (requestedQn > 0 && actualQn < requestedQn)
    return previousCap === null ? actualQn : Math.min(previousCap, actualQn)
  return previousCap
}

/** 该画质档位是否超过当前实际可用上限（超过即置灰不可选） */
export function isBilibiliQnUnavailable(qn: number, cap: number | null): boolean {
  return cap !== null && qn > cap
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

/** 将 IPC 返回的业务错误还原为渲染层错误。 */
export class BilibiliStreamError extends Error {
  readonly code: BilibiliLiveErrorInfo['code']
  readonly retryAt?: number

  constructor(info: BilibiliLiveErrorInfo) {
    const message = info.code === 'not_live'
      ? LIVE_ENDED_MESSAGE
      : info.code === 'not_found' ? LIVE_REMOVED_MESSAGE : info.message
    super(message)
    this.name = 'BilibiliStreamError'
    this.code = info.code
    this.retryAt = info.retryAt
  }
}

const NON_RETRYABLE_STREAM_ERROR_RE = /回放生成中|该成员直播已被删除|\bnot_live\b|\bnot_found\b|未开播|未找到对应的\s*B\s*站直播间/

/** 流重试分类：下播/不存在属于终态，不消耗重试预算；风控/网络等临时错误继续重试 */
export function isRetryableStreamError(error: unknown): boolean {
  if (error instanceof BilibiliStreamError)
    return error.code !== 'not_live' && error.code !== 'not_found'
  const message = error instanceof Error ? error.message : String(error ?? '')
  return !NON_RETRYABLE_STREAM_ERROR_RE.test(message)
}

const RISK_COOLDOWN_HINT_RE = /约\s*(\d+)\s*秒后重试/
const RISK_ERROR_RE = /风控|api_risk|HTTP\s*412|\b412\b/

/** B 站 API 风控错误（主进程会附带剩余冷却秒数）；用于加载提示显示冷却倒计时 */
export function isRiskCooldownError(error: unknown): boolean {
  if (error instanceof BilibiliStreamError)
    return error.code === 'api_risk'
  const message = error instanceof Error ? error.message : String(error ?? '')
  return RISK_COOLDOWN_HINT_RE.test(message) || RISK_ERROR_RE.test(message)
}

/**
 * 从错误里取风控冷却需要等待的时长。B 站业务错误使用主进程返回的截止时间，
 * 其他来源沿用文案识别，缺少倒计时数字时使用默认冷却时长。
 */
export function getRiskRetryDelayMs(error: unknown): number | null {
  if (error instanceof BilibiliStreamError)
    return error.code === 'api_risk' ? Math.max(0, (error.retryAt ?? Date.now() + 60_000) - Date.now()) : null
  const message = error instanceof Error ? error.message : String(error ?? '')
  const match = RISK_COOLDOWN_HINT_RE.exec(message)
  if (match) {
    const seconds = Number(match[1])
    if (Number.isFinite(seconds) && seconds > 0)
      return seconds * 1000
  }
  if (RISK_ERROR_RE.test(message))
    return 60_000
  return null
}

/**
 * 临时错误的退避节奏：
 * - 风控（api_risk / HTTP 412）：等待主进程返回的冷却剩余时长（无数字时 60s），
 *   确保重试跨过冷却窗口
 * - 网络错误：baseDelayMs 起指数退避（上限 15s）
 * - 其他错误：保持原固定 retryDelayMs，兼容既有交互与测试
 */
export function getStreamRetryDelay(error: unknown, attempt: number, baseDelayMs = 2000): number {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const step = Math.max(0, attempt - 1)
  const riskDelay = getRiskRetryDelayMs(error)
  if (riskDelay !== null)
    return riskDelay
  const isNetworkError = error instanceof BilibiliStreamError
    ? error.code === 'network'
    : /网络|超时|timeout|network|failed to fetch|fetch failed/i.test(message)
  if (isNetworkError)
    return Math.min(15_000, baseDelayMs * 2 ** step)
  return baseDelayMs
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
