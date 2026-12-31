<script setup lang="ts">
import MiniControls from '@renderer/components/player/MiniControls.vue'
import PlayerLoading from '@renderer/components/player/PlayerLoading.vue'
import { useMediaShortcuts } from '@renderer/composables/use-media-shortcuts'
import { usePlaybackEngine } from '@renderer/composables/use-playback-engine'
import { usePlayerControlsVisibility } from '@renderer/composables/use-player-controls-visibility'
import { useSleepBlocker } from '@renderer/composables/use-sleep-blocker'
import { useVideoRotation } from '@renderer/composables/use-video-rotation'
import { debugLog } from '@renderer/utils/debug'
import { flushPlayDuration, markPlayDurationStarted } from '@renderer/utils/play-duration'
import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

/**
 * 官方视频播放器：详情接口已给出直链 MP4，不需要 FFmpeg 转流，也没有直播弹幕。
 * 复用回放的 HLS/原生引擎、旋转/全屏/音量、快捷键与迷你控制条，保持独立播放窗的操作一致。
 */
const props = withDefaults(defineProps<{
  url: string
  title?: string
  coverUrl?: string
  compact?: boolean
}>(), {
  title: '',
  coverUrl: '',
  compact: false,
})

const emit = defineEmits<{
  aspect: [aspect: number]
  playing: [playing: boolean]
  source: [url: string]
}>()

const sourcePath = ref('')
const nativeVideo = ref<HTMLVideoElement | null>(null)
const videoBoxRef = ref<HTMLElement | null>(null)
/** 与回放共用旋转/全屏 composable：官方视频无电台模式，恒为视频 */
const isRadio = ref(false)

let mounted = false
/** 复制地址入口需要当前 MP4 地址；挂载后地址变更同步切源，便于同窗连播 */
watch(() => props.url, (url) => {
  emit('source', url)
  if (mounted && sourcePath.value !== url)
    sourcePath.value = url
}, { immediate: true })

const {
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
  videoWrapperStyle,
  videoStyle,
  onBoxDblClick,
  rotateLeft,
  rotateRight,
  resetRotation,
  shortcutHint,
  showShortcutHint,
} = useVideoRotation({
  videoBoxRef,
  getMedia: () => nativeVideo.value,
  getVideo: () => nativeVideo.value,
  isRadio,
  onAspect: aspect => emit('aspect', aspect),
})

// 播放状态上报父级：独立播放窗据此决定置顶（仅变化时上报，首次打开保持建窗策略）
watch(playing, value => emit('playing', value))

// 录播倍速：与回放共用偏好键，切到官方视频不用重新选
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2]
const PLAYBACK_RATE_STORAGE_KEY = 'desktop48:playback:rate'
function loadSavedPlaybackRate(): number {
  const raw = Number(readStoredRaw(PLAYBACK_RATE_STORAGE_KEY))
  return PLAYBACK_RATES.includes(raw) ? raw : 1
}
const playbackRate = ref(loadSavedPlaybackRate())
function applyPlaybackRate(target?: HTMLMediaElement | null) {
  const element = target ?? nativeVideo.value
  if (element)
    element.playbackRate = playbackRate.value
}
function onRateChange(rate: number) {
  if (!PLAYBACK_RATES.includes(rate))
    return
  playbackRate.value = rate
  applyPlaybackRate()
  showShortcutHint(`倍速 ${rate}x`)
  writeStoredRaw(PLAYBACK_RATE_STORAGE_KEY, String(rate))
}

const { acquire: acquireSleepBlocker, release: releaseSleepBlocker } = useSleepBlocker()

let playbackTracked = false
const {
  loading: mediaLoading,
  buffering: mediaBuffering,
  error: playbackError,
  mediaDuration,
  retryPlayback,
  destroy: destroyPlayer,
} = usePlaybackEngine({
  sourcePath,
  getMediaElement: () => nativeVideo.value,
  getManagedElements: () => [nativeVideo.value],
  onTimeUpdate: () => {},
  onSeeking: () => {},
  onMetadataLoaded: (media) => {
    if (!playbackTracked) {
      playbackTracked = true
      markPlayDurationStarted()
    }
    applySavedVolume(media)
    applyPlaybackRate(media)
    debugLog('video', `官方视频元数据就绪: ${props.title}`)
    updateVideoDimensions()
  },
  onPlaying: () => void acquireSleepBlocker(),
  onIdle: releaseSleepBlocker,
})

const isLoading = computed(() => mediaLoading.value)
const timeSource = () => nativeVideo.value?.currentTime ?? 0

function onProgressSeek(value: number) {
  const mediaElement = nativeVideo.value
  if (!mediaElement)
    return
  mediaElement.currentTime = value
}

function seekBy(deltaSeconds: number) {
  const mediaElement = nativeVideo.value
  if (!mediaElement)
    return
  const max = mediaDuration.value > 0 ? mediaDuration.value : Number.POSITIVE_INFINITY
  const next = Math.min(max, Math.max(0, mediaElement.currentTime + deltaSeconds))
  mediaElement.currentTime = next
  showShortcutHint(deltaSeconds > 0 ? `快进 ${deltaSeconds}s` : `快退 ${Math.abs(deltaSeconds)}s`)
}

const {
  controlsVisible,
  cursorHidden,
  reveal: revealControls,
  onControlEnter,
  onControlLeave,
  onContainerLeave,
} = usePlayerControlsVisibility({
  isFullscreen,
  keepVisible: () => !playing.value || isLoading.value,
})

useMediaShortcuts({
  getMedia: () => nativeVideo.value,
  actions: {
    togglePlay,
    toggleMute,
    toggleFullscreen,
    rotateLeft,
    rotateRight,
    resetRotation,
    seekBackward: () => seekBy(-5),
    seekForward: () => seekBy(5),
    volumeUp: () => adjustVolume(VOLUME_STEP),
    volumeDown: () => adjustVolume(-VOLUME_STEP),
  },
})

onMounted(() => {
  mounted = true
  debugLog('video', `官方视频会话开始: ${props.title}`)
  // 引擎的 watch 不是 immediate：挂载后写入地址才会触发 attach
  sourcePath.value = props.url
})

onUnmounted(() => {
  flushPlayDuration()
  destroyPlayer()
  releaseSleepBlocker()
})
</script>

<template>
  <div class="official-video-player">
    <div class="official-video-content">
      <div class="video-box">
        <div
          ref="videoBoxRef"
          class="video-box-inner"
          :class="{ 'is-cursor-hidden': cursorHidden }"
          @pointermove="revealControls"
          @pointerleave="onContainerLeave"
          @pointerdown="revealControls"
          @dblclick="onBoxDblClick"
        >
          <div class="video-wrapper" :style="videoWrapperStyle">
            <video
              ref="nativeVideo"
              class="video-player"
              :style="videoStyle"
              :poster="coverUrl || undefined"
              @play="playing = true"
              @pause="playing = false"
              @volumechange="onVolumeChange"
            />
          </div>

          <PlayerLoading
            v-if="isLoading && !playbackError"
            :background="coverUrl"
            label="正在加载视频"
            hint="连接视频源中，请稍候"
          />
          <div v-else-if="mediaBuffering && !playbackError" class="video-mask buffering">
            <span>缓冲中…</span>
          </div>

          <div v-if="playbackError" class="video-error" :class="{ 'is-compact': compact }" role="alert">
            <div class="video-error__title">
              视频加载失败
            </div>
            <div v-if="title" class="video-error__name" :title="title">
              {{ title }}
            </div>
            <div class="video-error__hint">
              {{ playbackError }}
            </div>
            <div class="video-error__actions">
              <button type="button" class="video-error__btn" @click="retryPlayback">
                重试
              </button>
            </div>
          </div>

          <MiniControls
            v-if="!isLoading && !playbackError && sourcePath"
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
          />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.official-video-player {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.official-video-content {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.video-box {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: var(--stage-bg);
}

.video-box-inner {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}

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

.video-error {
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

.video-error__title {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 1px;
}

.video-error__name {
  max-width: 100%;
  overflow: hidden;
  font-size: 14px;
  white-space: nowrap;
  text-overflow: ellipsis;
  opacity: 0.85;
}

.video-error__hint {
  max-width: 320px;
  font-size: var(--fp-font);
  line-height: 1.6;
  opacity: 0.58;
}

.video-error__actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-top: 4px;
}

.video-error__btn {
  padding: 6px 20px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: var(--fp-font);
  color: #fff;
  background: linear-gradient(135deg, var(--brand-primary-light), var(--brand-primary));
  cursor: pointer;
  transition: filter 0.15s ease;

  &:hover {
    filter: brightness(1.12);
  }
}

.video-error.is-compact {
  gap: 6px;
  padding: 12px;
}

.video-error.is-compact .video-error__title {
  font-size: 15px;
}
</style>
