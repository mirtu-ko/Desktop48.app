<script setup lang="ts">
import type { ExpandedDanmakuEntry } from '@renderer/composables/use-danmaku-expanded-window'
import type { DanmakuOverlayItem } from '@renderer/composables/use-danmaku-overlay'
import type { PocketEntryBanner, PocketSenderDecorations } from '@renderer/utils/pocket-chat-message'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useLiveDanmakuScroll } from '@renderer/composables/live/use-live-danmaku-scroll'
import { DANMAKU_CURRENT_FLASH_MS, useDanmakuExpandedWindow } from '@renderer/composables/use-danmaku-expanded-window'
import { LIVE_DANMAKU_MAX_ITEMS } from '@renderer/composables/use-danmaku-overlay'
import { ensureDanmakuBubbleSkin, getDanmakuBubbleSkin, isDanmakuBubbleSkinFailed } from '@renderer/stores/danmaku-bubble-skins'
import { buildDanmakuBubbleSkinStyle } from '@renderer/utils/danmaku-bubble-skin'
import { normalizeDanmakuColor } from '@renderer/utils/danmaku-decorations'
import { debugLog } from '@renderer/utils/debug'
import { formatMediaTime } from '@renderer/utils/time-format'
import { sourceUrl } from '@renderer/utils/tools'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'
import SenderBadges from './SenderBadges.vue'

const props = withDefaults(defineProps<{
  /** 函数式取值：数组更新只在弹幕层内部订阅，不带动整个播放器重渲染 */
  getItems: () => DanmakuOverlayItem[]
  /** 是否可见（关闭消息 / loading / 下播时隐藏） */
  visible?: boolean
  /** 紧凑模式：适配小尺寸独立播放窗 */
  compact?: boolean
  /** 左侧黑边模式：去掉气泡底色与描边，仅留文字 */
  plain?: boolean
  /** 当前是否可跟发（+1 填入输入框） */
  canCompose?: boolean
  /** 录播 seek / 换源重置序号：变化时立即贴底且不计未读 */
  resetToken?: number
  /** 录播模式：支持时间戳跳转、进度分隔线与拖进度自动锚定 */
  seekable?: boolean
  /** 原地展开为全量/历史弹幕检索面板（直播与录播共用） */
  expanded?: boolean
  /** 全量（录播）或本场历史（直播）弹幕取值器 */
  getAllEntries?: () => ExpandedDanmakuEntry[]
  /** 全量弹幕是否加载完成 */
  allLoaded?: boolean
  /** 当前播放时刻取值器（录播展开定位锚点用，避免高频订阅） */
  getCurrentTime?: () => number
  /** 展开态头部标题（缺省按直播/录播自动给出） */
  expandedTitle?: string
  /** 展开态头部元信息（如 观看人数 · 开播时间） */
  expandedMeta?: string
  /** 底部控制条当前是否可见：录播 00:00 尚未播到第一条弹幕时用于在左下角露出展开入口 */
  controlsVisible?: boolean
  /** 是否显示发送者徽章（粉丝牌/名牌/榜单标/头衔徽章） */
  showBadges?: boolean
  /** 是否显示自定义气泡皮肤 */
  showSkins?: boolean
  /** 弹幕字号（px） */
  fontSize: number
  /** 弹幕层定位样式（left / bottom / width / maxWidth） */
  position: Record<string, string | undefined>
}>(), {
  visible: true,
  compact: false,
  plain: false,
  canCompose: false,
  resetToken: 0,
  seekable: false,
  expanded: false,
  allLoaded: true,
  expandedTitle: '',
  expandedMeta: '',
  controlsVisible: false,
  showBadges: true,
  showSkins: true,
})

const emit = defineEmits<{
  trimChange: [allowed: boolean]
  prefill: [text: string]
  seek: [seconds: number]
  expand: []
  collapse: []
}>()

const list = computed(() => props.getItems())
const canExpand = computed(() => Boolean(props.getAllEntries))
const allTotalCount = computed(() => props.getAllEntries?.().length ?? 0)
const resolvedExpandedTitle = computed(() =>
  props.expandedTitle || (props.seekable ? '全部弹幕' : '互动弹幕'),
)

/** 气泡皮肤 URL：优先 Android .9.png 包（含 npTc 官方九宫格与移动端圆角），失败回退 iOS 包；进场横幅不套聊天气泡皮肤 */
function bubbleSkinUrlsOf(item: { entry?: PocketEntryBanner, decorations?: PocketSenderDecorations }): { primary: string, fallback: string } {
  if (item.entry)
    return { primary: '', fallback: '' }
  const androidUrl = item.decorations?.bubble?.androidUrl || ''
  const iosUrl = item.decorations?.bubble?.iosUrl || ''
  if (androidUrl)
    return { primary: androidUrl, fallback: iosUrl }
  return { primary: iosUrl, fallback: '' }
}

function bubbleSkinUrlOf(item: { entry?: PocketEntryBanner, decorations?: PocketSenderDecorations }): string {
  const { primary, fallback } = bubbleSkinUrlsOf(item)
  if (!primary)
    return ''
  if (fallback && isDanmakuBubbleSkinFailed(primary))
    return fallback
  return primary
}

/** 气泡容器内联样式：皮肤就绪才有值；plain 模式或关闭气泡皮肤时不显示，按桌面/紧凑比例等比缩放九宫格边角并收敛左右内边距 */
function bubbleSkinStyleOf(item: DanmakuOverlayItem) {
  if (props.plain || !props.showSkins || item.entry)
    return undefined
  const rawUrl = bubbleSkinUrlOf(item)
  if (!rawUrl)
    return undefined
  return buildDanmakuBubbleSkinStyle(
    getDanmakuBubbleSkin(rawUrl),
    props.compact
      ? { insetScale: 0.68, horizontalPaddingScale: 0.7, minHorizontalPadding: 6, minVerticalPadding: 3 }
      : { insetScale: 0.85, horizontalPaddingScale: 0.7, minHorizontalPadding: 8, minVerticalPadding: 4 },
  )
}

/** 进场横幅文字着色（liveIntoPromptNameTextColor / DescribeTextColor） */
function entryNameStyleOf(item: { entry?: PocketEntryBanner }) {
  const raw = item.entry?.nameColor
  return raw ? { color: normalizeDanmakuColor(raw, '#ffffff') } : undefined
}

function entryDescribeStyleOf(item: { entry?: PocketEntryBanner }) {
  const raw = item.entry?.describeColor
  return raw ? { color: normalizeDanmakuColor(raw, '#ffffff') } : undefined
}

/** 等级徽章分档样式：实体渐变底替代「Lv」文字前缀，确保在深色与浅色皮肤上都清晰 */
function levelBadgeTierOf(level: number): string {
  if (level >= 20)
    return 'is-tier-gold'
  if (level >= 10)
    return 'is-tier-purple'
  return 'is-tier-blue'
}

const failedEntryMedia = ref<Set<string>>(new Set())
function entryMediaUrl(raw?: string): string {
  if (!raw)
    return ''
  const resolved = sourceUrl(raw)
  return resolved && !failedEntryMedia.value.has(resolved) ? resolved : ''
}
function markEntryMediaFailed(url: string) {
  if (!url || failedEntryMedia.value.has(url))
    return
  failedEntryMedia.value = new Set(failedEntryMedia.value).add(url)
}

// 列表里出现带皮肤的弹幕且开启气泡皮肤时懒加载对应 zip（store 内部幂等，最多按 URL 请求一次）
watch([list, () => props.showSkins], ([items, skinsEnabled]) => {
  if (!skinsEnabled)
    return
  for (const item of items) {
    const { primary, fallback } = bubbleSkinUrlsOf(item)
    if (primary)
      ensureDanmakuBubbleSkin(primary, fallback)
  }
}, { immediate: true })

const {
  scrollerRef,
  atBottom,
  canScrollUp,
  unreadCount,
  scrollToBottom,
  onScroll,
  onPointerDown,
  onPointerUp,
  onPointerMove,
  onUserWheel,
  onKeyDown,
  syncToBottomIfPinned,
} = useLiveDanmakuScroll({
  getItems: () => list.value,
  // 展开态期间冻结收起态的 10s 自动回底，收起时自动贴回最新弹幕
  visible: () => props.visible && !props.expanded,
  resetToken: () => props.resetToken,
  onTrimAllowanceChange: allowed => emit('trimChange', allowed),
})

useEventListener(window, 'pointerup', onPointerUp)
useEventListener(window, 'pointercancel', onPointerUp)
useResizeObserver(scrollerRef, () => {
  if (!props.expanded)
    syncToBottomIfPinned()
})

/** 收起态上翻历史时，判断当前 200 条缓冲之前是否还有更早的弹幕（录播或直播 3000 条历史） */
const hasEarlierHistory = computed(() => {
  if (!props.getAllEntries)
    return false
  const all = props.getAllEntries()
  const current = list.value
  if (all.length === 0 || current.length === 0)
    return false
  if (props.seekable) {
    const firstCurrent = current[0]
    const firstAll = all[0]
    if (firstCurrent.seconds !== undefined && firstAll.seconds !== undefined && firstCurrent.seconds > firstAll.seconds)
      return true
  }
  return current.length >= LIVE_DANMAKU_MAX_ITEMS && all.length > current.length
})

const {
  bodyRef: expandedBodyRef,
  keyword,
  trimmedKeyword,
  displayEntries,
  windowStart,
  windowEntries,
  topSpacerHeight,
  bottomSpacerHeight,
  progressAnchorIndex,
  atBottom: expandedAtBottom,
  unreadCount: expandedUnreadCount,
  onScroll: onExpandedScroll,
  scrollToBottom: scrollExpandedToBottom,
  followAfterSeek,
} = useDanmakuExpandedWindow({
  mode: () => (props.seekable ? 'vod' : 'live'),
  getEntries: () => props.getAllEntries?.() ?? [],
  loaded: () => props.allLoaded,
  expanded: () => props.visible && props.expanded,
  getCurrentTime: () => props.getCurrentTime?.() ?? 0,
})

const searchInputRef = ref<HTMLInputElement | null>(null)
let focusSearchOnExpand = false

function setExpandedBodyRef(el: unknown) {
  expandedBodyRef.value = el instanceof HTMLElement ? el : null
}

function requestExpand(focusSearch = false) {
  focusSearchOnExpand = focusSearch
  emit('expand')
}

defineExpose({
  followAfterSeek,
})

/** 加载失败的表情图：回退成原始占位符文本 */
const failedEmotes = ref(new Set<string>())

function emoteKey(itemId: number, index: number) {
  return `${itemId}-${index}`
}

function onEmoteError(item: DanmakuOverlayItem, index: number) {
  const segment = item.segments[index]
  failedEmotes.value.add(emoteKey(item.id, index))
  if (segment && segment.type === 'emote')
    debugLog('live', `B站弹幕: 表情图加载失败 ${segment.url}`)
}

/** 榜单身份（互动榜 Top3 或已知名次）：作者名金色高亮，与徽章条里的榜标呼应 */
function isRankedItem(item: { decorations?: PocketSenderDecorations }) {
  return Boolean(item.decorations?.inTop || (item.decorations?.liveRank ?? 0) > 0)
}

const copiedKey = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

async function copyText(text: string, key: string) {
  if (!text)
    return
  let ok = false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      ok = true
    }
  }
  catch {
    ok = false
  }
  if (!ok) {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      ok = document.execCommand('copy')
      textarea.remove()
    }
    catch {
      ok = false
    }
  }
  if (!ok)
    return
  copiedKey.value = key
  if (copiedTimer !== null)
    clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copiedTimer = null
    copiedKey.value = null
  }, 1200)
}

function copyDanmaku(item: DanmakuOverlayItem) {
  void copyText(item.content, `item-${item.id}`)
}

function onPrefillText(text: string) {
  if (!props.canCompose || !text)
    return
  emit('prefill', text)
}

function formatWallClockTime(ms: number): string {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/** 展开态行点击委托：录播态整行点击跳转；点到行内按钮（如直播 +1）时忽略 */
function onExpandedRowClick(event: MouseEvent) {
  if (!props.seekable)
    return
  const target = event.target as HTMLElement
  if (target.closest('button'))
    return
  const row = target.closest<HTMLElement>('[data-danmaku-index]')
  if (!row)
    return
  const item = displayEntries.value[Number(row.dataset.danmakuIndex)]
  if (item && item.seconds !== undefined)
    emit('seek', item.seconds)
}

/** 展开态右键委托：直播与录播统一复用复制弹幕体验 */
function onExpandedRowContextMenu(event: MouseEvent) {
  const row = (event.target as HTMLElement).closest<HTMLElement>('[data-danmaku-index]')
  if (!row)
    return
  const index = Number(row.dataset.danmakuIndex)
  const item = displayEntries.value[index]
  if (item)
    void copyText(item.content, `all-${index}`)
}

const returnLabel = computed(() => {
  if (unreadCount.value <= 0)
    return '↓ 回到底部'
  const countText = unreadCount.value > 99 ? '99+' : String(unreadCount.value)
  return `↓ ${countText} 条新弹幕`
})

const expandedReturnLabel = computed(() => {
  if (expandedUnreadCount.value <= 0)
    return '↓ 回到底部'
  const countText = expandedUnreadCount.value > 99 ? '99+' : String(expandedUnreadCount.value)
  return `↓ ${countText} 条新弹幕`
})

const showEmptyVodExpand = computed(() =>
  !props.expanded
  && props.seekable
  && canExpand.value
  && list.value.length === 0
  && allTotalCount.value > 0
  && props.controlsVisible,
)

const topBarHovered = ref(false)
let topBarCloseTimer: ReturnType<typeof setTimeout> | null = null

function clearTopBarCloseTimer() {
  if (topBarCloseTimer !== null) {
    clearTimeout(topBarCloseTimer)
    topBarCloseTimer = null
  }
}

function openTopBar() {
  clearTopBarCloseTimer()
  topBarHovered.value = true
}

function scheduleCloseTopBar() {
  clearTopBarCloseTimer()
  topBarCloseTimer = setTimeout(() => {
    topBarCloseTimer = null
    topBarHovered.value = false
  }, 200)
}

watch(() => props.expanded, (expanded) => {
  if (!expanded) {
    focusSearchOnExpand = false
    return
  }
  clearTopBarCloseTimer()
  topBarHovered.value = false
  if (focusSearchOnExpand) {
    focusSearchOnExpand = false
    void nextTick(() => searchInputRef.value?.focus())
  }
})

onScopeDispose(() => {
  if (copiedTimer !== null)
    clearTimeout(copiedTimer)
  clearTopBarCloseTimer()
})
</script>

<template>
  <div
    v-show="visible"
    class="live-danmaku"
    :class="{ 'is-compact': compact, 'is-plain': plain, 'is-expanded': expanded }"
    :style="{ fontSize: `${fontSize}px`, ...position }"
  >
    <div
      class="live-danmaku__box"
      :class="{ 'is-expanded': expanded, 'is-history': !atBottom, 'is-top-bar-open': topBarHovered }"
      @pointerenter="openTopBar"
      @pointerleave="scheduleCloseTopBar"
      @dblclick.stop
    >
      <!-- 展开态：直播与录播共用原地玻璃检索面板 -->
      <template v-if="expanded">
        <div class="live-danmaku__head">
          <div class="live-danmaku__title-row">
            <span class="live-danmaku__title">{{ resolvedExpandedTitle }}</span>
            <span class="live-danmaku__count">{{ displayEntries.length }} 条</span>
            <button
              type="button"
              class="live-danmaku__close"
              title="收起面板（Esc）"
              aria-label="收起面板"
              @click.stop="emit('collapse')"
            >
              <MediaIcon name="close" :size="13" />
            </button>
          </div>
          <div v-if="expandedMeta" class="live-danmaku__meta">
            {{ expandedMeta }}
          </div>
          <label class="live-danmaku__search">
            <MediaIcon name="search" :size="13" />
            <input
              ref="searchInputRef"
              v-model="keyword"
              type="text"
              :placeholder="seekable ? '搜索内容或用户名，点击跳转 · 右键复制' : '搜索本场弹幕内容或用户名 · 右键复制'"
            >
            <button
              v-if="keyword"
              type="button"
              class="live-danmaku__search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              @click.prevent="keyword = ''"
            >
              <MediaIcon name="close" :size="11" />
            </button>
          </label>
        </div>

        <div class="live-danmaku__expanded-wrap">
          <div
            :ref="setExpandedBodyRef"
            class="live-danmaku__expanded-body"
            :style="{ '--danmaku-current-flash': `${DANMAKU_CURRENT_FLASH_MS}ms` }"
            @click="onExpandedRowClick"
            @contextmenu.prevent="onExpandedRowContextMenu"
            @scroll.passive="onExpandedScroll"
          >
            <div
              v-if="topSpacerHeight > 0"
              class="live-danmaku__spacer"
              :style="{ height: `${topSpacerHeight}px` }"
            />
            <template v-for="(item, offset) in windowEntries" :key="item.id ?? (windowStart + offset)">
              <div
                class="live-danmaku__expanded-row"
                :class="{ 'is-seekable': seekable, 'is-self': item.isSelf }"
                :data-danmaku-index="windowStart + offset"
                :title="seekable ? '点击跳转到该时刻 · 右键复制弹幕' : '右键复制弹幕'"
              >
                <div class="live-danmaku__expanded-main">
                  <span
                    v-if="item.level"
                    class="danmaku-level"
                    :class="levelBadgeTierOf(item.level)"
                    :title="`Lv${item.level}`"
                    :aria-label="`Lv${item.level}`"
                  >
                    <svg class="danmaku-level__icon" viewBox="0 0 12 12" aria-hidden="true">
                      <path d="M6 0.8L7.6 4.4L11.2 6L7.6 7.6L6 11.2L4.4 7.6L0.8 6L4.4 4.4Z" fill="currentColor" />
                    </svg>
                    <span>{{ item.level }}</span>
                  </span>
                  <SenderBadges v-if="showBadges && item.decorations" :decorations="item.decorations" />
                  <span
                    v-if="item.username"
                    class="danmaku-author"
                    :class="[
                      item.tone ? `danmaku-author--${item.tone}` : undefined,
                      isRankedItem(item) ? 'danmaku-author--ranked' : undefined,
                      (item.tone || item.entry) ? 'is-no-colon' : undefined,
                    ]"
                    :style="entryNameStyleOf(item)"
                  ><span class="danmaku-author__name">{{ item.username }}</span><span v-if="!item.tone && !item.entry" class="danmaku-author__colon">：</span></span>
                  <span class="danmaku-text" :style="entryDescribeStyleOf(item)">{{ item.content }}</span>
                </div>

                <div class="live-danmaku__expanded-trail">
                  <span
                    v-if="copiedKey === `all-${windowStart + offset}`"
                    class="live-danmaku__expanded-copied"
                  >已复制</span>
                  <template v-else>
                    <button
                      v-if="!seekable && canCompose && !item.tone && !item.isSelf"
                      type="button"
                      class="live-danmaku__expanded-plus"
                      title="填入输入框跟发"
                      @click.stop="onPrefillText(item.content)"
                    >
                      +1
                    </button>
                    <span v-if="seekable && item.seconds !== undefined" class="live-danmaku__expanded-time">
                      {{ formatMediaTime(item.seconds) }}
                    </span>
                    <span v-else-if="!seekable && item.receivedAt !== undefined" class="live-danmaku__expanded-time">
                      {{ formatWallClockTime(item.receivedAt) }}
                    </span>
                  </template>
                </div>
              </div>
              <div
                v-if="seekable && windowStart + offset === progressAnchorIndex"
                class="live-danmaku__divider"
                aria-hidden="true"
              >
                <span>当前播放进度</span>
              </div>
            </template>
            <div
              v-if="bottomSpacerHeight > 0"
              class="live-danmaku__spacer"
              :style="{ height: `${bottomSpacerHeight}px` }"
            />
            <div v-if="!allLoaded" class="live-danmaku__hint">
              弹幕加载中…
            </div>
            <div v-else-if="displayEntries.length === 0" class="live-danmaku__hint">
              {{ trimmedKeyword ? '没有匹配的弹幕' : '暂无弹幕' }}
            </div>
          </div>

          <Transition name="dm-pill">
            <button
              v-if="!seekable && !trimmedKeyword && !expandedAtBottom && displayEntries.length > 0"
              type="button"
              class="live-danmaku__return-pill live-danmaku__return-pill--expanded"
              :class="{ 'has-unread': expandedUnreadCount > 0 }"
              title="回到最新弹幕"
              @pointerdown.stop
              @click.stop="scrollExpandedToBottom()"
            >
              {{ expandedReturnLabel }}
            </button>
          </Transition>
        </div>
      </template>

      <!-- 收起态：6-7 行轻量常驻可滚动流 + 贴顶悬停展开/搜索入口 -->
      <template v-else>
        <div
          v-if="canExpand && list.length > 0"
          class="live-danmaku__top-bar"
          @pointerdown.stop
        >
          <button
            type="button"
            class="live-danmaku__top-btn"
            :title="hasEarlierHistory && !atBottom ? '展开查看更早弹幕' : '展开全部弹幕'"
            @click.stop="requestExpand(false)"
          >
            {{ hasEarlierHistory && !atBottom ? '↑ 更早弹幕 · 展开全部' : '展开全部' }}
          </button>
          <button
            type="button"
            class="live-danmaku__top-btn live-danmaku__top-btn--icon"
            title="搜索弹幕"
            aria-label="搜索弹幕"
            @click.stop="requestExpand(true)"
          >
            <MediaIcon name="search" :size="12" />
          </button>
        </div>

        <button
          v-else-if="showEmptyVodExpand"
          type="button"
          class="live-danmaku__empty-expand"
          title="展开全部弹幕并搜索"
          @pointerdown.stop
          @click.stop="requestExpand(false)"
        >
          <MediaIcon name="search" :size="12" />
          <span>全部弹幕 ({{ allTotalCount }})</span>
        </button>

        <div
          ref="scrollerRef"
          class="live-danmaku__scroller"
          :class="{
            'has-top-fade': canScrollUp,
            'is-history': !atBottom,
            'is-empty': list.length === 0,
          }"
          @scroll.passive="onScroll"
          @wheel.passive="onUserWheel($event.deltaY)"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove($event.clientX, $event.clientY)"
          @keydown="onKeyDown"
        >
          <div class="live-danmaku__list">
            <div
              v-for="item in list"
              :key="item.id"
              class="live-danmaku__row"
            >
              <div
                class="danmaku-bubble"
                :class="{ 'is-self': item.isSelf, 'is-entry': !!item.entry, 'has-skin': !!bubbleSkinStyleOf(item) }"
                :style="bubbleSkinStyleOf(item)"
                title="右键复制弹幕"
                @contextmenu.prevent="copyDanmaku(item)"
              >
                <span
                  v-if="item.level"
                  class="danmaku-level"
                  :class="levelBadgeTierOf(item.level)"
                  :title="`Lv${item.level}`"
                  :aria-label="`Lv${item.level}`"
                >
                  <svg class="danmaku-level__icon" viewBox="0 0 12 12" aria-hidden="true">
                    <path d="M6 0.8L7.6 4.4L11.2 6L7.6 7.6L6 11.2L4.4 7.6L0.8 6L4.4 4.4Z" fill="currentColor" />
                  </svg>
                  <span>{{ item.level }}</span>
                </span>
                <SenderBadges v-if="showBadges && item.decorations" :decorations="item.decorations" />
                <span v-if="item.entry && entryMediaUrl(item.avatar)" class="danmaku-entry-avatar">
                  <img
                    class="danmaku-entry-avatar__img"
                    :src="entryMediaUrl(item.avatar)"
                    alt=""
                    draggable="false"
                    referrerpolicy="no-referrer"
                    @error="markEntryMediaFailed(entryMediaUrl(item.avatar))"
                  >
                  <img
                    v-if="entryMediaUrl(item.decorations?.avatarFrame)"
                    class="danmaku-entry-avatar__frame"
                    :src="entryMediaUrl(item.decorations?.avatarFrame)"
                    alt=""
                    draggable="false"
                    referrerpolicy="no-referrer"
                    @error="markEntryMediaFailed(entryMediaUrl(item.decorations?.avatarFrame))"
                  >
                </span>
                <span
                  v-if="item.username"
                  class="danmaku-author"
                  :class="[item.tone ? `danmaku-author--${item.tone}` : undefined, isRankedItem(item) ? 'danmaku-author--ranked' : undefined]"
                  :style="entryNameStyleOf(item)"
                ><span class="danmaku-author__name">{{ item.username }}</span><span v-if="!item.tone && !item.entry" class="danmaku-author__colon">：</span></span>
                <span class="danmaku-text" :style="entryDescribeStyleOf(item)">
                  <template v-for="(segment, index) in item.segments" :key="index">
                    <img
                      v-if="segment.type === 'emote' && !failedEmotes.has(emoteKey(item.id, index))"
                      class="danmaku-emote"
                      :src="segment.url"
                      :alt="segment.text"
                      referrerpolicy="no-referrer"
                      :style="{ aspectRatio: `${segment.width} / ${segment.height}` }"
                      draggable="false"
                      @error="onEmoteError(item, index)"
                    >
                    <template v-else>{{ segment.text }}</template>
                  </template>
                </span>
              </div>

              <span v-if="copiedKey === `item-${item.id}`" class="danmaku-bubble__copied">
                已复制
              </span>
              <div v-else class="danmaku-bubble__actions">
                <button
                  type="button"
                  class="danmaku-bubble__action"
                  title="复制弹幕内容"
                  @click.stop="copyDanmaku(item)"
                >
                  复制
                </button>
                <button
                  v-if="seekable && item.seconds !== undefined"
                  type="button"
                  class="danmaku-bubble__action danmaku-bubble__action--plus"
                  :title="`跳转到 ${formatMediaTime(item.seconds)}`"
                  @click.stop="emit('seek', item.seconds)"
                >
                  {{ formatMediaTime(item.seconds) }}
                </button>
                <button
                  v-if="canCompose && !item.tone && !item.isSelf"
                  type="button"
                  class="danmaku-bubble__action danmaku-bubble__action--plus"
                  title="填入输入框跟发"
                  @click.stop="onPrefillText(item.content)"
                >
                  +1
                </button>
              </div>
            </div>
          </div>
        </div>

        <Transition name="dm-pill">
          <button
            v-if="!atBottom && list.length > 0"
            type="button"
            class="live-danmaku__return-pill"
            :class="{ 'has-unread': unreadCount > 0 }"
            title="回到最新弹幕"
            @pointerdown.stop
            @click.stop="scrollToBottom(true)"
          >
            {{ returnLabel }}
          </button>
        </Transition>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
.live-danmaku {
  --dm-line-h: 1.35em;
  --dm-bubble-py: 4px;
  --dm-gap: 4px;
  --dm-min-rows: 3.5;
  --dm-min-h: calc(var(--dm-min-rows) * (var(--dm-line-h) + 2 * var(--dm-bubble-py) + var(--dm-gap)) - var(--dm-gap));

  position: absolute;
  /* top + bottom 双约束给出确定高度，展开态 max-height: 90% 才有参照；pointer-events: none 不挡画面交互 */
  top: var(--fp-inset);
  z-index: 10;
  width: min(90%, 37em);
  margin-bottom: 6px;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: flex-start;
  pointer-events: none;
  transition: bottom 0.22s ease;
}

.live-danmaku.is-compact {
  --dm-bubble-py: 3px;
  --dm-gap: 3px;
}

.live-danmaku__box {
  position: relative;
  display: flex;
  flex-direction: column;
  /* 预留右侧悬停操作条通道，气泡上限仍保持 28em，避免满宽长弹幕 hover 时折行抖动 */
  width: min(100%, 34em);
  max-width: 100%;
  /* 高度跟随视频渲染高度（--dm-target-h），保底 3.5 行，且留出 36px 给贴顶工具条 */
  max-height: min(max(var(--dm-min-h), var(--dm-target-h, 42%)), calc(100% - 36px));

  &:hover .live-danmaku__top-bar,
  &:focus-within .live-danmaku__top-bar,
  &.is-top-bar-open .live-danmaku__top-bar,
  &.is-history .live-danmaku__top-bar {
    opacity: 1;
    pointer-events: auto;
    transform: translateY(0);
  }
}

.live-danmaku.is-plain .live-danmaku__box:not(.is-expanded) {
  width: min(100%, 36em);
}

/* 贴顶轻浮出工具条：平时完全隐身，悬停弹幕区或上翻历史时浮在弹幕正上方（不挤占 6.5 行高度） */
.live-danmaku__top-bar {
  position: absolute;
  left: 0;
  bottom: calc(100% + 4px);
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-pill);
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
  opacity: 0;
  pointer-events: none;
  transform: translateY(3px);
  transition:
    opacity 0.15s ease,
    transform 0.15s ease;

  /* 桥接底部 4px 空隙，避免鼠标上移穿过间隙时立刻丢失 hover */
  &::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: 100%;
    height: 8px;
  }
}

.live-danmaku__top-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 2px 8px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: rgba(255, 255, 255, 0.85);
  font-family: inherit;
  font-size: max(11px, 0.78em);
  line-height: 1.35;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    background: var(--player-glass-hover);
    color: #fff;
  }

  &--icon {
    padding: 3px 6px;
  }
}

/* 录播 00:00 尚无已播弹幕时的轻入口：控制条可见时露出，方便提前展开检索 */
.live-danmaku__empty-expand {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border: none;
  border-radius: var(--radius-pill);
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
  color: rgba(255, 255, 255, 0.85);
  font-family: inherit;
  font-size: max(11px, 0.8em);
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  pointer-events: auto;

  &:hover {
    background: var(--player-glass-hover);
    color: #fff;
  }
}

/* 展开态：在同一锚点原地拉高为深色玻璃面板（无 backdrop-filter，避免视频上方合成退化） */
.live-danmaku__box.is-expanded {
  display: flex;
  flex-direction: column;
  width: min(420px, 100%);
  max-height: 90%;
  font-size: 13px;
  border-radius: 14px;
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
  overflow: hidden;
  pointer-events: auto;
  animation: fade-in 0.15s ease-out;
}

.live-danmaku.is-compact .live-danmaku__box.is-expanded {
  font-size: 12px;
}

.live-danmaku__head {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.92);
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
}

.live-danmaku.is-compact .live-danmaku__head {
  gap: 4px;
  padding: 7px 9px;
  font-size: 12px;
}

.live-danmaku__title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.live-danmaku__title {
  font-weight: 600;
}

.live-danmaku__count {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.5);
}

.live-danmaku__close {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: rgba(255, 255, 255, 0.65);
  cursor: pointer;

  &:hover {
    background: var(--player-glass-hover);
    color: #fff;
  }
}

.live-danmaku__meta {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.55);
}

.live-danmaku.is-compact .live-danmaku__meta {
  display: none;
}

.live-danmaku__search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.5);

  input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    color: rgba(255, 255, 255, 0.92);
    font-family: inherit;
    font-size: 12px;

    &::placeholder {
      color: rgba(255, 255, 255, 0.4);
    }
  }
}

.live-danmaku__search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.14);
  color: rgba(255, 255, 255, 0.8);
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.24);
    color: #fff;
  }
}

.live-danmaku__expanded-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.live-danmaku__expanded-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  overflow-anchor: none;
  padding: 6px 0;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.24) transparent;
}

.live-danmaku__spacer {
  width: 100%;
}

.live-danmaku__expanded-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 5px 14px;
  font-size: 1em;
  line-height: 1.45;
  color: rgba(255, 255, 255, 0.9);
  cursor: default;

  &.is-seekable {
    cursor: pointer;
  }

  &.is-self {
    background: color-mix(in srgb, var(--brand-secondary) 12%, transparent);
  }

  &:hover {
    background: rgba(255, 255, 255, 0.06);

    .live-danmaku__expanded-plus {
      opacity: 1;
    }
  }

  &.is-current-flash {
    animation: danmaku-current-flash var(--danmaku-current-flash, 1200ms) ease-out both;
  }
}

.live-danmaku.is-compact .live-danmaku__expanded-row {
  padding: 4px 10px;
}

/* 展开态正文区走行内流排版：徽章、长用户名与正文自然换行，避免 flex 并排把正文挤成单字竖列或让徽章悬浮在行中 */
.live-danmaku__expanded-main {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;

  .danmaku-level {
    display: inline-flex;
    top: 0;
    margin-right: 0.35em;
    vertical-align: 0.08em;
  }

  :deep(.sender-badges) {
    top: 0;
    margin-right: 0.35em;
    vertical-align: -0.18em;
  }

  .danmaku-author {
    display: inline;
    max-width: none;
    overflow: visible;
    text-overflow: clip;
    white-space: normal;

    &.is-no-colon {
      margin-right: 0.35em;
    }
  }

  .danmaku-author__name {
    display: inline;
  }

  .danmaku-author__colon {
    margin-right: -0.05em;
  }
}

.live-danmaku__expanded-trail {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-top: 0.1em;
}

.live-danmaku__expanded-plus {
  flex-shrink: 0;
  padding: 1px 6px;
  border: none;
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.08);
  color: var(--brand-secondary);
  font-family: inherit;
  font-size: 0.8em;
  font-weight: 600;
  line-height: 1.25;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s ease;

  &:hover {
    background: var(--player-glass-hover);
  }
}

.live-danmaku__expanded-time {
  flex-shrink: 0;
  font-size: 0.85em;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.5);
}

.live-danmaku__expanded-copied {
  flex-shrink: 0;
  font-size: 0.82em;
  color: #6ee7b7;
}

.live-danmaku__divider {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 4px 14px;
  font-size: 11px;
  color: color-mix(in srgb, var(--brand-secondary) 85%, #fff);
  user-select: none;

  &::before,
  &::after {
    content: '';
    flex: 1;
    height: 1px;
    background: color-mix(in srgb, var(--brand-secondary) 38%, transparent);
  }
}

.live-danmaku__hint {
  padding: 14px;
  text-align: center;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.5);
}

.live-danmaku__scroller {
  flex: 0 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  overflow-anchor: none;
  pointer-events: auto;
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;

  &:hover,
  &.is-history {
    scrollbar-color: rgba(255, 255, 255, 0.28) transparent;
  }

  &.is-empty {
    pointer-events: none;
  }

  &.has-top-fade {
    mask-image: linear-gradient(to bottom, transparent 0, #000 18px);
  }
}

.live-danmaku__list {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--dm-gap);
  width: 100%;
  box-sizing: border-box;
  padding-right: 4px;
}

.live-danmaku__row {
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  animation: live-danmaku-rise 0.18s ease-out both;

  &:hover .danmaku-bubble__actions,
  &:focus-within .danmaku-bubble__actions {
    opacity: 1;
    pointer-events: auto;
  }
}

/* 弹幕气泡：无 backdrop-filter，避免视频上方逐块模糊 */
.danmaku-bubble {
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 0.4em;
  max-width: min(100%, 28em);
  padding: var(--dm-bubble-py) 0.6em;
  border-radius: 1.33em;
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
  color: rgba(255, 255, 255, 0.88);
  font-size: 1em;
  line-height: 1.35;
  user-select: none;
  cursor: default;
}

.danmaku-bubble.is-self {
  background: color-mix(in srgb, var(--brand-secondary) 22%, var(--player-glass-bg));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--brand-secondary) 58%, transparent);
}

/* 进场着色横幅：深暖金暗底 + 头像与头像框，高对比度避免亮色视频画面冲淡文字 */
.danmaku-bubble.is-entry {
  background: linear-gradient(90deg, rgba(66, 52, 24, 0.8), rgba(20, 22, 34, 0.78));
  box-shadow: inset 0 0 0 1px rgba(255, 212, 121, 0.42);
}

.danmaku-bubble.is-entry .danmaku-author {
  color: #ffe08a;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.55);
}

.danmaku-bubble.is-entry .danmaku-text {
  color: rgba(255, 255, 255, 0.92);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
}

.danmaku-entry-avatar {
  position: relative;
  top: 0.04em;
  flex: none;
  width: 1.25em;
  height: 1.25em;
}

.danmaku-entry-avatar__img {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}

.danmaku-entry-avatar__frame {
  position: absolute;
  inset: -16%;
  width: 132%;
  height: 132%;
  object-fit: contain;
  pointer-events: none;
}

/* 气泡皮肤：底板由 border-image 九宫格绘制（见 utils/danmaku-bubble-skin.ts），
 * 去掉默认玻璃底/描边/圆角；文字色用皮肤配置（CSS 变量），榜单/礼物金标高亮优先于皮肤昵称色 */
.danmaku-bubble.has-skin {
  background: transparent;
  box-shadow: none;
  border-radius: 0;
}

.danmaku-bubble.has-skin .danmaku-text {
  color: var(--dm-skin-text, inherit);
}

.danmaku-bubble.has-skin .danmaku-author {
  color: var(--dm-skin-nick, var(--brand-secondary));
}

.danmaku-bubble.has-skin .danmaku-author--gift,
.danmaku-bubble.has-skin .danmaku-author--ranked {
  color: #ffd479;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.55);
}

.live-danmaku.is-compact .danmaku-bubble {
  padding: var(--dm-bubble-py) 0.55em;
  border-radius: 1em;
}

.live-danmaku.is-plain .danmaku-bubble {
  max-width: min(100%, 30em);
  padding-right: 4px;
  padding-left: 0;
  background: transparent;
  box-shadow: none;
}

.live-danmaku.is-plain .danmaku-bubble.is-self {
  padding-left: 7px;
  border-radius: 0;
  box-shadow: inset 2px 0 0 var(--brand-secondary);
}

.danmaku-bubble .danmaku-author {
  display: inline-flex;
  align-items: baseline;
  overflow: visible;
}

.danmaku-bubble .danmaku-author__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.danmaku-bubble .danmaku-author__colon {
  flex-shrink: 0;
  margin-right: -0.25em;
}

.danmaku-text {
  min-width: 0;
  word-break: break-word;
}

.danmaku-emote {
  height: 1.2em;
  width: auto;
  margin: 0 1px;
  vertical-align: -0.25em;
}

.danmaku-author--gift {
  color: #ffd479;
}

.danmaku-author--system {
  color: var(--brand-primary-light);
}

/* 榜单身份（inTop / liveRank）：与礼物金同色系，高亮作者名 */
.danmaku-author--ranked {
  color: #ffd479;
}

.danmaku-level {
  position: relative;
  top: 0.1em;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.18em;
  min-width: 1.9em;
  padding: 0.08em 0.42em 0.08em 0.28em;
  border-radius: 999px;
  background: linear-gradient(135deg, #5ca9ff 0%, #3f78e0 100%);
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.28),
    inset 0 1px 0 rgba(255, 255, 255, 0.28);
  color: #ffffff;
  font-size: 0.68em;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
  text-shadow: 0 1px 1px rgba(0, 0, 0, 0.25);

  &.is-tier-purple {
    background: linear-gradient(135deg, #9d7dff 0%, #6f4ad8 100%);
  }

  &.is-tier-gold {
    background: linear-gradient(135deg, #f6be52 0%, #d9821f 100%);
  }
}

.danmaku-level__icon {
  flex: none;
  width: 0.85em;
  height: 0.85em;
  opacity: 0.92;
}

.danmaku-bubble__actions {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-pill);
  background: rgba(18, 16, 28, 0.92);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}

.danmaku-bubble__action {
  padding: 2px 6px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: rgba(255, 255, 255, 0.88);
  font-family: inherit;
  font-size: 0.78em;
  line-height: 1.25;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    background: var(--player-glass-hover);
    color: #fff;
  }
}

.danmaku-bubble__action--plus {
  color: var(--brand-secondary);
  font-weight: 600;
}

.danmaku-bubble__copied {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: var(--radius-pill);
  background: rgba(18, 16, 28, 0.92);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-downloads) 55%, transparent);
  color: #6ee7b7;
  font-size: 0.78em;
  line-height: 1.25;
  white-space: nowrap;
  pointer-events: none;
}

.live-danmaku__return-pill {
  position: absolute;
  left: 0;
  bottom: 4px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border: none;
  border-radius: var(--radius-pill);
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
  color: #fff;
  font-family: inherit;
  font-size: max(11px, 0.82em);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  pointer-events: auto;
  transition:
    filter 0.15s ease,
    transform 0.12s ease;

  &:hover {
    filter: brightness(1.1);
  }

  &:active {
    transform: scale(0.96);
  }

  &.has-unread {
    background: var(--color-lives);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.24);
  }

  &--expanded {
    left: 12px;
    bottom: 8px;
  }
}

.dm-pill-enter-active,
.dm-pill-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
}

.dm-pill-enter-from,
.dm-pill-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

@keyframes live-danmaku-rise {
  from {
    opacity: 0;
    translate: 0 5px;
  }
  to {
    opacity: 1;
    translate: 0 0;
  }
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
  .live-danmaku,
  .live-danmaku__top-bar,
  .danmaku-bubble__actions,
  .live-danmaku__return-pill,
  .dm-pill-enter-active,
  .dm-pill-leave-active {
    transition: none;
  }

  .live-danmaku__box.is-expanded,
  .live-danmaku__row {
    animation: none;
  }

  .live-danmaku__expanded-row.is-current-flash {
    animation: none;
    background-color: color-mix(in srgb, var(--brand-secondary) 22%, transparent);
  }
}
</style>
