<script setup lang="ts">
import type { BilibiliRoomHint } from '@common/bilibili-rooms'
import type { LiveResultView } from '@renderer/services/live-result'
import type { LoadFailureKind } from '@renderer/utils/live-stream'
import type { LiveAnnouncement, PocketCohostUser, PocketDisableNotice, PocketRankUser } from '@renderer/utils/pocket-chat-message'
import type { PropType } from 'vue'
import { formatBilibiliQnLabel } from '@common/bilibili-rooms'
import { POCKET_DANMAKU_MAX_LENGTH } from '@common/live-danmaku'
import { pocketAccountKey } from '@common/pocket-accounts'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useBilibiliRoom } from '@renderer/composables/use-bilibili-room'
import { useDanmakuLayer } from '@renderer/composables/use-danmaku-layer'
import { useDanmakuRetention } from '@renderer/composables/use-danmaku-retention'
import { useLiveDanmaku } from '@renderer/composables/use-live-danmaku'
import { useLivePanelExpansion, useLivePanelVisibility } from '@renderer/composables/use-live-panel-visibility'
import { useLivePlayer } from '@renderer/composables/use-live-player'
import { useLiveSession } from '@renderer/composables/use-live-session'
import useMediaDownload from '@renderer/composables/use-media-download'
import { useMediaShortcuts } from '@renderer/composables/use-media-shortcuts'
import { useOnlinePoll } from '@renderer/composables/use-online-poll'
import { usePlayerControlsVisibility } from '@renderer/composables/use-player-controls-visibility'
import { isShowLive } from '@renderer/composables/use-show-actions'
import { useSleepBlocker } from '@renderer/composables/use-sleep-blocker'
import { useStreamRetry } from '@renderer/composables/use-stream-retry'
import { useVideoRotation } from '@renderer/composables/use-video-rotation'
import Apis from '@renderer/services/apis'
import EventBus from '@renderer/services/event-bus'
import { loadLiveResult } from '@renderer/services/live-result'
import { resolveMemberRoomChannel } from '@renderer/services/room-channel'
import { danmakuPlacement, ensureDanmakuPlacement, setDanmakuPlacement } from '@renderer/stores/danmaku-placement'
import { useLiveStatusStore } from '@renderer/stores/live-status'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { describeLoadFailure, getStreamRetryDelay, isBilibiliQnUnavailable, isEndedLiveDetail, isLiveEndedMessage, isLiveRemovedMessage, isRetryableStreamError, isRiskCooldownError, resolveRecordSourceUrl } from '@renderer/utils/live-stream'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { flushPlayDuration, markPlayDurationStarted } from '@renderer/utils/play-duration'
import { formatMediaTime } from '@renderer/utils/time-format'
import Tools from '@renderer/utils/tools'
import { trackEvent } from '@renderer/utils/umami'
import { formatViewNum } from '@renderer/utils/view-num'

import { useDocumentVisibility, useIntervalFn, useOnline } from '@vueuse/core'

import { ElMessage } from 'element-plus'
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import DanmakuBubbles from './DanmakuBubbles.vue'
import LiveGiftPanel from './LiveGiftPanel.vue'
import MiniControls from './MiniControls.vue'
import PlayerLoading from './PlayerLoading.vue'
import RadioStage from './RadioStage.vue'
import RotationControls from './RotationControls.vue'

const props = defineProps({
  liveId: { type: String, required: true },
  /** 开演时间（毫秒时间戳），用于计算已播时长 */
  startTime: { type: Number, required: true },
  /** 1=视频直播（走 <video>），其它=电台（纯音频，走 RadioStage 的 <audio>） */
  liveType: { type: Number, required: true },
  liveMode: { type: Number, required: true },
  /** 数据源：user=用户直播(getLiveOne)，open=开放公演(getOpenLiveOne)，bilibili=B 站关注直播间 */
  source: { type: String, default: 'user' },
  /** open 模式下的顶部头像（公演封面，完整 URL） */
  avatarUrl: { type: String, default: '' },
  /** 首帧加载态封面兜底（相对路径或完整 URL） */
  coverUrl: { type: String, default: '' },
  /** 紧凑模式：隐藏次要信息，适配小尺寸独立播放窗 */
  compact: { type: Boolean, default: false },
  /** 该公演在 B 站直播间的匹配线索（公演名 / 团体 / 队伍）；缺省 = 个人直播，不显示弹幕入口 */
  bilibiliHint: { type: Object as PropType<BilibiliRoomHint | undefined>, default: undefined },
  /** source=bilibili 时对应的 B 站房间号（弹幕与播放共用，跳过标题匹配） */
  bilibiliRoomId: { type: Number as PropType<number | undefined>, default: undefined },
  /** 主播/房间显示名：B 站关注源没有 48 详情，用作 realName 兜底（结束卡/埋点） */
  nickname: { type: String, default: '' },
})

const emit = defineEmits(['close', 'avatar', 'aspect', 'playing', 'source', 'announcement'])

const nativeVideo = ref<HTMLVideoElement | null>(null)
// 电台模式的 audio 元素由 RadioStage 挂载/卸载时经 @audio 事件回传
const nativeAudio = ref<HTMLAudioElement | null>(null)
const videoBoxRef = ref<HTMLElement | null>(null)
const mediaLoading = ref(true)
// 下播结束态：停流后画面切复盘卡片，用户点关闭才关窗
const liveEnded = ref(false)
/** 加载失败的唯一状态源：所有失败路径都走 markLoadFailed，按来源决定文案与恢复方式 */
const loadFailureKind = ref<LoadFailureKind | null>(null)
const loadFailed = computed(() => loadFailureKind.value !== null)
const loadFailure = computed(() => loadFailureKind.value ? describeLoadFailure(loadFailureKind.value) : null)
const isOnline = useOnline()
/** 耗尽后的状态查询只跑一次：查询在途时拦住新到的 ERROR 事件 */
let confirmingEnding = false
/** 复盘数据（live/result）；null = 没拉到（未登录 / 接口失败），结束卡降级简版 */
const liveResult = ref<LiveResultView | null>(null)
/** 结束卡头像加载失败记账（按 userId）：回退用户名首字母 */
const failedEndAvatars = reactive(new Set<string>())
// 卸载标记：置位后所有在途异步回包直接丢弃
const isManuallyUnmounted = ref(false)

let livePlayTracked = false
/** 本次播放会话起点（performance.now）：量首帧/恢复耗时 */
let sessionStartedAt = 0
/** 一次播放会话只报一条 live:end（下架等关窗路径不走 finishLiveEnded，需单独去重） */
let liveEndTracked = false

/** live:end 归因，不合并 */
type LiveEndBy = 'detail' | 'error' | 'list' | 'push' | 'removed'

function trackLiveEnded(by: LiveEndBy) {
  if (liveEndTracked)
    return
  liveEndTracked = true
  trackEvent('live:end', { by, auth: pocketAuthState.value.loggedIn ? 'in' : 'guest', source: props.source })
}

const isRadio = computed(() => props.liveType !== 1)

/** 详情明确反馈直播已被删除：广播下架 + 关闭浮窗 */
function closeUnavailableLive() {
  debugLog('live', `①直播:直播反馈不可用，关闭浮窗（liveId=${props.liveId}）`)
  // 下架不进结束卡，但也算本场终结
  trackLiveEnded('removed')
  ElMessage.error('直播不存在')
  EventBus.emit('live-unavailable', props.liveId)
  emit('close')
}

/** 状态查询确认本场已下播：埋点后进结束卡（不关窗） */
function finishLiveEnded(by: Exclude<LiveEndBy, 'removed'>) {
  if (liveEnded.value || isManuallyUnmounted.value)
    return
  trackLiveEnded(by)
  void enterLiveEnded()
}

// 播放防休眠（use-sleep-blocker，与 PlaybackPlayer 共用）
const { acquire: acquireSleepBlocker, release: releaseSleepBlocker } = useSleepBlocker()

// 旋转 / 容器全屏 / 迷你控制条状态：与 PlaybackPlayer 共用同一套实现（useVideoRotation）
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

// 播放/暂停上报父级：独立播放窗据此决定是否置顶（播放中才置顶）。
// 只上报「变化」而不带上初值：窗口刚打开时还在加载，此刻保持创建时的置顶态，
// 免得视频还没出画面就先掉到别的窗口后面。
watch(playing, value => emit('playing', value))

// ── 弹幕（双源按直播类型分流）────────────────────────────────────
// 公演（open）只用 B 站弹幕，房间号在播放窗里按实时标题 + 开播态匹配（带退避重试：开播瞬间
// 官方标题往往还没改）；个人直播（user）只用口袋48互动消息（聊天室 ID 由详情接口携带，需登录
// 且直播进行中）。两类互不混用。
const bilibiliHint = computed(() => (props.source === 'open' ? props.bilibiliHint : undefined))
const { roomId: bilibiliRoomId, exhausted: danmakuRoomExhausted } = useBilibiliRoom({
  hint: () => bilibiliHint.value,
  enabled: () => props.source === 'open' && !!bilibiliHint.value && !liveEnded.value && !isManuallyUnmounted.value,
})
const danmakuRoomId = computed(() => (props.source === 'bilibili' ? props.bilibiliRoomId : bilibiliRoomId.value))
/**
 * 弹幕开关只管「看不看得见」，不管「连不连」：关闭时只收起气泡层，
 * 订阅照旧（enabled 恒为 true），互动榜 / 在线人数 / 下播推送等同一路上的消息不受影响，
 * 重新打开也无需重连。
 */
const danmakuEnabled = ref(true)
// 摆放偏好是全局单例，读一次即可（两个播放器并发调用共用同一次 IPC）
void ensureDanmakuPlacement()

// ── 弹幕输入（仅个人直播的已登录用户）────────────────────────────
// 浮窗空间小，发送收成「胶囊按钮 + 底部输入条」，展开时把气泡层抬起（见下方 extraBottom）
const composing = ref(false)
const draft = ref('')
const sending = ref(false)
const inputRef = ref<HTMLInputElement | null>(null)

// ── 已播时长（在线人数见下方 LIVEUPDATE 与游客轮询）──────────────
const elapsedTime = ref(0)
const elapsedTimer = useIntervalFn(() => {
  elapsedTime.value = Date.now() - props.startTime
}, 1000, { immediate: false, immediateCallback: true })
const liveElapsedText = computed(() => {
  const totalSeconds = Math.max(0, Math.floor(elapsedTime.value / 1000))
  return formatMediaTime(totalSeconds)
})

// 在线人数：首帧来自会话详情；登录用户由口袋 LIVEUPDATE 推送实时更新，
// 游客没有 IM 会话，改走定时轮询（见下）；开放公演接口不带该字段，恒显示为空
const onlineNum = ref(0)
/** 累计礼物流水（LIVEUPDATE.allMoney）：0 = 未收到，榜单面板不显示该段 */
const liveAllMoney = ref(0)

// ── 直播会话：详情获取 + 本地 HTTP-FLV 生命周期 ──────────────────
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
  // 详情反馈下播/下架：前者进结束卡，后者广播通知列表页刷新并关窗
  onEnded: by => finishLiveEnded(by),
  onUnavailable: closeUnavailableLive,
  onSessionError: (error) => {
    debugLog('live', `①直播:首次详情获取失败 ${error}`)
    // B 站关注源多为接口风控/网络抖动，交给统一重试链；重试耗尽再进失败卡
    if (props.source === 'bilibili') {
      scheduleSessionRetry(error)
      return
    }
    markLoadFailed('detail')
  },
  // 回调依赖 retry/player，创建顺序成环，统一走提升的函数声明（见文件末尾）
  onBeforeRebuild: rebuildMedia,
  onSessionStart: beginSession,
})

// 详情展示状态直接解构给模板（解构出的仍是 ref，不丢响应性）。
// localPlaybackUrl = 本地 HTTP-FLV 地址，下方 watch 盯着它重建播放器
const { announcement } = session.notice
const { localPlaybackUrl, coverImage, realName, carousels, carouselTime, chatroomId, ownerUserId, activeRtmpUrl } = session
const { activeStreamSource, activeBilibiliQn } = session
// 公告入口已提升到浮窗标题栏；播放器只上报状态，不再在画面上渲染公告面板。
watch(announcement, (value: LiveAnnouncement | undefined) => emit('announcement', value ?? null), { immediate: true })

// ── 成员房间禁言检测（限制直播弹幕发送）──────────────────────────
// 与房间页（Rooms.vue）同一判据：room/info 的 userFunction.sendText === false 表示当前账号
// 在该成员房间被禁言（房间级或个人禁言都被服务端合并进这个布尔值）。未知（未取到 / 接口失败 /
// 没有成员房间）一律按可发言处理，交给服务端兜底——不能把「没查到」当成「被禁言」。
const roomMuted = ref(false)
/** 检测序号：换场 / 换号 / 重复检测时旧回包作废，不能覆盖新的禁言态 */
let roomMuteToken = 0

/**
 * 检测当前账号是否在（当前直播对应的）成员房间被禁言。
 * 仅个人直播有口袋弹幕与成员房间：房主 userId 来自直播详情，经 room-channel（与房间页 / 成员详情卡
 * 共用缓存的频道解析）拿到大房间频道后再拉 room/info 权限。
 */
async function detectMemberRoomMute(): Promise<boolean | null> {
  const token = ++roomMuteToken
  const ownerId = ownerUserId.value
  const account = pocketAccountKey(pocketAuthState.value)
  if (props.source !== 'user' || !pocketAuthState.value.loggedIn || !ownerId) {
    roomMuted.value = false
    return false
  }
  let muted = false
  try {
    const channel = await resolveMemberRoomChannel(ownerId)
    if (channel) {
      const permission = await window.mainAPI.pocketGetRoomPermissions(channel.channelId)
      // 房间关闭后 jump 退到直播频道（hasMsgBoard=false、userFunction 不可作禁言判据），
      // 那不是成员房间本身，不能据此拦弹幕；正常房间只认 sendText === false
      muted = permission?.hasMsgBoard !== false && permission?.sendText === false
    }
  }
  catch (error) {
    debugLog('live', `①直播:成员房间禁言检测失败，按可发言处理 ${error}`)
  }
  // 回包期间切场 / 换号 / 又发起了一轮检测：旧结论既不写回状态，也不作为发送拦截依据返回
  if (token !== roomMuteToken || ownerUserId.value !== ownerId || pocketAccountKey(pocketAuthState.value) !== account)
    return null
  roomMuted.value = muted
  return muted
}

// 房主 / 登录账号 / 直播来源变化即重检：登录态异步到达时也能从「未知」补成准确结论
watch(
  [ownerUserId, () => pocketAccountKey(pocketAuthState.value), () => props.source],
  () => {
    // 换身份 / 换场先回到「未知 = 可发言」，等新回包再落结论，避免旧禁言态残留
    roomMuted.value = false
    void detectMemberRoomMute()
  },
  { immediate: true },
)
const { activeBilibiliQualities, bilibiliMaxAvailableQn, preferredBilibiliQn, switchBilibiliQuality } = session
/** 源角标：公演显示 48 源 / B 站源；B 站关注直播固定显示 B 站源；个人直播不显示 */
const streamSourceLabel = computed(() => {
  if (props.source === 'bilibili')
    return 'Bilibili'
  if (props.source !== 'open')
    return ''
  return activeStreamSource.value === 'bilibili' ? 'B 站源' : '48 源'
})
/** B 站源实际画质：取自主进程返回的 current_qn（服务端可能降级，如匿名请求原画只给超清） */
const streamQualityLabel = computed(() => {
  if (activeStreamSource.value !== 'bilibili' || !activeBilibiliQn.value)
    return ''
  return formatBilibiliQnLabel(activeBilibiliQn.value)
})
const qualityOptions = computed(() => activeStreamSource.value === 'bilibili' ? activeBilibiliQualities.value : [])
const showQualityMenu = computed(() => activeStreamSource.value === 'bilibili' && !!streamQualityLabel.value && qualityOptions.value.length > 0)
const qualityMenuOpen = ref(false)
const qualitySwitching = ref(false)
let qualityMenuCloseTimer: ReturnType<typeof setTimeout> | null = null

function clearQualityMenuTimer() {
  if (qualityMenuCloseTimer) {
    clearTimeout(qualityMenuCloseTimer)
    qualityMenuCloseTimer = null
  }
}

/** 服务端未给到该档位（如未登录请求原画被降到超清）时置灰不可选 */
function isQualityUnavailable(qn: number) {
  return isBilibiliQnUnavailable(qn, bilibiliMaxAvailableQn.value)
}

function openQualityMenu() {
  clearQualityMenuTimer()
  if (!qualitySwitching.value && showQualityMenu.value)
    qualityMenuOpen.value = true
}

function scheduleCloseQualityMenu() {
  clearQualityMenuTimer()
  qualityMenuCloseTimer = setTimeout(() => {
    qualityMenuOpen.value = false
    qualityMenuCloseTimer = null
  }, 220)
}

function toggleQualityMenu() {
  clearQualityMenuTimer()
  qualityMenuOpen.value = !qualityMenuOpen.value && !!showQualityMenu.value && !qualitySwitching.value
}

async function selectQuality(qn: number | null) {
  if (qualitySwitching.value || !showQualityMenu.value)
    return
  if (qn !== null && isQualityUnavailable(qn))
    return
  qualityMenuOpen.value = false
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

// 复制入口：个人/公演用原始 RTMP（本机 127.0.0.1 地址只对自己有意义）；
// B 站关注源给房间页地址，避免暴露带时效签名的 CDN 流地址；下播后一并清空。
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

// 弹幕订阅须在 session 之后创建：口袋源读 session.chatroomId，同步时立即求值
const pocketChatroomId = computed(() =>
  props.source === 'user' && pocketAuthState.value.loggedIn ? chatroomId.value : '')
/** 有任一弹幕源才显示气泡层与开关：未登录无口袋会话，公演的 B 站弹幕不受影响 */
const hasDanmakuRoom = computed(() => danmakuRoomId.value !== undefined || !!pocketChatroomId.value)
/** 个人直播未登录：互动消息入口保留但禁用，提示登录后接收 */
const danmakuLoginRequired = computed(() => props.source === 'user' && !pocketAuthState.value.loggedIn)
const showDanmaku = computed(() => hasDanmakuRoom.value && danmakuEnabled.value)
/** 公演没匹配到 B 站房间（重试用尽）：给一句可解释的空态，别让人以为弹幕坏了 */
const danmakuRoomMissing = computed(() =>
  props.source === 'open'
  && !!props.bilibiliHint
  && danmakuRoomExhausted.value
  && danmakuRoomId.value === undefined
  && !liveEnded.value)

/** 弹幕开关：翻转显隐，关掉时收起输入框；未登录置灰入口点击 toast 引导登录 */
function toggleDanmaku() {
  if (danmakuLoginRequired.value) {
    ElMessage.info('登录后接收直播互动消息')
    return
  }
  danmakuEnabled.value = !danmakuEnabled.value
  if (!danmakuEnabled.value)
    composing.value = false
}

// 互动榜记忆显隐与展开状态，收到新内容时保留当前选择。
const rankUsers = ref<PocketRankUser[]>([])
const cohostUsers = ref<PocketCohostUser[]>([])
const rankVisible = useLivePanelVisibility(props.compact)
const rankPanel = useLivePanelExpansion()

/** 加载失败的榜单头像（按「数据源:userId」记账）：回退首字母占位 */
const failedRankAvatars = reactive(new Set<string>())

/** 数据源偏好：有连麦数据时默认优先展示连麦榜；无连麦数据时回退互动榜 */
const panelSource = ref<'rank' | 'cohost'>('cohost')
const activePanelSource = computed<'rank' | 'cohost'>(() => {
  if (panelSource.value === 'cohost' && cohostUsers.value.length)
    return 'cohost'
  if (panelSource.value === 'rank' && rankUsers.value.length)
    return 'rank'
  return cohostUsers.value.length ? 'cohost' : 'rank'
})
const activePanelLabel = computed(() => activePanelSource.value === 'cohost' ? '连麦榜' : '互动榜')
const canSwitchPanelSource = computed(() => cohostUsers.value.length > 0 && rankUsers.value.length > 0)

/** 模板统一行结构：rank 携带 level/money，cohost 携带 score，避免模板联合类型访问报错 */
interface LivePanelUser {
  userId: string
  userName: string
  avatar: string
  level?: number
  money?: number
  score?: number
}
const panelUsers = computed<LivePanelUser[]>(() => {
  if (activePanelSource.value === 'cohost') {
    return cohostUsers.value.map(user => ({
      userId: user.userId,
      userName: user.userName,
      avatar: user.avatar,
      score: user.score,
    }))
  }
  return rankUsers.value.map(user => ({
    userId: user.userId,
    userName: user.userName,
    avatar: user.avatar,
    level: user.level,
    money: user.money,
  }))
})

function selectPanelSource(source: 'rank' | 'cohost') {
  if (panelSource.value === source)
    return
  panelSource.value = source
  failedRankAvatars.clear()
}

/** 连麦贡献值展示口径：>=10000 以 w 计（1w=10000）并保留 1 位小数，否则显示原值 */
function formatCohostScore(score: number) {
  if (!Number.isFinite(score) || score <= 0)
    return '0'
  return score >= 10000 ? `${(score / 10000).toFixed(1)}w` : String(Math.floor(score))
}

/** 头像失败记录按数据源区分：切榜后同索引不是同一人 */
function panelAvatarKey(user: LivePanelUser, index: number) {
  return `${activePanelSource.value}:${user.userId || index}`
}

// ── 结束卡三围（复盘权威值优先，回落本地已采集的数据）────────────────
/** 本场时长：复盘 liveTime（毫秒）优先，回落本地已播时长 */
const endDurationText = computed(() => {
  const liveTime = liveResult.value?.liveTime ?? 0
  return liveTime > 0 ? formatMediaTime(Math.floor(liveTime / 1000)) : liveElapsedText.value
})
/** 总观看：只有复盘有（口径见 live-result 注释，0 = 没拉到，不显示该段） */
const endOnline = computed(() => liveResult.value?.liveOnline ?? 0)
/** 总礼物：复盘 totalMoney 优先，回落 LIVEUPDATE 累计流水 */
const endGift = computed(() => liveResult.value?.totalMoney || liveAllMoney.value)
const endTopUsers = computed(() => liveResult.value?.topUsers.slice(0, 3) ?? [])

/**
 * 被禁言/拉黑/踢出（DISABLE_SPEAK，官方 LiveStreamV2Fragment 同构）：
 * 踢出（官方消息版唯一动作）——targetId==本人才关播，非本人（含自己 ID 缺失）不动；
 * 禁言/拉黑（官方通知版语义，服务端若双发则经消息版到达）——带 targetId 时必须指向本人，
 * 门控后提示；禁言立即置 roomMuted 收起输入条并重取详情（刷新失败静默，不影响播放），拉黑关浮窗。
 */
async function handleDisableSpeak(notice: PocketDisableNotice) {
  const myId = pocketAuthState.value.userId
  if (notice.op === 3) {
    if (!myId || !notice.targetId || notice.targetId !== myId)
      return
    ElMessage.warning('你已经被踢出直播间')
    emit('close')
    return
  }
  // 消息版若把别人的禁言/拉黑广播出来：targetId 明确不是本人时忽略，避免误报/误关窗。
  if (notice.targetId && (!myId || notice.targetId !== myId))
    return
  // 门控：成员操作直接放行，管理员须是房主本人，其余不放行
  if (notice.operatorType === 2) {
    if (!ownerUserId.value || notice.operatorId !== ownerUserId.value)
      return
  }
  else if (notice.operatorType !== 1) {
    return
  }
  if (notice.op === 2) {
    ElMessage.warning('你已被拉黑')
    emit('close')
    return
  }
  // 先收起输入条再置禁言态：避免 watch(roomMuted) 再弹一遍同义提示
  composing.value = false
  roomMuted.value = true
  ElMessage.warning('你已被禁言')
  try {
    const data = await session.fetchLiveDetail()
    if (isManuallyUnmounted.value || liveEnded.value)
      return
    session.applyLiveDetail(data)
  }
  catch (error) {
    debugLog('live', `①直播:禁言后重取详情失败 ${error}`)
  }
}

const retainedCount = useDanmakuRetention()
const { danmakuItems, stop: stopDanmaku, sendBarrage, pocketStatus } = useLiveDanmaku({
  getRetainedCount: () => retainedCount.value,
  roomId: () => danmakuRoomId.value,
  liveId: () => props.liveId,
  pocketRoomId: () => pocketChatroomId.value,
  // 恒连：显隐由 danmakuEnabled 控制；关掉再开会话会让榜单 / 在线人数 / 下播推送失联
  enabled: () => true,
  onAnnouncement: session.notice.fromChat,
  // 聊天室可以独立于视频流断线，恢复时补取期间错过的公告。
  onPocketReconnected: session.refreshLiveRoom,
  onRank: (users) => {
    rankUsers.value = users
    debugLog('rankUsers', users)
    // 换场清榜时一并清头像失败记录，下一场从头加载
    if (!users.length)
      failedRankAvatars.clear()
  },
  onCohost: (users) => {
    const hadCohost = cohostUsers.value.length > 0
    cohostUsers.value = users
    debugLog('cohostUsers', users)
    if (!users.length) {
      failedRankAvatars.clear()
      // 下一场连麦重新默认优先展示连麦榜
      panelSource.value = 'cohost'
      return
    }
    // 连麦从无到有：默认优先展示；用户手动切到互动榜后保留当前选择
    if (!hadCohost)
      panelSource.value = 'cohost'
  },
  onLiveUpdate: ({ online, allMoney }) => {
    // 0 视为无效值不采纳：人数不会瞬间泄为 0，接了只会让显示消失
    if (online !== undefined && online > 0)
      onlineNum.value = online
    if (allMoney !== undefined)
      liveAllMoney.value = allMoney
  },
  onDisableSpeak: handleDisableSpeak,
  onLiveEnd: closeLiveEnded,
  onLiveRestream: handleLiveRestream,
})

/** 传给 DanmakuBubbles 的取值器：弹幕更新只重渲染气泡层，不带动 LivePlayer 模板整体重渲染 */
function getDanmakuItems() {
  return danmakuItems.value
}

// ── 弹幕发送 ────────────────────────────────────────────────────
// 发送走播放器已建立的同一条聊天室会话（13/6），因此入口只在「个人直播 + 已登录 +
// 已拿到聊天室 ID」时出现；公演用的是 B 站弹幕，没有可写通道。隐藏消息不影响发送
const canSendDanmaku = computed(() => props.source === 'user'
  && pocketAuthState.value.loggedIn
  && !!pocketChatroomId.value
  && !liveEnded.value
  && !loadFailed.value)
/** 输入条展开态：隐藏消息时收起（气泡层已收，输入条没有落点）；禁言态同样不展开 */
const danmakuComposeOpen = computed(() => canSendDanmaku.value && danmakuEnabled.value && composing.value && !roomMuted.value)

/** 禁言提示节流：连点发送入口时只每 3s 提示一次，不堆一屏 toast */
let roomMuteToastAt = 0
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

// 礼物面板仅在登录后的个人直播和电台中提供，账号或场次变化时丢弃旧选择。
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

function toggleGiftPanel() {
  if (giftPanel.value?.sending)
    return
  composing.value = false
  giftOpen.value = !giftOpen.value
}

// ── 无操作自动隐藏控件 ──────────────────────────────────────────
const {
  controlsVisible,
  cursorHidden,
  reveal: revealControls,
  onControlEnter,
  onControlLeave,
  onContainerLeave,
} = usePlayerControlsVisibility({
  isFullscreen,
  keepVisible: () => !playing.value || giftOpen.value || danmakuComposeOpen.value || mediaLoading.value || liveEnded.value,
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
  // 黑边不够宽（videoRect.left < 60）时由 computeDanmakuLayout 自行回落画面内，
  // 与全屏无关：窗口态下竖屏直播同样留得出左侧栏
  placement: () => danmakuPlacement.value,
  controlsVisible: () => controlsVisible.value,
  // 公演/B 站关注源的 B 站弹幕可能很长；限制在窗口宽度的 33%，避免单条横跨整块画面
  maxWidth: () => (props.source === 'open' || props.source === 'bilibili' ? '33vw' : undefined),
  // 输入条展开时气泡层整条抬起：避让量在 --dm-compose-clearance 里（输入条高度 + 间距）
  extraBottom: () => (composing.value && danmakuEnabled.value ? 'var(--dm-compose-clearance)' : undefined),
})

/** 摆放只在「左侧黑边够宽」时开放：按钮只在此时出现，状态由 is-on 表示（不用 disabled） */
function toggleDanmakuPlacement() {
  const next = danmakuFloating.value ? 'video' : 'left'
  void setDanmakuPlacement(next)
  trackEvent('danmaku:placement', { placement: next })
}

/** 弹幕输入条展开时按下画面空白处收起（与录播全部弹幕面板同口径） */
function onVideoPointerDown(event: PointerEvent) {
  revealControls()
  const target = event.target as HTMLElement | null
  if (giftOpen.value && !giftPanel.value?.sending && !target?.closest('.gift-panel, .gift-toggle'))
    giftOpen.value = false
  if (!danmakuComposeOpen.value)
    return
  if (target?.closest('.danmaku-compose, .mini-controls, .player-actions'))
    return
  composing.value = false
}

watch(shortcutHint, (hint) => {
  if (hint)
    revealControls()
})

watch(nativeAudio, (el) => {
  if (el)
    applySavedVolume(el)
})

/** 展开/收起输入条；若房间消息当前处于隐藏态，点发送时一并开启消息层并聚焦 */
function toggleDanmakuCompose() {
  // 成员房间禁言：入口保留（点击给出原因），但不展开输入条；顺带后台复核一次，
  // 禁言解除后按钮自动恢复可点，不会一直卡在旧的禁言态
  if (roomMuted.value) {
    composing.value = false
    notifyRoomMuted()
    void detectMemberRoomMute()
    return
  }
  if (giftPanel.value?.sending)
    return
  giftOpen.value = false
  const willOpen = !danmakuComposeOpen.value
  composing.value = willOpen
  if (willOpen) {
    if (!danmakuEnabled.value)
      danmakuEnabled.value = true
    // 展开时后台复核一次：进房时的结论可能已过缓存窗口，期间新加的禁言不应等发送才被拦
    void detectMemberRoomMute()
    void nextTick(() => inputRef.value?.focus())
  }
}

/**
 * 回车发送：输入法组词中的回车只用于选词，不能当发送。
 * 不用模板的 .prevent：组词态下 preventDefault 会让部分输入法无法上屏候选词。
 */
function onComposeEnter(event: KeyboardEvent) {
  if (event.isComposing)
    return
  event.preventDefault()
  void submitDanmaku()
}

/** 发弹幕上报：starName 是唯一业务维度，reason 仅失败时带 */
function trackDanmakuSend(result: 'ok' | 'fail', reason?: 'not-connected' | 'error') {
  trackEvent('danmaku:send', { starName: realName.value, result, ...(reason ? { reason } : {}) })
}

/**
 * 发送：成功后清空输入但不收起（便于连发）。气泡在发送成功时即上屏（见 sendBarrage），
 * 不等 13/7 回推。失败提示交主进程的文案（未连接 / 超长 / 服务端拒绝各有明确说法）。
 */
async function submitDanmaku() {
  const content = draft.value.trim()
  if (!content || sending.value)
    return
  if (pocketStatus.value !== 'connected') {
    // 未连接导致的发送失败单独记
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
    // 发言时再检测一次：既拦住「知道禁言后仍点击」，也捕获输入期间刚被禁言的情况；
    // 返回 null 表示检测在途时已切场 / 换号 / 发起新检测，直接跳过本次发送且不误弹禁言提示
    const muted = await detectMemberRoomMute()
    if (muted === null)
      return
    if (muted) {
      composing.value = false
      notifyRoomMuted()
      return
    }
    await sendBarrage(content)
    draft.value = ''
    trackDanmakuSend('ok')
  }
  catch (error) {
    // 服务端拒绝 / 网络等合并记为 error
    trackDanmakuSend('fail', 'error')
    ElMessage.error(error instanceof Error ? error.message : String(error))
  }
  finally {
    sending.value = false
  }
}

// ── 游客在线人数轮询 ────────────────────────────────────────────
// 未登录拿不到 LIVEUPDATE，人数否则会一直停在进房首帧；90s 补拉一次详情、只取 onlineNum。
// 交给 use-online-poll 计时：可见 / 已登录 / 结束态翻转时自动启停
const documentVisibility = useDocumentVisibility()
useOnlinePoll({
  enabled: () => props.source === 'user'
    && !pocketAuthState.value.loggedIn
    && !liveEnded.value
    && !isManuallyUnmounted.value
    && documentVisibility.value === 'visible',
  // 只取这一个字段：详情里的 playStreamPath 一旦应用就是重建流
  fetchOnline: async () => (await session.fetchLiveDetail({ silent: true })).onlineNum,
  onOnline: (num) => {
    onlineNum.value = num
  },
  onError: error => debugLog('live', `①直播:游客在线人数刷新失败（静默，下次轮询再试） ${error}`),
})

// ── mpegts 播放器实例 ────────────────────────────────────────────
const player = useLivePlayer({
  getMedia: () => (isRadio.value ? nativeAudio.value : nativeVideo.value),
  isRadio: () => isRadio.value,
  isDisposed: () => isManuallyUnmounted.value,
  mediaLoading,
  onCanPlay: onPlayerCanPlay,
  onLoadedMetadata: () => updateVideoDimensions(),
  onError: handleStreamError,
})

// ── 断流重试状态机 ───────────────────────────────────────────────
const { refreshLiveStatus } = useLiveStatusStore()
const retry = useStreamRetry({
  // 结束态后不再安排任何重试：停流触发的错误事件与在途 attempt 都必须失效
  isDisposed: () => isManuallyUnmounted.value || liveEnded.value,
  mediaLoading,
  attempt: recoverStream,
  onExhausted: handleRetryExhausted,
  // 下播/不存在直接终止；风控/网络按退避时长重试
  shouldRetry: isRetryableStreamError,
  getDelayMs: (attempt, error) => getStreamRetryDelay(error, attempt),
})

/** 首次会话失败时让重试链接手（B 站源网络/风控错误）；函数声明提升，供 session 回调调用 */
function scheduleSessionRetry(error?: unknown) {
  retry.schedule(error)
}

// ── B 站风控冷却倒计时 ──────────────────────────────────────────
// 风控重试会等待主进程返回的冷却剩余时长（60s 级），等待期间每秒刷新剩余秒数，
// 让加载提示明确展示「B 站风控冷却中，约 xx 秒后重试」。
const retryCountdownNow = ref(Date.now())
const retryCountdown = useIntervalFn(() => {
  retryCountdownNow.value = Date.now()
}, 1000, { immediate: false, immediateCallback: true })
const riskRetryAt = computed(() => isRiskCooldownError(retry.lastError.value) ? retry.nextRetryAt.value : null)

watch(riskRetryAt, (retryAt) => {
  retryCountdown.pause()
  if (retryAt === null)
    return
  stopStallTimer()
  retryCountdown.resume()
}, { immediate: true })

const riskRetrySeconds = computed(() => {
  const retryAt = riskRetryAt.value
  if (retryAt === null)
    return null
  return Math.max(1, Math.ceil((retryAt - retryCountdownNow.value) / 1000))
})

// ── 加载失败态（唯一入口） ──────────────────────────────────────
/** 离线时任何来源都归一为 offline，等网络恢复自动重建；同一来源重复进入不重复上报 */
function markLoadFailed(kind: LoadFailureKind) {
  if (liveEnded.value || isManuallyUnmounted.value)
    return
  const resolved: LoadFailureKind = isOnline.value ? kind : 'offline'
  if (loadFailureKind.value === resolved)
    return
  loadFailureKind.value = resolved
  stopStallTimer()
  retry.clearTimer()
  releaseSleepBlocker()
  trackEvent('live:load-failed', { by: resolved, source: props.source })
  debugLog('live', `①直播:加载失败（${resolved}），交出失败卡`)
}

function clearLoadFailure() {
  loadFailureKind.value = null
}

/** 离线时的恢复尝试与状态查询都注定失败：直接进离线卡，省掉必然失败的请求 */
function shortCircuitIfOffline(): boolean {
  if (isOnline.value)
    return false
  markLoadFailed('offline')
  return true
}

watch(isOnline, (online) => {
  if (liveEnded.value || isManuallyUnmounted.value)
    return
  if (!online)
    markLoadFailed('offline')
  else if (loadFailureKind.value === 'offline')
    void retryAfterStall()
})

// ── 起播看门狗 ──────────────────────────────────────────────────
// mpegts 遇到异常流可能既不 canplay 也不派发 ERROR，mediaLoading 会一直转下去。
// 15s 未出画自动重建一次（给上游推流恢复的机会），仍失败则交出可重试的失败卡。
const STALL_TIMEOUT_MS = 15000
const stallRecovering = ref(false)
let stallRetries = 0
let stallTimer: ReturnType<typeof setTimeout> | null = null

function stopStallTimer() {
  if (stallTimer) {
    clearTimeout(stallTimer)
    stallTimer = null
  }
}

/** 每次挂载播放器都重新计时（首播 / 重建），出画即撤销 */
function armStallWatchdog() {
  stopStallTimer()
  if (isManuallyUnmounted.value || liveEnded.value || loadFailed.value || riskRetryAt.value !== null)
    return
  stallTimer = setTimeout(() => {
    stallTimer = null
    // ERROR 重试链的每次重建都会重新计时，正常出画则直接撤销；
    // 这里只兜住「既没出画也没任何错误事件」的静默卡顿
    if (!mediaLoading.value || liveEnded.value || loadFailed.value || isManuallyUnmounted.value)
      return
    trackEvent('live:stall', { starName: realName.value, phase: stallRetries === 0 ? 'first' : 'after-rebuild' })
    if (stallRetries >= 1) {
      markLoadFailed('stream')
      return
    }
    stallRetries += 1
    stallRecovering.value = true
    debugLog('live', '①直播:起播超时，自动重建直播流')
    void recoverStream().catch((error) => {
      debugLog('live', `①直播:起播重建失败 ${error}`)
      if (isRiskCooldownError(error))
        scheduleSessionRetry(error)
      else
        markLoadFailed('stream')
    })
  }, STALL_TIMEOUT_MS)
}

// ── 加载态文案 ──────────────────────────────────────────────────
/**
 * 首播 / 断流重连 / 起播慢三档，模板不拼字符串。
 * 判据用 retryCount 而非 isRecoveringStream：后者在 attempt 成功后即复位，
 * 覆盖不到「已重建、等 canplay」那段，用户会在画面回来前又看到「正在加载直播」。
 */
const loadingView = computed(() => {
  if (riskRetrySeconds.value !== null)
    return { label: '正在重新连接', hint: `B 站风控冷却中，约 ${riskRetrySeconds.value} 秒后重试` }
  if (retry.retryCount.value > 0)
    return { label: '正在重新连接', hint: '直播画面中断，正在恢复…' }
  if (stallRecovering.value)
    return { label: '加载较慢', hint: '正在重新连接直播源…' }
  return { label: '正在加载直播', hint: '连接直播源中，请稍候' }
})

/** 失败卡上的手动重试：清状态后完整重建一次，看门狗随之重新计时 */
async function retryAfterStall() {
  clearLoadFailure()
  stallRecovering.value = false
  stallRetries = 0
  // 耗尽后的重试预算要归零，否则下一次 ERROR 一进 schedule() 就又耗尽
  retry.reset()
  mediaLoading.value = true
  try {
    await recoverStream()
  }
  catch (error) {
    debugLog('live', `①直播:手动重试失败 ${error}`)
    if (isRiskCooldownError(error))
      scheduleSessionRetry(error)
    else
      markLoadFailed('stream')
  }
}

async function recoverStream() {
  // 详情请求和流解析期间由恢复链负责，旧播放器的起播计时器到此结束。
  stopStallTimer()
  if (shortCircuitIfOffline())
    return
  debugLog('live', `①直播:重试恢复尝试（第 ${retry.retryCount.value + 1} 次）`)
  try {
    const data = await session.fetchLiveDetail({ syncAnnouncement: true })
    // 拉详情期间可能已进结束态（CLOSELIVE 与断流常结伴而来）：此时再重建就是把停掉的流拉回来
    if (isManuallyUnmounted.value || liveEnded.value)
      return
    // 详情已转回放态：不能再把 VOD 地址喂给直播转流链
    if (isEndedLiveDetail(data, props.source)) {
      debugLog('live', '①直播:详情已转为回放，判定本场下播')
      finishLiveEnded('detail')
      return
    }
    session.applyLiveDetail(data)
    if (!data.playStreamPath && props.source === 'user') {
      debugLog('live', '①直播:重试时未返回可用播放地址')
      throw new Error('未获取到直播播放地址')
    }
    if (!chatroomId.value)
      void session.refreshLiveRoom()
    // 公演 B 站源可能没有 48 源地址（空串），仍交给会话按配置尝试 B 站后再回落
    const started = await session.restartLiveStream(data.playStreamPath)
    if (!started && !data.playStreamPath)
      throw new Error('未获取到直播播放地址')
  }
  catch (error) {
    // 下播瞬间回放尚未生成：进结束卡；内容被删除才关窗
    if (error instanceof Error && isLiveEndedMessage(error.message)) {
      debugLog('live', `①直播:重试时详情反馈「${error.message}」，判定本场下播`)
      finishLiveEnded('error')
      return
    }
    if (error instanceof Error && isLiveRemovedMessage(error.message)) {
      debugLog('live', `①直播:重试时详情反馈「${error.message}」，关闭直播窗口`)
      session.stopStreamNow()
      closeUnavailableLive()
      return
    }
    throw error
  }
}

/** 会话启动（getLiveOne 开始）：复位 loading 与重试计数 */
function beginSession() {
  debugLog('live', `①直播会话开始（liveId=${props.liveId}, source=${props.source}），复位 loading 与重试计数`)
  sessionStartedAt = performance.now()
  mediaLoading.value = true
  retry.reset()
  // 换场 / 重开允许新会话重新上报终态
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
  stopStallTimer()
  stallRecovering.value = false
  clearLoadFailure()
  stallRetries = 0
  retry.markRecovered()
  // 首次出画才算成功播放；断流重连后的 canplay 不重复计数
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

function rebuildMedia() {
  debugLog('live', '①直播:重建流前清理（重试计时器/播放器实例/媒体元素）')
  stopStallTimer()
  retry.clearTimer()
  player.destroyPlayer()
  player.resetMediaElement()
}

function handleStreamError(reason: string, isNetwork: boolean) {
  // 结束态、失败卡、状态查询在途都不再驱动自动重试：前两者已有明确归属，
  // 查询在途时重复 schedule 会重复触发 onExhausted
  if (liveEnded.value || loadFailed.value || confirmingEnding)
    return
  // 网络类错误随后会自动重试，这里只记发生频率
  trackEvent('player:error', {
    type: 'live',
    network: isNetwork ? 'net' : 'other',
    starName: realName.value,
    liveId: props.liveId,
    source: props.source,
    stream: activeStreamSource.value,
  })
  if (isNetwork) {
    debugLog('live', `①直播:网络错误（${reason}），保持 loading 并重试`)
    mediaLoading.value = true
  }
  else {
    debugLog('live', `①直播:致命错误（${reason}），先销毁播放器再重试`)
    player.destroyPlayer()
    mediaLoading.value = false
  }
  retry.schedule()
}

/**
 * 进入下播结束态：停流后画面切结束卡，点关闭才关窗。
 * 入口：CLOSELIVE 推送（仅登录用户）、详情/列表状态确认（游客同样可用）；
 * 多条路径可能结伴到达（下播时推流中断必触发错误）。
 */
async function enterLiveEnded() {
  if (liveEnded.value)
    return
  liveEnded.value = true
  // 结束态没有可发的聊天室：收起输入条，别让输入框悬在复盘卡上
  composing.value = false
  debugLog('live', `①直播:进入结束态（liveId=${props.liveId}），停流并拉复盘`)
  // 先收摊再拉复盘：计时 / 重试 / 弹幕会话全部停掉，停流触发的错误事件被 liveEnded 拦下
  elapsedTimer.pause()
  stopStallTimer()
  retry.reset()
  stopDanmaku()
  session.stopStreamNow()
  player.destroyPlayer()
  player.resetMediaElement()
  releaseSleepBlocker()
  mediaLoading.value = false
  EventBus.emit('live-unavailable', props.liveId)
  // 游客（未登录）拿不到复盘：接口必须带 token，必然 400 —— 直接停在简版卡，不白跑一次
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
    // 未登录 / 接口失败都降级简版卡：本地已有的主播名 + 已播时长也够交代这一场
    debugLog('live', `①直播:复盘拉取失败，降级简版结束卡 ${error}`)
  }
}

/** 重试耗尽：查全站进行中列表确认是否下播，否则只报告加载失败 */
function handleRetryExhausted() {
  // 已进失败卡（如离线短路）就不必再查状态
  if (confirmingEnding || loadFailed.value)
    return
  confirmingEnding = true
  void confirmExhaustedEnding()
}

async function confirmExhaustedEnding() {
  // 查询跨网络；期间网络恢复或手动重试会 reset 计数，旧结论须作废
  const epoch = retry.retryCount.value
  const isStale = () => retry.retryCount.value !== epoch || liveEnded.value || isManuallyUnmounted.value
  try {
    if (shortCircuitIfOffline())
      return
    debugLog('live', `①直播:重试耗尽（${retry.retryCount.value} 次），核对直播状态`)
    // 只有个人直播在 getLiveList 里，公演查了必然「不在列表」被误判为下播
    if (props.source === 'user') {
      try {
        const ongoing = await refreshLiveStatus(true)
        if (isStale())
          return
        if (!ongoing.some(item => String(item.liveId) === String(props.liveId))) {
          debugLog('live', '①直播:进行中列表已无本场，判定下播')
          finishLiveEnded('list')
          return
        }
        debugLog('live', '①直播:本场仍在进行中列表，按加载失败处理')
      }
      catch (error) {
        debugLog('live', `①直播:直播状态查询失败，按加载失败处理 ${error}`)
      }
    }
    else if (props.source === 'open') {
      try {
        const content = await Apis.openLives(0, '0', false, { silent: true })
        if (isStale())
          return
        const matched = (content.liveList || []).find(item => String(item.liveId) === String(props.liveId))
        if (!matched || !isShowLive(matched)) {
          debugLog('live', '①直播:开放公演列表已无本场进行中公演，判定下播')
          finishLiveEnded('list')
          return
        }
        debugLog('live', '①直播:本场公演仍在进行中，按加载失败处理')
      }
      catch (error) {
        debugLog('live', `①直播:开放公演状态查询失败，按加载失败处理 ${error}`)
      }
    }
    if (isStale())
      return
    markLoadFailed('stream')
  }
  finally {
    confirmingEnding = false
  }
}

function closeLiveEnded() {
  debugLog('live', `①直播:收到 CLOSELIVE，直播结束（liveId=${props.liveId}）`)
  // 走统一入口，避免推送路径漏报 live:end
  finishLiveEnded('push')
}

/**
 * 连麦/PK 换流信号（INFORM_PULL_STREAM）：推流地址主体不变、token 变，
 * 拉详情拿新 token 重建本地会话；地址没变则跳过。
 * 不走重试计数——重建失败才转重试链兜底；下播判决归 CLOSELIVE 与详情/列表状态确认
 */
async function handleLiveRestream() {
  debugLog('live', '①直播:收到换流信号（连麦/PK），拉详情换 token 重建流')
  mediaLoading.value = true
  try {
    const data = await session.fetchLiveDetail({ syncAnnouncement: true })
    if (isManuallyUnmounted.value || liveEnded.value)
      return
    // 换流期间若已转回放态，直接进下播结束卡，不把 VOD 地址喂给直播转流链
    if (isEndedLiveDetail(data, props.source)) {
      debugLog('live', '①直播:换流时详情已转为回放，判定本场下播')
      finishLiveEnded('detail')
      return
    }
    session.applyLiveDetail(data)
    if (!data.playStreamPath && props.source === 'user') {
      debugLog('live', '①直播:换流时未返回可用播放地址，转重试链兜底')
      retry.schedule()
      return
    }
    if (!chatroomId.value)
      void session.refreshLiveRoom()
    if (props.source !== 'bilibili' && data.playStreamPath && data.playStreamPath === activeRtmpUrl.value) {
      debugLog('live', '①直播:换流信号但详情地址未变，跳过重建')
      mediaLoading.value = false
      return
    }
    const started = await session.restartLiveStream(data.playStreamPath)
    if (!started && !data.playStreamPath) {
      debugLog('live', '①直播:换流时未返回可用播放地址，转重试链兜底')
      retry.schedule()
    }
  }
  catch (error) {
    if (error instanceof Error && isLiveEndedMessage(error.message)) {
      debugLog('live', `①直播:换流时详情反馈「${error.message}」，判定本场下播`)
      finishLiveEnded('error')
      return
    }
    if (error instanceof Error && isLiveRemovedMessage(error.message)) {
      debugLog('live', `①直播:换流时详情反馈「${error.message}」，关闭直播窗口`)
      session.stopStreamNow()
      closeUnavailableLive()
      return
    }
    // 换流期间详情失败不关窗（可能是瞬时抖动）：交给断流重试链兜底
    debugLog('live', `①直播:换流重建失败，转重试链兜底 ${error}`)
    retry.schedule()
  }
}

// ── 录制 ─────────────────────────────────────────────────────────
// 录制走原始 RTMP 直存文件，与页面 HTTP-FLV 链路解耦；目录校验 / 文件名 / 任务下发归 useMediaDownload。
// 状态查询与停止取共享任务 store，与下载页是否挂载无关
const { running: recording, busy: recordBusy, onActionClick: onRecordClick } = useMediaDownload({
  kind: 'record',
  liveId: () => props.liveId,
  getRealName: () => realName.value,
  startTime: () => props.startTime,
  ext: () => 'flv',
  separator: () => ' ',
  // 每次录制都拉最新详情：直播的 RTMP 地址会随推流变化，用缓存的旧地址可能拉不到流
  getUrl: async () => {
    if (props.source === 'bilibili')
      return null
    try {
      const detail = await session.fetchLiveDetail()
      // 下播后的详情是回放 VOD（review=true / https），不能喂给录制 ffmpeg；
      // 返回 '' 让主进程按“直播已结束”正常收尾，而不是继续录回放或拿旧地址重试。
      return resolveRecordSourceUrl(detail, props.source)
    }
    catch (error) {
      // 失败原因已由 apis.ts 的 request() 统一弹窗提示（直播已下架/网络错误）
      debugLog('live', `①直播:获取录制源地址失败 ${error}`)
      // 下播/下架是终结态：通知主进程结束录制；普通网络错误返回 null，保留退回旧地址重试的机会
      if (error instanceof Error && (isLiveEndedMessage(error.message) || isLiveRemovedMessage(error.message)))
        return ''
      return null
    }
  },
})

// ── 键盘快捷键（窗口级监听：按键只到 OS 激活的播放窗） ──────────────────────
// 键位单源在 useMediaShortcuts：直播不接 ←/→（seek 无意义），电台只禁画面旋转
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

/** 挂载播放器；环境不支持 HTTP-FLV 时统一在此提示 */
function mountPlayer(path: string) {
  if (!player.setupPlayer(path)) {
    ElMessage.error('当前环境不支持 HTTP-FLV 直播播放')
    return
  }
  // 空地址时播放器并未挂载，等真正拿到本地 FLV 地址再开始计时
  if (path)
    armStallWatchdog()
}

/** 续播：浮窗回到前台 / 重新挂载时按播放器现存状态恢复 */
async function resumeLive() {
  if (isManuallyUnmounted.value)
    return
  await acquireSleepBlocker()
  elapsedTimer.resume()
  if (player.hasPlayer()) {
    player.play()
  }
  else if (localPlaybackUrl.value) {
    mountPlayer(localPlaybackUrl.value)
  }
  else {
    await session.getLiveOne()
  }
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
  // 播放器实例跟随播放地址：地址一变就重建。
  // 首次播放 / 断流重试 / 恢复播放都只是「写 localPlaybackUrl」，
  // 重建播放器的逻辑收敛在这一处（immediate 让首挂载也走同一条路径）。
  playerWatchStopHandle = watch(
    () => localPlaybackUrl.value,
    (newPath) => {
      if (isManuallyUnmounted.value)
        return
      mountPlayer(newPath)
    },
    { immediate: true },
  )

  // 迷你窗存在即启动播放会话
  resumeLive()
})

onUnmounted(() => {
  livePerfSampler?.stop()
  livePerfSampler = null
  // 先 dispose：所有在途异步回包（详情响应、开会话响应）立即失效
  session.dispose()
  stopStallTimer()
  retry.clearTimer()
  clearQualityMenuTimer()
  elapsedTimer.pause()
  if (playerWatchStopHandle) {
    playerWatchStopHandle()
    playerWatchStopHandle = null
  }
  player.destroyPlayer()
  player.resetMediaElement()
  // 组件真被卸载时兜底上报；窗口销毁走 FloatWindowApp 的 flushPlayDuration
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
      <!-- 直播弹幕（B 站公演源 + 口袋互动消息）：与 video-wrapper 同级，故不参与画面旋转；
           left/width 由脚本锚画面左右（不越黑边），上下贴窗口（画面上下有黑边时照旧铺上去）。
           加载中一并隐藏：加载蒙层要盖住全部浮层，气泡不悬在加载态上 -->
      <div
        v-show="showDanmaku && !mediaLoading && !liveEnded"
        class="danmaku-list"
        :class="{ 'is-compact': compact }"
        :style="{ fontSize: `${danmakuFontSize}px`, ...danmakuPosition }"
      >
        <DanmakuBubbles :get-items="getDanmakuItems" :compact="compact" :plain="danmakuFloating" />
      </div>

      <!-- 弹幕输入条：展开时压在控制条上方，气泡层随之抬起（useDanmakuLayer 的 extraBottom）。
           回车发送、Esc 收起；正文长度上限与主进程校验同源 -->
      <div v-if="danmakuComposeOpen" class="danmaku-compose">
        <input
          ref="inputRef"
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

      <!-- 下播结束态：复盘卡盖住画面；没拉到复盘（未登录/接口失败）时退化为简版卡 -->
      <div v-if="liveEnded" class="live-end" :class="{ 'is-compact': compact }">
        <div class="live-end__title">
          直播已结束
        </div>
        <div class="live-end__name" :title="realName">
          {{ realName }}
        </div>
        <div class="live-end__stats">
          <span class="live-end__stat">时长 {{ endDurationText }}</span>
          <span v-if="endOnline > 0" class="live-end__stat">总观看 {{ formatViewNum(endOnline) }}</span>
          <span v-if="endGift > 0" class="live-end__stat">礼物 {{ formatViewNum(endGift) }}</span>
        </div>
        <div v-if="endTopUsers.length" class="live-end__tops">
          <div v-for="(item, index) in endTopUsers" :key="item.user.userId || index" class="live-end__top">
            <img
              v-if="item.user.userAvatar && !failedEndAvatars.has(item.user.userId || String(index))"
              class="live-end__avatar"
              :src="Tools.sourceUrl(item.user.userAvatar)"
              referrerpolicy="no-referrer"
              alt=""
              @error="failedEndAvatars.add(item.user.userId || String(index))"
            >
            <span v-else class="live-end__avatar live-end__avatar--fallback">{{ (item.user.userName || '神')[0] }}</span>
            <span class="live-end__top-name" :title="item.user.userName">{{ item.user.userName }}</span>
            <span class="live-end__top-money">{{ item.money.toLocaleString() }}</span>
          </div>
        </div>
        <button class="live-end__close" @click="emit('close')">
          关闭
        </button>
      </div>

      <PlayerLoading
        v-if="mediaLoading && !liveEnded && !loadFailed"
        :masked="isRadio"
        :background="coverImage"
        :label="loadingView.label"
        :hint="loadingView.hint"
      />

      <!-- 加载失败（流异常 / 详情失败 / 网络断开）：复用结束卡外壳，文案按来源派生 -->
      <div v-if="loadFailed && !liveEnded" class="live-end live-load-failed" :class="{ 'is-compact': compact }">
        <div class="live-end__title">
          {{ loadFailure?.title }}
        </div>
        <div class="live-end__name" :title="realName">
          {{ realName }}
        </div>
        <div class="live-load-failed__hint">
          {{ loadFailure?.hint }}
        </div>
        <button class="live-end__close" @click="retryAfterStall">
          {{ loadFailure?.action }}
        </button>
      </div>
      <!-- 悬浮按钮整组随加载与失败卡隐藏：蒙层盖住全部浮层，且流就绪前录制无从谈起 -->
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

      <!-- 互动榜共用弹幕层的画面锚点，独立于弹幕开关；公告入口在浮窗标题栏。 -->
      <div
        v-if="!mediaLoading && !liveEnded && !loadFailed && panelUsers.length"
        class="live-panels"
        :class="{ 'has-rotate-actions': liveType === 1, 'has-record-action': props.source !== 'bilibili' }"
        :style="rankPosition"
        @dblclick.stop
      >
        <template v-if="panelUsers.length && rankVisible">
          <button
            v-if="!rankPanel.expanded.value"
            :ref="rankPanel.toggleEl"
            type="button"
            class="live-panel-summary"
            :title="liveAllMoney > 0 ? `展开${activePanelLabel}，本场累计礼物 ${liveAllMoney.toLocaleString()}` : `展开${activePanelLabel}`"
            :aria-label="`展开${activePanelLabel}，共 ${panelUsers.length} 人${liveAllMoney > 0 ? `，本场累计礼物 ${liveAllMoney.toLocaleString()}` : ''}`"
            aria-expanded="false"
            @click="rankPanel.toggle"
          >
            <MediaIcon name="trophy" class="live-panel-summary__icon" />
            <span class="rank-collapsed__avatars" aria-hidden="true">
              <template v-for="(user, index) in panelUsers.slice(0, 3)" :key="panelAvatarKey(user, index)">
                <img
                  v-if="user.avatar && !failedRankAvatars.has(panelAvatarKey(user, index))"
                  class="rank-panel__avatar rank-collapsed__avatar"
                  :src="Tools.sourceUrl(user.avatar)"
                  referrerpolicy="no-referrer"
                  loading="lazy"
                  alt=""
                  @error="failedRankAvatars.add(panelAvatarKey(user, index))"
                >
                <span
                  v-else
                  class="rank-panel__avatar rank-panel__avatar--fallback rank-collapsed__avatar"
                >{{ (user.userName || '神')[0] }}</span>
              </template>
            </span>
            <span v-if="liveAllMoney > 0" class="rank-collapsed__gift">
              {{ formatViewNum(liveAllMoney) }}
            </span>
          </button>

          <div
            v-else
            id="live-rank-panel"
            class="live-panel"
            role="region"
            :aria-label="activePanelLabel"
          >
            <div class="live-panel__title">
              <div
                v-if="canSwitchPanelSource"
                class="live-panel__sources"
                role="tablist"
                aria-label="榜单类型"
              >
                <button
                  type="button"
                  role="tab"
                  class="live-panel__source"
                  :class="{ 'is-active': activePanelSource === 'cohost' }"
                  :aria-selected="activePanelSource === 'cohost'"
                  @click="selectPanelSource('cohost')"
                >
                  连麦榜
                </button>
                <span class="live-panel__source-sep" aria-hidden="true">/</span>
                <button
                  type="button"
                  role="tab"
                  class="live-panel__source"
                  :class="{ 'is-active': activePanelSource === 'rank' }"
                  :aria-selected="activePanelSource === 'rank'"
                  @click="selectPanelSource('rank')"
                >
                  互动榜
                </button>
              </div>
              <button
                v-else
                type="button"
                class="live-panel__heading"
                :title="`收起${activePanelLabel}`"
                :aria-label="`收起${activePanelLabel}`"
                aria-expanded="true"
                @click="rankPanel.toggle"
              >
                <MediaIcon name="trophy" />
                <span>{{ activePanelLabel }}</span>
              </button>
              <button
                :ref="rankPanel.toggleEl"
                type="button"
                class="live-panel__collapse"
                :title="`收起${activePanelLabel}`"
                :aria-label="`收起${activePanelLabel}`"
                aria-expanded="true"
                @click="rankPanel.toggle"
              >
                <span class="live-panel__end">
                  <span v-if="liveAllMoney > 0" class="live-panel__meta" :title="`本场累计礼物 ${liveAllMoney.toLocaleString()}`">
                    礼物 {{ formatViewNum(liveAllMoney) }}
                  </span>
                  <MediaIcon name="chevronDown" class="live-panel__chevron is-open" />
                </span>
              </button>
            </div>
            <div class="live-panel__body">
              <div
                v-for="(user, index) in panelUsers.slice(0, 10)"
                :key="panelAvatarKey(user, index)"
                class="rank-panel__row"
              >
                <span class="rank-panel__index" :class="{ 'is-top': index < 3 }">{{ index + 1 }}</span>
                <img
                  v-if="user.avatar && !failedRankAvatars.has(panelAvatarKey(user, index))"
                  class="rank-panel__avatar"
                  :src="Tools.sourceUrl(user.avatar)"
                  referrerpolicy="no-referrer"
                  loading="lazy"
                  alt=""
                  @error="failedRankAvatars.add(panelAvatarKey(user, index))"
                >
                <span v-else class="rank-panel__avatar rank-panel__avatar--fallback">{{ (user.userName || '神')[0] }}</span>
                <span class="rank-panel__name" :title="user.userName || '神秘用户'">{{ user.userName || '神秘用户' }}</span>
                <span v-if="user.level || user.money || user.score !== undefined" class="rank-panel__meta">
                  <span v-if="user.level" class="rank-panel__level">Lv.{{ user.level }}</span>
                  <span v-if="user.money" class="rank-panel__money">{{ user.money.toLocaleString() }}</span>
                  <span v-if="user.score !== undefined" class="rank-panel__money" :title="`连麦贡献值 ${user.score.toLocaleString()}`">{{ formatCohostScore(user.score) }}</span>
                </span>
              </div>
            </div>
          </div>
        </template>
      </div>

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
          <!-- 发送弹幕排最左；隐藏消息时按钮保留（会话未断），只有输入条随开关收起 -->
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

          <!-- 弹幕开关：只切显隐，不断开互动会话；未登录保留禁用入口并提示登录 -->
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

          <!-- 摆放切换：左侧黑边够宽时出现，不挡画面是刚需 -->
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

          <!-- 互动榜入口：只在本场有榜单数据时出现。 -->
          <button
            v-if="panelUsers.length"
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
          <div
            class="mini-quality"
            @pointerenter="openQualityMenu"
            @pointerleave="scheduleCloseQualityMenu"
            @dblclick.stop
          >
            <button
              type="button"
              class="player-capsule__btn mini-quality__btn live-quality"
              :class="{ 'is-open': qualityMenuOpen, 'is-active': preferredBilibiliQn !== null }"
              :disabled="qualitySwitching"
              :title="`当前实际画质：${streamQualityLabel}（qn=${activeBilibiliQn}）· 点击切换`"
              :aria-label="`切换 B 站画质，当前 ${streamQualityLabel}`"
              :aria-expanded="qualityMenuOpen"
              @click.stop="toggleQualityMenu"
            >
              <span>{{ streamQualityLabel }}</span>
              <MediaIcon name="chevronDown" class="mini-quality__chevron" :class="{ 'is-open': qualityMenuOpen }" />
            </button>
            <div v-if="qualityMenuOpen" class="mini-quality__panel" role="menu">
              <button
                type="button"
                class="mini-quality__option"
                :class="{ 'is-current': preferredBilibiliQn === null }"
                role="menuitemradio"
                :aria-checked="preferredBilibiliQn === null"
                @click.stop="selectQuality(null)"
              >
                自动
              </button>
              <button
                v-for="item in qualityOptions"
                :key="item.qn"
                type="button"
                class="mini-quality__option"
                :class="{ 'is-current': preferredBilibiliQn === item.qn, 'is-disabled': isQualityUnavailable(item.qn) }"
                :disabled="isQualityUnavailable(item.qn)"
                :title="isQualityUnavailable(item.qn) ? '当前不可用' : undefined"
                role="menuitemradio"
                :aria-checked="preferredBilibiliQn === item.qn"
                :aria-disabled="isQualityUnavailable(item.qn)"
                @click.stop="selectQuality(item.qn)"
              >
                {{ item.label }}
              </button>
            </div>
          </div>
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
  /* 输入条与胶囊的间距；输入条自身高度 = 胶囊高（上下内距同用 --fp-capsule-pad）。
     气泡层的 extraBottom 直接读 --dm-compose-clearance，改尺寸只改这三条 */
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

/* 加载期间隐藏媒体元素本体，避免浏览器原生 buffering 转圈与自定义 overlay 叠加 */
.video-box .media-hidden {
  opacity: 0;
}

.video-box-background {
  background: var(--stage-bg);
}

/* 实色深底不用磨砂：悬在视频上的 backdrop-filter 每帧成本高（与榜单面板同一理由） */
.live-end {
  position: absolute;
  inset: 0;
  z-index: 35;
  --le-text: #{fp(12px, 15px)};
  --le-avatar: #{fp(21px, 28px)};
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: calc(var(--fp-gap) * 2);
  padding: fp(13px, 22px);
  background: var(--stage-bg);
  color: #fff;
  text-align: center;
  user-select: none;
}

.live-end__title {
  font-size: fp(16px, 20px);
  font-weight: 700;
  letter-spacing: 1px;
}

.live-end__name {
  max-width: 100%;
  font-size: fp(13px, 16px);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.live-end__stats {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: fp(5px, 8px);
}

.live-end__stat {
  padding: fp(3px, 5px) fp(10px, 16px);
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.1);
  font-size: var(--le-text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.live-end__tops {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  max-width: fp(230px, 320px);
  margin-top: 2px;
}

.live-end__top {
  display: flex;
  align-items: center;
  gap: calc(var(--fp-gap) * 2);
  font-size: var(--le-text);
}

.live-end__avatar {
  flex: none;
  width: var(--le-avatar);
  height: var(--le-avatar);
  border-radius: 50%;
  object-fit: cover;
}

.live-end__avatar--fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.8);
  font-size: 11px;
  font-weight: 600;
}

.live-end__top-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  opacity: 0.9;
}

.live-end__top-money {
  flex: none;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #f7ba2a;
}

.live-end__close {
  margin-top: 4px;
  padding: fp(5px, 8px) fp(17px, 26px);
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: var(--le-text);
  color: #fff;
  background: linear-gradient(135deg, var(--brand-primary-light), var(--brand-primary));
  cursor: pointer;
}

.live-end__close:hover {
  background: var(--gradient-brand-hover);
}

/* 加载失败卡复用结束卡外壳，只补一行原因说明 */
.live-load-failed__hint {
  max-width: fp(240px, 340px);
  font-size: var(--le-text);
  line-height: 1.6;
  opacity: 0.72;
}

/* compact 小浮窗：收紧间距与字号，榜单同步缩小保留（窄窗高度够，只省横向） */
.live-end.is-compact {
  gap: 6px;
  padding: 10px;
}

.live-end.is-compact .live-end__title {
  font-size: 16px;
}

.live-end.is-compact .live-end__name {
  font-size: 13px;
}

.live-end.is-compact .live-end__stat {
  padding: 3px 10px;
  font-size: 12px;
}

.live-end.is-compact .live-end__tops {
  gap: 3px;
  max-width: 100%;
}

.live-end.is-compact .live-end__top {
  gap: 6px;
  font-size: 12px;
}

.live-end.is-compact .live-end__avatar {
  width: 20px;
  height: 20px;
}

/* 送礼默认用互动榜同款金色；弹框展开时与发送弹幕开关同款实色常亮，移入弹框也不回退。 */
.gift-toggle {
  color: #f7ba2a;

  &.is-on,
  &.is-on:hover {
    background: var(--color-lives);
    color: #fff;
  }
}

/* 送礼可用时，小窗最多 8 个按钮，优先保留时长。 */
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

/* 工具栏状态段：放不下时优先保留直播时长。 */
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

/* 在线人数优先级最低：空间不足时收缩并省略（真让出空间，不是留着空档只不画字） */
.live-online {
  flex: 0 1 auto;
  min-width: 0;
  margin-left: 1px;
  font-size: var(--fp-font-sm);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 弹幕缺口的空态：只解释不催促（可能只是官方还没开播），em 性弱于在线人数 */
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

/* 公演直播源角标：只说明当前来自 48 还是 B 站，弱化到不抢 LIVE/时长 */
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

/* 画质切换：与倍速同款锚点 + 上浮面板（位于 MiniControls #quality 插槽，不放进可收缩的 .live-status） */
.mini-quality {
  position: relative;
  flex-shrink: 0;

  &__btn {
    width: auto;
    min-width: 0;
    padding: 0 fp(5px, 7px);
    border-radius: var(--radius-pill);
    font-size: var(--fp-font-sm);
    font-weight: 600;
    color: rgba(255, 255, 255, 0.86);

    &.is-open {
      background: var(--player-glass-hover);
    }

    &.is-active {
      color: var(--brand-secondary);
    }

    &:disabled {
      opacity: 0.5;
      cursor: default;
    }
  }

  &__chevron {
    width: fp(11px, 13px);
    height: fp(11px, 13px);
    margin-left: fp(1px, 2px);
    transition: transform 0.15s ease;

    &.is-open {
      transform: rotate(180deg);
    }
  }

  &__panel {
    position: absolute;
    bottom: calc(100% + #{fp(1px, 2px)});
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: fp(180px, 240px);
    overflow-y: auto;
    padding: fp(4px, 5px);
    border-radius: fp(10px, 12px);
    background: var(--player-glass-bg);
    box-shadow: inset 0 0 0 1px var(--player-glass-ring);
    z-index: 35;
  }

  &__option {
    padding: fp(3px, 4px) fp(9px, 11px);
    border: none;
    border-radius: var(--radius-xs);
    font-family: inherit;
    font-size: var(--fp-font-sm);
    color: rgba(255, 255, 255, 0.86);
    background: transparent;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color 0.15s ease,
      color 0.15s ease;

    &:hover {
      color: #fff;
      background: var(--player-glass-hover);
    }

    &.is-current {
      font-weight: 600;
      color: var(--brand-secondary);
      background: rgba(255, 255, 255, 0.1);
    }

    &:disabled,
    &.is-disabled {
      color: rgba(255, 255, 255, 0.32);
      background: transparent;
      cursor: not-allowed;
    }

    &:disabled:hover,
    &.is-disabled:hover {
      color: rgba(255, 255, 255, 0.32);
      background: transparent;
    }
  }
}

/* 弹幕开关：开启时图标转品牌色（按钮尺寸 / hover 白纱见全局 .player-capsule__btn） */
.danmaku-toggle.is-on {
  color: var(--brand-secondary);
}

/* 未登录置灰态：视觉弱化但不锁死点击（点击 toast 引导登录），不响应 hover / 按压 */
.danmaku-toggle.is-disabled {
  opacity: 0.45;

  &:hover,
  &:active {
    background: transparent;
    transform: none;
  }
}

.danmaku-float-toggle {
  /* 开启才转玫粉 */
  color: rgba(255, 255, 255, 0.72);

  &.is-on {
    color: var(--brand-secondary);
  }
}

/* 发送开关：激活（输入条展开）时整钮转实色红底、图标反白，hover 不改（保持「正在发」） */
.danmaku-send-toggle {
  color: var(--brand-secondary);

  &.is-on,
  &.is-on:hover {
    background: var(--color-lives);
    color: #fff;
  }

  /* 成员房间禁言：视觉置灰但保留点击（点击 toast 说明原因，与未登录弹幕开关同款） */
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
  /* 层级在控制条（20）之上、悬浮按钮（30）之下：输入条只与胶囊上下相邻，不参与争抢 */
  z-index: 22;
  left: 50%;
  transform: translateX(-50%);
  bottom: calc(var(--fp-control-gap) + var(--fp-capsule-btn) + 2 * var(--fp-capsule-pad) + var(--dm-compose-gap));
  width: min(calc(100% - 2 * #{fp(12px, 18px)}), 520px);
  display: flex;
  align-items: center;
  gap: var(--fp-capsule-pad);
  /* 上下内距与胶囊同源：输入条总高恒等于胶囊高，气泡层的避让量才不用跟着分辨率改 */
  padding: var(--fp-capsule-pad) var(--fp-capsule-pad) var(--fp-capsule-pad) #{fp(7px, 12px)};
  border-radius: var(--radius-pill);
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
}

.danmaku-compose__input {
  flex: 1;
  min-width: 0;
  /* 去掉原生控件外观：窗口无边框，原生 input 的浅色底在视频上过亮 */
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
  /* 置灰只降不透明度、不改底色：深色胶囊里换底色会显得按钮消失 */
  opacity: 0.45;
  cursor: default;
}

/* 互动榜开关激活时转金色。 */
.live-panel-toggle.is-on {
  color: #f7ba2a;
}

/* 互动榜收起态：一条可点的排行摘要，短内容按实际宽度显示。 */
.live-panel-summary {
  flex: none;
  display: flex;
  align-items: center;
  gap: fp(4px, 6px);
  box-sizing: border-box;
  max-width: min(100%, #{fp(232px, 288px)});
  padding: fp(4px, 7px) fp(8px, 11px);
  border: 0;
  border-radius: fp(9px, 13px);
  background: rgba(0, 0, 0, 0.72);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1);
  color: #fff;
  font: inherit;
  font-size: var(--fp-font);
  line-height: 1.4;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition:
    background-color 0.15s ease,
    box-shadow 0.15s ease;

  &:hover {
    background: rgba(0, 0, 0, 0.8);
    box-shadow: inset 0 0 0 1px rgba(247, 186, 42, 0.36);
  }
}

.live-panel-summary__icon {
  flex: none;
  font-size: fp(16px, 20px);
  color: #f7ba2a;
}

.rank-collapsed__gift {
  flex: none;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #f7ba2a;
}

.rank-collapsed__avatars {
  display: flex;
  align-items: center;
}

.rank-collapsed__avatar {
  flex: none;
  margin-left: fp(-6px, -8px);
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.78);

  &:first-child {
    margin-left: 0;
  }
}

.live-panels {
  /* 右上角操作组实际占用的宽度 + 与面板之间的安全间距；由下方按存在的按钮组合取值。 */
  --panel-action-reserve: 0px;

  position: absolute;
  right: var(--fp-inset);
  bottom: calc(var(--fp-control-gap) + var(--dm-compose-clearance));
  z-index: 29;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--fp-gap);
  pointer-events: none;

  > * {
    /* 始终贴左上角：窄窗不与右上角按钮抢位，改为连续收窄，避免跨断点时整组向下跳。 */
    max-width: min(calc(100% - var(--panel-action-reserve)), #{fp(232px, 288px)});
    pointer-events: auto;
  }

  &.has-rotate-actions {
    --panel-action-reserve: calc(3 * var(--fp-btn) + 4px + var(--fp-gap));
  }

  &.has-record-action {
    --panel-action-reserve: calc(var(--fp-btn) + var(--fp-gap));
  }

  /* 旋转胶囊（3 个按钮，中间角度多 4px）+ 间距 + 录制按钮，再留一个间距。 */
  &.has-rotate-actions.has-record-action {
    --panel-action-reserve: calc(4 * var(--fp-btn) + 4px + 2 * var(--fp-gap));
  }
}

.live-panel {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: min(100%, #{fp(232px, 288px)});
  max-height: 45%;
  min-height: 0;
  padding: fp(7px, 12px) fp(8px, 14px);
  border-radius: fp(9px, 13px);
  /* 实色深底（非磨砂）：理由同 .live-end */
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: var(--fp-font);
  line-height: 1.4;
  user-select: none;
}

.live-panel__title {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--fp-gap);
  width: 100%;
  padding: 0 0 fp(5px, 8px);
  margin: 0 0 fp(3px, 6px);
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  font-weight: 600;
  color: #f7ba2a;
  transition:
    color 0.15s ease,
    border-color 0.15s ease;

  &:hover {
    color: #ffd166;
    border-bottom-color: rgba(247, 186, 42, 0.42);
  }
}

.live-panel__heading,
.live-panel__collapse {
  display: inline-flex;
  align-items: center;
  gap: var(--fp-gap);
  min-width: 0;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: fp(2px, 4px);
  font: inherit;
  color: inherit;
  background: transparent;
  cursor: pointer;
}

.live-panel__collapse {
  flex-shrink: 0;
  margin-left: auto;
}

.live-panel__sources {
  display: inline-flex;
  align-items: center;
  gap: fp(2px, 4px);
  min-width: 0;
}

.live-panel__source {
  padding: 0;
  border: 0;
  border-radius: fp(2px, 4px);
  font: inherit;
  font-weight: 500;
  line-height: inherit;
  color: rgba(255, 255, 255, 0.52);
  background: transparent;
  cursor: pointer;
  transition: color 0.15s ease;

  &:hover {
    color: rgba(255, 255, 255, 0.88);
  }

  &.is-active {
    color: #f7ba2a;
    font-weight: 600;
    cursor: default;
  }

  &:focus-visible {
    outline: 2px solid #f7ba2a;
    outline-offset: 2px;
  }
}

.live-panel__source-sep {
  color: rgba(255, 255, 255, 0.32);
  font-weight: 400;
}

.live-panel__end {
  display: inline-flex;
  align-items: center;
  gap: var(--fp-gap);
  min-width: 0;
  margin-left: auto;
}

.live-panel__meta {
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fp-font-sm);
  font-variant-numeric: tabular-nums;
}

.live-panel__body {
  overflow-x: hidden;
  overflow-y: auto;
  padding-block: fp(1.5px, 3px);
}

.live-panel__chevron {
  flex: none;
  color: rgba(255, 255, 255, 0.68);
  transition:
    color 0.15s ease,
    transform 0.15s ease;

  &.is-open {
    transform: rotate(180deg);
  }
}

.live-panel__title:hover .live-panel__chevron {
  color: #fff;
}

.live-panel-summary:focus-visible,
.live-panel__heading:focus-visible,
.live-panel__collapse:focus-visible,
.live-panel-toggle:focus-visible {
  outline: 2px solid #f7ba2a !important;
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .live-panel-summary,
  .live-panel__chevron {
    transition: none;
  }
}

.rank-panel__row {
  display: flex;
  align-items: center;
  gap: fp(5px, 8px);
  & + & {
    margin-top: fp(3px, 6px);
  }
}

/* 序号与尾部徽标按 em 定宽：字号已随浮层曲线走，宽跟着字号走即可，不必再写一条曲线 */
.rank-panel__index {
  flex: none;
  min-width: 1.35em;
  text-align: center;
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}

.rank-panel__index.is-top {
  font-weight: 700;
  color: #f7ba2a;
  opacity: 1;
}

.rank-panel__avatar {
  flex: none;
  width: fp(18px, 24px);
  height: fp(18px, 24px);
  border-radius: 50%;
  object-fit: cover;
}

.rank-panel__avatar--fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.8);
  font-size: var(--fp-font-sm);
  font-weight: 600;
}

.rank-panel__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rank-panel__meta {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--fp-gap);
}

/* 等级徽标：小胶囊；min-width 定宽让各行徽标纵向对齐 */
.rank-panel__level {
  flex: none;
  min-width: 3.2em;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 999px;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  line-height: 1.5;
  text-align: center;
  color: #fff;
  background: var(--brand-primary);
}

.rank-panel__money {
  flex: none;
  min-width: 3.1em;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  line-height: 1.36;
  color: #f7ba2a;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

@media (width < 340px) {
  .live-panels.has-rotate-actions {
    .rank-panel__row .rank-panel__avatar,
    .rank-panel__level {
      display: none;
    }

    .rank-panel__money {
      min-width: 0;
    }
  }
}

@media (width < 280px) {
  .live-panels {
    .rank-panel__row .rank-panel__avatar,
    .rank-panel__level {
      display: none;
    }

    .rank-panel__money {
      min-width: 0;
    }
  }
}

/* 悬浮按钮（录制）与右上角容器样式为全局 .player-actions / .action-btn，见 app.scss */

.live-dot {
  width: fp(7px, 10px);
  height: fp(7px, 10px);
  border-radius: 50%;
  /* 与标题栏「直播」徽章同色 */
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
