<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  level: number
}>()

/** 等级徽章分档样式：实体渐变底替代「Lv」文字前缀，确保在深色与浅色皮肤上都清晰 */
const tierClass = computed(() => {
  if (props.level >= 20)
    return 'is-tier-gold'
  if (props.level >= 10)
    return 'is-tier-purple'
  return 'is-tier-blue'
})
</script>

<template>
  <span
    class="danmaku-level"
    :class="tierClass"
    :title="`Lv${level}`"
    :aria-label="`Lv${level}`"
  >
    <svg class="danmaku-level__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 0.8L7.6 4.4L11.2 6L7.6 7.6L6 11.2L4.4 7.6L0.8 6L4.4 4.4Z" fill="currentColor" />
    </svg>
    <span>{{ level }}</span>
  </span>
</template>

<style scoped lang="scss">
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
</style>
