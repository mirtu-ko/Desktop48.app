import type { LiveSource } from '@common/float-window'
import type { PocketAuthState, PocketRoomChannelState } from '@preload/ipc-contract'
import type { PocketChatStatus } from '@renderer/services/pocket-chatroom'
import type { PocketDisableNotice } from '@renderer/utils/pocket-chat-message'
import type { Ref } from 'vue'
import { POCKET_DANMAKU_MAX_LENGTH } from '@common/live-danmaku'
import { pocketAccountKey } from '@common/pocket-accounts'
import { resolveMemberRoomChannel } from '@renderer/services/room-channel'
import { pocketAuthState as defaultAuthState } from '@renderer/stores/pocket-auth'
import { debugLog } from '@renderer/utils/debug'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { computed, nextTick, ref, watch } from 'vue'

export interface UseLiveDanmakuComposeOptions {
  source: () => LiveSource
  ownerUserId: Ref<string>
  pocketChatroomId: Ref<string>
  realName: Ref<string>
  danmakuEnabled: Ref<boolean>
  liveEnded: Ref<boolean>
  loadFailed: Ref<boolean>
  isDisposed: Ref<boolean>
  pocketStatus: Ref<PocketChatStatus>
  sendBarrage: (text: string) => Promise<void>
  isGiftSending: () => boolean
  closeGiftPanel: () => void
  refreshDetailAfterMute: () => Promise<void>
  onCloseWindow: () => void
  /** 可选依赖注入（便于纯 Node 单测） */
  authState?: Ref<PocketAuthState>
  resolveChannel?: (userId: string | number) => Promise<{ serverId: string, channelId: string } | null>
  inspectChannel?: (channelId: string, force?: boolean) => Promise<PocketRoomChannelState>
}

/**
 * 直播弹幕发送与成员房间禁言门控：
 * - 判据与房间页一致（room/info 的 userFunction.sendText === false，关闭退回的直播频道不拦）；
 * - 展开输入条与实际提交前均复核，防并发换场/换号串台；
 * - 接管聊天室 DISABLE_SPEAK（禁言/拉黑/踢出）门控处理。
 */
export function useLiveDanmakuCompose(options: UseLiveDanmakuComposeOptions) {
  const authState = options.authState ?? defaultAuthState
  const resolveChannel = options.resolveChannel ?? resolveMemberRoomChannel
  const inspectChannel = options.inspectChannel ?? (channelId => window.mainAPI.pocketInspectRoomChannel(channelId))

  const composing = ref(false)
  const draft = ref('')
  const sending = ref(false)
  const inputRef = ref<HTMLInputElement | null>(null)
  const roomMuted = ref(false)
  /** 检测序号：换场 / 换号 / 重复检测时旧回包作废，不能覆盖新的禁言态 */
  let roomMuteToken = 0
  /** 禁言提示节流：连点发送入口时只每 3s 提示一次，不堆一屏 toast */
  let roomMuteToastAt = 0

  async function detectMemberRoomMute(): Promise<boolean | null> {
    const token = ++roomMuteToken
    const ownerId = options.ownerUserId.value
    const account = pocketAccountKey(authState.value)
    if (options.source() !== 'user' || !authState.value.loggedIn || !ownerId) {
      roomMuted.value = false
      return false
    }
    let muted = false
    try {
      const channel = await resolveChannel(ownerId)
      if (channel) {
        const state = await inspectChannel(channel.channelId)
        // 房间关闭后 jump 退到直播频道（closed=true、userFunction 不可作禁言判据），
        // 那不是成员房间本身，不能据此拦弹幕；正常房间只认 sendText === false
        muted = state.status === 'ok' && !state.closed && state.permission.sendText === false
      }
    }
    catch (error) {
      debugLog('live', `①直播:成员房间禁言检测失败，按可发言处理 ${error}`)
    }
    // 回包期间切场 / 换号 / 又发起了一轮检测：旧结论既不写回状态，也不作为发送拦截依据返回
    if (token !== roomMuteToken || options.ownerUserId.value !== ownerId || pocketAccountKey(authState.value) !== account)
      return null
    roomMuted.value = muted
    return muted
  }

  // 房主 / 登录账号 / 直播来源变化即重检：登录态异步到达时也能从「未知」补成准确结论
  watch(
    [options.ownerUserId, () => pocketAccountKey(authState.value), options.source],
    () => {
      // 换身份 / 换场先回到「未知 = 可发言」，等新回包再落结论，避免旧禁言态残留
      roomMuted.value = false
      void detectMemberRoomMute()
    },
    { immediate: true },
  )

  // 发送走播放器已建立的同一条聊天室会话（13/6），因此入口只在「个人直播 + 已登录 + 已拿到聊天室 ID」时出现
  const canSendDanmaku = computed(() => options.source() === 'user'
    && authState.value.loggedIn
    && !!options.pocketChatroomId.value
    && !options.liveEnded.value
    && !options.loadFailed.value)

  /** 输入条展开态：隐藏消息时收起（气泡层已收，输入条没有落点）；禁言态同样不展开 */
  const danmakuComposeOpen = computed(() => canSendDanmaku.value && options.danmakuEnabled.value && composing.value && !roomMuted.value)

  function notifyRoomMuted(): void {
    const now = Date.now()
    if (now - roomMuteToastAt < 3000)
      return
    roomMuteToastAt = now
    ElMessage.warning('你已被禁言，暂时不能发送弹幕')
  }

  // 检测到禁言时收起已展开的输入条并告知原因（例如输入到一半被禁言）
  watch(roomMuted, (muted) => {
    if (!muted || !composing.value)
      return
    composing.value = false
    notifyRoomMuted()
  })

  /** 展开/收起输入条；若房间消息当前处于隐藏态，点发送时一并开启消息层并聚焦 */
  function toggleDanmakuCompose() {
    if (roomMuted.value) {
      composing.value = false
      notifyRoomMuted()
      void detectMemberRoomMute()
      return
    }
    if (options.isGiftSending())
      return
    options.closeGiftPanel()
    const willOpen = !danmakuComposeOpen.value
    composing.value = willOpen
    if (willOpen) {
      if (!options.danmakuEnabled.value)
        options.danmakuEnabled.value = true
      void detectMemberRoomMute()
      void nextTick(() => inputRef.value?.focus())
    }
  }

  /** 跟发（+1）填入弹幕草稿并展开聚焦输入框 */
  function prefillDanmakuCompose(text: string) {
    if (!canSendDanmaku.value)
      return
    if (roomMuted.value) {
      composing.value = false
      notifyRoomMuted()
      void detectMemberRoomMute()
      return
    }
    if (options.isGiftSending())
      return
    options.closeGiftPanel()
    if (!options.danmakuEnabled.value)
      options.danmakuEnabled.value = true
    composing.value = true
    draft.value = text.trim().slice(0, POCKET_DANMAKU_MAX_LENGTH)
    void detectMemberRoomMute()
    void nextTick(() => inputRef.value?.focus())
  }

  /** 回车发送：输入法组词中的回车只用于选词，不能当发送 */
  function onComposeEnter(event: KeyboardEvent) {
    if (event.isComposing)
      return
    event.preventDefault()
    void submitDanmaku()
  }

  function trackDanmakuSend(result: 'ok' | 'fail', reason?: 'not-connected' | 'error') {
    trackEvent('danmaku:send', { starName: options.realName.value, result, ...(reason ? { reason } : {}) })
  }

  async function submitDanmaku() {
    const content = draft.value.trim()
    if (!content || sending.value)
      return
    if (options.pocketStatus.value !== 'connected') {
      trackDanmakuSend('fail', 'not-connected')
      ElMessage.warning('互动消息尚未连接，请稍后再试')
      return
    }
    if (roomMuted.value) {
      composing.value = false
      notifyRoomMuted()
      return
    }
    sending.value = true
    try {
      const muted = await detectMemberRoomMute()
      if (muted === null)
        return
      if (muted) {
        composing.value = false
        notifyRoomMuted()
        return
      }
      await options.sendBarrage(content)
      draft.value = ''
      trackDanmakuSend('ok')
    }
    catch (error) {
      trackDanmakuSend('fail', 'error')
      ElMessage.error(error instanceof Error ? error.message : String(error))
    }
    finally {
      sending.value = false
    }
  }

  /**
   * 被禁言/拉黑/踢出（DISABLE_SPEAK）：
   * 踢出（op=3）只处理 targetId === 本人；禁言/拉黑（op=1/2）带 targetId 且非本人时忽略，
   * 门控操作者类型后提示并执行收起/重取详情/关窗。
   */
  async function handleDisableSpeak(notice: PocketDisableNotice) {
    const myId = authState.value.userId
    if (notice.op === 3) {
      if (!myId || !notice.targetId || notice.targetId !== myId)
        return
      ElMessage.warning('你已经被踢出直播间')
      options.onCloseWindow()
      return
    }
    if (notice.targetId && (!myId || notice.targetId !== myId))
      return
    if (notice.operatorType === 2) {
      if (!options.ownerUserId.value || notice.operatorId !== options.ownerUserId.value)
        return
    }
    else if (notice.operatorType !== 1) {
      return
    }
    if (notice.op === 2) {
      ElMessage.warning('你已被拉黑')
      options.onCloseWindow()
      return
    }
    // 递增检测序号作废在途的旧检测回包，防止旧结论把刚收到的禁言状态覆盖回可发言
    roomMuteToken += 1
    composing.value = false
    roomMuted.value = true
    ElMessage.warning('你已被禁言')
    try {
      await options.refreshDetailAfterMute()
    }
    catch (error) {
      debugLog('live', `①直播:禁言后重取详情失败 ${error}`)
    }
  }

  return {
    composing,
    draft,
    sending,
    inputRef,
    roomMuted,
    canSendDanmaku,
    danmakuComposeOpen,
    detectMemberRoomMute,
    notifyRoomMuted,
    toggleDanmakuCompose,
    prefillDanmakuCompose,
    onComposeEnter,
    submitDanmaku,
    handleDisableSpeak,
  }
}
