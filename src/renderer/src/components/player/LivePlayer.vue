<script setup lang="ts">
import type { BilibiliRoomHint } from '@common/bilibili-rooms'
import type { LiveSource } from '@common/float-window'
import type { PopupSelectOption } from '@renderer/components/player/PlayerPopupSelect.vue'
import type { LiveResultView } from '@renderer/services/live-result'
import type { LiveAnnouncement, PocketCohostUser, PocketRankUser } from '@renderer/utils/pocket-chat-message'
import { formatBilibiliQnLabel } from '@common/bilibili-rooms'
import { POCKET_DANMAKU_MAX_LENGTH } from '@common/live-danmaku'
import { pocketAccountKey } from '@common/pocket-accounts'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useLiveDanmakuCompose } from '@renderer/composables/live/use-live-danmaku-compose'
import { useLiveRecovery } from '@renderer/composables/live/use-live-recovery'
import { useBilibiliRoom } from '@renderer/composables/use-bilibili-room'
import { useDanmakuLayer } from '@renderer/composables/use-danmaku-layer'
import { useLiveDanmaku } from '@renderer/composables/use-live-danmaku'
import { useLivePanelVisibility } from '@renderer/composables/use-live-panel-visibility'
import { useLivePlayer } from '@renderer/composables/use-live-player'
import { useLiveSession } from '@renderer/composables/use-live-session'
import useMediaDownload from '@renderer/composables/use-media-download'
import { useMediaShortcuts } from '@renderer/composables/use-media-shortcuts'
import { useOnlinePoll } from '@renderer/composables/use-online-poll'
import { usePlayerControlsVisibility } from '@renderer/composables/use-player-controls-visibility'
import { useSleepBlocker } from '@renderer/composables/use-sleep-blocker'
import { useVideoRotation } from '@renderer/composables/use-video-rotation'
import EventBus from '@renderer/services/event-bus'
import { loadLiveResult } from '@renderer/services/live-result'
import { danmakuDisplay, ensureDanmakuDisplay } from '@renderer/stores/danmaku-display'
import { danmakuPlacement, ensureDanmakuPlacement, setDanmakuPlacement } from '@renderer/stores/danmaku-placement'
import { useLiveStatusStore } from '@renderer/stores/live-status'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { isBilibiliQnUnavailable, isLiveEndedMessage, isLiveRemovedMessage, resolveRecordSourceUrl } from '@renderer/utils/live-stream'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { flushPlayDuration, markPlayDurationStarted } from '@renderer/utils/play-duration'
import { formatMediaTime } from '@renderer/utils/time-format'
import { trackEvent } from '@renderer/utils/umami'
import { useDocumentVisibility, useEventListener, useIntervalFn } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import LiveDanmakuStream from './LiveDanmakuStream.vue'
import LiveEndOverlay from './LiveEndOverlay.vue'
import LiveEntryEffectBanner from './LiveEntryEffectBanner.vue'
import LiveGiftEffectOverlay from './LiveGiftEffectOverlay.vue'
import LiveGiftPanel from './LiveGiftPanel.vue'
import LiveRankPanel from './LiveRankPanel.vue'
import MiniControls from './MiniControls.vue'
import PlayerLoading from './PlayerLoading.vue'
import PlayerPopupSelect from './PlayerPopupSelect.vue'
import RadioStage from './RadioStage.vue'
import RotationControls from './RotationControls.vue'

const props = withDefaults(defineProps<{
  liveId: string
  /** 开演时间（毫秒时间戳），用于计算已播时长 */
  startTime: number
  /** 1=视频直播（走 <video>），其它=电台（纯音频，走 RadioStage 的 <audio>） */
  liveType: number
  liveMode: number
  /** 数据源：user=用户直播(getLiveOne)，open=开放公演(getOpenLiveOne)，bilibili=B 站关注直播间 */
  source?: LiveSource
  /** open 模式下的顶部头像（公演封面，完整 URL） */
  avatarUrl?: string
  /** 首帧加载态封面兜底（相对路径或完整 URL） */
  coverUrl?: string
  /** 紧凑模式：隐藏次要信息，适配小尺寸独立播放窗 */
  compact?: boolean
  /** 该公演在 B 站直播间的匹配线索（公演名 / 团体 / 队伍）；缺省 = 个人直播，不显示弹幕入口 */
  bilibiliHint?: BilibiliRoomHint
  /** source=bilibili 时对应的 B 站房间号（弹幕与播放共用，跳过标题匹配） */
  bilibiliRoomId?: number
  /** 主播/房间显示名：B 站关注源没有 48 详情，用作 realName 兜底（结束卡/埋点） */
  nickname?: string
}>(), {
  source: 'user',
  avatarUrl: '',
  coverUrl: '',
  compact: false,
  nickname: '',
})

const emit = defineEmits<{
  close: []
  avatar: [url: string]
  aspect: [aspect: number]
  playing: [playing: boolean]
  source: [url: string]
  announcement: [announcement: LiveAnnouncement | null]
}>()

const nativeVideo = ref<HTMLVideoElement | null>(null)
const nativeAudio = ref<HTMLAudioElement | null>(null)
const videoBoxRef = ref<HTMLElement | null>(null)
const mediaLoading = ref(true)
// 下播结束态：停流后画面切复盘卡片，用户点关闭才关窗
const liveEnded = ref(false)
/** 复盘数据（live/result）；null = 没拉到（未登录 / 接口失败），结束卡降级简版 */
const liveResult = ref<LiveResultView | null>(null)
const isManuallyUnmounted = ref(false)

let livePlayTracked = false
let sessionStartedAt = 0
let liveEndTracked = false

type LiveEndBy = 'detail' | 'error' | 'list' | 'push' | 'removed'

function trackLiveEnded(by: LiveEndBy) {
  if (liveEndTracked)
    return
  liveEndTracked = true
  trackEvent('live:end', { by, auth: pocketAuthState.value.loggedIn ? 'in' : 'guest', source: props.source })
}

const isRadio = computed(() => props.liveType !== 1)

function closeUnavailableLive() {
  debugLog('live', `①直播:直播反馈不可用，关闭浮窗（liveId=${props.liveId}）`)
  trackLiveEnded('removed')
  ElMessage.error('直播不存在')
  EventBus.emit('live-unavailable', props.liveId)
  emit('close')
}

function finishLiveEnded(by: Exclude<LiveEndBy, 'removed'>) {
  if (liveEnded.value || isManuallyUnmounted.value)
    return
  trackLiveEnded(by)
  void enterLiveEnded()
}

const { acquire: acquireSleepBlocker, release: releaseSleepBlocker } = useSleepBlocker()

const {
  rotationAngle,
  videoRect,
  videoWrapperStyle,
  videoStyle,
  rotateHint,
  shortcutHint,
  rotateLeft,
  rotateRight,
  resetRotation,
  onBoxDblClick,
  isFullscreen,
  toggleFullscreen,
  playing,
  muted,
  volume,
  togglePlay,
  toggleMute,
  applySavedVolume,
  onVolumeSliderInput,
  adjustVolume,
  VOLUME_STEP,
  onVolumeChange,
  updateVideoDimensions,
} = useVideoRotation({
  videoBoxRef,
  getMedia: () => (isRadio.value ? nativeAudio.value : nativeVideo.value),
  getVideo: () => nativeVideo.value,
  isRadio,
  onAspect: aspect => emit('aspect', aspect),
})

watch(playing, value => emit('playing', value))

// ── 弹幕（双源按直播类型分流）────────────────────────────────────
const bilibiliHint = computed(() => (props.source === 'open' ? props.bilibiliHint : undefined))
const { roomId: bilibiliRoomId, exhausted: danmakuRoomExhausted } = useBilibiliRoom({
  hint: () => bilibiliHint.value,
  enabled: () => props.source === 'open' && !!bilibiliHint.value && !liveEnded.value && !isManuallyUnmounted.value,
})
const danmakuRoomId = computed(() => (props.source === 'bilibili' ? props.bilibiliRoomId : bilibiliRoomId.value))
const danmakuEnabled = ref(true)
void ensureDanmakuPlacement()
void ensureDanmakuDisplay()

// ── 已播时长与在线人数 ────────────────────────────────────────────
const elapsedTime = ref(0)
const elapsedTimer = useIntervalFn(() => {
  elapsedTime.value = Date.now() - props.startTime
}, 1000, { immediate: false, immediateCallback: true })
const liveElapsedText = computed(() => formatMediaTime(Math.max(0, Math.floor(elapsedTime.value / 1000))))

const onlineNum = ref(0)
const liveAllMoney = ref(0)

// 前置句柄解除 session / player / danmaku 对 recovery、compose 的初始化环引用
let recoveryHandle: ReturnType<typeof useLiveRecovery> | null = null
let composeHandle: ReturnType<typeof useLiveDanmakuCompose> | null = null

// ── 直播会话 ─────────────────────────────────────────────────────
const session = useLiveSession({
  liveId: () => props.liveId,
  source: () => props.source,
  bilibiliHint: () => bilibiliHint.value,
  bilibiliRoomId: () => props.bilibiliRoomId,
  nickname: () => props.nickname,
  avatarUrl: () => props.avatarUrl,
  coverUrl: () => props.coverUrl,
  isRadio: () => isRadio.value,
  isDisposed: isManuallyUnmounted,
  onAvatar: avatarUrl => emit('avatar', avatarUrl),
  onOnlineNum: (num) => {
    onlineNum.value = num
  },
  onEnded: by => finishLiveEnded(by),
  onUnavailable: closeUnavailableLive,
  onSessionError: (error) => {
    debugLog('live', `①直播:首次详情获取失败 ${error}`)
    if (props.source === 'bilibili') {
      recoveryHandle?.scheduleSessionRetry(error)
      return
    }
    recoveryHandle?.markLoadFailed('detail')
  },
  onBeforeRebuild: () => recoveryHandle?.rebuildMedia(),
  onSessionStart: beginSession,
})

const { announcement } = session.notice
const { localPlaybackUrl, coverImage, realName, carousels, carouselTime, chatroomId, ownerUserId, activeRtmpUrl } = session
const { activeStreamSource, activeBilibiliQn, activeBilibiliQualities, bilibiliMaxAvailableQn, preferredBilibiliQn, switchBilibiliQuality } = session

watch(announcement, (value: LiveAnnouncement | undefined) => emit('announcement', value ?? null), { immediate: true })

// ── mpegts 播放器与恢复状态机 ─────────────────────────────────────
const player = useLivePlayer({
  getMedia: () => (isRadio.value ? nativeAudio.value : nativeVideo.value),
  isRadio: () => isRadio.value,
  isDisposed: () => isManuallyUnmounted.value,
  mediaLoading,
  onCanPlay: onPlayerCanPlay,
  onLoadedMetadata: () => updateVideoDimensions(),
  onError: (reason, isNetwork) => recoveryHandle?.handleStreamError(reason, isNetwork),
})

const { refreshLiveStatus } = useLiveStatusStore()
const recovery = useLiveRecovery({
  liveId: () => props.liveId,
  source: () => props.source,
  bilibiliRoomId: () => props.bilibiliRoomId,
  realName,
  chatroomId,
  activeRtmpUrl,
  preferredBilibiliQn,
  activeStreamSource,
  mediaLoading,
  liveEnded,
  isDisposed: isManuallyUnmounted,
  session,
  player,
  refreshLiveStatus,
  onEnded: by => finishLiveEnded(by),
  onUnavailable: closeUnavailableLive,
  releaseSleepBlocker,
})
recoveryHandle = recovery

const { retry, loadFailed, loadFailure, loadingView, retryAfterStall, handleLiveRestream, mountPlayer } = recovery

function beginSession() {
  debugLog('live', `①直播会话开始（liveId=${props.liveId}, source=${props.source}），复位 loading 与重试计数`)
  sessionStartedAt = performance.now()
  mediaLoading.value = true
  retry.reset()
  liveEndTracked = false
}

function onPlayerCanPlay() {
  debugLog('live', '①直播:播放就绪（canplay），复位恢复态与重试预算')
  perfLog('live-canplay', {
    liveId: props.liveId,
    source: props.source,
    liveType: props.liveType,
    first: !livePlayTracked,
    ms: sessionStartedAt > 0 ? Math.round(performance.now() - sessionStartedAt) : 0,
    retries: retry.retryCount.value,
    streamSource: activeStreamSource.value,
  })
  recovery.resetOnCanPlay()
  if (!livePlayTracked) {
    livePlayTracked = true
    markPlayDurationStarted()
    trackEvent('live:play', {
      starName: realName.value,
      media: isRadio.value ? 'radio' : 'video',
      source: props.source === 'open' ? 'open' : props.source === 'bilibili' ? 'bilibili' : 'user',
      stream: activeStreamSource.value,
    })
  }
  void acquireSleepBlocker()
  applySavedVolume()
  if (!isRadio.value)
    updateVideoDimensions()
}

// ── 源角标与 B 站画质选单 ─────────────────────────────────────────
const streamSourceLabel = computed(() => {
  if (props.source === 'bilibili')
    return 'Bilibili'
  if (props.source !== 'open')
    return ''
  return activeStreamSource.value === 'bilibili' ? 'B 站源' : '48 源'
})
const streamQualityLabel = computed(() => {
  if (activeStreamSource.value !== 'bilibili' || !activeBilibiliQn.value)
    return ''
  return formatBilibiliQnLabel(activeBilibiliQn.value)
})
const qualitySelectRef = ref<InstanceType<typeof PlayerPopupSelect> | null>(null)
const qualitySwitching = ref(false)
const showQualityMenu = computed(() => activeStreamSource.value === 'bilibili' && !!streamQualityLabel.value && activeBilibiliQualities.value.length > 0)

function isQualityUnavailable(qn: number) {
  return isBilibiliQnUnavailable(qn, bilibiliMaxAvailableQn.value)
}

const qualityPopupOptions = computed<PopupSelectOption[]>(() => [
  { key: 'auto', label: '自动', current: preferredBilibiliQn.value === null },
  ...activeBilibiliQualities.value.map(item => ({
    key: item.qn,
    label: item.label,
    current: preferredBilibiliQn.value === item.qn,
    disabled: isQualityUnavailable(item.qn),
    title: isQualityUnavailable(item.qn) ? '当前不可用' : undefined,
  })),
])

async function selectQuality(key: string | number) {
  const qn = key === 'auto' ? null : Number(key)
  if (qualitySwitching.value || !showQualityMenu.value)
    return
  if (qn !== null && isQualityUnavailable(qn))
    return
  if (preferredBilibiliQn.value === qn && activeBilibiliQn.value)
    return
  qualitySwitching.value = true
  mediaLoading.value = true
  try {
    const switched = await switchBilibiliQuality(qn)
    if (!switched)
      mediaLoading.value = false
    trackEvent('live:quality', {
      qn: qn ?? 'auto',
      result: switched ? 'ok' : 'canceled',
      ...(switched && activeBilibiliQn.value !== null ? { actual: activeBilibiliQn.value } : {}),
    })
  }
  catch (err: any) {
    mediaLoading.value = false
    ElMessage.error(err?.message || '切换画质失败，请稍后重试')
    trackEvent('live:quality', { qn: qn ?? 'auto', result: 'fail' })
  }
  finally {
    qualitySwitching.value = false
  }
}

// 复制入口：个人/公演用原始 RTMP；B 站关注源给房间页地址；下播后一并清空
watch(
  [activeRtmpUrl, liveEnded],
  ([url, ended]) => {
    if (props.source === 'bilibili' && props.bilibiliRoomId) {
      emit('source', ended ? '' : `https://live.bilibili.com/${props.bilibiliRoomId}`)
      return
    }
    emit('source', ended ? '' : url)
  },
  { immediate: true },
)

// ── 弹幕订阅与榜单数据 ────────────────────────────────────────────
const pocketChatroomId = computed(() =>
  props.source === 'user' && pocketAuthState.value.loggedIn ? chatroomId.value : '')
const hasDanmakuRoom = computed(() => danmakuRoomId.value !== undefined || !!pocketChatroomId.value)
const danmakuLoginRequired = computed(() => props.source === 'user' && !pocketAuthState.value.loggedIn)
const showDanmaku = computed(() => hasDanmakuRoom.value && danmakuEnabled.value)
const danmakuRoomMissing = computed(() =>
  props.source === 'open'
  && !!props.bilibiliHint
  && danmakuRoomExhausted.value
  && danmakuRoomId.value === undefined
  && !liveEnded.value)

const rankUsers = ref<PocketRankUser[]>([])
const cohostUsers = ref<PocketCohostUser[]>([])
/** 数据源偏好放在父组件：重建流（mediaLoading=true）会卸载 LiveRankPanel，用户选择不该被重置 */
const panelSource = ref<'rank' | 'cohost'>('cohost')
watch(() => cohostUsers.value.length, (len, prev) => {
  if (!len || !prev)
    panelSource.value = 'cohost'
})
const rankVisible = useLivePanelVisibility(props.compact)
const activePanelLabel = ref('互动榜')
const hasPanelUsers = computed(() => rankUsers.value.length > 0 || cohostUsers.value.length > 0)
/** 全屏礼物特效层（队列在组件内串行播放）；onGiftEffect 回调经它入队 */
const giftEffectRef = ref<InstanceType<typeof LiveGiftEffectOverlay> | null>(null)
/** 进场特效横幅层（队列在组件内串行播放）；onEntryEffect 回调经它入队 */
const entryEffectRef = ref<InstanceType<typeof LiveEntryEffectBanner> | null>(null)

const { danmakuItems, danmakuHistory, stop: stopDanmaku, sendBarrage, pocketStatus, setTrimAllowed } = useLiveDanmaku({
  roomId: () => danmakuRoomId.value,
  liveId: () => props.liveId,
  pocketRoomId: () => pocketChatroomId.value,
  enabled: () => true,
  onAnnouncement: session.notice.fromChat,
  onPocketReconnected: session.refreshLiveRoom,
  onRank: (users) => {
    rankUsers.value = users
    debugLog('rankUsers', users)
  },
  onCohost: (users) => {
    cohostUsers.value = users
    debugLog('cohostUsers', users)
  },
  onGiftEffect: effect => giftEffectRef.value?.enqueue(effect),
  onEntryEffect: event => entryEffectRef.value?.enqueue(event),
  onLiveUpdate: ({ online, allMoney }) => {
    if (online !== undefined && online > 0)
      onlineNum.value = online
    if (allMoney !== undefined)
      liveAllMoney.value = allMoney
  },
  onDisableSpeak: notice => void composeHandle?.handleDisableSpeak(notice),
  onLiveEnd: closeLiveEnded,
  onLiveRestream: handleLiveRestream,
})

function getDanmakuItems() {
  return danmakuItems.value
}

function getDanmakuHistory() {
  return danmakuHistory.value
}

const danmakuExpanded = ref(false)
function setDanmakuExpanded(next: boolean) {
  if (next && !showDanmaku.value)
    return
  if (danmakuExpanded.value === next)
    return
  if (next)
    trackEvent('danmaku:mode')
  danmakuExpanded.value = next
}

// ── 礼物面板 ─────────────────────────────────────────────────────
const canGift = computed(() => props.source === 'user' && pocketAuthState.value.loggedIn && !liveEnded.value && !loadFailed.value)
const giftAccount = computed(() => pocketAccountKey(pocketAuthState.value))
const giftPanel = ref<InstanceType<typeof LiveGiftPanel>>()
const giftOpen = ref(false)
watch([giftAccount, () => props.liveId], () => {
  giftOpen.value = false
}, { flush: 'sync' })
watch(canGift, (allowed) => {
  if (!allowed && !giftPanel.value?.hasOrder)
    giftOpen.value = false
}, { flush: 'sync' })

// ── 弹幕输入与禁言门控 ────────────────────────────────────────────
const compose = useLiveDanmakuCompose({
  source: () => props.source,
  ownerUserId,
  pocketChatroomId,
  realName,
  danmakuEnabled,
  liveEnded,
  loadFailed,
  isDisposed: isManuallyUnmounted,
  pocketStatus,
  sendBarrage,
  isGiftSending: () => !!giftPanel.value?.sending,
  closeGiftPanel: () => { giftOpen.value = false },
  refreshDetailAfterMute: async () => {
    const data = await session.fetchLiveDetail()
    if (isManuallyUnmounted.value || liveEnded.value)
      return
    session.applyLiveDetail(data)
  },
  onCloseWindow: () => emit('close'),
})
composeHandle = compose

const { composing, draft, sending, roomMuted, canSendDanmaku, danmakuComposeOpen, toggleDanmakuCompose, prefillDanmakuCompose, onComposeEnter, submitDanmaku } = compose

function toggleDanmaku() {
  if (danmakuLoginRequired.value) {
    ElMessage.info('登录后接收直播互动消息')
    return
  }
  danmakuEnabled.value = !danmakuEnabled.value
  if (!danmakuEnabled.value) {
    composing.value = false
    danmakuExpanded.value = false
  }
}

function toggleGiftPanel() {
  if (giftPanel.value?.sending)
    return
  composing.value = false
  giftOpen.value = !giftOpen.value
}

// ── 无操作自动隐藏控件 ────────────────────────────────────────────
const {
  controlsVisible,
  cursorHidden,
  reveal: revealControls,
  onControlEnter,
  onControlLeave,
  onContainerLeave,
} = usePlayerControlsVisibility({
  isFullscreen,
  keepVisible: () => !playing.value || giftOpen.value || danmakuComposeOpen.value || danmakuExpanded.value || mediaLoading.value || liveEnded.value,
})

function onActionsFocusOut(event: FocusEvent) {
  const container = event.currentTarget as HTMLElement | null
  const next = event.relatedTarget as Node | null
  if (!container || !next || !container.contains(next))
    onControlLeave()
}

const {
  fontSize: danmakuFontSize,
  position: danmakuPosition,
  topLeft: rankPosition,
  canFloatLeft: canFloatDanmaku,
  floating: danmakuFloating,
} = useDanmakuLayer({
  videoRect: () => videoRect.value,
  compact: () => props.compact,
  fullscreen: () => isFullscreen.value,
  placement: () => danmakuPlacement.value,
  controlsVisible: () => controlsVisible.value,
  maxWidth: () => (props.source === 'open' || props.source === 'bilibili' ? '33vw' : undefined),
  extraBottom: () => (composing.value && danmakuEnabled.value ? 'var(--dm-compose-clearance)' : undefined),
})

function toggleDanmakuPlacement() {
  const next = danmakuFloating.value ? 'video' : 'left'
  void setDanmakuPlacement(next)
  trackEvent('danmaku:placement', { placement: next })
}

function onVideoPointerDown(event: PointerEvent) {
  revealControls()
  const target = event.target as HTMLElement | null
  if (giftOpen.value && !giftPanel.value?.sending && !target?.closest('.gift-panel, .gift-toggle'))
    giftOpen.value = false
  if (danmakuExpanded.value && !target?.closest('.live-danmaku__box, .mini-controls, .player-actions, .danmaku-compose'))
    danmakuExpanded.value = false
  if (!danmakuComposeOpen.value)
    return
  if (target?.closest('.danmaku-compose, .mini-controls, .player-actions, .live-danmaku'))
    return
  composing.value = false
}

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing)
    return
  if (event.key === 'Escape' && danmakuExpanded.value)
    danmakuExpanded.value = false
})

watch(shortcutHint, (hint) => {
  if (hint)
    revealControls()
})

watch(nativeAudio, (el) => {
  if (el)
    applySavedVolume(el)
})

// ── 游客在线人数轮询 ──────────────────────────────────────────────
const documentVisibility = useDocumentVisibility()
useOnlinePoll({
  enabled: () => props.source === 'user'
    && !pocketAuthState.value.loggedIn
    && !liveEnded.value
    && !isManuallyUnmounted.value
    && documentVisibility.value === 'visible',
  fetchOnline: async () => (await session.fetchLiveDetail({ silent: true })).onlineNum,
  onOnline: (num) => {
    onlineNum.value = num
  },
  onError: error => debugLog('live', `①直播:游客在线人数刷新失败（静默，下次轮询再试） ${error}`),
})

// ── 下播结束态 ───────────────────────────────────────────────────
async function enterLiveEnded() {
  if (liveEnded.value)
    return
  liveEnded.value = true
  composing.value = false
  debugLog('live', `①直播:进入结束态（liveId=${props.liveId}），停流并拉复盘`)
  elapsedTimer.pause()
  recovery.stopStallTimer()
  retry.reset()
  stopDanmaku()
  session.stopStreamNow()
  player.destroyPlayer()
  player.resetMediaElement()
  releaseSleepBlocker()
  mediaLoading.value = false
  EventBus.emit('live-unavailable', props.liveId)
  if (!pocketAuthState.value.loggedIn) {
    debugLog('live', '①直播:未登录，跳过复盘拉取，展示简版结束卡')
    return
  }
  try {
    const result = await loadLiveResult(props.liveId)
    if (isManuallyUnmounted.value)
      return
    liveResult.value = result
  }
  catch (error) {
    debugLog('live', `①直播:复盘拉取失败，降级简版结束卡 ${error}`)
  }
}

function closeLiveEnded() {
  debugLog('live', `①直播:收到 CLOSELIVE，直播结束（liveId=${props.liveId}）`)
  finishLiveEnded('push')
}

// ── 录制 ─────────────────────────────────────────────────────────
const { running: recording, busy: recordBusy, onActionClick: onRecordClick } = useMediaDownload({
  kind: 'record',
  liveId: () => props.liveId,
  getRealName: () => realName.value,
  startTime: () => props.startTime,
  ext: () => 'flv',
  separator: () => ' ',
  getUrl: async () => {
    if (props.source === 'bilibili')
      return null
    try {
      const detail = await session.fetchLiveDetail()
      return resolveRecordSourceUrl(detail, props.source)
    }
    catch (error) {
      debugLog('live', `①直播:获取录制源地址失败 ${error}`)
      if (error instanceof Error && (isLiveEndedMessage(error.message) || isLiveRemovedMessage(error.message)))
        return ''
      return null
    }
  },
})

// ── 键盘快捷键 ───────────────────────────────────────────────────
useMediaShortcuts({
  getMedia: () => null,
  actions: {
    toggleMute,
    toggleFullscreen,
    rotateLeft: () => {
      if (!isRadio.value)
        rotateLeft()
    },
    rotateRight: () => {
      if (!isRadio.value)
        rotateRight()
    },
    resetRotation: () => {
      if (!isRadio.value)
        resetRotation()
    },
    volumeUp: () => adjustVolume(VOLUME_STEP),
    volumeDown: () => adjustVolume(-VOLUME_STEP),
  },
})

async function resumeLive() {
  if (isManuallyUnmounted.value)
    return
  await acquireSleepBlocker()
  elapsedTimer.resume()
  if (player.hasPlayer())
    player.play()
  else if (localPlaybackUrl.value)
    mountPlayer(localPlaybackUrl.value)
  else
    await session.getLiveOne()
}

let playerWatchStopHandle: (() => void) | null = null
let livePerfSampler: ReturnType<typeof startPerfSampler> | null = null

onMounted(() => {
  livePerfSampler = startPerfSampler('live-player', {
    enabled: () => !liveEnded.value && !isManuallyUnmounted.value,
    extra: () => {
      const media = (isRadio.value ? nativeAudio.value : nativeVideo.value) as HTMLMediaElement | null
      const quality = nativeVideo.value?.getVideoPlaybackQuality?.()
      const buffered = media?.buffered
      const bufferAhead = media && buffered && buffered.length
        ? Math.max(0, buffered.end(buffered.length - 1) - media.currentTime)
        : 0
      return {
        liveId: props.liveId,
        source: props.source,
        liveType: props.liveType,
        loading: mediaLoading.value,
        paused: media?.paused ?? true,
        readyState: media?.readyState ?? -1,
        bufferAhead: Number(bufferAhead.toFixed(2)),
        dropped: quality?.droppedVideoFrames ?? 0,
        totalFrames: quality?.totalVideoFrames ?? 0,
        rate: media?.playbackRate ?? 1,
        retries: retry.retryCount.value,
        bubbles: danmakuItems.value.length,
      }
    },
  })
  playerWatchStopHandle = watch(
    () => localPlaybackUrl.value,
    (newPath) => {
      if (isManuallyUnmounted.value)
        return
      mountPlayer(newPath)
    },
    { immediate: true },
  )

  void resumeLive()
})

onUnmounted(() => {
  livePerfSampler?.stop()
  livePerfSampler = null
  session.dispose()
  recovery.disposeRecovery()
  elapsedTimer.pause()
  if (playerWatchStopHandle) {
    playerWatchStopHandle()
    playerWatchStopHandle = null
  }
  player.destroyPlayer()
  player.resetMediaElement()
  flushPlayDuration()
  releaseSleepBlocker()
})
</script>

<template>
  <div class="live-player">
    <div
      ref="videoBoxRef"
      class="video-box"
      :class="{ 'video-box-background': !isRadio, 'is-cursor-hidden': cursorHidden }"
      @pointermove="revealControls"
      @pointerleave="onContainerLeave"
      @pointerdown="onVideoPointerDown"
      @dblclick="onBoxDblClick"
    >
      <RadioStage
        v-if="isRadio"
        :carousels="carousels"
        :interval="carouselTime"
        autoplay
        @audio="nativeAudio = $event"
        @play="playing = true"
        @pause="playing = false"
        @volumechange="onVolumeChange"
      />
      <div v-else class="video-wrapper" :style="videoWrapperStyle">
        <video
          ref="nativeVideo"
          autoplay
          class="video-player"
          :class="{ 'media-hidden': mediaLoading }"
          :style="videoStyle"
          :poster="coverImage"
          @play="playing = true"
          @pause="playing = false"
          @volumechange="onVolumeChange"
        />
      </div>

      <!-- 直播弹幕（B 站公演源 + 口袋互动消息）：常驻可滚动列表，与 video-wrapper 同级，不参与画面旋转 -->
      <LiveDanmakuStream
        :get-items="getDanmakuItems"
        :visible="showDanmaku && !mediaLoading && !liveEnded"
        :expanded="danmakuExpanded"
        :get-all-entries="getDanmakuHistory"
        :compact="compact"
        :plain="danmakuFloating"
        :can-compose="canSendDanmaku && !roomMuted"
        :show-badges="danmakuDisplay.danmakuShowBadges"
        :show-skins="danmakuDisplay.danmakuShowSkins"
        :font-size="danmakuFontSize"
        :position="danmakuPosition"
        @trim-change="setTrimAllowed"
        @prefill="prefillDanmakuCompose"
        @expand="setDanmakuExpanded(true)"
        @collapse="setDanmakuExpanded(false)"
      />

      <!-- 进场特效横幅层（PAG 横幅，从窗口右上角 1/4 高度处飞入；pointer-events:none） -->
      <LiveEntryEffectBanner
        ref="entryEffectRef"
        :enabled="showDanmaku && !mediaLoading && !liveEnded && danmakuDisplay.danmakuShowEntryEffects"
        :compact="compact"
      />

      <!-- 全屏礼物特效层（PAG 动画，盖过弹幕、低于控制条；pointer-events:none，不挡操作） -->
      <LiveGiftEffectOverlay
        ref="giftEffectRef"
        :enabled="!mediaLoading && !liveEnded && danmakuDisplay.danmakuShowGiftEffects"
      />

      <!-- 弹幕输入条：展开时压在控制条上方，气泡层随之抬起 -->
      <div v-if="danmakuComposeOpen" class="danmaku-compose">
        <input
          :ref="(el) => { compose.inputRef.value = el as HTMLInputElement | null }"
          v-model="draft"
          class="danmaku-compose__input"
          type="text"
          :maxlength="POCKET_DANMAKU_MAX_LENGTH"
          :placeholder="pocketStatus === 'connected' ? '发条弹幕，和大家聊聊' : '互动消息连接中…'"
          @keydown.enter="onComposeEnter"
          @keydown.esc="composing = false"
        >
        <button
          class="danmaku-compose__send"
          :disabled="!draft.trim() || sending"
          @click="submitDanmaku"
        >
          {{ sending ? '发送中' : '发送' }}
        </button>
      </div>

      <LiveEndOverlay
        :live-ended="liveEnded"
        :load-failed="loadFailed"
        :load-failure="loadFailure"
        :real-name="realName || nickname"
        :live-elapsed-text="liveElapsedText"
        :live-all-money="liveAllMoney"
        :live-result="liveResult"
        :compact="compact"
        @close="emit('close')"
        @retry="retryAfterStall"
      />

      <PlayerLoading
        v-if="mediaLoading && !liveEnded && !loadFailed"
        :masked="isRadio"
        :background="coverImage"
        :label="loadingView.label"
        :hint="loadingView.hint"
      />

      <!-- 悬浮按钮整组随加载与失败卡隐藏 -->
      <div
        v-show="!mediaLoading && !liveEnded && !loadFailed"
        class="player-actions"
        :class="{ 'is-hidden': !controlsVisible, 'has-active': recording }"
        :inert="!controlsVisible && !recording"
        @pointerenter="onControlEnter"
        @pointerleave="onControlLeave"
        @focusin="onControlEnter"
        @focusout="onActionsFocusOut"
      >
        <RotationControls
          v-if="liveType === 1"
          :angle="rotationAngle"
          :inert="!controlsVisible"
          @rotate-left="rotateLeft"
          @rotate-right="rotateRight"
          @reset="resetRotation"
        />
        <button
          v-if="props.source !== 'bilibili'"
          class="action-btn action-btn--record"
          :class="{ 'is-active': recording }"
          :disabled="recordBusy"
          :title="recording ? '录制中，点击结束' : recordBusy ? '正在启动录制…' : '录制'"
          :aria-label="recording ? '结束录制' : '录制'"
          @click="onRecordClick"
        >
          <MediaIcon name="videoCamera" />
        </button>
      </div>

      <LiveRankPanel
        v-if="!mediaLoading && !liveEnded && !loadFailed"
        v-model:panel-source="panelSource"
        :rank-users="rankUsers"
        :cohost-users="cohostUsers"
        :live-all-money="liveAllMoney"
        :visible="rankVisible"
        :position="rankPosition"
        :has-rotate-actions="liveType === 1"
        :has-record-action="props.source !== 'bilibili'"
        @label-change="activePanelLabel = $event"
      />

      <LiveGiftPanel
        v-if="giftOpen && (canGift || giftPanel?.hasOrder)"
        ref="giftPanel"
        :can-send="canGift"
        :live-id="liveId"
        :account="giftAccount"
        :nickname="pocketAuthState.nickname || pocketAuthState.mobileMasked || pocketAuthState.userId"
        @close="giftOpen = false"
      />

      <MiniControls
        v-if="!mediaLoading && !liveEnded && !loadFailed"
        :class="{ 'has-gifts': canGift }"
        :playing="playing"
        :muted="muted"
        :volume="volume"
        :hint="shortcutHint"
        :visible="controlsVisible"
        :is-fullscreen="isFullscreen"
        @toggle-play="togglePlay"
        @toggle-mute="toggleMute"
        @volume-change="onVolumeSliderInput"
        @toggle-fullscreen="toggleFullscreen"
        @control-enter="onControlEnter"
        @control-leave="onControlLeave"
      >
        <template #leading>
          <button
            v-if="canSendDanmaku"
            class="player-capsule__btn danmaku-send-toggle"
            :class="{ 'is-on': danmakuComposeOpen, 'is-disabled': roomMuted }"
            :title="roomMuted ? '你已被禁言，暂时不能发送弹幕' : danmakuComposeOpen ? '收起弹幕输入' : '发送弹幕'"
            :aria-label="roomMuted ? '你已被禁言，暂时不能发送弹幕' : danmakuComposeOpen ? '收起弹幕输入' : '发送弹幕'"
            :aria-disabled="roomMuted || undefined"
            @click="toggleDanmakuCompose"
          >
            <MediaIcon name="send" />
          </button>

          <button
            v-if="hasDanmakuRoom || danmakuLoginRequired"
            class="player-capsule__btn danmaku-toggle"
            :class="{ 'is-on': hasDanmakuRoom && danmakuEnabled, 'is-disabled': danmakuLoginRequired }"
            :title="danmakuLoginRequired ? undefined : danmakuEnabled ? '隐藏房间消息' : '显示房间消息'"
            :aria-label="danmakuLoginRequired ? '弹幕消息（登录后接收直播互动消息）' : danmakuEnabled ? '隐藏房间消息' : '显示房间消息'"
            :aria-disabled="danmakuLoginRequired || undefined"
            @click="toggleDanmaku"
          >
            <MediaIcon name="chat" />
          </button>

          <button
            v-if="canFloatDanmaku"
            class="player-capsule__btn danmaku-float-toggle"
            :class="{ 'is-on': danmakuFloating }"
            :title="danmakuFloating ? '弹幕移回画面内' : '弹幕移到左侧黑边'"
            :aria-label="danmakuFloating ? '弹幕移回画面内' : '弹幕移到左侧黑边'"
            @click="toggleDanmakuPlacement"
          >
            <MediaIcon name="panelLeft" />
          </button>

          <button
            v-if="canGift"
            class="player-capsule__btn gift-toggle"
            :class="{ 'is-on': giftOpen }"
            :aria-expanded="giftOpen"
            :title="giftOpen ? '收起礼物' : '送礼物'"
            :aria-label="giftOpen ? '收起礼物' : '送礼物'"
            @click="toggleGiftPanel"
          >
            <MediaIcon name="gift" />
          </button>

          <button
            v-if="hasPanelUsers"
            class="player-capsule__btn live-panel-toggle"
            :class="{ 'is-on': rankVisible }"
            :title="rankVisible ? `隐藏${activePanelLabel}` : `显示${activePanelLabel}`"
            :aria-label="rankVisible ? `隐藏${activePanelLabel}` : `显示${activePanelLabel}`"
            :aria-expanded="rankVisible"
            @click="rankVisible = !rankVisible"
          >
            <MediaIcon name="trophy" />
          </button>

          <span class="live-status">
            <span class="live-dot" />
            <span class="live-label">LIVE</span>
            <span class="live-elapsed">{{ liveElapsedText }}</span>
            <span v-if="onlineNum > 0" class="live-online">在线 {{ onlineNum }}</span>
            <span
              v-if="streamSourceLabel"
              class="live-source"
              :class="{ 'is-bilibili': activeStreamSource === 'bilibili' }"
              :title="activeStreamSource === 'bilibili' ? '当前使用 B 站官方直播间直播流' : '当前使用 48 官方直播流'"
            >{{ streamSourceLabel }}</span>
            <span
              v-if="danmakuRoomMissing"
              class="live-danmaku-hint"
              title="B 站官方直播间此刻没有这场公演，暂时收不到弹幕"
            >暂无弹幕</span>
          </span>
        </template>

        <template v-if="showQualityMenu" #quality>
          <PlayerPopupSelect
            ref="qualitySelectRef"
            class="live-quality"
            :label="streamQualityLabel"
            :title="`当前实际画质：${streamQualityLabel}（qn=${activeBilibiliQn}）· 点击切换`"
            :control-label="`切换 B 站画质，当前 ${streamQualityLabel}`"
            :options="qualityPopupOptions"
            :active="preferredBilibiliQn !== null"
            :disabled="qualitySwitching"
            :force-close="!controlsVisible"
            show-chevron
            panel-max-height
            @trigger-click="qualitySelectRef?.toggle()"
            @select="selectQuality"
          />
        </template>
      </MiniControls>

      <div v-if="rotateHint && !liveEnded" class="rotate-hint">
        {{ rotateHint }}
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.live-player {
  --dm-compose-gap: #{fp(6px, 8px)};
  --dm-compose-clearance: calc(var(--fp-capsule-btn) + 2 * var(--fp-capsule-pad) + var(--dm-compose-gap));
  width: 100%;
  height: 100%;
  display: flex;
}

.video-box {
  width: 100%;
  height: 100%;
  display: flex;
  justify-content: center;
  align-items: center;
  position: relative;
  overflow: hidden;
  min-height: 0;
}

.video-box .media-hidden {
  opacity: 0;
}

.video-box-background {
  background: var(--stage-bg);
}

.gift-toggle {
  color: #f7ba2a;

  &.is-on,
  &.is-on:hover {
    background: var(--color-lives);
    color: #fff;
  }
}

@media (width < 390px) {
  .has-gifts .live-online {
    display: none;
  }
}

@media (width < 340px) {
  .has-gifts {
    --fp-capsule-btn: clamp(20px, calc((100vw - 80px) / 9), 25px);

    .live-label {
      display: none;
    }

    .live-status {
      padding-inline: 4px;
      gap: 3px;
      font-size: var(--fp-font-sm);
    }
  }
}

@media (width < 260px) {
  .has-gifts:has(.danmaku-float-toggle) .live-status {
    display: none;
  }
}

.live-status {
  display: inline-flex;
  align-items: center;
  gap: fp(4px, 7px);
  flex: 0 1 auto;
  min-width: 0;
  padding: fp(2px, 5px) fp(7px, 12px);
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
  font-size: var(--fp-font);
  line-height: 1;
  white-space: nowrap;
  overflow: hidden;
  user-select: none;
}

.live-online {
  flex: 0 1 auto;
  min-width: 0;
  margin-left: 1px;
  font-size: var(--fp-font-sm);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
}

.live-danmaku-hint {
  flex: 0 1 auto;
  min-width: 0;
  padding-left: fp(2px, 4px);
  font-size: var(--fp-font-sm);
  opacity: 0.7;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.live-source {
  flex: 0 0 auto;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.12);
  font-size: var(--fp-font-sm);
  opacity: 0.9;
}

.live-source.is-bilibili {
  color: #ff9ccf;
  background: rgba(251, 114, 153, 0.16);
}

.danmaku-toggle.is-on {
  color: var(--brand-secondary);
}

.danmaku-toggle.is-disabled {
  opacity: 0.45;

  &:hover,
  &:active {
    background: transparent;
    transform: none;
  }
}

.danmaku-float-toggle {
  color: rgba(255, 255, 255, 0.72);

  &.is-on {
    color: var(--brand-secondary);
  }
}

.danmaku-send-toggle {
  color: var(--brand-secondary);

  &.is-on,
  &.is-on:hover {
    background: var(--color-lives);
    color: #fff;
  }

  &.is-disabled {
    opacity: 0.45;

    &:hover,
    &:active {
      background: transparent;
      transform: none;
    }
  }
}

.danmaku-compose {
  position: absolute;
  z-index: 22;
  left: 50%;
  transform: translateX(-50%);
  bottom: calc(var(--fp-control-gap) + var(--fp-capsule-btn) + 2 * var(--fp-capsule-pad) + var(--dm-compose-gap));
  width: min(calc(100% - 2 * #{fp(12px, 18px)}), 520px);
  display: flex;
  align-items: center;
  gap: var(--fp-capsule-pad);
  padding: var(--fp-capsule-pad) var(--fp-capsule-pad) var(--fp-capsule-pad) #{fp(7px, 12px)};
  border-radius: var(--radius-pill);
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
}

.danmaku-compose__input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: #fff;
  font-family: inherit;
  font-size: var(--fp-font);
  line-height: 1.2;
  outline: none;
}

.danmaku-compose__input::placeholder {
  color: rgba(255, 255, 255, 0.55);
}

.danmaku-compose__send {
  flex-shrink: 0;
  height: var(--fp-capsule-btn);
  padding: 0 #{fp(9px, 14px)};
  border: none;
  border-radius: var(--radius-pill);
  background: var(--brand-secondary);
  color: #fff;
  font-family: inherit;
  font-size: var(--fp-font-sm);
  cursor: pointer;
}

.danmaku-compose__send:disabled {
  opacity: 0.45;
  cursor: default;
}

.live-panel-toggle.is-on {
  color: #f7ba2a;
}

.live-panel-toggle:focus-visible {
  outline: 2px solid #f7ba2a !important;
  outline-offset: 2px;
}

.live-dot {
  width: fp(7px, 10px);
  height: fp(7px, 10px);
  border-radius: 50%;
  background: var(--color-lives);
  animation: live-pulse 1.6s ease-in-out infinite;
}

.live-label {
  font-weight: 600;
}

.live-elapsed {
  font-variant-numeric: tabular-nums;
  opacity: 0.9;
}

@keyframes live-pulse {
  0%,
  100% {
    opacity: 1;
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--color-lives) 50%, transparent);
  }

  50% {
    opacity: 0.72;
    box-shadow: 0 0 0 4px transparent;
  }
}
</style>
