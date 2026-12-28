import type { LiveSource } from '@common/float-window'
import type { LiveDetailView } from '@renderer/services/live-detail'
import type { LoadFailureKind } from '@renderer/utils/live-stream'
import type { Ref } from 'vue'
import { isShowLive } from '@renderer/composables/use-show-actions'
import { useStreamRetry } from '@renderer/composables/use-stream-retry'
import Apis from '@renderer/services/apis'
import { debugLog } from '@renderer/utils/debug'
import {
  describeLoadFailure,
  getStreamRetryDelay,
  isEndedLiveDetail,
  isLiveEndedMessage,
  isLiveRemovedMessage,
  isRetryableStreamError,
  isRiskCooldownError,
} from '@renderer/utils/live-stream'
import { trackEvent } from '@renderer/utils/umami'
import { useIntervalFn, useOnline } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { computed, onScopeDispose, ref, watch } from 'vue'

/** 起播看门狗超时：15s 未出画且无 ERROR 事件时自动重建一次 */
export const STALL_TIMEOUT_MS = 15_000

export interface LiveRecoverySessionAdapter {
  fetchLiveDetail: (options?: { silent?: boolean, syncAnnouncement?: boolean }) => Promise<LiveDetailView>
  applyLiveDetail: (view: LiveDetailView) => void
  refreshLiveRoom: () => Promise<void>
  restartLiveStream: (rtmpUrl: string) => Promise<boolean>
  stopStreamNow: () => void
}

export interface LiveRecoveryPlayerAdapter {
  setupPlayer: (path: string) => boolean
  destroyPlayer: () => void
  resetMediaElement: () => void
}

export interface BilibiliProbeResult {
  ok: true
  session: { liveId: string }
}

export interface BilibiliProbeFailure {
  ok: false
  error: { code: string }
}

export interface UseLiveRecoveryOptions {
  liveId: () => string
  source: () => LiveSource
  bilibiliRoomId: () => number | undefined
  realName: Ref<string>
  chatroomId: Ref<string>
  activeRtmpUrl: Ref<string>
  preferredBilibiliQn: Ref<number | null>
  activeStreamSource: Ref<'pocket' | 'bilibili'>
  mediaLoading: Ref<boolean>
  liveEnded: Ref<boolean>
  isDisposed: Ref<boolean>
  /** 可选注入网络在线状态（缺省使用 useOnline()，便于纯 Node 单测） */
  isOnline?: Ref<boolean>
  session: LiveRecoverySessionAdapter
  player: LiveRecoveryPlayerAdapter
  refreshLiveStatus: (force?: boolean) => Promise<Array<{ liveId: string | number }>>
  /** 开放公演状态复核函数（缺省走 Apis.openLives） */
  openLives?: (groupId: number, next: string, record: boolean, options?: { silent?: boolean }) => Promise<{ liveList?: Array<{ liveId: string | number, status: number }> }>
  /** B 站开播状态探测（缺省走 window.mainAPI） */
  probeBilibiliRoom?: (roomId: number, liveId: string, qn?: number) => Promise<BilibiliProbeResult | BilibiliProbeFailure>
  stopBilibiliProbeSession?: (liveId: string) => void
  onEnded: (by: 'detail' | 'error' | 'list') => void
  onUnavailable: () => void
  releaseSleepBlocker: () => void
}

/**
 * 直播播放恢复状态机：
 * 统一编排断流重试（useStreamRetry）、15s 起播看门狗、B 站风控冷却倒计时、
 * 离线短路与联网自动重连、连麦换流重建、以及重试耗尽后的三源下播复核。
 */
export function useLiveRecovery(options: UseLiveRecoveryOptions) {
  const {
    mediaLoading,
    liveEnded,
    isDisposed,
    session,
    player,
  } = options

  const isOnline = options.isOnline ?? useOnline()
  /** 加载失败的唯一状态源：所有失败路径都走 markLoadFailed，按来源决定文案与恢复方式 */
  const loadFailureKind = ref<LoadFailureKind | null>(null)
  const loadFailed = computed(() => loadFailureKind.value !== null)
  const loadFailure = computed(() => loadFailureKind.value ? describeLoadFailure(loadFailureKind.value) : null)
  /** 耗尽后的状态查询只跑一次：查询在途时拦住新到的 ERROR 事件 */
  let confirmingEnding = false

  const retry = useStreamRetry({
    // 结束态后不再安排任何重试：停流触发的错误事件与在途 attempt 都必须失效
    isDisposed: () => isDisposed.value || liveEnded.value,
    mediaLoading,
    attempt: recoverStream,
    onExhausted: handleRetryExhausted,
    // 下播/不存在直接终止；风控/网络按退避时长重试
    shouldRetry: isRetryableStreamError,
    getDelayMs: (attempt, error) => getStreamRetryDelay(error, attempt),
  })

  // ── B 站风控冷却倒计时 ──────────────────────────────────────────
  const retryCountdownNow = ref(Date.now())
  const retryCountdown = useIntervalFn(() => {
    retryCountdownNow.value = Date.now()
  }, 1000, { immediate: false, immediateCallback: true })
  const riskRetryAt = computed(() => isRiskCooldownError(retry.lastError.value) ? retry.nextRetryAt.value : null)

  watch(riskRetryAt, (retryAt) => {
    retryCountdown.pause()
    if (retryAt === null)
      return
    stopStallTimer()
    retryCountdown.resume()
  }, { immediate: true })

  const riskRetrySeconds = computed(() => {
    const retryAt = riskRetryAt.value
    if (retryAt === null)
      return null
    return Math.max(1, Math.ceil((retryAt - retryCountdownNow.value) / 1000))
  })

  // ── 起播看门狗 ──────────────────────────────────────────────────
  const stallRecovering = ref(false)
  let stallRetries = 0
  let stallTimer: ReturnType<typeof setTimeout> | null = null

  function stopStallTimer() {
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
  }

  /** 离线时任何来源都归一为 offline，等网络恢复自动重建；同一来源重复进入不重复上报 */
  function markLoadFailed(kind: LoadFailureKind) {
    if (liveEnded.value || isDisposed.value)
      return
    const resolved: LoadFailureKind = isOnline.value ? kind : 'offline'
    if (loadFailureKind.value === resolved)
      return
    loadFailureKind.value = resolved
    stopStallTimer()
    retry.clearTimer()
    options.releaseSleepBlocker()
    trackEvent('live:load-failed', { by: resolved, source: options.source() })
    debugLog('live', `①直播:加载失败（${resolved}），交出失败卡`)
  }

  function clearLoadFailure() {
    loadFailureKind.value = null
  }

  /** 离线时的恢复尝试与状态查询都注定失败：直接进离线卡，省掉必然失败的请求 */
  function shortCircuitIfOffline(): boolean {
    if (isOnline.value)
      return false
    markLoadFailed('offline')
    return true
  }

  watch(isOnline, (online) => {
    if (liveEnded.value || isDisposed.value)
      return
    if (!online)
      markLoadFailed('offline')
    else if (loadFailureKind.value === 'offline')
      void retryAfterStall()
  })

  /** 首次会话失败时让重试链接手（B 站源网络/风控错误） */
  function scheduleSessionRetry(error?: unknown) {
    retry.schedule(error)
  }

  /** 每次挂载播放器都重新计时（首播 / 重建），出画即撤销 */
  function armStallWatchdog() {
    stopStallTimer()
    if (isDisposed.value || liveEnded.value || loadFailed.value || riskRetryAt.value !== null)
      return
    stallTimer = setTimeout(() => {
      stallTimer = null
      // ERROR 重试链的每次重建都会重新计时，正常出画则直接撤销；
      // 这里只兜住「既没出画也没任何错误事件」的静默卡顿
      if (!mediaLoading.value || liveEnded.value || loadFailed.value || isDisposed.value)
        return
      trackEvent('live:stall', { starName: options.realName.value, phase: stallRetries === 0 ? 'first' : 'after-rebuild' })
      if (stallRetries >= 1) {
        markLoadFailed('stream')
        return
      }
      stallRetries += 1
      stallRecovering.value = true
      debugLog('live', '①直播:起播超时，自动重建直播流')
      void recoverStream().catch((error) => {
        debugLog('live', `①直播:起播重建失败 ${error}`)
        if (isRiskCooldownError(error))
          scheduleSessionRetry(error)
        else
          markLoadFailed('stream')
      })
    }, STALL_TIMEOUT_MS)
  }

  /** 加载态三档文案：首播 / 断流重连（含风控冷却倒计时） / 起播慢 */
  const loadingView = computed(() => {
    if (riskRetrySeconds.value !== null)
      return { label: '正在重新连接', hint: `B 站风控冷却中，约 ${riskRetrySeconds.value} 秒后重试` }
    if (retry.retryCount.value > 0)
      return { label: '正在重新连接', hint: '直播画面中断，正在恢复…' }
    if (stallRecovering.value)
      return { label: '加载较慢', hint: '正在重新连接直播源…' }
    return { label: '正在加载直播', hint: '连接直播源中，请稍候' }
  })

  /** 失败卡上的手动重试：清状态后完整重建一次，看门狗随之重新计时 */
  async function retryAfterStall() {
    clearLoadFailure()
    stallRecovering.value = false
    stallRetries = 0
    // 耗尽后的重试预算要归零，否则下一次 ERROR 一进 schedule() 就又耗尽
    retry.reset()
    mediaLoading.value = true
    try {
      await recoverStream()
    }
    catch (error) {
      debugLog('live', `①直播:手动重试失败 ${error}`)
      if (isRiskCooldownError(error))
        scheduleSessionRetry(error)
      else
        markLoadFailed('stream')
    }
  }

  async function refreshAndRebuildStream(mode: 'recover' | 'restream') {
    const source = options.source()
    if (mode === 'recover') {
      // 详情请求和流解析期间由恢复链负责，旧播放器的起播计时器到此结束。
      stopStallTimer()
      if (shortCircuitIfOffline())
        return
      debugLog('live', `①直播:重试恢复尝试（第 ${retry.retryCount.value + 1} 次）`)
    }
    else {
      debugLog('live', '①直播:收到换流信号（连麦/PK），拉详情换 token 重建流')
      mediaLoading.value = true
    }

    try {
      const data = await session.fetchLiveDetail({ syncAnnouncement: true })
      // 拉详情期间可能已进结束态（CLOSELIVE 与断流常结伴而来）：此时再重建就是把停掉的流拉回来
      if (isDisposed.value || liveEnded.value)
        return
      // 详情已转回放态：不能再把 VOD 地址喂给直播转流链
      if (isEndedLiveDetail(data, source)) {
        debugLog('live', mode === 'recover' ? '①直播:详情已转为回放，判定本场下播' : '①直播:换流时详情已转为回放，判定本场下播')
        options.onEnded('detail')
        return
      }
      session.applyLiveDetail(data)
      if (!data.playStreamPath && source === 'user') {
        if (mode === 'recover') {
          debugLog('live', '①直播:重试时未返回可用播放地址')
          throw new Error('未获取到直播播放地址')
        }
        debugLog('live', '①直播:换流时未返回可用播放地址，转重试链兜底')
        retry.schedule()
        return
      }
      if (!options.chatroomId.value)
        void session.refreshLiveRoom()
      if (mode === 'restream' && source !== 'bilibili' && data.playStreamPath && data.playStreamPath === options.activeRtmpUrl.value) {
        debugLog('live', '①直播:换流信号但详情地址未变，跳过重建')
        mediaLoading.value = false
        return
      }
      // 公演 B 站源可能没有 48 源地址（空串），仍交给会话按配置尝试 B 站后再回落
      const started = await session.restartLiveStream(data.playStreamPath)
      if (!started && !data.playStreamPath) {
        if (mode === 'recover')
          throw new Error('未获取到直播播放地址')
        debugLog('live', '①直播:换流时未返回可用播放地址，转重试链兜底')
        retry.schedule()
      }
    }
    catch (error) {
      // 下播瞬间回放尚未生成：进结束卡；内容被删除才关窗
      if (error instanceof Error && isLiveEndedMessage(error.message)) {
        debugLog('live', `①直播:${mode === 'recover' ? '重试' : '换流'}时详情反馈「${error.message}」，判定本场下播`)
        options.onEnded('error')
        return
      }
      if (error instanceof Error && isLiveRemovedMessage(error.message)) {
        debugLog('live', `①直播:${mode === 'recover' ? '重试' : '换流'}时详情反馈「${error.message}」，关闭直播窗口`)
        session.stopStreamNow()
        options.onUnavailable()
        return
      }
      if (mode === 'recover')
        throw error
      // 换流期间详情失败不关窗（可能是瞬时抖动）：交给断流重试链兜底
      debugLog('live', `①直播:换流重建失败，转重试链兜底 ${error}`)
      retry.schedule()
    }
  }

  async function recoverStream() {
    await refreshAndRebuildStream('recover')
  }

  /** 连麦/PK 换流信号（INFORM_PULL_STREAM）：拉详情拿新 token 重建本地会话；地址没变则跳过 */
  async function handleLiveRestream() {
    await refreshAndRebuildStream('restream')
  }

  function rebuildMedia() {
    debugLog('live', '①直播:重建流前清理（重试计时器/播放器实例/媒体元素）')
    stopStallTimer()
    retry.clearTimer()
    player.destroyPlayer()
    player.resetMediaElement()
  }

  /** 挂载播放器；环境不支持 HTTP-FLV 时统一在此提示 */
  function mountPlayer(path: string) {
    if (!player.setupPlayer(path)) {
      ElMessage.error('当前环境不支持 HTTP-FLV 直播播放')
      return
    }
    // 空地址时播放器并未挂载，等真正拿到本地 FLV 地址再开始计时
    if (path)
      armStallWatchdog()
  }

  function handleStreamError(reason: string, isNetwork: boolean) {
    // 结束态、失败卡、状态查询在途都不再驱动自动重试
    if (liveEnded.value || loadFailed.value || confirmingEnding)
      return
    trackEvent('player:error', {
      type: 'live',
      network: isNetwork ? 'net' : 'other',
      starName: options.realName.value,
      liveId: options.liveId(),
      source: options.source(),
      stream: options.activeStreamSource.value,
    })
    if (isNetwork) {
      debugLog('live', `①直播:网络错误（${reason}），保持 loading 并重试`)
      mediaLoading.value = true
    }
    else {
      debugLog('live', `①直播:致命错误（${reason}），先销毁播放器再重试`)
      player.destroyPlayer()
      mediaLoading.value = false
    }
    retry.schedule()
  }

  function resetOnCanPlay() {
    stopStallTimer()
    stallRecovering.value = false
    clearLoadFailure()
    stallRetries = 0
    retry.markRecovered()
  }

  /** 重试耗尽：查进行中列表 / B 站房间状态确认是否下播，否则报告加载失败 */
  function handleRetryExhausted() {
    if (confirmingEnding || loadFailed.value)
      return
    confirmingEnding = true
    void confirmExhaustedEnding()
  }

  async function confirmExhaustedEnding() {
    const epoch = retry.retryCount.value
    const isStale = () => retry.retryCount.value !== epoch || liveEnded.value || isDisposed.value
    const source = options.source()
    const liveId = options.liveId()
    const bilibiliRoomId = options.bilibiliRoomId()
    const openLives = options.openLives ?? ((groupId, next, record, reqOpts) => Apis.openLives(groupId, next, record, reqOpts))
    const probeBilibili = options.probeBilibiliRoom ?? ((roomId, id, qn) =>
      window.mainAPI.createBilibiliLiveStream(roomId, id, true, qn))
    const stopProbe = options.stopBilibiliProbeSession ?? (id => void window.mainAPI.stopLiveStream(id))

    try {
      if (shortCircuitIfOffline())
        return
      debugLog('live', `①直播:重试耗尽（${retry.retryCount.value} 次），核对直播状态`)
      if (source === 'user') {
        try {
          const ongoing = await options.refreshLiveStatus(true)
          if (isStale())
            return
          if (!ongoing.some(item => String(item.liveId) === String(liveId))) {
            debugLog('live', '①直播:进行中列表已无本场，判定下播')
            options.onEnded('list')
            return
          }
          debugLog('live', '①直播:本场仍在进行中列表，按加载失败处理')
        }
        catch (error) {
          debugLog('live', `①直播:直播状态查询失败，按加载失败处理 ${error}`)
        }
      }
      else if (source === 'open') {
        try {
          const content = await openLives(0, '0', false, { silent: true })
          if (isStale())
            return
          const matched = (content.liveList || []).find(item => String(item.liveId) === String(liveId))
          if (!matched || !isShowLive(matched)) {
            debugLog('live', '①直播:开放公演列表已无本场进行中公演，判定下播')
            options.onEnded('list')
            return
          }
          debugLog('live', '①直播:本场公演仍在进行中，按加载失败处理')
        }
        catch (error) {
          debugLog('live', `①直播:开放公演状态查询失败，按加载失败处理 ${error}`)
        }
      }
      else if (source === 'bilibili' && bilibiliRoomId) {
        try {
          const res = await probeBilibili(bilibiliRoomId, liveId, options.preferredBilibiliQn.value ?? undefined)
          if (isStale()) {
            if (res.ok)
              stopProbe(res.session.liveId)
            return
          }
          if (!res.ok) {
            if (res.error.code === 'not_live') {
              debugLog('live', '①直播:B 站房间已下播，判定本场下播')
              options.onEnded('list')
              return
            }
            if (res.error.code === 'not_found') {
              debugLog('live', '①直播:B 站房间不存在，关闭直播窗口')
              session.stopStreamNow()
              options.onUnavailable()
              return
            }
          }
          else {
            // 仍在开播但拉流耗尽：撤掉探测登记的会话，避免残留无播放器消费的会话
            stopProbe(res.session.liveId)
            debugLog('live', '①直播:B 站房间仍在开播，按加载失败处理')
          }
        }
        catch (error) {
          debugLog('live', `①直播:B 站房间状态查询失败，按加载失败处理 ${error}`)
        }
      }
      if (isStale())
        return
      markLoadFailed('stream')
    }
    finally {
      confirmingEnding = false
    }
  }

  function disposeRecovery() {
    stopStallTimer()
    retry.clearTimer()
    retryCountdown.pause()
  }

  onScopeDispose(disposeRecovery)

  return {
    retry,
    loadFailureKind,
    loadFailed,
    loadFailure,
    loadingView,
    riskRetrySeconds,
    armStallWatchdog,
    stopStallTimer,
    markLoadFailed,
    clearLoadFailure,
    recoverStream,
    handleLiveRestream,
    retryAfterStall,
    handleStreamError,
    rebuildMedia,
    mountPlayer,
    scheduleSessionRetry,
    resetOnCanPlay,
    disposeRecovery,
  }
}
