import type { LiveDetailView } from '@renderer/services/live-detail'
import type { Ref } from 'vue'
import { loadLiveDetail } from '@renderer/services/live-detail'
import { ensurePocketAuthState, pocketAccountKey, pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog } from '@renderer/utils/debug'
import {
  buildPlaybackUrl,
  isEndedLiveDetail,
  isLiveEndedMessage,
  isLiveRemovedMessage,
  resolveCarouselImages,
} from '@renderer/utils/live-stream'
import Tools from '@renderer/utils/tools'
import { ElMessage } from 'element-plus'
import { ref, watch } from 'vue'

/**
 * 直播会话：详情获取 + 本地 HTTP-FLV 会话生命周期（创建/停止/重启）。
 * 分工（播放器 = use-live-player，重试 = use-stream-retry，由 LivePlayer.vue 编排）与完整链路见
 * docs/live-playback-pipeline.md。
 *
 * 两个方向相反的「地址」不要搞混：
 * - LiveDetailView.playStreamPath = rtmp:// 远程源，喂主进程 FFmpeg
 * - localPlaybackUrl              = http://127.0.0.1 本地地址，喂 mpegts
 */
export function useLiveSession(options: {
  liveId: () => string
  /** 数据源：user = getLiveOne，open = getOpenLiveOne */
  source: () => string
  /** open 模式的顶部头像（公演封面 URL） */
  avatarUrl: () => string
  /** 首帧加载态封面兜底（相对或完整 URL）：详情返回前先展示背景图 */
  coverUrl?: () => string
  isRadio: () => boolean
  /** 卸载标记：置位后一切异步回包直接丢弃 */
  isDisposed: Ref<boolean>
  /** 头像上抛给浮窗头部（fp-bar） */
  onAvatar: (avatarUrl: string) => void
  /** 详情携带的在线人数上抛（首帧；实时值走 IM LIVEUPDATE 推送） */
  onOnlineNum: (num: number) => void
  /** 本场已下播：by=detail 详情转回放 / error 业务文案，宿主进结束卡 */
  onEnded: (by: 'detail' | 'error') => void
  /** 直播已被删除/下架：列表刷新 + 关闭浮窗 */
  onUnavailable: () => void
  /** 详情临时失败：宿主进加载失败卡，不再静默转圈 */
  onSessionError: (error: unknown) => void
  /** 每次重建流前调用：宿主在此销毁播放器/复位媒体/清重试计时器 */
  onBeforeRebuild: () => void
  /** 会话启动时调用：宿主在此复位重试计数与 loading 态 */
  onSessionStart: () => void
}) {
  /** 本地 HTTP-FLV 播放地址（带 ?t= 与 ?r=），播放器的唯一数据源 */
  const localPlaybackUrl = ref('')
  /** 已在主进程注册的会话标识（即 liveId）；空串 = 无会话 */
  const activeSessionLiveId = ref('')
  /** 流重启序号：拼进播放地址，防止同 URL 复用旧连接 */
  const streamRestartToken = ref(0)
  const coverImage = ref(Tools.sourceUrl(options.coverUrl?.() || (options.source() === 'open' ? options.avatarUrl() : '')))
  const realName = ref('')
  const userAvatar = ref('')
  /** 口袋聊天室 ID：口袋互动弹幕的会话锚点；空串 = 无（公演/回放/已结束） */
  const chatroomId = ref('')
  /** 房主 userId：禁言/拉黑通知比对管理员操作者用；换场必须清空防串场 */
  const ownerUserId = ref('')
  /** 当前会话在用的远程 RTMP 地址：换流信号时比对用（连麦时地址主体不变、token 变） */
  const activeRtmpUrl = ref('')
  const carousels = ref<string[]>([])
  const carouselTime = ref(5000)

  // 递增令牌：每次重启换新 id，旧会话的异步回包凭 id 失效
  let activeStreamRequestId = 0

  function applyLiveDetail(view: LiveDetailView) {
    if (view.coverUrl)
      coverImage.value = view.coverUrl
    chatroomId.value = view.chatroomId || ''
    ownerUserId.value = view.ownerUserId || ''
    // 电台无轮播图时回退封面单张（resolveCarouselImages 的既定契约）
    carousels.value = resolveCarouselImages(
      options.isRadio(),
      view.carouselImages,
      view.coverUrl,
      url => Tools.sourceUrl(url),
    )
    carouselTime.value = view.carouselTime
    realName.value = view.realName
    userAvatar.value = view.userAvatar
    options.onAvatar(userAvatar.value)
    // 上游未带在线人数时不回调（open 公演接口恒不带）
    if (view.onlineNum !== undefined)
      options.onOnlineNum(view.onlineNum)
  }

  /**
   * 取详情并归一成 LiveDetailView（open 走公演接口，user 走个人直播接口）。
   * 返回的 playStreamPath 是**远程 rtmp 地址**（不是本地播放地址）；异常原样上抛，由调用方判业务错误后关窗或进结束态。
   * fetchOptions.silent = 后台轮询，失败不弹提示。
   */
  async function fetchLiveDetail(fetchOptions?: { silent?: boolean }): Promise<LiveDetailView> {
    const source = options.source() === 'open' ? 'open' : 'user'
    debugLog('live', `②拉详情: source=${source} → ${source === 'open' ? 'openLive 接口（多档清晰度数组，需选流）' : 'getLiveOne 接口（单档 rtmp 地址）'}`, `liveId=${options.liveId()}`)
    const view = await loadLiveDetail({
      liveId: options.liveId(),
      source,
      stream: 'live',
      avatarUrl: options.avatarUrl(),
      silent: fetchOptions?.silent,
    })
    debugLog('live', `②拉详情: 归一结果 streamType=${view.streamType ?? '单档'} cover=${view.coverUrl ? '有' : '无'}`, view)
    return view
  }

  /**
   * 补拉聊天室 ID：渲染层 getLiveOne 不带登录 token，服务端不返回 chatroomId（roomId 恒 0），
   * 详情归一后必须用主进程带 token 的接口再取；未登录返回空串（登录后由 watch 重试）。
   */
  async function refreshChatroomId() {
    if (options.source() === 'open')
      return
    const liveId = options.liveId()
    if (!liveId || options.isDisposed.value)
      return
    // 触发登录态镜像初始化：未登录返回空串，登录到达后由下方 watch 重试
    ensurePocketAuthState()
    try {
      const id = await window.mainAPI.pocketGetChatroomId(liveId)
      if (id && !options.isDisposed.value && liveId === options.liveId())
        chatroomId.value = id
    }
    catch (error) {
      debugLog('live', '口袋聊天室 ID 获取失败:', error)
    }
  }

  // 登录态 / 账号晚于直播打开（浮窗冷启动 + 异步读凭证）或中途切换时，按当前身份重取聊天室 ID
  watch(() => pocketAccountKey(pocketAuthState.value), (account, previousAccount) => {
    if (account === previousAccount)
      return
    // 新身份的聊天室 ID 尚未确认前，不沿用上一个账号的会话锚点
    chatroomId.value = ''
    if (pocketAuthState.value.loggedIn)
      void refreshChatroomId()
  })

  /** 停掉当前会话并等主进程确认（重建前调用，确保旧 FFmpeg 已退出） */
  async function stopCurrentLiveStream() {
    const currentLiveId = activeSessionLiveId.value
    if (!currentLiveId)
      return
    activeSessionLiveId.value = ''
    debugLog('live', `session 停止当前直播会话: ${currentLiveId}`)
    try {
      // ★ 跨进程：preload/index.ts → main/stream.ts 的 'stopLiveStream' handler
      await window.mainAPI.stopLiveStream(currentLiveId)
    }
    catch (err) {
      console.error('停止直播流失败:', err)
    }
  }

  async function startLiveStream(rtmpUrl: string, requestId: number) {
    // 主进程失败（如本地流媒体服务端口全部被占用）在这里显式提示：
    // 这条链路不经过 apis.ts 的 request()，没有统一兜底弹窗
    let result
    try {
      // ★ 跨进程：preload/index.ts → main/stream.ts 的 'createLiveStream' handler。
      // 主进程只登记 { liveId → rtmpUrl } 并返回本地地址，此时 FFmpeg 尚未启动；
      // 真正 spawn 发生在播放器 GET 这个地址时（见 main/http-server.ts）
      result = await window.mainAPI.createLiveStream(rtmpUrl, options.liveId())
    }
    catch (err: any) {
      ElMessage.error(err?.message || '创建直播流失败')
      throw err
    }

    // 等待期间组件已卸载 / 又发起了更新的一次重启：本次结果作废，顺手把刚登记的会话撤掉
    if (options.isDisposed.value || requestId !== activeStreamRequestId) {
      debugLog('live', `session 会话回包已过期（liveId=${result.liveId || options.liveId()}），撤销刚登记的会话`)
      try {
        // ★ 跨进程：同上 'stopLiveStream' handler
        await window.mainAPI.stopLiveStream(result.liveId || options.liveId())
      }
      catch (err) {
        console.error('关闭过期直播流失败:', err)
      }
      return false
    }

    activeSessionLiveId.value = result.liveId
    // 写入即触发 LivePlayer 的 watch 重建播放器
    localPlaybackUrl.value = buildPlaybackUrl(result.url, streamRestartToken.value)
    debugLog('live', `session 本地播放地址已就绪: ${localPlaybackUrl.value}`)
    return true
  }

  /** 首次进入 / 重试恢复：按最新 RTMP 地址重建本地会话 */
  async function restartLiveStream(rtmpUrl: string) {
    const requestId = ++activeStreamRequestId
    debugLog('live', `session 重建直播流（第 ${streamRestartToken.value + 1} 次）, rtmp=${rtmpUrl}`)
    activeRtmpUrl.value = rtmpUrl
    options.onBeforeRebuild()
    await stopCurrentLiveStream()
    if (options.isDisposed.value || requestId !== activeStreamRequestId)
      return false
    streamRestartToken.value++
    return await startLiveStream(rtmpUrl, requestId)
  }

  /** 会话入口：拉详情 → 同步界面 → 开本地转流；失败按下播 / 下架 / 临时故障分流 */
  async function getLiveOne() {
    options.onSessionStart()
    try {
      const data = await fetchLiveDetail()
      debugLog('live', `②拉详情: 直播详情 -> data`, data)
      if (options.isDisposed.value)
        return
      // 详情已转回放态 = 本场下播：不能把 VOD 地址喂给转流会话
      if (isEndedLiveDetail(data, options.source())) {
        options.onEnded('detail')
        return
      }
      applyLiveDetail(data)
      // 无可用地址：不喂给 createLiveStream（主进程会拒空串并弹错）
      if (!data.playStreamPath) {
        debugLog('live', `②拉详情: liveId=${options.liveId()} 未返回可用播放地址`)
        options.onSessionError(new Error('未获取到直播播放地址'))
        return
      }
      void refreshChatroomId()
      await restartLiveStream(data.playStreamPath)
    }
    catch (error: any) {
      console.error('getLiveOne()', error)
      // 临时故障不关窗；「回放生成中」= 本场刚下播（request() 也不为它弹提示），走结束卡。
      // 其余业务错误由 apis.ts 的 request() 统一弹窗，这里不重复弹。
      if (error instanceof Error && isLiveEndedMessage(error.message))
        options.onEnded('error')
      else if (error instanceof Error && isLiveRemovedMessage(error.message))
        options.onUnavailable()
      else
        options.onSessionError(error)
    }
  }

  /** 重试耗尽 / 组件卸载时：停止当前流并清空会话 */
  function stopStreamNow() {
    const currentLiveId = activeSessionLiveId.value
    if (!currentLiveId)
      return
    activeSessionLiveId.value = ''
    debugLog('live', `session 最终停流: ${currentLiveId}（重试耗尽或组件卸载）`)
    // ★ 跨进程：同上 'stopLiveStream'。卸载路径上不 await：调用方（onUnmounted）是同步的，失败只记日志
    window.mainAPI.stopLiveStream(currentLiveId).catch((err) => {
      console.error('停止直播流失败:', err)
    })
  }

  /** 组件卸载：置位 disposed、令牌失效、停流。后续所有异步回包都会被丢弃 */
  function dispose() {
    options.isDisposed.value = true
    activeStreamRequestId++
    stopStreamNow()
  }

  return {
    localPlaybackUrl,
    coverImage,
    realName,
    carousels,
    carouselTime,
    chatroomId,
    ownerUserId,
    activeRtmpUrl,
    fetchLiveDetail,
    applyLiveDetail,
    refreshChatroomId,
    getLiveOne,
    restartLiveStream,
    stopStreamNow,
    dispose,
  }
}
