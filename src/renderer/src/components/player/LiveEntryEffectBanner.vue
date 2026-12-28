<script setup lang="ts">
import type { PocketEntryEffectEvent } from '@renderer/composables/use-live-danmaku'
import type { PagViewHandle } from '@renderer/utils/pag-player'
import { debugLog } from '@renderer/utils/debug'
import { createPagView, ensurePagModule } from '@renderer/utils/pag-player'
import { sourceUrl } from '@renderer/utils/tools'
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'
import EntryContent from './EntryContent.vue'

const props = withDefaults(defineProps<{
  /** 允许播放（关闭弹幕 / 下播 / 加载中为 false） */
  enabled?: boolean
  /** 紧凑小窗模式：收窄横幅尺寸 */
  compact?: boolean
}>(), { enabled: true, compact: false })

const MAX_QUEUE = 6
const DEFAULT_DURATION_MS = 3200
const MIN_DURATION_MS = 2600
const MAX_DURATION_MS = 4500

const canvasRef = ref<HTMLCanvasElement | null>(null)
const activeEvent = ref<PocketEntryEffectEvent | null>(null)
const playing = ref(false)
const hasPag = ref(false)
const pagCanvasWidth = ref<number | null>(null)

const queue: PocketEntryEffectEvent[] = []
let running = false
let disposed = false
let generation = 0
let currentHandle: PagViewHandle | null = null
let activeTimer: ReturnType<typeof setTimeout> | null = null
let finishCurrent: (() => void) | null = null

const pagBannerStyle = computed(() => {
  if (!hasPag.value || !pagCanvasWidth.value)
    return undefined
  return { width: `${pagCanvasWidth.value}px` }
})

function stopCurrent(): void {
  if (activeTimer) {
    clearTimeout(activeTimer)
    activeTimer = null
  }
  const handle = currentHandle
  currentHandle = null
  playing.value = false
  hasPag.value = false
  pagCanvasWidth.value = null
  activeEvent.value = null
  if (handle) {
    try {
      handle.destroy()
    }
    catch (error) {
      debugLog('live', '进场特效横幅停止失败', error)
    }
  }
}

async function requestEntryPag(event: PocketEntryEffectEvent): Promise<Uint8Array | null> {
  const api = typeof window !== 'undefined' ? window.mainAPI : undefined
  if (!api?.pocketEntryEffect)
    return null
  const candidates = [event.entry.iosUrl, event.entry.androidUrl]
    .map(raw => (raw ? sourceUrl(raw) : ''))
    .filter((url, idx, arr) => Boolean(url) && arr.indexOf(url) === idx)
  for (const url of candidates) {
    try {
      const bytes = await api.pocketEntryEffect(url)
      if (bytes && bytes.byteLength)
        return bytes
    }
    catch (error) {
      debugLog('live', '进场特效包加载失败', error)
    }
  }
  return null
}

async function pump(): Promise<void> {
  if (running || disposed)
    return
  running = true
  try {
    while (queue.length > 0) {
      if (disposed)
        break
      const gen = generation
      const event = queue.shift()!
      if (disposed || gen !== generation)
        break

      const pagBytes = await requestEntryPag(event)
      if (disposed || gen !== generation)
        continue

      hasPag.value = false
      pagCanvasWidth.value = null
      activeEvent.value = event
      await nextTick()
      if (disposed || gen !== generation) {
        activeEvent.value = null
        continue
      }

      let handle: PagViewHandle | null = null
      let renderedWidth: number | null = null
      const canvas = canvasRef.value
      if (pagBytes && pagBytes.byteLength && canvas) {
        try {
          handle = await createPagView(pagBytes, canvas)
          if (handle) {
            const parsedWidth = Number.parseFloat(canvas.style.width)
            renderedWidth = Number.isFinite(parsedWidth) && parsedWidth > 0 ? parsedWidth : null
            handle.view.setRepeatCount(0)
            await handle.view.play()
          }
        }
        catch (error) {
          debugLog('live', '进场特效 PAG 播放失败，回落渐变横幅', error)
          renderedWidth = null
          if (handle) {
            try {
              handle.destroy()
            }
            catch {}
            handle = null
          }
        }
      }
      if (disposed || gen !== generation) {
        if (handle) {
          try {
            handle.destroy()
          }
          catch {}
        }
        activeEvent.value = null
        continue
      }

      currentHandle = handle
      pagCanvasWidth.value = renderedWidth
      hasPag.value = Boolean(handle)
      playing.value = true
      const durationMs = handle && handle.durationMs > 0
        ? Math.min(MAX_DURATION_MS, Math.max(MIN_DURATION_MS, handle.durationMs))
        : DEFAULT_DURATION_MS
      await new Promise<void>((resolve) => {
        finishCurrent = resolve
        if (activeTimer)
          clearTimeout(activeTimer)
        activeTimer = setTimeout(() => {
          activeTimer = null
          finishCurrent?.()
        }, durationMs)
      })
      finishCurrent = null
      stopCurrent()
    }
  }
  finally {
    running = false
  }
}

function clear(): void {
  generation++
  queue.length = 0
  finishCurrent?.()
}

function enqueue(event: PocketEntryEffectEvent): void {
  if (disposed || !props.enabled)
    return
  if (!event.entry.iosUrl && !event.entry.androidUrl)
    return
  void ensurePagModule().catch((error) => {
    debugLog('live', '进场特效 PAG SDK 初始化失败', error)
  })
  if (queue.length >= MAX_QUEUE)
    queue.shift()
  queue.push(event)
  void pump()
}

watch(() => props.enabled, (enabled) => {
  if (!enabled)
    clear()
})

onScopeDispose(() => {
  disposed = true
  clear()
})

defineExpose({ enqueue, clear })
</script>

<template>
  <div
    class="entry-effect"
    :class="{ 'is-playing': playing && activeEvent, 'is-compact': compact, 'has-pag': hasPag }"
    aria-hidden="true"
  >
    <div class="entry-effect__banner" :style="pagBannerStyle">
      <div class="entry-effect__bg">
        <canvas ref="canvasRef" class="entry-effect__canvas" :class="{ 'is-hidden': !hasPag }" />
      </div>
      <EntryContent
        v-if="activeEvent"
        class="entry-effect__content"
        :nick="activeEvent.nick"
        :text="activeEvent.text"
        :level="activeEvent.level"
        :avatar="activeEvent.avatar"
        :decorations="activeEvent.decorations"
        :entry="activeEvent.entry"
        single-line
      />
    </div>
  </div>
</template>

<style scoped lang="scss">
/* 进场特效横幅（z-index 12：高于弹幕流 10，低于全屏礼物特效 15 与 MiniControls 20；从窗口右上角 1/4 高度处飞入） */
.entry-effect {
  position: absolute;
  top: 25%;
  right: var(--fp-inset, 16px);
  z-index: 12;
  max-width: min(480px, calc(100% - 2 * var(--fp-inset, 16px)));
  pointer-events: none;
  visibility: hidden;
  opacity: 0;
  transform: translateX(calc(100% + var(--fp-inset, 16px)));
  transition:
    opacity 0.24s ease,
    transform 0.36s cubic-bezier(0.22, 1, 0.36, 1),
    visibility 0.24s ease;
}

.entry-effect.is-playing {
  visibility: visible;
  opacity: 1;
  transform: translateX(0);
}

.entry-effect.is-compact {
  max-width: calc(100% - 2 * var(--fp-inset, 10px));
}

.entry-effect__banner {
  position: relative;
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  min-height: 38px;
  max-width: 100%;
  padding: 5px 14px 5px 12px;
  border-radius: 19px;
  overflow: hidden;
  background: linear-gradient(90deg, rgba(32, 26, 48, 0.72), rgba(32, 26, 48, 0.36));
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
}

.entry-effect.has-pag .entry-effect__banner {
  border-radius: 0;
  overflow: visible;
  background: transparent;
  box-shadow: none;
}

.entry-effect.is-compact .entry-effect__banner {
  min-height: 32px;
  padding: 4px 10px 4px 10px;
}

/* 高度跟随横幅自身，宽度收紧到贴合常规入场文案，避免右侧大片留空 */
.entry-effect__bg {
  position: absolute;
  top: 0;
  left: 0;
  width: 280px;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  overflow: hidden;
  pointer-events: none;
}

.entry-effect.is-compact .entry-effect__bg {
  width: 220px;
}

.entry-effect.has-pag .entry-effect__bg {
  overflow: visible;
}

.entry-effect__canvas {
  display: block;
  flex: none;
  max-width: 100%;
  max-height: 100%;
}

.entry-effect__canvas.is-hidden {
  opacity: 0;
}

.entry-effect__content {
  position: relative;
  z-index: 1;
  font-size: 13px;
  line-height: 1.25;
  color: #fff;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.65);
}

.entry-effect.is-compact .entry-effect__content {
  font-size: 11.5px;
  gap: 4px;
}
</style>
