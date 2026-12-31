<script setup lang="ts">
import type { FilterBarConfig, FilterBarOption } from './FilterBar.vue'
import Tools from '@renderer/utils/tools'
import { computed } from 'vue'

/** FilterBar 浮层内容面板：标题头 + 计数 + 快捷重置 + 多列选项网格 */
const props = defineProps<{
  config: FilterBarConfig
  /** dot：一级带色点选项；track：二级分段风格选项 */
  tone: 'dot' | 'track'
}>()

const emit = defineEmits<{
  select: [key: string]
}>()

const isActive = computed(() => props.config.value !== props.config.allKey)

function accentStyle(option: FilterBarOption) {
  return {
    '--scope-accent': option.color || props.config.defaultAccent || 'var(--brand-primary)',
    '--scope-ink': Tools.readableInk(option.color),
  }
}
</script>

<template>
  <div class="popper-panel">
    <div class="popper-panel__head">
      <span class="popper-panel__title">{{ config.label }}</span>
      <span class="popper-panel__count">共 {{ config.options.length }} 项</span>
      <button
        v-if="isActive"
        type="button"
        class="popper-panel__reset"
        @click="emit('select', config.allKey)"
      >
        重置
      </button>
    </div>

    <div
      class="popper-panel__grid"
      :style="{ '--filter-cols': config.popoverCols || 3 }"
    >
      <button
        v-for="option in config.options"
        :key="option.key"
        type="button"
        class="popper-panel__item"
        :class="[`popper-panel__item--${tone}`, { 'is-active': config.value === option.key }]"
        :style="tone === 'dot' ? accentStyle(option) : undefined"
        :title="option.title || option.label"
        @click="emit('select', option.key)"
      >
        <span v-if="tone === 'dot'" class="popper-panel__dot" />
        <span class="popper-panel__label ellipsis">{{ option.label }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
.popper-panel__head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  font-size: 12px;
}

.popper-panel__title {
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.popper-panel__count {
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

.popper-panel__reset {
  margin-left: auto;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--brand-primary);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

.popper-panel__grid {
  display: grid;
  grid-template-columns: repeat(var(--filter-cols, 3), minmax(0, 1fr));
  gap: 6px;
  max-height: 272px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.popper-panel__item {
  --scope-accent: var(--brand-primary);
  --scope-ink: #fff;

  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-sm);
  background: var(--el-fill-color-blank);
  color: var(--el-text-color-regular);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  transition:
    color 0.16s ease,
    background-color 0.16s ease,
    border-color 0.16s ease;

  &:hover {
    border-color: color-mix(in srgb, var(--brand-primary) 42%, transparent);
    color: var(--brand-ink);
    background: var(--el-fill-color-light);
  }

  &:focus-visible {
    outline: 2px solid var(--brand-primary);
    outline-offset: 1px;
  }
}

.popper-panel__item--dot {
  justify-content: flex-start;

  &:hover {
    border-color: color-mix(in srgb, var(--scope-accent) 45%, transparent);
    color: color-mix(in srgb, var(--scope-accent) 55%, var(--ink-deep));
    background: color-mix(in srgb, var(--scope-accent) 12%, var(--el-bg-color));
  }

  &.is-active {
    border-color: var(--scope-accent);
    color: var(--scope-ink);
    font-weight: 600;
    background: var(--scope-accent);
  }
}

.popper-panel__item--track.is-active {
  border-color: transparent;
  color: #fff;
  font-weight: 600;
  background: var(--gradient-brand);
}

.popper-panel__dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--scope-accent);
}

.popper-panel__item--dot.is-active .popper-panel__dot {
  background: currentColor;
}

.popper-panel__label {
  min-width: 0;
}

@media (prefers-reduced-motion: reduce) {
  .popper-panel__item {
    transition: none;
  }
}
</style>
