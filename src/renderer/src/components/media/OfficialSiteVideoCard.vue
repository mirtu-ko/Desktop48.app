<script setup lang="ts">
import type { OfficialSiteVideo } from '@renderer/utils/official-site-video'
import CoverImage from '@renderer/components/ui/CoverImage.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import {
  formatOfficialSiteVideoDate,
  officialSiteVideoCategoryLabel,
  officialSiteVideoGroupColor,
  officialSiteVideoGroupLabel,
  officialSiteVideoPlatform,
} from '@renderer/utils/official-site-video'
import { computed } from 'vue'

const props = defineProps<{
  video: OfficialSiteVideo
}>()

const emit = defineEmits<{ open: [] }>()

const groupLabel = computed(() => officialSiteVideoGroupLabel(props.video.groupKey))
const groupBadgeStyle = computed(() => {
  const color = officialSiteVideoGroupColor(props.video.groupKey)
  return { '--group-color': color || 'var(--color-neutral)' }
})
const categoryClass = computed(() =>
  props.video.categoryKey === 'mv'
    ? 'is-mv'
    : props.video.categoryKey === 'more' ? 'is-more' : '',
)
const categoryLabel = computed(() =>
  officialSiteVideoCategoryLabel(props.video.categoryKey, props.video.catname),
)
const date = computed(() => formatOfficialSiteVideoDate(props.video.addTime))
const platform = computed(() => officialSiteVideoPlatform(props.video.href))

function open() {
  emit('open')
}
</script>

<template>
  <article
    class="media-card site-video-card lift-card clickable"
    role="button"
    tabindex="0"
    :aria-label="`在浏览器打开：${video.title}`"
    :title="`在浏览器打开 ${video.title}`"
    @click="open"
    @keydown.enter="open"
    @keydown.space.prevent="open"
  >
    <div class="media-card__image">
      <CoverImage
        class="media-card__cover"
        :src="video.image"
        :alt="video.title"
        loading="lazy"
      >
        <div class="media-card__fallback">
          <MediaIcon name="videoCamera" :size="26" />
        </div>
      </CoverImage>

      <span
        v-if="categoryLabel"
        class="media-card__type site-video-type"
        :class="categoryClass"
      >
        <span class="ellipsis">{{ categoryLabel }}</span>
      </span>
      <span
        v-if="groupLabel"
        class="media-card__group"
        :style="groupBadgeStyle"
      >
        <span class="ellipsis">{{ groupLabel }}</span>
      </span>

      <span class="media-card__badge-bl site-video-platform">
        <MediaIcon name="link" :size="11" />
        {{ platform }}
      </span>

      <span v-if="date" class="media-card__time">{{ date }}</span>
    </div>

    <div class="media-card__info">
      <h3 class="media-card__title" :title="video.title">
        {{ video.title }}
      </h3>
    </div>
  </article>
</template>

<style scoped lang="scss">
@use './media-shared' as *;

@include media-video-card-base;

.site-video-type {
  --media-type-color: var(--color-shows);

  &.is-mv {
    --media-type-color: var(--color-albums);
  }

  &.is-more {
    --media-type-color: var(--color-rooms);
  }
}

/* 外链平台是次要信息：默认收起，悬停 / 键盘聚焦卡片时滑入 */
.site-video-platform {
  opacity: 0;
  transform: translateY(2px);
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
  pointer-events: none;
}

.site-video-card:hover .site-video-platform,
.site-video-card:focus-visible .site-video-platform {
  opacity: 1;
  transform: translateY(0);
}

@media (prefers-reduced-motion: reduce) {
  .site-video-platform {
    transition: none;
  }
}
</style>
