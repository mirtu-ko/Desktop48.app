import type { PocketChatStatus } from '@renderer/services/pocket-chatroom'
import type { LiveAnnouncement, PocketChatMessage, PocketCohostUser, PocketDisableNotice, PocketEntryBanner, PocketGiftEffect, PocketRankUser, SelfEchoClaim } from '@renderer/utils/pocket-chat-message'
import { useLiveDanmakuOverlay } from '@renderer/composables/use-danmaku-overlay'
import { connectPocketChatroom, disconnectPocketChatroom, sendPocketBarrage } from '@renderer/services/pocket-chatroom'
import { ensurePocketAuthState, pocketAccountKey, pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog } from '@renderer/utils/debug'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { isSelfEcho } from '@renderer/utils/pocket-chat-message'
import { trackEvent } from '@renderer/utils/umami'
import { useIntervalFn } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { onScopeDispose, ref, watch } from 'vue'

/** 气泡回收节拍：展示时长是秒级，250ms 足够跟手 */
const OVERLAY_TICK_MS = 250
/** 自发弹幕的回推去重窗口：服务端若把自己发的消息回推，在此时长内认领（判据见 isSelfEcho） */
const SELF_ECHO_TTL_MS = 10_000

/** 进场特效横幅事件（由 LiveEntryEffectBanner 串行播放 PAG 横幅动效） */
export interface PocketEntryEffectEvent {
  nick: string
  text: string
  avatar?: string
  level?: number
  decorations?: PocketChatMessage['decorations']
  entry: PocketEntryBanner
}

/**
 * 直播弹幕：订阅主进程下发的 B 站弹幕与口袋48聊天室消息，统一投放到左下角常驻滚动互动层。
 * 不做延迟补偿 —— 48 官方源的画面比 B 站推送更早，到手即投放才对得齐；失败静默降级，只提示一次。
 */
export function useLiveDanmaku(options: {
  /** B 站房间号；undefined = 个人直播，无此源 */
  roomId: () => number | undefined
  /** 真 liveId（非聊天室 ID）：消息扩展里的 liveId 串扰过滤要用它 */
  liveId?: () => string
  /** 口袋聊天室 ID；undefined/空串 = 无口袋源（未登录 / 公演 / 回放） */
  pocketRoomId?: () => string | undefined
  onAnnouncement?: (announcement: LiveAnnouncement) => void
  onPocketReconnected?: () => void
  /** 是否开启弹幕 */
  enabled: () => boolean
  /** 互动榜单（LIVEUPDATE）：路由到右上角面板，不进气泡层；空数组 = 清空 */
  onRank?: (users: PocketRankUser[]) => void
  /** 多成员连麦贡献值（MICROPHONE_CONNECTION_SCORE）：路由到互动榜，不进气泡层；空数组 = 清空 */
  onCohost?: (users: PocketCohostUser[]) => void
  /** 全屏礼物特效（PRESENT_FULLSCREEN_TWO 的 PAG 包）：宿主做全屏动画层；礼物气泡照常入流 */
  onGiftEffect?: (effect: PocketGiftEffect) => void
  /** 进场特效横幅（携带 liveIntoPromptIosUrl/AndroidUrl 的进场事件）：宿主播放横幅动效；进场气泡照常入流 */
  onEntryEffect?: (event: PocketEntryEffectEvent) => void
  /** LIVEUPDATE 实时字段（在线人数 / 累计礼物流水），与榜单同报文 */
  onLiveUpdate?: (update: { online?: number, allMoney?: number }) => void
  /** 被禁言/拉黑（DISABLE_SPEAK）：宿主门控后按 op 动作 */
  onDisableSpeak?: (notice: PocketDisableNotice) => void
  /** 主播下播（CLOSELIVE）：宿主立即关播 */
  onLiveEnd?: () => void
  /** 连麦/PK 换流（INFORM_PULL_STREAM）：宿主拉详情重建流 */
  onLiveRestream?: () => void
}) {
  let trimAllowed = true
  const { items: danmakuItems, history: danmakuHistory, push, tick, trim, reset } = useLiveDanmakuOverlay({
    canTrim: () => trimAllowed,
  })

  function setTrimAllowed(allowed: boolean) {
    trimAllowed = allowed
    if (allowed)
      trim()
  }

  /** 会话起点（毫秒）：把墙钟折成引擎认得的秒数轴 */
  let originMs = 0
  /** 当前已订阅的房间号；undefined = 未订阅 */
  let activeRoomId: number | undefined
  /** 当前已连接的口袋聊天室 ID；空串 = 未连接 */
  let activePocketRoomId = ''
  /** 口袋连接状态：发送入口据此置灰 */
  const pocketStatus = ref<PocketChatStatus>('disconnected')
  let unsubscribe: (() => void) | null = null
  // 口袋会话归 service 层按聊天室在册管理（connect/disconnect 配对）；本模块不持句柄——
  // 持句柄 + 异步建立曾出现双订阅与永驻连接
  /** 累计收到条数：与主进程的同名计数对照，两个数不一致就说明丢在 IPC 或房间过滤上 */
  let receivedCount = 0
  let pocketReceivedCount = 0

  const nowSeconds = () => (originMs === 0 ? 0 : (Date.now() - originMs) / 1000)

  const { pause: pauseOverlay, resume: resumeOverlay } = useIntervalFn(
    () => tick(nowSeconds()),
    OVERLAY_TICK_MS,
    { immediate: false },
  )

  // 弹幕吞吐采样（仅开发模式）：每条消息都打日志会淹没终端且自身拖慢渲染，这里每 5s 汇总一行
  let prevBiliPerf = 0
  let prevPocketPerf = 0
  const perfSampler = startPerfSampler('live-danmaku', {
    enabled: () => activeRoomId !== undefined || activePocketRoomId !== '',
    extra: (elapsedMs) => {
      const biliDelta = Math.max(0, receivedCount - prevBiliPerf)
      const pocketDelta = Math.max(0, pocketReceivedCount - prevPocketPerf)
      prevBiliPerf = receivedCount
      prevPocketPerf = pocketReceivedCount
      const sec = Math.max(elapsedMs, 1) / 1000
      return {
        roomId: activeRoomId ?? 0,
        chatroomId: activePocketRoomId || '',
        biliTotal: receivedCount,
        pocketTotal: pocketReceivedCount,
        biliRate: Number((biliDelta / sec).toFixed(1)),
        pocketRate: Number((pocketDelta / sec).toFixed(1)),
        bubbles: danmakuItems.value.length,
      }
    },
  })

  /** 口袋弹幕的降级提示只弹一次：重连是常态，反复打扰没有信息量 */
  let pocketWarned = false
  let pocketConnectedTracked = false

  /** 弹幕源连接结果（每场每源一条） */
  function trackDanmakuConnect(source: 'bili' | 'pocket' | 'vod', result: 'ok' | 'fail') {
    trackEvent('danmaku:connect', { source, result })
  }

  /**
   * 刚发出、已乐观上屏的弹幕。云信上行只保证服务端收下，回推与否不由本端决定：
   * 回推到达时认领并丢弃，免得同一条上屏两次。
   */
  const pendingSelfEcho: Array<SelfEchoClaim & { expireAt: number }> = []

  /** 命中去重窗口内的自发回推即返回 true（并消费掉这条记录） */
  function consumeSelfEcho(message: PocketChatMessage): boolean {
    const now = Date.now()
    for (let i = 0; i < pendingSelfEcho.length; i++) {
      const claim = pendingSelfEcho[i]
      if (claim.expireAt <= now) {
        pendingSelfEcho.splice(i, 1)
        i--
        continue
      }
      if (!isSelfEcho(message, claim))
        continue
      pendingSelfEcho.splice(i, 1)
      return true
    }
    return false
  }

  function stopPocket() {
    // 按当前房间断开：在途/已建会话都由 service 层在册管理，destroy 幂等
    if (activePocketRoomId) {
      disconnectPocketChatroom(activePocketRoomId)
      reset()
    }
    activePocketRoomId = ''
    pocketStatus.value = 'disconnected'
    pocketReceivedCount = 0
    // 换场后旧房间的待认领记录作废：正文相同不代表是同一条
    pendingSelfEcho.length = 0
    // 重新起会话时重置提示：用户手动重开值得再被告知一次
    pocketWarned = false
    pocketConnectedTracked = false
    // 会话停了榜单清空，避免换场显示上一场的榜单
    options.onRank?.([])
    options.onCohost?.([])
  }

  function startPocket(roomId: string) {
    // 未登录不开口袋弹幕：IM 凭据在主进程必失败，省一次往返
    if (!ensurePocketAuthState().loggedIn)
      return
    stopPocket()
    activePocketRoomId = roomId
    pocketReceivedCount = 0
    // 同房间重建复用在册会话（不双订阅）；失败只走 onStatus，不抛错
    connectPocketChatroom({
      chatroomId: roomId,
      // 锚点必须是真 liveId：传聊天室 ID 会比不过消息扩展里的 liveId，整条流被丢光
      liveId: options.liveId?.() || '',
      onStatus: (status, message) => {
        if (activePocketRoomId !== roomId)
          return
        const reconnected = status === 'connected' && pocketStatus.value === 'reconnecting'
        pocketStatus.value = status
        if (reconnected)
          options.onPocketReconnected?.()
        if (import.meta.env.DEV)
          debugLog('live', `口袋弹幕: ${status}`, message || '')
        if (status === 'connected' && !pocketConnectedTracked) {
          pocketConnectedTracked = true
          trackDanmakuConnect('pocket', 'ok')
        }
        if (status === 'disconnected' && !pocketWarned && pocketReceivedCount === 0) {
          pocketWarned = true
          // 从未收到消息就断开才算失败；收到过再断属正常收摊
          trackDanmakuConnect('pocket', 'fail')
          ElMessage.warning('口袋互动消息暂时连不上，不影响直播播放')
        }
      },
      onMessage: (message) => {
        if (message.announcement) {
          if (activePocketRoomId === roomId)
            options.onAnnouncement?.(message.announcement)
          return
        }
        // 榜单消息单独路由：右上角榜单面板，不进气泡层。
        // 实时字段与榜单同报文但可独立变化：无榜单时也要下发在线人数
        if (message.kind === 'rank') {
          if (message.rankUsers?.length)
            options.onRank?.(message.rankUsers)
          if (message.liveOnline !== undefined || message.liveAllMoney !== undefined)
            options.onLiveUpdate?.({ online: message.liveOnline, allMoney: message.liveAllMoney })
          return
        }
        // 多成员连麦贡献值：同样只路由到互动榜，不进气泡层
        if (message.kind === 'cohost') {
          options.onCohost?.(message.cohostUsers ?? [])
          return
        }
        // 禁言/拉黑：宿主门控后提示并按 op 动作，气泡层不展示
        if (message.kind === 'system' && message.disableSpeak) {
          options.onDisableSpeak?.(message.disableSpeak)
          return
        }
        // 下播 / 换流信号：宿主关播或重建流，气泡层不展示
        if (message.kind === 'system' && (message.liveEnd || message.liveRestream)) {
          if (message.liveEnd)
            options.onLiveEnd?.()
          else
            options.onLiveRestream?.()
          return
        }
        pocketReceivedCount++
        if (import.meta.env.DEV)
          debugLog('live', `口袋弹幕: 投放 #${pocketReceivedCount} [${message.kind}] Lv${message.level ?? '?'} ${message.nick}: ${message.text}`)
        // 自发回推已乐观上屏过，认领后丢弃，避免重复
        if (message.kind === 'barrage' && consumeSelfEcho(message))
          return
        // 全屏礼物特效：宿主播放 PAG 动画层；礼物气泡仍照常入弹幕流
        if (message.giftEffect)
          options.onGiftEffect?.(message.giftEffect)
        // 进场特效横幅：携带特效包 zip 时通知宿主播放 PAG 横幅动效；进场气泡仍照常入弹幕流
        if (message.entry && (message.entry.iosUrl || message.entry.androidUrl)) {
          options.onEntryEffect?.({
            nick: message.nick,
            text: message.text,
            avatar: message.avatar,
            level: message.level,
            decorations: message.decorations,
            entry: message.entry,
          })
        }
        // 互动消息统一「作者前缀 + 动作正文」；礼物/系统的作者名按类型着色，等级随作者名显示
        push(message.text, message.nick, nowSeconds(), {
          tone: message.kind === 'gift' ? 'gift' : message.kind === 'system' ? 'system' : undefined,
          level: message.level,
          avatar: message.entry ? message.avatar : undefined,
          entry: message.entry,
          decorations: message.decorations,
        })
      },
    })
  }

  /**
   * 发送弹幕：交给主进程在**已建立**的会话上发（13/6），不在此建连；
   * 会话不在册（弹幕已关 / 未登录 / 换场中）直接拒绝，宿主据此提示。
   */
  async function sendBarrage(content: string): Promise<void> {
    const roomId = activePocketRoomId
    if (!roomId)
      throw new Error('互动消息未连接，请稍后再试')
    const text = content.trim()
    const liveId = options.liveId?.() || ''
    const result = await sendPocketBarrage(roomId, liveId, text)
    if (roomId !== activePocketRoomId || liveId !== (options.liveId?.() || ''))
      return
    // 服务端收下即先上屏：聊天室上行不保证把自己发的消息回推，
    // 只等 13/7 会让「已发送」变成屏幕上什么都没发生。
    // 认领依据记全（消息 ID + 本人口袋 userId）：正文相同不构成「这条是我发的」
    pendingSelfEcho.push({
      uuid: result.uuid,
      userId: pocketAuthState.value.userId,
      text,
      expireAt: Date.now() + SELF_ECHO_TTL_MS,
    })
    const now = nowSeconds()
    push(text, pocketAuthState.value.nickname || '我', now, { isSelf: true })
    // 自发弹幕立刻投放，免得等下一个 250ms 节拍才有反馈
    tick(now)
  }

  function stop() {
    pauseOverlay()
    unsubscribe?.()
    unsubscribe = null
    stopPocket()
    if (activeRoomId !== undefined)
      void window.mainAPI.danmakuStop(activeRoomId)
    activeRoomId = undefined
    originMs = 0
    reset()
  }

  async function start(roomId: number) {
    originMs = Date.now()
    activeRoomId = roomId
    receivedCount = 0
    // 先订阅再握手，免得握手期间到达的弹幕被丢掉
    unsubscribe = window.mainAPI.danmakuBatch((batch) => {
      if (batch.roomId !== activeRoomId) {
        if (import.meta.env.DEV)
          debugLog('live', `B站弹幕: 丢弃批次 roomId=${batch.roomId}（当前 activeRoomId=${activeRoomId}，换场残留）`)
        return
      }
      receivedCount += batch.items.length
      // 可见数取自上一次节拍：push 只入队，所以它反映的是「实际挂在层上的条数」。
      // 热路径，先看门控再拼字符串
      if (import.meta.env.DEV) {
        debugLog(
          'live',
          `B站弹幕: 收到 ${batch.items.length} 条（累计 ${receivedCount}，可见 ${danmakuItems.value.length}）`,
          batch.items.map(item => `${item.username}: ${item.text}${item.emots ? ` [emots×${Object.keys(item.emots).length}]` : ''}`),
        )
      }
      // 整批共用同一投放时刻，下一个节拍一起投放
      const showAt = nowSeconds()
      for (const item of batch.items)
        push(item.text, item.username, showAt, { emots: item.emots })
    })
    resumeOverlay()

    const ok = await window.mainAPI.danmakuStart(roomId)
    // 握手期间可能已切走 / 关窗：本次订阅已被 stop() 撤掉，得把刚登记的会话还回去，否则没人收
    if (activeRoomId !== roomId) {
      if (ok)
        void window.mainAPI.danmakuStop(roomId)
      return
    }
    if (!ok) {
      debugLog('live', `B站弹幕: 房间 ${roomId} 握手失败，关闭弹幕层（不影响直播播放）`)
      trackDanmakuConnect('bili', 'fail')
      stop()
      ElMessage.warning('B 站弹幕暂时连不上，不影响直播播放')
      return
    }
    trackDanmakuConnect('bili', 'ok')
    debugLog('live', `B站弹幕: 房间 ${roomId} 已订阅`)
  }

  /** 房间号或开关变化时对齐订阅状态；两者都没变则不动，避免无谓重连 */
  function sync() {
    const enabled = options.enabled()
    const roomId = enabled ? options.roomId() : undefined
    if (roomId !== activeRoomId) {
      // stop() 会一并清掉口袋会话与气泡层（换场语义）；下方 pocket 分支随后重建
      stop()
      if (roomId !== undefined)
        void start(roomId)
    }
    // 口袋源独立对齐：B 站源缺失（个人直播）时仍要建会话，故不并入 stop()。
    // 登录态是前置条件：未登录不起会话，退出登录停掉旧会话（watch 触发）
    const pocketRoomId = enabled && pocketAuthState.value.loggedIn ? (options.pocketRoomId?.() || '') : ''
    if (pocketRoomId !== activePocketRoomId) {
      stopPocket()
      if (pocketRoomId)
        startPocket(pocketRoomId)
    }
    // 气泡层时钟与节拍跟「任一弹幕源活跃」走，不能只跟 B 站源：个人直播没有 B 站房间，
    // 只跟 B 站会让 originMs 恒 0、口袋消息全堆在 pending 里永不上屏
    if (roomId !== undefined || pocketRoomId) {
      if (originMs === 0)
        originMs = Date.now()
      resumeOverlay()
    }
    else {
      pauseOverlay()
      reset()
    }
  }

  watch([
    options.roomId,
    () => options.pocketRoomId?.() || '',
    options.enabled,
    // 用账号指纹（含 accountId）统一判定会话变化：换 token / 换号都必须断开旧聊天室会话
    () => pocketAccountKey(pocketAuthState.value),
  ], ([, , , account], [, , , previousAccount]) => {
    if (activePocketRoomId && account !== previousAccount)
      stopPocket()
    sync()
  })
  // onScopeDispose 而非 onUnmounted：裸 effectScope 也能清理，便于单测
  onScopeDispose(() => {
    perfSampler.stop()
    stop()
  })

  sync()

  // stop 暴露给宿主：下播进结束态时主动收摊，不等卸载
  return { danmakuItems, danmakuHistory, stop, sendBarrage, pocketStatus, setTrimAllowed }
}
