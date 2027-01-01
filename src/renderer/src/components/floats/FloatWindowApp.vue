<script setup lang="ts">
import type { FloatTopmost } from '@common/app-config'
import type { LiveSource, PlaybackSource } from '@common/float-window'
import type { FloatPlayerKind, FloatPlayerPayload } from '@preload/ipc-contract'
import type { LiveAnnouncement } from '@renderer/utils/pocket-chat-message'
import { isFloatTopmostPinned, nextFloatTopmost } from '@common/float-window'
import FloatAnnouncementPopover from '@renderer/components/floats/FloatAnnouncementPopover.vue'
import LivePlayer from '@renderer/components/player/LivePlayer.vue'
import OfficialVideoPlayer from '@renderer/components/player/OfficialVideoPlayer.vue'
import PlaybackPlayer from '@renderer/components/player/PlaybackPlayer.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import EventBus from '@renderer/services/event-bus'
import { ensureTopmostSupport, topmostSupported } from '@renderer/stores/topmost-support'
import { copyText } from '@renderer/utils/clipboard'
import { debugLog } from '@renderer/utils/debug'
import { flushPlayDuration, openPlayDuration } from '@renderer/utils/play-duration'
import { useEventListener } from '@vueuse/core'
import { computed, onMounted, onUnmounted, ref, watchEffect } from 'vue'

/**
 * 独立播放窗根组件（无边框 + 自定义标题栏）。
 * hash 只带 kind + liveId 短 key，全量载荷经 floatPlayerGetPayload 回取；
 * 移动 / 缩放分别交给系统拖拽区与边框，这里不含任何 Pointer 逻辑。
 */

/** 解析 `#/float?kind=live&liveId=xxx`；URLSearchParams 自动 percent-decode */
function parseHash(): { kind: FloatPlayerKind, liveId: string } {
  const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  const rawKind = params.get('kind')
  return {
    kind: rawKind === 'playback' || rawKind === 'video' ? rawKind : 'live',
    liveId: params.get('liveId') ?? '',
  }
}

const { kind, liveId } = parseHash()
openPlayDuration(kind)

// undefined=载荷加载中；null=主进程已查不到，窗口信息失效
const payload = ref<FloatPlayerPayload | null | undefined>(undefined)
const avatarUrl = ref('')
/**
 * 窄窗标记（< 420）：只在跨过阈值时更新，避免拖动缩放窗口的每一帧 resize 都触发整窗重渲染。
 * 播放器内部 CSS 尺寸仍由容器宽度驱动，不依赖这个 JS 状态。
 */
const compact = ref(window.innerWidth < 420)

// 最大化状态由主进程持有：挂载时查一次初值，之后靠 windowOnMaximizeChange 推回来
const isMaximized = ref(false)
let disposeMaximizeChange: (() => void) | undefined
// 本窗置顶策略同样由主进程持有（图钉只改这一扇窗，不落盘）
const topmost = ref<FloatTopmost>('playing')
let disposeTopmostChange: (() => void) | undefined
// null = 播放器还没上报；图钉亮灭要以「此刻是否真的置顶」为准，缺了它「仅播放时」算不出来
const playing = ref<boolean | null>(null)
// 播放器上报的原始流地址（直播 rtmp / 回放 m3u8·mp4）：详情解析后才有值，下播后为空
const streamUrl = ref('')

// ── 标题栏与公告锚定容器 ──────────────────────────────────────────────
const rootEl = ref<HTMLElement | null>(null)
const barEl = ref<HTMLElement | null>(null)
const announcement = ref<LiveAnnouncement | null>(null)
// 全屏时整条标题栏收起（窗口按钮与原生拖拽区一并让出）；透传给公告浮层控制调度
const htmlFullscreen = ref(false)

/** 图钉点亮 = 窗口当前实际在最前（含「仅播放时」策略下的播放中）；平台不支持置顶时永不变亮 */
const pinned = computed(() => topmostSupported.value && isFloatTopmostPinned(topmost.value, playing.value))

onMounted(() => {
  EventBus.on('live-unavailable', onLiveUnavailable)
  // 置顶能力：ChromeOS 的 Linux 容器等不支持置顶的环境直接隐藏图钉按钮
  void ensureTopmostSupport()
  void window.mainAPI.floatPlayerGetPayload(kind, liveId).then((value) => {
    payload.value = value
  }).catch((error) => {
    debugLog('float-window', '获取播放载荷失败:', error)
    payload.value = null
  })
  void window.mainAPI.windowIsMaximized().then((value) => {
    isMaximized.value = value
  })
  // 先订阅再取初值：取的过程中被改动也不会停在旧值上
  disposeTopmostChange = window.mainAPI.windowOnTopmostChange((preference) => {
    topmost.value = preference
  })
  void window.mainAPI.floatWindowGetTopmost().then((preference) => {
    if (preference)
      topmost.value = preference
  })
  // 订阅式通道返回退订函数，必须在 onUnmounted 调用，否则重挂载会累积监听器
  disposeMaximizeChange = window.mainAPI.windowOnMaximizeChange((value) => {
    isMaximized.value = value
  })
})

// 标题栏文案：有主播名时展示「主播名: 标题」
const barTitle = computed(() => {
  const current = payload.value
  if (!current)
    return ''
  return current.nickname ? `${current.nickname}: ${current.title}` : current.title
})

const kindLabel = computed(() => kind === 'live' ? '直播' : kind === 'playback' ? '回放' : '视频')

// macOS 程序坞右键菜单 / 调度中心窗口标题
watchEffect(() => {
  const title = barTitle.value
  if (title)
    document.title = `${kindLabel.value} · ${title}`
})

/** 窗口控制通道按 event.sender 定位，作用于本窗而非主窗口 */
function onClose() {
  // 先上报观看时长再关窗：窗口销毁后渲染端不再有机会发事件
  flushPlayDuration()
  void window.mainAPI.windowClose()
}

function onMinimize() {
  void window.mainAPI.windowMinimize()
}

/** 切换由主进程执行，新状态经 windowOnMaximizeChange 推回来（不做本地乐观更新） */
function onToggleMaximize() {
  void window.mainAPI.windowToggleMaximize()
}

/** 子播放器上报视频宽高比 → 主进程按比例定形窗口（用户手动缩放过则不再打扰） */
function onAspect(aspect: number) {
  void window.mainAPI.floatWindowFitAspect(aspect)
}

function onAvatar(url: string) {
  if (url)
    avatarUrl.value = url
}

/** 子播放器上报原始播放地址，空串 = 已失效，复制入口随之置灰 */
function onSource(url: string) {
  streamUrl.value = url
}

/** 子播放器上抛公告：交由 FloatAnnouncementPopover 维护展开/未读/自动收起状态 */
function onAnnouncement(value: LiveAnnouncement | null) {
  announcement.value = value
}

/** 播放状态变化 → 主进程据此决定置顶：播放中置顶，暂停 / 结束取消；本地留一份决定图钉亮灭 */
function onPlaying(value: boolean) {
  playing.value = value
  void window.mainAPI.floatWindowSetPlaying(value)
}

/** 图钉是本窗二态：点亮时取消置顶，未点亮时改为始终置顶；新策略由主进程回推，不做本地乐观更新 */
function onToggleTopmost() {
  const next = nextFloatTopmost(topmost.value, playing.value)
  void window.mainAPI.floatWindowSetTopmost(next).then(() => {
    // 浮窗常被别的窗口压住一角，只改图标容易被忽略，成功后再压一条提示
    showHint(next === 'always' ? '本窗已置顶 · 始终在最前' : '本窗已取消置顶 · 播放时也不置顶')
  })
}

/** 点亮时说明「已置顶」并区分是策略继承还是本窗钉住；未点亮时说清下一击会变成什么 */
const topmostTitle = computed(() => {
  if (pinned.value) {
    return topmost.value === 'always'
      ? '本窗已置顶 · 点击取消置顶'
      : '本窗播放中置顶（设置页策略）· 点击取消置顶'
  }
  return topmost.value === 'never'
    ? '本窗不置顶 · 点击始终置顶'
    : '本窗已暂停，暂不置顶（设置页策略）· 点击始终置顶'
})

/** 切换提示：浮窗尺寸小，用画面顶部的一条胶囊，1.8s 后自动消失 */
const hint = ref('')
// 提示图标随语义换：图钉对应置顶，链环对应复制地址
const hintIcon = ref<'pushpinFilled' | 'link'>('pushpinFilled')
let hintTimer: ReturnType<typeof setTimeout> | undefined

function showHint(text: string, icon: 'pushpinFilled' | 'link' = 'pushpinFilled') {
  hintIcon.value = icon
  hint.value = text
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => {
    hint.value = ''
  }, 1800)
}

/** 复制原始播放地址，供 VLC 等外部播放器直接打开 */
async function onCopyStreamUrl() {
  if (!streamUrl.value)
    return
  const copied = await copyText(streamUrl.value)
  showHint(copied ? '播放地址已复制' : '复制失败，请重试', 'link')
}

/** 播放窗与主窗口不共享 EventBus：上报主进程转发给主窗口，列表页才能刷新 */
function onLiveUnavailable(id: string) {
  void window.mainAPI.notifyLiveUnavailable(id)
}

useEventListener(window, 'resize', () => {
  const nextCompact = window.innerWidth < 420
  if (nextCompact !== compact.value)
    compact.value = nextCompact
})

useEventListener(window, 'pagehide', () => {
  flushPlayDuration()
})

useEventListener(document, 'fullscreenchange', () => {
  htmlFullscreen.value = !!document.fullscreenElement
})

onUnmounted(() => {
  EventBus.off('live-unavailable', onLiveUnavailable)
  disposeMaximizeChange?.()
  disposeTopmostChange?.()
  clearTimeout(hintTimer)
})
</script>

<template>
  <!-- 不挂 frosted-surface：全窗口 backdrop-filter 被不透明标题栏与视频区完全遮盖，
       视觉零贡献，却每帧对整窗做 26px 模糊，DWM 合成退化时是双倍成本 -->
  <div ref="rootEl" class="fw-root">
    <!-- 皮肤类 app-title-bar 提供底色 / 边框 / 拖拽 / 按钮外观（与主窗同源），
         fw-bar 只补本窗特有的内容排布 -->
    <div
      ref="barEl"
      class="fw-bar app-title-bar"
      :class="{ 'is-html-fullscreen': htmlFullscreen }"
      @dblclick="onToggleMaximize"
    >
      <!-- 置顶图钉：本窗二态，点亮 = 当前实际在最前（含「仅播放时」策略下的播放中）。
           放最左侧而不是窗口按钮组里 —— 那里是「最小化 / 关闭」的肌肉记忆区，误触代价完全不同 -->
      <button
        v-if="topmostSupported"
        class="fw-pin"
        :class="{ 'is-on': pinned }"
        :title="topmostTitle"
        @click.stop="onToggleTopmost"
        @dblclick.stop
      >
        <MediaIcon name="pushpinFilled" />
      </button>
      <!-- kind 徽章兼作复制入口：hover 浮现链环，点击复制；无地址时仅当纯标识 -->
      <button
        class="fw-kind"
        :class="{ 'is-playback': kind === 'playback', 'is-video': kind === 'video' }"
        :disabled="!streamUrl"
        :title="streamUrl ? `复制${kindLabel}地址` : '播放地址尚未就绪'"
        @click.stop="onCopyStreamUrl"
        @dblclick.stop
      >
        <span class="fw-kind-label">{{ kindLabel }}</span>
        <MediaIcon name="link" class="fw-kind-icon" />
      </button>
      <img v-if="avatarUrl" :src="avatarUrl" alt="avatar" class="fw-avatar" draggable="false">
      <span class="fw-title ellipsis" :title="barTitle">{{ barTitle }}</span>
      <FloatAnnouncementPopover
        :announcement="announcement"
        :live-id="payload?.liveId ?? liveId"
        :html-fullscreen="htmlFullscreen"
        :root-el="rootEl"
        :bar-el="barEl"
      />
      <!-- 双击标题栏同效；按钮区拦住冒泡，免得双击按钮时顺带切换最大化 -->
      <div class="app-title-bar-actions" @dblclick.stop>
        <button class="app-title-bar-btn" title="最小化" @click.stop="onMinimize">
          <MediaIcon name="minus" />
        </button>
        <button class="app-title-bar-btn" :title="isMaximized ? '还原' : '最大化'" @click.stop="onToggleMaximize">
          <MediaIcon :name="isMaximized ? 'windowRestore' : 'windowMaximize'" />
        </button>
        <button class="app-title-bar-btn app-title-bar-btn--close" title="关闭" @click.stop="onClose">
          <MediaIcon name="close" />
        </button>
      </div>
    </div>

    <div class="fw-body">
      <LivePlayer
        v-if="payload && kind === 'live'"
        :live-id="payload.liveId"
        :start-time="payload.startTime"
        :live-type="payload.liveType ?? 1"
        :live-mode="payload.liveMode ?? 0"
        :source="(payload.source as LiveSource) || 'user'"
        :avatar-url="payload.avatar || ''"
        :cover-url="payload.cover || ''"
        :bilibili-hint="payload.bilibiliHint"
        :bilibili-room-id="payload.bilibiliRoomId"
        :nickname="payload.nickname || ''"
        :compact="compact"
        @avatar="onAvatar"
        @aspect="onAspect"
        @playing="onPlaying"
        @source="onSource"
        @announcement="onAnnouncement"
        @close="onClose"
      />
      <OfficialVideoPlayer
        v-else-if="payload && kind === 'video'"
        :url="payload.videoUrl || ''"
        :title="payload.title"
        :cover-url="payload.cover || ''"
        :compact="compact"
        @aspect="onAspect"
        @playing="onPlaying"
        @source="onSource"
      />
      <!-- PlaybackPlayer 无 close emit（回放不依赖「直播下架」关闭路径），故不绑 @close：
           将来若给它加 close，记得同步补上绑定 -->
      <PlaybackPlayer
        v-else-if="payload"
        :live-id="payload.liveId"
        :start-time="payload.startTime"
        :source="(payload.source === 'open' ? 'open' : 'user') as PlaybackSource"
        :avatar-url="payload.avatar || ''"
        :cover-url="payload.cover || ''"
        :compact="compact"
        @avatar="onAvatar"
        @aspect="onAspect"
        @playing="onPlaying"
        @source="onSource"
      />
      <div v-else-if="payload === null" class="fw-hint">
        播放信息已失效，请关闭后重新打开
      </div>
      <div v-else class="fw-hint">
        正在打开播放窗口…
      </div>

      <!-- 图钉 / 复制地址的即时反馈：不挡住播放器控制（pointer-events: none），1.8s 后自消 -->
      <Transition name="fw-toast">
        <div v-if="hint" class="fw-toast" role="status">
          <MediaIcon :name="hintIcon" />
          <span>{{ hint }}</span>
        </div>
      </Transition>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.fw-root {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

/* 皮肤全在共享配方 .app-title-bar，此处只留本窗的内容排布与自持的 padding。
   高度与 common/float-window.ts 的 floatBarHeight() 是同一条曲线：
   窄窗 30px（省下的高度归视频区）、1200 及以上 34px，两端由 clamp 收住。 */
.fw-bar {
  --bar-h: #{fp(30px, 34px, 1)};
  height: var(--bar-h);

  /* 栏高上限 34 = FLOAT_BAR_HEIGHT，主进程按它算窗口总高，故这三条都传 $grow = 1，
     到 1200 宽就停 —— 否则按钮会随窗继续变宽、却仍只有 34 高，成了宽扁条。
     1200 端按钮目标取 48px：浮窗实际宽（横屏 680–900）落在中段时按钮宽约 40–47px；
     窄窗收到 28px，否则三个窗口按钮能占掉 320 宽的四成屏宽、标题只剩六七个字。 */
  --bar-btn-w: #{fp(28px, 48px, 1)};
  --bar-icon-size: #{fp(13px, 16px, 1)};

  gap: #{fp(6px, 9px, 1)};
  /* 图钉贴左，故比主窗口更窄的内边距 */
  padding: 0 0 0 6px;
}

/* 容器全屏时整条标题栏收起：高度归画面，按钮与拖拽区一并让出 */
.fw-bar.is-html-fullscreen {
  display: none;
}

/* 标题栏工具按钮（置顶图钉）：圆形无底色规格，
   hover 给品牌色、按下缩一圈，与右侧窗口按钮的整块底色反馈区分开 */
.fw-pin {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: fp(24px, 28px, 1);
  height: fp(24px, 28px, 1);
  padding: 0;
  border: none;
  border-radius: 50%;
  /* 图标是 1em：字号即图标边长，与窗口按钮同一档 */
  font-size: var(--bar-icon-size);
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  /* 标题栏整条是拖拽区，按钮必须让出 */
  -webkit-app-region: no-drag;
  transition:
    color 0.15s ease,
    background-color 0.15s ease,
    transform 0.12s ease;

  &:hover {
    color: var(--brand-primary);
    background: rgba(var(--brand-rgb), 0.1);
  }

  &:active {
    transform: scale(0.9);
  }
}

/* 钉住：品牌色 + 实心圆底 */
.fw-pin.is-on {
  color: var(--brand-primary);
  background: rgba(var(--brand-rgb), 0.16);

  &:hover {
    background: rgba(var(--brand-rgb), 0.22);
  }
}

/* kind 徽章兼作复制入口：hover 时文字与链环交叉淡换，无地址时仅当标识 */
.fw-kind {
  position: relative;
  flex-shrink: 0;
  padding: 2px fp(6px, 8px, 1);
  border: none;
  border-radius: var(--radius-pill);
  font-size: fp(10px, 11px, 1);
  font-family: inherit;
  line-height: 1.4;
  color: #fff;
  /* 直播取语义色，品牌紫让给回放，两档才分得开 */
  background: var(--color-lives);
  /* 标题栏整条是拖拽区，按钮必须让出 */
  -webkit-app-region: no-drag;
  cursor: pointer;
  transition: filter 0.15s ease;

  /* 渐变底已是 hover 反馈，只轻轻提亮 */
  &:hover:not(:disabled) {
    filter: brightness(1.12);
  }

  &:active:not(:disabled) {
    filter: brightness(0.95);
  }

  &:disabled {
    cursor: default;
  }

  &.is-playback {
    background: var(--gradient-brand);
  }

  &.is-video {
    background: var(--color-albums);
  }
}

/* 文字与链环同位交叉淡换，徽章尺寸不跳 */
.fw-kind-label {
  transition: opacity 0.15s ease;
}

.fw-kind-icon {
  position: absolute;
  inset: 0;
  margin: auto;
  width: 1.1em;
  height: 1.1em;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.fw-kind:hover:not(:disabled) .fw-kind-label {
  opacity: 0;
}

.fw-kind:hover:not(:disabled) .fw-kind-icon {
  opacity: 1;
}

.fw-avatar {
  width: fp(20px, 22px, 1);
  height: fp(20px, 22px, 1);
  border-radius: 50%;
  flex-shrink: 0;
  object-fit: cover;
  /* 浅色标题栏底：边框收浅，避免深色描边显脏 */
  border: 1px solid var(--el-border-color-lighter);
}

/* 标题占满剩余空间；min-width: 0 让窄窗时靠 ellipsis 截断而非撑破标题栏 */
.fw-title {
  flex: 1;
  min-width: 0;
  font-size: fp(12px, 13px, 1);
  font-weight: 500;
  color: var(--el-text-color-primary);
}

.fw-body {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--stage-bg);
}

/* 切换提示：压在画面顶部居中，深底浅字保证在亮暗画面上都读得清；
   层级要盖过播放器控制条（20 / 29 / 35），但不吃指针事件 */
.fw-toast {
  position: absolute;
  top: 12px;
  left: 50%;
  z-index: 40;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 24px);
  padding: fp(8px, 10px) fp(16px, 20px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: var(--radius-pill);
  font-size: var(--fp-font);
  line-height: 1.4;
  color: #fff;
  background: rgba(22, 18, 38, 0.82);
  box-shadow: 0 10px 26px -14px rgba(0, 0, 0, 0.8);
  backdrop-filter: blur(8px);
  pointer-events: none;
  transform: translateX(-50%);
}

.fw-toast-enter-active,
.fw-toast-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.fw-toast-enter-from,
.fw-toast-leave-to {
  opacity: 0;
  /* 保留水平居中，只做垂直位移 */
  transform: translate(-50%, -6px);
}

@media (prefers-reduced-motion: reduce) {
  .fw-toast-enter-active,
  .fw-toast-leave-active {
    transition: none;
  }
}

.fw-hint {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.6);
}
</style>
