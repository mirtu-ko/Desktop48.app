<script setup lang="ts">
import type { PlaybackSource } from '@common/float-window'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useDanmakuLayer } from '@renderer/composables/use-danmaku-layer'
import { findBarrageIndex } from '@renderer/composables/use-danmaku-overlay'
import { useDanmakuRetention } from '@renderer/composables/use-danmaku-retention'
import useMediaDownload from '@renderer/composables/use-media-download'
import { useMediaShortcuts } from '@renderer/composables/use-media-shortcuts'
import { usePlaybackDanmaku } from '@renderer/composables/use-playback-danmaku'
import { usePlaybackEngine } from '@renderer/composables/use-playback-engine'
import { usePlayerControlsVisibility } from '@renderer/composables/use-player-controls-visibility'
import { useSleepBlocker } from '@renderer/composables/use-sleep-blocker'
import { useVideoRotation } from '@renderer/composables/use-video-rotation'
import { loadLiveDetail } from '@renderer/services/live-detail'
import { danmakuPlacement, ensureDanmakuPlacement, setDanmakuPlacement } from '@renderer/stores/danmaku-placement'
import { debugLog } from '@renderer/utils/debug'
import { resolveCarouselImages } from '@renderer/utils/live-stream'
import { flushPlayDuration, markPlayDurationStarted } from '@renderer/utils/play-duration'
import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import { formatMediaTime } from '@renderer/utils/time-format'
import Tools from '@renderer/utils/tools'
import { trackEvent } from '@renderer/utils/umami'
import { useEventListener } from '@vueuse/core'
import dayjs from 'dayjs'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import DanmakuBubbles from './DanmakuBubbles.vue'
import MiniControls from './MiniControls.vue'
import PlayerLoading from './PlayerLoading.vue'
import RadioStage from './RadioStage.vue'
import RotationControls from './RotationControls.vue'

const props = withDefaults(defineProps<{
  liveId: string
  startTime: number
  /** 数据源：user=用户直播回放(getLiveOne)，open=开放公演回放(getOpenLiveOne) */
  source?: PlaybackSource
  /** open 模式下的顶部头像（公演封面，完整 URL） */
  avatarUrl?: string
  /** 首帧加载态封面兜底（相对路径或完整 URL） */
  coverUrl?: string
  /** 紧凑模式：缩小弹幕字号与玻璃条尺寸，适配小尺寸独立播放窗 */
  compact?: boolean
}>(), {
  source: 'user',
  avatarUrl: '',
  coverUrl: '',
  compact: false,
})

const emit = defineEmits<{
  avatar: [url: string]
  aspect: [aspect: number]
  playing: [playing: boolean]
  source: [url: string]
}>()

const playStreamPath = ref('')

// 复制入口需要回放原始 VOD 地址（m3u8 / mp4），详情解析后上报
watch(playStreamPath, url => emit('source', url), { immediate: true })

const isRadio = ref(false)
const nativeVideo = ref<HTMLVideoElement | null>(null)
// 电台模式的 audio 元素由 RadioStage 挂载/卸载时经 @audio 事件回传
const nativeAudio = ref<HTMLAudioElement | null>(null)
const carousels = ref<string[]>([])
const carouselTime = ref(5000)
const realName = ref('')
const userAvatar = ref('')
const coverImage = ref(Tools.sourceUrl(props.coverUrl || (props.source === 'open' ? props.avatarUrl : '')))
// 观看人数：取自回放详情 onlineNum，供「全部弹幕」面板头部展示（公演回放无此数据）
const onlineNumber = ref(0)

let playbackTracked = false
let disposed = false
const detailLoading = ref(false)
const detailError = ref('')

// 弹幕展示模式：实时堆叠 | 全部面板
type DanmakuMode = 'live' | 'all'
const danmakuMode = ref<DanmakuMode>('live')

// 「全部」面板的搜索词：命中全量弹幕（含尚未播放的部分）
const keyword = ref('')
const trimmedKeyword = computed(() => keyword.value.trim().toLowerCase())

const videoBoxRef = ref<HTMLElement | null>(null)

// 「全部」面板的滚动容器：打开面板时定位到播放头附近条目
const danmakuAllBodyRef = ref<HTMLElement | null>(null)

// 录播页只做两件事：按播放地址选 HLS / 原生 MP4（use-playback-engine）；
// 按录播资源加载弹幕，并在回退 / 重播时重置弹幕状态。
function getActiveMediaElement() {
  return isRadio.value ? nativeAudio.value : nativeVideo.value
}

// =========== 画面旋转 / 容器全屏 / 迷你控制条（与 LivePlayer 共用 useVideoRotation） ===========
// 旋转只作用于 video wrapper（弹幕层不旋转，但锚点取已交换宽高的 videoRect，全屏下也贴住画面左下角）
const {
  rotationAngle,
  videoRect,
  videoWrapperStyle,
  videoStyle,
  rotateHint,
  shortcutHint,
  showShortcutHint,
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
// =========== 画面旋转结束 ===========

// 播放/暂停上报父级：独立播放窗据此决定是否置顶（播放中才置顶）。
// 只上报「变化」而不带上初值：窗口刚打开时还在加载，此刻保持创建时的置顶态，
// 免得视频还没出画面就先掉到别的窗口后面。
watch(playing, value => emit('playing', value))

// 弹幕以「左下角玻璃条」呈现
const retainedCount = useDanmakuRetention()
const danmaku = usePlaybackDanmaku({
  getMedia: getActiveMediaElement,
  getRetainedCount: () => props.source === 'open' ? 0 : retainedCount.value,
})
const {
  currentTime,
  barrageUrl,
  hasBarrage,
  barrageLoaded,
  barrageEntries,
  danmakuOverlayItems,
  seekBarragesTo,
  onTimeUpdate: onDanmakuTimeUpdate,
  ensureBarragesLoaded,
  resetBarrageSource,
} = danmaku

/** 传给 MiniControls 的取值器：控制条自行读取 currentTime，PlaybackPlayer 模板不订阅进度 */
const timeSource = () => currentTime.value

/** 传给 DanmakuBubbles 的取值器：弹幕数组更新只重渲染气泡层，不带动整个播放器模板 */
function getDanmakuItems() {
  return danmakuOverlayItems.value
}

// 「全部」面板条目：无关键词直接引用全量数组，否则按内容 / 用户名过滤（忽略大小写）
const displayEntries = computed(() => {
  const kw = trimmedKeyword.value
  if (!kw)
    return barrageEntries.value
  return barrageEntries.value.filter(item =>
    item.content.toLowerCase().includes(kw)
    || item.username.toLowerCase().includes(kw),
  )
})

// 开播时间，与观看人数同处面板头部 meta 行
const startDate = computed(() => dayjs(props.startTime).format('YYYY-MM-DD HH:mm'))

// ===== 「全部」列表窗口渲染（热门直播间弹幕可达万级，全量同步渲染打开时必卡）=====
// 只渲染当前播放头附近一段，其余用上下占位撑高滚动条；滚动接近已渲染段边缘时再按块扩展。
// 窗外行高按文本长度粗估，只影响滚动条比例与占位高度，段内行全部真实布局、定位锚点不靠估算。
const DANMAKU_WINDOW_BEFORE = 100
const DANMAKU_WINDOW_AFTER = 300
/** 搜索态从头看起，初始段只给前向行数 */
const DANMAKU_WINDOW_SEARCH_FORWARD = 400
/** 滚动扩展每次增删的行数 */
const DANMAKU_WINDOW_CHUNK = 300
/** 距已渲染段边缘不足此像素时提前扩展，避免滚到头需要等待。
 * 约束：打开居中时视窗顶距段上沿 ≈ BEFORE×28 − clientHeight/2，须大于阈值；
 * 若把 BEFORE 调小到该值以下，程序化滚到锚点那次 scroll 事件会立刻自触发
 * 上行扩展（补偿后无感，但白渲染一块） */
const DANMAKU_WINDOW_EXPAND_THRESHOLD = 1200

const danmakuWindowStart = ref(0)
const danmakuWindowEnd = ref(0)

/** 当前列表窗口段（绝对下标 [start, end)） */
const danmakuWindowEntries = computed(() =>
  displayEntries.value.slice(danmakuWindowStart.value, danmakuWindowEnd.value),
)

/** 单行估高：上下内边距 10px + 每行约 18px；超过约一行宽度的文本按每 20 字折一行（封顶八行，
 * 超长弹幕实际可达十余行，封顶太低会把占位总高估得过于离谱） */
function estimateDanmakuRowHeight(item: { content: string, username: string }): number {
  const chars = item.content.length + Math.min(item.username.length, 10)
  const lines = chars <= 20 ? 1 : Math.min(8, 1 + Math.ceil((chars - 20) / 20))
  return lines * 18 + 10
}

function sumEstimatedDanmakuHeight(entries: Array<{ content: string, username: string }>, from: number, to: number): number {
  let total = 0
  for (let i = Math.max(0, from); i < Math.min(entries.length, to); i++)
    total += estimateDanmakuRowHeight(entries[i])
  return total
}

const danmakuTopSpacerHeight = computed(() =>
  sumEstimatedDanmakuHeight(displayEntries.value, 0, danmakuWindowStart.value),
)
const danmakuBottomSpacerHeight = computed(() =>
  sumEstimatedDanmakuHeight(displayEntries.value, danmakuWindowEnd.value, displayEntries.value.length),
)

/** 已播出的最后一条下标（还没播到第一条时为 0），定位与窗口重置共用；atTime 缺省取实时播放头 */
function danmakuAnchorIndex(entries: Array<{ seconds: number }>, atTime?: number): number {
  const now = atTime ?? getActiveMediaElement()?.currentTime ?? currentTime.value
  return Math.min(entries.length - 1, Math.max(0, findBarrageIndex(entries, now) - 1))
}

/** 把渲染窗口重置到播放头附近（搜索态从头开始），须在渲染前同步调用才能省下全量渲染 */
function resetDanmakuWindow(atTime?: number) {
  const entries = displayEntries.value
  if (trimmedKeyword.value || entries.length === 0) {
    danmakuWindowStart.value = 0
    danmakuWindowEnd.value = Math.min(entries.length, DANMAKU_WINDOW_SEARCH_FORWARD)
    return
  }
  const anchor = danmakuAnchorIndex(entries, atTime)
  danmakuWindowStart.value = Math.max(0, anchor - DANMAKU_WINDOW_BEFORE)
  danmakuWindowEnd.value = Math.min(entries.length, anchor + DANMAKU_WINDOW_AFTER)
}

let expandingDanmakuWindow = false
async function onDanmakuAllScroll() {
  const body = danmakuAllBodyRef.value
  if (!body || expandingDanmakuWindow || danmakuMode.value !== 'all')
    return
  const entries = displayEntries.value
  // 触发点按已渲染段边缘算、不是总滚动高度：总高含上下占位块，按总高触发要先滚穿整段
  // 占位空白才扩展（实测的「滚到边缘是空白」）。段上沿在 topSpacer 之下、段下沿在
  // bottomSpacer 之上，视窗距段沿的余量不足阈值就提前扩展；已滚进占位时余量为负同样触发
  const gapAboveSegment = body.scrollTop - danmakuTopSpacerHeight.value
  const gapBelowSegment = (body.scrollHeight - danmakuBottomSpacerHeight.value) - (body.scrollTop + body.clientHeight)
  // 跳转模式：拖滚动条到尽头时 scrollTop 一次落进占位区（整个视窗都在未渲染行里），
  // 只按块扩展要滚很多下才追得上、且 scrollTop 不变不再触发滚动事件——直接按 scrollTop
  // 的估高坐标反算目标行并重置窗口（纯估高总长与含实际行高的 scrollHeight 略有差，
  // 落点差几行属跳转可接受范围），再按行内偏移把落点对齐回去
  if (entries.length > 0 && (gapAboveSegment < -body.clientHeight || gapBelowSegment < -body.clientHeight)) {
    expandingDanmakuWindow = true
    try {
      let target = entries.length - 1
      let intra = -1
      let offset = 0
      for (let i = 0; i < entries.length; i++) {
        const height = estimateDanmakuRowHeight(entries[i])
        if (offset + height > body.scrollTop) {
          target = i
          intra = body.scrollTop - offset
          break
        }
        offset += height
      }
      danmakuWindowStart.value = Math.max(0, target - DANMAKU_WINDOW_BEFORE)
      danmakuWindowEnd.value = Math.min(entries.length, target + DANMAKU_WINDOW_AFTER)
      await nextTick()
      const bodyAfter = danmakuAllBodyRef.value
      const row = bodyAfter?.querySelector<HTMLElement>(`[data-danmaku-index="${target}"]`)
      if (bodyAfter && row) {
        // wanted 超出纯估高总长（拖到底）时 intra 仍为 -1：直接贴底
        bodyAfter.scrollTop = intra >= 0
          ? row.getBoundingClientRect().top - bodyAfter.getBoundingClientRect().top + bodyAfter.scrollTop - intra
          : bodyAfter.scrollHeight
      }
    }
    finally {
      expandingDanmakuWindow = false
    }
    return
  }
  const expandUp = danmakuWindowStart.value > 0 && gapAboveSegment < DANMAKU_WINDOW_EXPAND_THRESHOLD
  const expandDown = danmakuWindowEnd.value < entries.length && gapBelowSegment < DANMAKU_WINDOW_EXPAND_THRESHOLD
  if (!expandUp && !expandDown)
    return
  expandingDanmakuWindow = true
  try {
    const oldStart = danmakuWindowStart.value
    // 向上扩展会顶起已有行：先记住旧首行相对视窗的位置，渲染后按同一行位移把 scrollTop 补回去
    const oldFirstRow = expandUp
      ? body.querySelector<HTMLElement>(`[data-danmaku-index="${oldStart}"]`)
      : null
    const oldDelta = oldFirstRow
      ? oldFirstRow.getBoundingClientRect().top - body.getBoundingClientRect().top
      : 0
    if (expandUp)
      danmakuWindowStart.value = Math.max(0, oldStart - DANMAKU_WINDOW_CHUNK)
    if (expandDown)
      danmakuWindowEnd.value = Math.min(entries.length, danmakuWindowEnd.value + DANMAKU_WINDOW_CHUNK)
    await nextTick()
    const bodyAfter = danmakuAllBodyRef.value
    if (expandUp && bodyAfter && oldFirstRow) {
      const newFirstRow = bodyAfter.querySelector<HTMLElement>(`[data-danmaku-index="${oldStart}"]`)
      if (newFirstRow) {
        const newDelta = newFirstRow.getBoundingClientRect().top - bodyAfter.getBoundingClientRect().top
        bodyAfter.scrollTop += newDelta - oldDelta
      }
    }
  }
  finally {
    expandingDanmakuWindow = false
  }
}

function toggleDanmakuMode() {
  if (!hasBarrage.value)
    return
  const next = danmakuMode.value === 'live' ? 'all' : 'live'
  // 只在切到「全部」时计数
  if (next === 'all')
    trackEvent('danmaku:mode')
  danmakuMode.value = next
}

/**
 * 打开面板时锚点行的闪烁：时长同时注入 CSS 变量，动画与类移除同一节拍，
 * 不会闪到一半被掐（与 Rooms 的新消息到达高亮同一范式）。
 * 闪烁直接写 DOM 类而非响应式绑定：定位时本就已拿到行元素，响应式下标会
 * 触发对全列表的第二次 patch（打开时这笔开销与首次渲染叠加，白添一段延迟）
 */
const DANMAKU_CURRENT_FLASH_MS = 1200
let danmakuFlashTimer: ReturnType<typeof setTimeout> | undefined
let danmakuFlashRow: HTMLElement | null = null

function clearDanmakuCurrentFlash() {
  if (danmakuFlashTimer)
    clearTimeout(danmakuFlashTimer)
  danmakuFlashTimer = undefined
  danmakuFlashRow?.classList.remove('is-current-flash')
  danmakuFlashRow = null
}

function flashDanmakuCurrent(row: HTMLElement) {
  clearDanmakuCurrentFlash()
  // 同行重复定位（清空搜索词补定位等）要重跑动画：先撤类并强制一次样式重算再挂回
  row.classList.remove('is-current-flash')
  void row.offsetHeight
  row.classList.add('is-current-flash')
  danmakuFlashRow = row
  danmakuFlashTimer = setTimeout(clearDanmakuCurrentFlash, DANMAKU_CURRENT_FLASH_MS)
}

/**
 * 把「全部」列表定位到播放头附近：锚点取已播出条目的最后一条
 * （seconds <= 当前时间；还没播到第一条则锚第一条），纵向居中于面板视窗，
 * 锚点前后的条目一并可见，并让锚点行闪烁一下以便一眼确认位置。
 * 搜索态不定位——检索结果从首条看起更符合预期；清空搜索词回到全量列表时
 * 由 trimmedKeyword 的 watch 补一次定位，否则滚动位置还停在搜索结果那段。
 * 打开时弹幕可能尚在加载（列表为空），此时由 barrageLoaded 的 watch 补定位。
 */
function scrollDanmakuAllToCurrent(atTime?: number) {
  if (trimmedKeyword.value)
    return
  const body = danmakuAllBodyRef.value
  const entries = displayEntries.value
  if (!body || entries.length === 0)
    return
  const index = danmakuAnchorIndex(entries, atTime)
  const row = body.querySelector<HTMLElement>(`[data-danmaku-index="${index}"]`)
  if (!row)
    return
  const rowTopInBody = row.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop
  body.scrollTop = rowTopInBody - (body.clientHeight - row.offsetHeight) / 2
  flashDanmakuCurrent(row)
}

/**
 * 面板开着时拖/点进度条松手后跟一次定位：锚点已在当前窗口内只滚动+闪烁、
 * 不重置窗口，跳出窗口才把窗口重置到新播放头附近再滚。搜索态不跟——
 * 结果列表不按播放头排布，拖进度时切走它会打断检索浏览。
 * 用松手时的目标时刻算锚点：媒体 seek 完成前 media.currentTime 可能仍滞后
 */
async function followDanmakuToCurrentAfterSeek(value: number) {
  if (danmakuMode.value !== 'all' || trimmedKeyword.value)
    return
  const entries = displayEntries.value
  if (entries.length === 0)
    return
  const anchor = danmakuAnchorIndex(entries, value)
  if (anchor < danmakuWindowStart.value || anchor >= danmakuWindowEnd.value)
    resetDanmakuWindow(value)
  await nextTick()
  scrollDanmakuAllToCurrent(value)
}

/** 行点击走容器事件委托：整表行数以千计，逐行绑 @click 要多建上千个闭包并逐个 attach */
function onDanmakuAllRowClick(event: MouseEvent) {
  const row = (event.target as HTMLElement).closest<HTMLElement>('[data-danmaku-index]')
  if (!row)
    return
  const item = displayEntries.value[Number(row.dataset.danmakuIndex)]
  if (item)
    onMiniSeek(item.seconds)
}

watch(danmakuMode, async (mode) => {
  if (mode !== 'all') {
    // 关面板即收掉闪烁与计时器：重开时重新完整闪一次，不吃上次的剩余时长。
    // 窗口一并收回空区间：下次打开若先于重置渲染，不会沿用上次扩大的窗口又渲染全量
    clearDanmakuCurrentFlash()
    danmakuWindowStart.value = 0
    danmakuWindowEnd.value = 0
    return
  }
  // 先同步把窗口重置到播放头附近再等渲染：全量行会先渲染一遍才收窄，窗口优化就白做了
  resetDanmakuWindow()
  await nextTick()
  scrollDanmakuAllToCurrent()
})

watch(barrageLoaded, async (loaded) => {
  if (!loaded || danmakuMode.value !== 'all')
    return
  resetDanmakuWindow()
  await nextTick()
  scrollDanmakuAllToCurrent()
})

// 搜索词变化回到全量/子集的起点：先同步重置窗口再等渲染，效果见 resetDanmakuWindow。
// 清空（非空 → 空）补一次定位到播放头（含闪烁），否则滚动位置还停在搜索结果那段；
// 输入/修改关键词则回到结果头部（窗口重置后 scrollTop 归零）
watch(trimmedKeyword, async (now, prev) => {
  if (danmakuMode.value !== 'all')
    return
  resetDanmakuWindow()
  await nextTick()
  if (now) {
    if (danmakuAllBodyRef.value)
      danmakuAllBodyRef.value.scrollTop = 0
  }
  else if (prev) {
    scrollDanmakuAllToCurrent()
  }
})

// 行按 index 复用 DOM：列表内容一换（搜索词变化 / 弹幕源替换）同一节点会换条目，
// 先在渲染前收掉闪烁类，免得新条目顶着上次的类平白闪；加载完成后的定位在 nextTick 里重新置位，不受此影响
watch(displayEntries, () => clearDanmakuCurrentFlash())

// ── 录播倍速（记忆上次选择） ────────────────────────────────────
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2]
const PLAYBACK_RATE_STORAGE_KEY = 'desktop48:playback:rate'
function loadSavedPlaybackRate(): number {
  const raw = Number(readStoredRaw(PLAYBACK_RATE_STORAGE_KEY))
  return PLAYBACK_RATES.includes(raw) ? raw : 1
}
const playbackRate = ref(loadSavedPlaybackRate())
function applyPlaybackRate(target?: HTMLMediaElement | null) {
  const el = target ?? getActiveMediaElement()
  if (el)
    el.playbackRate = playbackRate.value
}
function onRateChange(rate: number) {
  if (!PLAYBACK_RATES.includes(rate))
    return
  playbackRate.value = rate
  applyPlaybackRate()
  showShortcutHint(`倍速 ${rate}x`)
  writeStoredRaw(PLAYBACK_RATE_STORAGE_KEY, String(rate))
}

// 摆放偏好是全局单例，读一次即可（两个播放器并发调用共用同一次 IPC）
void ensureDanmakuPlacement()

// 播放防休眠（use-sleep-blocker，与 LivePlayer 共用）
const { acquire: acquireSleepBlocker, release: releaseSleepBlocker } = useSleepBlocker()

// =========== 播放引擎接线（HLS/原生选择、三态与播放源 watch 在 use-playback-engine） ===========
const {
  loading: mediaLoading,
  buffering: mediaBuffering,
  error: lastPlaybackError,
  mediaDuration,
  retryPlayback,
  destroy: destroyPlayer,
} = usePlaybackEngine({
  sourcePath: playStreamPath,
  getMediaElement: getActiveMediaElement,
  getManagedElements: () => [nativeVideo.value, nativeAudio.value],
  onTimeUpdate: onDanmakuTimeUpdate,
  onSeeking: time => seekBarragesTo(time),
  onMetadataLoaded: async (media) => {
    // 换清晰度 / 重试重挂也会触发 loadedmetadata，用标记只计首播
    if (!playbackTracked) {
      playbackTracked = true
      markPlayDurationStarted()
      trackEvent('playback:play', {
        title: realName.value,
        media: isRadio.value ? 'radio' : 'video',
        source: props.source === 'open' ? 'open' : 'user',
      })
    }
    applySavedVolume(media)
    applyPlaybackRate(media)
    debugLog('playback', `④元数据就绪: 刷新画面尺寸${isRadio.value ? '（电台无尺寸）' : ''} → 加载弹幕`)
    // 记录源尺寸供旋转缩放计算，并按（可能旋转后的）画面比例上报浮窗
    if (!isRadio.value)
      updateVideoDimensions()
    await ensureBarragesLoaded()
  },
  onPlaying: () => void acquireSleepBlocker(),
  onIdle: releaseSleepBlocker,
})

// 合并详情拉取态与播放引擎加载态，避免组件直接改写 usePlaybackEngine 内部 ref
const isLoading = computed(() => detailLoading.value || mediaLoading.value)
// 合并详情拉取失败与播放引擎错误：任一出错都结束加载态并展示重试遮罩
const playbackError = computed(() => detailError.value || lastPlaybackError.value)

function handleRetry() {
  if (!playStreamPath.value) {
    void getLiveOne()
    return
  }
  retryPlayback()
}

// 录播播放错误（引擎内 notifyError 已按文案去重）
watch(lastPlaybackError, (message) => {
  if (message)
    trackEvent('player:error', { type: 'playback', starName: realName.value, liveId: props.liveId })
})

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
  keepVisible: () => !playing.value || danmakuMode.value === 'all' || isLoading.value,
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
  canFloatLeft: canFloatDanmaku,
  floating: danmakuFloating,
} = useDanmakuLayer({
  videoRect: () => videoRect.value,
  compact: () => props.compact,
  fullscreen: () => isFullscreen.value,
  // 面板位置跟随「弹幕位置」设置，与气泡层同锚点：left 时气泡层铺满窗口宽、面板
  // （min(420px, 100%)）贴屏幕左沿，video 时锚视频渲染区左沿；黑边不够宽成栏时
  // 由布局层自动回落画面内，两种模式下都成立。面板展开时切换设置，面板随之移动
  placement: () => danmakuPlacement.value,
  controlsVisible: () => controlsVisible.value,
})

/** 摆放只在「左侧黑边够宽」时开放：按钮只在此时出现，状态由 is-on 表示（不用 disabled） */
function toggleDanmakuPlacement() {
  const next = danmakuFloating.value ? 'video' : 'left'
  void setDanmakuPlacement(next)
  trackEvent('danmaku:placement', { placement: next })
}

function onVideoPointerDown(event: PointerEvent) {
  revealControls()
  if (danmakuMode.value !== 'all')
    return
  const target = event.target as HTMLElement | null
  if (target?.closest('.danmaku-all, .mini-controls, .player-actions'))
    return
  danmakuMode.value = 'live'
}

watch(shortcutHint, (hint) => {
  if (hint)
    revealControls()
})

watch(nativeAudio, (el) => {
  if (!el)
    return
  applySavedVolume(el)
  applyPlaybackRate(el)
})

function seekBy(deltaSeconds: number) {
  const mediaElement = getActiveMediaElement()
  if (!mediaElement)
    return
  const max = mediaDuration.value > 0 ? mediaDuration.value : Number.POSITIVE_INFINITY
  const next = Math.min(max, Math.max(0, mediaElement.currentTime + deltaSeconds))
  mediaElement.currentTime = next
  currentTime.value = next
  // 面板开着时与进度条松手一致跟一次定位+闪烁（键盘连按时每次都跟，FIFO 落在最后一次目标）
  void followDanmakuToCurrentAfterSeek(next)
  showShortcutHint(deltaSeconds > 0 ? `快进 ${deltaSeconds}s` : `快退 ${Math.abs(deltaSeconds)}s`)
}

// =========== 键盘快捷键（窗口级监听，见 use-media-shortcuts） ===========
useMediaShortcuts({
  getMedia: getActiveMediaElement,
  actions: {
    togglePlay,
    toggleMute,
    toggleFullscreen,
    seekBackward: () => seekBy(-5),
    seekForward: () => seekBy(5),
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
    // ↑/↓ 调音量：与迷你条音量滑块走同一条通道（静音态下自动解除静音）
    volumeUp: () => adjustVolume(VOLUME_STEP),
    volumeDown: () => adjustVolume(-VOLUME_STEP),
  },
})

// 按 Esc 收起「全部弹幕」面板（含搜索框聚焦时，跳过输入法组词态）
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing)
    return
  if (event.key === 'Escape' && danmakuMode.value === 'all')
    danmakuMode.value = 'live'
})

// 迷你条拖进度 / 「全部」面板点击跳转共用此 seek 通道：
// 立即回写 currentTime 让进度条跟手，弹幕游标仍由引擎的 seeking 事件统一重置
function onMiniSeek(value: number) {
  const mediaElement = getActiveMediaElement()
  if (!mediaElement)
    return
  mediaElement.currentTime = value
  currentTime.value = value
}

/** 进度条拖/点松手（change 事件才真正 seek）：面板开着时顺势跟一次定位+闪烁 */
function onProgressSeek(value: number) {
  onMiniSeek(value)
  void followDanmakuToCurrentAfterSeek(value)
}

/**
 * 获取回放详情：拉取与归一在 services/live-detail.ts（与直播链路共用）；
 * 这里只处理回放特有分支：公演选流为空、录播未生成、弹幕源变化重载。
 */
async function getLiveOne() {
  detailError.value = ''
  detailLoading.value = true
  try {
    debugLog('playback', `②拉详情: source=${props.source} → ${props.source === 'open' ? 'getOpenLiveOne' : 'getLiveOne'}, props:`, props)
    const view = await loadLiveDetail({
      liveId: props.liveId,
      source: props.source === 'open' ? 'open' : 'user',
      stream: 'vod',
      avatarUrl: props.avatarUrl,
      startTime: props.startTime,
    })
    if (disposed)
      return
    debugLog('playback', `②拉详情: 归一结果 streamType=${view.streamType ?? '单档'} cover=${view.coverUrl ? '有' : '无'}`, view)

    // 开放公演回放选流为空：没有可播地址，结束加载并展示重试遮罩
    if (props.source === 'open' && !view.playStreamPath) {
      debugLog('playback', '②拉详情: 公演回放选流为空，无法播放')
      detailError.value = '未获取到公演回放地址'
      return
    }

    // 录播尚未生成：不进播放引擎
    if (!view.review) {
      debugLog('playback', `②拉详情: liveId=${props.liveId} 暂无回放（review=false）`)
      detailError.value = '录播回放尚未生成，请稍后重试'
      return
    }

    if (!view.playStreamPath) {
      debugLog('playback', `②拉详情: liveId=${props.liveId} 未返回播放地址`)
      detailError.value = '未获取到录播播放地址'
      return
    }

    isRadio.value = view.liveType === 2
    // 公演回放详情不含在线人数，面板头部显示 0
    onlineNumber.value = view.onlineNum ?? 0
    realName.value = view.realName
    userAvatar.value = view.userAvatar
    if (view.coverUrl)
      coverImage.value = view.coverUrl
    emit('avatar', userAvatar.value)
    // 电台无轮播图时回退封面单张展示（与直播链路同一契约）
    carousels.value = resolveCarouselImages(
      isRadio.value,
      view.carouselImages,
      view.coverUrl,
      url => Tools.sourceUrl(url),
    )
    carouselTime.value = view.carouselTime

    const barrageSourceChanged = barrageUrl.value !== view.barrageUrl
    barrageUrl.value = view.barrageUrl
    playStreamPath.value = view.playStreamPath

    if (barrageSourceChanged) {
      debugLog('playback', '②拉详情: 播放地址与弹幕源已更新（弹幕源变化 → 重新加载）')
      resetBarrageSource()
    }
  }
  catch (error: any) {
    if (disposed)
      return
    console.error('PlaybackPlayer.vue, 获取录播信息失败:', error.message)
    detailError.value = '获取录播信息失败，请重试'
  }
  finally {
    if (!disposed)
      detailLoading.value = false
  }
}

// 下载发起流程由 useMediaDownload 统一处理（目录校验 / 文件名 / 任务下发与直播录制共用）。
// 回放地址用当前已解析的 playStreamPath（VOD 地址稳定，无需重新拉详情）
const { running: downloading, busy: downloadBusy, onActionClick: onDownloadClick } = useMediaDownload({
  kind: 'download',
  liveId: () => props.liveId,
  getRealName: () => realName.value,
  startTime: () => props.startTime,
  ext: () => 'mp4',
  getUrl: async () => playStreamPath.value,
})

onMounted(async () => {
  debugLog('playback', `①录播会话开始（liveId=${props.liveId}, source=${props.source}）: 拉详情`)
  await getLiveOne()
})

onUnmounted(() => {
  disposed = true
  clearDanmakuCurrentFlash()
  flushPlayDuration()
  debugLog('playback', `⑤录播会话结束（liveId=${props.liveId}）: 销毁播放引擎 → 释放防休眠`)
  destroyPlayer()
  releaseSleepBlocker()
})
</script>

<template>
  <div class="playback-player">
    <div class="playback-content">
      <div class="video-box">
        <div
          ref="videoBoxRef"
          class="video-box-inner"
          :class="{ 'is-cursor-hidden': cursorHidden }"
          @pointermove="revealControls"
          @pointerleave="onContainerLeave"
          @pointerdown="onVideoPointerDown"
          @dblclick="onBoxDblClick"
        >
          <RadioStage
            v-if="isRadio"
            :carousels="carousels"
            :interval="carouselTime"
            @audio="nativeAudio = $event"
            @play="playing = true"
            @pause="playing = false"
            @volumechange="onVolumeChange"
          />
          <div v-else class="video-wrapper" :style="videoWrapperStyle">
            <video
              ref="nativeVideo"
              class="video-player"
              :style="videoStyle"
              @play="playing = true"
              @pause="playing = false"
              @volumechange="onVolumeChange"
            />
          </div>

          <div
            v-show="hasBarrage"
            class="danmaku-list"
            :class="{ 'is-compact': compact }"
            :style="{ fontSize: `${danmakuFontSize}px`, ...danmakuPosition }"
          >
            <!-- 实时层必须常驻：v-if 会重建 TransitionGroup 导致整摞堆叠重播入场动画，
                 v-show 的 display:none 又会让 CSS 动画停摆（详见 DanmakuBubbles 的 .is-hidden 说明） -->
            <DanmakuBubbles
              :get-items="getDanmakuItems"
              :compact="compact"
              :hidden="danmakuMode !== 'live'"
              :plain="danmakuFloating"
            />
            <!-- 全部模式：外壳随模式挂载/卸载，关闭即销毁内部行、打开是全新元素，
                 淡入动画天然每次重跑（不再需要 key 强制重挂） -->
            <div
              v-if="danmakuMode === 'all'"
              class="danmaku-all"
            >
              <div class="danmaku-all__head">
                <div class="danmaku-all__title">
                  <span>全部弹幕</span>
                  <span class="danmaku-all__count">{{ displayEntries.length }} 条</span>
                </div>
                <div class="danmaku-all__meta">
                  观看人数：{{ onlineNumber }} · {{ startDate }}
                </div>
                <label class="danmaku-all__search">
                  <MediaIcon name="search" :size="13" />
                  <input
                    v-model="keyword"
                    type="text"
                    placeholder="搜索内容或用户名，点击结果可跳转"
                  >
                </label>
              </div>
              <div
                ref="danmakuAllBodyRef"
                class="danmaku-all__body"
                :style="{ '--danmaku-current-flash': `${DANMAKU_CURRENT_FLASH_MS}ms` }"
                @click="onDanmakuAllRowClick"
                @scroll.passive="onDanmakuAllScroll"
              >
                <div
                  v-if="danmakuTopSpacerHeight > 0"
                  class="danmaku-all__spacer"
                  :style="{ height: `${danmakuTopSpacerHeight}px` }"
                />
                <div
                  v-for="(item, offset) in danmakuWindowEntries"
                  :key="danmakuWindowStart + offset"
                  class="danmaku-all__row"
                  :data-danmaku-index="danmakuWindowStart + offset"
                >
                  <template v-if="item.username">
                    <span class="danmaku-author">{{ item.username }}</span>
                    <span class="danmaku-text">{{ item.content }}</span>
                  </template>
                  <span v-else class="danmaku-text">{{ item.content }}</span>
                  <span class="danmaku-all__time">{{ formatMediaTime(item.seconds) }}</span>
                </div>
                <div
                  v-if="danmakuBottomSpacerHeight > 0"
                  class="danmaku-all__spacer"
                  :style="{ height: `${danmakuBottomSpacerHeight}px` }"
                />
                <div v-if="!barrageLoaded" class="danmaku-all__hint">
                  弹幕加载中…
                </div>
                <div v-else-if="displayEntries.length === 0" class="danmaku-all__hint">
                  {{ trimmedKeyword ? '没有匹配的弹幕' : '暂无弹幕' }}
                </div>
              </div>
            </div>
          </div>

          <PlayerLoading
            v-if="isLoading && !playbackError"
            :masked="isRadio"
            :background="coverImage"
            label="正在加载录播"
            hint="连接回放源中，请稍候"
          />
          <div v-else-if="mediaBuffering" class="video-mask buffering">
            <span>缓冲中…</span>
          </div>
          <div v-if="playbackError" class="playback-error" :class="{ 'is-compact': compact }">
            <div class="playback-error__title">
              录播加载失败
            </div>
            <div v-if="realName" class="playback-error__name" :title="realName">
              {{ realName }}
            </div>
            <div class="playback-error__hint">
              {{ playbackError }}
            </div>
            <div class="playback-error__actions">
              <button type="button" class="playback-error__btn playback-error__btn--primary" @click="handleRetry">
                重试
              </button>
              <button
                v-if="playStreamPath"
                type="button"
                class="playback-error__btn playback-error__btn--secondary"
                :disabled="downloadBusy"
                @click="onDownloadClick"
              >
                {{ downloading ? '取消下载' : downloadBusy ? '正在启动…' : '去下载' }}
              </button>
            </div>
          </div>

          <div
            v-show="!playbackError"
            class="player-actions"
            :class="{ 'is-hidden': !controlsVisible, 'has-active': downloading }"
            :inert="!controlsVisible && !downloading"
            @pointerenter="onControlEnter"
            @pointerleave="onControlLeave"
            @focusin="onControlEnter"
            @focusout="onActionsFocusOut"
          >
            <!-- 旋转控制（分段胶囊交互见 RotationControls.vue 头部注释） -->
            <RotationControls
              v-if="!isRadio && !isLoading && !playbackError"
              :angle="rotationAngle"
              :inert="!controlsVisible"
              @rotate-left="rotateLeft"
              @rotate-right="rotateRight"
              @reset="resetRotation"
            />
            <button
              v-if="playStreamPath"
              class="action-btn action-btn--download"
              :class="{ 'is-active': downloading }"
              :disabled="downloadBusy"
              :title="downloading ? '下载中，点击取消' : downloadBusy ? '正在启动下载…' : '下载'"
              :aria-label="downloading ? '取消下载' : '下载'"
              @click="onDownloadClick"
            >
              <MediaIcon name="download" />
            </button>
          </div>

          <!-- 控制条：录播与电台回放都保留拖动进度 seek 与倍速切换；出错时不渲染 -->
          <MiniControls
            v-if="!isLoading && !playbackError && playStreamPath"
            :playing="playing"
            :muted="muted"
            :volume="volume"
            :hint="shortcutHint"
            :visible="controlsVisible"
            :is-fullscreen="isFullscreen"
            :show-progress="true"
            :time-source="timeSource"
            :duration="mediaDuration"
            :compact="compact"
            :playback-rate="playbackRate"
            :playback-rates="PLAYBACK_RATES"
            @toggle-play="togglePlay"
            @toggle-mute="toggleMute"
            @volume-change="onVolumeSliderInput"
            @toggle-fullscreen="toggleFullscreen"
            @seek="onProgressSeek"
            @rate-change="onRateChange"
            @control-enter="onControlEnter"
            @control-leave="onControlLeave"
          >
            <!-- 弹幕模式切换（实时 ⇄ 全部）：最左端，有弹幕时显示 -->
            <template v-if="hasBarrage" #leading>
              <button
                class="player-capsule__btn danmaku-mode-btn"
                :class="{ 'is-active': danmakuMode === 'all' }"
                :title="danmakuMode === 'live' ? '切换为全部弹幕' : '切换为实时弹幕'"
                :aria-label="danmakuMode === 'live' ? '切换为全部弹幕' : '切换为实时弹幕'"
                @click="toggleDanmakuMode"
              >
                <MediaIcon name="chat" />
              </button>

              <!-- 摆放切换：左侧黑边够宽时出现（窗口态竖屏回放同样适用）。
                   面板展开时同样显示：面板跟随该设置定位，展开状态下切换可直接看到面板移动 -->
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
            </template>
          </MiniControls>

          <div v-if="rotateHint" class="rotate-hint">
            {{ rotateHint }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.playback-player {
  height: 100%;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

/* 悬浮按钮（下载）与右上角容器样式为全局 .player-actions / .action-btn，见 app.scss */

/* 画面占满主区域，弹幕以绝对定位浮在画面左下角；min-height/min-width 为 0 让高度链正确收缩 */
.playback-content {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.video-box {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  background: var(--stage-bg);
}

.video-box-inner {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}

/* 弹幕模式激活态：仅换图标颜色；按钮尺寸与 hover 白纱见全局 .player-capsule__btn */
.danmaku-mode-btn.is-active {
  color: var(--brand-secondary);
}

.danmaku-float-toggle.is-on {
  color: var(--brand-secondary);
}

/* ===== 全部弹幕大玻璃面板：内部滚动 =====
 * 高度上限交给父容器（.danmaku-list 因双约束有确定高度），不用 min(60vh,480px) 这类绝对值；
 * 字号固定，不跟随实时气泡缩放；
 * 无 backdrop-filter：面板悬在视频上，每帧模糊在 DWM 合成退化时成本翻倍 */
.danmaku-all {
  display: flex;
  flex-direction: column;
  width: min(420px, 100%);
  max-height: 90%;
  /* 打开时的淡入：面板外壳随模式切换重挂（见模板 key 注释），动画每次打开重跑；
   * 只淡入不位移——列表内容已瞬时定位好，移动会糊掉锚点行的闪烁。fade-in 为全局 keyframes */
  animation: fade-in 0.15s ease-out;
  font-size: 13px;
  border-radius: 14px;
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
  overflow: hidden;
  /* 弹幕区整体 pointer-events:none，面板单独恢复交互 */
  pointer-events: auto;
}

.danmaku-all__head {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.92);
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
}

.danmaku-all__title {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.danmaku-all__count {
  font-size: 12px;
  color: rgba(255, 255, 255, 0.5);
}

.danmaku-all__meta {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.55);
}

/* 搜索框用原生 input：深色玻璃面板里 Element Plus 的浅色皮肤会跳色 */
.danmaku-all__search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.5);
}

.danmaku-all__search input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: rgba(255, 255, 255, 0.92);
  font-family: inherit;
  font-size: 12px;
}

.danmaku-all__search input::placeholder {
  color: rgba(255, 255, 255, 0.4);
}

.danmaku-all__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* 窗口向上扩展时手动按旧首行位置补偿 scrollTop，关掉浏览器自动锚定避免双重修正 */
  overflow-anchor: none;
  padding: 6px 0;
}

/* 窗口渲染的上下占位：撑起未渲染段的滚动高度（估高见脚本 estimateDanmakuRowHeight）；
 * body 是普通块容器，占位块只需给高度，不要 flex 语义 */
.danmaku-all__spacer {
  width: 100%;
}

/* 整行可点：点击跳转到该条弹幕出现的时刻 */
.danmaku-all__row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 5px 14px;
  font-size: 1em;
  line-height: 1.4;
  color: rgba(255, 255, 255, 0.9);
  cursor: pointer;
}

.danmaku-all__row:hover {
  background: rgba(255, 255, 255, 0.06);
}

/* 打开面板时的锚点行：品牌粉底闪两下后渐隐，闪完类被脚本收掉、行回归常态；
 * reduced-motion 下不闪、只留一拍静态底色（时长内），锚点提示不丢 */
.danmaku-all__row.is-current-flash {
  animation: danmaku-current-flash var(--danmaku-current-flash, 1200ms) ease-out both;
}

@keyframes danmaku-current-flash {
  0% {
    background-color: color-mix(in srgb, var(--brand-secondary) 34%, transparent);
  }

  35% {
    background-color: color-mix(in srgb, var(--brand-secondary) 8%, transparent);
  }

  70% {
    background-color: color-mix(in srgb, var(--brand-secondary) 26%, transparent);
  }

  100% {
    background-color: transparent;
  }
}

@media (prefers-reduced-motion: reduce) {
  .danmaku-all {
    animation: none;
  }

  .danmaku-all__row.is-current-flash {
    animation: none;
    background-color: color-mix(in srgb, var(--brand-secondary) 22%, transparent);
  }
}

/* 面板行是满宽固定宽度，可以给正文留固定额度（气泡宽度由内容撑出，留不得） */
.danmaku-all__row .danmaku-author {
  max-width: calc(100% - 140px);
}

/* 发送时间：margin-left:auto 收在行尾，flex-shrink:0 防止被压缩；等宽数字让右边界不抖动 */
.danmaku-all__time {
  margin-left: auto;
  flex-shrink: 0;
  font-size: 0.85em;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.5);
}

.danmaku-all__hint {
  padding: 14px;
  text-align: center;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.5);
}

.danmaku-list.is-compact .danmaku-all {
  font-size: 12px;
}

/* 迷你窗视频区只有百余像素，面板要收住就得压缩头部：meta 行让位给搜索框与列表 */
.danmaku-list.is-compact .danmaku-all__head {
  gap: 4px;
  padding: 7px 9px;
  font-size: 12px;
}

.danmaku-list.is-compact .danmaku-all__meta {
  display: none;
}

/* video-wrapper / video-player 公共样式见 app.scss */

.video-mask {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: #fff;
  font-size: 14px;
  background: rgba(0, 0, 0, 0.45);
  pointer-events: none;
}

.video-mask.buffering {
  background: transparent;
}

/* 录播加载失败卡：与 LivePlayer 的 .live-end / .live-load-failed 同套深色卡片视觉 */
.playback-error {
  position: absolute;
  inset: 0;
  z-index: 35;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: calc(var(--fp-gap) * 2);
  padding: 18px;
  background: var(--stage-bg);
  color: #fff;
  text-align: center;
  user-select: none;
}

.playback-error__title {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 1px;
}

.playback-error__name {
  max-width: 100%;
  font-size: 14px;
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.playback-error__hint {
  max-width: 320px;
  font-size: var(--fp-font);
  line-height: 1.6;
  opacity: 0.58;
}

.playback-error__actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-top: 4px;
}

.playback-error__btn {
  padding: 6px 20px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: var(--fp-font);
  color: #fff;
  cursor: pointer;
  transition:
    filter 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    filter: brightness(1.12);
  }

  /* 下载启动中（目录校验 / 取地址往返）：禁用并提示等待，防止第二下被当成取消 */
  &:disabled {
    cursor: progress;
    opacity: 0.7;
  }

  &:disabled:hover {
    filter: none;
  }
}

.playback-error__btn--primary {
  background: linear-gradient(135deg, var(--brand-primary-light), var(--brand-primary));
}

.playback-error__btn--secondary {
  background: rgba(255, 255, 255, 0.14);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.18);
}

.playback-error.is-compact {
  gap: 6px;
  padding: 12px;
}

.playback-error.is-compact .playback-error__title {
  font-size: 15px;
}
</style>
