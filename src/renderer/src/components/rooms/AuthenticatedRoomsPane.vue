<script setup lang="ts">
// 已登录用户的房间双栏视图：组装 usePocketRooms 与视口滚动/未读分割线/长文折叠/到达高亮 composables。
// 仅在 authReady && loggedIn 时挂载，游客模式不实例化完整房间编排层。
import type { MessageFontSize } from '@common/app-config'
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import type { PocketRoomCopyKey, PocketRoomMessageKind, PocketRoomMessageView, PocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import type { MessageImageMeta } from '@renderer/utils/room-message-layout'
import type { Component } from 'vue'
import { MESSAGE_FONT_TIERS } from '@common/app-config'
import { pocketAccountKey } from '@common/pocket-accounts'
import { ArrowRight, BellFilled, Calendar, ChatDotRound, Delete, DocumentCopy, Link, Lock, Microphone, Picture, Refresh, StarFilled, VideoCamera } from '@element-plus/icons-vue'
import LiveGiftPanel from '@renderer/components/player/LiveGiftPanel.vue'
import FanpaiComposer from '@renderer/components/rooms/FanpaiComposer.vue'
import RoomAlbum from '@renderer/components/rooms/RoomAlbum.vue'
import RoomChannelCard from '@renderer/components/rooms/RoomChannelCard.vue'
import RoomComposer from '@renderer/components/rooms/RoomComposer.vue'
import RoomDateDialog from '@renderer/components/rooms/RoomDateDialog.vue'
import RoomEssenceDialog from '@renderer/components/rooms/RoomEssenceDialog.vue'
import RoomListItem from '@renderer/components/rooms/RoomListItem.vue'
import RoomMessageRow from '@renderer/components/rooms/RoomMessageRow.vue'
import RoomProfileCard from '@renderer/components/rooms/RoomProfileCard.vue'
import RoomSmallGateCard from '@renderer/components/rooms/RoomSmallGateCard.vue'
import RoomsSectionSwitch from '@renderer/components/rooms/RoomsSectionSwitch.vue'
import TeamBadge from '@renderer/components/rooms/TeamBadge.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useRoomArrivals } from '@renderer/composables/rooms/use-room-arrivals'
import { useRoomLongText } from '@renderer/composables/rooms/use-room-long-text'
import { useRoomUnreadDivider } from '@renderer/composables/rooms/use-room-unread-divider'
import { useRoomViewportScroll } from '@renderer/composables/rooms/use-room-viewport-scroll'
import { setPocketFollow } from '@renderer/composables/use-pocket-follow'
import { hasUnreadPocketMessages, refreshUnreadPocketMessages } from '@renderer/composables/use-pocket-messages'
import { usePocketRooms } from '@renderer/composables/use-pocket-rooms'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useFollowedMembersStore } from '@renderer/stores/member-flags'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { ensureMessageFontSize, messageFontSize, setMessageFontSize } from '@renderer/stores/message-font'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { markAllRoomsRead, markRoomRead, unreadChannelOf, unreadCountOf, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { ensureRoomMessageDisplay, roomMessageDisplay } from '@renderer/stores/room-message-display'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { copyText } from '@renderer/utils/clipboard'
import { confirmDanger } from '@renderer/utils/confirm'
import { debugLog } from '@renderer/utils/debug'
import { isDevRoomMessageDumpEnabled } from '@renderer/utils/dev-flags'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { POCKET_ROOM_COPY_LABELS, pocketRoomCopyTargets, resolvePocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import { sendingLiveTest, sendTestLiveNotification, sendTestNotification } from '@renderer/utils/room-alert-test'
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

export interface RoomMenuItem {
  key: string
  label: string
  icon: Component
  danger?: boolean
}

const emit = defineEmits<{
  togglePin: [userId: number, from: 'menu' | 'header', starName: string]
  openDetail: [userId: number]
  openMenu: [event: MouseEvent, payload: { kind: 'message', message: PocketRoomMessageView, items: RoomMenuItem[], onPick: (key: string) => void } | { kind: 'room', room: PocketRoom }]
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
  smallRoomClosed,
  smallRoomPreview,
  chatStatus,
  chatStatusText,
  roomClosed,
  isRoomClosedOf,
  isOfficialAccount,
  archiveChannelOf,
  historyExhausted,
  loadingMore,
  essenceMessages,
  essenceLoading,
  essenceExhausted,
  loadMoreEssence,
  load,
  selectRoom,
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
const readingRoom = computed(() => pageVisible.value && windowFocused.value)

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

function trackRoomEnter(userId: number, from: 'list' | 'query') {
  const starName = rooms.value.find(room => room.userId === userId)?.nickname || ''
  if (shouldTrackRoomEnter(userId, starName))
    trackEvent('rooms:enter', { starName, from })
}

function trackRoomFollow(action: 'follow' | 'unfollow', target: 'pocket' | 'local', starName: string, failed = false) {
  trackEvent('member:follow', { action, from: 'room', target, starName, ...(failed ? { result: 'fail' } : {}) })
}

const { findMemberByUserId } = useMemberDirectoryStore()
const { followMember, unfollowMember } = useFollowedMembersStore()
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

function roomItemHint(room: PocketRoom): string {
  const hints = [`进入「${room.nickname}」的房间`]
  if (room.userId === selectedUserId.value)
    hints.push('双击回到最新消息')
  if (unreadCountOf(room.userId))
    hints.push('右键置顶 / 标为已读')
  else
    hints.push('右键置顶')
  return hints.join(' · ')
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
    hint: roomItemHint(room),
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

const isDev = import.meta.env.DEV
const selectedAlerts = computed(() => roomAlerts.value[selectedUserId.value ?? 0] ?? { room: false, live: false, small: false })
const selectedAlertCount = computed(() =>
  Number(selectedAlerts.value.room)
  + Number(selectedAlerts.value.live)
  + Number(smallAlertsAvailable.value && !!selectedAlerts.value.small),
)
const changingAlert = ref(false)

async function toggleAlert(kind: 'room' | 'small' | 'live') {
  const id = selectedUserId.value
  if (!id || changingAlert.value)
    return
  const channel = kind === 'small' ? smallChannel.value : null
  const account = pocketAccountKey(pocketAuthState.value)
  changingAlert.value = true
  try {
    const prefs = selectedAlerts.value
    await window.mainAPI.pocketSetRoomAlerts(account, id, { ...prefs, [kind]: !prefs[kind] })
  }
  catch (error) {
    if (channel && account === pocketAccountKey(pocketAuthState.value))
      handleSmallRoomAccessDenied(channel, error)
    ElMessage.error(error instanceof Error ? error.message : '保存提醒设置失败')
  }
  finally {
    changingAlert.value = false
  }
}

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

const newestEssence = computed(() => essenceMessages.value[0] ?? null)
const essenceSummary = computed(() => newestEssence.value?.text || (newestEssence.value ? '[消息]' : ''))
const essenceBarTitle = computed(() => newestEssence.value
  ? `查看精华 · ${newestEssence.value.nick}：${essenceSummary.value}`
  : '查看房间精华消息')

function isPocketFollowed(source: PocketRoom['followSource']): boolean {
  return source === 'pocket' || source === 'both'
}
function isLocallyFollowed(source: PocketRoom['followSource']): boolean {
  return source === 'local' || source === 'both'
}
const selectedPocketFollowed = computed(() => isPocketFollowed(selectedRoom.value?.followSource))
const selectedLocalFollowed = computed(() => isLocallyFollowed(selectedRoom.value?.followSource))
const pocketFollowBusy = ref(false)
const localFollowBusy = ref(false)

async function toggleFollow(kind: 'pocket' | 'local') {
  const room = selectedRoom.value
  const pocketUnavailable = kind === 'pocket' && !!pocketFollowError.value
  if (!room || loading.value || pocketFollowBusy.value || localFollowBusy.value || pocketUnavailable)
    return
  const owner = pocketAccountKey(pocketAuthState.value)
  if (kind === 'pocket') {
    const willFollow = !selectedPocketFollowed.value
    const keepLocal = selectedLocalFollowed.value
    if (!willFollow) {
      const ok = await confirmDanger(
        `确定在口袋账号取消关注「${room.nickname}」吗？该操作会同步到你的口袋账号。`,
        '取消口袋关注',
        { confirmButtonText: '取消关注', cancelButtonText: '再想想' },
      )
      if (!ok)
        return
    }
    pocketFollowBusy.value = true
    try {
      if (!await setPocketFollow(room.userId, willFollow, owner))
        return
      const nextSource = willFollow
        ? (keepLocal ? 'both' : 'pocket')
        : (keepLocal ? 'local' : undefined)
      applyRoomFollowSource(room.userId, nextSource)
      trackRoomFollow(willFollow ? 'follow' : 'unfollow', 'pocket', room.nickname)
      ElMessage.success(willFollow ? '已在口袋账号关注' : '已取消口袋关注')
    }
    catch (error) {
      trackRoomFollow(willFollow ? 'follow' : 'unfollow', 'pocket', room.nickname, true)
      ElMessage.error(willFollow ? '口袋关注失败，请稍后重试' : '口袋取关失败，请稍后重试')
      debugLog('pocket-rooms', '口袋关注/取关失败', error)
    }
    finally {
      pocketFollowBusy.value = false
    }
    return
  }

  const inPocket = selectedPocketFollowed.value
  const willFollow = !selectedLocalFollowed.value
  localFollowBusy.value = true
  try {
    const ok = willFollow
      ? await followMember({ userId: room.userId, realName: room.nickname, teamColor: room.teamColor })
      : await unfollowMember(room.userId)
    if (willFollow)
      trackRoomFollow('follow', 'local', room.nickname, !ok)
    else
      trackRoomFollow('unfollow', 'local', room.nickname, !ok)
    if (!ok) {
      ElMessage.error(willFollow ? '本地关注失败，请稍后重试' : '本地取关失败，请稍后重试')
      return
    }
    if (owner === pocketAccountKey(pocketAuthState.value)) {
      const nextSource = willFollow
        ? (inPocket ? 'both' : 'local')
        : (inPocket ? 'pocket' : undefined)
      applyRoomFollowSource(room.userId, nextSource)
    }
    ElMessage({ message: willFollow ? '已在本机关注该成员' : '已移出本机收藏', type: 'success' })
  }
  finally {
    localFollowBusy.value = false
  }
}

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

const roomTabs = computed<Array<{ mode: 'room' | 'small', name: string, icon: string, unread: number, locked: boolean, closed: boolean }>>(() => {
  const userId = selectedRoom.value?.userId
  if (userId === undefined)
    return []
  const unread = unreadChannelOf(userId)
  const tabs: Array<{ mode: 'room' | 'small', name: string, icon: string, unread: number, locked: boolean, closed: boolean }> = [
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

function roomTabTitle(tab: { mode: 'room' | 'small', name: string, locked: boolean, closed: boolean }): string {
  const lockHint = tab.mode === 'small' && smallRequiresAnswer.value
    ? '需要暗号，点击后输入'
    : '需要满足成员设置的访问条件，点击查看'
  if (tab.locked && tab.closed)
    return `「${tab.name}」已关闭（${lockHint}）`
  if (tab.locked)
    return `「${tab.name}」${lockHint}`
  if (tab.closed)
    return `「${tab.name}」已关闭`
  return `切换到「${tab.name}」`
}

const failedTabIcons = ref<Set<string>>(new Set())
function tabIconUrl(tab: { icon: string }): string {
  if (!tab.icon || failedTabIcons.value.has(tab.icon))
    return ''
  return pocketAvatarUrl(tab.icon)
}
function markTabIconFailed(tab: { icon: string }): void {
  if (!tab.icon)
    return
  const next = new Set(failedTabIcons.value)
  next.add(tab.icon)
  failedTabIcons.value = next
}

const roomHeadSubtitle = computed(() => {
  if (selectedRoom.value?.live?.title)
    return selectedRoom.value.live.title
  const serverName = selectedServerMeta.value?.serverName || ''
  const channelName = viewMode.value === 'small' ? smallChannelName.value : roomChannelName.value
  if (serverName && channelName)
    return `${serverName} · ${channelName}`
  return serverName || channelName || '房间留言'
})

const showRoomMessages = computed(() => !smallLocked.value || smallPreviewMode.value)
const scopeSwitchDisabled = computed(() =>
  viewMode.value === 'small' && (smallSubmitting.value || chatStatus.value === 'loading'),
)
const smallGateResetKey = computed(() =>
  [
    selectedUserId.value ?? '',
    viewMode.value,
    smallChannel.value?.channelId ?? '',
    smallQuestion.value?.questionId ?? '',
    pocketAccountKey(pocketAuthState.value),
  ].join('|'),
)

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
  from: 'list' | 'query',
  smallChannelId?: string,
) {
  if (smallChannelId && viewMode.value === 'small')
    await settleRoomEnter(userId, hadUnread.small, 'small')
  else if (!smallChannelId && from === 'query' && viewMode.value === 'small')
    await onViewModeChange('room')
  else
    await settleRoomEnter(userId, hadUnread.big)
}

async function enterRoom(userId: number, from: 'list' | 'query' = 'list', smallChannelId?: string) {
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

watch(() => route.query.member, async (value) => {
  const userId = Number(Array.isArray(value) ? value[0] : value)
  if (!Number.isFinite(userId) || userId <= 0) {
    closeTemporaryRoom()
    return
  }
  const smallChannelId = typeof route.query.small === 'string' ? route.query.small : undefined
  if (rooms.value.some(room => room.userId === userId)) {
    closeTemporaryRoom()
    await enterRoom(userId, 'query', smallChannelId)
    if (route.path === '/rooms' && route.query.member === value)
      void router.replace({ path: '/rooms' })
    return
  }
  const hadUnread = unreadChannelOf(userId)
  resetUnreadAnchor()
  beginEntryMark()
  try {
    const result = await openTemporaryRoom(userId, smallChannelId)
    if (result.ok) {
      trackRoomEnter(userId, 'query')
      await settleEnteredRoom(userId, hadUnread, 'query', smallChannelId)
      return
    }
    trackEvent('rooms:enter', { from: 'query', result: 'fail' })
    ElMessage.warning(result.message || '未能打开该成员的大房间')
  }
  finally {
    endEntryMark()
  }
}, { immediate: true })

function closeTempRoom() {
  closeTemporaryRoom()
  if (route.query.member)
    void router.replace({ path: '/rooms' })
}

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
const messageFontLabel = computed(
  () => MESSAGE_FONT_TIERS.find(tier => tier.value === messageFontSize.value)?.label ?? '标准',
)
function pickMessageFont(value: MessageFontSize) {
  void setMessageFontSize(value)
}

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
  && !roomClosed.value,
)
const composerVisible = computed(() => composerMounted.value && chatStatus.value === 'ready')

const speakBlock = computed<'unfollowed' | 'muted' | null>(() => {
  if (!composerVisible.value)
    return null
  if (!pocketFollowError.value && !isPocketFollowed(selectedRoom.value?.followSource))
    return 'unfollowed'
  return canSpeak.value ? null : 'muted'
})
const composerMuted = computed(() => speakBlock.value === 'muted')
let speakBlockToastAt = 0

const composerUsable = computed(() =>
  composerVisible.value
  && !speakBlock.value
  && !sendBusy.value
  && sendCooldownLeft.value === 0,
)
const canSend = computed(() => composerUsable.value && qchatStatus.value === 'connected')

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
    || (qchatStatus.value === 'connecting' && qchatConnectingSlow.value)),
)

const qchatRetryChannelKey = ref('')
const qchatRetryBusy = computed(() =>
  qchatRetryChannelKey.value !== '' && qchatRetryChannelKey.value === currentChannelId.value,
)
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

const composerPlaceholder = computed(() => {
  if (!composerVisible.value)
    return ''
  if (speakBlock.value === 'unfollowed')
    return '请关注后发言'
  if (speakBlock.value === 'muted')
    return '暂时不能发言'
  if (sendBusy.value)
    return '正在发送…'
  if (sendCooldownLeft.value > 0)
    return `发送冷却中（${Math.ceil(sendCooldownLeft.value / 1000)}s）…`
  if (qchatStatus.value === 'connecting')
    return qchatConnectingSlow.value ? '连接较慢，可点击重试' : '正在连接房间…'
  if (qchatStatus.value === 'reconnecting')
    return qchatHint.value || '连接断开，正在重连…'
  if (qchatStatus.value !== 'connected')
    return qchatHint.value || '房间未连接，暂不能发言'
  return '说点什么…'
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
    return '全员禁言，暂不能发言'
  if (sendBusy.value)
    return '正在发送消息'
  if (sendCooldownLeft.value > 0)
    return `发言冷却中，${Math.ceil(sendCooldownLeft.value / 1000)}s 后可继续发送`
  if (qchatStatus.value !== 'connected')
    return '房间连接未就绪，暂不能发送'
  return '发送消息（也可按 Enter）'
})

function noticeSpeakBlock(): void {
  const block = speakBlock.value
  if (!block || Date.now() - speakBlockToastAt < 3000)
    return
  speakBlockToastAt = Date.now()
  trackEvent('room:send_blocked', { reason: block })
  ElMessage.info(block === 'unfollowed'
    ? '该成员未在口袋账号关注，关注后才能发言'
    : '房主已开启全员禁言，暂时不能发言')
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
  if (!canSend.value) {
    if (qchatStatus.value !== 'connected') {
      const fallback = qchatStatus.value === 'disconnected'
        ? '房间未连接，暂不能发言'
        : '房间正在连接，请稍候'
      ElMessage.info(qchatHint.value || fallback)
    }
    return
  }
  const sendKey = draftKey.value
  const text = draft.value.trim()
  if (!text)
    return
  const hasReply = replyTarget.value ? 'yes' : 'no'
  const result = await sendMessage(text)
  trackEvent('room:send', {
    result: result.ok ? 'ok' : 'fail',
    via,
    hasReply,
  })
  if (result.ok) {
    if (sendKey)
      delete roomDrafts.value[sendKey]
    return
  }
  if (result.message)
    ElMessage.error(result.message)
}

async function confirmDeleteOwn(message: PocketRoomMessageView) {
  if (!await confirmDanger('删除后所有人都看不到这条消息，确定删除吗？', '删除消息', { confirmButtonText: '删除' }))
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
  },
  { box: 'border-box' },
)
const newMsgFloatStyle = computed(() => ({
  bottom: `${12 + (composerMounted.value ? composerHeight.value : 0)}px`,
}))

// ===== 消息复制与右键菜单 =====
const COPY_ITEMS: Record<PocketRoomCopyKey, { label: string, icon: Component }> = {
  text: { label: POCKET_ROOM_COPY_LABELS.text, icon: DocumentCopy },
  image: { label: POCKET_ROOM_COPY_LABELS.image, icon: Picture },
  audio: { label: POCKET_ROOM_COPY_LABELS.audio, icon: Microphone },
  video: { label: POCKET_ROOM_COPY_LABELS.video, icon: VideoCamera },
  link: { label: POCKET_ROOM_COPY_LABELS.link, icon: Link },
}

function copyMenuItems(message: PocketRoomMessageView): RoomMenuItem[] {
  return pocketRoomCopyTargets(message).map(item => ({ key: item.key, ...COPY_ITEMS[item.key] }))
}

function messageMenuItems(message: PocketRoomMessageView): RoomMenuItem[] {
  const items: RoomMenuItem[] = []
  if (canReplyMessage(message))
    items.push({ key: 'reply', label: '回复', icon: ChatDotRound })
  items.push(...copyMenuItems(message))
  if (canDeleteMessage(message))
    items.push({ key: 'delete', label: '删除', icon: Delete, danger: true })
  return items
}

async function runCopy(key: PocketRoomCopyKey, message: PocketRoomMessageView) {
  const target = pocketRoomCopyTargets(message).find(item => item.key === key)
  if (!target)
    return
  const ok = await copyText(target.text)
  if (ok)
    ElMessage.success(`已${COPY_ITEMS[key].label}`)
  else
    ElMessage.error(`${COPY_ITEMS[key].label}失败`)
}

function copyPrimary(message: PocketRoomMessageView) {
  const first = pocketRoomCopyTargets(message)[0]
  if (first)
    void runCopy(first.key, message)
}

function openMessageMenu(event: MouseEvent, message: PocketRoomMessageView) {
  if (!canReplyMessage(message) && !canDeleteMessage(message) && !pocketRoomCopyTargets(message).length)
    return
  emit('openMenu', event, {
    kind: 'message',
    message,
    items: messageMenuItems(message),
    onPick: (key: string) => {
      if (key === 'reply') {
        startReply(message)
        void nextTick(() => composerEl.value?.focus())
        return
      }
      if (key === 'delete') {
        void confirmDeleteOwn(message)
        return
      }
      void runCopy(key as PocketRoomCopyKey, message)
    },
  })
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
  startReply(message)
  void nextTick(() => composerEl.value?.focus())
}

const statusText = computed(() => {
  if (chatStatus.value === 'error')
    return chatStatusText.value || '房间消息加载失败'
  return roomSyncPending.value ? '实时消息可能有延迟，正在重新同步…' : ''
})
</script>

<template>
  <!-- 左栏：关注成员房间 -->
  <aside class="chat-shell__side rooms-side">
    <header class="chat-shell__side-head">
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
      <div class="side-head-actions">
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
            :loading="loading"
            @click="load(true)"
          >
            <el-icon v-if="!loading">
              <Refresh />
            </el-icon>
          </el-button>
        </el-tooltip>
      </div>
    </header>

    <RoomsSectionSwitch active="rooms" />

    <p v-if="pocketFollowError" class="side-warn">
      口袋关注获取失败，暂时仅显示本地关注
    </p>

    <div v-if="loadError" class="side-error">
      <p>{{ loadError }}</p>
      <el-button size="small" @click="load()">
        重试
      </el-button>
    </div>

    <div v-else-if="rooms.length" class="room-list detail-scroll">
      <RoomListItem
        v-for="room in displayRooms"
        :key="room.userId"
        :room="room"
        :active="selectedRoom?.userId === room.userId"
        @select="enterRoom(room.userId)"
        @dblclick="onRoomWrapDblClick(room, $event)"
        @contextmenu="onRoomContextMenu(room, $event)"
        @close-temp="closeTempRoom"
      />
      <p v-if="hiddenRoomCount" class="room-list-hidden">
        已隐藏 {{ hiddenRoomCount }} 个未开通 / 已关闭房间
      </p>
    </div>

    <div v-else-if="!loading" class="side-empty">
      <el-icon :size="30">
        <StarFilled />
      </el-icon>
      <template v-if="hiddenRoomCount">
        <p>关注的成员暂未开通房间</p>
        <p class="side-empty-hint">
          已过滤 {{ hiddenRoomCount }} 个未开通 / 已关闭的房间
        </p>
      </template>
      <template v-else>
        <p>还没有关注任何成员</p>
        <p class="side-empty-hint">
          在成员页点「关注」，或到设置页同步口袋关注
        </p>
      </template>
    </div>

    <div v-else class="side-loading">
      <el-icon class="is-loading" :size="22">
        <Refresh />
      </el-icon>
    </div>
  </aside>

  <!-- 右栏：房间消息 -->
  <main class="chat-shell__main rooms-main">
    <template v-if="selectedRoom">
      <header class="chat-shell__main-head">
        <span class="chat-shell__main-avatar">
          <img v-if="selectedRoom.avatar" :src="selectedRoom.avatar" :alt="selectedRoom.nickname" referrerpolicy="no-referrer">
          <span v-else class="chat-shell__main-avatar-fallback">{{ selectedRoom.nickname.slice(0, 1) }}</span>
        </span>
        <div class="chat-shell__main-text">
          <div class="chat-shell__main-name-row">
            <h3 class="chat-shell__main-name">
              {{ selectedRoom.nickname }}
            </h3>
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
          </div>
          <p class="chat-shell__main-sub">
            {{ roomHeadSubtitle }}
          </p>
        </div>

        <div
          v-if="roomTabs.length > 0"
          class="room-tabs"
          role="tablist"
          aria-label="房间频道"
        >
          <button
            v-for="tab in roomTabs"
            :key="tab.mode"
            type="button"
            role="tab"
            class="room-tab"
            :class="{ 'is-active': viewMode === tab.mode, 'is-closed': tab.closed }"
            :aria-selected="viewMode === tab.mode"
            :title="roomTabTitle(tab)"
            @click="onViewModeChange(tab.mode)"
          >
            <img
              v-if="tabIconUrl(tab)"
              class="room-tab-icon"
              :src="tabIconUrl(tab)"
              alt=""
              referrerpolicy="no-referrer"
              @error="markTabIconFailed(tab)"
            >
            <el-icon v-else class="room-tab-icon-fallback" :size="13">
              <ChatDotRound />
            </el-icon>
            <span class="room-tab-name">{{ tab.name }}</span>
            <el-icon v-if="tab.locked" :size="12" class="room-tab-lock">
              <Lock />
            </el-icon>
            <MediaIcon v-if="tab.closed" class="room-tab-closed" name="ban" :size="14" />
            <span v-if="tab.unread" class="unread-badge">{{ unreadBadgeText(tab.unread) }}</span>
          </button>
        </div>

        <el-popover
          v-if="!selectedRoom.temporary && !isOfficialAccount(selectedRoom.userId)"
          placement="bottom-end"
          trigger="click"
          :width="232"
          popper-class="room-alerts-popper"
        >
          <template #reference>
            <button type="button" class="head-pin-btn" :class="{ 'is-on': selectedAlertCount > 0 }" aria-label="管理这位成员的消息通知" title="管理这位成员的消息通知">
              <el-icon><BellFilled /></el-icon>
              <span class="head-pin-label">通知</span>
            </button>
          </template>
          <div class="room-alerts" :class="{ 'is-busy': changingAlert }">
            <div class="room-alerts-head">
              <span class="room-alerts-title">消息通知</span>
              <span class="room-alerts-state" :class="{ 'is-on': selectedAlertCount > 0 }">
                {{ selectedAlertCount ? `已开 ${selectedAlertCount} 项` : '未开启' }}
              </span>
            </div>
            <label class="room-alert-row" :class="{ 'is-on': selectedAlerts.room }">
              <span class="room-alert-label">大房间消息通知</span>
              <el-switch size="small" :model-value="selectedAlerts.room" :disabled="changingAlert" @change="toggleAlert('room')" />
            </label>
            <label v-if="smallAlertsAvailable" class="room-alert-row" :class="{ 'is-on': !!selectedAlerts.small }">
              <span class="room-alert-label">小房间消息通知</span>
              <el-switch size="small" :model-value="!!selectedAlerts.small" :disabled="changingAlert" @change="toggleAlert('small')" />
            </label>
            <label class="room-alert-row" :class="{ 'is-on': selectedAlerts.live }">
              <span class="room-alert-label">开播通知</span>
              <el-switch size="small" :model-value="selectedAlerts.live" :disabled="changingAlert" @change="toggleAlert('live')" />
            </label>
            <div v-if="isDev" class="room-alert-tests">
              <el-button link size="small" type="primary" @click="sendTestNotification(selectedRoom.userId, viewMode === 'small' && smallAlertsAvailable ? 'small' : 'room')">
                发送测试通知
              </el-button>
              <el-button
                link size="small" type="primary" :loading="sendingLiveTest"
                :title="selectedRoom.live ? '用本场直播测试，点击通知打开播放器' : '用最近一场直播测试，点击通知查看结束页'"
                @click="sendTestLiveNotification(selectedRoom)"
              >
                测试开播通知
              </el-button>
            </div>
          </div>
        </el-popover>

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
      </header>

      <div class="main-body">
        <section class="main-chat" :data-bg-tone="roomBackgroundTone">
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
          <div v-if="showRoomMessages" class="chat-tools">
            <button
              v-if="!smallLocked && newestEssence"
              type="button"
              class="essence-bar"
              :title="essenceBarTitle"
              @click="essenceOpen = true"
            >
              <span class="essence-tag">
                <el-icon :size="11"><StarFilled /></el-icon>
                精华
              </span>
              <span class="essence-bar-nick">{{ newestEssence.nick }}：</span>
              <span class="essence-bar-text">{{ essenceSummary }}</span>
              <span v-if="essenceMessages.length > 1" class="essence-bar-count">{{ essenceMessages.length }}</span>
            </button>
            <button
              v-if="!smallLocked"
              type="button"
              class="date-jump-btn"
              aria-label="按日期查看历史消息"
              title="按日期查看历史消息"
              @click="openDateDialog"
            >
              <el-icon :size="12">
                <Calendar />
              </el-icon>
              <span class="tool-label">按日期</span>
            </button>
            <el-popover
              placement="bottom-end"
              :width="168"
              trigger="click"
              popper-class="msg-font-popper"
            >
              <template #reference>
                <button
                  type="button"
                  class="font-btn"
                  :aria-label="`消息字号：${messageFontLabel}`"
                  :title="`消息字号：${messageFontLabel}，点击切换`"
                >
                  <span class="font-btn-sample">Aa</span>
                  <span class="tool-label">{{ messageFontLabel }}</span>
                </button>
              </template>
              <div class="msg-font-menu" role="radiogroup" aria-label="消息字号">
                <button
                  v-for="tier in MESSAGE_FONT_TIERS"
                  :key="tier.value"
                  type="button"
                  role="radio"
                  class="msg-font-item"
                  :class="{ 'is-active': messageFontSize === tier.value }"
                  :aria-checked="messageFontSize === tier.value"
                  @click="pickMessageFont(tier.value)"
                >
                  <span class="msg-font-sample" :style="{ fontSize: `${tier.px}px` }">Aa</span>
                  <span class="msg-font-name">{{ tier.label }}</span>
                  <span class="msg-font-px">{{ tier.px }}px</span>
                </button>
              </div>
            </el-popover>
            <div class="scope-tabs" role="tablist" aria-label="消息范围">
              <button
                type="button"
                role="tab"
                class="scope-tab"
                :class="{ 'is-active': messageScope === 'member' }"
                :aria-selected="messageScope === 'member'"
                :disabled="scopeSwitchDisabled"
                title="查看该成员的发言，保留自己发送的消息"
                @click="messageScope = 'member'"
              >
                只看成员
              </button>
              <button
                type="button"
                role="tab"
                class="scope-tab"
                :class="{ 'is-active': messageScope === 'all' }"
                :aria-selected="messageScope === 'all'"
                :disabled="scopeSwitchDisabled"
                title="全部消息：包含粉丝发言、回复与其他成员串门；切换后重新拉取"
                @click="messageScope = 'all'"
              >
                全部消息
              </button>
            </div>
          </div>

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
            :question="smallQuestion"
            :question-loading="smallQuestionLoading"
            :reset-key="smallGateResetKey"
            :unlock-small="unlockSmall"
            @submitting-change="smallSubmitting = $event"
          />

          <div v-if="showRoomMessages && !messages.length && chatStatus === 'error'" class="msg-empty">
            <el-icon :size="30">
              <ChatDotRound />
            </el-icon>
            <p>{{ chatStatusText || '房间消息加载失败' }}</p>
            <p class="msg-empty-hint">
              {{ smallPreviewMode ? '只读预览加载失败，可稍后重试或通过下方入房验证恢复' : '点击左侧房间可重试' }}
            </p>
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
            <template v-else>
              <p>暂无消息</p>
              <p class="msg-empty-hint">
                成员在房间里发送的文字、图片、语音与回复会显示在这里
              </p>
            </template>
          </div>

          <RoomComposer
            v-if="composerMounted"
            ref="composerEl"
            v-model:draft="draft"
            :reply-target="replyTarget"
            :send-busy="sendBusy"
            :blocked="!!speakBlock"
            :muted="composerMuted"
            :placeholder="composerPlaceholder"
            :can-send="canSend"
            :usable="composerUsable"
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

          <footer v-if="statusText" class="main-foot">
            {{ statusText }}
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
              v-if="newCount > 0 && !atBottom"
              type="button"
              class="new-msg-float"
              :style="newMsgFloatStyle"
              title="回到最新消息"
              @click="scrollToBottom(true)"
            >
              <el-icon :size="12">
                <ArrowRight />
              </el-icon>
              {{ newCount }} 条新消息
            </button>
          </Transition>
        </section>

        <aside class="rooms-aside detail-scroll">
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
        </aside>
      </div>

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
    </template>

    <div v-else class="main-placeholder">
      <el-icon :size="34">
        <ChatDotRound />
      </el-icon>
      <p>从左侧选择一位关注的成员</p>
      <p class="main-placeholder-hint">
        查看 TA 的房间，浏览成员们发送的消息
      </p>
    </div>
  </main>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;
@use './room-tokens' as *;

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

.chat-tools {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-end;
  gap: fluid(8px, 12px);
  padding: fluid(6px, 10px) var(--chat-pad-x) 0;
}

.essence-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  min-width: 0;
  max-width: min(520px, 66%);
  margin-right: auto;
  padding: 4px 10px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-regular);
  background: color-mix(in srgb, var(--color-follow) 16%, var(--el-fill-color-light));
  cursor: pointer;
  transition: background-color 0.15s ease;

  &:hover {
    background: color-mix(in srgb, var(--color-follow) 26%, var(--el-fill-color-light));
  }
}

.essence-tag {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
  font-weight: 600;
  color: color-mix(in srgb, var(--color-follow) 62%, var(--ink-deep));
}

.essence-bar-nick {
  flex: 0 1 auto;
  overflow: hidden;
  min-width: 0;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.essence-bar-text {
  overflow: hidden;
  min-width: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.essence-bar-count {
  flex: none;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  color: var(--el-text-color-secondary);
  background: var(--el-bg-color);
}

.scope-tabs {
  @extend %segmented;
}

.scope-tab:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.scope-tab {
  @extend %pill-tab;

  flex: none;
  white-space: nowrap;

  &:hover {
    color: var(--el-text-color-primary);
  }

  &.is-active {
    font-weight: 600;
    color: var(--el-text-color-primary);
    background: var(--el-bg-color);
    box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
  }
}

.main-chat[data-bg-tone='dark'] .scope-tab.is-active {
  box-shadow:
    0 1px 3px rgb(0 0 0 / 35%),
    inset 0 0 0 1px rgb(255 255 255 / 16%);
}

.date-jump-btn,
.font-btn {
  @extend %pill-tab;

  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  background: var(--el-fill-color-light);

  &:hover {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--color-rooms) 18%, var(--el-fill-color-light));
  }
}

.font-btn {
  gap: 5px;
}

.font-btn-sample {
  font-size: var(--msg-font-sm);
  font-weight: 600;
  line-height: 1;
}

@container (max-width: 620px) {
  .tool-label {
    display: none;
  }

  .date-jump-btn,
  .font-btn {
    padding: 3px 8px;
  }
}

@container (max-width: 520px) {
  .essence-bar-nick,
  .essence-bar-text {
    display: none;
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

.room-tabs {
  @extend %segmented;

  flex: 0 1 auto;
  flex-wrap: nowrap;
  min-width: 0;
  max-width: 100%;
  margin-left: auto;
  overflow-x: auto;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.room-tab {
  @extend %pill-tab;

  display: inline-flex;
  flex: none;
  min-width: 0;
  max-width: 100%;
  align-items: center;
  gap: 4px;

  &:hover {
    color: var(--color-rooms);
  }

  &.is-active {
    font-weight: 600;
    color: #fff;
    background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 74%, #fff), var(--color-rooms));
    box-shadow: 0 3px 10px -4px color-mix(in srgb, var(--color-rooms) 60%, transparent);
  }

  .unread-badge {
    flex: none;
  }
}

.room-tab-icon,
.room-tab-icon-fallback {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 4px;
}

.room-tab-icon {
  object-fit: cover;
}

.room-tab-icon-fallback {
  color: var(--color-rooms);
  opacity: 0.8;
}

.room-tab.is-active .room-tab-icon-fallback {
  color: inherit;
  opacity: 0.92;
}

.room-tab-lock {
  flex: none;
  color: var(--el-color-warning);
}

.room-tab.is-active .room-tab-lock {
  color: inherit;
}

.room-tab.is-closed .room-tab-name {
  opacity: 0.6;
}

.room-tab-closed {
  flex: none;
  color: var(--el-text-color-regular);
}

.room-tab.is-active .room-tab-closed {
  color: inherit;
}

.room-tab-name {
  white-space: nowrap;
  text-align: left;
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
