<script setup lang="ts">
import { ArrowDown, Close } from '@element-plus/icons-vue'
import Tools from '@renderer/utils/tools'
import { computed, ref } from 'vue'
import FilterBarPopoverPanel from './FilterBarPopoverPanel.vue'

export interface FilterBarOption {
  key: string
  label: string
  color?: string
  title?: string
}

export interface FilterBarConfig {
  label: string
  allKey: string
  value: string
  options: readonly FilterBarOption[]
  /** 无单项 color 时的强调色兜底，默认 var(--brand-primary) */
  defaultAccent?: string
  /** 宽屏平铺时最多展示的选项数（超出收纳到「更多」浮层）；不传则全部平铺 */
  maxInline?: number
  /** 浮层网格列数，默认 3 */
  popoverCols?: number
}

/**
 * 通用两级筛选条（平铺 + 浮层混合，单行不折行）：
 * - 一级固定为带色点药丸，二级固定为白底紫边分段轨道（复用 app.scss .segmented-track--sm / .segmented-pill）；
 * - 宽屏：高频选项直接平铺，超出 maxInline 的选项收进「更多 ▾」多列浮层网格；
 * - 中屏（<= 960px）：二级筛选自动折叠为下拉胶囊触发器；
 * - 窄屏（<= 680px）：一级与二级均折叠为下拉胶囊触发器，彻底避免多行折行。
 */

const props = defineProps<{
  primary: FilterBarConfig
  secondary?: FilterBarConfig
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

function visibleOptions(cfg: FilterBarConfig): readonly FilterBarOption[] {
  if (!cfg.maxInline || cfg.options.length <= cfg.maxInline)
    return cfg.options
  return cfg.options.slice(0, cfg.maxInline)
}

function hasOverflow(cfg: FilterBarConfig): boolean {
  return Boolean(cfg.maxInline && cfg.options.length > cfg.maxInline)
}

function selectedOption(cfg: FilterBarConfig): FilterBarOption | undefined {
  return cfg.options.find(opt => opt.key === cfg.value)
}

function isActive(cfg: FilterBarConfig): boolean {
  return cfg.value !== cfg.allKey
}

function isOverflowSelected(cfg: FilterBarConfig): boolean {
  if (!hasOverflow(cfg) || !isActive(cfg))
    return false
  return !visibleOptions(cfg).some(opt => opt.key === cfg.value)
}

function accentStyle(cfg: FilterBarConfig, option?: FilterBarOption) {
  return {
    '--scope-accent': option?.color || cfg.defaultAccent || 'var(--brand-primary)',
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
  <div class="filter-bar">
    <div class="filter-bar__row">
      <!-- 一级筛选：宽屏平铺（可选「更多」浮层）+ 窄屏折叠为下拉胶囊 -->
      <div class="filter-group filter-group--primary">
        <div
          class="filter-inline"
          role="group"
          :aria-label="`按${primary.label}筛选`"
        >
          <button
            v-for="option in primaryVisible"
            :key="option.key"
            class="dot-pill"
            :class="{ 'is-active': primary.value === option.key }"
            :style="accentStyle(primary, option)"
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
            popper-class="filter-bar-popper"
          >
            <template #reference>
              <button
                class="dot-pill dot-pill--more"
                :class="{ 'is-active': primaryOverflowActive, 'is-open': primaryMoreOpen }"
                :style="accentStyle(primary, primaryOverflowActive ? primarySelected : undefined)"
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
            <FilterBarPopoverPanel :config="primary" tone="dot" @select="pickPrimary" />
          </el-popover>
        </div>

        <div class="filter-compact">
          <el-popover
            v-model:visible="primaryCompactOpen"
            trigger="click"
            placement="bottom-start"
            :width="popoverWidth(primary.popoverCols)"
            :show-arrow="false"
            :offset="6"
            popper-class="filter-bar-popper"
          >
            <template #reference>
              <button
                class="compact-trigger compact-trigger--dot"
                :class="{ 'is-active': primaryActive, 'is-open': primaryCompactOpen }"
                :style="accentStyle(primary, primarySelected)"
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
            <FilterBarPopoverPanel :config="primary" tone="dot" @select="pickPrimary" />
          </el-popover>
        </div>
      </div>

      <!-- 一二级分隔线（窄屏两级均折叠时隐藏） -->
      <span v-if="secondary" class="filter-divider" aria-hidden="true" />

      <!-- 二级筛选：宽屏白底紫边分段胶囊（可选「更多」浮层）+ 中窄屏折叠为下拉胶囊 -->
      <div v-if="secondary" class="filter-group filter-group--secondary">
        <div
          class="filter-inline filter-inline--track"
          role="group"
          :aria-label="`按${secondary.label}筛选`"
        >
          <span class="track-label">{{ secondary.label }}</span>
          <div class="segmented-track segmented-track--sm">
            <button
              v-for="option in secondaryVisible"
              :key="option.key"
              class="segmented-pill"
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
              popper-class="filter-bar-popper"
            >
              <template #reference>
                <button
                  class="segmented-pill segmented-pill--more"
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
              <FilterBarPopoverPanel :config="secondary" tone="track" @select="pickSecondary" />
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
            popper-class="filter-bar-popper"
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
            <FilterBarPopoverPanel :config="secondary" tone="track" @select="pickSecondary" />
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
.filter-bar {
  container-name: filter-bar;
  container-type: inline-size;
  margin-bottom: 14px;
}

.filter-bar__row {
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
  --scope-accent: var(--brand-primary);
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

/* ===== 二级标签与「更多」微调（轨道与胶囊皮肤见 app.scss .segmented-track / .segmented-pill） ===== */
.track-label {
  flex: none;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}

.segmented-pill--more {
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
  --scope-accent: var(--brand-primary);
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
  background: var(--el-fill-color-blank);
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
@container filter-bar (max-width: 960px) {
  .filter-group--secondary .filter-inline {
    display: none;
  }

  .filter-group--secondary .filter-compact {
    display: inline-flex;
  }
}

@container filter-bar (max-width: 680px) {
  .filter-bar__row {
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
  .compact-trigger,
  .filter-reset,
  .pill-arrow {
    transition: none;
  }
}
</style>

<style lang="scss">
.filter-bar-popper.el-popover.el-popper {
  padding: 10px 12px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-md);
  background: var(--el-bg-color);
  box-shadow: var(--shadow-md);
}
</style>
