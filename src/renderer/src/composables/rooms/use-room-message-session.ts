/**
 * 单频道消息会话、分页/轮询、精华缓存、发言权限与数据源策略。
 *
 * 关键不变量：
 * - 用一等 ChannelSession 对象（shallowRef）与统一 sessionEpoch 收口当前频道状态，消除散装序号；
 * - messageScope 为 WritableComputedRef：用户写入同步触发 onUserScopeChange，
 *   内部 setDefaultScope 仅改 rawScope，无需 suppressScopeReload 布尔锁；
 * - HTTP 轮询源与 DEV QChat 只读历史源统一收敛于 RoomMessagePageSource 策略。
 */
import type { PocketRoomPermission } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ChannelRef, PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode, RoomMessagePageResult, RoomMessagePageSource } from './types'
import { isRoomAccessDeniedError, isRoomRateLimited } from '@common/pocket-room-access'
import { OFFICIAL_POCKET_USER_ID, ROOM_MESSAGE_LIMIT } from '@common/pocket-rooms'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { normalizePocketRoomMessage, normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import { advanceRoomHistoryState, mergeRoomMessageStream, resetHistoryStateAfterTrim, resolveMessageQueryCursor } from '@renderer/utils/room-message-stream'
import { isRoomClosed } from '@renderer/utils/room-status'
import { useIntervalFn } from '@vueuse/core'
import { computed, nextTick, ref, shallowRef } from 'vue'

/** 每 5 秒检查一次是否需要补拉。正常接收推送时不轮询消息接口。 */
const MESSAGE_POLL_MS = 5_000
/** 精华按频道缓存时长（5 分钟） */
const ESSENCE_CACHE_MS = 5 * 60_000
/** 近期访问频道的首屏消息内存缓存上限（LRU，仅当前登录会话有效，切号/登出清空） */
const MESSAGE_CACHE_MAX_ENTRIES = 20

/** 单个打开的频道会话状态 */
export interface ChannelSession {
  channel: ChannelRef
  epoch: number
  readOnlyPreview: boolean
  seenKeys: Set<string>
  historyCursor: number
  historyExcludeId: string
  historyRetryAt: number
  loadingMessages: PocketRoomMessageView[]
  pollFailures: number
  pollRetryAt: number
  poll?: { catchUp: boolean }
  historyMissStreak: number
  needsCatchUp: boolean
}

export interface UseRoomMessageSessionOptions {
  getSelectedUserId: () => number | null
  getViewMode: () => PocketRoomViewMode
  isOfficialAccount: (userId: number | null) => boolean
  isRoomClosed: () => boolean
  isSmallLocked: () => boolean
  messagePollAllowed: () => boolean
  isQChatHealthyForChannel: () => boolean
  getRoomSyncPending: () => boolean
  clearRoomSyncPending: () => void
  onAppendPreview: (text: string, msgTime: number) => void
  onPermissionCleared: (channelId: string) => void
  applyRoomClosure: (userId: number, channelId: string, closed: boolean) => void
  handleAccessDenied: (channel: ChannelRef, error: unknown) => boolean
  onUserScopeChange: () => void
  onClearChatExtra: () => void
  previewSource: RoomMessagePageSource
}

function createHttpMessageSource(): RoomMessagePageSource {
  return {
    supportsAppend: true,
    async fetchPage({ channel, cursor, scope }) {
      const result = await window.mainAPI.pocketGetRoomMessages(channel.channelId, channel.serverId, cursor, scope)
      const views = result.messages
        .map(normalizePocketRoomMessage)
        .filter((item): item is PocketRoomMessageView => item !== null)
      const filtered = scope === 'member'
        ? views.filter(item => item.userId !== OFFICIAL_POCKET_USER_ID)
        : views
      return {
        views: filtered,
        rawCount: result.messages.length,
        nextTime: result.nextTime,
      }
    },
  }
}

export function useRoomMessageSession(options: UseRoomMessageSessionOptions) {
  /** 当前活跃频道会话（shallowRef 保留 channel 对象身份全等判定） */
  const activeSession = shallowRef<ChannelSession | null>(null)
  /** 统一取消代际：clearChat / reloadMessagesForScope / dispose 均递增 */
  let sessionEpoch = 0

  const httpSource = createHttpMessageSource()

  // 仅在已订阅的大房间读取全部消息历史。成员筛选与定期补拉仍由 HTTP 提供。
  const historySource: RoomMessagePageSource = {
    supportsAppend: false,
    async fetchPage(params) {
      const { channel, mode, cursor } = params
      const session = activeSession.value
      const epoch = sessionEpoch
      if (!session || session.channel !== channel)
        return { views: [], rawCount: 0, nextTime: 0 }
      try {
        const history = await window.mainAPI.pocketRoomHistory(
          channel.serverId,
          channel.channelId,
          cursor,
          mode === 'prepend' ? session.historyExcludeId : '',
        )
        if (history && (history.messages.length || mode === 'prepend')) {
          const views = history.messages.map(normalizePocketRoomQChatMessage)
            .filter((view): view is PocketRoomMessageView => !!view)
          return {
            views,
            rawCount: history.messages.length,
            nextTime: history.nextTime,
            excludeId: history.messages.at(-1)?.msgIdServer ?? '',
          }
        }
      }
      catch (error) {
        if (epoch !== sessionEpoch || isRoomAccessDeniedError(error) || /\b403\b|登录已过期|登录状态已变更|房间连接已变更/.test(String(error)))
          throw error
        session.historyRetryAt = Date.now() + 60_000
        debugLog('pocket-rooms', 'QChat 历史暂不可用，改用 HTTP', error)
      }
      if (epoch !== sessionEpoch)
        return { views: [], rawCount: 0, nextTime: 0 }
      return httpSource.fetchPage(params)
    },
  }

  /** 内部消息范围：setDefaultScope 直接改写而不触发重拉 */
  const rawScope = ref<PocketRoomMessageScope>('member')
  const messageScope = computed<PocketRoomMessageScope>({
    get: () => rawScope.value,
    set: (next) => {
      if (rawScope.value === next)
        return
      saveChannelCache()
      rawScope.value = next
      options.onUserScopeChange()
    },
  })

  function setDefaultScope(next: PocketRoomMessageScope): void {
    rawScope.value = next
  }

  /**
   * 消息流用 shallowRef：单条消息对象归一化后不再被修改（删除/合并都是整数组替换），
   * 深度代理只会让模板里每个字段读取都过一层 Proxy。
   */
  const messages = shallowRef<PocketRoomMessageView[]>([])
  const chatStatus = ref<PocketRoomChatStatus>('idle')
  const chatStatusText = ref('')
  const historyExhausted = ref(false)
  const loadingMore = ref(false)
  const historyError = ref('')
  const chatEpoch = ref(0)
  const messageTrimAllowed = ref(true)
  const smallPreviewMode = ref(false)

  const essenceMessages = ref<PocketRoomMessageView[]>([])
  const essenceLoading = ref(false)
  const essenceExhausted = ref(false)
  let essenceCursor = 0
  const essenceCache = new Map<string, { messages: PocketRoomMessageView[], cursor: number, exhausted: boolean, at: number }>()
  /** 近期访问频道的消息缓存（key = serverId:channelId:scope），切回已看房间先秒出再后台刷最新 */
  const messageCache = new Map<string, PocketRoomMessageView[]>()

  /** 被自己删除的消息 id：防止服务端传播延迟内被轮询写回 */
  const deletedMessageIds = new Set<string>()
  /** 当前频道发言权限（room/info 的 userFunction） */
  const roomPermission = ref<PocketRoomPermission | null>(null)
  const canSpeak = computed(() => roomPermission.value?.sendText !== false)
  const canSendGift = computed(() => roomPermission.value?.sendGift === true)
  let permissionChannelId = ''

  function captureEpoch(): number {
    return sessionEpoch
  }

  function isCurrentEpoch(epoch: number): boolean {
    return epoch === sessionEpoch
  }

  function getActiveChannel(): ChannelRef | null {
    return activeSession.value?.channel ?? null
  }

  function beginSession(channel: ChannelRef, readOnlyPreview = false): ChannelSession {
    const session: ChannelSession = {
      channel,
      epoch: sessionEpoch,
      readOnlyPreview,
      seenKeys: new Set(),
      historyCursor: 0,
      historyExcludeId: '',
      historyRetryAt: 0,
      loadingMessages: [],
      historyMissStreak: 0,
      pollFailures: 0,
      pollRetryAt: 0,
      // 首屏 HTTP 返回到窗口加入频道之间有空隙，首次检查时补一次。
      needsCatchUp: true,
    }
    activeSession.value = session
    smallPreviewMode.value = readOnlyPreview
    return session
  }

  function leaveSmallPreview(): void {
    if (!smallPreviewMode.value)
      return
    smallPreviewMode.value = false
    const session = activeSession.value
    if (session)
      session.readOnlyPreview = false
  }

  function resetPollThrottle(): void {
    const session = activeSession.value
    if (session)
      session.needsCatchUp = true
  }

  function cacheKeyOf(channel: ChannelRef, scope: PocketRoomMessageScope = rawScope.value): string {
    return `${channel.serverId}:${channel.channelId}:${scope}`
  }

  function saveChannelCache(): void {
    const session = activeSession.value
    if (!session || session.readOnlyPreview || chatStatus.value !== 'ready' || !messages.value.length)
      return
    const key = cacheKeyOf(session.channel)
    const snapshot = messages.value.slice(-ROOM_MESSAGE_LIMIT)
    messageCache.delete(key)
    messageCache.set(key, snapshot)
    if (messageCache.size > MESSAGE_CACHE_MAX_ENTRIES) {
      const oldest = messageCache.keys().next().value
      if (oldest !== undefined)
        messageCache.delete(oldest)
    }
  }

  function restoreCachedMessages(channel: ChannelRef): boolean {
    const key = cacheKeyOf(channel)
    const cached = messageCache.get(key)
    if (!cached?.length)
      return false
    // LRU 续期
    messageCache.delete(key)
    messageCache.set(key, cached)
    const filtered = deletedMessageIds.size
      ? cached.filter(item => !deletedMessageIds.has(item.id))
      : cached
    if (!filtered.length)
      return false
    // 仅预填视图消息，不写 seenKeys：首屏 replace 回包到达后仍全量以服务端为准并重新登记 seenKeys。
    messages.value = filtered
    chatEpoch.value++
    return true
  }

  function invalidateChannelCache(serverId: string, channelId: string): void {
    essenceCache.delete(`${serverId}:${channelId}`)
    const prefix = `${serverId}:${channelId}:`
    for (const key of messageCache.keys()) {
      if (key.startsWith(prefix))
        messageCache.delete(key)
    }
  }

  function clearChat(): void {
    saveChannelCache()
    smallPreviewMode.value = false
    sessionEpoch++
    activeSession.value = null
    syncMessagePoll()
    messages.value = []
    chatEpoch.value++
    historyExhausted.value = false
    loadingMore.value = false
    historyError.value = ''
    essenceMessages.value = []
    essenceCursor = 0
    essenceExhausted.value = false
    essenceLoading.value = false
    chatStatus.value = 'idle'
    chatStatusText.value = ''
    roomPermission.value = null
    permissionChannelId = ''
    options.onClearChatExtra()
  }

  function clearAccountCaches(): void {
    essenceCache.clear()
    messageCache.clear()
    deletedMessageIds.clear()
  }

  function mergeMessages(incoming: PocketRoomMessageView[], mode: 'replace' | 'prepend' | 'append'): number {
    const session = activeSession.value
    if (session && mode === 'append' && chatStatus.value === 'loading') {
      // 切换消息范围时，先暂存同频道的实时消息，随首屏一起去重排序。
      session.loadingMessages = [...session.loadingMessages, ...incoming].slice(-200)
      return 0
    }
    const seenIds = session?.seenKeys ?? new Set<string>()
    const merged = mergeRoomMessageStream({
      current: messages.value,
      incoming,
      mode,
      seenIds,
      deletedIds: deletedMessageIds,
      trimAllowed: messageTrimAllowed.value,
    })
    if (session) {
      for (const item of merged.fresh)
        session.seenKeys.add(item.id)
      if (merged.trimmed) {
        for (const id of merged.trimmedIds)
          session.seenKeys.delete(id)
        const reset = resetHistoryStateAfterTrim({
          cursor: session.historyCursor,
          missStreak: session.historyMissStreak,
          exhausted: historyExhausted.value,
        })
        session.historyCursor = reset.cursor
        session.historyExcludeId = ''
        session.historyMissStreak = reset.missStreak
        historyExhausted.value = reset.exhausted
      }
    }
    if (mode === 'replace') {
      messages.value = merged.messages
      chatEpoch.value++
      return merged.fresh.length
    }
    if (!merged.fresh.length)
      return 0
    messages.value = merged.messages
    if (mode === 'append' && options.getViewMode() === 'room') {
      const newest = merged.fresh.reduce((a, b) => (a.msgTime >= b.msgTime ? a : b))
      options.onAppendPreview(newest.text, newest.msgTime)
    }
    return merged.fresh.length
  }

  function removeDeletedMessage(messageId: string): void {
    messages.value = messages.value.filter(item => item.id !== messageId)
    activeSession.value?.seenKeys.delete(messageId)
    deletedMessageIds.add(messageId)
  }

  function earliestHeldMsgTime(): number {
    let min = 0
    for (const item of messages.value) {
      if (item.msgTime > 0 && (min === 0 || item.msgTime < min))
        min = item.msgTime
    }
    return min
  }

  async function fetchRoomPage(
    channel: ChannelRef,
    nextTime: number,
    mode: 'replace' | 'prepend' | 'append',
  ): Promise<void> {
    const epoch = sessionEpoch
    const scope = rawScope.value
    const startedAt = performance.now()
    const cursor = resolveMessageQueryCursor(mode, nextTime, earliestHeldMsgTime())
    const session = activeSession.value
    const useHistory = session && mode !== 'append' && scope === 'all' && options.getViewMode() === 'room'
      && options.isQChatHealthyForChannel() && Date.now() >= session.historyRetryAt
      && typeof window.mainAPI.pocketRoomHistory === 'function'
    const source = session?.readOnlyPreview ? options.previewSource : useHistory ? historySource : httpSource
    if (mode === 'append' && !source.supportsAppend)
      return
    const page: RoomMessagePageResult = await source.fetchPage({ channel, mode, cursor, scope })
    if (epoch !== sessionEpoch)
      return
    const ipcDoneAt = performance.now()
    const incoming = mode === 'replace' && session ? page.views.concat(session.loadingMessages.splice(0)) : page.views
    const freshCount = mergeMessages(incoming, mode)
    const mergeDoneAt = performance.now()
    const elapsedMs = Math.round(mergeDoneAt - startedAt)
    const ipcMs = Math.round(ipcDoneAt - startedAt)
    const mergeMs = Math.round(mergeDoneAt - ipcDoneAt)
    const totalAfter = messages.value.length
    const logRenderPerf = () => {
      const renderMs = Math.round(performance.now() - mergeDoneAt)
      if (mode === 'append' && freshCount < 10 && renderMs < 50)
        return
      perfLog('room-render', {
        mode,
        channelId: channel.channelId,
        ipcMs,
        mergeMs,
        renderMs,
        raw: page.rawCount,
        fresh: freshCount,
        total: totalAfter,
        scope,
      })
    }
    void nextTick(() => {
      if (typeof requestAnimationFrame === 'function')
        requestAnimationFrame(logRenderPerf)
      else
        logRenderPerf()
    })
    if (mode === 'append') {
      if (freshCount > 0 || elapsedMs >= 150) {
        perfLog('room-fetch', {
          mode,
          channelId: channel.channelId,
          ms: elapsedMs,
          raw: page.rawCount,
          fresh: freshCount,
          total: totalAfter,
          scope,
          cursor,
        })
      }
      return
    }
    if (session && activeSession.value === session) {
      const nextHistory = advanceRoomHistoryState({
        mode,
        state: {
          cursor: session.historyCursor,
          missStreak: session.historyMissStreak,
          exhausted: historyExhausted.value,
        },
        requestedCursor: cursor,
        responseNextTime: page.nextTime,
        freshCount,
      })
      session.historyCursor = page.excludeId !== undefined ? page.nextTime : nextHistory.cursor
      session.historyExcludeId = page.excludeId ?? ''
      session.historyMissStreak = nextHistory.missStreak
      historyExhausted.value = page.exactExhausted ? page.nextTime === 0 : nextHistory.exhausted || (page.excludeId !== undefined && page.nextTime === 0)
    }
    perfLog('room-fetch', {
      mode,
      channelId: channel.channelId,
      ms: elapsedMs,
      raw: page.rawCount,
      fresh: freshCount,
      total: totalAfter,
      scope,
      cursor,
    })
  }

  async function fetchEssencePage(
    channel: ChannelRef,
    mode: 'replace' | 'more',
  ): Promise<void> {
    const epoch = sessionEpoch
    const cacheKey = `${channel.serverId}:${channel.channelId}`
    if (mode === 'replace') {
      const cached = essenceCache.get(cacheKey)
      if (cached && Date.now() - cached.at < ESSENCE_CACHE_MS) {
        essenceMessages.value = cached.messages
        essenceCursor = cached.cursor
        essenceExhausted.value = cached.exhausted
        essenceLoading.value = false
        return
      }
      essenceMessages.value = []
      essenceCursor = 0
      essenceExhausted.value = false
    }
    essenceLoading.value = true
    try {
      const result = await window.mainAPI.pocketGetRoomEssenceMessages(
        channel.channelId,
        channel.serverId,
        mode === 'more' ? essenceCursor : 0,
      )
      if (epoch !== sessionEpoch)
        return
      const views = result.messages
        .map(normalizePocketRoomMessage)
        .filter((item): item is PocketRoomMessageView => item !== null)
      const existing = new Set(essenceMessages.value.map(item => item.id))
      const fresh = views.filter(item => !existing.has(item.id))
      essenceMessages.value = [...essenceMessages.value, ...fresh].sort((a, b) => b.msgTime - a.msgTime)
      essenceCursor = result.nextTime
      essenceExhausted.value = !result.nextTime
      essenceCache.set(cacheKey, {
        messages: essenceMessages.value,
        cursor: essenceCursor,
        exhausted: essenceExhausted.value,
        at: Date.now(),
      })
    }
    catch (error) {
      if (epoch === sessionEpoch)
        debugLog('pocket-rooms', '精华消息拉取失败（顶部精华条不展示）', error)
    }
    finally {
      if (epoch === sessionEpoch)
        essenceLoading.value = false
    }
  }

  async function loadMoreEssence(): Promise<void> {
    const channel = getActiveChannel()
    if (!channel || essenceLoading.value || essenceExhausted.value)
      return
    await fetchEssencePage(channel, 'more')
  }

  async function loadRoomPermission(userId: number, channelId: string): Promise<void> {
    permissionChannelId = channelId
    roomPermission.value = null
    try {
      const state = await window.mainAPI.pocketInspectRoomChannel(channelId)
      if (permissionChannelId !== channelId)
        return
      if (state.status === 'ok') {
        roomPermission.value = state.permission
        options.onPermissionCleared(channelId)
        options.applyRoomClosure(userId, channelId, options.isOfficialAccount(userId) ? false : state.closed)
        return
      }
      roomPermission.value = null
      const message = state.status === 'gated' ? state.gate.message : state.message
      options.applyRoomClosure(
        userId,
        channelId,
        options.isOfficialAccount(userId) ? false : isRoomClosed(null, message),
      )
    }
    catch (error) {
      if (permissionChannelId === channelId) {
        options.applyRoomClosure(
          userId,
          channelId,
          options.isOfficialAccount(userId)
            ? false
            : isRoomClosed(null, error instanceof Error ? error.message : String(error)),
        )
      }
      debugLog('pocket-rooms', '房间发言权限拉取失败', error)
    }
  }

  const { pause: pauseMessagePoll, resume: resumeMessagePoll } = useIntervalFn(
    () => void pollRoomMessages(),
    MESSAGE_POLL_MS,
    { immediate: false },
  )

  function syncMessagePoll(): void {
    if (options.messagePollAllowed() && activeSession.value && chatStatus.value === 'ready' && !smallPreviewMode.value)
      resumeMessagePoll()
    else
      pauseMessagePoll()
  }

  async function pollRoomMessages(force = false): Promise<void> {
    const session = activeSession.value
    if (!session || chatStatus.value !== 'ready' || options.isRoomClosed() || options.isSmallLocked() || smallPreviewMode.value)
      return
    if (Date.now() < session.pollRetryAt)
      return
    if (session.poll) {
      if (force)
        session.poll.catchUp = true
      return
    }
    if (!force && options.isQChatHealthyForChannel() && !session.needsCatchUp)
      return
    const channel = session.channel
    const poll = { catchUp: false }
    session.poll = poll
    const needsSync = options.getRoomSyncPending()
    session.needsCatchUp = false
    try {
      if (needsSync) {
        const state = await window.mainAPI.pocketInspectRoomChannel(channel.channelId)
        if (activeSession.value !== session || session.poll !== poll)
          return
        if (options.isSmallLocked() || options.isRoomClosed() || !options.messagePollAllowed()) {
          session.needsCatchUp = true
          return
        }
        if (state.status === 'gated') {
          const { kind, status, message } = state.gate
          if (kind !== 'unknown' || status === 403)
            throw new Error('暂无权限访问该频道')
          throw new Error(message || '无法确认房间访问权限')
        }
        if (state.status !== 'ok')
          throw new Error(state.message || '无法确认房间访问权限')
        const permission = state.permission
        if (permission.channelId !== channel.channelId || (permission.serverId && permission.serverId !== channel.serverId))
          throw new Error('无法确认房间访问权限')
      }
      await fetchRoomPage(channel, 0, 'append')
      if (activeSession.value !== session || session.poll !== poll)
        return
      session.pollFailures = 0
      session.pollRetryAt = 0
      if (needsSync && !session.needsCatchUp)
        options.clearRoomSyncPending()
    }
    catch (error) {
      if (activeSession.value !== session || session.poll !== poll || options.handleAccessDenied(channel, error))
        return
      session.needsCatchUp = true
      // 断线、窗口激活与定时补漏共用退避，主进程另按接口执行 Retry-After。
      const base = isRoomRateLimited(error) ? 30_000 : MESSAGE_POLL_MS
      const backoff = base * 2 ** session.pollFailures++
      const jitter = backoff > MESSAGE_POLL_MS ? Math.random() * backoff * 0.2 : 0
      const delay = Math.min(300_000, Math.round(backoff + jitter))
      session.pollRetryAt = Date.now() + delay
      debugLog('pocket-rooms', '房间新消息轮询失败', delay, error)
    }
    finally {
      if (session.poll === poll) {
        session.poll = undefined
        if (poll.catchUp && activeSession.value === session && options.messagePollAllowed())
          void pollRoomMessages(true)
      }
    }
  }

  async function loadMoreHistory(): Promise<void> {
    const session = activeSession.value
    if (!session || chatStatus.value !== 'ready' || loadingMore.value || historyExhausted.value)
      return
    const channel = session.channel
    const epoch = sessionEpoch
    historyError.value = ''
    loadingMore.value = true
    try {
      await fetchRoomPage(channel, session.historyCursor, 'prepend')
    }
    catch (error) {
      if (epoch !== sessionEpoch || options.handleAccessDenied(channel, error))
        return
      historyError.value = (error instanceof Error ? error.message : String(error)) || '历史消息加载失败'
      debugLog('pocket-rooms', '房间历史加载失败', error)
    }
    finally {
      if (epoch === sessionEpoch)
        loadingMore.value = false
    }
  }

  async function reloadMessagesForScope(): Promise<void> {
    const session = activeSession.value
    if (!session)
      return
    const epoch = ++sessionEpoch
    session.epoch = epoch
    session.seenKeys = new Set()
    session.historyCursor = 0
    session.historyExcludeId = ''
    session.historyRetryAt = 0
    session.loadingMessages = []
    session.poll = undefined
    session.historyMissStreak = 0
    essenceLoading.value = false
    historyExhausted.value = false
    loadingMore.value = false
    historyError.value = ''
    chatStatus.value = 'loading'
    pauseMessagePoll()
    chatStatusText.value = ''
    if (!session.readOnlyPreview)
      restoreCachedMessages(session.channel)
    try {
      await fetchRoomPage(session.channel, 0, 'replace')
    }
    catch (error) {
      if (epoch !== sessionEpoch)
        return
      if (options.handleAccessDenied(session.channel, error))
        return
      messages.value = []
      session.seenKeys = new Set()
      chatStatus.value = 'error'
      chatStatusText.value = error instanceof Error ? error.message : String(error)
      return
    }
    if (epoch !== sessionEpoch)
      return
    session.pollFailures = 0
    session.pollRetryAt = 0
    chatStatus.value = 'ready'
    chatStatusText.value = ''
    syncMessagePoll()
  }

  function dispose(): void {
    sessionEpoch++
    pauseMessagePoll()
    activeSession.value = null
  }

  return {
    activeSession,
    messages,
    chatStatus,
    chatStatusText,
    historyExhausted,
    historyError,
    loadingMore,
    chatEpoch,
    messageTrimAllowed,
    smallPreviewMode,
    messageScope,
    setDefaultScope,
    essenceMessages,
    essenceLoading,
    essenceExhausted,
    roomPermission,
    canSpeak,
    canSendGift,
    captureEpoch,
    isCurrentEpoch,
    getActiveChannel,
    beginSession,
    leaveSmallPreview,
    resetPollThrottle,
    clearChat,
    clearAccountCaches,
    restoreCachedMessages,
    invalidateChannelCache,
    mergeMessages,
    removeDeletedMessage,
    fetchRoomPage,
    fetchEssencePage,
    loadMoreEssence,
    loadRoomPermission,
    pollRoomMessages,
    syncMessagePoll,
    pauseMessagePoll,
    loadMoreHistory,
    reloadMessagesForScope,
    dispose,
  }
}
