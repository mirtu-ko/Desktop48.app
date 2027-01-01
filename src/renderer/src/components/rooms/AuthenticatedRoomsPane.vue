<script setup lang="ts">
import type { RoomChannelTab } from '@renderer/components/rooms/RoomChannelNav.vue'
// 已登录用户的房间双栏视图：组装 usePocketRooms 与视口滚动/未读分割线/长文折叠/到达高亮 composables。
// 仅在 authReady && loggedIn 时挂载，游客模式不实例化完整房间编排层。
import type { RoomMenuItem, RoomMenuTarget } from '@renderer/components/rooms/RoomMessageMenu.vue'
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import type { PocketRoomCopyKey, PocketRoomMessageKind, PocketRoomMessageView, PocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import type { MessageImageMeta } from '@renderer/utils/room-message-layout'
import type { Component } from 'vue'
import { pocketAccountKey } from '@common/pocket-accounts'
import { ArrowRight, ChatDotRound, Delete, DocumentCopy, Link, Microphone, Picture, Refresh, StarFilled, VideoCamera } from '@element-plus/icons-vue'
import LiveGiftPanel from '@renderer/components/player/LiveGiftPanel.vue'
import FanpaiComposer from '@renderer/components/rooms/FanpaiComposer.vue'
import RoomAlbum from '@renderer/components/rooms/RoomAlbum.vue'
import RoomAlertSettings from '@renderer/components/rooms/RoomAlertSettings.vue'
import RoomChannelCard from '@renderer/components/rooms/RoomChannelCard.vue'
import RoomChannelNav from '@renderer/components/rooms/RoomChannelNav.vue'
import RoomComposer from '@renderer/components/rooms/RoomComposer.vue'
import RoomDateDialog from '@renderer/components/rooms/RoomDateDialog.vue'
import RoomDirectoryList from '@renderer/components/rooms/RoomDirectoryList.vue'
import RoomEssenceDialog from '@renderer/components/rooms/RoomEssenceDialog.vue'
import RoomListItem from '@renderer/components/rooms/RoomListItem.vue'
import RoomMessageRow from '@renderer/components/rooms/RoomMessageRow.vue'
import RoomMessageToolbar from '@renderer/components/rooms/RoomMessageToolbar.vue'
import RoomProfileCard from '@renderer/components/rooms/RoomProfileCard.vue'
import RoomSmallGateCard from '@renderer/components/rooms/RoomSmallGateCard.vue'
import RoomWorkspace from '@renderer/components/rooms/RoomWorkspace.vue'
import TeamBadge from '@renderer/components/rooms/TeamBadge.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useRoomArrivals } from '@renderer/composables/rooms/use-room-arrivals'
import { useRoomFollow } from '@renderer/composables/rooms/use-room-follow'
import { useRoomLoadFeedback } from '@renderer/composables/rooms/use-room-load-feedback'
import { useRoomLongText } from '@renderer/composables/rooms/use-room-long-text'
import { useRoomUnreadDivider } from '@renderer/composables/rooms/use-room-unread-divider'
import { useRoomViewportScroll } from '@renderer/composables/rooms/use-room-viewport-scroll'
import { hasUnreadPocketMessages, refreshUnreadPocketMessages } from '@renderer/composables/use-pocket-messages'
import { usePocketRooms } from '@renderer/composables/use-pocket-rooms'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { ensureMessageFontSize, messageFontSize } from '@renderer/stores/message-font'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { markAllRoomsRead, markRoomRead, unreadChannelOf, unreadCountOf, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { ensureRoomMessageDisplay, roomMessageDisplay } from '@renderer/stores/room-message-display'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { copyText } from '@renderer/utils/clipboard'
import { confirmDanger } from '@renderer/utils/confirm'
import { debugLog } from '@renderer/utils/debug'
import { isDevRoomMessageDumpEnabled } from '@renderer/utils/dev-flags'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { POCKET_ROOM_COPY_LABELS, pocketRoomCopyTargets, resolvePocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import { resolveRoomBackground, resolveRoomBackgroundValue, roomBackgroundPositionForSize } from '@renderer/utils/room-background'
import { resolveDateChannel, resolveRoomArchiveStart } from '@renderer/utils/room-date-jump'
import { shouldTrackRoomEnter } from '@renderer/utils/room-enter-tracker'
import { computeMessageDividers, EMPTY_IMAGE_LIST_STATE, syncMessageImageList } from '@renderer/utils/room-message-layout'
import { unreadBadgeText } from '@renderer/utils/room-unread'
import { trackEvent } from '@renderer/utils/umami'
import { pauseAllVideos } from '@renderer/utils/video-solo'
import { useDocumentVisibility, useEventListener, useResizeObserver, useWindowFocus } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const emit = defineEmits<{
  togglePin: [userId: number, from: 'menu' | 'header', starName: string]
  openDetail: [userId: number]
  openMenu: [event: MouseEvent, payload: RoomMenuTarget]
  closeMenu: []
}>()

const router = useRouter()
const route = useRoute()

const {
  rooms,
  pageActive,
  loading,
  loadError,
  pocketFollowError,
  hiddenRoomCount,
  loggedIn,
  selectedRoom,
  roomPermission,
  selectedUserId,
  messages,
  chatEpoch,
  messageTrimAllowed,
  messageScope,
  viewMode,
  smallChannel,
  roomChannelName,
  smallChannelName,
  roomChannelIcon,
  smallChannelIcon,
  selectedServerMeta,
  channelMetaLoading,
  smallRequiresAnswer,
  smallGateConfirmed,
  smallLocked,
  smallPreviewMode,
  smallAlertsAvailable,
  smallQuestion,
  smallQuestionLoading,
  smallGateNotice,
  smallGateRetrySeconds,
  smallRoomClosed,
  smallRoomPreview,
  chatStatus,
  chatStatusText,
  roomClosed,
  isRoomClosedOf,
  isOfficialAccount,
  archiveChannelOf,
  historyExhausted,
  historyError,
  loadingMore,
  essenceMessages,
  essenceLoading,
  essenceExhausted,
  loadMoreEssence,
  load,
  selectRoom,
  retryRoomMessages,
  retrySmallGate,
  setViewMode,
  unlockSmall,
  handleSmallRoomAccessDenied,
  openTemporaryRoom,
  closeTemporaryRoom,
  pollRoomMessages,
  applyRoomFollowSource,
  loadMoreHistory,
  openSharedLive,
  isSharedLiveOnAir,
  qchatStatus,
  qchatHint,
  roomSyncPending,
  retryQChatConnection,
  canSpeak,
  canSendGift,
  currentChannelId,
  sendBusy,
  sendCooldownLeft,
  replyTarget,
  canReplyMessage,
  canDeleteMessage,
  startReply,
  cancelReply,
  sendMessage,
  deleteOwnMessage,
} = usePocketRooms()

const docVisibility = useDocumentVisibility()
const pageVisible = computed(() => pageActive.value && docVisibility.value === 'visible')
// 切到别的应用时房间仍可能可见。此时贴底自动已读会立刻撤回刚弹出的通知。
const windowFocused = useWindowFocus()
const detailsDrawerOpen = ref(false)
const readingRoom = computed(() => pageVisible.value && windowFocused.value && !detailsDrawerOpen.value)

// 房间页性能采样（仅开发模式）
let roomPerfSampler: ReturnType<typeof startPerfSampler> | null = null
watch(pageVisible, (visible) => {
  if (!visible)
    pauseAllVideos()
  if (visible && !roomPerfSampler) {
    roomPerfSampler = startPerfSampler('room-page', {
      extra: () => ({
        rooms: rooms.value.length,
        messages: messages.value.length,
        selected: selectedUserId.value ?? 0,
        status: chatStatus.value,
        qchat: qchatStatus.value,
        view: viewMode.value,
      }),
    })
  }
  else if (!visible && roomPerfSampler) {
    roomPerfSampler.stop()
    roomPerfSampler = null
  }
}, { immediate: true })
onUnmounted(() => {
  roomPerfSampler?.stop()
  roomPerfSampler = null
})

// 切到房间页或切换账号时按需轻量拉取消息盒子首页，刷新「消息」切换红点
watch([pageActive, () => pocketAccountKey(pocketAuthState.value)], ([active, account], [, prevAccount]) => {
  if (prevAccount !== undefined && prevAccount !== account)
    hasUnreadPocketMessages.value = false
  if (active)
    void refreshUnreadPocketMessages()
}, { immediate: true })

const essenceOpen = ref(false)
const dateOpen = ref(false)
const fanpaiOpen = ref(false)
const smallSubmitting = ref(false)

function openDateDialog() {
  dateOpen.value = true
  trackEvent('room:date_open')
}

type RoomEntrySource = 'list' | 'query' | 'search'

function trackRoomEnter(userId: number, from: RoomEntrySource) {
  const starName = rooms.value.find(room => room.userId === userId)?.nickname || ''
  if (shouldTrackRoomEnter(userId, starName))
    trackEvent('rooms:enter', { starName, from })
}

const { findMemberByUserId } = useMemberDirectoryStore()
const { displayTeamOf } = useMemberTeamPromotionStore()
const { isRoomPinned } = useRoomPinsStore()
const { unreadRooms, roomAlerts } = usePocketUnreadStore()

function onToggleRoomPin(userId: number, from: 'menu' | 'header') {
  const starName = rooms.value.find(room => room.userId === userId)?.nickname || ''
  emit('togglePin', userId, from, starName)
}

function roomAlertHint(room: PocketRoom, official: boolean): string {
  if (room.temporary || official)
    return ''
  const prefs = roomAlerts.value[room.userId]
  if (!prefs)
    return ''
  const enabled: string[] = []
  if (prefs.room)
    enabled.push('大房间消息')
  if (prefs.small)
    enabled.push('小房间消息')
  if (prefs.live)
    enabled.push('开播')
  return enabled.length ? `已开启${enabled.join('、')}通知` : ''
}

const displayRooms = computed(() => rooms.value.map((room) => {
  const unread = unreadCountOf(room.userId)
  const official = isOfficialAccount(room.userId)
  return {
    userId: room.userId,
    nickname: room.nickname,
    avatar: room.avatar,
    teamName: room.teamName,
    teamColor: room.teamColor,
    serverId: room.serverId,
    channelId: room.channelId,
    live: room.live,
    followSource: room.followSource,
    temporary: room.temporary,
    get preview() { return room.preview },
    get previewTime() { return room.previewTime },
    pinned: isRoomPinned(room.userId),
    alertHint: roomAlertHint(room, official),
    displayTeam: displayTeamOf(room.userId, room.teamName, room.teamColor),
    unreadText: unread ? unreadBadgeText(unread) : '',
    closed: isRoomClosedOf(room.userId),
    official,
  }
}))
const selectedRoomTeam = computed(() => selectedRoom.value
  ? displayTeamOf(selectedRoom.value.userId, selectedRoom.value.teamName, selectedRoom.value.teamColor)
  : { teamName: '', teamColor: '' })
const selectedRoomOfficial = computed(() =>
  !!selectedRoom.value && !selectedRoomTeam.value.teamName && isOfficialAccount(selectedRoom.value.userId))
const selectedRoomPinned = computed(() => !!selectedRoom.value && isRoomPinned(selectedRoom.value.userId))

// 按频道区分正在查看的房间，避免读大房间时漏计小房间未读。
watch([pageVisible, selectedUserId, viewMode, chatStatus, smallAlertsAvailable], ([active, id, mode, status, small]) => {
  void window.mainAPI.pocketAlertView(active && (mode === 'room' || small) && status === 'ready' ? id : null, mode)
})
onUnmounted(() => void window.mainAPI.pocketAlertView(null))
const unreadRoomCount = computed(() => Object.values(unreadRooms.value).filter(entry => entry.count > 0).length)
const markAllReadHint = computed(() => unreadRoomCount.value > 0
  ? `全部标为已读（${unreadRoomCount.value} 个房间有未读）`
  : '暂无未读')
const markAllReadBusy = ref(false)

async function onMarkAllRoomsRead() {
  if (markAllReadBusy.value || unreadRoomCount.value === 0)
    return
  markAllReadBusy.value = true
  try {
    const result = await markAllRoomsRead()
    if (!result) {
      ElMessage.error('一键已读失败，请稍后重试')
      return
    }
    if (result.rooms > 0)
      ElMessage.success(`已将 ${result.rooms} 个房间标为已读`)
  }
  finally {
    markAllReadBusy.value = false
  }
}

const roomJoinTime = ref('')
let joinLookupSeq = 0
watch(selectedUserId, async (userId) => {
  const seq = ++joinLookupSeq
  roomJoinTime.value = ''
  if (userId === null)
    return
  try {
    const member = await findMemberByUserId(userId)
    if (seq === joinLookupSeq)
      roomJoinTime.value = member?.joinTime || ''
  }
  catch {
    // 名录未同步：保留空值，由起点计算回落
  }
}, { immediate: true })

const roomBackgroundValue = computed(() => {
  if (!roomMessageDisplay.value.roomMessageShowBackground)
    return ''
  return resolveRoomBackgroundValue(roomPermission.value)
})
const roomBackground = computed(() => resolveRoomBackground(roomBackgroundValue.value))
const roomBackgroundImageState = ref<'loading' | 'loaded' | 'error'>('loading')
const roomBackgroundPosition = ref('center')
watch(() => (roomBackground.value?.kind === 'image' ? roomBackground.value.url : ''), () => {
  roomBackgroundImageState.value = 'loading'
  roomBackgroundPosition.value = 'center'
}, { flush: 'sync' })
function onRoomBackgroundLoad(event: Event) {
  const image = event.target as HTMLImageElement | null
  if (image)
    roomBackgroundPosition.value = roomBackgroundPositionForSize(image.naturalWidth, image.naturalHeight)
  roomBackgroundImageState.value = 'loaded'
}
const roomBackgroundTone = computed(() => {
  const bg = roomBackground.value
  if (!bg)
    return undefined
  if (bg.kind === 'image')
    return roomBackgroundImageState.value === 'loaded' ? bg.tone : undefined
  return bg.tone
})

const roomArchiveStart = computed(() => resolveRoomArchiveStart(roomJoinTime.value))
const dateTarget = computed(() => {
  const closed = roomClosed.value
  const archive = viewMode.value === 'small' ? null : archiveChannelOf(selectedUserId.value)
  return {
    channel: resolveDateChannel({
      closed,
      archive,
      viewMode: viewMode.value,
      small: smallChannel.value,
      room: selectedRoom.value,
    }),
    missing: closed && !archive,
  }
})

watch(smallLocked, (locked) => {
  if (locked) {
    dateOpen.value = false
    essenceOpen.value = false
  }
})

const { selectedPocketFollowed, selectedLocalFollowed, pocketFollowBusy, localFollowBusy, toggleFollow } = useRoomFollow({
  selectedRoom,
  loading,
  pocketFollowError,
  applyRoomFollowSource,
})

// ===== 视口滚动 / 未读分割线 / 长文折叠 / 到达高亮 =====
let longTextMeasureRef = () => {}
let unreadUserScrollUpRef = () => {}
let unreadIsEntryBusyRef = () => false
let resetCardStateRef = () => {}

const {
  listRef,
  atBottom,
  newCount,
  prefersReducedMotion,
  onListScroll,
  onLoadMore,
  onMediaLoad,
  scrollToBottom,
  cancelSmoothScroll,
  fillLoadPage,
  onListVideoPlay,
  onListVideoPause,
  resetForRoomSwitch,
} = useRoomViewportScroll({
  messages,
  messageTrimAllowed,
  selectedUserId,
  viewMode,
  chatStatus,
  pageVisible: readingRoom,
  loadingMore,
  historyExhausted,
  historyError,
  loadMoreHistory,
  markRead: markRoomRead,
  isEntryBusy: () => unreadIsEntryBusyRef(),
  onUserScrollUp: () => unreadUserScrollUpRef(),
  onMeasureNewMessages: () => longTextMeasureRef(),
  onResetCardState: () => resetCardStateRef(),
})

const {
  unreadAnchor,
  unreadJumped,
  unreadIndex,
  unreadShownLabel,
  unreadDividerText,
  unreadAnchorVisible,
  beginEntryMark,
  endEntryMark,
  isEntryBusy,
  resetUnreadAnchor,
  setUnreadAnchorEl,
  markRoomReadCapturing,
  settleRoomEnter,
  jumpToUnread,
} = useRoomUnreadDivider({
  listRef,
  messages,
  selectedUserId,
  viewMode,
  messageScope,
  chatStatus,
  roomClosed,
  historyExhausted,
  atBottom,
  pageVisible: readingRoom,
  getRouteMemberQuery: () => route.query.member,
  cancelSmoothScroll,
  scrollToBottom,
  fillLoadPage,
  prefersReducedMotion,
})
unreadIsEntryBusyRef = isEntryBusy
unreadUserScrollUpRef = () => {
  unreadJumped.value = true
}

const {
  COLLAPSE_LINES,
  longTextIds,
  isLongTextClamped,
  toggleLongText,
  measureLongText,
  resetLongText,
} = useRoomLongText({
  listRef,
  messages,
  messageFontSize,
  atBottom,
  scrollToBottom: () => scrollToBottom(),
})
longTextMeasureRef = () => measureLongText(false)

const {
  ARRIVE_FLASH_MS,
  arrivingIds,
  resetArrivals,
} = useRoomArrivals({
  messages,
  chatEpoch,
  atBottom,
})

resetCardStateRef = () => {
  resetLongText()
  resetArrivals()
  emit('closeMenu')
}

async function onViewModeChange(mode: 'room' | 'small') {
  detailsDrawerOpen.value = false
  if (mode === viewMode.value)
    return
  const userId = selectedUserId.value
  if (mode !== 'room') {
    const hadUnread = userId !== null ? unreadChannelOf(userId).small : 0
    resetUnreadAnchor()
    beginEntryMark()
    try {
      await setViewMode(mode)
      if (userId !== null && hadUnread > 0) {
        if (smallGateConfirmed.value) {
          await markRoomReadCapturing(userId, 'small', hadUnread)
        }
        else if (!smallLocked.value && chatStatus.value === 'ready') {
          const hasContent = messages.value.length > 0
          if (hasContent || messageScope.value === 'all') {
            await markRoomReadCapturing(userId, 'small', hasContent ? hadUnread : 0, hasContent)
            if (hasContent && selectedUserId.value === userId && viewMode.value === 'small') {
              await nextTick()
              scrollToBottom()
            }
          }
        }
      }
    }
    finally {
      endEntryMark()
    }
    return
  }
  const hadUnread = userId !== null ? unreadChannelOf(userId).big : 0
  resetUnreadAnchor()
  beginEntryMark()
  try {
    await setViewMode(mode)
    if (userId !== null)
      await settleRoomEnter(userId, hadUnread)
  }
  finally {
    endEntryMark()
  }
}

const roomTabs = computed<RoomChannelTab[]>(() => {
  const userId = selectedRoom.value?.userId
  if (userId === undefined)
    return []
  const unread = unreadChannelOf(userId)
  const tabs: RoomChannelTab[] = [
    { mode: 'room', name: roomChannelName.value || '房间', icon: roomChannelIcon.value, unread: unread.big, locked: false, closed: isRoomClosedOf(userId) },
  ]
  if (smallChannel.value) {
    tabs.push({
      mode: 'small',
      name: smallChannelName.value || '小房间',
      icon: smallChannelIcon.value,
      unread: unread.small,
      locked: smallGateConfirmed.value,
      closed: smallRoomClosed.value,
    })
  }
  return tabs
})

const roomHeadSubtitle = computed(() => {
  if (selectedRoom.value?.live?.title)
    return selectedRoom.value.live.title
  return selectedServerMeta.value?.serverName || '房间留言'
})

const showRoomMessages = computed(() => !smallLocked.value || smallPreviewMode.value)
const scopeSwitchDisabled = computed(() =>
  viewMode.value === 'small' && (smallSubmitting.value || chatStatus.value === 'loading'))
const smallGateResetKey = computed(() =>
  [
    selectedUserId.value ?? '',
    viewMode.value,
    smallChannel.value?.channelId ?? '',
    smallQuestion.value?.questionId ?? '',
    pocketAccountKey(pocketAuthState.value),
  ].join('|'))

watch([selectedUserId, viewMode], () => {
  pauseAllVideos()
})

const liveCount = ref(0)
watch(rooms, (list) => {
  liveCount.value = list.filter(room => room.live).length
  if (import.meta.env.DEV) {
    debugLog('rooms-page', '获取频道列表完成', {
      count: list.length,
      liveCount: liveCount.value,
      hiddenRoomCount: hiddenRoomCount.value,
      rooms: list.map(room => ({
        userId: room.userId,
        nickname: room.nickname,
        serverId: room.serverId,
        channelId: room.channelId,
        liveId: room.live?.liveId ?? '',
        previewTime: room.previewTime,
      })),
    })
  }
}, { immediate: true })

watch([selectedUserId, chatStatus], ([userId, status]) => {
  if (!import.meta.env.DEV)
    return
  const room = rooms.value.find(item => item.userId === userId) ?? null
  debugLog('rooms-page', '频道详情状态更新', {
    userId,
    status,
    statusText: chatStatusText.value,
    messageCount: messages.value.length,
    room: room
      ? {
          userId: room.userId,
          nickname: room.nickname,
          serverId: room.serverId,
          channelId: room.channelId,
          liveId: room.live?.liveId ?? '',
          previewTime: room.previewTime,
        }
      : null,
  })
}, { immediate: true })

watch(chatStatus, (status) => {
  if (status !== 'ready' || !import.meta.env.DEV)
    return
  if (isDevRoomMessageDumpEnabled())
    debugLog('rooms-page', '进入房间获取的消息列表', JSON.parse(JSON.stringify(messages.value)))
  else
    debugLog('rooms-page', `进入房间消息列表就绪：${messages.value.length} 条`)
})

function onRoomWrapDblClick(room: PocketRoom, event: MouseEvent) {
  if ((event.target as HTMLElement).closest('.room-temp-close'))
    return
  if (room.userId === selectedUserId.value)
    scrollToBottom(true)
}

async function settleEnteredRoom(
  userId: number,
  hadUnread: { big: number, small: number },
  from: RoomEntrySource,
  smallChannelId?: string,
) {
  if (smallChannelId && viewMode.value === 'small')
    await settleRoomEnter(userId, hadUnread.small, 'small')
  else if (!smallChannelId && from !== 'list' && viewMode.value === 'small')
    await onViewModeChange('room')
  else
    await settleRoomEnter(userId, hadUnread.big)
}

async function enterRoom(userId: number, from: RoomEntrySource = 'list', smallChannelId?: string) {
  detailsDrawerOpen.value = false
  trackRoomEnter(userId, from)
  const hadUnread = unreadChannelOf(userId)
  const targetMode = smallChannelId ? 'small' : 'room'
  const sameView = userId === selectedUserId.value && viewMode.value === targetMode && chatStatus.value === 'ready'
  const targetUnread = targetMode === 'small' ? hadUnread.small : hadUnread.big
  // 已停在目标房间且当前频道无剩余未读（如点通知唤回窗口时 readingRoom 监听刚截完锚点或正在截锚点）：
  // 保留既有未读分割线，同时对通知跳转补拉一次最新消息，避免清空锚点或覆写为 0。
  if (sameView && targetUnread <= 0) {
    await selectRoom(userId, smallChannelId)
    if (from === 'query')
      void pollRoomMessages(true)
    return
  }
  resetUnreadAnchor()
  beginEntryMark()
  try {
    await selectRoom(userId, smallChannelId)
    if (sameView)
      await pollRoomMessages(true)
    await settleEnteredRoom(userId, hadUnread, from, smallChannelId)
  }
  finally {
    endEntryMark()
  }
}

async function enterTemporaryRoom(userId: number, from: 'query' | 'search', signal: AbortSignal, smallChannelId?: string) {
  const hadUnread = unreadChannelOf(userId)
  beginEntryMark()
  try {
    const result = await openTemporaryRoom(userId, smallChannelId, signal)
    if (signal.aborted)
      return false
    if (result.ok) {
      if (selectedUserId.value !== userId)
        return false
      detailsDrawerOpen.value = false
      resetUnreadAnchor()
      trackRoomEnter(userId, from)
      await settleEnteredRoom(userId, hadUnread, from, smallChannelId)
      return true
    }
    if (from === 'query')
      trackEvent('rooms:enter', { from: 'query', result: 'fail' })
    ElMessage.warning(result.message || '未能打开该成员的大房间')
    return false
  }
  finally {
    endEntryMark()
  }
}

async function openSearchMember(userId: number, signal: AbortSignal) {
  if (rooms.value.some(room => room.userId === userId))
    await enterRoom(userId, 'search')
  else if (!await enterTemporaryRoom(userId, 'search', signal))
    return false
  return true
}

watch(() => route.query.member, async (value, _previous, onCleanup) => {
  const userId = Number(Array.isArray(value) ? value[0] : value)
  if (!Number.isFinite(userId) || userId <= 0)
    return
  const smallChannelId = typeof route.query.small === 'string' ? route.query.small : undefined
  if (rooms.value.some(room => room.userId === userId)) {
    await enterRoom(userId, 'query', smallChannelId)
  }
  else {
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    await enterTemporaryRoom(userId, 'query', controller.signal, smallChannelId)
  }
  if (route.path === '/rooms' && route.query.member === value)
    void router.replace({ query: { ...route.query, member: undefined, small: undefined } })
}, { immediate: true })

watch(selectedUserId, () => {
  fanpaiOpen.value = false
  resetForRoomSwitch()
  resetCardStateRef()
})

function isRoomOwner(message: PocketRoomMessageView): boolean {
  return selectedUserId.value !== null && message.userId === String(selectedUserId.value)
}

const quoteToneByMessageId = computed(() => {
  const byClientId = new Map<string, PocketRoomMessageView>()
  const byServerId = new Map<string, PocketRoomMessageView>()
  for (const item of messages.value) {
    if (item.msgIdClient)
      byClientId.set(item.msgIdClient, item)
    if (item.msgIdServer)
      byServerId.set(item.msgIdServer, item)
  }
  const tones = new Map<string, PocketRoomQuoteTone>()
  for (const item of messages.value) {
    if (!item.quote || item.kind === 'flip')
      continue
    const target = item.quote.messageId
      ? byClientId.get(item.quote.messageId) ?? byServerId.get(item.quote.messageId) ?? null
      : null
    tones.set(item.id, resolvePocketRoomQuoteTone(item.quote, target, selectedUserId.value))
  }
  return tones
})

void ensureMessageFontSize()
void ensureRoomMessageDisplay()

// ===== 发言输入条 =====
const roomDrafts = ref<Record<string, string>>({})
const draftKey = computed(() => (selectedUserId.value === null ? '' : `${selectedUserId.value}:${viewMode.value}`))
const draft = computed({
  get: () => (draftKey.value ? (roomDrafts.value[draftKey.value] ?? '') : ''),
  set: (value: string) => {
    const key = draftKey.value
    if (!key)
      return
    if (value)
      roomDrafts.value[key] = value
    else
      delete roomDrafts.value[key]
  },
})

watch(() => pocketAccountKey(pocketAuthState.value), () => {
  roomDrafts.value = {}
  fanpaiOpen.value = false
})

const composerMounted = computed(() =>
  loggedIn.value
  && !!selectedRoom.value
  && !smallLocked.value
  && !roomClosed.value)
const composerVisible = computed(() => composerMounted.value && chatStatus.value === 'ready')

const speakBlock = computed<'unfollowed' | 'muted' | null>(() => {
  if (!composerVisible.value)
    return null
  if (!pocketFollowError.value && !selectedPocketFollowed.value)
    return 'unfollowed'
  return canSpeak.value ? null : 'muted'
})
let speakBlockToastAt = 0

// 草稿始终留在本地。连接、发送回执和冷却只影响提交。
const composerUsable = computed(() => composerVisible.value && !speakBlock.value)
const canSubmit = computed(() =>
  composerUsable.value
  && !sendBusy.value
  && sendCooldownLeft.value === 0
  && qchatStatus.value === 'connected'
  && !!draft.value.trim())

const qchatConnectingSlow = ref(false)
let qchatSlowTimer: ReturnType<typeof setTimeout> | undefined
function resetQChatSlowTimer() {
  if (qchatSlowTimer) {
    clearTimeout(qchatSlowTimer)
    qchatSlowTimer = undefined
  }
  qchatConnectingSlow.value = false
  if (qchatStatus.value === 'connecting') {
    qchatSlowTimer = setTimeout(() => {
      qchatConnectingSlow.value = true
      qchatSlowTimer = undefined
    }, 8_000)
  }
}
watch(qchatStatus, resetQChatSlowTimer, { immediate: true })
onUnmounted(() => {
  if (qchatSlowTimer)
    clearTimeout(qchatSlowTimer)
})

const showQChatRetry = computed(() =>
  composerVisible.value
  && !speakBlock.value
  && (qchatStatus.value === 'disconnected'
    || qchatStatus.value === 'reconnecting'
    || (qchatStatus.value === 'connecting' && qchatConnectingSlow.value)))

const qchatRetryChannelKey = ref('')
const qchatRetryBusy = computed(() =>
  qchatRetryChannelKey.value !== '' && qchatRetryChannelKey.value === currentChannelId.value)
async function onRetryQChat() {
  const key = currentChannelId.value
  if (!key || qchatRetryBusy.value)
    return
  qchatRetryChannelKey.value = key
  resetQChatSlowTimer()
  try {
    await retryQChatConnection()
  }
  finally {
    if (qchatRetryChannelKey.value === key)
      qchatRetryChannelKey.value = ''
  }
}

const composerStatus = computed(() => {
  if (!composerVisible.value)
    return ''
  if (speakBlock.value === 'unfollowed')
    return '请关注后发言'
  if (speakBlock.value === 'muted')
    return '禁言中，暂不能发言'
  if (sendBusy.value)
    return ''
  if (qchatStatus.value === 'connecting')
    return qchatConnectingSlow.value ? '连接较慢，可重试连接' : '正在连接房间…'
  if (qchatStatus.value !== 'connected')
    return qchatHint.value || (qchatStatus.value === 'reconnecting' ? '正在重连…' : '房间未连接，可重试连接')
  return ''
})

const sendButtonLabel = computed(() => {
  if (sendBusy.value)
    return '发送中'
  if (sendCooldownLeft.value > 0)
    return `${Math.ceil(sendCooldownLeft.value / 1000)}s`
  return '发送'
})

const composerEl = ref<InstanceType<typeof RoomComposer> | null>(null)
const composerRef = computed(() => (composerEl.value?.$el as HTMLElement | undefined) ?? null)
const composerHeight = ref(0)

// ===== 房间送礼 =====
const giftPanel = ref<InstanceType<typeof LiveGiftPanel>>()
const giftOpen = ref(false)
const giftAccount = computed(() => pocketAccountKey(pocketAuthState.value))
const roomGiftLayerStyle = computed(() => ({ '--dm-compose-clearance': `${composerHeight.value}px` }))
watch([giftAccount, currentChannelId], () => {
  giftOpen.value = false
}, { flush: 'sync' })
watch([canSendGift, composerVisible], () => {
  if ((!canSendGift.value || !composerVisible.value) && !giftPanel.value?.hasOrder)
    giftOpen.value = false
}, { flush: 'sync' })

function toggleGiftPanel() {
  if (giftPanel.value?.sending)
    return
  if (!composerVisible.value || !canSendGift.value || !currentChannelId.value)
    return
  giftOpen.value = !giftOpen.value
}

useEventListener(window, 'pointerdown', (event: PointerEvent) => {
  if (!giftOpen.value || giftPanel.value?.sending || !(event.target instanceof Element))
    return
  if (event.target.closest('.gift-panel, .room-gift-toggle'))
    return
  giftOpen.value = false
})

const sendButtonHint = computed(() => {
  if (speakBlock.value === 'unfollowed')
    return '该成员未在口袋账号关注，关注后才能发言'
  if (speakBlock.value === 'muted')
    return '禁言中，暂不能发言'
  if (sendBusy.value)
    return '正在发送消息'
  if (sendCooldownLeft.value > 0)
    return `发言冷却中，${Math.ceil(sendCooldownLeft.value / 1000)}s 后可继续发送`
  if (qchatStatus.value !== 'connected')
    return '房间连接未就绪，暂不能发送'
  if (!draft.value.trim())
    return '请输入消息内容'
  return 'Enter 发送，Shift + Enter 换行'
})

function noticeSpeakBlock(): void {
  const block = speakBlock.value
  if (!block || Date.now() - speakBlockToastAt < 3000)
    return
  speakBlockToastAt = Date.now()
  trackEvent('room:send_blocked', { reason: block })
  ElMessage.info(block === 'unfollowed'
    ? '该成员未在口袋账号关注，关注后才能发言'
    : '当前处于禁言状态，暂时不能发言')
}

function onComposerClick(): void {
  if (speakBlock.value)
    noticeSpeakBlock()
}

function onDraftEnter(event: KeyboardEvent) {
  if (event.isComposing)
    return
  void onSendClick('enter')
}

async function onSendClick(via: 'enter' | 'button') {
  if (!composerUsable.value) {
    if (speakBlock.value)
      noticeSpeakBlock()
    return
  }
  if (!canSubmit.value)
    return
  const sendKey = draftKey.value
  const drafts = roomDrafts.value
  const original = draft.value
  const text = original.trim()
  const hasReply = replyTarget.value ? 'yes' : 'no'
  const result = await sendMessage(text)
  trackEvent('room:send', {
    result: result.ok ? 'ok' : 'fail',
    via,
    hasReply,
  })
  if (result.ok) {
    // 回执可能晚于下一次编辑或换号，只清理原账号下未改动的草稿。
    if (sendKey && drafts[sendKey] === original)
      delete drafts[sendKey]
    return
  }
  if (result.message)
    ElMessage.error(result.message)
}

async function confirmDeleteOwn(message: PocketRoomMessageView) {
  const channel = currentChannelId.value
  const owner = pocketAccountKey(pocketAuthState.value)
  if (!await confirmDanger('删除后所有人都看不到这条消息，确定删除吗？', '删除消息', { confirmButtonText: '删除' }))
    return
  if (channel !== currentChannelId.value || owner !== pocketAccountKey(pocketAuthState.value))
    return
  const result = await deleteOwnMessage(message)
  if (result.ok)
    ElMessage.success('消息已删除')
  else
    ElMessage.error(result.message || '删除失败')
}

useResizeObserver(
  composerRef,
  (entries) => {
    composerHeight.value = entries[0]?.borderBoxSize?.[0]?.blockSize
      ?? entries[0]?.contentRect.height
      ?? 0
    if (atBottom.value && chatStatus.value === 'ready')
      scrollToBottom()
  },
  { box: 'border-box' },
)
const newMsgFloatStyle = computed(() => ({
  bottom: `${12 + (composerMounted.value ? composerHeight.value : 0)}px`,
}))

// ===== 消息复制与右键菜单 =====
const copyIcons: Record<PocketRoomCopyKey, Component> = {
  text: DocumentCopy,
  image: Picture,
  audio: Microphone,
  video: VideoCamera,
  link: Link,
}

async function runCopy({ key, text }: { key: PocketRoomCopyKey, text: string }) {
  const label = POCKET_ROOM_COPY_LABELS[key]
  if (await copyText(text))
    ElMessage.success(`已${label}`)
  else
    ElMessage.error(`${label}失败`)
}

function copyPrimary(message: PocketRoomMessageView) {
  const first = pocketRoomCopyTargets(message)[0]
  if (first)
    void runCopy(first)
}

function openMessageMenu(event: MouseEvent, message: PocketRoomMessageView) {
  const items: RoomMenuItem[] = []
  if (canReplyMessage(message))
    items.push({ key: 'reply', label: '回复', icon: ChatDotRound, run: () => onQuickReply(message) })
  for (const target of pocketRoomCopyTargets(message)) {
    const { key } = target
    items.push({ key, label: POCKET_ROOM_COPY_LABELS[key], icon: copyIcons[key], run: () => runCopy(target) })
  }
  if (canDeleteMessage(message))
    items.push({ key: 'delete', label: '删除', icon: Delete, danger: true, run: () => confirmDeleteOwn(message) })
  if (items.length)
    emit('openMenu', event, { kind: 'message', items })
}

function onRoomContextMenu(room: PocketRoom, event: MouseEvent) {
  event.preventDefault()
  emit('openMenu', event, { kind: 'room', room })
}

function openSharedWeb(message: PocketRoomMessageView) {
  if (!message.shareUrl)
    return
  void window.mainAPI.openShareWeb(message.shareUrl).catch((error: unknown) => {
    ElMessage.error(error instanceof Error ? error.message : '打开网页失败')
  })
}

// ===== 图片预览索引与分隔条 =====
const messageImageState = shallowRef(EMPTY_IMAGE_LIST_STATE)
watch(messages, (list) => {
  messageImageState.value = syncMessageImageList(list, messageImageState.value)
}, { immediate: true, flush: 'sync' })
const messageImageUrls = computed(() => messageImageState.value.urls)
const messageImageMetas = computed(() => messageImageState.value.metas)
const messageImageIndex = computed(() => messageImageState.value.indexMap)
const EMPTY_PREVIEW_LIST: string[] = []
const EMPTY_PREVIEW_METAS: MessageImageMeta[] = []
const ownUserId = computed(() => pocketAuthState.value.userId)

const failedGiftImages = ref<Set<string>>(new Set())
function markGiftImageFailed(src: string) {
  if (!src || failedGiftImages.value.has(src))
    return
  failedGiftImages.value = new Set(failedGiftImages.value).add(src)
}

const dividerMap = computed(() => computeMessageDividers(messages.value))
const COMPACT_GAP_MS = 2 * 60 * 1000
const COMPACT_KINDS = new Set<PocketRoomMessageKind>(['text', 'image', 'audio', 'video'])

const compactSet = computed(() => {
  const set = new Set<number>()
  const list = messages.value
  const unreadIdx = unreadAnchor.value ? unreadIndex.value : -1
  for (let index = 1; index < list.length; index += 1) {
    if (dividerMap.value.has(index) || index === unreadIdx)
      continue
    const curr = list[index]
    const prev = list[index - 1]
    if (!curr || !prev)
      continue
    if (!COMPACT_KINDS.has(curr.kind) || !COMPACT_KINDS.has(prev.kind))
      continue
    if (curr.isMember !== prev.isMember)
      continue
    const sameSender = curr.userId && prev.userId
      ? curr.userId === prev.userId
      : (!!curr.nick && curr.nick === prev.nick)
    if (!sameSender)
      continue
    const gap = curr.msgTime - prev.msgTime
    if (curr.msgTime > 0 && prev.msgTime > 0 && gap >= 0 && gap <= COMPACT_GAP_MS)
      set.add(index)
  }
  return set
})

function onQuickReply(message: PocketRoomMessageView) {
  if (speakBlock.value) {
    noticeSpeakBlock()
    return
  }
  startReply(message)
  void nextTick(() => composerEl.value?.focus())
}

const { reason: loadErrorText, retrySeconds } = useRoomLoadFeedback(() =>
  chatStatus.value === 'error' ? chatStatusText.value : historyError.value)

async function onRetryRoomMessages() {
  const userId = selectedUserId.value
  if (userId === null || retrySeconds.value || chatStatus.value !== 'error')
    return
  if (smallPreviewMode.value) {
    await retryRoomMessages()
    return
  }
  const mode = viewMode.value
  const scope = messageScope.value
  const counts = unreadChannelOf(userId)
  beginEntryMark()
  try {
    await retryRoomMessages()
    if (messageScope.value === scope && !smallLocked.value && !smallPreviewMode.value)
      await settleRoomEnter(userId, mode === 'small' ? counts.small : counts.big, mode)
  }
  finally {
    endEntryMark()
  }
}
</script>

<template>
  <!-- 左栏：关注成员房间 -->
  <aside class="chat-shell__side rooms-side">
    <RoomDirectoryList
      :key="pocketAccountKey(pocketAuthState)"
      :rooms="loadError ? [] : displayRooms"
      :hidden-count="hiddenRoomCount"
      :open-member="openSearchMember"
    >
      <template #heading>
        <span class="chat-shell__side-icon icon-tile" :style="{ '--tile-color': 'var(--color-rooms)' }">
          <el-icon :size="18"><ChatDotRound /></el-icon>
        </span>
        <div class="chat-shell__side-text">
          <h2 class="chat-shell__side-title">
            关注房间
          </h2>
          <p class="chat-shell__side-sub ellipsis">
            {{ rooms.length }} 个房间<template v-if="liveCount">
              · {{ liveCount }} 直播
            </template>
          </p>
        </div>
      </template>
      <template #actions>
        <el-tooltip :content="markAllReadHint" placement="top">
          <span class="side-mark-all-wrap">
            <el-button
              class="side-mark-all"
              size="small"
              circle
              :loading="markAllReadBusy"
              :disabled="markAllReadBusy || unreadRoomCount === 0"
              :aria-label="markAllReadHint"
              @click="onMarkAllRoomsRead"
            >
              <MediaIcon v-if="!markAllReadBusy" name="checkDouble" :size="14" />
            </el-button>
          </span>
        </el-tooltip>
        <el-tooltip content="刷新列表与直播状态" placement="top">
          <el-button
            class="side-refresh"
            size="small"
            circle
            aria-label="刷新列表与直播状态"
            :loading="loading"
            @click="load(true)"
          >
            <el-icon v-if="!loading">
              <Refresh />
            </el-icon>
          </el-button>
        </el-tooltip>
      </template>
      <template #notice>
        <p v-if="pocketFollowError && rooms.length" class="side-warn">
          口袋关注获取失败，暂时仅显示本地关注
        </p>
      </template>
      <template #default="{ room }">
        <RoomListItem
          :room="room"
          :active="selectedRoom?.userId === room.userId"
          @select="enterRoom(room.userId)"
          @dblclick="onRoomWrapDblClick(room, $event)"
          @contextmenu="onRoomContextMenu(room, $event)"
          @close-temp="closeTemporaryRoom(room.userId)"
        />
      </template>
      <template #empty>
        <div v-if="loadError" class="side-error">
          <p>{{ loadError }}</p>
          <el-button size="small" @click="load()">
            重试
          </el-button>
        </div>
        <div v-else-if="!loading" class="side-empty">
          <el-icon :size="30">
            <StarFilled />
          </el-icon>
          <template v-if="pocketFollowError">
            <p>口袋关注获取失败</p>
            <p class="side-empty-hint">
              本机也没有可显示的房间
            </p>
            <el-button size="small" @click="load(true)">
              重新加载
            </el-button>
          </template>
          <template v-else-if="hiddenRoomCount">
            <p>暂无可进入的房间</p>
            <p class="side-empty-hint">
              已隐藏 {{ hiddenRoomCount }} 个未开通或已关闭的房间
            </p>
          </template>
          <template v-else>
            <p>暂无关注房间</p>
            <p class="side-empty-hint">
              关注成员后，已开通的房间会显示在这里
            </p>
          </template>
        </div>

        <div v-else class="side-loading">
          <el-icon class="is-loading" :size="22">
            <Refresh />
          </el-icon>
        </div>
      </template>
    </RoomDirectoryList>
  </aside>

  <!-- 右栏：房间消息 -->
  <main class="chat-shell__main rooms-main">
    <RoomWorkspace
      v-if="selectedRoom"
      v-model:drawer-open="detailsDrawerOpen"
      :user-id="selectedRoom.userId"
      :nickname="selectedRoom.nickname"
      :avatar="selectedRoom.avatar"
      :subtitle="roomHeadSubtitle"
    >
      <template #badges>
        <span
          v-if="selectedRoomTeam.teamName || selectedRoomOfficial"
          class="main-head-team"
        >
          <TeamBadge
            :team-name="selectedRoomTeam.teamName"
            :team-color="selectedRoomTeam.teamColor"
            :official="selectedRoomOfficial"
          />
        </span>
        <span v-if="selectedRoom.temporary" class="room-temp-tag">临时</span>
        <span v-if="selectedRoom.live" class="main-live-tag">直播中</span>
      </template>

      <template #header="{ compact }">
        <RoomChannelNav
          :key="selectedRoom.userId"
          :tabs="roomTabs"
          :mode="viewMode"
          :compact="compact"
          :requires-answer="smallRequiresAnswer"
          @select="onViewModeChange"
        />

        <RoomAlertSettings
          v-if="!selectedRoom.temporary && !isOfficialAccount(selectedRoom.userId)"
          :room="selectedRoom"
          :view-mode="viewMode"
          :small-channel="smallAlertsAvailable ? smallChannel : null"
          @small-access-error="handleSmallRoomAccessDenied"
        />

        <button
          type="button"
          class="head-pin-btn"
          :class="{ 'is-on': selectedRoomPinned }"
          :aria-label="selectedRoomPinned ? '取消置顶' : '置顶'"
          :title="selectedRoomPinned ? '取消置顶：不再排在左列最前' : '置顶：把该房间排到左列最前'"
          @click="onToggleRoomPin(selectedRoom.userId, 'header')"
        >
          <MediaIcon name="pushpinFilled" :size="13" />
          <span class="head-pin-label">{{ selectedRoomPinned ? '已置顶' : '置顶' }}</span>
        </button>
      </template>

      <template #chat="{ drawerOpen }">
        <section :inert="drawerOpen" class="main-chat" :data-bg-tone="roomBackgroundTone">
          <div
            v-if="roomBackground?.kind === 'color'"
            class="room-bg"
            :style="{ backgroundColor: roomBackground.color }"
            aria-hidden="true"
          />
          <div
            v-else-if="roomBackground?.kind === 'image' && roomBackgroundImageState !== 'error'"
            class="room-bg room-bg--image"
            :class="{ 'is-loaded': roomBackgroundImageState === 'loaded' }"
            aria-hidden="true"
          >
            <img
              :key="roomBackground.url"
              class="room-bg__img"
              :style="{ objectPosition: roomBackgroundPosition }"
              :src="roomBackground.url"
              alt=""
              referrerpolicy="no-referrer"
              @load="onRoomBackgroundLoad"
              @error="roomBackgroundImageState = 'error'"
            >
          </div>
          <RoomMessageToolbar
            v-if="showRoomMessages"
            v-model:scope="messageScope"
            :essence-messages="essenceMessages"
            :small-locked="smallLocked"
            :scope-switch-disabled="scopeSwitchDisabled"
            @open-essence="essenceOpen = true"
            @open-date="openDateDialog"
          />

          <div
            v-if="messages.length && showRoomMessages"
            ref="listRef"
            class="msg-scroll detail-scroll"
            :style="{ '--arrive-flash': `${ARRIVE_FLASH_MS}ms`, '--collapse-lines': COLLAPSE_LINES }"
            @scroll="onListScroll"
            @play.capture="onListVideoPlay"
            @pause.capture="onListVideoPause"
            @ended.capture="onListVideoPause"
          >
            <div class="msg-more">
              <span v-if="loadingMore" class="msg-more-text">
                <el-icon class="is-loading"><Refresh /></el-icon>
                正在加载更早的消息…
              </span>
              <span v-else-if="historyExhausted" class="msg-more-text">没有更早的消息了</span>
              <template v-else-if="chatStatus === 'ready'">
                <span v-if="historyError" class="msg-more-error" role="status" :title="loadErrorText">
                  {{ loadErrorText || '历史消息加载失败' }}
                </span>
                <el-button link type="primary" size="small" :disabled="!!retrySeconds" @click="onLoadMore">
                  {{ retrySeconds ? `${retrySeconds} 秒后重试` : historyError ? '重试加载' : '加载更早的消息' }}
                </el-button>
              </template>
            </div>
            <RoomMessageRow
              v-for="(message, index) in messages"
              :key="message.id"
              :message="message"
              :divider="dividerMap.get(index) ?? ''"
              :unread-text="unreadAnchor && unreadIndex === index ? unreadDividerText : ''"
              :compact="compactSet.has(index)"
              :arriving-ids="arrivingIds"
              :is-owner="isRoomOwner(message)"
              :quote-tone="quoteToneByMessageId.get(message.id) ?? 'fan'"
              :long-text="longTextIds.has(message.id)"
              :clamped="isLongTextClamped(message.id)"
              :own-user-id="ownUserId"
              :preview-list="message.imageUrl ? messageImageUrls : EMPTY_PREVIEW_LIST"
              :preview-index="message.imageUrl ? (messageImageIndex.get(message.id) ?? 0) : 0"
              :preview-metas="message.imageUrl ? messageImageMetas : EMPTY_PREVIEW_METAS"
              :owner-name="message.imageUrl ? (selectedRoom?.nickname ?? '') : ''"
              :live-on-air="message.kind === 'live' ? isSharedLiveOnAir(message.liveId) : null"
              :gift-failed="message.giftImage ? failedGiftImages.has(message.giftImage) : false"
              :read-only="smallPreviewMode"
              :set-anchor="setUnreadAnchorEl"
              @menu="openMessageMenu"
              @reply="onQuickReply"
              @copy="copyPrimary"
              @delete="confirmDeleteOwn"
              @toggle-long="toggleLongText"
              @media-load="onMediaLoad"
              @gift-error="markGiftImageFailed"
              @open-live="openSharedLive"
              @open-share="openSharedWeb"
            />
          </div>

          <RoomSmallGateCard
            v-if="smallLocked"
            :compact="smallPreviewMode"
            :channel-name="smallChannelName"
            :preview="smallRoomPreview"
            :gate-notice="smallGateNotice"
            :retry-seconds="smallGateRetrySeconds"
            :question="smallQuestion"
            :question-loading="smallQuestionLoading"
            :reset-key="smallGateResetKey"
            :unlock-small="unlockSmall"
            @retry="retrySmallGate()"
            @submitting-change="smallSubmitting = $event"
          />

          <div v-if="showRoomMessages && !messages.length && chatStatus === 'error'" class="msg-empty">
            <el-icon :size="30">
              <ChatDotRound />
            </el-icon>
            <p role="status">
              {{ roomClosed ? '该房间已关闭' : loadErrorText || '房间消息加载失败' }}
            </p>
            <template v-if="!roomClosed">
              <p v-if="smallPreviewMode" class="msg-empty-hint">
                只读预览加载失败，可重试或通过下方入房验证恢复
              </p>
              <el-button type="primary" plain :disabled="!!retrySeconds || smallQuestionLoading && smallPreviewMode" @click="onRetryRoomMessages">
                {{ retrySeconds ? `${retrySeconds} 秒后重试` : smallPreviewMode ? '重试预览' : '重新加载' }}
              </el-button>
            </template>
          </div>

          <div v-if="showRoomMessages && !messages.length && chatStatus !== 'error'" class="msg-empty">
            <el-icon :size="30">
              <ChatDotRound />
            </el-icon>
            <template v-if="chatStatus === 'loading'">
              <p>{{ smallPreviewMode ? '正在加载历史消息…' : '正在加载房间消息…' }}</p>
            </template>
            <template v-else-if="smallPreviewMode">
              <p>暂无可预览的历史消息</p>
              <p class="msg-empty-hint">
                通过下方入房验证后，可继续接收实时消息并参与发言
              </p>
            </template>
            <template v-else-if="roomClosed">
              <p>该房间已关闭</p>
              <p class="msg-empty-hint">
                房间关闭后不再有新消息
              </p>
            </template>
            <template v-else-if="chatStatus === 'ready' && messageScope === 'member'">
              <p>暂时没有成员消息</p>
              <el-button size="small" :disabled="scopeSwitchDisabled" @click="messageScope = 'all'">
                查看全部消息
              </el-button>
            </template>
            <p v-else>
              暂无消息
            </p>
          </div>

          <RoomComposer
            v-if="composerMounted"
            ref="composerEl"
            v-model:draft="draft"
            :reply-target="replyTarget"
            :send-busy="sendBusy"
            :blocked="!!speakBlock"
            :status="composerStatus"
            :can-edit="composerUsable"
            :can-submit="canSubmit"
            :send-hint="sendButtonHint"
            :send-label="sendButtonLabel"
            :show-retry="showQChatRetry"
            :retry-busy="qchatRetryBusy"
            :can-gift="canSendGift"
            :gift-open="giftOpen"
            @cancel-reply="cancelReply"
            @composer-click="onComposerClick"
            @draft-enter="onDraftEnter"
            @send="onSendClick('button')"
            @retry="onRetryQChat"
            @gift="toggleGiftPanel"
          />

          <div
            v-if="giftOpen && currentChannelId && (canSendGift || giftPanel?.hasOrder)"
            class="room-gift-layer"
            :style="roomGiftLayerStyle"
          >
            <LiveGiftPanel
              ref="giftPanel"
              kind="room"
              :channel-id="currentChannelId"
              :account="giftAccount"
              :can-send="canSendGift"
              :nickname="pocketAuthState.nickname || pocketAuthState.mobileMasked || pocketAuthState.userId"
              @close="giftOpen = false"
            />
          </div>

          <footer v-if="roomSyncPending && chatStatus === 'ready'" class="main-foot">
            实时消息可能有延迟，正在重新同步…
          </footer>

          <Transition name="msg-float">
            <button
              v-if="atBottom && unreadAnchor && unreadIndex >= 0 && !unreadJumped && !unreadAnchorVisible"
              type="button"
              class="new-msg-float new-msg-float--up"
              :style="newMsgFloatStyle"
              title="跳到未读消息的起点"
              @click="jumpToUnread"
            >
              <el-icon :size="12">
                <ArrowRight />
              </el-icon>
              {{ unreadShownLabel }} 条未读
            </button>
          </Transition>

          <Transition name="msg-float">
            <button
              v-if="!atBottom && showRoomMessages && messages.length && chatStatus === 'ready'"
              type="button"
              class="new-msg-float"
              :class="{ 'new-msg-float--quiet': !newCount }"
              :style="newMsgFloatStyle"
              title="回到最新消息"
              @click="scrollToBottom(true)"
            >
              <el-icon :size="12">
                <ArrowRight />
              </el-icon>
              {{ newCount ? `${newCount} 条新消息` : '回到最新' }}
            </button>
          </Transition>
        </section>
      </template>

      <template #details>
        <RoomChannelCard
          v-if="selectedServerMeta || channelMetaLoading"
          :server="selectedServerMeta"
          :loading="channelMetaLoading && !selectedServerMeta"
        />
        <RoomProfileCard
          :user-id="selectedRoom.userId"
          :nickname="selectedRoom.nickname"
          :avatar="selectedRoom.avatar"
          :team-name="selectedRoom.teamName"
          :team-color="selectedRoom.teamColor"
          :official="selectedRoomOfficial"
          :live="selectedRoom.live"
          :pocket-followed="selectedPocketFollowed"
          :local-followed="selectedLocalFollowed"
          :pocket-follow-busy="pocketFollowBusy"
          :local-follow-busy="localFollowBusy"
          :pocket-unavailable="loading || !!pocketFollowError"
          @toggle-pocket-follow="toggleFollow('pocket')"
          @toggle-local-follow="toggleFollow('local')"
          @open-detail="emit('openDetail', selectedRoom.userId)"
          @open-fanpai="fanpaiOpen = true"
        />
        <RoomAlbum :messages="messages" :owner-name="selectedRoom?.nickname ?? ''" />
      </template>

      <FanpaiComposer
        v-if="!selectedRoomOfficial && selectedPocketFollowed"
        v-model="fanpaiOpen"
        :member-id="String(selectedRoom.userId)"
        :member-name="selectedRoom.nickname"
      />

      <RoomEssenceDialog
        v-model="essenceOpen"
        :messages="essenceMessages"
        :loading="essenceLoading"
        :exhausted="essenceExhausted"
        :room-name="selectedRoom?.nickname ?? ''"
        :owner-user-id="selectedRoom.userId"
        @load-more="loadMoreEssence"
      />

      <RoomDateDialog
        v-model="dateOpen"
        :channel="dateTarget.channel"
        :scope="messageScope"
        :room-name="selectedRoom?.nickname ?? ''"
        :owner-user-id="selectedRoom.userId"
        :archive-start="roomArchiveStart"
        :empty-reason="dateTarget.missing ? '该房间已关闭，暂未取到关闭前的留言频道' : ''"
      />
    </RoomWorkspace>

    <div v-else class="main-placeholder">
      <el-icon :size="34">
        <ChatDotRound />
      </el-icon>
      <p v-if="loadError || (!rooms.length && pocketFollowError)">
        房间列表加载失败，请在左侧重试
      </p>
      <p v-else-if="rooms.length">
        从左侧选择成员，查看房间消息
      </p>
      <p v-else-if="loading" role="status">
        正在加载房间列表…
      </p>
      <template v-else>
        <p>去成员页发现更多房间</p>
        <el-button size="small" @click="router.push('/members')">
          浏览成员
        </el-button>
      </template>
    </div>
  </main>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.main-chat {
  isolation: isolate;
  --room-accent-text: var(--brand-primary);
  --room-nick: var(--brand-primary);
  --room-time-ink: var(--el-text-color-placeholder);
}

/* 房间背景色调：背景是实色时按亮度自动切 light/dark，覆盖房间局部 Element Plus 变量。
 * 只作用于 .main-chat 内部，不会影响弹层/其他页面；弹层 Teleport 到 body 仍用全局主题。 */
.main-chat[data-bg-tone='light'] {
  --room-bg-scrim: rgb(255 255 255 / 16%);
  --room-accent-text: var(--brand-primary);
  --room-nick: var(--brand-primary);
  --room-time-ink: var(--el-text-color-placeholder);
  --ink-deep: #24223a;
  --el-text-color-primary: #1f1b2e;
  --el-text-color-regular: #3d3750;
  --el-text-color-secondary: #5c5570;
  --el-text-color-placeholder: #7c7591;
  --el-text-color-disabled: #a49db5;
  --el-bg-color: color-mix(in srgb, #fff 92%, transparent);
  --el-bg-color-overlay: color-mix(in srgb, #fff 96%, transparent);
  --el-fill-color-blank: color-mix(in srgb, #fff 90%, transparent);
  --el-fill-color-light: color-mix(in srgb, #fff 84%, transparent);
  --el-fill-color-lighter: color-mix(in srgb, #fff 72%, transparent);
  --el-fill-color-extra-light: color-mix(in srgb, #fff 64%, transparent);
  --el-fill-color: color-mix(in srgb, #1f1b2e 8%, #fff);
  --el-fill-color-dark: color-mix(in srgb, #1f1b2e 12%, #fff);
  --el-fill-color-darker: color-mix(in srgb, #1f1b2e 16%, #fff);
  --el-border-color: color-mix(in srgb, #1f1b2e 26%, transparent);
  --el-border-color-light: color-mix(in srgb, #1f1b2e 18%, transparent);
  --el-border-color-lighter: color-mix(in srgb, #1f1b2e 14%, transparent);
  --el-border-color-extra-light: color-mix(in srgb, #1f1b2e 10%, transparent);
  --el-border-color-hover: color-mix(in srgb, var(--brand-primary) 45%, transparent);
}

.main-chat[data-bg-tone='dark'] {
  --room-bg-scrim: rgb(6 7 12 / 18%);
  --room-accent-text: #e4dfff;
  --room-nick: #e4dfff;
  --room-member-ink: #fff;
  --room-time-ink: rgb(245 243 252 / 78%);
  --room-voice-bg: color-mix(in srgb, var(--color-rooms) 20%, rgb(18 20 28 / 82%));
  --room-voice-bg-hover: color-mix(in srgb, var(--color-rooms) 28%, rgb(18 20 28 / 90%));
  --room-voice-track: color-mix(in srgb, var(--color-rooms) 32%, rgb(255 255 255 / 34%));
  --ink-deep: #f0edfa;
  --el-text-color-primary: #f5f3fc;
  --el-text-color-regular: rgb(245 243 252 / 90%);
  --el-text-color-secondary: rgb(245 243 252 / 78%);
  --el-text-color-placeholder: rgb(245 243 252 / 64%);
  --el-text-color-disabled: rgb(245 243 252 / 38%);
  --el-bg-color: rgb(18 20 28 / 76%);
  --el-bg-color-overlay: rgb(18 20 28 / 94%);
  --el-fill-color-blank: rgb(18 20 28 / 72%);
  --el-fill-color-light: rgb(18 20 28 / 64%);
  --el-fill-color-lighter: rgb(18 20 28 / 50%);
  --el-fill-color-extra-light: rgb(18 20 28 / 38%);
  --el-fill-color: rgb(255 255 255 / 16%);
  --el-fill-color-dark: rgb(255 255 255 / 22%);
  --el-fill-color-darker: rgb(255 255 255 / 28%);
  --el-border-color: rgb(255 255 255 / 26%);
  --el-border-color-light: rgb(255 255 255 / 20%);
  --el-border-color-lighter: rgb(255 255 255 / 15%);
  --el-border-color-extra-light: rgb(255 255 255 / 10%);
  --el-border-color-hover: rgb(255 255 255 / 34%);
  --el-box-shadow-light: 0 2px 8px rgb(0 0 0 / 32%);
}

.room-bg {
  position: absolute;
  inset: 0;
  z-index: -1;
  overflow: hidden;
  pointer-events: none;

  &::after {
    position: absolute;
    inset: 0;
    background: var(--room-bg-scrim, transparent);
    content: '';
  }
}

.room-bg__img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
}

/* 图片背景无法同步采样明暗：加载完成后统一按 dark + 更强 scrim 兜底，避免文字随图片明暗漂移 */
.room-bg--image {
  opacity: 0;

  &.is-loaded {
    opacity: 1;
  }

  &::after {
    /* 局部渐变：人物所在的偏上/中间区域更轻，顶部工具条、底部输入区和四周稍重，兼顾保脸与文字可读 */
    background:
      linear-gradient(
        180deg,
        rgb(6 7 12 / 28%) 0%,
        rgb(6 7 12 / 10%) 22%,
        rgb(6 7 12 / 8%) 58%,
        rgb(6 7 12 / 34%) 100%
      ),
      radial-gradient(ellipse at 50% 20%, transparent 0%, rgb(6 7 12 / 18%) 72%);
  }
}

.room-gift-layer {
  position: absolute;
  inset: 0;
  z-index: 33;
  pointer-events: none;

  :deep(.gift-panel) {
    pointer-events: auto;
  }
}

.msg-scroll {
  flex: 1;
  box-sizing: border-box;
  min-height: 0;
  padding: fluid(8px, 12px) var(--chat-pad-x);
  --msg-radius: 14px;
  --msg-radius-sm: 6px;
  --msg-radius-inner: calc(var(--msg-radius) - 4px);
  --msg-gift-ink: color-mix(in srgb, var(--el-color-warning) 50%, var(--ink-deep));
  --msg-reply-ink: color-mix(in srgb, var(--el-text-color-regular) 62%, var(--el-text-color-secondary));
  --arrive-flash: 1200ms;
}

.msg-more {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  gap: 8px;
}

.msg-more-error {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-regular);
  font-size: 12px;
}

.msg-more-text {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.new-msg-float {
  position: absolute;
  right: 16px;
  bottom: 12px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 12px;
  border: none;
  border-radius: var(--radius-pill);
  font-size: 12px;
  color: #fff;
  background: var(--brand-primary, var(--el-color-primary));
  box-shadow: var(--el-box-shadow-light);
  cursor: pointer;

  .el-icon {
    transform: rotate(90deg);
  }

  &:hover {
    opacity: 0.9;
  }
}

.new-msg-float--quiet {
  color: var(--el-text-color-primary);
  background: var(--el-bg-color-overlay);
  box-shadow:
    inset 0 0 0 1px var(--el-border-color-lighter),
    var(--el-box-shadow-light);
}

.new-msg-float--up .el-icon {
  transform: rotate(-90deg);
}

.msg-float-enter-active,
.msg-float-leave-active {
  transition:
    opacity 0.2s ease,
    transform 0.2s ease;
}

.msg-float-enter-from,
.msg-float-leave-to {
  opacity: 0;
  transform: translateY(8px);
}

@media (prefers-reduced-motion: reduce) {
  .msg-float-enter-active,
  .msg-float-leave-active {
    transition: none;
  }
}

.main-foot {
  flex: none;
  padding: 8px var(--chat-pad-x) calc(8px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--el-border-color-lighter);
  font-size: 11px;
  color: var(--el-text-color-secondary);
}
</style>
