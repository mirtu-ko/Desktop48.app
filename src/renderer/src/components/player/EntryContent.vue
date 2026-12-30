<script setup lang="ts">
import type { PocketEntryBanner, PocketSenderDecorations } from '@renderer/utils/pocket-chat-message'
import { normalizeDanmakuColor } from '@renderer/utils/danmaku-decorations'
import { sourceUrl } from '@renderer/utils/tools'
import { computed, ref, watch } from 'vue'
import LevelBadge from './LevelBadge.vue'
import SenderBadges from './SenderBadges.vue'

const props = withDefaults(defineProps<{
  nick?: string
  text: string
  level?: number
  avatar?: string
  decorations?: PocketSenderDecorations
  entry?: PocketEntryBanner
  /** 单行省略模式（进场特效横幅）；false 为流式混排允许折行（弹幕区） */
  singleLine?: boolean
  /** 是否展示发送者徽章条（弹幕区跟随设置；进场特效横幅默认关闭） */
  showBadges?: boolean
  /** 榜单高亮（弹幕区无进场自定义色时高亮昵称） */
  ranked?: boolean
}>(), {
  singleLine: false,
  showBadges: false,
  ranked: false,
})

const avatarFailed = ref(false)
const frameFailed = ref(false)

watch(() => props.avatar, () => {
  avatarFailed.value = false
})
watch(() => props.decorations?.avatarFrame, () => {
  frameFailed.value = false
})

const avatarUrl = computed(() => {
  if (avatarFailed.value || !props.avatar)
    return ''
  return sourceUrl(props.avatar)
})

const frameUrl = computed(() => {
  if (frameFailed.value || !props.decorations?.avatarFrame)
    return ''
  return sourceUrl(props.decorations.avatarFrame)
})

const nameStyle = computed(() => {
  const color = props.entry?.nameColor
  return color ? { color: normalizeDanmakuColor(color, '#ffffff') } : undefined
})

const describeStyle = computed(() => {
  const color = props.entry?.describeColor
  return color ? { color: normalizeDanmakuColor(color, '#ffffff') } : undefined
})
</script>

<template>
  <span class="entry-content" :class="{ 'is-single-line': singleLine }">
    <LevelBadge v-if="level" :level="level" class="entry-content__level" />
    <SenderBadges v-if="showBadges && decorations" :decorations="decorations" class="entry-content__badges" />
    <span v-if="avatarUrl" class="entry-content__avatar">
      <img
        class="entry-content__avatar-img"
        :src="avatarUrl"
        alt=""
        draggable="false"
        referrerpolicy="no-referrer"
        @error="avatarFailed = true"
      >
      <img
        v-if="frameUrl"
        class="entry-content__avatar-frame"
        :src="frameUrl"
        alt=""
        draggable="false"
        referrerpolicy="no-referrer"
        @error="frameFailed = true"
      >
    </span>
    <span
      v-if="nick"
      class="entry-content__nick"
      :class="{ 'is-ranked': ranked && !nameStyle }"
      :style="nameStyle"
    >{{ nick }}</span>
    <span class="entry-content__desc" :style="describeStyle">{{ text }}</span>
  </span>
</template>

<style scoped lang="scss">
.entry-content {
  display: inline;
  line-height: inherit;
}

.entry-content__level,
.entry-content__badges {
  margin-right: 0.35em;
  vertical-align: middle;
  transform: translateY(-0.06em);
}

.entry-content__avatar {
  position: relative;
  display: inline-block;
  flex: none;
  width: 1.25em;
  height: 1.25em;
  margin-right: 0.35em;
  vertical-align: middle;
  transform: translateY(-0.06em);
}

.entry-content__avatar-img {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}

.entry-content__avatar-frame {
  position: absolute;
  inset: -16%;
  width: 132%;
  height: 132%;
  object-fit: contain;
  pointer-events: none;
}

.entry-content__nick {
  margin-right: 0.35em;
  font-weight: 700;

  &.is-ranked {
    color: #ffd479;
  }
}

.entry-content__desc {
  opacity: 0.94;
}

.entry-content.is-single-line {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;

  .entry-content__level,
  .entry-content__badges,
  .entry-content__avatar,
  .entry-content__nick {
    margin-right: 0;
    vertical-align: middle;
    transform: none;
  }

  .entry-content__avatar {
    display: block;
    width: 1.45em;
    height: 1.45em;
  }

  .entry-content__nick {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .entry-content__desc {
    flex: none;
  }
}
</style>
