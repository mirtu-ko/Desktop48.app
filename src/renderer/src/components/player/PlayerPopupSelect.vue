<script setup lang="ts">
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { onUnmounted, ref, watch } from 'vue'

export interface PopupSelectOption {
  key: string | number
  label: string
  current: boolean
  disabled?: boolean
  title?: string
}

const props = withDefaults(defineProps<{
  label: string
  title: string
  controlLabel: string
  options: PopupSelectOption[]
  active?: boolean
  disabled?: boolean
  showChevron?: boolean
  tabularNums?: boolean
  panelMaxHeight?: boolean
  /** 外部控制强行收起（如底部控制条隐藏） */
  forceClose?: boolean
}>(), {
  active: false,
  disabled: false,
  showChevron: false,
  tabularNums: false,
  panelMaxHeight: false,
  forceClose: false,
})

const emit = defineEmits<{
  triggerClick: []
  select: [key: string | number]
  openChange: [open: boolean]
}>()

const open = ref(false)
let closeTimer: ReturnType<typeof setTimeout> | null = null

function clearCloseTimer() {
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
}

function setOpen(next: boolean) {
  if (open.value === next)
    return
  open.value = next
  emit('openChange', next)
}

function onEnter() {
  clearCloseTimer()
  if (!props.disabled)
    setOpen(true)
}

function scheduleClose() {
  clearCloseTimer()
  closeTimer = setTimeout(() => {
    closeTimer = null
    setOpen(false)
  }, 220)
}

function onTriggerClick() {
  clearCloseTimer()
  if (!props.disabled)
    emit('triggerClick')
}

function toggle() {
  clearCloseTimer()
  setOpen(!open.value && !props.disabled)
}

function onOptionClick(option: PopupSelectOption) {
  if (option.disabled)
    return
  setOpen(false)
  emit('select', option.key)
}

watch(() => props.forceClose, (closing) => {
  if (closing) {
    clearCloseTimer()
    setOpen(false)
  }
})

onUnmounted(clearCloseTimer)

defineExpose({ open, setOpen, toggle, close: () => setOpen(false) })
</script>

<template>
  <div
    class="popup-select"
    @pointerenter="onEnter"
    @pointerleave="scheduleClose"
    @dblclick.stop
  >
    <button
      type="button"
      class="player-capsule__btn popup-select__btn"
      :class="{ 'is-open': open, 'is-active': active }"
      :disabled="disabled"
      :title="title"
      :aria-label="controlLabel"
      :aria-expanded="showChevron ? open : undefined"
      @click.stop="onTriggerClick"
    >
      <span>{{ label }}</span>
      <MediaIcon
        v-if="showChevron"
        name="chevronDown"
        class="popup-select__chevron"
        :class="{ 'is-open': open }"
      />
    </button>

    <div
      v-if="open"
      class="popup-select__panel"
      :class="{ 'has-max-height': panelMaxHeight }"
      role="menu"
    >
      <button
        v-for="option in options"
        :key="option.key"
        type="button"
        class="popup-select__option"
        :class="{
          'is-current': option.current,
          'is-disabled': option.disabled,
          'is-tabular': tabularNums,
        }"
        :disabled="option.disabled"
        :title="option.title"
        role="menuitemradio"
        :aria-checked="option.current"
        :aria-disabled="option.disabled || undefined"
        @click.stop="onOptionClick(option)"
      >
        {{ option.label }}
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.popup-select {
  position: relative;
  flex-shrink: 0;

  &__btn {
    width: auto;
    min-width: var(--fp-capsule-btn);
    padding: 0 fp(5px, 7px);
    border-radius: var(--radius-pill);
    font-size: var(--fp-font-sm);
    font-weight: 600;

    &.is-open {
      background: var(--player-glass-hover);
    }

    &.is-active {
      color: var(--brand-secondary);
    }

    &:disabled {
      opacity: 0.5;
      cursor: default;
    }
  }

  &__chevron {
    width: fp(11px, 13px);
    height: fp(11px, 13px);
    margin-left: fp(1px, 2px);
    transition: transform 0.15s ease;

    &.is-open {
      transform: rotate(180deg);
    }
  }

  &__panel {
    position: absolute;
    bottom: calc(100% + #{fp(1px, 2px)});
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: fp(4px, 5px);
    border-radius: fp(10px, 12px);
    background: var(--player-glass-bg);
    box-shadow: inset 0 0 0 1px var(--player-glass-ring);
    z-index: 35;

    &.has-max-height {
      max-height: fp(180px, 240px);
      overflow-y: auto;
    }
  }

  &__option {
    padding: fp(3px, 4px) fp(9px, 11px);
    border: none;
    border-radius: var(--radius-xs);
    font-family: inherit;
    font-size: var(--fp-font-sm);
    color: rgba(255, 255, 255, 0.86);
    background: transparent;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color 0.15s ease,
      color 0.15s ease;

    &.is-tabular {
      font-variant-numeric: tabular-nums;
    }

    &:hover {
      color: #fff;
      background: var(--player-glass-hover);
    }

    &.is-current {
      font-weight: 600;
      color: var(--brand-secondary);
      background: rgba(255, 255, 255, 0.1);
    }

    &:disabled,
    &.is-disabled {
      color: rgba(255, 255, 255, 0.32);
      background: transparent;
      cursor: not-allowed;
    }

    &:disabled:hover,
    &.is-disabled:hover {
      color: rgba(255, 255, 255, 0.32);
      background: transparent;
    }
  }
}
</style>
