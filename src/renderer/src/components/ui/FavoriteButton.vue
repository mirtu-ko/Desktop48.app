<script setup lang="ts">
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { computed } from 'vue'

/**
 * 曲目收藏星标：详情卡曲目行 / 搜索结果行 / 收藏面板行 / 面板「正在播放」行共用。
 *
 * 三个统一约束：
 * - 一律 `@click.stop`：星标永远嵌在可点击的行里，点星不能顺带触发播放；
 * - `aria-pressed` 表达两态，不靠颜色单独承载语义；
 * - 已收藏用专辑色 `--color-albums`（品红），与「正在播放」的品牌紫区分开。
 */
const props = withDefaults(defineProps<{
  active: boolean
  /** sm = 20px 热区 / 13px 图标（播放条、面板）；md = 24px 热区 / 15px 图标（列表行） */
  size?: 'sm' | 'md'
}>(), {
  size: 'md',
})

const emit = defineEmits<{ toggle: [] }>()

const iconSize = computed(() => (props.size === 'sm' ? 13 : 15))
</script>

<template>
  <button
    type="button"
    class="fav-btn"
    :class="[`fav-btn--${size}`, { 'is-active': active }]"
    :title="active ? '取消收藏' : '收藏'"
    :aria-label="active ? '取消收藏' : '收藏'"
    :aria-pressed="active"
    @click.stop="emit('toggle')"
  >
    <MediaIcon :name="active ? 'starFilled' : 'star'" :size="iconSize" />
  </button>
</template>

<style scoped lang="scss">
.fav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease,
    opacity 0.15s ease,
    transform 0.12s ease;

  &:hover {
    background: color-mix(in srgb, var(--color-albums) 12%, transparent);
    color: var(--color-albums);
  }

  &:active {
    transform: scale(0.88);
  }

  &.is-active {
    color: var(--color-albums);

    &:hover {
      background: color-mix(in srgb, var(--color-albums) 16%, transparent);
    }
  }
}

.fav-btn--md {
  width: 24px;
  height: 24px;
}

.fav-btn--sm {
  width: 20px;
  height: 20px;
}

@media (prefers-reduced-motion: reduce) {
  .fav-btn:active {
    transform: none;
  }
}
</style>
