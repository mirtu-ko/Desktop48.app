import type { BilibiliLiveQuality, BilibiliRoomHint } from '@common/bilibili-rooms'
import type { LiveSource } from '@common/float-window'
import type { LiveDetailView } from '@renderer/services/live-detail'
import type { Ref } from 'vue'
import { DEFAULT_BILIBILI_LIVE_QN, formatBilibiliQnLabel } from '@common/bilibili-rooms'
import { loadLiveDetail } from '@renderer/services/live-detail'
import { ensurePocketAuthState, pocketAccountKey, pocketAuthState } from '@renderer/stores/pocket-auth'
import { pickBilibiliRoom } from '@renderer/utils/bilibili-room'
import { debugLog } from '@renderer/utils/debug'
import {
  BilibiliStreamError,
  buildPlaybackUrl,
  isEndedLiveDetail,
  isLiveEndedMessage,
  isLiveRemovedMessage,
  resolveBilibiliQnCap,
  resolveCarouselImages,
} from '@renderer/utils/live-stream'
import Tools from '@renderer/utils/tools'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { ref, watch } from 'vue'
import { useLiveAnnouncement } from './use-live-announcement'

async function createBilibiliLiveStream(roomId: number, liveId: string, forceRefresh: boolean, qn?: number) {
  const result = await window.mainAPI.createBilibiliLiveStream(roomId, liveId, forceRefresh, qn)
  if (!result.ok)
    throw new BilibiliStreamError(result.error)
  return result.session
}

/** 官方直播间信息强制刷新最小间隔：避免恢复/重试时连续绕过主进程 5 分钟缓存 */
const BILIBILI_ROOM_FORCE_INTERVAL_MS = 30_000
let lastBilibiliRoomForceAt = 0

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
  /** 数据源：user = getLiveOne，open = getOpenLiveOne，bilibili = B 站关注直播间 */
  source: () => LiveSource
  /** 公演匹配线索：仅 open 源有；用于优先解析 B 站官方直播间视频源 */
  bilibiliHint?: () => BilibiliRoomHint | undefined
  /** source=bilibili 时对应的 B 站房间号（跳转标题匹配，直接拉流） */
  bilibiliRoomId?: () => number | undefined
  /** 主播/房间显示名：B 站关注源没有 48 详情，用它填充 realName（结束卡/埋点） */
  nickname?: () => string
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
  const notice = useLiveAnnouncement(options.liveId)
  watch(options.liveId, () => {
    chatroomId.value = ''
  }, { flush: 'sync' })
  /** 房主 userId（getLiveOne 详情携带）：禁言/拉黑通知门控比对管理员操作者用；换场必须清空防串场 */
  const ownerUserId = ref('')
  /** 当前会话在用的远程 RTMP 地址：换流信号时比对用（连麦时地址主体不变、token 变） */
  const activeRtmpUrl = ref('')
  /** 当前实际播放源：pocket = 48 官方流；bilibili = B 站直播间（公演 B 站优先时） */
  const activeStreamSource = ref<'pocket' | 'bilibili'>('pocket')
  /** B 站会话实际画质 qn（服务端 current_qn，可能低于请求画质；非 B 站源为 null） */
  const activeBilibiliQn = ref<number | null>(null)
  /** 当前 B 站房间可选画质（主进程从 accept_qn/current_qn 解析，降序） */
  const activeBilibiliQualities = ref<BilibiliLiveQuality[]>([])
  /** 当前实际可用画质上限：服务端降级（如匿名请求原画只返回 250）时记为实际 qn，高于它的档位置灰 */
  const bilibiliMaxAvailableQn = ref<number | null>(null)
  /** 用户偏好画质：null = 自动（请求默认原画，由服务端决定实际档） */
  const preferredBilibiliQn = ref<number | null>(null)
  /** 当前 B 站房间号（画质切换时复用，避免每次重新匹配房间） */
  const activeBilibiliRoomId = ref<number | null>(null)
  const carousels = ref<string[]>([])
  const carouselTime = ref(5000)

  // 递增令牌：每次重启换新 id，旧会话的异步回包凭 id 失效
  let activeStreamRequestId = 0

  function normalizeBilibiliQualities(result: { qn?: number, qualities?: BilibiliLiveQuality[] }): BilibiliLiveQuality[] {
    const seen = new Set<number>()
    const list: BilibiliLiveQuality[] = []
    for (const item of result.qualities ?? []) {
      if (!Number.isInteger(item?.qn) || item.qn <= 0 || seen.has(item.qn))
        continue
      seen.add(item.qn)
      list.push({ qn: item.qn, label: item.label || formatBilibiliQnLabel(item.qn) })
    }
    if (list.length === 0 && typeof result.qn === 'number' && result.qn > 0)
      list.push({ qn: result.qn, label: formatBilibiliQnLabel(result.qn) })
    return list.sort((a, b) => b.qn - a.qn)
  }

  function applyBilibiliSession(result: { liveId: string, url: string, qn?: number, qualities?: BilibiliLiveQuality[] }, roomId: number) {
    activeSessionLiveId.value = result.liveId
    activeStreamSource.value = 'bilibili'
    activeBilibiliRoomId.value = roomId
    activeBilibiliQn.value = result.qn ?? null
    bilibiliMaxAvailableQn.value = resolveBilibiliQnCap(
      bilibiliMaxAvailableQn.value,
      preferredBilibiliQn.value ?? DEFAULT_BILIBILI_LIVE_QN,
      result.qn ?? null,
    )
    activeBilibiliQualities.value = normalizeBilibiliQualities(result)
    localPlaybackUrl.value = buildPlaybackUrl(result.url, streamRestartToken.value)
  }

  function clearBilibiliState() {
    activeBilibiliRoomId.value = null
    activeBilibiliQn.value = null
    activeBilibiliQualities.value = []
    bilibiliMaxAvailableQn.value = null
  }

  function applyLiveDetail(view: LiveDetailView) {
    if (view.coverUrl)
      coverImage.value = view.coverUrl
    // 同场换流、重试的游客详情可能缺少房间 ID，保留登录补拉的连接以继续接收公告。
    if (view.chatroomId)
      chatroomId.value = view.chatroomId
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
  async function fetchLiveDetail(fetchOptions?: { silent?: boolean, syncAnnouncement?: boolean }): Promise<LiveDetailView> {
    if (options.source() === 'bilibili') {
      // B 站关注直播间：不查 48 详情/聊天室，直接用浮窗载荷合成详情视图
      const cover = options.coverUrl?.() || options.avatarUrl() || ''
      return {
        liveId: options.liveId(),
        playStreamPath: '',
        coverUrl: cover,
        realName: options.nickname?.() || '',
        userAvatar: options.avatarUrl() || '',
        carouselImages: [],
        carouselTime: 5000,
        barrageUrl: '',
        review: false,
        liveType: 1,
      }
    }
    const source = options.source() === 'open' ? 'open' : 'user'
    // 只有进房、重试和换流同步公告，录制取址与人数轮询不改变公告状态。
    const applyAnnouncement = source === 'user' && fetchOptions?.syncAnnouncement ? notice.beginDetail() : undefined
    debugLog('live', `②拉详情: source=${source} → ${source === 'open' ? 'openLive 接口（多档清晰度数组，需选流）' : 'getLiveOne 接口（单档 rtmp 地址）'}`, `liveId=${options.liveId()}`)
    const view = await loadLiveDetail({
      liveId: options.liveId(),
      source,
      stream: 'live',
      avatarUrl: options.avatarUrl(),
      silent: fetchOptions?.silent,
    })
    if (applyAnnouncement && !options.isDisposed.value && !isEndedLiveDetail(view, source))
      applyAnnouncement(view.announcement)
    debugLog('live', `②拉详情: 归一结果 streamType=${view.streamType ?? '单档'} cover=${view.coverUrl ? '有' : '无'}`, view)
    return view
  }

  /**
   * 补拉聊天室 ID 和直播公告。
   * 渲染层 getLiveOne 不带登录 token，服务端不返回 chatroomId（roomId 恒 0），
   * 所以详情归一后必须用主进程带 token 的接口再取一次；未登录返回 null（登录后由 watch 重试）。
   */
  async function refreshLiveRoom() {
    if (options.source() === 'open' || options.source() === 'bilibili')
      return
    const liveId = options.liveId()
    if (!liveId || options.isDisposed.value)
      return
    // 触发登录态镜像初始化：未登录时主进程返回 null，等真实登录态到达后由下方 watch 重试
    ensurePocketAuthState()
    try {
      const account = pocketAccountKey(pocketAuthState.value)
      const applyAnnouncement = notice.beginDetail()
      const room = await window.mainAPI.pocketGetLiveRoom(liveId)
      if (!room || options.isDisposed.value || liveId !== options.liveId() || account !== pocketAccountKey(pocketAuthState.value))
        return
      if (room.chatroomId)
        chatroomId.value = room.chatroomId
      applyAnnouncement(room.announcement)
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
      void refreshLiveRoom()
  })

  /** 停掉当前会话并等主进程确认（重建前调用，确保旧 FFmpeg 已退出） */
  async function stopCurrentLiveStream() {
    const currentLiveId = activeSessionLiveId.value
    if (!currentLiveId)
      return
    activeSessionLiveId.value = ''
    clearBilibiliState()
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
    activeBilibiliQn.value = null
    activeBilibiliQualities.value = []
    activeBilibiliRoomId.value = null
    // 写入即触发 LivePlayer 的 watch 重建播放器
    localPlaybackUrl.value = buildPlaybackUrl(result.url, streamRestartToken.value)
    debugLog('live', `session 本地播放地址已就绪: ${localPlaybackUrl.value}`)
    return true
  }

  /**
   * 公演 + 设置选择「B 站优先」时：匹配官方直播间（仅直播中 liveStatus===1），解析 playurl 并登记 B 站会话。
   * 任何失败都静默回落 48 源，不弹窗；forceRefresh=true 时强制重解析 CDN 地址（恢复/重试用）。
   */
  async function tryStartBilibiliStream(requestId: number, forceRefresh: boolean): Promise<boolean> {
    if (options.source() !== 'open')
      return false
    try {
      const preference = await window.mainAPI.getConfig('showLiveSource')
      if (preference !== 'bilibili')
        return false
      if (options.isDisposed.value || requestId !== activeStreamRequestId)
        return false
      const hint = options.bilibiliHint?.()
      if (!hint) {
        trackEvent('bilibili:source', { result: 'fallback', reason: 'no_hint' })
        return false
      }
      const now = Date.now()
      const forceRooms = forceRefresh && now - lastBilibiliRoomForceAt >= BILIBILI_ROOM_FORCE_INTERVAL_MS
      if (forceRooms)
        lastBilibiliRoomForceAt = now
      const infos = await window.mainAPI.bilibiliRoomInfos(forceRooms)
      if (options.isDisposed.value || requestId !== activeStreamRequestId)
        return false
      const roomId = pickBilibiliRoom(infos, hint, { liveOnly: true })
      if (roomId === undefined) {
        debugLog('live', 'B站直播源: 未匹配到直播中的官方房间，回落 48 源')
        trackEvent('bilibili:source', { result: 'fallback', reason: 'no_room' })
        return false
      }
      let result
      try {
        result = await createBilibiliLiveStream(roomId, options.liveId(), forceRefresh, preferredBilibiliQn.value ?? undefined)
      }
      catch (err: any) {
        debugLog('live', `B站直播源: 拉流失败（roomId=${roomId}），回落 48 源: ${err?.message || err}`)
        if (!options.isDisposed.value && requestId === activeStreamRequestId) {
          trackEvent('bilibili:source', {
            result: 'fallback',
            reason: 'stream_error',
            code: err instanceof BilibiliStreamError ? err.code : 'unknown',
          })
        }
        return false
      }
      if (options.isDisposed.value || requestId !== activeStreamRequestId) {
        try {
          await window.mainAPI.stopLiveStream(result.liveId || options.liveId())
        }
        catch (err) {
          console.error('关闭过期的 B 站直播流失败:', err)
        }
        return false
      }
      applyBilibiliSession(result, roomId)
      trackEvent('bilibili:source', { result: 'ok' })
      debugLog('live', `B站直播源就绪: roomId=${roomId}, liveId=${result.liveId}, qn=${result.qn ?? '未知'}`)
      return true
    }
    catch (err: any) {
      debugLog('live', `B站直播源: 解析失败，回落 48 源: ${err?.message || err}`)
      if (!options.isDisposed.value && requestId === activeStreamRequestId)
        trackEvent('bilibili:source', { result: 'fallback', reason: 'api_error' })
      return false
    }
  }

  /** 直接连接 B 站关注直播间：不回落 48 源，失败按业务文案归一后抛出 */
  async function startBilibiliRoomStream(roomId: number, requestId: number, forceRefresh: boolean): Promise<boolean> {
    const result = await createBilibiliLiveStream(roomId, options.liveId(), forceRefresh, preferredBilibiliQn.value ?? undefined)
    if (options.isDisposed.value || requestId !== activeStreamRequestId) {
      try {
        await window.mainAPI.stopLiveStream(result.liveId || options.liveId())
      }
      catch (err) {
        console.error('关闭过期的 B 站直播流失败:', err)
      }
      return false
    }
    applyBilibiliSession(result, roomId)
    debugLog('live', `B站关注直播源就绪: roomId=${roomId}, liveId=${result.liveId}, qn=${result.qn ?? '未知'}`)
    return true
  }

  /**
   * 切换 B 站画质：先用独立临时 liveId 在主进程解析并登记新会话，成功后才替换当前播放地址、
   * 停掉旧会话；解析/建流失败时保持旧流继续播放（不销毁播放器、不改画质状态）。
   * @param preferredQn 目标画质；null 表示自动（让服务端决定实际档位）
   */
  async function switchBilibiliQuality(preferredQn: number | null): Promise<boolean> {
    if (activeStreamSource.value !== 'bilibili')
      return false
    const roomId = activeBilibiliRoomId.value ?? options.bilibiliRoomId?.()
    if (!roomId)
      throw new Error('未获取到 B 站直播间号')
    if (preferredQn !== null && (!Number.isInteger(preferredQn) || preferredQn <= 0))
      throw new Error('无效的 B 站直播画质')
    if (preferredBilibiliQn.value === preferredQn && activeSessionLiveId.value)
      return true

    const requestId = ++activeStreamRequestId
    const tempLiveId = `${options.liveId()}-q${preferredQn ?? 'auto'}-${Date.now().toString(36)}`
    const result = await createBilibiliLiveStream(roomId, tempLiveId, false, preferredQn ?? undefined)

    if (options.isDisposed.value || requestId !== activeStreamRequestId) {
      try {
        await window.mainAPI.stopLiveStream(result.liveId || tempLiveId)
      }
      catch (err) {
        console.error('关闭过期的 B 站直播流失败:', err)
      }
      return false
    }

    const previousLiveId = activeSessionLiveId.value
    // 新会话已成功建立：销毁旧播放器（不触发重试），再替换为新的本地 FLV 地址
    options.onBeforeRebuild()
    preferredBilibiliQn.value = preferredQn
    streamRestartToken.value++
    applyBilibiliSession(result, roomId)
    if (previousLiveId && previousLiveId !== result.liveId) {
      window.mainAPI.stopLiveStream(previousLiveId).catch((err) => {
        console.error('停止旧 B 站直播流失败:', err)
      })
    }
    debugLog('live', `B站画质切换成功: roomId=${roomId}, preferred=${preferredQn ?? '自动'}, qn=${result.qn ?? '未知'}`)
    return true
  }

  /** 首次进入 / 重试恢复：按最新 RTMP 地址重建本地会话（公演 B 站优先时先尝试 B 站源） */
  async function restartLiveStream(rtmpUrl: string) {
    const requestId = ++activeStreamRequestId
    debugLog('live', `session 重建直播流（第 ${streamRestartToken.value + 1} 次）, rtmp=${rtmpUrl}`)
    activeRtmpUrl.value = rtmpUrl
    options.onBeforeRebuild()
    await stopCurrentLiveStream()
    if (options.isDisposed.value || requestId !== activeStreamRequestId)
      return false
    streamRestartToken.value++
    if (options.source() === 'bilibili') {
      const roomId = options.bilibiliRoomId?.()
      if (!roomId) {
        options.onSessionError(new Error('未获取到 B 站直播间号'))
        return false
      }
      return await startBilibiliRoomStream(roomId, requestId, true)
    }
    if (await tryStartBilibiliStream(requestId, true))
      return true
    activeStreamSource.value = 'pocket'
    clearBilibiliState()
    if (!rtmpUrl)
      return false
    return await startLiveStream(rtmpUrl, requestId)
  }

  /** 会话入口：拉详情 → 同步界面 → 开本地转流；失败按下播 / 下架 / 临时故障分流 */
  async function getLiveOne() {
    options.onSessionStart()
    try {
      const data = await fetchLiveDetail({ syncAnnouncement: true })
      debugLog('live', `②拉详情: 直播详情 -> data`, data)
      if (options.isDisposed.value)
        return
      // 详情已转回放态 = 本场下播：不能把 VOD 地址喂给转流会话
      if (isEndedLiveDetail(data, options.source())) {
        options.onEnded('detail')
        return
      }
      applyLiveDetail(data)
      // 无可用地址：48 源不喂空串给 createLiveStream；公演可尝试 B 站源，B 站关注源直接拉流，失败再报错
      if (!data.playStreamPath) {
        debugLog('live', `②拉详情: liveId=${options.liveId()} 未返回可用播放地址`)
        if (options.source() === 'open' || options.source() === 'bilibili') {
          const started = await restartLiveStream('')
          if (!started && !options.isDisposed.value && options.source() === 'open')
            options.onSessionError(new Error('未获取到直播播放地址'))
          return
        }
        options.onSessionError(new Error('未获取到直播播放地址'))
        return
      }
      void refreshLiveRoom()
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
    notice,
    chatroomId,
    ownerUserId,
    activeRtmpUrl,
    activeStreamSource,
    activeBilibiliQn,
    activeBilibiliQualities,
    bilibiliMaxAvailableQn,
    preferredBilibiliQn,
    switchBilibiliQuality,
    fetchLiveDetail,
    applyLiveDetail,
    refreshLiveRoom,
    getLiveOne,
    restartLiveStream,
    stopStreamNow,
    dispose,
  }
}
