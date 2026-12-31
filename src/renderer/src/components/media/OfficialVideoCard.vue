<script setup lang="ts">
import type { OfficialVideo } from '@renderer/services/api-types'
import CoverImage from '@renderer/components/ui/CoverImage.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import {
  formatPlayCount,
  formatVideoDate,
  officialVideoGroupColor,
  officialVideoGroupLabel,
  officialVideoSubtitle,
  officialVideoTypeLabel,
} from '@renderer/utils/official-video'
import Tools from '@renderer/utils/tools'
import { computed } from 'vue'

const props = withDefaults(defineProps<{
  video: OfficialVideo
  /** 该卡正在拉取详情 / 等待开窗：盖一层「正在打开」并拒绝重复点击 */
  opening?: boolean
}>(), {
  opening: false,
})

const emit = defineEmits<{ open: [] }>()

function open() {
  if (props.opening)
    return
  emit('open')
}

const cover = computed(() => Tools.sourceUrl(props.video.thumbPath || ''))
const typeLabel = computed(() => officialVideoTypeLabel(props.video))
const groupLabel = computed(() => officialVideoGroupLabel(props.video.groupId))
const groupBadgeStyle = computed(() => {
  const color = officialVideoGroupColor(props.video.groupId)
  return { '--group-color': color || 'var(--color-neutral)' }
})
const date = computed(() => formatVideoDate(props.video.ctime))
const subtitle = computed(() => officialVideoSubtitle(props.video))
</script>

<template>
  <article
    class="media-card video-card lift-card clickable"
    :class="{ 'is-opening': opening }"
    role="button"
    tabindex="0"
    :aria-label="`播放 ${video.title}`"
    :aria-busy="opening || undefined"
    @click="open"
    @keydown.enter="open"
    @keydown.space.prevent="open"
  >
    <div class="media-card__image">
      <CoverImage
        class="media-card__cover"
        :src="cover"
        :alt="video.title"
        loading="lazy"
      >
        <div class="media-card__fallback">
          <MediaIcon name="videoCamera" :size="26" />
        </div>
      </CoverImage>

      <span v-if="typeLabel" class="media-card__type">
        <span class="ellipsis">{{ typeLabel }}</span>
      </span>
      <span
        v-if="groupLabel"
        class="media-card__group"
        :style="groupBadgeStyle"
      >
        <span class="ellipsis">{{ groupLabel }}</span>
      </span>

      <span
        v-if="Number(video.play) > 0"
        class="media-card__badge-bl"
        :title="`播放 ${video.play} 次`"
      >
        <MediaIcon name="playFilled" :size="11" />
        {{ formatPlayCount(video.play) }}
      </span>

      <span v-if="date" class="media-card__time">{{ date }}</span>
    </div>

    <div class="media-card__info">
      <h3 class="media-card__title" :title="video.title">
        {{ video.title }}
      </h3>
      <p
        v-if="subtitle"
        class="video-sub ellipsis"
        :title="subtitle"
      >
        {{ subtitle }}
      </p>
    </div>

    <div v-if="opening" class="video-opening" aria-hidden="true">
      正在打开…
    </div>
  </article>
</template>

<style scoped lang="scss">
@use './media-shared' as *;

@include media-video-card-base;

.video-sub {
  margin: 4px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.video-opening {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: #fff;
  font-size: 12px;
  background: rgba(18, 16, 28, 0.62);
  cursor: progress;
  /* 详情接口通常百毫秒内返回：延迟 220ms 再淡入，正常网速下不会闪一下黑罩，慢网才显加载提示 */
  animation: video-opening-in 0.16s ease 0.22s both;

  &::before {
    content: '';
    width: 14px;
    height: 14px;
    border: 2px solid rgba(255, 255, 255, 0.28);
    border-top-color: #fff;
    border-radius: 50%;
    animation: spin 1s linear infinite;
  }
}

@keyframes video-opening-in {
  from {
    opacity: 0;
  }

  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .video-opening {
    animation-duration: 0.01ms;

    &::before {
      animation: none;
    }
  }
}
</style>
