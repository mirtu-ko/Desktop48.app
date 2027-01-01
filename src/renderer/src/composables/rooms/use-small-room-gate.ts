/**
 * 小房间发现、门禁快照状态机、暗号确认轮询、403 重锁与自动重查。
 */
import type { PocketRoomChannel, PocketRoomGate, PocketRoomQuestion } from '@preload/ipc-contract'
import type { ChannelRef, GateSnapshot, PocketRoomChatStatus, PocketRoomViewMode } from './types'
import { pocketAccountKey } from '@common/pocket-accounts'
import { isRoomAccessDeniedError, isRoomRateLimited } from '@common/pocket-room-access'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { debugLog } from '@renderer/utils/debug'
import { normalizePocketRoomPreview } from '@renderer/utils/pocket-room-message'
import { isRoomClosed } from '@renderer/utils/room-status'
import { isSmallRoomUnlocked, markSmallRoomUnlocked, unmarkSmallRoomUnlocked } from '@renderer/utils/small-room-unlock'
import { useIntervalFn } from '@vueuse/core'
import { computed, ref, shallowReactive } from 'vue'
import { useRoomLoadFeedback } from './use-room-load-feedback'

/** 同房重选时强制重枚举小房间的最小间隔（同一成员） */
const SAME_ROOM_RECHECK_MS = 60_000
/** 门禁缓存时长：赠送门槛按整点刷新，缓存太久会让刚解锁的小房间一直进不去 */
const SMALL_GATE_TTL = 5 * 60 * 1000
/** 不可作答门禁的自动重查间隔（页面可见时） */
const SMALL_GATE_RECHECK_MS = 60_000
/** 答题通过后确认门禁真解除的轮询时刻表（相对答题成功时刻） */
const SMALL_GATE_CONFIRM_DELAYS = [0, 750, 2000] as const

/** 频道已不存在：房主更新/删除小房间后旧频道即此结局（服务端原文，与主进程同一判据） */
export function isChannelMissing(error: unknown): boolean {
  return error instanceof Error && error.message.includes('频道不存在')
}

export interface UseSmallRoomGateOptions {
  getSelectedUserId: () => number | null
  getSelectedServerId: () => string
  getViewMode: () => PocketRoomViewMode
  setViewModeValue: (mode: PocketRoomViewMode) => void
  isOfficialAccount: (userId: number | null) => boolean
  getClosureOverride: (channelId: string) => 'open' | 'closed' | undefined
  messagePollAllowed: () => boolean
  getChatStatus: () => PocketRoomChatStatus
  getActiveChannel: () => ChannelRef | null
  getIsPreviewMode: () => boolean
  invalidateChannelMeta: (serverId: string) => void
  ensureChannelMeta: (serverId: string, force?: boolean) => Promise<void>
  clearChat: () => void
  syncMessagePoll: () => void
  reopenActiveView: () => Promise<void>
  openChannel: (userId: number, channel: ChannelRef) => Promise<void>
  leaveSmallPreview: () => void
}

export function useSmallRoomGate(options: UseSmallRoomGateOptions) {
  const { roomPreviews } = usePocketUnreadStore()

  const smallChannel = ref<PocketRoomChannel | null>(null)
  /** 按频道原子缓存 gate + question + closed，避免两个缓存 TTL 不同步混出新旧状态 */
  const smallGateCache = shallowReactive(new Map<string, GateSnapshot>())
  const smallQuestion = ref<PocketRoomQuestion | null>(null)
  const smallQuestionLoading = ref(false)
  const smallGate = ref<PocketRoomGate | null>(null)
  const smallAccessDeniedMessage = ref('')
  // 冷却只影响重试和提示。保留消息接口的拒绝记录，到期后仍须复核权限。
  const { retrySeconds: smallGateRetrySeconds } = useRoomLoadFeedback(
    () => smallGate.value?.status === 429 ? smallGate.value.message : '',
    () => smallQuestionLoading.value,
  )
  const smallGateCooling = computed(() => smallGateRetrySeconds.value > 0)

  /** userId → 已发现的小房间频道缓存（只缓存命中；失效时由 refreshAfterDrop 删除） */
  const smallChannelCache = new Map<number, PocketRoomChannel>()
  /** 同频道门禁/题面在途请求去重，避免预取与进房各拉一次 */
  const smallQuestionInflight = new Map<string, Promise<void>>()
  /** 同房重选上次强制校正的时刻（按成员） */
  const sameRoomRecheckAt = new Map<number, number>()
  let smallDiscoveryId = 0
  let smallGateRequestId = 0
  let smallGateRechecking = false

  function invalidateSmallGateRequest(channelId?: string): void {
    smallGateRequestId++
    if (channelId)
      smallQuestionInflight.delete(channelId)
    else
      smallQuestionInflight.clear()
  }

  const currentSmallGate = computed(() => {
    const target = smallChannel.value
    return target && !target.closed ? smallGateCache.get(target.channelId) : undefined
  })

  const smallGateClosed = computed(() =>
    currentSmallGate.value?.closed === true && !options.isOfficialAccount(options.getSelectedUserId()))

  const smallRoomClosed = computed(() => {
    if (options.isOfficialAccount(options.getSelectedUserId()))
      return false
    const channel = smallChannel.value
    if (!channel)
      return false
    if (smallGateClosed.value)
      return true
    const override = options.getClosureOverride(channel.channelId)
    if (override === 'open')
      return false
    if (override === 'closed')
      return true
    return channel.closed === true
  })

  const smallRoomPreview = computed(() => {
    const channel = smallChannel.value
    if (!channel)
      return null
    const last = roomPreviews.value.get(channel.channelId)
    if (!last)
      return null
    const text = normalizePocketRoomPreview(last.msgContent)
    if (!text)
      return null
    return {
      text,
      starName: last.starName || '',
      msgTime: last.msgTime || 0,
    }
  })

  const smallRequiresAnswer = computed(() => {
    const channel = smallChannel.value
    const question = smallQuestion.value
    return !!channel && question !== null && !isSmallRoomUnlocked(channel.channelId, question.questionId)
  })

  const smallGateNotice = computed<PocketRoomGate | null>(() => {
    if (smallGateClosed.value)
      return null
    if (smallGateCooling.value)
      return smallGate.value
    if (smallAccessDeniedMessage.value)
      return { kind: 'unknown', status: 403, message: smallAccessDeniedMessage.value }
    const gate = smallGate.value
    if (!gate || gate.kind === 'question')
      return null
    return gate
  })

  const smallLocked = computed(() =>
    options.getViewMode() === 'small'
    && (smallQuestionLoading.value || smallRequiresAnswer.value || smallGateNotice.value !== null))

  const smallGateLocked = computed(() => smallRequiresAnswer.value || smallGateNotice.value !== null)

  // 提醒开关在两个页签共用，只有已确认可读的频道才能开启。
  const smallAlertsAvailable = computed(() => !!smallChannel.value
    && smallGateCache.get(smallChannel.value.channelId)?.gate === null
    && !smallGateLocked.value && !smallRoomClosed.value && !options.getIsPreviewMode()
    && (options.getViewMode() === 'room' || options.getChatStatus() === 'ready'))

  const smallGateConfirmed = computed(() => smallRequiresAnswer.value
    || (smallGateNotice.value !== null && smallGateNotice.value.kind !== 'unknown'))

  function applySmallGateSnapshot(channelId: string, snapshot: GateSnapshot): void {
    if (options.getSelectedUserId() === null || smallChannel.value?.channelId !== channelId)
      return
    smallGate.value = snapshot.gate
    smallQuestion.value = snapshot.question
    if (snapshot.gate && snapshot.gate.kind !== 'unknown')
      smallAccessDeniedMessage.value = ''
  }

  function markChannelPermissionCleared(channelId: string): void {
    if (smallChannel.value?.channelId !== channelId)
      return
    const at = Date.now()
    invalidateSmallGateRequest(channelId)
    smallQuestionLoading.value = false
    smallGateCache.set(channelId, { gate: null, question: null, closed: false, at })
    smallGate.value = null
    smallQuestion.value = null
    smallAccessDeniedMessage.value = ''
  }

  async function ensureSmallQuestion(force = false): Promise<void> {
    const channel = smallChannel.value
    if (!channel || channel.closed) {
      smallQuestion.value = null
      smallGate.value = null
      smallQuestionLoading.value = false
      smallAccessDeniedMessage.value = ''
      invalidateSmallGateRequest(channel?.channelId)
      return
    }
    if (smallGateCooling.value)
      return
    const channelId = channel.channelId
    if (!force) {
      const existing = smallQuestionInflight.get(channelId)
      if (existing)
        return existing
      const cached = smallGateCache.get(channelId)
      const cachedValid = cached && Date.now() - cached.at < SMALL_GATE_TTL
        && (cached.gate?.kind !== 'unknown' || cached.closed === true)
      if (cached && cachedValid) {
        applySmallGateSnapshot(channelId, cached)
        return
      }
      if (cached)
        smallGateCache.delete(channelId)
    }
    const activeChannel = options.getActiveChannel()
    const softRecheck = options.getChatStatus() === 'ready'
      && !options.getIsPreviewMode()
      && !smallQuestionLoading.value
      && !smallAccessDeniedMessage.value
      && activeChannel?.channelId === channelId
      && activeChannel?.serverId === channel.serverId
      && smallGate.value === null
      && smallQuestion.value === null
      && !smallRequiresAnswer.value
    const requestId = ++smallGateRequestId
    const holder: { task?: Promise<void> } = {}
    const task = (async () => {
      if (!softRecheck && options.getSelectedUserId() !== null && smallChannel.value?.channelId === channelId)
        smallQuestionLoading.value = true
      const stillCurrent = () => options.getSelectedUserId() !== null && smallChannel.value?.channelId === channelId
      const commit = (snapshot: GateSnapshot) => {
        if (requestId !== smallGateRequestId || !stillCurrent())
          return
        if (softRecheck && snapshot.gate?.kind === 'unknown' && !snapshot.closed)
          return
        smallGateCache.set(channelId, snapshot)
        applySmallGateSnapshot(channelId, snapshot)
      }
      try {
        const state = await window.mainAPI.pocketInspectRoomChannel(channelId, force)
        if (!stillCurrent())
          return
        if (state.status === 'ok') {
          commit({ gate: null, question: null, closed: state.closed, at: Date.now() })
          return
        }
        if (state.status === 'missing') {
          commit({
            gate: { kind: 'unknown', status: 0, message: state.message || '频道不存在' },
            question: null,
            closed: false,
            at: Date.now(),
          })
          return
        }
        const { gate, question } = state
        if (gate.kind === 'question') {
          if (!question?.questionId) {
            commit({
              gate: { kind: 'unknown', status: 0, message: '未取到暗号问题' },
              question: null,
              closed: false,
              at: Date.now(),
            })
            return
          }
          commit({ gate, question, closed: false, at: Date.now() })
          return
        }
        const closed = gate.kind === 'unknown'
          ? !isChannelMissing(gate.message || '') && isRoomClosed(null, gate.message || '')
          : false
        commit({ gate, question: null, closed, at: Date.now() })
      }
      catch (error) {
        // 已有确认过的门禁 / 题面（缓存或当前展示态）时，瞬时失败保持原状：
        // 不能把明确的鸡腿 / 贡献门槛提示刷成“暂时无法确认入房权限”；但 unknown 态不应阻止刷新错误。
        const cached = smallGateCache.get(channelId)
        const hasConfirmedState = (cached !== undefined
          && (cached.gate === null || cached.gate.kind !== 'unknown' || cached.question !== null || cached.closed))
        || (smallChannel.value?.channelId === channelId
          && ((smallGate.value !== null && smallGate.value.kind !== 'unknown') || smallQuestion.value !== null))
        // 消息 403 后的首次复核可能缓存了放行快照，不能让它吞掉后续 429。
        const limited = isRoomRateLimited(error)
        if (hasConfirmedState && !(limited && smallAccessDeniedMessage.value)) {
          debugLog('pocket-rooms', '房间门禁重查失败（保留已确认状态）', channelId, error)
          return
        }
        debugLog('pocket-rooms', '房间门禁拉取失败（按未知处理）', channelId, error)
        commit({
          gate: limited
            ? { kind: 'unknown', status: 429, message: error instanceof Error ? error.message : String(error) }
            : { kind: 'unknown', status: 0, message: '暂时无法确认入房权限，请重试' },
          question: null,
          closed: false,
          at: Date.now(),
        })
      }
      finally {
        if (holder.task && requestId === smallGateRequestId && smallQuestionInflight.get(channelId) === holder.task) {
          smallQuestionInflight.delete(channelId)
          if (smallChannel.value?.channelId === channelId)
            smallQuestionLoading.value = false
        }
      }
    })()
    holder.task = task
    smallQuestionInflight.set(channelId, task)
    return task
  }

  async function ensureSmallChannel(userId: number, refresh = false, fromAlert = false): Promise<void> {
    const cached = smallChannelCache.get(userId)
    let channel = cached ?? null
    let discoveryId = smallDiscoveryId
    if (!cached || refresh || fromAlert) {
      discoveryId = ++smallDiscoveryId
      try {
        channel = await window.mainAPI.pocketRefreshSmallChannel(userId, refresh)
        if (discoveryId !== smallDiscoveryId || options.getSelectedUserId() !== userId)
          return
        if (refresh || (cached && (channel?.channelId !== cached.channelId || channel?.serverId !== cached.serverId))) {
          const serverId = channel?.serverId || cached?.serverId || ''
          if (serverId) {
            options.invalidateChannelMeta(serverId)
            if (options.getSelectedServerId() === serverId)
              void options.ensureChannelMeta(serverId)
          }
        }
      }
      catch (error) {
        if (fromAlert)
          return
        debugLog('pocket-rooms', '小房间频道查询失败，保留上次结果', error)
      }
      if (discoveryId !== smallDiscoveryId || options.getSelectedUserId() !== userId)
        return
      if (channel)
        smallChannelCache.set(userId, channel)
      else
        smallChannelCache.delete(userId)
    }
    if (options.getSelectedUserId() === userId) {
      const previous = smallChannel.value
      const changed = !!previous && (previous.channelId !== channel?.channelId || previous.serverId !== channel?.serverId)
      if (changed) {
        smallGateCache.delete(previous.channelId)
        invalidateSmallGateRequest(previous.channelId)
        smallQuestion.value = null
        smallGate.value = null
        smallQuestionLoading.value = false
        smallAccessDeniedMessage.value = ''
        if (options.getViewMode() === 'small') {
          options.clearChat()
          smallChannel.value = channel
          if (!channel)
            options.setViewModeValue('room')
          await options.reopenActiveView()
          return
        }
      }
      smallChannel.value = channel
      if (!channel)
        debugLog('pocket-rooms', '小房间入口隐藏：主进程未发现', userId, '强制重查', refresh)
    }
    if (options.getSelectedUserId() === userId && smallChannel.value && !smallChannel.value.closed) {
      if (fromAlert) {
        // 通知可能已经过期，重新验证原频道；网络失败时不沿用缓存的放行状态。
        smallGateCache.delete(smallChannel.value.channelId)
        await ensureSmallQuestion(true)
      }
      else {
        void ensureSmallQuestion()
      }
    }
  }

  function recheckSameRoomSmallChannel(userId: number): void {
    const now = Date.now()
    const last = sameRoomRecheckAt.get(userId) ?? 0
    const force = now - last >= SAME_ROOM_RECHECK_MS
    if (force)
      sameRoomRecheckAt.set(userId, now)
    void ensureSmallChannel(userId, force)
  }

  async function refreshAfterDrop(userId: number, channelId: string, serverId: string): Promise<PocketRoomChannel | null> {
    smallChannelCache.delete(userId)
    invalidateSmallGateRequest(channelId)
    smallGateCache.delete(channelId)
    options.invalidateChannelMeta(serverId)
    const discoveryId = ++smallDiscoveryId
    if (options.getSelectedUserId() === userId) {
      smallChannel.value = null
      smallQuestion.value = null
      smallGate.value = null
      smallQuestionLoading.value = false
      smallAccessDeniedMessage.value = ''
      options.setViewModeValue('room')
    }
    try {
      await window.mainAPI.pocketInvalidateSmallChannel(userId)
      if (discoveryId !== smallDiscoveryId)
        return null
      const channel = await window.mainAPI.pocketRefreshSmallChannel(userId, true)
      if (discoveryId !== smallDiscoveryId)
        return null
      if (channel)
        smallChannelCache.set(userId, channel)
      return channel
    }
    catch (error) {
      debugLog('pocket-rooms', '小房间重新发现失败（入口暂时隐藏）', error)
      return null
    }
    finally {
      if (options.getSelectedServerId() === serverId)
        void options.ensureChannelMeta(serverId)
    }
  }

  const { pause: pauseSmallGateRecheck, resume: resumeSmallGateRecheck } = useIntervalFn(
    () => void refreshLockedSmallGate(true),
    SMALL_GATE_RECHECK_MS,
    { immediate: false },
  )

  function canRecheckSmallGate(): boolean {
    return options.messagePollAllowed()
      && options.getViewMode() === 'small'
      && !!smallChannel.value
      && !smallChannel.value.closed
      && smallLocked.value
      && !smallRequiresAnswer.value
      && smallGateNotice.value !== null
  }

  function syncSmallGateRecheck(): void {
    if (canRecheckSmallGate())
      resumeSmallGateRecheck()
    else
      pauseSmallGateRecheck()
  }

  async function refreshLockedSmallGate(allowAccessDeniedRecovery = false): Promise<void> {
    if (smallGateRechecking || smallQuestionLoading.value || smallGateCooling.value)
      return
    const channel = smallChannel.value
    const userId = options.getSelectedUserId()
    if (!channel || userId === null || !canRecheckSmallGate())
      return
    const hadAccessDenied = smallAccessDeniedMessage.value !== ''
    const hadGate = smallGate.value !== null
    smallGateRechecking = true
    try {
      const previous = currentSmallGate.value
      const inspection = ensureSmallQuestion(true)
      const requestId = smallGateRequestId
      await inspection
      if (requestId !== smallGateRequestId || options.getViewMode() !== 'small'
        || options.getSelectedUserId() !== userId || smallRoomClosed.value
        || smallChannel.value?.channelId !== channel.channelId
        || smallChannel.value.serverId !== channel.serverId) {
        return
      }
      // 只有本次检查明确放行才可恢复，网络失败时不能沿用旧的放行快照。
      if (currentSmallGate.value === previous || currentSmallGate.value?.gate !== null)
        return
      if (!allowAccessDeniedRecovery && (hadAccessDenied || !hadGate))
        return
      smallAccessDeniedMessage.value = ''
      options.clearChat()
      await options.openChannel(userId, channel)
    }
    finally {
      smallGateRechecking = false
      syncSmallGateRecheck()
    }
  }

  function handleSmallRoomAccessDenied(channel: { channelId: string }, error: unknown): boolean {
    if (smallChannel.value?.channelId !== channel.channelId || !isRoomAccessDeniedError(error)) {
      return false
    }
    const channelId = channel.channelId
    unmarkSmallRoomUnlocked(channelId)
    smallAccessDeniedMessage.value = error instanceof Error && error.message
      ? error.message
      : '暂无权限访问该频道'
    smallGate.value = null
    smallQuestion.value = null
    smallGateCache.delete(channelId)
    invalidateSmallGateRequest(channelId)
    smallQuestionLoading.value = false
    if (options.getViewMode() === 'small') {
      options.clearChat()
      options.syncMessagePoll()
      void refreshLockedSmallGate()
    }
    return true
  }

  async function unlockSmall(answer: string): Promise<{ ok: boolean, message?: string }> {
    const channel = smallChannel.value
    const userId = options.getSelectedUserId()
    if (!channel || userId === null)
      return { ok: false, message: '未发现该成员的小房间频道' }
    const question = smallQuestion.value
    if (!question || !smallRequiresAnswer.value || options.getViewMode() !== 'small')
      return { ok: false, message: '当前频道没有待验证的暗号' }
    const account = pocketAccountKey(pocketAuthState.value)
    try {
      const result = await window.mainAPI.pocketCheckRoomAnswer(channel.channelId, question.questionId, answer)
      if (!result.ok)
        return { ok: false, message: result.message || '暗号不正确' }
      let confirmed = false
      let lastGate: PocketRoomGate | null | undefined
      let lastError: unknown
      for (let index = 0; index < SMALL_GATE_CONFIRM_DELAYS.length; index++) {
        const previousDelay = index === 0 ? 0 : SMALL_GATE_CONFIRM_DELAYS[index - 1]
        const delay = SMALL_GATE_CONFIRM_DELAYS[index] - previousDelay
        if (delay > 0)
          await new Promise(resolve => setTimeout(resolve, delay))
        try {
          const state = await window.mainAPI.pocketInspectRoomChannel(channel.channelId, true)
          lastError = undefined
          if (state.status === 'ok') {
            lastGate = null
            confirmed = true
            break
          }
          lastGate = state.status === 'gated'
            ? state.gate
            : { kind: 'unknown', status: 0, message: state.message || '频道不存在' }
        }
        catch (error) {
          lastError = error
        }
      }
      if (!confirmed) {
        if (lastGate) {
          smallGateCache.set(channel.channelId, {
            gate: lastGate,
            question: lastGate.kind === 'question' ? question : null,
            closed: false,
            at: Date.now(),
          })
          if (smallChannel.value?.channelId === channel.channelId)
            smallGate.value = lastGate
        }
        const message = lastGate
          ? lastGate.message || '暗号已通过，但房间权限尚未生效，请稍后重试'
          : lastError instanceof Error && lastError.message
            ? lastError.message
            : '暗号已通过，但房间权限尚未生效，请稍后重试'
        return { ok: false, message }
      }
      if (account !== pocketAccountKey(pocketAuthState.value))
        return { ok: false, message: '账号已变更' }
      // 服务端已确认放行：先按 (channelId, questionId) 记录解锁态并同步更新门禁缓存，
      // 确认期间切房 / 切视图回来后不必重新作答，也不残留旧门禁快照；
      // 只有当前仍停留在同一房间、同一题面时才继续清展示态并打开频道。
      markSmallRoomUnlocked(channel.channelId, question.questionId)
      smallGateCache.set(channel.channelId, { gate: null, question: null, closed: false, at: Date.now() })
      invalidateSmallGateRequest(channel.channelId)
      const stillViewing = options.getSelectedUserId() === userId
        && options.getViewMode() === 'small'
        && smallChannel.value?.channelId === channel.channelId
        && smallChannel.value.serverId === channel.serverId
        && smallQuestion.value?.questionId === question.questionId
      if (!stillViewing)
        return { ok: true }
      smallQuestionLoading.value = false
      smallGate.value = null
      smallQuestion.value = null
      smallAccessDeniedMessage.value = ''
      options.leaveSmallPreview()
      options.clearChat()
      await options.openChannel(userId, channel)
      return { ok: true }
    }
    catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  function resetForRoomSwitch(): void {
    smallDiscoveryId++
    smallChannel.value = null
    smallQuestion.value = null
    smallGate.value = null
    smallQuestionLoading.value = false
    smallAccessDeniedMessage.value = ''
    invalidateSmallGateRequest()
  }

  function clearAccountCaches(): void {
    smallGateCache.clear()
    invalidateSmallGateRequest()
    smallQuestion.value = null
    smallGate.value = null
    smallQuestionLoading.value = false
    smallAccessDeniedMessage.value = ''
    smallDiscoveryId++
    smallChannelCache.clear()
    sameRoomRecheckAt.clear()
  }

  function onWindowFocus(): void {
    void refreshLockedSmallGate(true)
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
    window.addEventListener('focus', onWindowFocus)

  function dispose(): void {
    pauseSmallGateRecheck()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function')
      window.removeEventListener('focus', onWindowFocus)
    smallDiscoveryId++
    invalidateSmallGateRequest()
    smallGateCache.clear()
  }

  return {
    smallChannel,
    smallGateClosed,
    smallRoomClosed,
    smallRoomPreview,
    smallRequiresAnswer,
    smallGateNotice,
    smallGateRetrySeconds,
    smallLocked,
    smallGateLocked,
    smallAlertsAvailable,
    smallGateConfirmed,
    smallQuestion,
    smallQuestionLoading,
    smallAccessDeniedMessage,
    ensureSmallChannel,
    recheckSameRoomSmallChannel,
    refreshAfterDrop,
    ensureSmallQuestion,
    markChannelPermissionCleared,
    handleSmallRoomAccessDenied,
    retrySmallGate: () => refreshLockedSmallGate(true),
    unlockSmall,
    syncSmallGateRecheck,
    pauseSmallGateRecheck,
    resetForRoomSwitch,
    clearAccountCaches,
    dispose,
  }
}
