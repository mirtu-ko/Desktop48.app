<script lang="ts">
</script>

<script setup lang="ts">
import { ArrowDown, Close } from '@element-plus/icons-vue'
import Tools from '@renderer/utils/tools'
import { computed, ref } from 'vue'

export interface MediaFilterOption {
  key: string
  label: string
  color?: string
  title?: string
}

export interface MediaFilterConfig {
  label: string
  allKey: string
  value: string
  options: readonly MediaFilterOption[]
  variant: 'dot' | 'track'
  /** 宽屏平铺时最多展示的选项数（超出收纳到「更多」浮层）；不传则全部平铺 */
  maxInline?: number
  /** 浮层网格列数，默认 3 */
  popoverCols?: number
}

/**
 * 影音子页统一两级筛选条（平铺 + 浮层混合，单行不折行）：
 * - 宽屏：高频选项直接平铺，超出 maxInline 的选项收进「更多 ▾」多列浮层网格；
 * - 中屏（<= 960px）：二级筛选自动折叠为下拉胶囊触发器；
 * - 窄屏（<= 680px）：一级与二级均折叠为下拉胶囊触发器，彻底避免多行折行。
 */

const props = defineProps<{
  primary: MediaFilterConfig
  secondary?: MediaFilterConfig
}>()

const emit = defineEmits<{
  selectPrimary: [key: string]
  selectSecondary: [key: string]
  reset: []
}>()

const primaryMoreOpen = ref(false)
const primaryCompactOpen = ref(false)
const secondaryMoreOpen = ref(false)
const secondaryCompactOpen = ref(false)

function visibleOptions(cfg: MediaFilterConfig): readonly MediaFilterOption[] {
  if (!cfg.maxInline || cfg.options.length <= cfg.maxInline)
    return cfg.options
  return cfg.options.slice(0, cfg.maxInline)
}

function hasOverflow(cfg: MediaFilterConfig): boolean {
  return Boolean(cfg.maxInline && cfg.options.length > cfg.maxInline)
}

function selectedOption(cfg: MediaFilterConfig): MediaFilterOption | undefined {
  return cfg.options.find(opt => opt.key === cfg.value)
}

function isActive(cfg: MediaFilterConfig): boolean {
  return cfg.value !== cfg.allKey
}

function isOverflowSelected(cfg: MediaFilterConfig): boolean {
  if (!hasOverflow(cfg) || !isActive(cfg))
    return false
  return !visibleOptions(cfg).some(opt => opt.key === cfg.value)
}

function accentStyle(option?: MediaFilterOption) {
  return {
    '--scope-accent': option?.color || 'var(--color-albums)',
    '--scope-ink': Tools.readableInk(option?.color),
  }
}

function popoverWidth(cols?: number): number {
  if (cols === 2)
    return 224
  if (cols === 4)
    return 308
  return 352
}

const primaryVisible = computed(() => visibleOptions(props.primary))
const primaryOverflow = computed(() => hasOverflow(props.primary))
const primarySelected = computed(() => selectedOption(props.primary))
const primaryActive = computed(() => isActive(props.primary))
const primaryOverflowActive = computed(() => isOverflowSelected(props.primary))

const secondaryVisible = computed(() => (props.secondary ? visibleOptions(props.secondary) : []))
const secondaryOverflow = computed(() => (props.secondary ? hasOverflow(props.secondary) : false))
const secondarySelected = computed(() => (props.secondary ? selectedOption(props.secondary) : undefined))
const secondaryActive = computed(() => (props.secondary ? isActive(props.secondary) : false))
const secondaryOverflowActive = computed(() => (props.secondary ? isOverflowSelected(props.secondary) : false))

const hasAnyActive = computed(() => primaryActive.value || secondaryActive.value)

function pickPrimary(key: string) {
  primaryMoreOpen.value = false
  primaryCompactOpen.value = false
  emit('selectPrimary', key)
}

function pickSecondary(key: string) {
  secondaryMoreOpen.value = false
  secondaryCompactOpen.value = false
  emit('selectSecondary', key)
}

function handleReset() {
  primaryMoreOpen.value = false
  primaryCompactOpen.value = false
  secondaryMoreOpen.value = false
  secondaryCompactOpen.value = false
  emit('reset')
}
</script>

<template>
  <div class="media-filter-bar">
    <div class="media-filter-bar__row">
      <!-- 一级筛选：宽屏平铺（可选「更多」浮层）+ 窄屏折叠为下拉胶囊 -->
      <div class="filter-group filter-group--primary">
        <div
          class="filter-inline"
          :class="`filter-inline--${primary.variant}`"
          role="group"
          :aria-label="`按${primary.label}筛选`"
        >
          <template v-if="primary.variant === 'dot'">
            <button
              v-for="option in primaryVisible"
              :key="option.key"
              class="dot-pill"
              :class="{ 'is-active': primary.value === option.key }"
              :style="accentStyle(option)"
              type="button"
              :title="option.title || option.label"
              @click="pickPrimary(option.key)"
            >
              <span class="dot-pill__dot" />
              {{ option.label }}
            </button>

            <el-popover
              v-if="primaryOverflow"
              v-model:visible="primaryMoreOpen"
              trigger="click"
              placement="bottom-start"
              :width="popoverWidth(primary.popoverCols)"
              :show-arrow="false"
              :offset="6"
              popper-class="media-filter-popper"
            >
              <template #reference>
                <button
                  class="dot-pill dot-pill--more"
                  :class="{ 'is-active': primaryOverflowActive, 'is-open': primaryMoreOpen }"
                  :style="primaryOverflowActive ? accentStyle(primarySelected) : undefined"
                  type="button"
                  :aria-label="`展开更多${primary.label}`"
                >
                  <span v-if="primaryOverflowActive" class="dot-pill__dot" />
                  <span class="pill-text">{{ primaryOverflowActive ? primarySelected?.label : '更多' }}</span>
                  <el-icon class="pill-arrow">
                    <ArrowDown />
                  </el-icon>
                </button>
              </template>
              <div class="media-filter-popper__head">
                <span class="media-filter-popper__title">{{ primary.label }}</span>
                <span class="media-filter-popper__count">共 {{ primary.options.length }} 项</span>
                <button
                  v-if="primaryActive"
                  type="button"
                  class="media-filter-popper__reset"
                  @click="pickPrimary(primary.allKey)"
                >
                  重置
                </button>
              </div>
              <div
                class="media-filter-popper__grid"
                :style="{ '--filter-cols': primary.popoverCols || 3 }"
              >
                <button
                  v-for="option in primary.options"
                  :key="option.key"
                  type="button"
                  class="media-filter-popper__item media-filter-popper__item--dot"
                  :class="{ 'is-active': primary.value === option.key }"
                  :style="accentStyle(option)"
                  :title="option.title || option.label"
                  @click="pickPrimary(option.key)"
                >
                  <span class="media-filter-popper__dot" />
                  <span class="media-filter-popper__label">{{ option.label }}</span>
                </button>
              </div>
            </el-popover>
          </template>
        </div>

        <div class="filter-compact">
          <el-popover
            v-model:visible="primaryCompactOpen"
            trigger="click"
            placement="bottom-start"
            :width="popoverWidth(primary.popoverCols)"
            :show-arrow="false"
            :offset="6"
            popper-class="media-filter-popper"
          >
            <template #reference>
              <button
                class="compact-trigger compact-trigger--dot"
                :class="{ 'is-active': primaryActive, 'is-open': primaryCompactOpen }"
                :style="accentStyle(primarySelected)"
                type="button"
                :aria-label="`选择${primary.label}`"
              >
                <span class="dot-pill__dot" />
                <span class="compact-trigger__text">
                  {{ primaryActive ? `${primary.label} · ${primarySelected?.label}` : primary.label }}
                </span>
                <el-icon class="pill-arrow">
                  <ArrowDown />
                </el-icon>
              </button>
            </template>
            <div class="media-filter-popper__head">
              <span class="media-filter-popper__title">{{ primary.label }}</span>
              <span class="media-filter-popper__count">共 {{ primary.options.length }} 项</span>
              <button
                v-if="primaryActive"
                type="button"
                class="media-filter-popper__reset"
                @click="pickPrimary(primary.allKey)"
              >
                重置
              </button>
            </div>
            <div
              class="media-filter-popper__grid"
              :style="{ '--filter-cols': primary.popoverCols || 3 }"
            >
              <button
                v-for="option in primary.options"
                :key="option.key"
                type="button"
                class="media-filter-popper__item media-filter-popper__item--dot"
                :class="{ 'is-active': primary.value === option.key }"
                :style="accentStyle(option)"
                :title="option.title || option.label"
                @click="pickPrimary(option.key)"
              >
                <span class="media-filter-popper__dot" />
                <span class="media-filter-popper__label">{{ option.label }}</span>
              </button>
            </div>
          </el-popover>
        </div>
      </div>

      <!-- 一二级分隔线（窄屏两级均折叠时隐藏） -->
      <span v-if="secondary" class="filter-divider" aria-hidden="true" />

      <!-- 二级筛选：宽屏凹陷轨道（可选「更多」浮层）+ 中窄屏折叠为下拉胶囊 -->
      <div v-if="secondary" class="filter-group filter-group--secondary">
        <div
          class="filter-inline filter-inline--track"
          role="group"
          :aria-label="`按${secondary.label}筛选`"
        >
          <span class="track-label">{{ secondary.label }}</span>
          <div class="track-list">
            <button
              v-for="option in secondaryVisible"
              :key="option.key"
              class="track-pill"
              :class="{ 'is-active': secondary.value === option.key }"
              type="button"
              :title="option.title || option.label"
              @click="pickSecondary(option.key)"
            >
              {{ option.label }}
            </button>

            <el-popover
              v-if="secondaryOverflow"
              v-model:visible="secondaryMoreOpen"
              trigger="click"
              placement="bottom-start"
              :width="popoverWidth(secondary.popoverCols)"
              :show-arrow="false"
              :offset="6"
              popper-class="media-filter-popper"
            >
              <template #reference>
                <button
                  class="track-pill track-pill--more"
                  :class="{ 'is-active': secondaryOverflowActive, 'is-open': secondaryMoreOpen }"
                  type="button"
                  :aria-label="`展开更多${secondary.label}`"
                >
                  <span class="pill-text">{{ secondaryOverflowActive ? secondarySelected?.label : '更多' }}</span>
                  <el-icon class="pill-arrow">
                    <ArrowDown />
                  </el-icon>
                </button>
              </template>
              <div class="media-filter-popper__head">
                <span class="media-filter-popper__title">{{ secondary.label }}</span>
                <span class="media-filter-popper__count">共 {{ secondary.options.length }} 项</span>
                <button
                  v-if="secondaryActive"
                  type="button"
                  class="media-filter-popper__reset"
                  @click="pickSecondary(secondary.allKey)"
                >
                  重置
                </button>
              </div>
              <div
                class="media-filter-popper__grid"
                :style="{ '--filter-cols': secondary.popoverCols || 3 }"
              >
                <button
                  v-for="option in secondary.options"
                  :key="option.key"
                  type="button"
                  class="media-filter-popper__item media-filter-popper__item--track"
                  :class="{ 'is-active': secondary.value === option.key }"
                  :title="option.title || option.label"
                  @click="pickSecondary(option.key)"
                >
                  <span class="media-filter-popper__label">{{ option.label }}</span>
                </button>
              </div>
            </el-popover>
          </div>
        </div>

        <div class="filter-compact">
          <el-popover
            v-model:visible="secondaryCompactOpen"
            trigger="click"
            placement="bottom-start"
            :width="popoverWidth(secondary.popoverCols)"
            :show-arrow="false"
            :offset="6"
            popper-class="media-filter-popper"
          >
            <template #reference>
              <button
                class="compact-trigger compact-trigger--track"
                :class="{ 'is-active': secondaryActive, 'is-open': secondaryCompactOpen }"
                type="button"
                :aria-label="`选择${secondary.label}`"
              >
                <span class="compact-trigger__text">
                  {{ secondaryActive ? `${secondary.label} · ${secondarySelected?.label}` : secondary.label }}
                </span>
                <el-icon class="pill-arrow">
                  <ArrowDown />
                </el-icon>
              </button>
            </template>
            <div class="media-filter-popper__head">
              <span class="media-filter-popper__title">{{ secondary.label }}</span>
              <span class="media-filter-popper__count">共 {{ secondary.options.length }} 项</span>
              <button
                v-if="secondaryActive"
                type="button"
                class="media-filter-popper__reset"
                @click="pickSecondary(secondary.allKey)"
              >
                重置
              </button>
            </div>
            <div
              class="media-filter-popper__grid"
              :style="{ '--filter-cols': secondary.popoverCols || 3 }"
            >
              <button
                v-for="option in secondary.options"
                :key="option.key"
                type="button"
                class="media-filter-popper__item media-filter-popper__item--track"
                :class="{ 'is-active': secondary.value === option.key }"
                :title="option.title || option.label"
                @click="pickSecondary(option.key)"
              >
                <span class="media-filter-popper__label">{{ option.label }}</span>
              </button>
            </div>
          </el-popover>
        </div>
      </div>

      <!-- 任一筛选非「全部」时显示快捷重置 -->
      <button
        v-if="hasAnyActive"
        type="button"
        class="filter-reset"
        title="重置全部筛选"
        @click="handleReset"
      >
        <el-icon><Close /></el-icon>
        <span>重置</span>
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
.media-filter-bar {
  container-name: media-filter;
  container-type: inline-size;
  margin-bottom: 14px;
}

.media-filter-bar__row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.filter-group {
  display: flex;
  align-items: center;
  min-width: 0;
  flex: none;
}

.filter-inline {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
}

.filter-inline--track {
  gap: 8px;
}

.filter-compact {
  display: none;
}

.filter-divider {
  width: 1px;
  height: 16px;
  flex: none;
  background: var(--el-border-color);
}

/* ===== 一级药丸（带色点） ===== */
.dot-pill {
  --scope-accent: var(--color-albums);
  --scope-ink: #fff;

  display: inline-flex;
  gap: 6px;
  align-items: center;
  flex: none;
  height: 26px;
  padding: 0 11px;
  border: 1px solid color-mix(in srgb, var(--scope-accent) 24%, transparent);
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  color: color-mix(in srgb, var(--scope-accent) 52%, var(--ink-deep));
  background: color-mix(in srgb, var(--scope-accent) 7%, var(--el-bg-color));
  cursor: pointer;
  transition:
    color 0.18s ease,
    background-color 0.18s ease,
    border-color 0.18s ease,
    box-shadow 0.18s ease;

  &:hover {
    border-color: color-mix(in srgb, var(--scope-accent) 45%, transparent);
    background: color-mix(in srgb, var(--scope-accent) 16%, var(--el-bg-color));
  }

  &.is-active {
    border-color: var(--scope-accent);
    color: var(--scope-ink);
    background: var(--scope-accent);
    box-shadow:
      0 0 0 2px color-mix(in srgb, var(--scope-accent) 28%, transparent),
      0 4px 12px -4px color-mix(in srgb, var(--scope-accent) 75%, transparent);
  }
}

.dot-pill--more {
  gap: 4px;
  padding: 0 10px;
  border-style: dashed;

  &.is-active,
  &.is-open {
    border-style: solid;
  }
}

.dot-pill__dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--scope-accent);
}

.dot-pill.is-active .dot-pill__dot,
.compact-trigger--dot.is-active .dot-pill__dot {
  background: currentColor;
}

/* ===== 二级凹陷轨道 ===== */
.track-label {
  flex: none;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}

.track-list {
  display: inline-flex;
  flex-wrap: nowrap;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--el-text-color-primary) 8%, var(--el-bg-color));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--el-text-color-primary) 6%, transparent);
}

.track-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  height: 22px;
  padding: 0 12px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  color: var(--el-text-color-regular);
  white-space: nowrap;
  background: transparent;
  cursor: pointer;
  transition:
    color 0.18s ease,
    background-color 0.18s ease,
    box-shadow 0.18s ease;

  &:hover {
    color: var(--brand-ink);
    background: var(--el-bg-color);
  }

  &.is-active {
    color: #fff;
    font-weight: 600;
    background: var(--gradient-brand);
    box-shadow:
      inset 0 0 0 1px rgba(255, 255, 255, 0.3),
      var(--shadow-glow);
  }
}

.track-pill--more {
  padding: 0 10px;
}

.pill-text {
  max-width: 112px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pill-arrow {
  flex: none;
  font-size: 11px;
  transition: transform 0.18s ease;
}

.is-open .pill-arrow {
  transform: rotate(180deg);
}

/* ===== 窄屏下拉胶囊触发器 ===== */
.compact-trigger {
  --scope-accent: var(--color-albums);
  --scope-ink: #fff;

  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px 0 11px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-regular);
  background: var(--el-bg-color);
  white-space: nowrap;
  cursor: pointer;
  transition:
    color 0.18s ease,
    background-color 0.18s ease,
    border-color 0.18s ease,
    box-shadow 0.18s ease;

  &:hover {
    border-color: color-mix(in srgb, var(--brand-primary) 45%, transparent);
    color: var(--brand-ink);
  }
}

.compact-trigger--dot {
  border-color: color-mix(in srgb, var(--scope-accent) 28%, transparent);
  color: color-mix(in srgb, var(--scope-accent) 52%, var(--ink-deep));
  background: color-mix(in srgb, var(--scope-accent) 7%, var(--el-bg-color));

  &.is-active {
    border-color: var(--scope-accent);
    color: var(--scope-ink);
    background: var(--scope-accent);
    box-shadow:
      0 0 0 2px color-mix(in srgb, var(--scope-accent) 28%, transparent),
      0 4px 12px -4px color-mix(in srgb, var(--scope-accent) 75%, transparent);
  }
}

.compact-trigger--track.is-active {
  border-color: transparent;
  color: #fff;
  background: var(--gradient-brand);
  box-shadow: var(--shadow-glow);
}

.compact-trigger__text {
  max-width: 132px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ===== 快捷重置按钮 ===== */
.filter-reset {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--el-text-color-secondary);
  font-family: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition:
    color 0.18s ease,
    background-color 0.18s ease;

  .el-icon {
    font-size: 12px;
  }

  &:hover {
    color: var(--brand-primary);
    background: color-mix(in srgb, var(--brand-primary) 10%, transparent);
  }
}

/* ===== 容器查询：按宽度分级收起，绝不折行 ===== */
@container media-filter (max-width: 960px) {
  .filter-group--secondary .filter-inline {
    display: none;
  }

  .filter-group--secondary .filter-compact {
    display: inline-flex;
  }
}

@container media-filter (max-width: 680px) {
  .media-filter-bar__row {
    gap: 8px;
  }

  .filter-divider {
    display: none;
  }

  .filter-group--primary .filter-inline {
    display: none;
  }

  .filter-group--primary .filter-compact {
    display: inline-flex;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dot-pill,
  .track-pill,
  .compact-trigger,
  .filter-reset,
  .pill-arrow {
    transition: none;
  }
}
</style>

<style lang="scss">
.media-filter-popper.el-popover.el-popper {
  padding: 10px 12px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-md);
  background: var(--el-bg-color);
  box-shadow: var(--shadow-md);
}

.media-filter-popper__head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  font-size: 12px;
}

.media-filter-popper__title {
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.media-filter-popper__count {
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

.media-filter-popper__reset {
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

.media-filter-popper__grid {
  display: grid;
  grid-template-columns: repeat(var(--filter-cols, 3), minmax(0, 1fr));
  gap: 6px;
  max-height: 272px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.media-filter-popper__item {
  --scope-accent: var(--color-albums);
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
  background: var(--el-fill-color-light);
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
    background: color-mix(in srgb, var(--brand-primary) 8%, var(--el-bg-color));
  }

  &:focus-visible {
    outline: 2px solid var(--brand-primary);
    outline-offset: 1px;
  }
}

.media-filter-popper__item--dot {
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

.media-filter-popper__item--track.is-active {
  border-color: transparent;
  color: #fff;
  font-weight: 600;
  background: var(--gradient-brand);
}

.media-filter-popper__dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--scope-accent);
}

.media-filter-popper__item--dot.is-active .media-filter-popper__dot {
  background: currentColor;
}

.media-filter-popper__label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .media-filter-popper__item {
    transition: none;
  }
}
</style>
