/**
 * 口袋「房间」页编排门面：组装目录、小房间门禁、单频道消息会话与 QChat 实时层。
 *
 * 对外返回值与类型保持完全兼容；具体职责已拆分至 `./rooms/`：
 * - rooms/types.ts：共享类型与数据源策略接口
 * - rooms/use-room-directory.ts：左列名录、快照、图标、七级排序、关闭态与临时房
 * - rooms/use-small-room-gate.ts：小房间发现、门禁状态机、答题确认与定时重查
 * - rooms/use-room-message-session.ts：一等 ChannelSession、分页/轮询、精华与消息范围
 * - rooms/use-room-qchat.ts：QChat 串行订阅、实时推送、发言冷却与删消息
 */
import type { PocketRoomChannel } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ChannelRef, PocketRoomChatStatus, PocketRoomViewMode, RoomMessagePageSource } from './rooms/types'
import { pocketAccountKey } from '@common/pocket-accounts'
import { isRoomAccessDeniedError } from '@common/pocket-room-access'
import { createRoomQChatPreview } from '@renderer/dev/room-qchat-preview'
import { lookupMemberRoomChannel } from '@renderer/services/room-channel'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { perfLog } from '@renderer/utils/debug'
import { useDocumentVisibility } from '@vueuse/core'
import { computed, getCurrentInstance, onActivated, onDeactivated, onMounted, onScopeDispose, ref, watch } from 'vue'
import { useRoomDirectory } from './rooms/use-room-directory'
import { useRoomMessageSession } from './rooms/use-room-message-session'
import { useRoomQChat } from './rooms/use-room-qchat'
import { isChannelMissing, useSmallRoomGate } from './rooms/use-small-room-gate'

export type { PocketRoom, PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode } from './rooms/types'

export function usePocketRooms() {
  const { findMemberByUserId } = useMemberDirectoryStore()

  const inComponent = !!getCurrentInstance()
  const pageActive = ref(false)
  const documentVisibility = useDocumentVisibility()
  let releaseLiveStatusPolling: (() => void) | null = null

  const loggedIn = computed(() => pocketAuthState.value.loggedIn)
  const selectedUserId = ref<number | null>(null)
  const viewMode = ref<PocketRoomViewMode>('room')

  const messagePollAllowed = () => documentVisibility.value === 'visible' && (!inComponent || pageActive.value)

  // 延迟绑定桥：解决 directory / gate / session / qchat 之间的回调互引用，避免 TDZ 与 lint 告警
  const bridge = {
    getSmallChannel: (): PocketRoomChannel | null => null,
    getMessages: (): PocketRoomMessageView[] => [],
    isOwnMessage: (_message: PocketRoomMessageView): boolean => false,
    clearChat: (): void => {},
    syncQChatChannel: async (): Promise<void> => {},
    getChatStatus: (): PocketRoomChatStatus => 'idle',
    getActiveChannel: (): ChannelRef | null => null,
    getIsPreviewMode: (): boolean => false,
    captureEpoch: (): number => 0,
    isCurrentEpoch: (_epoch: number): boolean => false,
    syncMessagePoll: (): void => {},
    leaveSmallPreview: (): void => {},
    isRoomClosed: (): boolean => false,
    isQChatHealthyForChannel: (): boolean => false,
    getRoomSyncPending: (): boolean => false,
    clearRoomSyncPending: (): void => {},
    resetQChatSessionState: (): void => {},
  }

  // 开发调试：小房间 QChat 只读预览数据源策略
  const smallRoomQChatPreview = createRoomQChatPreview({
    getSelectedUserId: () => selectedUserId.value,
    getSmallChannel: () => bridge.getSmallChannel(),
    getMessages: () => bridge.getMessages(),
    isOwnMessage: message => bridge.isOwnMessage(message),
  })

  const previewSource: RoomMessagePageSource = {
    supportsAppend: false,
    async fetchPage({ channel, mode, cursor, scope }) {
      if (mode === 'append')
        return { views: [], rawCount: 0, nextTime: 0, exactExhausted: true }
      const page = await smallRoomQChatPreview.fetchPage(channel, { mode, cursor, scope })
      return {
        views: page.views,
        rawCount: page.views.length,
        nextTime: page.nextTime,
        exactExhausted: true,
      }
    },
  }

  const directory = useRoomDirectory({
    getSelectedUserId: () => selectedUserId.value,
    getViewMode: () => viewMode.value,
    getSmallChannelServerId: () => bridge.getSmallChannel()?.serverId ?? '',
    onSelectedRoomRemoved: () => {
      void selectRoom(null)
    },
    onLoggedOut: () => {
      selectedUserId.value = null
      bridge.clearChat()
      clearAccountCaches()
      void bridge.syncQChatChannel()
    },
    onAccountChanged: () => {
      clearAccountCaches()
    },
  })

  const gate = useSmallRoomGate({
    getSelectedUserId: () => selectedUserId.value,
    getSelectedServerId: () => directory.selectedRoom.value?.serverId ?? '',
    getViewMode: () => viewMode.value,
    setViewModeValue: (mode) => { viewMode.value = mode },
    isOfficialAccount: directory.isOfficialAccount,
    getClosureOverride: directory.getClosureOverride,
    messagePollAllowed,
    getChatStatus: () => bridge.getChatStatus(),
    getActiveChannel: () => bridge.getActiveChannel(),
    getIsPreviewMode: () => bridge.getIsPreviewMode(),
    invalidateChannelMeta: directory.invalidateChannelMeta,
    ensureChannelMeta: directory.ensureChannelMeta,
    clearChat: () => bridge.clearChat(),
    syncMessagePoll: () => bridge.syncMessagePoll(),
    reopenActiveView,
    openChannel,
    leaveSmallPreview: () => bridge.leaveSmallPreview(),
  })

  const session = useRoomMessageSession({
    getSelectedUserId: () => selectedUserId.value,
    getViewMode: () => viewMode.value,
    isOfficialAccount: directory.isOfficialAccount,
    isRoomClosed: () => bridge.isRoomClosed(),
    isSmallLocked: () => gate.smallLocked.value,
    messagePollAllowed,
    isQChatHealthyForChannel: () => bridge.isQChatHealthyForChannel(),
    getRoomSyncPending: () => bridge.getRoomSyncPending(),
    clearRoomSyncPending: () => bridge.clearRoomSyncPending(),
    onAppendPreview: (text, msgTime) => directory.updateSelectedRoomPreview(selectedUserId.value, text, msgTime),
    onPermissionCleared: channelId => gate.markChannelPermissionCleared(channelId),
    applyRoomClosure: directory.applyRoomClosure,
    handleAccessDenied,
    onUserScopeChange: handleUserScopeChange,
    onClearChatExtra: () => bridge.resetQChatSessionState(),
    previewSource,
  })

  const qchat = useRoomQChat({
    getActiveChannel: () => session.getActiveChannel(),
    getIsPreviewMode: () => session.smallPreviewMode.value,
    getPreferVisitor: () => {
      const room = directory.selectedRoom.value
      if (!room)
        return false
      return room.temporary === true || room.followSource === 'local'
    },
    getChatStatus: () => session.chatStatus.value,
    getSelectedUserId: () => selectedUserId.value,
    getMessageScope: () => session.messageScope.value,
    getMessageCount: () => session.messages.value.length,
    getCanSpeak: () => session.canSpeak.value,
    getCooldownSeconds: () => session.roomPermission.value?.cdTime ?? 0,
    getIsSmallLocked: () => gate.smallLocked.value,
    isInComponent: () => inComponent,
    isPageActive: () => pageActive.value,
    messagePollAllowed,
    pollRoomMessages: force => session.pollRoomMessages(force),
    resetPollThrottle: () => session.resetPollThrottle(),
    mergeMessages: (incoming, mode) => session.mergeMessages(incoming, mode),
    removeDeletedMessage: id => session.removeDeletedMessage(id),
  })

  const roomClosed = computed(() =>
    viewMode.value === 'small'
      ? gate.smallRoomClosed.value
      : directory.closureOf(selectedUserId.value) !== undefined)

  bridge.getSmallChannel = () => gate.smallChannel.value
  bridge.getMessages = () => session.messages.value
  bridge.isOwnMessage = message => qchat.isOwnMessage(message)
  bridge.clearChat = () => session.clearChat()
  bridge.syncQChatChannel = () => qchat.syncQChatChannel()
  bridge.getChatStatus = () => session.chatStatus.value
  bridge.getActiveChannel = () => session.getActiveChannel()
  bridge.getIsPreviewMode = () => session.smallPreviewMode.value
  bridge.captureEpoch = () => session.captureEpoch()
  bridge.isCurrentEpoch = epoch => session.isCurrentEpoch(epoch)
  bridge.syncMessagePoll = () => session.syncMessagePoll()
  bridge.leaveSmallPreview = () => session.leaveSmallPreview()
  bridge.isRoomClosed = () => roomClosed.value
  bridge.isQChatHealthyForChannel = () => qchat.qchatStatus.value === 'connected' && qchat.hasActiveSubscription()
  bridge.getRoomSyncPending = () => qchat.roomSyncPending.value
  bridge.clearRoomSyncPending = () => {
    qchat.roomSyncPending.value = false
  }
  bridge.resetQChatSessionState = () => qchat.resetSessionState()

  const roomChannelName = computed(() => directory.roomChannelNameOf(session.roomPermission.value))
  const smallChannelName = computed(() => directory.smallChannelNameOf(gate.smallChannel.value, session.roomPermission.value))
  const roomChannelIcon = computed(() => directory.roomChannelIconOf())
  const smallChannelIcon = computed(() => directory.smallChannelIconOf(gate.smallChannel.value))

  /** 当前小房间处于任意门禁锁定态且本机开启 dev 只读预览开关时，可看 QChat 历史 */
  const smallPreviewAvailable = computed(() =>
    smallRoomQChatPreview.enabled.value
    && viewMode.value === 'small'
    && !!gate.smallChannel.value
    && !gate.smallRoomClosed.value
    && gate.smallGateLocked.value
    && (!gate.smallQuestionLoading.value || session.smallPreviewMode.value))

  /** 同房复查只暂停操作，保留已进入频道的身份，避免误关在途订单 */
  const currentChannelId = computed(() => {
    if (viewMode.value === 'small') {
      const channelId = gate.smallChannel.value?.channelId ?? ''
      const activeChannel = session.getActiveChannel()
      const rechecking = gate.smallQuestionLoading.value && session.chatStatus.value === 'ready'
        && !session.smallPreviewMode.value && activeChannel?.channelId === channelId
      return gate.smallLocked.value && !rechecking ? '' : channelId
    }
    return directory.selectedRoom.value?.channelId ?? ''
  })

  function clearAccountCaches(): void {
    session.clearAccountCaches()
    gate.clearAccountCaches()
    directory.clearAccountCaches()
  }

  function showClosedSmallRoom(): void {
    if (session.getActiveChannel())
      session.clearChat()
    session.chatStatus.value = 'ready'
    session.chatStatusText.value = ''
    session.syncMessagePoll()
    void qchat.syncQChatChannel()
  }

  async function openSmallPreview(userId: number, target: PocketRoomChannel): Promise<void> {
    if (!smallPreviewAvailable.value)
      return
    const currentActive = session.getActiveChannel()
    if (session.smallPreviewMode.value
      && currentActive?.serverId === target.serverId
      && currentActive?.channelId === target.channelId
      && (session.chatStatus.value === 'loading' || session.chatStatus.value === 'ready')) {
      return
    }
    session.clearChat()
    const channel: ChannelRef = { serverId: target.serverId, channelId: target.channelId }
    const epoch = session.captureEpoch()
    session.beginSession(channel, true)
    session.chatStatus.value = 'loading'
    session.chatStatusText.value = ''
    session.syncMessagePoll()
    await qchat.syncQChatChannel()
    if (!session.isCurrentEpoch(epoch) || !session.smallPreviewMode.value || session.getActiveChannel() !== channel
      || selectedUserId.value !== userId || viewMode.value !== 'small') {
      return
    }
    if (qchat.qchatStatus.value !== 'connected') {
      session.chatStatus.value = 'error'
      session.chatStatusText.value = qchat.qchatHint.value || '云信房间订阅失败'
      return
    }
    try {
      await session.fetchRoomPage(channel, 0, 'replace')
      if (!session.isCurrentEpoch(epoch) || !session.smallPreviewMode.value || session.getActiveChannel() !== channel
        || selectedUserId.value !== userId || viewMode.value !== 'small') {
        return
      }
      session.chatStatus.value = 'ready'
      session.chatStatusText.value = ''
    }
    catch (error) {
      if (session.isCurrentEpoch(epoch) && session.getActiveChannel() === channel && session.smallPreviewMode.value) {
        session.messages.value = []
        session.chatStatus.value = 'error'
        session.chatStatusText.value = error instanceof Error ? error.message : String(error)
      }
    }
  }

  function handleAccessDenied(channel: ChannelRef, error: unknown): boolean {
    if (session.getActiveChannel() !== channel || !isRoomAccessDeniedError(error))
      return false
    if (!gate.handleSmallRoomAccessDenied(channel, error)) {
      session.clearChat()
      session.chatStatus.value = 'error'
      session.chatStatusText.value = '暂无权限访问该频道'
      session.syncMessagePoll()
    }
    // clearChat 会保存可见消息，必须在清理会话之后移除所有范围的缓存。
    session.invalidateChannelCache(channel.serverId, channel.channelId)
    void qchat.syncQChatChannel()
    return true
  }

  async function openChannel(userId: number, channel: ChannelRef, fromNotification = false): Promise<void> {
    if (session.smallPreviewMode.value)
      session.leaveSmallPreview()
    const epoch = session.captureEpoch()
    const startedAt = performance.now()
    session.beginSession(channel, false)
    qchat.notifyChannelSwitching()
    session.chatStatus.value = 'loading'
    session.chatStatusText.value = ''
    session.restoreCachedMessages(channel)
    // 首屏消息最先发出，权限与精华随后并发，避免辅助请求抢占同域首屏连接。
    const pageRequest = session.fetchRoomPage(channel, 0, 'replace')
    void session.loadRoomPermission(userId, channel.channelId)
    void session.fetchEssencePage(channel, 'replace')
    try {
      await pageRequest
    }
    catch (error) {
      if (session.isCurrentEpoch(epoch)) {
        if (handleAccessDenied(channel, error))
          return
        if (viewMode.value === 'small' && gate.smallChannel.value?.channelId === channel.channelId && isChannelMissing(error)) {
          session.invalidateChannelCache(channel.serverId, channel.channelId)
          const next = await gate.refreshAfterDrop(userId, channel.channelId, channel.serverId)
          if (!session.isCurrentEpoch(epoch))
            return
          if (next && next.channelId !== channel.channelId && selectedUserId.value === userId) {
            gate.smallChannel.value = next
            if (!fromNotification) {
              viewMode.value = 'small'
              await openChannel(userId, next)
              return
            }
            // 通知只指向原频道。换房后保留新入口和门禁状态，回到大房间等用户主动选择。
            void gate.ensureSmallQuestion()
          }
          const bigChannel = directory.channelCache.get(userId)
          if (bigChannel) {
            await openChannel(userId, bigChannel)
            return
          }
          await selectRoom(userId)
          return
        }
        session.messages.value = []
        session.chatStatus.value = 'error'
        session.chatStatusText.value = error instanceof Error ? error.message : String(error)
      }
      return
    }
    if (!session.isCurrentEpoch(epoch) || selectedUserId.value !== userId)
      return
    session.chatStatus.value = 'ready'
    session.chatStatusText.value = ''
    session.syncMessagePoll()
    perfLog('room-open', {
      userId,
      channelId: channel.channelId,
      mode: viewMode.value,
      ms: Math.round(performance.now() - startedAt),
      messages: session.messages.value.length,
      scope: session.messageScope.value,
    })
    void qchat.syncQChatChannel()
  }

  async function selectRoom(userId: number | null, smallChannelId?: string): Promise<void> {
    const showingGate = gate.smallLocked.value && session.chatStatus.value === 'idle'
    if (!smallChannelId && userId === selectedUserId.value && (session.chatStatus.value === 'ready' || showingGate)) {
      if (showingGate && gate.smallQuestionLoading.value)
        return
      if (userId !== null) {
        gate.recheckSameRoomSmallChannel(userId)
        if (qchat.qchatStatus.value === 'disconnected')
          void qchat.syncQChatChannel()
      }
      return
    }
    session.clearChat()
    selectedUserId.value = userId
    // 换房默认范围初始化：直接写 rawScope，不触发重拉也不打断在途 openChannel
    session.setDefaultScope(userId !== null && directory.isOfficialAccount(userId) ? 'all' : 'member')
    viewMode.value = 'room'
    gate.resetForRoomSwitch()
    if (userId === null) {
      void qchat.syncQChatChannel()
      return
    }

    await openMemberRoom(userId, smallChannelId)
  }

  async function openMemberRoom(userId: number, smallChannelId?: string): Promise<void> {
    const epoch = session.captureEpoch()
    session.chatStatus.value = 'loading'
    session.chatStatusText.value = ''

    let channel = directory.channelCache.get(userId) ?? null
    if (!channel) {
      try {
        channel = await window.mainAPI.pocketGetRoomChannel(userId)
      }
      catch (error) {
        if (session.isCurrentEpoch(epoch)) {
          session.chatStatus.value = 'error'
          session.chatStatusText.value = error instanceof Error ? error.message : String(error)
        }
        return
      }
      if (!session.isCurrentEpoch(epoch))
        return
      if (!channel?.serverId || !channel?.channelId) {
        session.chatStatus.value = 'error'
        session.chatStatusText.value = '未解析到该成员的房间频道'
        return
      }
      directory.channelCache.set(userId, channel)
    }

    if (smallChannelId) {
      const discovery = gate.ensureSmallChannel(userId, false, true)
      void directory.ensureChannelMeta(channel.serverId)
      await discovery
      if (!session.isCurrentEpoch(epoch) || selectedUserId.value !== userId)
        return
      if (gate.smallChannel.value?.channelId === smallChannelId && gate.smallAlertsAvailable.value) {
        // 通知入口已强制复核过门禁，首屏拉取期间也不能自动跟随换房。
        viewMode.value = 'small'
        await openChannel(userId, gate.smallChannel.value, true)
        return
      }
      await openChannel(userId, channel)
      return
    }

    // 普通切房让首屏消息最先上路，小房间发现与频道资料随后并发补齐。
    const opening = openChannel(userId, channel)
    void gate.ensureSmallChannel(userId, false, false)
    void directory.ensureChannelMeta(channel.serverId)
    await opening
  }

  async function reopenActiveView(): Promise<void> {
    const userId = selectedUserId.value
    if (userId === null)
      return
    const mode = viewMode.value
    if (mode === 'small' && gate.smallChannel.value) {
      const channel = gate.smallChannel.value
      const knownClosed = channel.closed && gate.smallRoomClosed.value
      if (!knownClosed) {
        const epoch = session.captureEpoch()
        await gate.ensureSmallQuestion()
        if (!session.isCurrentEpoch(epoch) || viewMode.value !== 'small'
          || selectedUserId.value !== userId || gate.smallChannel.value?.channelId !== channel.channelId
          || gate.smallChannel.value?.serverId !== channel.serverId) {
          return
        }
      }
      if (knownClosed || gate.smallGateClosed.value) {
        showClosedSmallRoom()
        return
      }
      if (gate.smallLocked.value) {
        if (smallPreviewAvailable.value)
          await openSmallPreview(userId, channel)
        return
      }
      await openChannel(userId, channel)
      return
    }
    const channel = directory.channelCache.get(userId) ?? null
    if (channel) {
      if (mode === 'small')
        viewMode.value = 'room'
      await openChannel(userId, channel)
      return
    }
    viewMode.value = 'room'
    await openMemberRoom(userId)
  }

  async function setViewMode(mode: PocketRoomViewMode): Promise<void> {
    if (viewMode.value === mode)
      return
    viewMode.value = mode
    if (mode === 'small' && !gate.smallGateRetrySeconds.value)
      gate.smallAccessDeniedMessage.value = ''
    if (selectedUserId.value === null)
      return
    session.clearChat()
    await reopenActiveView()
  }

  async function openTemporaryRoom(
    userId: number,
    smallChannelId?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean, message?: string }> {
    if (!loggedIn.value)
      return { ok: false, message: '登录口袋48账号后才能查看房间' }

    const account = pocketAccountKey(pocketAuthState.value)
    const cancelled = () => signal?.aborted || !loggedIn.value || pocketAccountKey(pocketAuthState.value) !== account
    if (cancelled())
      return { ok: false }
    if (directory.rooms.value.some(room => room.userId === userId)) {
      await selectRoom(userId, smallChannelId)
      return { ok: true }
    }
    let channel: PocketRoomChannel | null
    try {
      channel = await lookupMemberRoomChannel(userId)
    }
    catch {
      return { ok: false, message: '房间查询失败，请稍后重试' }
    }
    if (cancelled())
      return { ok: false }
    if (!channel)
      return { ok: false, message: '未查询到该成员的大房间' }

    const member = await findMemberByUserId(userId).catch(() => null)
    if (cancelled())
      return { ok: false }
    directory.insertTemporaryRoom({
      userId,
      nickname: member?.realName || member?.nickname || `口袋用户 ${userId}`,
      avatar: member?.avatar || '',
      teamName: member?.teamName || '',
      teamColor: member?.teamColor || '',
      serverId: channel.serverId,
      channelId: channel.channelId,
      preview: '',
      previewTime: 0,
      live: directory.liveByUserId.value.get(userId) ?? null,
      temporary: true,
    })
    await selectRoom(userId, smallChannelId)
    return { ok: true }
  }

  function handleUserScopeChange(): void {
    if (selectedUserId.value === null)
      return
    if (!session.getActiveChannel()) {
      if (gate.smallLocked.value) {
        if (smallPreviewAvailable.value && gate.smallChannel.value)
          void openSmallPreview(selectedUserId.value, gate.smallChannel.value)
        else
          void gate.ensureSmallQuestion()
        return
      }
      session.clearChat()
      void reopenActiveView()
      return
    }
    void reloadCurrentMessages()
  }

  async function reloadCurrentMessages(): Promise<void> {
    const reload = session.reloadMessagesForScope()
    const epoch = session.captureEpoch()
    await reload
    // 切换范围会使在途的首屏失效，由最终成功的请求接手订阅。
    if (session.isCurrentEpoch(epoch) && session.chatStatus.value === 'ready' && !session.smallPreviewMode.value)
      void qchat.syncQChatChannel()
  }

  async function retryRoomMessages(): Promise<void> {
    const userId = selectedUserId.value
    if (userId === null || session.chatStatus.value !== 'error' || roomClosed.value)
      return
    if (session.smallPreviewMode.value) {
      if (smallPreviewAvailable.value && gate.smallChannel.value)
        await openSmallPreview(userId, gate.smallChannel.value)
      return
    }
    if (gate.smallLocked.value)
      return
    // 已有会话只重拉消息，避免重置消息范围、发言冷却或重复请求权限与精华。
    if (session.getActiveChannel())
      await reloadCurrentMessages()
    else
      await reopenActiveView()
  }

  function syncLiveStatusPolling(): void {
    const shouldPoll = pageActive.value && pocketAuthState.value.loggedIn && directory.rooms.value.length > 0
    if (shouldPoll && !releaseLiveStatusPolling) {
      releaseLiveStatusPolling = directory.acquireLiveStatusPolling()
    }
    else if (!shouldPoll && releaseLiveStatusPolling) {
      releaseLiveStatusPolling()
      releaseLiveStatusPolling = null
    }
  }

  function activatePage(): void {
    if (pageActive.value)
      return
    pageActive.value = true
    if (directory.listNeedsReload())
      void directory.load()
    if (session.getActiveChannel() && documentVisibility.value === 'visible')
      void session.pollRoomMessages(true)
    session.syncMessagePoll()
    gate.syncSmallGateRecheck()
  }

  // 切房首屏失败不会走正常的订阅交接，仍需释放上一间房的前台订阅。
  watch(session.chatStatus, (status) => {
    if (status === 'error' && !qchat.hasActiveSubscription() && !session.smallPreviewMode.value)
      void qchat.syncQChatChannel()
  })

  // 门禁生效后立即丢弃已加载消息并退订
  watch(() => gate.smallLocked.value && !gate.smallQuestionLoading.value, (locked) => {
    if (locked && session.getActiveChannel() && !session.smallPreviewMode.value) {
      session.clearChat()
      void qchat.syncQChatChannel()
    }
  })

  // 复查确认小房间已关闭：清空消息、退订并展示关闭空态
  watch(gate.smallGateClosed, (closed) => {
    if (closed && viewMode.value === 'small' && !session.smallPreviewMode.value)
      showClosedSmallRoom()
  })

  // 预览可用性变化：自动进入或退出只读预览
  watch(smallPreviewAvailable, (available) => {
    if (available) {
      const userId = selectedUserId.value
      const channel = gate.smallChannel.value
      if (userId !== null && channel && viewMode.value === 'small' && gate.smallLocked.value)
        void openSmallPreview(userId, channel)
      return
    }
    if (!session.smallPreviewMode.value)
      return
    session.clearChat()
    void qchat.syncQChatChannel()
  })

  // 窗口隐藏暂停轮询；恢复可见立即补拉
  watch(documentVisibility, (visibility) => {
    if (visibility === 'visible' && messagePollAllowed() && session.getActiveChannel())
      void session.pollRoomMessages(true)
    session.syncMessagePoll()
    gate.syncSmallGateRecheck()
  })

  // 锁定态、页面可见性/激活态变化时同步重查定时器
  watch([gate.smallLocked, gate.smallRequiresAnswer, gate.smallGateNotice, viewMode, pageActive, documentVisibility], () => {
    gate.syncSmallGateRecheck()
  })

  watch([pageActive, loggedIn, () => directory.rooms.value.length], () => {
    syncLiveStatusPolling()
  }, { immediate: true })

  // 退出或切换账号时撤销上一账号的订阅和页面数据
  watch([loggedIn, () => pocketAccountKey(pocketAuthState.value)], ([value], [wasLoggedIn]) => {
    if (wasLoggedIn) {
      directory.rooms.value = []
      selectedUserId.value = null
      directory.clearAccountCaches()
      session.clearChat()
      void qchat.syncQChatChannel()
    }
    if (value || wasLoggedIn)
      void directory.load()
  })

  if (inComponent) {
    // 异步 authReady 后在已激活的 <KeepAlive> 内首次挂载子组件时，Vue 只触发 onMounted 不触发 onActivated
    onMounted(() => activatePage())
    onActivated(() => activatePage())
    onDeactivated(() => {
      pageActive.value = false
      session.pauseMessagePoll()
      gate.pauseSmallGateRecheck()
    })
  }

  onScopeDispose(() => {
    pageActive.value = false
    releaseLiveStatusPolling?.()
    releaseLiveStatusPolling = null
    gate.dispose()
    session.dispose()
    qchat.dispose()
  })

  return {
    rooms: directory.rooms,
    pageActive,
    loading: directory.loading,
    loadError: directory.loadError,
    pocketFollowError: directory.pocketFollowError,
    hiddenRoomCount: directory.hiddenRoomCount,
    loggedIn,
    selectedUserId,
    selectedRoom: directory.selectedRoom,
    messages: session.messages,
    chatEpoch: session.chatEpoch,
    messageTrimAllowed: session.messageTrimAllowed,
    messageScope: session.messageScope,
    viewMode,
    smallChannel: gate.smallChannel,
    roomChannelName,
    smallChannelName,
    roomChannelIcon,
    smallChannelIcon,
    selectedServerMeta: directory.selectedServerMeta,
    roomPermission: session.roomPermission,
    channelMetaLoading: directory.channelMetaLoading,
    smallRequiresAnswer: gate.smallRequiresAnswer,
    smallGateConfirmed: gate.smallGateConfirmed,
    smallAlertsAvailable: gate.smallAlertsAvailable,
    handleSmallRoomAccessDenied: gate.handleSmallRoomAccessDenied,
    smallLocked: gate.smallLocked,
    smallPreviewMode: session.smallPreviewMode,
    smallPreviewAvailable,
    smallQuestion: gate.smallQuestion,
    smallQuestionLoading: gate.smallQuestionLoading,
    smallGateNotice: gate.smallGateNotice,
    smallGateRetrySeconds: gate.smallGateRetrySeconds,
    smallRoomClosed: gate.smallRoomClosed,
    smallRoomPreview: gate.smallRoomPreview,
    chatStatus: session.chatStatus,
    chatStatusText: session.chatStatusText,
    roomClosed,
    isRoomClosedOf: directory.isRoomClosedOf,
    isOfficialAccount: directory.isOfficialAccount,
    archiveChannelOf: directory.archiveChannelOf,
    historyExhausted: session.historyExhausted,
    historyError: session.historyError,
    loadingMore: session.loadingMore,
    essenceMessages: session.essenceMessages,
    essenceLoading: session.essenceLoading,
    essenceExhausted: session.essenceExhausted,
    loadMoreEssence: session.loadMoreEssence,
    load: directory.load,
    refresh: directory.load,
    selectRoom,
    setViewMode,
    unlockSmall: gate.unlockSmall,
    retrySmallGate: gate.retrySmallGate,
    retryRoomMessages,
    openTemporaryRoom,
    closeTemporaryRoom: directory.closeTemporaryRoom,
    pollRoomMessages: session.pollRoomMessages,
    applyRoomFollowSource: directory.applyRoomFollowSource,
    listNeedsReload: directory.listNeedsReload,
    loadMoreHistory: session.loadMoreHistory,
    openSharedLive: directory.openSharedLive,
    isSharedLiveOnAir: directory.isSharedLiveOnAir,
    qchatStatus: qchat.qchatStatus,
    qchatHint: qchat.qchatHint,
    roomSyncPending: qchat.roomSyncPending,
    retryQChatConnection: qchat.retryQChatChannel,
    canSpeak: session.canSpeak,
    canSendGift: session.canSendGift,
    currentChannelId,
    sendBusy: qchat.sendBusy,
    sendCooldownLeft: qchat.sendCooldownLeft,
    replyTarget: qchat.replyTarget,
    isOwnMessage: qchat.isOwnMessage,
    canReplyMessage: qchat.canReplyMessage,
    canDeleteMessage: qchat.canDeleteMessage,
    startReply: qchat.startReply,
    cancelReply: qchat.cancelReply,
    sendMessage: qchat.sendMessage,
    deleteOwnMessage: qchat.deleteOwnMessage,
  }
}
