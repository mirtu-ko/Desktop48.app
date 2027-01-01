/**
 * 房间 QChat 串行订阅同步、重连、实时推送接收、发言冷却与消息发送/删除。
 */
import type { PocketRoomBatch, PocketRoomQChatStatus, PocketRoomReplyTarget } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ChannelRef, PocketRoomChatStatus, PocketRoomMessageScope } from './types'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { canDeleteRoomMessage, canReplyRoomMessage, normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import { ref } from 'vue'

/** 发送冷却下限（与主进程 pocket-room-qchat.ts 的 SEND_INTERVAL_MS 同值） */
const SEND_COOLDOWN_MS = 1500

export interface UseRoomQChatOptions {
  getActiveChannel: () => ChannelRef | null
  getIsPreviewMode: () => boolean
  getPreferVisitor: () => boolean
  getChatStatus: () => PocketRoomChatStatus
  getSelectedUserId: () => number | null
  getMessageScope: () => PocketRoomMessageScope
  getMessageCount: () => number
  getCanSpeak: () => boolean
  getCooldownSeconds: () => number
  getIsSmallLocked: () => boolean
  isInComponent: () => boolean
  isPageActive: () => boolean
  messagePollAllowed: () => boolean
  pollRoomMessages: (force?: boolean) => Promise<void>
  resetPollThrottle: () => void
  mergeMessages: (incoming: PocketRoomMessageView[], mode: 'replace' | 'prepend' | 'append') => number
  removeDeletedMessage: (messageId: string) => void
}

function isRecoverableQChatEnterFailure(message: string): boolean {
  return message.includes('请求超时')
    || message.includes('连接超时')
    || message.includes('连接云信超时')
    || message.includes('房间连接已断开')
    || message.includes('房间连接已变更')
}

function isQChatConnectionInvalidError(message: string): boolean {
  return message.includes('房间连接已失效') || message.includes('房间连接已断开')
}

function replyPayloadOf(target: PocketRoomReplyTarget | null): PocketRoomReplyTarget | undefined {
  if (!target)
    return undefined
  const payload: PocketRoomReplyTarget = {
    msgIdClient: target.msgIdClient,
    senderName: target.senderName,
    text: target.text,
  }
  if (target.giftInfo)
    payload.giftInfo = JSON.parse(JSON.stringify(target.giftInfo)) as Record<string, unknown>
  return payload
}

export function useRoomQChat(options: UseRoomQChatOptions) {
  const qchatStatus = ref<PocketRoomQChatStatus>('disconnected')
  const qchatHint = ref('')
  const roomSyncPending = ref(false)
  const sendBusy = ref(false)
  const sendCooldownLeft = ref(0)
  const replyTarget = ref<PocketRoomReplyTarget | null>(null)

  let qchatChannel: { serverId: string, channelId: string, readOnly: boolean } | null = null
  let qchatSyncChain: Promise<void> = Promise.resolve()
  let qchatAttempt = 0
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined

  function hasActiveSubscription(): boolean {
    const channel = options.getActiveChannel()
    const subscribed = qchatChannel
    return !!channel && !!subscribed
      && subscribed.serverId === channel.serverId
      && subscribed.channelId === channel.channelId
      && !subscribed.readOnly
  }

  function notifyChannelSwitching(): void {
    if (qchatStatus.value === 'connected' && !hasActiveSubscription()) {
      qchatStatus.value = 'connecting'
      qchatHint.value = ''
    }
  }

  function isOwnMessage(message: PocketRoomMessageView): boolean {
    const myId = pocketAuthState.value.userId
    return !!myId && !!message.userId && message.userId === myId
  }

  function canReplyMessage(message: PocketRoomMessageView): boolean {
    if (options.getIsPreviewMode())
      return false
    return canReplyRoomMessage(message)
  }

  function canDeleteMessage(message: PocketRoomMessageView): boolean {
    if (options.getIsPreviewMode())
      return false
    return canDeleteRoomMessage(message, pocketAuthState.value.userId)
  }

  function startReply(message: PocketRoomMessageView): void {
    if (!canReplyMessage(message))
      return
    replyTarget.value = {
      msgIdClient: message.msgIdClient,
      senderName: message.nick || '用户',
      text: message.text,
    }
  }

  function cancelReply(): void {
    replyTarget.value = null
  }

  function clearSendCooldown(): void {
    if (cooldownTimer) {
      clearTimeout(cooldownTimer)
      cooldownTimer = undefined
    }
    sendCooldownLeft.value = 0
  }

  function startSendCooldown(): void {
    const cdMs = Math.max(SEND_COOLDOWN_MS, options.getCooldownSeconds() * 1000)
    const until = Date.now() + cdMs
    const tick = () => {
      const left = until - Date.now()
      if (left <= 0) {
        sendCooldownLeft.value = 0
        cooldownTimer = undefined
        return
      }
      sendCooldownLeft.value = left
      cooldownTimer = setTimeout(tick, 200)
    }
    tick()
  }

  function resetSessionState(): void {
    roomSyncPending.value = false
    replyTarget.value = null
    clearSendCooldown()
  }

  async function leaveQChatChannel(channel: ChannelRef): Promise<void> {
    try {
      await window.mainAPI.pocketRoomQChatLeave(channel.serverId, channel.channelId)
    }
    catch (error) {
      debugLog('pocket-rooms', '退订房间频道失败', error)
    }
  }

  async function enterQChatChannel(
    channel: ChannelRef,
    attempt: number,
    retried = false,
    preferVisitor = options.getPreferVisitor(),
    readOnly = false,
  ): Promise<boolean> {
    try {
      const result = await window.mainAPI.pocketRoomQChatEnter(channel.serverId, channel.channelId, false, preferVisitor, readOnly)
      const current = options.getActiveChannel()
      if (attempt !== qchatAttempt || current !== channel) {
        const stillCurrentChannel = current?.serverId === channel.serverId
          && current?.channelId === channel.channelId
        if (result.ok && !stillCurrentChannel)
          void leaveQChatChannel(channel)
        return false
      }
      if (!result.ok) {
        if (!retried && isRecoverableQChatEnterFailure(result.message ?? ''))
          return enterQChatChannel(channel, attempt, true, preferVisitor, readOnly)
        qchatStatus.value = 'disconnected'
        qchatHint.value = result.message || '房间连接失败'
        return false
      }
      qchatChannel = { ...channel, readOnly }
      qchatStatus.value = 'connected'
      qchatHint.value = ''
      // 建连期间的 5 秒轮询可能已经跑过，只有订阅成功后发起的补查才能结束兜底。
      if (!readOnly)
        options.resetPollThrottle()
      return true
    }
    catch (error) {
      if (attempt === qchatAttempt && options.getActiveChannel() === channel) {
        qchatStatus.value = 'disconnected'
        qchatHint.value = error instanceof Error ? error.message : String(error)
      }
      return false
    }
  }

  // 新频道最终失败时也要释放旧窗口引用，避免旧频道的状态广播覆盖失败提示。
  function releasePreviousChannel(previous: ChannelRef | null, next: ChannelRef): void {
    if (!previous || (previous.serverId === next.serverId && previous.channelId === next.channelId))
      return
    if (qchatChannel === previous)
      qchatChannel = null
    void leaveQChatChannel(previous)
  }

  async function reconcileQChatChannel(): Promise<void> {
    const next = options.getChatStatus() === 'error' ? null : options.getActiveChannel()
    const previous = qchatChannel
    const readOnly = options.getIsPreviewMode()
    const sameChannel = !!next && !!previous && next.serverId === previous.serverId && next.channelId === previous.channelId
    if (sameChannel) {
      if (previous.readOnly === readOnly
        && (qchatStatus.value === 'connected' || qchatStatus.value === 'connecting' || qchatStatus.value === 'reconnecting')) {
        return
      }
      const attempt = ++qchatAttempt
      qchatStatus.value = 'connecting'
      qchatHint.value = ''
      await enterQChatChannel(next, attempt, false, options.getPreferVisitor(), readOnly)
      return
    }
    if (!next) {
      if (previous)
        void leaveQChatChannel(previous)
      qchatChannel = null
      qchatStatus.value = 'disconnected'
      qchatHint.value = ''
      return
    }
    const attempt = ++qchatAttempt
    qchatStatus.value = 'connecting'
    qchatHint.value = ''
    await enterQChatChannel(next, attempt, false, options.getPreferVisitor(), readOnly)
    if (attempt !== qchatAttempt || options.getActiveChannel() !== next)
      return
    releasePreviousChannel(previous, next)
  }

  function syncQChatChannel(): Promise<void> {
    qchatSyncChain = qchatSyncChain.then(reconcileQChatChannel).catch((error) => {
      debugLog('pocket-rooms', '房间频道订阅同步失败', error)
    })
    return qchatSyncChain
  }

  async function retryQChatChannel(): Promise<boolean> {
    const channel = options.getActiveChannel()
    if (!channel)
      return false
    const attempt = ++qchatAttempt
    qchatStatus.value = 'connecting'
    qchatHint.value = ''
    const previous = qchatChannel
    const ok = await enterQChatChannel(channel, attempt, true, options.getPreferVisitor(), options.getIsPreviewMode())
    if (attempt !== qchatAttempt || options.getActiveChannel() !== channel)
      return false
    releasePreviousChannel(previous, channel)
    if (ok && options.messagePollAllowed())
      void options.pollRoomMessages(true)
    return ok
  }

  async function deliverRoomMessage(
    channel: ChannelRef,
    body: string,
    target: PocketRoomReplyTarget | null,
  ): Promise<{ ok: boolean, message?: string }> {
    const reply = replyPayloadOf(target)
    const result = await window.mainAPI.pocketSendRoomMessage(channel.serverId, channel.channelId, body, reply ?? undefined)
    if (options.getActiveChannel() !== channel)
      return { ok: true }
    const view = normalizePocketRoomQChatMessage(result.message)
    if (view)
      options.mergeMessages([view], 'append')
    if (replyTarget.value === target)
      replyTarget.value = null
    startSendCooldown()
    return { ok: true }
  }

  async function sendMessage(text: string): Promise<{ ok: boolean, message?: string }> {
    if (options.getIsPreviewMode())
      return { ok: false, message: '通过小房间入房验证后才能发言' }
    const channel = options.getActiveChannel()
    if (!channel || options.getChatStatus() !== 'ready')
      return { ok: false, message: '请先进入房间' }
    if (!pocketAuthState.value.loggedIn)
      return { ok: false, message: '登录口袋48账号后才能发言' }
    if (!options.getCanSpeak())
      return { ok: false, message: '房主已开启全员禁言，暂时不能发言' }
    if (qchatStatus.value !== 'connected') {
      return {
        ok: false,
        message: qchatHint.value || (qchatStatus.value === 'connecting' ? '房间正在连接，请稍候' : '房间未连接，暂不能发言'),
      }
    }
    if (sendBusy.value)
      return { ok: false }
    const body = text.trim()
    if (!body)
      return { ok: false }
    const target = replyTarget.value
    sendBusy.value = true
    try {
      try {
        return await deliverRoomMessage(channel, body, target)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!isQChatConnectionInvalidError(message))
          return { ok: false, message }
        const reconnected = await retryQChatChannel()
        if (!reconnected) {
          return {
            ok: false,
            message: qchatHint.value ? `${message}（重连失败：${qchatHint.value}）` : message,
          }
        }
        if (options.getActiveChannel() !== channel)
          return { ok: false, message: '房间已切换，请重新发送' }
        try {
          return await deliverRoomMessage(channel, body, target)
        }
        catch (retryError) {
          return { ok: false, message: retryError instanceof Error ? retryError.message : String(retryError) }
        }
      }
    }
    finally {
      sendBusy.value = false
    }
  }

  async function deleteOwnMessage(message: PocketRoomMessageView): Promise<{ ok: boolean, message?: string }> {
    if (options.getIsPreviewMode())
      return { ok: false, message: '通过小房间入房验证后才能删除消息' }
    const channel = options.getActiveChannel()
    if (!channel)
      return { ok: false, message: '请先进入房间' }
    if (!canDeleteMessage(message))
      return { ok: false, message: '只能删除自己发送的消息' }
    try {
      await window.mainAPI.pocketDeleteRoomMessage(channel.channelId, message.msgIdClient, message.msgTime)
    }
    catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    options.removeDeletedMessage(message.id)
    return { ok: true }
  }

  function visibleInScope(view: PocketRoomMessageView): boolean {
    if (options.getMessageScope() === 'all')
      return true
    const selectedId = options.getSelectedUserId()
    const ownerId = selectedId === null ? '' : String(selectedId)
    return view.userId === ownerId || isOwnMessage(view)
  }

  function onRoomBatch(batch: PocketRoomBatch): void {
    if (batch.kind === 'status') {
      const previous = qchatStatus.value
      if (batch.status === 'connected' && previous === 'connecting' && !hasActiveSubscription()) {
        qchatHint.value = ''
        return
      }
      qchatStatus.value = batch.status
      qchatHint.value = batch.message || ''
      if (batch.status === 'connected'
        && previous !== 'connected'
        && options.messagePollAllowed()
        && hasActiveSubscription()) {
        void options.pollRoomMessages(true)
      }
      return
    }
    if (batch.kind === 'sync-needed') {
      const active = options.getActiveChannel()
      if (active?.channelId === batch.channelId && active.serverId === batch.serverId
        && !options.getIsSmallLocked() && !options.getIsPreviewMode()) {
        roomSyncPending.value = true
        options.resetPollThrottle()
      }
      return
    }
    if (options.getIsPreviewMode())
      return
    if (options.isInComponent() && !options.isPageActive())
      return
    const active = options.getActiveChannel()
    if (!active || (options.getChatStatus() !== 'ready' && options.getChatStatus() !== 'loading'))
      return
    const message = batch.message
    if (message.channelId !== active.channelId || message.serverId !== active.serverId)
      return
    const view = normalizePocketRoomQChatMessage(message)
    if (view && visibleInScope(view)) {
      const startedAt = performance.now()
      const fresh = options.mergeMessages([view], 'append')
      const elapsedMs = Math.round(performance.now() - startedAt)
      if (fresh > 0 && elapsedMs >= 16)
        perfLog('room-push', { channelId: message.channelId, ms: elapsedMs, total: options.getMessageCount() })
    }
  }

  const stopRoomBatch = window.mainAPI.pocketRoomBatch(onRoomBatch)

  function dispose(): void {
    stopRoomBatch()
    clearSendCooldown()
    void syncQChatChannel()
  }

  return {
    qchatStatus,
    qchatHint,
    roomSyncPending,
    sendBusy,
    sendCooldownLeft,
    replyTarget,
    hasActiveSubscription,
    notifyChannelSwitching,
    isOwnMessage,
    canReplyMessage,
    canDeleteMessage,
    startReply,
    cancelReply,
    resetSessionState,
    syncQChatChannel,
    retryQChatChannel,
    sendMessage,
    deleteOwnMessage,
    dispose,
  }
}
