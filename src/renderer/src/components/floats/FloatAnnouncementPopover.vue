<script setup lang="ts">
import type { LiveAnnouncement } from '@renderer/utils/pocket-chat-message'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useEventListener } from '@vueuse/core'
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'

const props = defineProps<{
  announcement: LiveAnnouncement | null
  liveId: string
  htmlFullscreen: boolean
  rootEl: HTMLElement | null
  barEl: HTMLElement | null
}>()

const announcementOpen = ref(false)
const announcementUnread = ref(false)
const announcementButton = ref<HTMLButtonElement | null>(null)
const announcementPopover = ref<HTMLElement | null>(null)
const announcementPopoverStyle = ref<Record<string, string>>({})
/** 本窗是否已经自动展示过一次公告；后续更新只标未读，不再自动弹出 */
const announcementAutoShown = ref(false)
const ANNOUNCEMENT_AUTO_CLOSE_MS = 7_000
let announcementAutoCloseTimer: ReturnType<typeof setTimeout> | undefined
let lastAnnouncementKey: string | null = null

function clearAnnouncementAutoClose() {
  if (announcementAutoCloseTimer === undefined)
    return
  clearTimeout(announcementAutoCloseTimer)
  announcementAutoCloseTimer = undefined
}

function scheduleAnnouncementAutoClose() {
  clearAnnouncementAutoClose()
  announcementAutoCloseTimer = setTimeout(() => {
    announcementAutoCloseTimer = undefined
    if (announcementOpen.value)
      announcementOpen.value = false
  }, ANNOUNCEMENT_AUTO_CLOSE_MS)
}

/** 浮层落在标题栏下方并右对齐胶囊；窄窗夹取到窗口内，避免越界或贴住边缘 */
function updateAnnouncementPopoverPosition() {
  const trigger = announcementButton.value
  const popover = announcementPopover.value
  const root = props.rootEl
  const bar = props.barEl
  if (!trigger || !popover || !root || !bar)
    return
  const triggerRect = trigger.getBoundingClientRect()
  const popoverRect = popover.getBoundingClientRect()
  const rootRect = root.getBoundingClientRect()
  const barRect = bar.getBoundingClientRect()
  const edge = 10
  const gap = 8
  const maxLeft = Math.max(edge, rootRect.width - popoverRect.width - edge)
  const preferredLeft = triggerRect.right - rootRect.left - popoverRect.width
  const left = Math.min(Math.max(preferredLeft, edge), maxLeft)
  announcementPopoverStyle.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(barRect.bottom - rootRect.top + gap)}px`,
  }
}

/** 首次有公告时自动展开一次；若未被用户提前关闭，7 秒后自动收起 */
function autoShowAnnouncement() {
  if (announcementAutoShown.value || !props.announcement || props.htmlFullscreen)
    return
  announcementAutoShown.value = true
  announcementOpen.value = true
  announcementUnread.value = false
  void nextTick(updateAnnouncementPopoverPosition)
  scheduleAnnouncementAutoClose()
}

function toggleAnnouncement() {
  if (!props.announcement)
    return
  if (announcementOpen.value) {
    clearAnnouncementAutoClose()
    announcementOpen.value = false
    return
  }
  announcementOpen.value = true
  announcementUnread.value = false
  void nextTick(updateAnnouncementPopoverPosition)
}

function closeAnnouncement() {
  clearAnnouncementAutoClose()
  announcementOpen.value = false
  void nextTick(() => announcementButton.value?.focus())
}

const announcementTimeText = computed(() => {
  const time = props.announcement?.time
  return time ? `更新于 ${new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : ''
})

watch(() => props.announcement, (value) => {
  if (!value) {
    lastAnnouncementKey = null
    clearAnnouncementAutoClose()
    announcementOpen.value = false
    announcementUnread.value = false
    return
  }
  const key = `${value.time}\0${value.text}`
  if (key === lastAnnouncementKey)
    return
  lastAnnouncementKey = key
  if (!announcementAutoShown.value) {
    if (props.htmlFullscreen) {
      announcementUnread.value = true
      return
    }
    autoShowAnnouncement()
    return
  }
  if (announcementOpen.value) {
    void nextTick(updateAnnouncementPopoverPosition)
    if (announcementAutoCloseTimer !== undefined)
      scheduleAnnouncementAutoClose()
  }
  else {
    announcementUnread.value = true
  }
}, { immediate: true })

watch(() => props.htmlFullscreen, (fullscreen) => {
  if (fullscreen) {
    clearAnnouncementAutoClose()
    announcementOpen.value = false
  }
  else if (!announcementAutoShown.value) {
    autoShowAnnouncement()
  }
})

watch(announcementOpen, (open) => {
  if (open)
    void nextTick(updateAnnouncementPopoverPosition)
})

watch(() => props.liveId, () => {
  lastAnnouncementKey = null
  clearAnnouncementAutoClose()
  announcementAutoShown.value = false
  announcementOpen.value = false
  announcementUnread.value = false
})

useEventListener(window, 'resize', () => {
  if (announcementOpen.value)
    void nextTick(updateAnnouncementPopoverPosition)
})

useEventListener(document, 'pointerdown', (event: PointerEvent) => {
  if (!announcementOpen.value)
    return
  const target = event.target as Node | null
  if (announcementButton.value?.contains(target) || announcementPopover.value?.contains(target))
    return
  clearAnnouncementAutoClose()
  announcementOpen.value = false
})

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || !announcementOpen.value)
    return
  event.preventDefault()
  event.stopImmediatePropagation()
  closeAnnouncement()
})

onUnmounted(() => {
  clearAnnouncementAutoClose()
})
</script>

<template>
  <!-- 公告入口：标题栏内自适应胶囊，详情由根节点下的锚定浮层展示 -->
  <button
    v-if="announcement"
    ref="announcementButton"
    type="button"
    class="fw-announcement"
    :class="{ 'is-open': announcementOpen, 'is-unread': announcementUnread }"
    :title="announcementOpen ? '收起公告' : announcement.text"
    :aria-label="announcementUnread ? '有新公告，点击查看' : announcementOpen ? '收起公告' : '查看直播公告'"
    :aria-expanded="announcementOpen"
    aria-controls="fw-announcement-popover"
    @click.stop="toggleAnnouncement"
    @dblclick.stop
  >
    <MediaIcon name="megaphone" class="fw-announcement__icon" />
    <span class="fw-announcement__label">公告</span>
    <span class="fw-announcement__snippet">{{ announcement.text }}</span>
    <span v-if="announcementUnread" class="fw-announcement__dot" aria-hidden="true" />
  </button>

  <!-- 公告浮层挂在根节点而非标题栏内：不被标题栏高度/拖拽区裁剪，定位由胶囊实时矩形计算 -->
  <Teleport v-if="rootEl" :to="rootEl">
    <Transition name="fw-notice">
      <aside
        v-if="announcement && announcementOpen && !htmlFullscreen"
        id="fw-announcement-popover"
        ref="announcementPopover"
        class="fw-notice"
        :style="announcementPopoverStyle"
        role="dialog"
        aria-modal="false"
        aria-label="直播公告"
        @dblclick.stop
      >
        <header class="fw-notice__head">
          <MediaIcon name="megaphone" class="fw-notice__icon" />
          <strong class="fw-notice__title">直播公告</strong>
          <span v-if="announcementTimeText" class="fw-notice__time">{{ announcementTimeText }}</span>
          <button
            type="button"
            class="fw-notice__close"
            title="关闭公告"
            aria-label="关闭公告"
            @click="closeAnnouncement"
          >
            <MediaIcon name="close" />
          </button>
        </header>
        <div class="fw-notice__body" aria-live="polite">
          {{ announcement.text }}
        </div>
      </aside>
    </Transition>
  </Teleport>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 公告胶囊：浅金底 + 深琥珀字，贴合浅色标题栏；窄窗只留图标，宽窗逐级展开标签与摘要。 */
.fw-announcement {
  position: relative;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: fp(24px, 28px, 1);
  min-width: fp(24px, 28px, 1);
  padding: 0 fp(5px, 7px, 1);
  border: 0;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: fp(10px, 11px, 1);
  line-height: 1;
  color: color-mix(in srgb, #f59e0b 48%, var(--ink-deep));
  background: rgba(247, 186, 42, 0.16);
  box-shadow: inset 0 0 0 1px rgba(190, 133, 15, 0.26);
  cursor: pointer;
  /* 标题栏整条是拖拽区，胶囊必须让出 */
  -webkit-app-region: no-drag;
  transition:
    background-color 0.15s ease,
    color 0.15s ease,
    box-shadow 0.15s ease,
    transform 0.1s ease;

  &:hover {
    color: color-mix(in srgb, #f59e0b 40%, var(--ink-deep));
    background: rgba(247, 186, 42, 0.25);
  }

  &:active {
    transform: scale(0.94);
  }

  &.is-open {
    color: color-mix(in srgb, #f59e0b 34%, var(--ink-deep));
    background: rgba(247, 186, 42, 0.34);
    box-shadow: inset 0 0 0 1px rgba(181, 123, 7, 0.52);
  }
}

.fw-announcement__icon {
  flex: none;
  font-size: var(--bar-icon-size);
}

.fw-announcement__label {
  display: none;
  flex: none;
  margin-left: fp(4px, 5px, 1);
  font-weight: 600;
  white-space: nowrap;
}

.fw-announcement__snippet {
  display: none;
  flex: 0 1 auto;
  min-width: 0;
  margin-left: clamp(0px, calc(100vw - 640px), #{fp(4px, 5px, 1)});
  overflow: hidden;
  font-weight: 400;
  color: color-mix(in srgb, #f59e0b 32%, var(--el-text-color-regular));
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fw-announcement.is-open .fw-announcement__snippet {
  color: color-mix(in srgb, #f59e0b 42%, var(--el-text-color-regular));
}

.fw-announcement__dot {
  position: absolute;
  top: 1px;
  right: 1px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--color-lives);
  box-shadow: 0 0 0 1.5px var(--el-bg-color);
  pointer-events: none;
}

@media (width >= 420px) {
  .fw-announcement {
    max-width: min(240px, 30vw);
    padding-inline: fp(7px, 9px, 1);
  }

  .fw-announcement__label {
    display: inline;
  }

  .fw-announcement__snippet {
    display: block;
    /* 640px 起才开始露出摘要，随窗口变宽连续展开到 180px；避免某个断点突然把标题挤短一截。 */
    max-width: clamp(0px, calc(100vw - 640px), 180px);
  }
}

/* 公告浮层：与标题栏同源的浅色纸面，不用深色蒙层压视频；位置由脚本夹取到标题栏下方。 */
.fw-notice {
  position: absolute;
  z-index: 38;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(360px, calc(100vw - 20px));
  max-height: min(48vh, 320px);
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid var(--el-border-color-lighter);
  color: var(--el-text-color-primary);
  background:
    radial-gradient(260px 90px at 0% 0%, rgba(var(--brand-rgb), 0.1), transparent 72%),
    linear-gradient(180deg, var(--el-bg-color-overlay) 0%, var(--el-bg-color) 100%);
  box-shadow:
    0 2px 6px -1px rgba(var(--shadow-rgb), 0.14),
    0 18px 40px -14px rgba(20, 18, 32, 0.46);
  -webkit-app-region: no-drag;
}

.fw-notice__head {
  flex: none;
  display: flex;
  align-items: center;
  gap: fp(5px, 7px, 1);
  padding: 11px 10px 10px 12px;
  border-bottom: 1px solid var(--el-border-color-extra-light);
}

.fw-notice__icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  font-size: 15px;
  color: color-mix(in srgb, #f59e0b 58%, var(--ink-deep));
  background: rgba(247, 186, 42, 0.2);
  box-shadow: inset 0 0 0 1px rgba(190, 133, 15, 0.12);
}

.fw-notice__title {
  flex: none;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  color: color-mix(in srgb, #f59e0b 44%, var(--ink-deep));
}

.fw-notice__time {
  min-width: 0;
  margin-left: auto;
  overflow: hidden;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fw-notice__close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  font-size: 14px;
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--brand-primary);
    background: rgba(var(--brand-rgb), 0.1);
  }
}

.fw-notice__body {
  min-height: 0;
  padding: 11px 14px 14px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgba(var(--brand-rgb), 0.24) transparent;
  font-size: fp(12px, 13px);
  line-height: 1.75;
  color: var(--el-text-color-regular);
  overflow-wrap: anywhere;
  white-space: pre-line;
  user-select: text;
  cursor: text;
}

.fw-notice-enter-active,
.fw-notice-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
}

.fw-notice-enter-from,
.fw-notice-leave-to {
  opacity: 0;
  transform: translateY(-5px);
}

@media (prefers-reduced-motion: reduce) {
  .fw-notice-enter-active,
  .fw-notice-leave-active {
    transition: none;
  }
}
</style>
