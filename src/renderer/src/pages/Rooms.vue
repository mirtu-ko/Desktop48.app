<script setup lang="ts">
// 口袋「房间」页：左栏关注成员房间列表，右栏房间消息流（成员在房间频道的留言，非直播间弹幕）。
// 本页只做展示与交互：链路与接口见 docs/room-message-pipeline.md，编排见 composables/use-pocket-rooms.ts。

import type { MessageFontSize } from '@common/app-config'
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import type { PocketRoomCopyKey, PocketRoomMessageKind, PocketRoomMessageView, PocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import type { Component, ComponentPublicInstance } from 'vue'
import { MESSAGE_FONT_TIERS } from '@common/app-config'
import { pocketAccountKey } from '@common/pocket-accounts'
import { ArrowRight, Calendar, ChatDotRound, Check, Delete, DocumentCopy, Lock, Microphone, Picture, Refresh, StarFilled, VideoCamera } from '@element-plus/icons-vue'
import LiveGiftPanel from '@renderer/components/player/LiveGiftPanel.vue'
import FanpaiComposer from '@renderer/components/rooms/FanpaiComposer.vue'
import RoomAlbum from '@renderer/components/rooms/RoomAlbum.vue'
import RoomChannelCard from '@renderer/components/rooms/RoomChannelCard.vue'
import RoomComposer from '@renderer/components/rooms/RoomComposer.vue'
import RoomDateDialog from '@renderer/components/rooms/RoomDateDialog.vue'
import RoomEssenceDialog from '@renderer/components/rooms/RoomEssenceDialog.vue'
import RoomListItem from '@renderer/components/rooms/RoomListItem.vue'
import RoomLiveCard from '@renderer/components/rooms/RoomLiveCard.vue'
import RoomMessageMenu from '@renderer/components/rooms/RoomMessageMenu.vue'
import RoomProfileCard from '@renderer/components/rooms/RoomProfileCard.vue'
import RoomsSectionSwitch from '@renderer/components/rooms/RoomsSectionSwitch.vue'
import RoomVoiceBar from '@renderer/components/rooms/RoomVoiceBar.vue'
import TeamBadge from '@renderer/components/rooms/TeamBadge.vue'
import LoginGate from '@renderer/components/ui/LoginGate.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import MemberDetailCard from '@renderer/components/ui/MemberDetailCard.vue'
import PreviewImage from '@renderer/components/ui/PreviewImage.vue'
import { useGuestRooms } from '@renderer/composables/use-guest-rooms'
import { useMemberDetail } from '@renderer/composables/use-member-detail'
import { setPocketFollow } from '@renderer/composables/use-pocket-follow'
import { hasUnreadPocketMessages, refreshUnreadPocketMessages } from '@renderer/composables/use-pocket-messages'
import { usePocketRooms } from '@renderer/composables/use-pocket-rooms'
import { useUnreadSeenGuard } from '@renderer/composables/use-unread-seen'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useFollowedMembersStore } from '@renderer/stores/member-flags'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { ensureMessageFontSize, messageFontSize, setMessageFontSize } from '@renderer/stores/message-font'
import { pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { markAllRoomsRead, markRoomRead, unreadChannelOf, unreadCountOf, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { copyText } from '@renderer/utils/clipboard'
import { confirmDanger } from '@renderer/utils/confirm'
import { debugLog } from '@renderer/utils/debug'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { isPlaceholderText, liveShareTitle, pocketRoomCopyTargets, resolvePocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import { arrivalIdsAfter } from '@renderer/utils/room-arrivals'
import { resolveDateChannel, resolveRoomArchiveStart } from '@renderer/utils/room-date-jump'
import { shouldTrackRoomEnter } from '@renderer/utils/room-enter-tracker'
import { computeMessageDividers, EMPTY_IMAGE_LIST_STATE, formatClockTime, formatShortTime, syncMessageImageList } from '@renderer/utils/room-message-layout'
import { unreadBadgeText, unreadShownText } from '@renderer/utils/room-unread'
import { trackEvent } from '@renderer/utils/umami'
import { useDebounceFn, useDocumentVisibility, useEventListener, useIntersectionObserver, useResizeObserver } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { computed, h, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

/** 登录引导卡片的功能提要（与消息页共用 LoginGate，只换文案与主题色） */
const gatePoints = [
  { icon: StarFilled, label: '关注同步' },
  { icon: ChatDotRound, label: '房间消息' },
  { icon: VideoCamera, label: '直播回放' },
]

const {
  rooms,
  pageActive,
  loading,
  liveRefreshing,
  loadError,
  pocketFollowError,
  hiddenRoomCount,
  loggedIn,
  selectedRoom,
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
  smallLocked,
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
  openTemporaryRoom,
  closeTemporaryRoom,
  applyRoomFollowSource,

  loadMoreHistory,
  openSharedLive,
  isSharedLiveOnAir,

  qchatStatus,
  qchatHint,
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

const router = useRouter()
const route = useRoute()

const docVisibility = useDocumentVisibility()
/** 房间页可见性：合并 KeepAlive 激活态与窗口可见性，不可见时暂停左列动效与未读补标 */
const pageVisible = computed(() => pageActive.value && docVisibility.value === 'visible')

// 房间页性能采样（仅开发模式）：FPS / long task / DOM / heap + 当前消息与房间规模
let roomPerfSampler: ReturnType<typeof startPerfSampler> | null = null
watch(pageVisible, (visible) => {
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

/** 切到房间页或切换账号时按需轻量拉取消息盒子首页，刷新「消息」切换红点 */
watch([pageActive, loggedIn, () => pocketAccountKey(pocketAuthState.value)], ([active, isLoggedIn], [, , prevAccount]) => {
  if (!isLoggedIn) {
    hasUnreadPocketMessages.value = false
    return
  }
  if (prevAccount !== undefined && prevAccount !== pocketAccountKey(pocketAuthState.value))
    hasUnreadPocketMessages.value = false
  if (active)
    void refreshUnreadPocketMessages()
}, { immediate: true })

const essenceOpen = ref(false)
const dateOpen = ref(false)
const fanpaiOpen = ref(false)

/** 打开按日期查看：入口只有头部一处，埋点放在这里 */
function openDateDialog() {
  dateOpen.value = true
  trackEvent('room:date_open')
}

/** 进房上报：from 区分左列点击与深链，每日每房间去重 */
function trackRoomEnter(userId: number, from: 'list' | 'query') {
  const starName = rooms.value.find(room => room.userId === userId)?.nickname || ''
  if (shouldTrackRoomEnter(userId, starName))
    trackEvent('rooms:enter', { starName, from })
}

/** 房间页关注上报：starName 必须由调用方传入——取关会 dropRoom 清空选中项 */
function trackRoomFollow(action: 'follow' | 'unfollow', target: 'pocket' | 'local', starName: string, failed = false) {
  trackEvent('member:follow', { action, from: 'room', target, starName, ...(failed ? { result: 'fail' } : {}) })
}

const { findMemberByUserId } = useMemberDirectoryStore()
const {
  selectedMember,
  detailFollowed,
  detailBlocked,
  openMemberDetail,
  closeMemberDetail,
  toggleFollowMember,
  toggleBlockMember,
} = useMemberDetail()
/** 本地关注名单：资料卡「本地关注」开关（toggleFollow 的 local 分支）的写入口 */
const { followMember, unfollowMember } = useFollowedMembersStore()

/** 房间展示队伍：整列一次派生，模板只读 displayTeam；服务端原值仍留在 room 上 */
const { displayTeamOf } = useMemberTeamPromotionStore()
/** 置顶名单（本地展示偏好，见 stores/room-pins）：顺序由 composable 的 sortRooms 统一决定，这里只读标记与切换 */
const { isRoomPinned, toggleRoomPin } = useRoomPinsStore()

/** 游客态房间编排：只读本机关注 / 屏蔽 / 置顶 / 成员名录 / 直播状态，不请求房间接口 */
const {
  loading: guestLoading,
  loaded: guestLoaded,
  directoryFailed: guestDirectoryFailed,
  rooms: guestRooms,
  selectedRoom: guestSelectedRoom,
  followBusy: guestFollowBusy,
  refresh: refreshGuestRooms,
  selectRoom: selectGuestRoom,
  unfollow: unfollowGuest,
} = useGuestRooms()

/** 冷启动先等登录态落库，再决定渲染账号侧还是游客侧，避免已登录用户闪一帧游客页 */
const authReady = ref(false)
onMounted(async () => {
  await refreshPocketAuthState()
  authReady.value = true
})

/** 游客左列展示条目：无未读 / 关闭态，置顶与队伍展示与登录态同口径 */
const guestDisplayRooms = computed(() => guestRooms.value.map(room => ({
  ...room,
  pinned: isRoomPinned(room.userId),
  displayTeam: displayTeamOf(room.userId, room.teamName, room.teamColor),
  unreadText: '',
  hint: `查看「${room.nickname}」的资料与房间登录引导`,
  closed: false,
  official: false,
})))
const guestLiveCount = computed(() => guestDisplayRooms.value.filter(room => room.live).length)
const guestSelectedTeam = computed(() => guestSelectedRoom.value
  ? displayTeamOf(guestSelectedRoom.value.userId, guestSelectedRoom.value.teamName, guestSelectedRoom.value.teamColor)
  : { teamName: '', teamColor: '' })
const guestSelectedPinned = computed(() => !!guestSelectedRoom.value && isRoomPinned(guestSelectedRoom.value.userId))

/** 置顶上报：from 区分右键菜单与头部按钮，action 取点击前状态 */
function onToggleRoomPin(userId: number, from: 'menu' | 'header') {
  const action = isRoomPinned(userId) ? 'unpin' : 'pin'
  toggleRoomPin(userId)
  const starName = rooms.value.find(room => room.userId === userId)?.nickname
    || guestRooms.value.find(room => room.userId === userId)?.nickname
    || ''
  trackEvent('room:pin', { action, from, starName })
}
const displayRooms = computed(() => rooms.value.map((room) => {
  // 未读数只取一次：v-if 与文案必须同源，且别让滚动列表每行多调一遍
  const unread = unreadCountOf(room.userId)
  return {
    ...room,
    pinned: isRoomPinned(room.userId),
    displayTeam: displayTeamOf(room.userId, room.teamName, room.teamColor),
    // 以下四项是入口组件要的展示结果，在这里一次算好：组件不该为了未读/关闭态去读各 store
    unreadText: unread ? unreadBadgeText(unread) : '',
    hint: roomItemHint(room),
    closed: isRoomClosedOf(room.userId),
    official: isOfficialAccount(room.userId),
  }
}))
const selectedRoomTeam = computed(() => selectedRoom.value
  ? displayTeamOf(selectedRoom.value.userId, selectedRoom.value.teamName, selectedRoom.value.teamColor)
  : { teamName: '', teamColor: '' })
const selectedRoomOfficial = computed(() =>
  !!selectedRoom.value && !selectedRoomTeam.value.teamName && isOfficialAccount(selectedRoom.value.userId))
/** 头部置顶按钮的当前态：入口与左列标记共用同一份名单 */
const selectedRoomPinned = computed(() => !!selectedRoom.value && isRoomPinned(selectedRoom.value.userId))

/**
 * 左列头部「全部标为已读」：范围是整个未读镜像（关注成员全集，大 / 小房间一起清）。
 * 文案报「有未读的房间数」而不是条数——角标单频道一页封顶，报总数会失真。
 */
const { unreadRooms } = usePocketUnreadStore()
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

/** 当前房间成员的入团时间；名录未同步或查不到时为空，起点回落到归档日 */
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

/** 按日期查看的可查起点：入团日与归档日取较晚者 */
const roomArchiveStart = computed(() => resolveRoomArchiveStart(roomJoinTime.value))

/** 按日期查看的读取频道与不可用原因（见 resolveDateChannel）：关闭态只认历史存档频道，其余按视图取小房间 / 大房间；关闭却解析不到存档频道时弹层说明按日期无可读内容 */
const dateTarget = computed(() => {
  const closed = roomClosed.value
  // 关闭存档只适用于大房间（旧留言频道）；小房间关闭后没有单独的存档频道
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

/** 小房间上锁时收起弹层：门禁未通过不该留着房间历史 */
watch(smallLocked, (locked) => {
  if (locked)
    dateOpen.value = false
})

/** 顶部精华条展示的那条：最新一条精华（列表已按 msgTime 倒序） */
const newestEssence = computed(() => essenceMessages.value[0] ?? null)

/** 精华条摘要：单行展示，正文优先；图片 / 语音等占位文案由归一化给出 */
const essenceSummary = computed(() => {
  const message = newestEssence.value
  if (!message)
    return ''
  return message.text || '[消息]'
})

/** 精华条悬停提示：列窄时昵称与正文会被收起，全文只能从这里读到 */
const essenceBarTitle = computed(() => {
  const message = newestEssence.value
  if (!message)
    return '查看房间精华消息'
  return `查看精华 · ${message.nick}：${essenceSummary.value}`
})

/** 是否在口袋账号侧有关注（pocket / both 都算；本地独有的不算） */
function isPocketFollowed(source: PocketRoom['followSource']): boolean {
  return source === 'pocket' || source === 'both'
}

/** 是否在本机名单里（local / both 都算） */
function isLocallyFollowed(source: PocketRoom['followSource']): boolean {
  return source === 'local' || source === 'both'
}

const selectedPocketFollowed = computed(() => isPocketFollowed(selectedRoom.value?.followSource))
const selectedLocalFollowed = computed(() => isLocallyFollowed(selectedRoom.value?.followSource))

const pocketFollowBusy = ref(false)
const localFollowBusy = ref(false)

/** 关注开关（口袋账号同步 / 本机收藏共用入口） */
async function toggleFollow(kind: 'pocket' | 'local') {
  const room = selectedRoom.value
  // 口袋账号不可用时只拦口袋路径：本机收藏不依赖它，仍应可点
  const pocketUnavailable = kind === 'pocket' && !!pocketFollowError.value
  if (!room || loading.value || pocketFollowBusy.value || localFollowBusy.value || pocketUnavailable)
    return
  const owner = pocketAccountKey(pocketAuthState.value)
  if (kind === 'pocket') {
    const willFollow = !selectedPocketFollowed.value
    // 本地状态在 await 前截下：回包期间可能已切房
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

// ===== 未读分割线（进房时的已读水位锚点）=====

/**
 * 本次进房截到的未读起点（清零前的已读水位 + 条数）；null = 不画分割线。
 * userId / target 限定归属：切房或换频道后该锚点不再参与定位。
 */
const unreadAnchor = ref<{
  userId: number
  target: 'room' | 'small'
  /** 水位那条的服务端 id：优先按它定位（同一毫秒多条不致错位） */
  msgIdServer: string
  msgTime: number
  /** 截下时的未读条数（角标口径，含封顶）：仅 beyond 时作为分割线与胶囊的回退条数 */
  count: number
  /** 补页触顶后水位仍在窗口外：分割线钉窗口顶、文案降级（见 fillUnreadWindow） */
  beyond: boolean
} | null>(null)
/** 未读胶囊是否已让位：跳转过后、或用户自己上翻去找时收起（分割线本身保留） */
const unreadJumped = ref(false)
/**
 * 进房 / 切频道收尾在途数：不清零前贴底监听不抢跑 markRoomRead，否则锚点截不到旧水位。用计数而非布尔——
 * 连点两个房间时两趟收尾重叠，布尔会被先结束的一趟解掉，后一趟的分割线随之丢失。
 */
let entryMarkDepth = 0
function beginEntryMark() {
  entryMarkDepth += 1
}
function endEntryMark() {
  entryMarkDepth = Math.max(0, entryMarkDepth - 1)
}
/** 分割线在 messages 里的下标；-1 = 不画（没有锚点，或列表里没有比水位更新的消息） */
const unreadIndex = computed(() => {
  const anchor = unreadAnchor.value
  if (!anchor || anchor.userId !== selectedUserId.value || anchor.target !== viewMode.value)
    return -1
  const list = messages.value
  // 优先按 id 找到水位那条，分割线落在其后（同一毫秒多条不致错位）；id 不在窗口时退回时刻比较
  if (anchor.msgIdServer) {
    const byId = list.findIndex(message => message.msgIdServer === anchor.msgIdServer)
    if (byId >= 0)
      return byId + 1 < list.length ? byId + 1 : -1
  }
  return list.findIndex(message => message.msgTime > anchor.msgTime)
})
/**
 * 分割线以下的可见条数（「以下是 N 条新消息」）：与分割线位置一致。不用 anchor.count——
 * 那是角标口径（只数房主发言、按一页封顶），与可见条数对不上。
 */
const unreadRegionCount = computed(() =>
  unreadIndex.value >= 0 ? messages.value.length - unreadIndex.value : 0,
)

/** 分割线的 DOM 锚点（v-for 内函数 ref，元素卸载时传 null） */
const unreadAnchorEl = ref<HTMLElement | null>(null)
function setUnreadAnchorEl(el: Element | ComponentPublicInstance | null) {
  unreadAnchorEl.value = el instanceof HTMLElement ? el : null
}

/**
 * 清零目标频道未读并截下分割线锚点：水位由 markRoomRead 原子带回（先截后推），
 * count 由调用方在清零前取得（乐观清零后只剩 0）。回包时已切房 / 换频道则不落锚点。
 */
async function markRoomReadCapturing(userId: number, target: 'room' | 'small', count: number) {
  // 先复核当前仍在目标房间与频道：避免切换加载期间又切走，在主进程误清未在看频道的未读
  if (selectedUserId.value !== userId || viewMode.value !== target)
    return false
  unreadJumped.value = false
  const prev = await markRoomRead(userId, target)
  if (selectedUserId.value !== userId || viewMode.value !== target)
    return false
  if (count <= 0 || !prev) {
    unreadAnchor.value = null
    return false
  }
  unreadAnchor.value = {
    userId,
    target,
    msgIdServer: String(prev.msgIdServer ?? ''),
    msgTime: prev.msgTime,
    count,
    beyond: false,
  }
  return true
}

/** 分割线钉在窗口顶且补页触顶：水位仍在更早的未加载区域（上翻补进后恢复精确定位） */
const unreadAnchorBeyond = computed(() =>
  unreadAnchor.value?.beyond === true && unreadIndex.value === 0,
)

/**
 * 分割线与底部胶囊共用的条数文案：两处必须完全一致（非 beyond 报精确条数，beyond 走 50+ 封顶），
 * 否则同屏会出现「分割线 4 条、胶囊 3 条」，补页超 50 条时则是「65 条 / 50+」。
 */
const unreadShownLabel = computed(() =>
  unreadShownText({
    region: unreadRegionCount.value,
    snapshot: unreadAnchor.value?.count ?? 0,
    beyond: unreadAnchorBeyond.value,
  }),
)

/** 分割线文案：正常报「以下是 N 条」；水位在未加载区域时降级为提示上翻 */
const unreadDividerText = computed(() => {
  if (!unreadAnchor.value)
    return ''
  return unreadAnchorBeyond.value
    ? `新消息从更早开始（${unreadShownLabel.value} 条），上翻继续查看`
    : `以下是 ${unreadShownLabel.value} 条新消息`
})

/** 换消息范围（只看房主 / 全部消息）等于换了一批消息：旧水位在新列表里通常不存在，分割线会退回按时刻比较、落在并非真实边界的位置——清掉重算，等下次进房再截 */
watch(messageScope, () => {
  cancelSmoothScroll()
  unreadAnchor.value = null
  unreadJumped.value = false
})

// 频道切换（页签）：切到哪个频道就清该频道未读。点已激活的页签直接返回——重进会覆盖原分割线并强制回底打断上翻；
// 上翻期间攒的未读由「回到底部即补标」清（onListScroll）
async function onViewModeChange(mode: 'room' | 'small') {
  if (mode === viewMode.value)
    return
  const userId = selectedUserId.value
  if (mode !== 'room') {
    // 小房间未读同样在清零前截（两个频道各有自己的水位与条数）：门禁锁定态点过来即清零（否则没门禁权限的用户永远消不掉角标），
    // 但保留截下的水位锚点——随后输入暗号解锁、消息加载完仍能画出分割线；已解锁态等首屏就绪后再标并回底（加载失败不清，保留角标待重试）
    const hadUnread = userId !== null ? unreadChannelOf(userId).small : 0
    unreadAnchor.value = null
    unreadJumped.value = false
    beginEntryMark()
    try {
      await setViewMode(mode)
      if (userId !== null && hadUnread > 0) {
        if (smallLocked.value) {
          await markRoomReadCapturing(userId, 'small', hadUnread)
        }
        else if (chatStatus.value === 'ready') {
          const hasContent = messages.value.length > 0
          if (hasContent || messageScope.value === 'all') {
            await markRoomReadCapturing(userId, 'small', hasContent ? hadUnread : 0)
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
  unreadAnchor.value = null
  unreadJumped.value = false
  beginEntryMark()
  try {
    await setViewMode(mode)
    if (userId !== null)
      await settleBigRoomEnter(userId, hadUnread)
  }
  finally {
    endEntryMark()
  }
}

/**
 * 频道页签（大房间 + 已发现的小房间）：名称取服务端频道名（见 use-pocket-rooms 的 ensureChannelNames），未取到退回通用名；
 * 未读按频道分计，落在各自页签上。小房间未发现时也渲染整条页签栏（只剩大房间一个页签），保持头部结构稳定。
 */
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
      // 暗号或鸡腿 / 贡献等不可作答门禁都挂锁：与当前视图无关，页签上始终提示
      locked: smallRequiresAnswer.value || smallGateNotice.value !== null,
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

/** 记录加载失败的页签图标 URL；图标换了地址会自动重试 */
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

/** 头部副标题：直播中优先显示直播标题，否则显示 server · 当前频道，信息未到时退回通用文案 */
const roomHeadSubtitle = computed(() => {
  if (selectedRoom.value?.live?.title)
    return selectedRoom.value.live.title
  const serverName = selectedServerMeta.value?.serverName || ''
  const channelName = viewMode.value === 'small' ? smallChannelName.value : roomChannelName.value
  if (serverName && channelName)
    return `${serverName} · ${channelName}`
  return serverName || channelName || '房间留言'
})

/** 不可作答门禁的说明：原文已转述，这里只说「本地无从解锁、条件满足后自动放行」 */
const smallGateHint = computed(() => {
  const kind = smallGateNotice.value?.kind
  if (kind === 'chicken-leg')
    return '这是成员给小房间设的赠送门槛，本应用无法代为解锁；条件满足后重新进入即可查看'
  if (kind === 'contribution')
    return '这是成员给小房间设的贡献 / 守护门槛（服务端只用同一个业务码回，分不出是哪一种），本应用无法代为解锁；条件满足后重新进入即可查看'
  return '当前账号未通过该小房间的准入条件，本应用无法代为解锁'
})

/** 小房间暗号输入层（锁定态展示） */
const smallAnswer = ref('')
const smallSubmitting = ref(false)
/** 输入即清错误（见模板 @input）：改一个字的成本应当低于重读一次报错 */
const smallAnswerError = ref('')

/** 提交暗号：只有校验通过才解锁并加载小房间消息，未通过一律停留在锁定层并如实展示失败原因 */
async function submitSmallAnswer() {
  const answer = smallAnswer.value.trim()
  if (smallSubmitting.value || !answer)
    return
  smallSubmitting.value = true
  smallAnswerError.value = ''
  const result = await unlockSmall(answer)
  smallSubmitting.value = false
  // 门禁通过率是这块功能唯一有效的指标，不记录暗号本身
  trackEvent('room:unlock_small', { result: result.ok ? 'ok' : 'fail' })
  if (!result.ok) {
    smallAnswerError.value = result.message || '暗号不正确'
    return
  }
  smallAnswer.value = ''
}

// 换成员 / 换视图即复位输入层：上一位成员的报错不该留到下一位身上
watch([selectedUserId, viewMode], () => {
  smallAnswer.value = ''
  smallAnswerError.value = ''
})

/** 在直播的房间数：列表头部一句话说明 */
const liveCount = ref(0)

watch(rooms, (list) => {
  liveCount.value = list.filter(room => room.live).length
  // 参数会在调用前求值，生产环境的 debugLog 是 no-op —— 用 dev 门控把整段构造成本挡掉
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

/** dev 调试：进入房间后看消息规模；需要完整消息体时显式开 VITE_ROOM_MESSAGE_DUMP=1 */
watch(chatStatus, (status) => {
  if (status !== 'ready' || !import.meta.env.DEV)
    return
  if (import.meta.env.VITE_ROOM_MESSAGE_DUMP === '1')
    debugLog('rooms-page', '进入房间获取的消息列表', JSON.parse(JSON.stringify(messages.value)))
  else
    debugLog('rooms-page', `进入房间消息列表就绪：${messages.value.length} 条`)
})
// ===== 消息流自动滚底 =====
// 切房强制回底（新房子的滚动位置没有意义）；同房新消息且本就贴底才拽回，上翻看历史不强行打断；翻更早历史保持视口。
// atBottom 是「钉底」开关而非纯几何判断：内容增长（懒加载图片/视频撑高）只改 scrollHeight 不改 scrollTop，
// 不能据此判定用户上滚——否则贴底后异步派发的 scroll 事件会拿「已长高」的 scrollHeight 把钉底误判成离开底部，
// 媒体补贴底全被拦住，进房就停在半空。onListScroll 只在 scrollTop 相对上次变小时退钉。
const listRef = ref<HTMLElement | null>(null)
const atBottom = ref(true)
/** 消息窗口裁剪跟贴底状态联动：上翻浏览历史时裁掉头部会把视口拽跳，回底后下次追加再裁 */
watch(atBottom, (value) => {
  messageTrimAllowed.value = value
}, { immediate: true })
/** 上次滚动位置：-1 = 尚未建立基线（切房重置），用于识别用户上滚 */
let lastSeenScrollTop = -1
/** 翻历史中：抑制 length 监听的回底，改由 onLoadMore 显式保持视口 */
let preservingScroll = false
/**
 * keep-alive 停用会把消息子树搬进离线容器：元素一脱离文档，浏览器就丢弃布局、把 scrollTop 归零
 * （实测不派发 scroll 事件），切回来时视口停在最上面，而 atBottom / lastSeenScrollTop 还是切走前的值——
 * 钉底开关与真实视口就此失联：下一次滚动事件会按旧基线把 atBottom 判成「用户上翻」，触顶补页再把
 * 视口按插入增量往上顶，新消息从此只计进「N 条新消息」浮标，贴底即已读那条路也一起断掉。
 * 停用前记下位置与贴底状态，激活后还原；还原期间压住可能派发的假滚动（见 evaluateListScroll）。
 */
let savedScrollTop = 0
let savedAtBottom = true
let restoringScroll = false
/** 在途的平滑回底：帧回调句柄 + 令牌（取消靠令牌，避免旧帧回调写回 scrollTop） */
let smoothRaf = 0
let smoothToken = 0

/** 上翻历史时收到的新消息数：浮标提示用，回底 / 切房清零 */
const newCount = ref(0)

/** 当前房间、当前频道的角标未读：贴底自愈的触发源（贴底时它应为 0） */
const activeUnreadCount = computed(() => {
  const userId = selectedUserId.value
  if (userId === null)
    return 0
  const unread = unreadChannelOf(userId)
  return viewMode.value === 'small' ? unread.small : unread.big
})

/**
 * 贴底自愈（见 composables/use-unread-seen）：检测轮把已经看过的消息又数成未读时补标一次；收尾在途不补——分割线还要截旧水位。
 */
useUnreadSeenGuard({
  unread: activeUnreadCount,
  selectedUserId,
  viewMode,
  atBottom,
  pageVisible,
  hasMessages: computed(() => messages.value.length > 0),
  entryBusy: () => entryMarkDepth > 0,
  markRead: (userId, target) => void markRoomRead(userId, target),
})

/** 待处理的滚动回调：一帧只算一次（滚动事件在触控板/滚轮下可达 100+ Hz） */
let scrollRaf = 0

/**
 * 滚动入口：按帧合并。判定每次要读 scrollTop / scrollHeight / clientHeight 三个布局属性，逐事件同步读等于每帧多次强制 reflow；
 * 合并后取到的仍是本帧最后的滚动位置，判定口径不变。
 */
function onListScroll() {
  if (scrollRaf !== 0)
    return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    evaluateListScroll()
  })
}

/**
 * 丢掉未处理的滚动回调。keep-alive 切走时 Vue 先把子树搬进离线容器再跑 onDeactivated，此时 listRef 已脱离文档，
 * 布局属性全是 0——补算会把 atBottom 强置为 true 并误触发 onLoadMore，所以只取消、不补算。
 */
function flushPendingScroll() {
  if (scrollRaf === 0)
    return
  cancelAnimationFrame(scrollRaf)
  scrollRaf = 0
}

/** 贴底后的状态收尾：置 atBottom、清「N 条新消息」计数、刚回底这一刻补标已读（不触发触顶翻页） */
function markBottomReached() {
  const wasAtBottom = atBottom.value
  atBottom.value = true
  newCount.value = 0
  // 上翻后回到底部即补标（贴底即已读，与 length 监听同口径）；只在刚回底这一刻标，
  // 停在底部时新消息由 length 监听管
  if (!wasAtBottom && pageVisible.value && entryMarkDepth === 0
    && selectedUserId.value !== null && messages.value.length) {
    void markRoomRead(selectedUserId.value, viewMode.value)
  }
}

function evaluateListScroll() {
  const el = listRef.value
  // 离线 DOM（keep-alive 停用中）的布局属性全是 0，按它判定必然出错，直接跳过
  if (!el || !el.isConnected)
    return
  // 还原在途：重新插回文档若补派「scrollTop 归零」的滚动事件，不能拿它退钉底、也不能触顶翻历史
  if (restoringScroll) {
    lastSeenScrollTop = el.scrollTop
    return
  }
  const prevSeen = lastSeenScrollTop
  lastSeenScrollTop = el.scrollTop
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
  // scrollTop 相对上次变小才是用户真的上滚，才允许退出钉底；
  // 仅 scrollHeight 变大（媒体撑高、追加消息）保持钉底，由媒体回调继续补贴底
  if (!nearBottom && prevSeen >= 0 && el.scrollTop < prevSeen - 1) {
    atBottom.value = false
    // 用户自己上翻去找未读，胶囊让位（分割线还在，不重复挡视线）
    unreadJumped.value = true
  }
  else if (nearBottom) {
    markBottomReached()
  }
  // 贴底时即便暂未贴近底端（媒体尚未撑完）也保持计数清零
  if (atBottom.value)
    newCount.value = 0
  // 贴近顶部自动翻更早历史；加载中 / 已到头 / 上一次还在恢复视口时不触发。
  // 加载完视口按插入增量下移（scrollTop>0），用户再上滚才会继续翻，不会连环拉满
  // 平滑回底在途时不翻历史：它的初帧还在顶部，会拉起一次补页把视口拽回旧位置
  if (!preservingScroll && smoothRaf === 0 && el.scrollTop < 60 && !loadingMore.value && !historyExhausted.value)
    void onLoadMore()
}

/** 回底：所有程序化贴底统一走这里，同步 lastSeenScrollTop 供 onListScroll 判定。
 *  smooth 只给用户主动点的两处（新消息浮标 / 双击房间）：跟播贴底、进房定形仍走瞬时，
 *  否则连续追加时动画会互相打断，反而比直接落底更抖。
 */
function scrollToBottom(smooth = false) {
  const el = listRef.value
  if (!el)
    return
  if (smooth && !prefersReducedMotion()) {
    smoothScrollToBottom(el)
    return
  }
  cancelSmoothScroll()
  el.scrollTop = el.scrollHeight
  lastSeenScrollTop = el.scrollTop
  if (smooth)
    markBottomReached()
}

/** 系统开了「减少动态效果」就退回瞬时贴底 */
function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function cancelSmoothScroll() {
  smoothToken += 1
  if (smoothRaf !== 0) {
    cancelAnimationFrame(smoothRaf)
    smoothRaf = 0
  }
}

watch(viewMode, cancelSmoothScroll)

/**
 * 平滑回底（新消息浮标 / 双击房间）。不用原生 `scrollTo({ behavior: 'smooth' })`：
 * 一是动画途中图片加载把内容撑高，原生动画会停在旧目标上（半空）；这里每帧重算目标。
 * 二是原生动画的中间帧 scrollTop 天然递增，无法中途让位给用户上滚；这里比对上一帧写入值，
 * 对不上就是用户自己滚了，立即放弃（滚动事件随后按「上滚」把 atBottom 退掉）。
 */
function smoothScrollToBottom(el: HTMLElement) {
  cancelSmoothScroll()
  const token = smoothToken
  let from = el.scrollTop
  const distance = el.scrollHeight - el.clientHeight - from
  if (distance < 2) {
    el.scrollTop = el.scrollHeight
    lastSeenScrollTop = el.scrollTop
    markBottomReached()
    return
  }
  // 距离越远给的时间越长，但封顶：再长就显拖沓（5000px 的深翻也只要 520ms）
  const duration = Math.min(520, 200 + distance * 0.15)
  const start = performance.now()
  let expected = from
  const step = (now: number) => {
    smoothRaf = 0
    if (token !== smoothToken || !el.isConnected)
      return
    const target = el.scrollHeight - el.clientHeight
    // 已经到达底部（用户手动拖到底或内容缩回当前位置以内）：直接收尾
    if (el.scrollTop >= target - 2) {
      el.scrollTop = el.scrollHeight
      expected = el.scrollTop
      lastSeenScrollTop = el.scrollTop
      markBottomReached()
      return
    }
    // 用户中途自己上滚（scrollTop 比上一帧写入的小）：让位，后续判定全交给 onListScroll
    const drift = el.scrollTop - expected
    if (drift < -2)
      return
    const progress = Math.max(0, Math.min(1, (now - start) / duration))
    if (progress >= 1) {
      el.scrollTop = el.scrollHeight
      expected = el.scrollTop
      lastSeenScrollTop = el.scrollTop
      // 末帧可能不足 1px 变动而不触发 scroll 事件，这里补一次收尾（不走 evaluateListScroll，避免短列表误触顶翻页）
      markBottomReached()
      return
    }
    // easeInOutCubic：起步与落底都慢，深翻时不会一帧刷过半个列表
    const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2
    // scrollTop 比上一帧写入的大：滚动锚定（target 同步增长）或用户主动下滚。
    // 反推起点使当前帧恰落在 el.scrollTop：锚定时等价于起点平移 drift，用户下滚时顺滑接续、不往回拉
    if (drift > 2) {
      if (eased < 0.99)
        from = (el.scrollTop - target * eased) / (1 - eased)
      else
        from += drift
    }
    el.scrollTop = Math.max(el.scrollTop, from + (target - from) * eased)
    expected = el.scrollTop
    smoothRaf = requestAnimationFrame(step)
  }
  smoothRaf = requestAnimationFrame(step)
}

/** 分割线在视口内时浮标让位；交点状态只由 observer 写，元素卸载用 DOM ref 兜底，避免残留 true 压住新锚点 */
const unreadAnchorIntersecting = ref(false)
useIntersectionObserver(
  unreadAnchorEl,
  ([entry]) => { unreadAnchorIntersecting.value = entry?.isIntersecting === true },
  // 上下各留 24px：线只贴边露出一点时仍保留跳转入口
  { root: listRef, rootMargin: '-24px 0px' },
)
const unreadAnchorVisible = computed(() => unreadAnchorEl.value !== null && unreadAnchorIntersecting.value)

/** 跳转后分割线距视口顶的比例：上方留一点旧消息作上下文，其余空间都给新消息 */
const UNREAD_ANCHOR_TOP_RATIO = 0.25

/** 跳到未读分割线：只滚消息容器，把线落在视口上部，胶囊随即让位（分割线留着做视觉标记） */
function jumpToUnread() {
  cancelSmoothScroll()
  unreadJumped.value = true
  const el = listRef.value
  const anchor = unreadAnchorEl.value
  if (!el || !anchor)
    return
  const anchorTop = el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top
  el.scrollTo({
    top: Math.max(0, anchorTop - el.clientHeight * UNREAD_ANCHOR_TOP_RATIO),
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
  })
}

/** 左列条目：进房、双击回底、右键标已读都没有文字入口，靠 hover 说明 */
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

/**
 * 双击左列房间条目：若正是当前房间，消息流立即钉回底部
 * （其他房间双击时单击已先选中、进房流程本身会回底，无需额外处理）。
 */
function onRoomWrapDblClick(room: PocketRoom, event: MouseEvent) {
  // 临时房间的关闭钮不参与：双击关闭钮误触回底没有意义
  if ((event.target as HTMLElement).closest('.room-temp-close'))
    return
  if (room.userId === selectedUserId.value)
    scrollToBottom(true)
}

/**
 * 进入大房间视图的收尾（点左列条目、点大房间页签共用）：进房即清该成员**大房间**的未读（Tab 级计数移交房间页），
 * 小房间未读保留、留给它自己的页签入口。首屏加载失败不清——用户没看到消息，角标留到重进或重试。
 * 首屏空页分两种：房间确已关闭（room/info 无留言板）或「全部消息」档也空，才当真没有内容；「只看房主」档的空页
 * 可能只是房主没发过言，粉丝发言在「全部消息」里，不能凭它清零。
 * 进房前有未读时加载完成强制回底，避免「角标没了但新消息还在上面」；未读为 0 时交给消息流自身的贴底逻辑。
 * unreadCount 传条数：锚点要用它，而 markRoomRead 会乐观清零，之后只剩 0。
 */
async function settleBigRoomEnter(userId: number, unreadCount: number) {
  // 选房 / 切页签期间已切到其他房间或小房间：直接退出，不误清当前房间的锚点或未读
  if (selectedUserId.value !== userId || viewMode.value !== 'room')
    return
  // 加载失败：未读保留，留到下次进房成功再清
  if (chatStatus.value !== 'ready') {
    unreadAnchor.value = null
    return
  }
  const hasContent = messages.value.length > 0
  // 空页且确实没有可读内容：不画未读分割线（列表里无处可落），但角标要清
  const emptyRoom = !hasContent && (roomClosed.value || messageScope.value === 'all')
  if (!hasContent && !emptyRoom) {
    unreadAnchor.value = null
    return
  }
  await markRoomReadCapturing(userId, 'room', hasContent ? unreadCount : 0)
  if (unreadCount <= 0 || !hasContent)
    return
  // 收尾期间已切房：不能把新房间的列表拽到底部
  if (selectedUserId.value !== userId)
    return
  await nextTick()
  scrollToBottom()
}

/** 点进房间（左列条目 / 深链命中已关注成员）：选中 → 清大房间未读（有未读则回底） */
async function enterRoom(userId: number, from: 'list' | 'query' = 'list') {
  trackRoomEnter(userId, from)
  // 未读数在 markRoomRead 乐观清零前取，否则永远是 0
  const hadUnread = unreadChannelOf(userId).big
  // 换房先撤掉上一间的分割线：消息清空与水位重取之间有间隙，别让旧锚点落回新列表
  unreadAnchor.value = null
  unreadJumped.value = false
  // 收尾在途时压住贴底监听，锚点要截在第一趟清零之前
  beginEntryMark()
  try {
    await selectRoom(userId)
    await settleBigRoomEnter(userId, hadUnread)
  }
  finally {
    endEntryMark()
  }
}

/**
 * 临时房间的边界就是这条路由 query：成员详情卡底栏入口 push `/rooms?member=<userId>`，query 一旦消失
 * （Dock 切回房间页、走别的入口）即撤掉临时条目——离开页面就不再保留。成员不在关注名单里也照样打开，
 * 这正是「临时」的用途（不写关注名单、不落盘）；若该成员已在关注列表中（如托盘点击未读房间），走 enterRoom 保留分割线与收尾保护。
 */
watch(() => route.query.member, async (value) => {
  const userId = Number(Array.isArray(value) ? value[0] : value)
  if (!Number.isFinite(userId) || userId <= 0) {
    closeTemporaryRoom()
    return
  }
  if (rooms.value.some(room => room.userId === userId)) {
    closeTemporaryRoom()
    await enterRoom(userId, 'query')
    // 已关注成员进房后清掉 query：避免残留 ?member 挡住后续页内回显补标（临时房间保留 query 维系其生命周期）
    if (route.path === '/rooms' && route.query.member === value)
      void router.replace({ path: '/rooms' })
    return
  }
  const result = await openTemporaryRoom(userId)
  if (result.ok) {
    // 深链进房与左列共用每日去重
    trackRoomEnter(userId, 'query')
    return
  }
  // 游客不支持房间深链：不弹登录提示，顺手清掉无意义的 query，回到游客页
  if (!loggedIn.value) {
    if (route.path === '/rooms' && route.query.member === value)
      void router.replace({ path: '/rooms' })
    return
  }
  // 失败单独记，不占每日去重额度
  trackEvent('rooms:enter', { from: 'query', result: 'fail' })
  ElMessage.warning(result.message || '未能打开该成员的大房间')
}, { immediate: true })

/** 左列关掉临时房间：一并清掉 query。否则 URL 还留着这个成员，下次点同一个入口不触发 watch */
function closeTempRoom() {
  closeTemporaryRoom()
  if (route.query.member)
    void router.replace({ path: '/rooms' })
}

watch(selectedUserId, () => {
  fanpaiOpen.value = false
  atBottom.value = true
  newCount.value = 0
  // 在途的平滑回底作废：否则它会把新房间的列表按旧目标拽下去
  cancelSmoothScroll()
  // 重置滚动基线：切房清空旧内容时浏览器钳制 scrollTop，会触发一次「向上」的
  // scroll 事件 —— 不是用户上滚，不能据此退钉
  lastSeenScrollTop = -1
  // 折叠 / 到达高亮都是「这一屏」的状态，换房即复位
  resetCardState()
})

// 监听数组引用而不是 length：消息窗口饱和后会一直钉在 MESSAGE_WINDOW_SIZE 条，append 时 800 → 800 会被 Vue 判为「没变」
// 整段跳过——贴底不再滚、长文不再折叠、未读不再标已读。messages 是 shallowRef，增删都是整数组替换，引用变化即内容变化。
watch(messages, async (list, prev) => {
  const len = list.length
  const oldLen = prev?.length
  // 增量测长文：仅测量尚未量过的新消息（避免每来 1 条消息对全部 800 个节点做强制布局回流）
  void nextTick(() => measureLongText(false))
  // 翻更早历史：视口由 onLoadMore 保持，prepend 不计入新消息
  if (preservingScroll)
    return
  if (!atBottom.value) {
    // 上翻浏览历史时来了新消息：只计数，不打断
    if (oldLen !== undefined && len > oldLen)
      newCount.value += len - oldLen
    return
  }
  newCount.value = 0
  // 贴底浏览即已读：主进程清当前视图频道未读并对齐基线，广播后角标同步消失；上翻不标记。
  // 收尾在途时让位（见 entryMarkDepth）；不可见（窗口隐藏或 KeepAlive 停用）时不标，回到可见后由 pageVisible 补标
  if (pageVisible.value && entryMarkDepth === 0 && selectedUserId.value !== null && messages.value.length)
    void markRoomRead(selectedUserId.value, viewMode.value)
  await nextTick()
  scrollToBottom()
})

/**
 * 回显 / 切回补标：不可见期间攒有未读时，截旧水位画「以下是 N 条新消息」分割线再清零（新消息由 onActivated 的
 * pollRoomMessages 补齐后分割线自动落位）；无未读时仅常规补标。带 member 深链且指向其他房间时让位给 enterRoom。
 */
watch(pageVisible, async (visible) => {
  if (!visible)
    return
  const rawQueryMember = route.query.member
  const queryMember = Number(Array.isArray(rawQueryMember) ? rawQueryMember[0] : rawQueryMember)
  if (Number.isFinite(queryMember) && queryMember > 0 && queryMember !== selectedUserId.value)
    return
  const userId = selectedUserId.value
  if (entryMarkDepth > 0 || userId === null || !messages.value.length || !atBottom.value)
    return
  const target = viewMode.value
  const hadUnread = activeUnreadCount.value
  if (hadUnread <= 0) {
    void markRoomRead(userId, target)
    return
  }
  beginEntryMark()
  try {
    await markRoomReadCapturing(userId, target, hadUnread)
  }
  finally {
    endEntryMark()
  }
})

/**
 * 媒体加载后重新贴底：图片/视频在 length 监听滚底时高度还是 0（lazy / preload=metadata），加载完成内容变高会把底部
 * 「拽」下去，同时 onListScroll 把 atBottom 置 false，之后再也不自动回底。所以媒体加载完成（成功或失败，占位高度
 * 都可能变）且仍贴底时补一次；用户已上翻（atBottom=false）则不打扰。
 */
function onMediaLoad() {
  if (preservingScroll || !atBottom.value)
    return
  scrollToBottom()
}

async function onLoadMore() {
  const el = listRef.value
  if (!el) {
    await loadMoreHistory()
    return
  }
  const prevHeight = el.scrollHeight
  const prevTop = el.scrollTop
  preservingScroll = true
  try {
    await loadMoreHistory()
  }
  finally {
    preservingScroll = false
  }
  await nextTick()
  // 加载期间用户点了浮标回底 / 平滑回底在途：不能再按「头部插入」把视口拽回旧位置，
  // 否则动画会把它判成用户上滚而中止，回底半途而废
  if (smoothRaf === 0) {
    if (atBottom.value) {
      scrollToBottom()
    }
    else {
      // 头部插入了 prevHeight → scrollHeight 的增量，视口按同样增量下移，肉眼位置不变
      el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
      lastSeenScrollTop = el.scrollTop
    }
  }
  // 本次上翻才发现到头才提示（此后 onListScroll 不再触发，天然只出一次）
  if (historyExhausted.value)
    ElMessage.info('没有更早的消息了')
}

/**
 * 未读补页的一页：与 onLoadMore 只差视口策略——贴底时保持贴底（与进房回底并行时视口换算会把人拽回旧位置），
 * 上翻中按插入增量保持视口；不弹到头提示。
 */
async function fillLoadPage() {
  const el = listRef.value
  if (!el) {
    await loadMoreHistory()
    return
  }
  const stickBottom = atBottom.value
  const prevHeight = el.scrollHeight
  const prevTop = el.scrollTop
  preservingScroll = true
  try {
    await loadMoreHistory()
  }
  finally {
    preservingScroll = false
  }
  await nextTick()
  if (stickBottom && atBottom.value) {
    scrollToBottom()
    return
  }
  if (smoothRaf !== 0)
    return
  el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
  lastSeenScrollTop = el.scrollTop
}

/**
 * 未读补页（触顶兜底）：`unreadIndex === 0` 说明水位那条沉在已加载窗口外（未读 ≥ 一页）。循环补拉更早历史把它补进窗口，
 * 分割线落到真实边界、条数一并精确；补满上限仍在窗口外则标记 `beyond`、文案降级（继续上翻补进后恢复）。
 * 锚点对象身份即令牌：换房 / 重进换了锚点即作废在途补页。
 */
const UNREAD_FILL_MAX_PAGES = 4
let fillRunningFor: typeof unreadAnchor.value = null

async function fillUnreadWindow() {
  const anchor = unreadAnchor.value
  if (!anchor || fillRunningFor === anchor)
    return
  fillRunningFor = anchor
  try {
    for (let page = 0; page < UNREAD_FILL_MAX_PAGES; page++) {
      if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
        return
      const before = messages.value.length
      await fillLoadPage()
      if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
        return
      // 到头：全部历史已在窗口里，「以下是 N 条」就是真实条数，不降级
      if (historyExhausted.value)
        return
      // 无进展（加载失败 / 别的加载在途）：不误判不空转，保持原文案
      if (messages.value.length === before)
        return
    }
    // 补满上限，水位仍在窗口外：真实起点在更早，文案降级
    if (unreadAnchor.value === anchor && unreadIndex.value === 0)
      unreadAnchor.value = { ...anchor, beyond: true }
  }
  finally {
    if (fillRunningFor === anchor)
      fillRunningFor = null
  }
}

// 分割线钉到窗口顶（unreadIndex 归 0）即补页；空列表先停在 -1，首屏到达后自然触发
watch(unreadIndex, (index) => {
  if (index === 0)
    void fillUnreadWindow()
})

/** 头像 URL：口袋扩展给的是相对/完整路径混杂，统一过 sourceUrl */
/** 是否当前房间的房主本人：`isMember` 只表示「发言者是成员（roleId>1）」，「全部消息」档下串门成员也满足，标成「房主」是错的，这里按 userId 与房间成员比对区分 */
function isRoomOwner(message: PocketRoomMessageView): boolean {
  return selectedUserId.value !== null && message.userId === String(selectedUserId.value)
}

/**
 * 引用块配色：按被回复消息的发送者身份（房主 / 串门成员 / 粉丝）或礼物类型着色。
 * replyInfo 不携带角色，只能用 replyMessageId 回查当前窗口里的原消息；两端 ID 都收，
 * 发送侧写的是 msgIdClient，历史回包可能只给 msgIdServer。查不到时由色调函数保守判为粉丝。
 */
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

// ===== 长文折叠：成员小作文超过 10 行先收起来 =====
/** 折叠行数：注入 CSS 变量 --collapse-lines，由 .msg-text.is-clamped 按行高换算成 max-height */
const COLLAPSE_LINES = 10

/** 判定为超长的消息 id。只登记不撤销：展开态没有高度截断，再量一次会「量不到溢出」把刚点开的「收起」按钮判没；登记表每轮整体重建，顺带清掉已不在列表的旧 id */
const longTextIds = ref<Set<string>>(new Set())
/** 已展开全文的消息 id：只在内存，切房即复位（换个人没必要继承上一位的阅读状态） */
const expandedTextIds = ref<Set<string>>(new Set())

/** 该条正文是否处于收起态（超长且未展开） */
function isLongTextClamped(id: string): boolean {
  return longTextIds.value.has(id) && !expandedTextIds.value.has(id)
}

function toggleLongText(id: string) {
  const next = new Set(expandedTextIds.value)
  if (next.has(id))
    next.delete(id)
  else
    next.add(id)
  expandedTextIds.value = next
}

/** 已在当前列宽下量过高度的正文消息 id（非响应式）：新消息到达时跳过已测节点，只在窗口缩放时清空重测 */
const measuredTextIds = new Set<string>()

function isPlainTextBubble(message: PocketRoomMessageView): boolean {
  return message.kind !== 'system'
    && message.kind !== 'live'
    && !(message.kind === 'flip' && message.quote)
    && !message.imageUrl
    && !message.audioUrl
    && !message.videoUrl
}

/**
 * 测量正文高度，超出折叠行数的登记为超长。收起态用 max-height 截断，scrollHeight 仍是完整内容高度——
 * 反复量结果稳定，不会「量一次收起来、再量就不是超长」地来回抖。
 * - forceAll = false（日常消息增删）：只测尚未量过的新节点，单条新消息仅 1 次 DOM 布局读取；
 * - forceAll = true（窗口缩放改变列宽）：清空已测表并全量重测。
 */
function measureLongText(forceAll = false) {
  const root = listRef.value
  if (!root)
    return

  if (forceAll) {
    measuredTextIds.clear()
    const next = new Set<string>()
    root.querySelectorAll<HTMLElement>('.msg-text').forEach((el) => {
      const id = el.dataset.msgId
      if (!id)
        return
      measuredTextIds.add(id)
      if (longTextIds.value.has(id) || el.scrollHeight > el.clientHeight + 1)
        next.add(id)
    })
    if (next.size !== longTextIds.value.size || [...next].some(id => !longTextIds.value.has(id)))
      longTextIds.value = next
    return
  }

  const unmeasured: string[] = []
  for (const message of messages.value) {
    if (isPlainTextBubble(message) && !measuredTextIds.has(message.id))
      unmeasured.push(message.id)
  }
  if (!unmeasured.length)
    return

  const newlyLong: string[] = []
  if (unmeasured.length <= 16 && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    for (const id of unmeasured) {
      const el = root.querySelector<HTMLElement>(`.msg-text[data-msg-id="${CSS.escape(id)}"]`)
      if (!el)
        continue
      measuredTextIds.add(id)
      if (!longTextIds.value.has(id) && el.scrollHeight > el.clientHeight + 1)
        newlyLong.push(id)
    }
  }
  else {
    root.querySelectorAll<HTMLElement>('.msg-text').forEach((el) => {
      const id = el.dataset.msgId
      if (!id || measuredTextIds.has(id))
        return
      measuredTextIds.add(id)
      if (!longTextIds.value.has(id) && el.scrollHeight > el.clientHeight + 1)
        newlyLong.push(id)
    })
  }

  // 窗口长期裁剪后按需回收已不在列表里的旧 id，避免 Set 无界增长
  let nextLong: Set<string> | null = null
  if (newlyLong.length) {
    nextLong = new Set(longTextIds.value)
    for (const id of newlyLong)
      nextLong.add(id)
  }
  if (measuredTextIds.size > messages.value.length + 200) {
    const alive = new Set(messages.value.map(item => item.id))
    for (const id of measuredTextIds) {
      if (!alive.has(id))
        measuredTextIds.delete(id)
    }
    const base = nextLong ?? longTextIds.value
    for (const id of base) {
      if (!alive.has(id)) {
        nextLong ??= new Set(longTextIds.value)
        nextLong.delete(id)
      }
    }
  }
  if (nextLong)
    longTextIds.value = nextLong
}

// 列宽变化会改变折行数，只有窗口缩放会把列宽改掉（右栏固定宽、聊天区自适应）；内容变化的触发点收在 messages 的
// 监听里（与贴底逻辑同一条），两个入口覆盖全部「需要重量」的时机
const measureLongTextDebounced = useDebounceFn(() => measureLongText(true), 150)
useEventListener(window, 'resize', measureLongTextDebounced)

// 字号变了等于列宽变了：折行数跟着变，已有的高度测量全部作废，必须全量重测，
// 否则长文折叠按旧字号的高度判，会出现「明明超长却不折叠」。
// 同时高度变了，原本贴底的列表会飘到半空，按 atBottom 补一次贴底（同 scrollToBottom 的语义）
watch(messageFontSize, () => {
  measuredTextIds.clear()
  void nextTick(() => {
    measureLongText(true)
    if (atBottom.value)
      scrollToBottom()
  })
})
void ensureMessageFontSize()

/** 当前档位的中文名：按钮上直接显示，不用点开才知道现在是哪一档 */
const messageFontLabel = computed(
  () => MESSAGE_FONT_TIERS.find(tier => tier.value === messageFontSize.value)?.label ?? '标准',
)

/** 就地切档：与设置页共用同一个 store，写盘失败会回滚（埋点也在 store 里） */
function pickMessageFont(value: MessageFontSize) {
  void setMessageFontSize(value)
}

// ===== 新消息到达高亮（只贴底时）=====
/** 时长同时注入 CSS 变量：动画与类移除同一节拍，不会闪到一半被掐 */
const ARRIVE_FLASH_MS = 1200
/** 待高亮的消息 id */
const arrivingIds = ref<Set<string>>(new Set())
let arrivingTimer: ReturnType<typeof setTimeout> | undefined

function flashArrivals(ids: string[]) {
  const next = new Set(arrivingIds.value)
  for (const id of ids)
    next.add(id)
  arrivingIds.value = next
  if (arrivingTimer)
    clearTimeout(arrivingTimer)
  arrivingTimer = setTimeout(() => {
    arrivingIds.value = new Set()
    arrivingTimer = undefined
  }, ARRIVE_FLASH_MS)
}

/**
 * 上一条消息 id：新到判定见 utils/room-arrivals。换消息范围是整批替换，
 * 旧尾条仍在新列表里（房主发言在前、粉丝发言在后），必须靠 chatEpoch 排除，否则整屏闪绿。
 */
let tailMessageId: string | null = null
/** 上一轮看到的换批代号：不等 = 这次 messages 变化是整批替换 */
let seenChatEpoch = chatEpoch.value

watch(messages, (list) => {
  const prevTail = tailMessageId
  const replaced = chatEpoch.value !== seenChatEpoch
  seenChatEpoch = chatEpoch.value
  tailMessageId = list.length ? list[list.length - 1].id : null
  const arrivals = arrivalIdsAfter(prevTail, list, { replaced, atBottom: atBottom.value })
  if (arrivals.length)
    flashArrivals(arrivals)
}, { flush: 'post' })

// ===== 发言输入条（确认连接后在消息区底部常驻）=====
/** 按房间频道暂存的输入草稿（`${userId}:${viewMode}` → 文本）：切房或切大小房间不串房，登出清空 */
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
  // 换号 / 登出后草稿和翻牌弹层都属于上一个身份，不能留给新账号
  roomDrafts.value = {}
  fanpaiOpen.value = false
})

/** 输入条挂载条件：切房期间不随加载态卸载，避免底部跳动 */
const composerMounted = computed(() =>
  loggedIn.value
  && !!selectedRoom.value
  && !smallLocked.value
  && !roomClosed.value,
)

/** 输入条可交互条件：挂载 + 消息就绪 */
const composerVisible = computed(() =>
  composerMounted.value
  && chatStatus.value === 'ready',
)

/**
 * 发言阻断原因（房间级不可发言的唯一判定口）：unfollowed = 该成员不在口袋账号关注里（只有本地名单或临时房间），
 * 服务端不接受发言；muted = 房主开了房间级禁言（room/info 的 userFunction.sendText === false）；null = 可发言，其余只看连接与冷却。
 */
const speakBlock = computed<'unfollowed' | 'muted' | null>(() => {
  if (!composerVisible.value)
    return null
  // 口袋关注拉取失败时所有房间的来源都退化成 local，此时无从判断真实关注关系，
  // 不拦（否则整页误禁言），交给服务端拒
  if (!pocketFollowError.value && !isPocketFollowed(selectedRoom.value?.followSource))
    return 'unfollowed'
  return canSpeak.value ? null : 'muted'
})

const composerMuted = computed(() => speakBlock.value === 'muted')

/** 阻断提示节流：反复点输入框时只每 3s 提示一次，不堆一屏 toast */
let speakBlockToastAt = 0

/** 输入条可交互（不含连接状态）：阻断态直接不可交互；未连接时点发送钮给出状态提示 */
const composerUsable = computed(() =>
  composerVisible.value
  && !speakBlock.value
  && !sendBusy.value
  && sendCooldownLeft.value === 0,
)

/** 可发送：连接就绪 + 不在发送中 / 冷却中（主进程同口径限流是最终防线） */
const canSend = computed(() =>
  composerUsable.value
  && qchatStatus.value === 'connected',
)

/** 连接耗时提示：连接超过 8 秒仍未就绪时换文案，提示可以重试，避免用户以为卡死 */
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

/** 实时连接状态栏：连接中 / 重连中 / 已断开时给出说明与「重试连接」入口 */
const showQChatNotice = computed(() =>
  composerVisible.value
  && qchatStatus.value !== 'connected'
  && !speakBlock.value,
)

const qchatNoticeText = computed(() => {
  if (qchatStatus.value === 'connecting')
    return qchatConnectingSlow.value ? '连接较慢，仍在尝试，可点击重试' : '正在连接房间…'
  if (qchatStatus.value === 'reconnecting')
    return qchatHint.value ? `连接断开，正在重连（${qchatHint.value}）…` : '连接断开，正在重连…'
  return qchatHint.value || '房间连接已断开，暂时无法发言'
})

const qchatRetryChannelKey = ref('')
const qchatRetryBusy = computed(() =>
  qchatRetryChannelKey.value !== '' && qchatRetryChannelKey.value === currentChannelId.value,
)
async function onRetryQChat() {
  const key = currentChannelId.value
  if (!key || qchatRetryBusy.value)
    return
  qchatRetryChannelKey.value = key
  // 重试时连接态可能仍停在 connecting，watcher 不会触发，这里手动复位慢连接提示与计时
  resetQChatSlowTimer()
  try {
    await retryQChatConnection()
  }
  finally {
    if (qchatRetryChannelKey.value === key)
      qchatRetryChannelKey.value = ''
  }
}

/** 占位文案即状态：未就绪时只提示连接 / 重连，不给点击引导 */
const composerPlaceholder = computed(() => {
  if (!composerVisible.value)
    return ''
  // 阻断原因优先于连接状态：连接了也发不出去，别让文案引导用户等连接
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

/** 发送钮文案：发送中 / 冷却倒数 / 发送 */
const sendButtonLabel = computed(() => {
  if (sendBusy.value)
    return '发送中'
  if (sendCooldownLeft.value > 0)
    return `${Math.ceil(sendCooldownLeft.value / 1000)}s`
  return '发送'
})

const composerEl = ref<InstanceType<typeof RoomComposer> | null>(null)
/** 量高度用：输入条已抽成组件，取它的根元素（.chat-composer） */
const composerRef = computed(() => (composerEl.value?.$el as HTMLElement | undefined) ?? null)
const composerHeight = ref(0)

// ===== 房间送礼 =====
/**
 * 入口只看 room/info 明确的 sendGift === true（canSendGift）；面板打开期间权限、账号、
 * 当前频道或房间可用性任一变化都立即关闭，旧房间的礼物选择不能带到新房间。
 */
const giftPanel = ref<InstanceType<typeof LiveGiftPanel>>()
const giftOpen = ref(false)
const giftAccount = computed(() => pocketAccountKey(pocketAuthState.value))
/** 面板贴在输入条上方：输入条在文档流里而非浮层，用实测高度换算成底边避让量 */
const roomGiftLayerStyle = computed(() => ({ '--dm-compose-clearance': `${composerHeight.value}px` }))
watch([giftAccount, currentChannelId], () => {
  giftOpen.value = false
}, { flush: 'sync' })
// 权限收回或输入条隐藏时，发送中 / 结果页保留面板让用户看到结果；与直播侧 hasOrder 口径一致。
watch([canSendGift, composerVisible], () => {
  if ((!canSendGift.value || !composerVisible.value) && !giftPanel.value?.hasOrder)
    giftOpen.value = false
}, { flush: 'sync' })

function toggleGiftPanel() {
  if (giftPanel.value?.sending)
    return
  if (!loggedIn.value || !composerVisible.value || !canSendGift.value || !currentChannelId.value)
    return
  giftOpen.value = !giftOpen.value
}

useEventListener(window, 'pointerdown', (event: PointerEvent) => {
  if (!giftOpen.value || giftPanel.value?.sending || !(event.target instanceof Element))
    return
  // 面板与礼物入口自己处理；其余任意位置（含输入框）点击都收起，发送中除外
  if (event.target.closest('.gift-panel, .room-gift-toggle'))
    return
  giftOpen.value = false
})

/** 发送钮 hover：说明倒数与禁用原因，这些状态不写在按钮文字里 */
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

/** 阻断态点输入框 / 敲 Enter：只解释原因，不发请求 */
function noticeSpeakBlock(): void {
  const block = speakBlock.value
  if (!block || Date.now() - speakBlockToastAt < 3000)
    return
  speakBlockToastAt = Date.now()
  // 被墙的用户到不了 room:send；与 toast 共用节流，一次被拦下的意图算一条
  trackEvent('room:send_blocked', { reason: block })
  ElMessage.info(block === 'unfollowed'
    ? '该成员未在口袋账号关注，关注后才能发言'
    : '房主已开启全员禁言，暂时不能发言')
}

function onComposerClick(): void {
  if (speakBlock.value)
    noticeSpeakBlock()
}

/** Enter 发送；组词中的 Enter 是拼音选字，不是确认 */
function onDraftEnter(event: KeyboardEvent) {
  if (event.isComposing)
    return
  void onSendClick('enter')
}

async function onSendClick(via: 'enter' | 'button') {
  if (!composerUsable.value) {
    // 被墙时 Enter 也能敲：之前静默丢弃，现在同样提示
    if (speakBlock.value)
      noticeSpeakBlock()
    return
  }
  if (!canSend.value) {
    // 连接随进房建立：只在尚未就绪时解释一句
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
  // 回复态必须在发送前取材：发送成功会清空 replyTarget，await 之后再读永远是 no，
  // 回复成功会被记成「没在回复」，报表里就只剩失败样本带 hasReply=yes
  const hasReply = replyTarget.value ? 'yes' : 'no'
  const result = await sendMessage(text)
  trackEvent('room:send', {
    result: result.ok ? 'ok' : 'fail',
    via,
    hasReply,
  })
  if (result.ok) {
    // 按发送前截下的频道键清理草稿，避免发送在途切房时误清目标房间的草稿
    if (sendKey)
      delete roomDrafts.value[sendKey]
    return
  }
  if (result.message)
    ElMessage.error(result.message)
}

/** 删除自己消息：破坏性操作二次确认，成功后本地摘除（主进程已删） */
async function confirmDeleteOwn(message: PocketRoomMessageView) {
  if (!await confirmDanger('删除后所有人都看不到这条消息，确定删除吗？', '删除消息', { confirmButtonText: '删除' }))
    return
  const result = await deleteOwnMessage(message)
  if (result.ok)
    ElMessage.success('消息已删除')
  else
    ElMessage.error(result.message || '删除失败')
}

// 输入条高度联动「新消息浮标」：浮标贴在输入条上方，不挡住发送钮。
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

// ===== 复制（hover 按钮 + 右键菜单）=====
/** 右键菜单的目标：消息（回复 / 复制 / 删除）或左列房间条目（置顶 / 标已读） */
type RoomMenuTarget
  = | { kind: 'message', message: PocketRoomMessageView }
    | { kind: 'room', room: PocketRoom }

/**
 * 右键菜单的唯一状态：光标位置 + 目标。两类菜单共用一个 ref，「同时只开一个」由赋值天然成立，不靠两套 close 互相调用维持。
 */
const menu = ref<{ x: number, y: number, target: RoomMenuTarget } | null>(null)

/** 复制项的文案与图标：清单本身（有哪些可复制）在归一层，这里只贴 UILabel */
const COPY_ITEMS: Record<PocketRoomCopyKey, { label: string, icon: Component }> = {
  text: { label: '复制文字', icon: DocumentCopy },
  image: { label: '复制图片链接', icon: Picture },
  audio: { label: '复制语音链接', icon: Microphone },
  video: { label: '复制视频链接', icon: VideoCamera },
}

/** 右键菜单项：danger 只影响配色（删除是破坏性操作，与普通动作分开） */
interface RoomMenuItem {
  key: string
  label: string
  icon: Component
  danger?: boolean
}

function copyMenuItems(message: PocketRoomMessageView): RoomMenuItem[] {
  return pocketRoomCopyTargets(message).map(item => ({ key: item.key, ...COPY_ITEMS[item.key] }))
}

/**
 * 消息菜单全量项：回复 → 复制 → 删除。回复 / 删除的 eligibility 在归一层（canReplyMessage / canDeleteMessage）：
 * 文本 / 回复 / 礼物类消息都可回复（不限归属），自己发的才可删（服务端也只允许删自己的）。
 */
function messageMenuItems(message: PocketRoomMessageView): RoomMenuItem[] {
  const items: RoomMenuItem[] = []
  if (canReplyMessage(message))
    items.push({ key: 'reply', label: '回复', icon: ChatDotRound })
  items.push(...copyMenuItems(message))
  if (canDeleteMessage(message))
    items.push({ key: 'delete', label: '删除', icon: Delete, danger: true })
  return items
}

/** 当前该展示哪一组项：两类目标各自成组，模板只读这一处 */
const menuItems = computed<RoomMenuItem[]>(() => {
  const current = menu.value
  if (!current)
    return []
  return current.target.kind === 'message'
    ? messageMenuItems(current.target.message)
    : roomMenuItems(current.target.room)
})

/** hover 复制按钮的文案；空串 = 这条没有可复制内容，按钮不渲染（如系统通知、投票） */
/**
 * 每行的复制提示文案：模板里要读 3 次（v-if / title / aria-label），
 * 而 pocketRoomCopyTargets 每次都会新建一个数组，逐次调用在 800 行列表上就是 2400 次分配。
 * 消息对象归一化后不再修改（删除 / 合并都是整数组替换），所以按对象身份做 WeakMap 缓存恒不过期，
 * 也不需要失效逻辑（对象被换掉即自动回收）。
 */
const copyHintCache = new WeakMap<PocketRoomMessageView, string>()
function copyHint(message: PocketRoomMessageView): string {
  const cached = copyHintCache.get(message)
  if (cached !== undefined)
    return cached
  const first = pocketRoomCopyTargets(message)[0]
  const label = first ? COPY_ITEMS[first.key].label : ''
  copyHintCache.set(message, label)
  return label
}

/** 复制并如实反馈：剪贴板被拒时静默会让人以为按钮坏了 */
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

/** hover 按钮：复制该条的首选内容（有正文复制正文，媒体消息退化为直链） */
function copyPrimary(message: PocketRoomMessageView) {
  const first = pocketRoomCopyTargets(message)[0]
  if (first)
    void runCopy(first.key, message)
}

/**
 * 打开菜单（唯一入口）：消息没有可回复 / 可复制 / 可删除的动作时不弹（系统通知、投票等）；房间条目恒可弹——置顶是常规操作。
 */
function openMenu(event: MouseEvent, target: RoomMenuTarget) {
  if (target.kind === 'message') {
    const message = target.message
    if (!canReplyMessage(message) && !canDeleteMessage(message) && !pocketRoomCopyTargets(message).length)
      return
  }
  menu.value = { x: event.clientX, y: event.clientY, target }
}

function closeMenu() {
  menu.value = null
}

/** 动作分发：先关菜单再执行，动作里再触发右键时不会新旧状态叠加 */
function onMenuPick(key: string) {
  const current = menu.value
  menu.value = null
  if (!current)
    return
  const { target } = current
  if (target.kind === 'room') {
    if (key === 'pin' || key === 'unpin') {
      onToggleRoomPin(target.room.userId, 'menu')
      return
    }
    if (!loggedIn.value)
      return
    void markRoomRead(target.room.userId, key === 'read-small' ? 'small' : 'room')
    return
  }
  if (key === 'reply') {
    startReply(target.message)
    void nextTick(() => composerEl.value?.focus())
    return
  }
  if (key === 'delete') {
    void confirmDeleteOwn(target.message)
    return
  }
  void runCopy(key as PocketRoomCopyKey, target.message)
}

/** 消息右键：模板已 .prevent，这里只走一次入口 */
function openMessageMenu(event: MouseEvent, message: PocketRoomMessageView) {
  openMenu(event, { kind: 'message', message })
}

// ===== 左列房间条目的右键菜单 =====
// 两件事：置顶 / 取消置顶（展示顺序），以及未读的手动出口。进房清零要求首屏消息加载成功（见 settleBigRoomEnter），
// 频道失效 / 空页时那条路走不通，角标会一直挂着，右键直接标已读是这类房间当前唯一的手动出口。
// 菜单状态与消息菜单共用上面那一个 menu，动作在 onMenuPick 里按 target.kind 分流。

/**
 * 图钉（MediaIcon 实心壳）：菜单只接受组件，这里把 name 固定住；列标记与菜单共用同一枚，避免「同一个概念两套图标语言」。
 */
const PinIcon = () => h(MediaIcon, { name: 'pushpinFilled' })

/** 置顶恒有；未读按分部各给一条：大 / 小房间是两个独立频道，进哪个清哪个 */
function roomMenuItems(room: PocketRoom): RoomMenuItem[] {
  const pinned = isRoomPinned(room.userId)
  const items: RoomMenuItem[] = [
    pinned
      ? { key: 'unpin', label: '取消置顶', icon: PinIcon }
      : { key: 'pin', label: '置顶', icon: PinIcon },
  ]
  // 游客不接未读镜像，右键菜单只保留置顶
  if (!loggedIn.value)
    return items
  const unread = unreadChannelOf(room.userId)
  if (unread.big > 0)
    items.push({ key: 'read-room', label: '大房间标为已读', icon: Check })
  if (unread.small > 0)
    items.push({ key: 'read-small', label: '小房间标为已读', icon: Check })
  return items
}

/** 右键一律接管：置顶是常规操作 */
function onRoomContextMenu(room: PocketRoom, event: MouseEvent) {
  event.preventDefault()
  openMenu(event, { kind: 'room', room })
}

// 页面切走（keep-alive 只停用不销毁）：右键菜单挂在 body 上，不关会盖住别的页面。
// 顺带记下滚动位置与贴底状态——子树已被搬进离线容器时读不到布局（isConnected 为 false），退回上次滚动基线
onDeactivated(() => {
  const el = listRef.value
  savedAtBottom = atBottom.value
  savedScrollTop = el && el.isConnected ? el.scrollTop : lastSeenScrollTop
  flushPendingScroll()
  cancelSmoothScroll()
  resetCardState()
})

/**
 * 切回页面：还原滚动位置（贴底则重新钉底），压住还原期间可能派发的「scrollTop 归零」假滚动。
 * 不做这一步的话，切回就丢掉视口：一回来停在最上面、钉底开关还停在旧值，新消息只计数不贴底。
 */
onActivated(async () => {
  restoringScroll = true
  try {
    await nextTick()
    const el = listRef.value
    if (!el || !el.isConnected)
      return
    el.scrollTop = savedAtBottom ? el.scrollHeight : savedScrollTop
    lastSeenScrollTop = el.scrollTop
    if (savedAtBottom)
      markBottomReached()
  }
  finally {
    restoringScroll = false
  }
})

/**
 * 折叠 / 到达高亮 / 右键菜单的整块复位：换房与页面切走共用。待高亮的定时器一并清掉，避免它在新房间的列表上把 id 撞亮。
 */
function resetCardState() {
  measuredTextIds.clear()
  longTextIds.value = new Set()
  expandedTextIds.value = new Set()
  arrivingIds.value = new Set()
  if (arrivingTimer) {
    clearTimeout(arrivingTimer)
    arrivingTimer = undefined
  }
  closeMenu()
}

// ===== 引用块 =====
// 引用块只读展示「谁 + 说了什么」摘要：回复类是被回复者 + 被引用内容，翻牌是被翻提问（昵称位固定「提问」）。
// 不做点击跳转——被引用消息往往不在当前列表，跳转价值有限。

/**
 * 视频尺寸占位：服务端 bodys 带真实 w/h（实测竖屏 w=1080/h=1920）。横屏沿用 280px 宽上限、按真实比例出高；
 * 竖屏高度封顶 360px（小窗再按视口收缩）、宽度按比例收——两维都显式算出，不赌 aspect-ratio 对 block 尺寸的解析。
 * 无尺寸（视频翻牌等）返回 undefined，回退 .msg-video 默认 16:9 占位。
 */
function videoBoxStyle(message: PocketRoomMessageView) {
  if (!message.videoWidth || !message.videoHeight)
    return undefined
  if (message.videoWidth >= message.videoHeight)
    return { aspectRatio: `${message.videoWidth} / ${message.videoHeight}`, width: 'min(280px, 100%)' }
  const height = 'min(360px, 50vh)'
  return { height, width: `calc(${height} * ${(message.videoWidth / message.videoHeight).toFixed(4)})` }
}

/** 消息时刻（HH:mm:ss）：formatClockTime 走原生 Date、无 dayjs 解析开销，故不再自建缓存 */
function messageTime(msgTime: number) {
  return msgTime ? formatClockTime(msgTime) : ''
}

/**
 * 当前已加载消息的图片预览快照：图片序列没变（如纯文字消息到达）时复用旧对象引用，
 * 避免聊天流里所有 <PreviewImage> 的 previewList / nameMetas 跟着无效重渲染。
 *
 * 快照要跨求值存活，所以不用 computed——在 computed 里改外部变量属于求值副作用（多读一次结果就不确定）；
 * 改用 shallowRef + sync watch：messages 是 shallowRef，整数组替换即内容变化，同步推进快照语义与原先一致。
 */
const messageImageState = shallowRef(EMPTY_IMAGE_LIST_STATE)
watch(messages, (list) => {
  messageImageState.value = syncMessageImageList(list, messageImageState.value)
}, { immediate: true, flush: 'sync' })
const messageImageUrls = computed(() => messageImageState.value.urls)
const messageImageMetas = computed(() => messageImageState.value.metas)
const messageImageIndex = computed(() => messageImageState.value.indexMap)

/**
 * 分隔条预计算：消息下标 → 文案。跨天用日期（今天/昨天/M月D日），同一天内断档超过 5 分钟用时刻（HH:mm）。
 * 底层走原生 Date + 整数日期键（见 utils/room-message-layout.ts）。
 */
const dividerMap = computed(() => computeMessageDividers(messages.value))

/** 同人连续消息聚合阈值：2 分钟内连发隐藏重复头像与昵称行，保持聊天流清爽 */
const COMPACT_GAP_MS = 2 * 60 * 1000

/**
 * 可参与聚合的消息类别：只有普通内容消息（文字 / 图片 / 语音 / 视频）。回复 / 翻牌自带引用块，礼物 / 投票 / 直播是事件卡片——
 * 这些消息的收发两侧都开新组：回复若并入上一条，引用块会挂在上一条的昵称行下；卡片被聚合则丢失发送者身份，且自带视觉层级。
 */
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
    // 边界消息两侧都开新组：system（沿用原规则）与不可聚合类别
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

/** 聚合消息左侧 hover 展示的精简时刻（HH:mm）：直接切片复用 messageTime 的口径 */
function compactTime(msgTime: number) {
  return msgTime ? messageTime(msgTime).slice(0, 5) : ''
}

/** 消息行是否存在任意快捷操作（回复 / 复制 / 删除） */
function hasQuickActions(message: PocketRoomMessageView): boolean {
  return canReplyMessage(message) || !!copyHint(message) || canDeleteMessage(message)
}

/** 悬浮条点击回复：带入引用并聚焦输入框 */
function onQuickReply(message: PocketRoomMessageView) {
  startReply(message)
  void nextTick(() => composerEl.value?.focus())
}
/**
 * 直播分享卡角标（类型语义对齐 LiveItem）：回放 > 录屏 > 电台 > 直播。在播与否优先于 liveType——分享消息本身不带可靠回放标记，
 * 以当前直播列表判定：liveId 不在播即回放；列表未拉到（null）时按 liveType 兜底展示。
 */
function liveCardBadge(message: PocketRoomMessageView): { text: string, type: 'live' | 'screen' | 'radio' | 'playback' } {
  if (message.liveIsPlayback || isSharedLiveOnAir(message.liveId) === false)
    return { text: '回放', type: 'playback' }
  if (message.liveType === 1)
    return message.liveMode === 1 ? { text: '录屏', type: 'screen' } : { text: '直播', type: 'live' }
  if (message.liveType === 2)
    return { text: '电台', type: 'radio' }
  return { text: '直播', type: 'live' }
}

/** 分享卡 hover：点击打开的是独立播放窗，直播与回放走不同窗口 */
function liveCardHint(message: PocketRoomMessageView): string {
  if (!message.liveId)
    return '这条分享没有可播放的直播或回放'
  const playback = message.liveIsPlayback || isSharedLiveOnAir(message.liveId) !== true
  return playback ? '在独立播放窗观看回放' : '在独立播放窗进入直播'
}

/** 右栏消息区状态文案 */
const statusText = ref('')
// 底部只显示错误：加载提示由消息区空态给出，重复显示会让高度跳动
watch([chatStatus, chatStatusText], () => {
  statusText.value = chatStatus.value === 'error'
    ? (chatStatusText.value || '房间消息加载失败')
    : ''
}, { immediate: true })
</script>

<template>
  <div class="page-root chat-shell rooms-page" :class="{ 'is-paused': !pageVisible }">
    <!-- 已登录：保持账号侧完整房间能力 -->
    <template v-if="authReady && loggedIn">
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
            <!-- 一键已读：刷新左侧的紧凑图标钮；置灰态保留占位，不让刷新钮在有无未读间左右跳 -->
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
                :loading="loading || liveRefreshing"
                @click="load(true)"
              >
                <el-icon v-if="!loading && !liveRefreshing">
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
          <!-- 关闭钮是条目的兄弟节点而非子节点：条目本体是 <button>，嵌套交互元素会破坏语义 -->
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

            <!-- 频道切换（大房间 / 小房间）：放头部右侧，页签显示服务端真实频道名；小房间未发现时也整条渲染 -->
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

            <!-- 置顶入口：右键菜单之外的可发现入口，落在头部右端。
                 左列的图钉是「已置顶」状态，这里是操作，同一枚图标串起两者；带文字是因为纯图标没人认得出来 -->
            <button
              type="button"
              class="head-pin-btn"
              :class="{ 'is-on': selectedRoomPinned }"
              :title="selectedRoomPinned ? '取消置顶：不再排在左列最前' : '置顶：把该房间排到左列最前'"
              @click="onToggleRoomPin(selectedRoom.userId, 'header')"
            >
              <MediaIcon name="pushpinFilled" :size="13" />
              {{ selectedRoomPinned ? '已置顶' : '置顶' }}
            </button>
          </header>

          <!-- 右区双栏：左侧聊天流，右侧成员信息卡 + 相册 -->
          <div class="main-body">
            <section class="main-chat">
              <!-- 消息范围（只看房主 / 全部消息）：聊天区右上角的次级筛选，与头部频道页签分两层，故用中性配色 -->
              <div v-if="!smallLocked" class="chat-tools">
                <!-- 精华消息：房间顶部置顶条，展示最新一条精华；点击打开完整列表，没有精华时整条不渲染、不留空壳 -->
                <button
                  v-if="newestEssence"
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
                <!-- 消息字号：与设置页「内容与可见性」同一个配置项，就地可试。
                     popover 内容会 teleport 到 body，样式在文件末尾的非 scoped 块里 -->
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
                    title="只看房主：仅显示房主 / 成员发言，不含粉丝留言；切换后重新拉取"
                    @click="messageScope = 'member'"
                  >
                    只看房主
                  </button>
                  <button
                    type="button"
                    role="tab"
                    class="scope-tab"
                    :class="{ 'is-active': messageScope === 'all' }"
                    :aria-selected="messageScope === 'all'"
                    title="全部消息：包含粉丝发言、回复与其他成员串门；切换后重新拉取"
                    @click="messageScope = 'all'"
                  >
                    全部消息
                  </button>
                </div>
              </div>

              <div
                v-if="messages.length"
                ref="listRef"
                class="msg-scroll detail-scroll"
                :style="{ '--arrive-flash': `${ARRIVE_FLASH_MS}ms`, '--collapse-lines': COLLAPSE_LINES }"
                @scroll="onListScroll"
              >
                <div class="msg-more">
                  <span v-if="loadingMore" class="msg-more-text">
                    <el-icon class="is-loading"><Refresh /></el-icon>
                    正在加载更早的消息…
                  </span>
                  <span v-else-if="historyExhausted" class="msg-more-text">没有更早的消息了</span>
                </div>
                <!-- 聊天气泡卡片：时间分隔 + 头像 + 昵称行 + 气泡；系统通知居中弱化 -->
                <div
                  v-for="(message, index) in messages"
                  :key="message.id"
                  v-memo="[
                    message,
                    dividerMap.get(index),
                    unreadAnchor && unreadIndex === index ? unreadDividerText : '',
                    compactSet.has(index),
                    selectedUserId,
                    arrivingIds.has(message.id),
                    longTextIds.has(message.id),
                    expandedTextIds.has(message.id),
                    message.imageUrl ? messageImageUrls : null,
                    message.imageUrl ? messageImageIndex.get(message.id) : null,
                    message.imageUrl ? selectedRoom?.nickname : null,
                    message.kind === 'live' ? isSharedLiveOnAir(message.liveId) : null,
                  ]"
                  class="msg-item"
                >
                  <!-- 时间分隔：跨天显示日期，同一天内断档超过 5 分钟显示时刻（见 dividerMap） -->
                  <div v-if="dividerMap.get(index)" class="msg-date-pill">
                    {{ dividerMap.get(index) }}
                  </div>
                  <!-- 未读分割线：水位之后的第一条；日期分隔在前，重合时叠成两层。水位沉出窗口（补页触顶）时钉在窗口顶、文案降级 -->
                  <div
                    v-if="unreadAnchor && unreadIndex === index"
                    :ref="setUnreadAnchorEl"
                    class="msg-unread-pill"
                  >
                    {{ unreadDividerText }}
                  </div>
                  <div
                    class="msg-row"
                    :class="[`msg-row--${message.kind}`, { 'is-compact': compactSet.has(index), 'msg-row--member': message.isMember, 'msg-row--member-visitor': message.isMember && !isRoomOwner(message), 'msg-row--member-reply': message.isMember && message.quote && message.kind !== 'flip', 'is-arriving': arrivingIds.has(message.id) }]"
                    @contextmenu.prevent="openMessageMenu($event, message)"
                  >
                    <template v-if="message.kind === 'system'">
                      <div class="msg-system-pill">
                        {{ message.text }}
                      </div>
                    </template>
                    <template v-else>
                      <!-- 悬浮快捷操作条：hover 或键盘聚焦时浮在右上角（回复 / 复制 / 删除） -->
                      <div v-if="hasQuickActions(message)" class="msg-actions" role="toolbar" aria-label="消息操作">
                        <button
                          v-if="canReplyMessage(message)"
                          type="button"
                          class="msg-action-btn"
                          title="回复"
                          :aria-label="`回复 ${message.nick || '用户'}`"
                          @click="onQuickReply(message)"
                        >
                          <el-icon :size="13">
                            <ChatDotRound />
                          </el-icon>
                        </button>
                        <button
                          v-if="copyHint(message)"
                          type="button"
                          class="msg-action-btn"
                          :title="copyHint(message)"
                          :aria-label="`${copyHint(message)}：${message.nick || '用户'}的消息`"
                          @click="copyPrimary(message)"
                        >
                          <el-icon :size="13">
                            <DocumentCopy />
                          </el-icon>
                        </button>
                        <button
                          v-if="canDeleteMessage(message)"
                          type="button"
                          class="msg-action-btn msg-action-btn--danger"
                          title="删除"
                          aria-label="删除消息"
                          @click="confirmDeleteOwn(message)"
                        >
                          <el-icon :size="13">
                            <Delete />
                          </el-icon>
                        </button>
                      </div>

                      <!-- 同人连续消息：隐藏重复头像，左侧占位处 hover 显示精简时刻 -->
                      <span v-if="compactSet.has(index)" class="msg-avatar-spacer">
                        <span class="msg-compact-time" :title="messageTime(message.msgTime)">{{ compactTime(message.msgTime) }}</span>
                      </span>
                      <el-image
                        v-else-if="message.avatar"
                        class="msg-avatar"
                        :src="pocketAvatarUrl(message.avatar)"
                        :alt="message.nick"
                        :preview-src-list="[pocketAvatarUrl(message.avatar)]"
                        preview-teleported
                        hide-on-click-modal
                        fit="cover"
                        referrerpolicy="no-referrer"
                      />
                      <span v-else class="msg-avatar msg-avatar--fallback">{{ message.nick.slice(0, 1) }}</span>
                      <div class="msg-main">
                        <div v-if="!compactSet.has(index)" class="msg-meta">
                          <span class="msg-nick ellipsis">{{ message.nick || '用户' }}</span>
                          <span v-if="message.isMember" class="msg-member-tag">{{ isRoomOwner(message) ? '房主' : '成员' }}</span>
                          <!-- 等级徽章：房主标签与等级互斥展示，语义对齐弹幕气泡的 Lv 徽章 -->
                          <span v-else-if="message.level > 0" class="msg-level">Lv{{ message.level }}</span>
                          <span class="msg-time">{{ messageTime(message.msgTime) }}</span>
                        </div>

                        <!-- 引用块：被回复消息的摘要（昵称 + 内容），只读展示；翻牌不走这里（见 .msg-flip）
                             配色按被回复消息的类型/身份区分（与 .msg-row--member-* 同一套身份判定，
                             由 quoteToneByMessageId 给出；查不到原消息时保守按粉丝色 fan 渲染） -->
                        <div
                          v-if="message.quote && message.kind !== 'flip'"
                          class="msg-quote"
                          :class="`msg-quote--${quoteToneByMessageId.get(message.id) ?? 'fan'}`"
                        >
                          <span class="msg-quote-nick">{{ message.quote.nick }}</span>
                          <span class="msg-quote-text">{{ message.quote.text || '引用了一条消息' }}</span>
                        </div>

                        <!-- 翻牌卡：上「回答」下「提问」，中间一条分隔线。翻牌不是回复某条消息，而是成员对粉丝提问的公开回答，
                             故不复用引用块：回答是主内容（文字 / 语音条 / 视频），提问是被翻原文，完整展开不截断 -->
                        <div
                          v-if="message.kind === 'flip' && message.quote"
                          class="msg-flip"
                        >
                          <div class="msg-flip-answer">
                            <RoomVoiceBar v-if="message.audioUrl" :src="message.audioUrl" />
                            <video
                              v-else-if="message.videoUrl"
                              class="msg-video"
                              :style="videoBoxStyle(message)"
                              :src="message.videoUrl"
                              :poster="message.videoPoster || undefined"
                              controls
                              preload="metadata"
                              @loadedmetadata="onMediaLoad"
                            />
                            <p v-else class="msg-flip-answer-text">
                              {{ message.text }}
                            </p>
                          </div>
                          <div class="msg-flip-ask">
                            <span class="msg-flip-ask-tag">{{ message.quote.nick }}</span>
                            <p class="msg-flip-ask-text">
                              {{ message.quote.text }}
                            </p>
                          </div>
                        </div>

                        <div
                          v-else
                          class="msg-bubble"
                          :class="{
                            'msg-bubble--media': message.imageUrl || message.audioUrl || message.videoUrl,
                            'msg-bubble--live': message.kind === 'live',
                          }"
                        >
                          <!-- 图片：PreviewImage（el-image 全屏预览 + 下载工具条，按原始尺寸占位；预览范围 = 当前已加载消息的图片列表） -->

                          <PreviewImage
                            v-if="message.imageUrl"
                            class="msg-image"
                            :src="message.imageUrl"
                            :image-width="message.imageWidth"
                            :image-height="message.imageHeight"
                            :preview-list="messageImageUrls"
                            :initial-index="messageImageIndex.get(message.id) ?? 0"
                            :name-metas="messageImageMetas"
                            :owner-name="selectedRoom?.nickname ?? ''"
                            lazy
                            @load="onMediaLoad"
                            @error="onMediaLoad"
                          />
                          <template v-else-if="message.audioUrl">
                            <RoomVoiceBar :src="message.audioUrl" />
                            <!-- 语音条本身就是内容，类型占位文案不再补一行；回复消息的真实正文（非占位）仍要展示 -->
                            <p v-if="!isPlaceholderText(message.text)" class="msg-media-text">
                              {{ message.text }}
                            </p>
                          </template>

                          <video
                            v-else-if="message.videoUrl"
                            class="msg-video"
                            :style="videoBoxStyle(message)"
                            :src="message.videoUrl"
                            :poster="message.videoPoster || undefined"
                            controls
                            preload="metadata"
                            @loadedmetadata="onMediaLoad"
                          />

                          <!-- 直播/回放分享卡：竖排小卡（与 LiveItem 同构）——16:9 封面 + 类型角标叠封面 + 标题 + 开播时间与动作提示。
                         可点开独立播放窗（liveId 缺失时只读）；回放卡由 liveIsPlayback 区分（角标 + 动作文案），点击走回放播放窗 -->
                          <RoomLiveCard
                            v-else-if="message.kind === 'live'"
                            :cover="message.liveCover"
                            :clickable="!!message.liveId"
                            :badge="liveCardBadge(message)"
                            :hint="liveCardHint(message)"
                            :title="liveShareTitle(message.text)"
                            :start-time-text="message.liveStartTime ? formatShortTime(message.liveStartTime) : ''"
                            @open="openSharedLive(message)"
                          />
                          <template v-else>
                            <!-- 正文：超长的先收起（由 measureLongText 量出高度登记），末行渐隐提示还有内容 -->
                            <div
                              class="msg-text"
                              :class="{ 'is-clamped': isLongTextClamped(message.id) }"
                              :data-msg-id="message.id"
                            >
                              {{ message.text }}
                            </div>
                            <button
                              v-if="longTextIds.has(message.id)"
                              type="button"
                              class="msg-text-toggle"
                              @click="toggleLongText(message.id)"
                            >
                              {{ isLongTextClamped(message.id) ? '展开全文' : '收起' }}
                            </button>
                          </template>
                        </div>
                      </div>
                    </template>
                  </div>
                </div>
              </div>

              <!-- 小房间门禁层：不展示消息内容。两种形态——暗号门禁给输入框（本地可作答）；
                   赠送鸡腿一类的门槛只说明原因，本地无从解锁，给输入框只会把人引到「输错了无数遍」的死路 -->
              <div v-else-if="smallLocked" class="small-lock">
                <div class="small-lock-card">
                  <span class="small-lock-badge">
                    <el-icon :size="18">
                      <Lock />
                    </el-icon>
                  </span>
                  <p class="small-lock-title">
                    「{{ smallChannelName || '小房间' }}」{{ smallGateNotice ? '需要权限' : '需要暗号' }}
                  </p>
                  <div v-if="smallRoomPreview" class="small-lock-preview">
                    <span class="small-lock-preview-head">
                      <span class="small-lock-preview-tag">最新消息</span>
                      <span v-if="smallRoomPreview.starName" class="small-lock-preview-nick">{{ smallRoomPreview.starName }}</span>
                    </span>
                    <span class="small-lock-preview-text">{{ smallRoomPreview.text }}</span>
                  </div>
                  <template v-if="smallGateNotice">
                    <!-- 门槛原文是服务端对当前账号的判定（含刷新说明），原样转述，不自己编改写规则 -->
                    <blockquote v-if="smallGateNotice.message" class="small-lock-question">
                      {{ smallGateNotice.message }}
                    </blockquote>
                    <p class="small-lock-hint">
                      {{ smallGateHint }}
                    </p>
                  </template>
                  <template v-else>
                    <blockquote v-if="smallQuestion?.question" class="small-lock-question">
                      {{ smallQuestion.question }}
                    </blockquote>
                    <p v-else-if="smallQuestionLoading" class="small-lock-hint">
                      正在获取暗号问题…
                    </p>
                    <p v-else class="small-lock-hint">
                      未取到暗号问题，可直接输入暗号
                    </p>

                    <div class="small-lock-form">
                      <el-input
                        v-model="smallAnswer"
                        placeholder="输入暗号"
                        clearable
                        autofocus
                        :disabled="smallSubmitting"
                        @input="smallAnswerError = ''"
                        @keyup.enter="submitSmallAnswer"
                      />
                      <el-button
                        type="primary"
                        :loading="smallSubmitting"
                        @click="submitSmallAnswer"
                      >
                        进入
                      </el-button>
                    </div>

                    <p v-if="smallAnswerError" class="small-lock-error">
                      {{ smallAnswerError }}
                    </p>
                  </template>
                </div>
              </div>

              <div v-else-if="chatStatus === 'error'" class="msg-empty">
                <el-icon :size="30">
                  <ChatDotRound />
                </el-icon>
                <p>{{ chatStatusText || '房间消息加载失败' }}</p>
                <p class="msg-empty-hint">
                  点击左侧房间可重试
                </p>
              </div>

              <div v-else class="msg-empty">
                <el-icon :size="30">
                  <ChatDotRound />
                </el-icon>
                <template v-if="chatStatus === 'loading'">
                  <p>正在加载房间消息…</p>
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

              <!-- 实时连接状态栏：未就绪时明确告知进度并提供重试入口，避免用户干等 -->
              <div v-if="showQChatNotice" class="qchat-notice" role="status">
                <span class="qchat-notice-text">{{ qchatNoticeText }}</span>
                <button
                  type="button"
                  class="qchat-notice-retry"
                  :disabled="qchatRetryBusy"
                  @click="onRetryQChat"
                >
                  {{ qchatRetryBusy ? '重连中…' : '重试连接' }}
                </button>
              </div>

              <!-- 发言输入条：房间就绪后常驻消息区底部。进房即订阅，未就绪时占位文案即状态 -->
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
                :can-gift="canSendGift"
                :gift-open="giftOpen"
                @cancel-reply="cancelReply"
                @composer-click="onComposerClick"
                @draft-enter="onDraftEnter"
                @send="onSendClick('button')"
                @gift="toggleGiftPanel"
              />

              <!-- 房间送礼面板：复用直播礼物面板的交互，但按 room/info 的房主与 sendGift 权限独立加载 -->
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

              <!-- 进房遗留未读的跳转浮标：贴底且分割线不在视口内才出现，点它滚到那里（与「新消息」浮标互斥） -->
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

              <!-- 上翻历史时收到新消息的浮标：点击回底（贴在输入条上方，见 newMsgFloatStyle） -->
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
                @open-detail="openMemberDetail(selectedRoom.userId, 'room')"
                @open-fanpai="fanpaiOpen = true"
              />
              <RoomAlbum :messages="messages" :owner-name="selectedRoom?.nickname ?? ''" />
            </aside>
          </div>

          <!-- 发翻牌提问弹窗：与消息页共用 FanpaiComposer -->
          <FanpaiComposer
            v-if="!selectedRoomOfficial && selectedPocketFollowed"
            v-model="fanpaiOpen"
            :member-id="String(selectedRoom.userId)"
            :member-name="selectedRoom.nickname"
          />

          <!-- 精华消息弹层：完整列表（数据与翻页在 use-pocket-rooms，展示收在组件内） -->
          <RoomEssenceDialog
            v-model="essenceOpen"
            :messages="essenceMessages"
            :loading="essenceLoading"
            :exhausted="essenceExhausted"
            :room-name="selectedRoom?.nickname ?? ''"
            @load-more="loadMoreEssence"
          />

          <!-- 按日期查看弹层：独立只读轨道，不进主消息流、不碰已读与轮询 -->
          <RoomDateDialog
            v-model="dateOpen"
            :channel="dateTarget.channel"
            :scope="messageScope"
            :room-name="selectedRoom?.nickname ?? ''"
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

    <!-- 未登录游客：左列本机关注（在团且未毕业）→ 中间登录拦截 → 右侧资料卡保留 -->
    <template v-else-if="authReady">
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
              {{ guestDisplayRooms.length }} 位本机关注<template v-if="guestLiveCount">
                · {{ guestLiveCount }} 直播
              </template>
            </p>
          </div>
          <el-tooltip content="刷新本机关注与直播状态" placement="top">
            <el-button
              class="side-refresh"
              size="small"
              circle
              :loading="guestLoading"
              @click="refreshGuestRooms(true)"
            >
              <el-icon v-if="!guestLoading">
                <Refresh />
              </el-icon>
            </el-button>
          </el-tooltip>
        </header>

        <RoomsSectionSwitch active="rooms" />

        <p v-if="guestDirectoryFailed && guestDisplayRooms.length" class="guest-stale-hint">
          成员名录读取失败，当前显示上次结果，可点右上角刷新重试
        </p>

        <div v-if="guestDisplayRooms.length" class="room-list detail-scroll">
          <RoomListItem
            v-for="room in guestDisplayRooms"
            :key="room.userId"
            :room="room"
            :active="guestSelectedRoom?.userId === room.userId"
            @select="selectGuestRoom(room.userId)"
            @contextmenu="onRoomContextMenu(room, $event)"
          />
        </div>

        <div v-else-if="guestLoading || !guestLoaded" class="side-loading">
          <el-icon class="is-loading" :size="22">
            <Refresh />
          </el-icon>
        </div>

        <div v-else class="side-empty">
          <el-icon :size="30">
            <StarFilled />
          </el-icon>
          <p v-if="guestDirectoryFailed">
            成员名录读取失败
          </p>
          <p v-else>
            还没有本机关注的在团成员
          </p>
          <p class="side-empty-hint">
            {{ guestDirectoryFailed ? '本机关注仍在，点击右上角刷新重试' : '在成员页点「关注」收藏成员；暂休、退团与荣誉毕业生不显示' }}
          </p>
        </div>
      </aside>

      <main class="chat-shell__main rooms-main">
        <template v-if="guestSelectedRoom">
          <header class="chat-shell__main-head">
            <span class="chat-shell__main-avatar">
              <img v-if="guestSelectedRoom.avatar" :src="guestSelectedRoom.avatar" :alt="guestSelectedRoom.nickname" referrerpolicy="no-referrer">
              <span v-else class="chat-shell__main-avatar-fallback">{{ guestSelectedRoom.nickname.slice(0, 1) }}</span>
            </span>
            <div class="chat-shell__main-text">
              <div class="chat-shell__main-name-row">
                <h3 class="chat-shell__main-name">
                  {{ guestSelectedRoom.nickname }}
                </h3>
                <span v-if="guestSelectedTeam.teamName" class="main-head-team">
                  <TeamBadge
                    :team-name="guestSelectedTeam.teamName"
                    :team-color="guestSelectedTeam.teamColor"
                  />
                </span>
                <span class="guest-tag">游客</span>
                <span v-if="guestSelectedRoom.live" class="main-live-tag">直播中</span>
              </div>
              <p class="chat-shell__main-sub">
                {{ guestSelectedRoom.live?.title || '本机关注 · 游客模式' }}
              </p>
            </div>

            <button
              type="button"
              class="head-pin-btn"
              :class="{ 'is-on': guestSelectedPinned }"
              :title="guestSelectedPinned ? '取消置顶：不再排在左列最前' : '置顶：把该成员排到左列最前'"
              @click="onToggleRoomPin(guestSelectedRoom.userId, 'header')"
            >
              <MediaIcon name="pushpinFilled" :size="13" />
              {{ guestSelectedPinned ? '已置顶' : '置顶' }}
            </button>
          </header>

          <div class="main-body">
            <section class="main-chat guest-chat">
              <LoginGate
                color="var(--color-rooms)"
                :icon="ChatDotRound"
                :title="`登录后查看 ${guestSelectedRoom.nickname} 的房间消息`"
                description="房间频道与最新消息需要登录口袋48账号后才能获取；游客模式可查看本机关注成员、成员资料与直播状态。"
                :points="gatePoints"
                @login="router.push('/setting')"
              />
            </section>

            <aside class="rooms-aside detail-scroll">
              <RoomProfileCard
                guest
                :user-id="guestSelectedRoom.userId"
                :nickname="guestSelectedRoom.nickname"
                :avatar="guestSelectedRoom.avatar"
                :team-name="guestSelectedRoom.teamName"
                :team-color="guestSelectedRoom.teamColor"
                :live="guestSelectedRoom.live"
                :local-followed="true"
                :local-follow-busy="guestFollowBusy"
                @toggle-local-follow="unfollowGuest(guestSelectedRoom.userId)"
                @open-detail="openMemberDetail(guestSelectedRoom.userId, 'room')"
              />
            </aside>
          </div>
        </template>

        <div v-else class="main-placeholder">
          <el-icon :size="34">
            <ChatDotRound />
          </el-icon>
          <p>从左侧选择一位本机关注的成员</p>
          <p class="main-placeholder-hint">
            {{ guestLoaded ? '游客模式可查看成员资料与直播状态；登录后可查看房间消息' : '正在读取本机关注…' }}
          </p>
        </div>
      </main>
    </template>

    <div v-else class="main-placeholder" role="status">
      <!-- 冷启动等待登录态：避免把已登录用户当成游客闪一帧 -->
      <el-icon class="is-loading" :size="22">
        <Refresh />
      </el-icon>
    </div>

    <!-- 右键菜单（Teleport 到 body，定位在光标处）：目标为消息或左列房间条目，动作按 menu.target.kind 分发 -->
    <RoomMessageMenu
      v-if="menu"
      :x="menu.x"
      :y="menu.y"
      :items="menuItems"
      @pick="onMenuPick"
      @close="closeMenu"
    />

    <!-- 成员详情抽屉：点右侧资料卡头像 / 昵称打开，与直播 / 回放页共用同一组件 -->
    <MemberDetailCard
      :member="selectedMember"
      :blocked="detailBlocked"
      :followed="detailFollowed"
      @close="closeMemberDetail"
      @toggle-block="toggleBlockMember"
      @toggle-follow="toggleFollowMember"
    />
  </div>
</template>

<style scoped lang="scss">
@use '../assets/css/fluid' as *;

/* ===== 页内复用骨架（%placeholder，不出本样式块）=====
 * 本页多处重复的造型收在这里：改一处即整页同步。颜色/尺寸等差异留给使用处，
 * 只抽「形状 + 过渡」这一层。若未来其它页面也要同款，再升级为 app.scss 公共类 */
%brand-avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  font-weight: 600;
  color: #fff;
  background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 72%, #fff), var(--color-rooms));
}

%mini-pill {
  flex: none;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  font-size: 10px;
  font-weight: 600;
}

%empty-block {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
}

%pill-tab {
  padding: fluid(3px, 4px) 12px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;
}

/* 软标签：本地 / 临时 / 已关闭三个状态标记共用，色相由 --tag-color 给出。
   队伍徽标由 components/rooms/TeamBadge.vue 独立实现，规格与此一致（淡底 + 淡描边），
   那边跨不了组件边界不能直接 @extend，改形状时两处一起改 */
%soft-tag {
  flex: none;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  color: var(--tag-color, var(--el-text-color-secondary));
  background: color-mix(in srgb, var(--tag-color, var(--el-text-color-secondary)) 12%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tag-color, var(--el-text-color-secondary)) 30%, transparent);
}

/* 分段控件外壳：消息范围页签与频道页签共用，内部仍是 %pill-tab */
%segmented {
  display: flex;
  flex: none;
  gap: 2px;
  padding: 3px;
  border-radius: var(--radius-pill);
  background: var(--el-fill-color-light);
}

/* 双栏容器、左栏与右栏头部骨架已收敛至 app.scss 的 .chat-shell* */

/* 左列头部的操作组（全部已读 + 刷新）：组内 4px，不再吃 header 的 10px gap，
   240px 最窄宽度下仍给标题 / 副标题留余量 */
.side-head-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.side-mark-all-wrap {
  display: inline-flex;
}

.side-warn {
  margin: 0 14px 8px;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-color-warning);
  background: color-mix(in srgb, var(--el-color-warning) 10%, transparent);
}

.side-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  margin: 14px;
  padding: 18px 12px;
  border-radius: 12px;
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);

  p {
    margin: 0;
  }
}

.room-list {
  flex: 1;
  box-sizing: border-box;
  min-height: 0;
  padding: 0 8px 12px;
}

.room-list-hidden {
  margin: 8px 8px 2px;
  font-size: 11px;
  line-height: 1.5;
  text-align: center;
  color: var(--el-text-color-placeholder);
}

.side-empty,
.side-loading {
  @extend %empty-block;

  gap: 8px;
  padding: 24px 16px;
  color: var(--el-text-color-placeholder);

  p {
    margin: 0;
    font-size: 13px;
  }
}

/* 三处空态的次级提示行（精华弹层的同款规格收在其组件内） */
.side-empty-hint,
.msg-empty-hint,
.main-placeholder-hint {
  font-size: 11px;
  line-height: 1.6;
  color: var(--el-text-color-placeholder);
}

/* ===== 右栏：房间消息 ===== */

/* 头部置顶按钮：未置顶是中性底（提示可操作），置顶后转房间青 + 淡底 + 细描边，与左列图钉标记同一观感。
 * min-width 固定「置顶 / 已置顶」两态的宽度，切换时不推动左侧页签 */
.head-pin-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 74px;
  padding: fluid(3px, 4px) 10px;
  border: none;
  border-radius: 8px;
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-regular);
  background: var(--el-fill-color-light);
  /* 暗色主题下填充与页底差得少，靠一圈内描边把按钮边界交代清楚 */
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 10%, transparent);
  }

  &.is-on {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 14%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-rooms) 30%, transparent);
  }
}

/* 消息范围切换（只看房主 / 全部消息）：聊天区右上角，中性配色。
 * 与头部频道页签（房间青）分两层——这里是次级筛选，不抢导航的视觉权重 */
.chat-tools {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-end;
  gap: fluid(8px, 12px);
  padding: fluid(6px, 10px) var(--chat-pad-x) 0;
  /* 列窄时工具条收到最紧：实测未压缩时固定项约 325px（日期 76 + 字号 67 + 范围页签 152 + 间距），
   * 精华条虽可压，但会碎成一条带省略号的细缝。容器查询阈值见下方 @container */
}

/* 顶部精华条：房间置顶精华消息的入口，展示最新一条。
 * 与右侧消息范围同一行——两者都是消息区的次级控件，不额外占一行高度。
 * 整条可点，正文单行省略；没有精华时整条不渲染（见模板 v-if） */
.essence-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  min-width: 0;
  max-width: min(520px, 66%);
  /* 独占左侧，把消息范围推到右边；无精华条时 scope-tabs 仍靠右（justify-content） */
  margin-right: auto;
  padding: 4px 10px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-regular);
  background: color-mix(in srgb, var(--color-follow) 14%, transparent);
  cursor: pointer;
  transition: background-color 0.15s ease;

  &:hover {
    background: color-mix(in srgb, var(--color-follow) 24%, transparent);
  }
}

.essence-tag {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
  font-weight: 600;
  /* 鎏金在浅底上对比不足，压深后才可读（与礼物金 / 总选金字同一套处理） */
  color: color-mix(in srgb, var(--color-follow) 62%, #000);
}

/* 昵称可压缩并省略：栏窄时先牺牲它，正文与标签仍完整 */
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
  background: color-mix(in srgb, var(--el-bg-color) 70%, transparent);
}

.scope-tabs {
  @extend %segmented;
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

/* 按日期查看入口：与消息范围同一行的次级控件，用浅底与范围页签区分 */
.date-jump-btn {
  @extend %pill-tab;

  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  background: var(--el-fill-color-light);

  &:hover {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  }
}

/* 消息字号入口：与「按日期」同一套药丸，左侧的 Aa 样例字跟随当前档位 */
.font-btn {
  @extend %pill-tab;

  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  background: var(--el-fill-color-light);

  &:hover {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  }
}

.font-btn-sample {
  font-size: var(--msg-font-sm);
  font-weight: 600;
  line-height: 1;
}

/* 工具条两段降级：先收按钮，再收精华条 —— 两件事不同时发生，否则窄窗一眼看去全是残骸。
 *
 * 阈值都是量出来的（列宽 = 聊天区实际宽度，可用 DevTools 量 .main-chat）：
 *   日期 76 + 字号 68 + 范围页签 152 + 间距与内距 54 = 350  ← 文字版按钮的开销
 *   日期 28 + 字号 31 + 范围页签 152 + 同上           = 265  ← 图标版按钮的开销
 *   精华条完整显示「精华 昵称：正文 计数」                    约 262
 *
 * 620：文字版按钮 + 完整精华条 = 612，再窄一点昵称就会先被切成「桃…」
 *      （.essence-bar-nick 是 flex 0 1 auto，栏窄时优先牺牲它），半截昵称不如整条让位
 * 520：图标版按钮 + 完整精华条 = 527，到此为止精华条还完整；再窄才开始收它
 * 最窄的 378 列（720 最小窗口）：265 + 精华条 83（只留标签与计数）= 348，余 30px */
@container (max-width: 620px) {
  .tool-label {
    display: none;
  }

  /* 只有图标时左右内距不必留 12px：省下的 8px 全给精华条 */
  .date-jump-btn,
  .font-btn {
    padding: 3px 8px;
  }
}

@container (max-width: 520px) {
  /* 昵称与正文让位，只留「精华 + 计数」：悬停 title 里有全文（见 essenceBarTitle） */
  .essence-bar-nick,
  .essence-bar-text {
    display: none;
  }
}

.main-live-tag {
  @extend %mini-pill;

  padding: 0 7px;
  line-height: 17px;
  color: #fff;
  background: var(--color-lives);
}

.guest-tag {
  @extend %soft-tag;
  --tag-color: var(--color-rooms);
}

.guest-stale-hint {
  margin: 8px 12px 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-color-warning);
}

/* 右区双栏：左聊天流自适应，右侧信息栏固定宽；各自滚动 */
.main-body {
  display: flex;
  flex: 1;
  min-height: 0;
}

/* 聊天列：容器查询的度量单位。工具条按「列宽」而非「窗口宽」降级——右侧信息栏在 960px 出进，
 * 窗口宽度和列宽不是一条线（1000px 窗口的列比 960px 的还窄）。
 * 代价是 layout containment 会让这里成为 fixed/absolute 的包含块：列内浮层必须 Teleport 到 body
 * （RoomMessageMenu 就是这么做的，右键菜单定位用视口坐标） */
.main-chat {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  container-type: inline-size;
}

/* 房间礼物浮层：铺满聊天列作为面板的定位容器（面板相对它贴左下、在输入条上方展开），不拦截空白处点击。
 * 面板自身的尺寸与浅色房间主题令牌都在 LiveGiftPanel 的 room 变体内，这里只负责位置；
 * 底边避让量由输入条实测高度写入 --dm-compose-clearance，面板始终悬在输入条上方。 */
.room-gift-layer {
  position: absolute;
  inset: 0;
  z-index: 33;
  pointer-events: none;

  :deep(.gift-panel) {
    pointer-events: auto;
  }
}

/* 频道页签（大房间 / 小房间）：落在头部右侧，显示服务端真实频道名。强调色用房间主题青（页面里所有房间语义都用它），
 * 不用品牌紫——这一条正是「我在哪个频道」最需要一眼看清的地方；未读走全局 .unread-badge。
 * 频道名与房间名都不做长度截断（不省略号），窄窗口时头部允许换行 */
.rooms-main .chat-shell__main-head {
  flex-wrap: wrap;
}

.rooms-main .chat-shell__main-name-row {
  flex-wrap: wrap;
  row-gap: 4px;
}

.rooms-main .chat-shell__main-name,
.rooms-main .chat-shell__main-sub {
  overflow: visible;
  white-space: normal;
  text-overflow: clip;
  overflow-wrap: anywhere;
}

.rooms-main .chat-shell__main-name {
  line-height: 1.35;
}

.rooms-main .chat-shell__main-sub {
  line-height: 1.4;
}

.room-tabs {
  @extend %segmented;

  flex-wrap: wrap;
  max-width: 100%;
  margin-left: auto;
}

.room-tab {
  @extend %pill-tab;

  display: inline-flex;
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

/* 锁：这是「进去要暗号」的状态信息，非选中态用暖色提示；选中态跟白字站稳对比 */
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

/* 关闭标记：禁止/不可用图标（圆圈斜杠），避免与关闭按钮的叉号混淆；title 里有「已关闭」说明 */
.room-tab-closed {
  flex: none;
  color: var(--el-text-color-regular);
}

.room-tab.is-active .room-tab-closed {
  color: inherit;
}

/* 频道名完整展示，窄窗口允许换行而非横向溢出 */
.room-tab-name {
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: left;
}

/* 实时连接状态栏：贴在输入条上方，未就绪时给出进度与手动重试入口 */
.qchat-notice {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px var(--chat-pad-x);
  border-top: 1px solid var(--el-border-color-lighter);
  font-size: 12px;
  line-height: 1.4;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-lighter);
}

.qchat-notice-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.qchat-notice-retry {
  flex: none;
  padding: 2px 9px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--color-rooms);
  background: var(--el-bg-color);
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease,
    background-color 0.15s ease;

  &:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--color-rooms) 45%, transparent);
    background: color-mix(in srgb, var(--color-rooms) 10%, var(--el-bg-color));
  }

  &:disabled {
    color: var(--el-text-color-placeholder);
    cursor: default;
  }
}

/* 小房间门禁层：盖住消息区，不展示任何消息内容。卡片自成一块「门牌」：徽标 → 标题 → 成员设的条件（引用块）→ 输入行 / 说明 → 兜底提示。
 * 引用块里的都是成员或服务端给的原话（暗号题面 / 「最近30天内赠送过鸡腿礼物…」），用引用块而非正文，避免与界面自己的措辞混作一类。 */
.small-lock {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.small-lock-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  width: min(340px, 100%);
  padding: 26px 22px 22px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-lg);
  background: var(--el-bg-color);
  box-shadow: 0 8px 28px rgb(0 0 0 / 6%);
  text-align: center;
}

/* 徽标用暖色：语义是「需要确认」而非错误，同时不跟页面导航的房间青抢权重 */
.small-lock-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  color: var(--el-color-warning);
  background: var(--el-color-warning-light-9);
}

.small-lock-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--el-text-color-primary);
}

/* 成员出的题：左竖线 + 底色的引用块，一眼分辨「这是别人写的」。
 * 这是用户唯一需要读懂的内容，用正文主色，不用降级灰 */
.small-lock-question {
  box-sizing: border-box;
  width: 100%;
  margin: 0;
  padding: 9px 12px;
  border-left: 3px solid var(--el-color-warning-light-3);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--el-text-color-primary);
  background: var(--el-fill-color-light);
  text-align: left;
  overflow-wrap: anywhere;
}

.small-lock-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-text-color-placeholder);
  overflow-wrap: anywhere;
}

.small-lock-form {
  display: flex;
  gap: 8px;
  width: 100%;

  .el-input {
    flex: 1;
  }
}

/* 小房间最新一条消息预览：即使未解锁也可展示（来自主进程 lastMsgList 镜像），只做线索不给全文 */
.small-lock-preview {
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-sizing: border-box;
  width: 100%;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  background: var(--el-fill-color-lighter);
  text-align: left;
}

.small-lock-preview-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  line-height: 1.4;
}

.small-lock-preview-tag {
  flex: none;
  color: var(--color-rooms);
  font-weight: 600;
}

.small-lock-preview-nick {
  overflow: hidden;
  min-width: 0;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.small-lock-preview-text {
  display: -webkit-box;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-regular);
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.small-lock-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-color-danger);
  overflow-wrap: anywhere;
}

.rooms-aside {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  /* 信息栏随窗口收：系数 = 基准 264 / 1400，1400 及更宽逐像素等于原值，
   * 更窄时先让出宽度给聊天区（相册三列等比变窄），下限 200 保证资料卡可读 */
  width: clamp(200px, 18.86vw, 264px);
  padding: 12px;
  overflow-y: auto;
  border-left: 1px solid var(--el-border-color-lighter);
}

/* 窗口不够宽时收起右侧信息栏（资料卡 + 相册），把宽度让给聊天区：固定占用 = 页面左右内距 28 + 列表 300 + 间距 14 + 信息栏 200–264，
 * 约 542–606px，低于 960px 时聊天区余量不足以舒展气泡，宁可失去信息栏也不压缩消息可读性；相册与资料在成员页另有入口，隐藏不损失关键路径 */
@media (max-width: 960px) {
  .rooms-aside {
    display: none;
  }
}

.msg-scroll {
  flex: 1;
  box-sizing: border-box;
  min-height: 0;
  padding: fluid(8px, 12px) var(--chat-pad-x);

  /* 消息列圆角表：整列只分「大 / 小」两档 + 指向头像的收角，改这一处即整列同步。--msg-radius-inner 是「大档 − 内距」的同心内角
   * （直播卡在气泡内含 4px 内距），内部盒在收角那一侧沿用收角，否则会从外角后露出底衬缺口；媒体块不带收角——它们不是「说话」 */
  --msg-radius: 14px;
  --msg-radius-sm: 6px;
  --msg-radius-inner: calc(var(--msg-radius) - 4px);

  /* 礼物金：底色保持淡金，文字压深一半 —— 原 #ffd479 / #e8b84b 是深底弹幕沿用的亮金，
   * 叠在浅色底上只有 1.4:1 / 1.9:1，粉丝送礼的昵称与正文基本读不出来 */
  --msg-gift-ink: color-mix(in srgb, var(--el-color-warning) 50%, #000);
  /* 回复类正文：正文色与次级灰的中点，比成员原创弱一档，但仍过 AA（约 4.5:1） */
  --msg-reply-ink: color-mix(in srgb, var(--el-text-color-regular) 62%, var(--el-text-color-secondary));
  /* 到达高亮时长由页面按 ARRIVE_FLASH_MS 注入：动画与类的移除同一节拍 */
  --arrive-flash: 1200ms;
}

/* 加载更早历史：贴在消息流顶部的状态行（滚动到顶自动触发，不再有按钮） */
/* 顶部占位条定高：空闲/加载中/到头布局恒定，贴顶视口不因 spinner 出入被推下抖动 */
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

/* ===== 聊天气泡卡片 ===== */
.msg-row {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: fluid(8px, 10px);
  padding: fluid(4px, 5px) 2px;
  border-radius: var(--radius-sm);
}

.msg-avatar {
  flex: none;
  width: fluid(30px, 34px);
  height: fluid(30px, 34px);
  margin-top: 2px;
  border-radius: 50%;
  object-fit: cover;
  background: var(--el-fill-color-light);
}

.msg-avatar.el-image {
  cursor: zoom-in;
}

.msg-avatar--fallback {
  @extend %brand-avatar;

  font-size: 14px;
}

.msg-main {
  flex: 1;
  min-width: 0;
}

.msg-meta {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin-bottom: 3px;
}

.msg-nick {
  flex: none;
  max-width: 50%;
  font-size: var(--msg-font-sm);
  font-weight: 600;
  color: var(--brand-primary);
}

/* 作者名色调按消息类型区分（与浮窗气泡层同语义）：礼物 → 金；系统（禁言/关闭通知）→ 弱化 */
.msg-row--gift .msg-nick {
  color: var(--msg-gift-ink);
}

.msg-row--system .msg-nick {
  color: var(--el-text-color-secondary);
  font-weight: 500;
}

/* 房主徽标：实心房间色，与普通用户拉开层级（房间留言的主人就是 xox 本人） */
.msg-member-tag {
  @extend %mini-pill;

  line-height: 15px;
  color: #fff;
  /* 随行取色：房主房间青、串门成员树莓（见 .msg-row--member-visitor） */
  background: var(--msg-accent, var(--color-rooms));
}

.msg-time {
  flex: none;
  margin-left: auto;
  font-size: var(--msg-font-2xs);
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-placeholder);
}

/* 悬浮快捷操作条：hover 或键盘聚焦时浮在消息行右上角（回复 / 复制 / 删除） */
.msg-actions {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-sm);
  background: var(--el-bg-color);
  box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.14s ease;

  .msg-row.is-compact & {
    top: 5px;
  }
}

.msg-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 6px;
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.14s ease,
    background-color 0.14s ease;

  &:hover {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 10%, transparent);
  }

  &--danger:hover {
    color: var(--el-color-danger);
    background: color-mix(in srgb, var(--el-color-danger) 10%, transparent);
  }
}

.msg-row:hover .msg-actions,
.msg-row:focus-within .msg-actions {
  opacity: 1;
  pointer-events: auto;
}

/* 快捷条落在右上角时刻位：有快捷条的行在 hover/focus 时把时刻让开，避免文字穿帮 */
.msg-row:has(.msg-actions):hover .msg-time,
.msg-row:has(.msg-actions):focus-within .msg-time {
  visibility: hidden;
}

/* 聚合消息的左侧头像占位：保持气泡左对齐，hover 时淡入精简时刻 */
.msg-avatar-spacer {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: fluid(30px, 34px);
  padding-top: 7px;
}

.msg-compact-time {
  font-size: var(--msg-font-2xs);
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-placeholder);
  opacity: 0;
  user-select: none;
  transition: opacity 0.14s ease;
}

.msg-row:hover .msg-compact-time,
.msg-row:focus-within .msg-compact-time {
  opacity: 1;
}

/* 同人连续消息：保留 8px 呼吸间距，同时比换人时的组间留白更紧凑 */
.msg-row.is-compact {
  padding-top: 4px;
  padding-bottom: 4px;
}

@media (prefers-reduced-motion: reduce) {
  .msg-row,
  .msg-compact-time,
  .msg-actions,
  .msg-action-btn {
    transition: none;
  }
}

.msg-bubble {
  display: inline-block;
  /* 封顶 760：超宽屏上聊天区能有 1900px，长消息整行横跨整屏无法阅读；
   * 常规窗口下聊天区不足 760，这里不生效 */
  max-width: min(760px, 100%);
  padding: 7px 12px;
  border-radius: var(--radius-xs) var(--msg-radius) var(--msg-radius) var(--msg-radius);
  font-size: var(--msg-font);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  /* 普通用户正文整梯下移一档，把「正文色」那一格让给成员回复类（见 --msg-reply-ink） */
  color: color-mix(in srgb, var(--el-text-color-regular) 88%, var(--el-text-color-secondary));
  background: var(--el-fill-color-light);
}

.msg-row--gift .msg-bubble {
  color: var(--msg-gift-ink);
  background: color-mix(in srgb, var(--el-color-warning) 14%, transparent);
}

/* 成员（xox）消息整卡提亮：房间页的主角是成员发言，与普通用户气泡拉开层级。
 * 规则放在礼物之后——成员发的礼物/翻牌同样按成员卡呈现（不再染金），
 * 系统通知走居中 pill，不经过这套样式 */
.msg-row--member {
  /* 成员身份色：房主走房间青。串门成员在下面覆写为树莓 */
  --msg-accent: var(--color-rooms);

  .msg-nick {
    color: var(--msg-accent);
  }

  /* 成员（xox）普通文字消息：相比普通用户气泡再微提一层，正文用主色、底色与描边更实。
   * 回复/引用类消息看 .msg-row--member-reply，不套这份强化 */
  .msg-bubble:not(.msg-bubble--media) {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--msg-accent) 14%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--msg-accent) 40%, transparent);
  }
}

/* 串门成员（roleId>1 但不是本房间房主）：身份色换成树莓，房间青留给房主本人。树莓与青接近互补，冷暖分层比蓝/青更稳；
 * 撞直播玫红是刻意的，亮度对齐房主青（白底 2.54:1，房主 2.49:1），不抢视觉也不比房主更重。只改取色变量，昵称 / 气泡 / 徽标同步换色 */
.msg-row--member-visitor {
  --msg-accent: var(--color-member-guest);
}

/* 成员回复/引用类消息：顺着别人话题回的次要消息，比成员原创、也比普通用户发言弱一档
 * （中间色 + 更淡底 + 去掉描边）。字色不再用纯次级灰——那档只有约 3:1，读不清 */
.msg-row--member-reply {
  .msg-nick {
    color: var(--msg-reply-ink);
  }

  .msg-bubble:not(.msg-bubble--media) {
    color: var(--msg-reply-ink);
    background: var(--el-fill-color-lighter);
    box-shadow: none;
  }
}

/* ===== 长文折叠：成员小作文超过 10 行先收起来 ===== */
/* 收起态用 max-height 截断（而非 line-clamp）：scrollHeight 仍报完整内容高度，
 * measureLongText 才能反复量出「超长」而不来回抖动。行数由页面按 COLLAPSE_LINES 注入 */
.msg-text.is-clamped {
  max-height: calc(1.6em * var(--collapse-lines, 10));
  overflow: hidden;
  /* 末行渐隐，提示下面还有内容 */
  mask-image: linear-gradient(180deg, #000 74%, transparent);
}

.msg-text-toggle {
  display: block;
  padding: 2px 0 0;
  border: none;
  font-family: inherit;
  font-size: var(--msg-font-sm);
  line-height: 1.5;
  /* 房间青在浅底上太浅，压深才够读（与礼物金同一套处理） */
  color: color-mix(in srgb, var(--color-rooms) 60%, #000);
  background: none;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

/* ===== 引用块：被回复消息的摘要（昵称 + 内容），只读展示 =====
   颜色编码「被回复的是谁」：房主青 / 串门成员树莓 / 礼物金 / 粉丝品牌紫。
   竖线与昵称共用一套 accent/ink，延续消息行已有的身份色语义（.msg-row--member 等） */
.msg-quote {
  --msg-quote-accent: var(--color-rooms);
  --msg-quote-ink: var(--msg-reply-ink);

  display: flex;
  align-items: baseline;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
  margin-bottom: 4px;
  padding: 3px 10px;
  /* 左侧竖线是引用块的视觉锚点（聊天软件通用语），颜色随被回复方身份 */
  border-left: 2px solid color-mix(in srgb, var(--msg-quote-accent) 55%, transparent);
  border-radius: var(--radius-xs) var(--msg-radius-sm) var(--msg-radius-sm) var(--radius-xs);
  font-size: var(--msg-font-sm);
  line-height: 1.5;
  text-align: left;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-lighter);

  .msg-quote-nick {
    flex: none;
    max-width: 40%;
    overflow: hidden;
    font-weight: 600;
    color: var(--msg-quote-ink);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .msg-quote-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

/* 引用块按被回复方身份取色：与消息行身份色同源，避免「成员」在不同区域两套颜色。
   ink 混黑保证小字号在浅底上过 AA；粉丝昵称本就是品牌紫，保持原色即可。 */
.msg-quote--host {
  --msg-quote-accent: var(--color-rooms);
  --msg-quote-ink: color-mix(in srgb, var(--color-rooms) 55%, #000);
}

.msg-quote--member {
  --msg-quote-accent: var(--color-member-guest);
  --msg-quote-ink: color-mix(in srgb, var(--color-member-guest) 55%, #000);
}

.msg-quote--gift {
  --msg-quote-accent: var(--el-color-warning);
  --msg-quote-ink: var(--msg-gift-ink);
}

.msg-quote--fan {
  --msg-quote-accent: var(--brand-primary);
  --msg-quote-ink: var(--brand-primary);
}

/* ===== 翻牌卡：成员回答（上）+ 粉丝提问（下），中间一条分隔线 =====
   翻牌不是回复某条消息，而是成员对粉丝提问的公开回答，所以不复用引用块：
   自带卡片外壳，回答在上（主内容）、被翻提问在下（完整展开）。 */
.msg-flip {
  display: flex;
  flex-direction: column;
  width: fit-content;
  max-width: 100%;
  overflow: hidden;
  /* 收角一侧与头像同向，其余三面取气泡大档——与同层级的消息气泡对齐 */
  border-radius: var(--radius-xs) var(--msg-radius) var(--msg-radius) var(--msg-radius);
  font-size: var(--msg-font);
  line-height: 1.6;
  text-align: left;
  background: var(--el-fill-color-lighter);
  /* 描边用 inset 阴影而非 border：配合 overflow 裁圆角不会在四角留缺口 */
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-rooms) 24%, transparent);
}

/* 上半：成员的回答（文字 / 语音条 / 视频），整宽展示 */
.msg-flip-answer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  padding: 8px 12px;
  color: var(--el-text-color-primary);

  /* 卡片宽度由内容决定（fit-content），媒体块按百分比铺满时不能再向外撑 */
  video {
    max-width: 100%;
    /* 与卡片同心：外角取同心内角，否则画面圆角会贴着卡片圆角"各转各的" */
    border-radius: var(--msg-radius-inner);
  }
}

.msg-flip-answer-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 下半：被翻的粉丝提问。原样完整展示，不截断；底衬压一档读起来是「背景信息」 */
.msg-flip-ask {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 12px;
  /* 分隔线同样走 inset 阴影：border 会在卡片圆角处被裁出缺口。
   * 颜色取「房间色混进主题描边」，和卡片外圈、提问药丸同一套强调色，明暗主题都稳 */
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--color-rooms) 30%, var(--el-border-color-lighter));
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
}

.msg-flip-ask-tag {
  @extend %mini-pill;

  /* 提问可能占多行，标签始终贴在首行 */
  margin-top: 3px;
  line-height: 15px;
  color: var(--color-rooms);
  background: color-mix(in srgb, var(--color-rooms) 14%, transparent);
}

.msg-flip-ask-text {
  min-width: 0;
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ===== 直播/回放分享卡：竖排小卡（LiveItem 同构）——16:9 封面 + 角标叠封面 + 标题 + 时间/动作 ===== */
.msg-bubble--live {
  padding: 4px;
  background: var(--el-fill-color-light);
}

/* 媒体气泡：去掉外层聊天底框，媒体贴边展示（自带圆角/底色） */
.msg-bubble--media {
  padding: 0;
  background: none;
}

.msg-image {
  display: block;
  /* 宽高由组件按原图算定（见 PreviewImage 的 boxStyle）；这两行只兜窄窗与超限 */
  max-width: min(240px, 100%);
  max-height: 280px;
  border-radius: var(--msg-radius);
  /* 加载前/透明图的底色，避免空白一块再突然出图 */
  background: var(--el-fill-color-light);
  cursor: zoom-in;
}

.msg-video {
  display: block;
  /* 默认 16:9 预留兜底；bodys 带真实 w/h 时 videoBoxStyle 覆盖为真实比例
     （竖屏高度封顶）——加载前后高度都不变，滚动不抖动 */
  width: min(280px, 100%);
  aspect-ratio: 16 / 9;
  border-radius: var(--msg-radius);
  background: #000;
}

/* 语音条附带的正文（语音回复的回复语等） */

.msg-media-text {
  margin: 6px 0 0;
  font-size: var(--msg-font);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--el-text-color-regular);
}

/* 系统通知（禁言 / 关闭房间聊天）：居中弱化小药丸，不占头像位 */
.msg-row--system {
  justify-content: center;
  padding: 4px 0;
}

.msg-system-pill {
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  font-size: var(--msg-font-xs);
  color: var(--el-text-color-placeholder);
  background: var(--el-fill-color-lighter);
}

/* 日期分隔线：居中药丸（.msg-scroll 非 flex 容器，用 fit-content + auto margin 居中） */
.msg-date-pill {
  width: fit-content;
  padding: 2px 10px;
  margin: fluid(8px, 10px) auto fluid(3px, 4px);
  border-radius: var(--radius-pill);
  font-size: var(--msg-font-xs);
  color: var(--el-text-color-placeholder);
}

/* 未读分割线：两侧细线夹一行品牌色文案（flex 撑满行宽，线自动延伸）。
 * 比日期药丸更强——它回答的是「从哪里开始是新消息」，是进房后第一眼要找的东西 */
.msg-unread-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: fluid(10px, 14px) 0 fluid(5px, 6px);
  font-size: var(--msg-font-xs);
  line-height: 1;
  color: var(--brand-primary, var(--el-color-primary));

  &::before,
  &::after {
    content: '';
    flex: 1;
    height: 1px;
    background: rgba(var(--brand-rgb), 0.28);
  }
}

/* 等级徽章：金色语义对齐弹幕气泡的 Lv；房主标签与等级互斥，不并存 */
.msg-level {
  @extend %mini-pill;

  padding: 0 6px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--el-color-warning);
  background: var(--el-color-warning-light-9);
  box-shadow: inset 0 0 0 1px var(--el-color-warning-light-5);
}

/* ===== 新消息到达：一次性高亮（只贴底时挂上）=====
 * 底色渐隐 + 左侧细条，一眼看出「刚进来这几条」；上翻浏览时不挂，交给浮标计数。prefers-reduced-motion 下动画关掉、退化为静态细条 */
.msg-row.is-arriving {
  animation: msg-arrive-flash var(--arrive-flash) ease-out both;
}

.msg-row.is-arriving::before {
  content: '';
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: -7px;
  width: 2px;
  border-radius: var(--radius-pill);
  background: var(--color-rooms);
  animation: msg-arrive-bar var(--arrive-flash) ease-out both;
}

@keyframes msg-arrive-flash {
  from {
    background-color: color-mix(in srgb, var(--color-rooms) 13%, transparent);
  }

  to {
    background-color: transparent;
  }
}

@keyframes msg-arrive-bar {
  0% {
    opacity: 0;
    transform: scaleY(0.4);
  }

  22% {
    opacity: 1;
    transform: none;
  }

  100% {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .msg-row.is-arriving,
  .msg-row.is-arriving::before {
    animation: none;
  }
}

/* 上翻历史时收到新消息的浮标：悬在聊天区右下角 */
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

/* 未读浮标指向分割线（向上）：与上面同款 ArrowRight，反向旋转。
 * 同特异度，必须定义在 .new-msg-float 之后才生效 */
.new-msg-float--up .el-icon {
  transform: rotate(-90deg);
}

/* 浮标出入场：与 BackTopButton 同款的下沉淡入淡出；reduced-motion 下瞬切 */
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

.msg-empty,
.main-placeholder {
  @extend %empty-block;

  gap: 8px;
  color: var(--el-text-color-placeholder);

  p {
    margin: 0;
    font-size: 13px;
  }
}

.main-foot {
  flex: none;
  padding: 8px var(--chat-pad-x) calc(8px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--el-border-color-lighter);
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

/* 头部队伍徽标本体在 components/rooms/TeamBadge.vue（三处共用），
   这里只负责它在名字行里的落位与收缩 */
.main-head-team {
  display: flex;
  flex: 0 1 auto;
  min-width: 0;

  :deep(.team-badge) {
    max-width: 96px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

.room-temp-tag {
  @extend %soft-tag;

  --tag-color: var(--color-rooms);
}
</style>

<style lang="scss">
/* 非 scoped：页面不可见（窗口隐藏或切去其他页）时暂停左列条目的动效。
   条目已抽成 components/rooms/RoomListItem.vue，scoped 规则跨不过组件边界，
   而这里表达的是「整页暂停」这种页面级状态，故单独用非 scoped 块承载。 */
.rooms-page.is-paused {
  .room-live-badge,
  .room-live-badge::after,
  .room-eq i {
    animation-play-state: paused;
  }
}

/* 消息字号弹层：内容由 el-popover teleport 到 body，scoped 规则够不着，故放非 scoped 块。
   每档的 Aa 直接按该档 px 渲染，点之前就能看出差别 */
.msg-font-popper.el-popover.el-popper {
  padding: 6px;
}

.msg-font-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.msg-font-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: var(--radius-xs);
  font-family: inherit;
  font-size: var(--msg-font-2xs);
  color: var(--el-text-color-regular);
  text-align: left;
  background: none;
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color-light);
  }

  &.is-active {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  }
}

/* 样例字：固定列宽让三档的文字起始对齐，字重拉开一眼可辨 */
.msg-font-sample {
  flex: none;
  width: 26px;
  font-weight: 600;
  line-height: 1.3;
}

.msg-font-name {
  flex: 1;
}

.msg-font-px {
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

/* 弹层里的样例字不受当前档位影响：它们要展示的是「选了会变成多大」 */
.msg-font-item.is-active .msg-font-px {
  color: inherit;
}
</style>
