<script setup lang="ts">
import { ArrowRight, Close } from '@element-plus/icons-vue'
import { useElementSize, useEventListener } from '@vueuse/core'
import { computed, onBeforeUnmount, onDeactivated, ref, useId, watch } from 'vue'

const props = defineProps<{ userId: number, nickname: string, avatar: string, subtitle: string }>()
const panelId = useId()
const body = ref<HTMLElement>()
const panel = ref<HTMLElement>()
const { width } = useElementSize(body, { width: 792, height: 0 })

// 内嵌资料栏至少 232px，消息区至少 560px。抽屉开关与宽窗的折叠偏好独立。
const inline = computed(() => width.value >= 792)
const collapsed = ref(false)
const drawerOpen = defineModel<boolean>('drawerOpen', { default: false })
const visible = computed(() => inline.value ? !collapsed.value : drawerOpen.value)
const label = computed(() => `${visible.value ? '收起' : '查看'}「${props.nickname}」的房间资料`)

function toggleDetails() {
  if (inline.value)
    collapsed.value = !collapsed.value
  else
    drawerOpen.value = !drawerOpen.value
}

function closeDrawer() {
  drawerOpen.value = false
}

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.key === 'Escape' && drawerOpen.value)
    closeDrawer()
})

watch(inline, closeDrawer)
watch(() => props.userId, () => {
  closeDrawer()
  if (panel.value)
    panel.value.scrollTop = 0
})
onDeactivated(closeDrawer)
onBeforeUnmount(closeDrawer)
</script>

<template>
  <header class="chat-shell__main-head">
    <div class="room-identity">
      <button
        type="button"
        class="room-identity-button"
        :title="label"
        :aria-label="label"
        :aria-expanded="visible"
        :aria-controls="panelId"
        @click="toggleDetails"
      >
        <span class="chat-shell__main-avatar">
          <img v-if="avatar" :src="avatar" alt="" referrerpolicy="no-referrer">
          <span v-else class="chat-shell__main-avatar-fallback">{{ nickname.slice(0, 1) }}</span>
        </span>
        <span class="chat-shell__main-text">
          <span class="chat-shell__main-name-row">
            <span class="chat-shell__main-name">{{ nickname }}</span>
            <el-icon class="room-identity-arrow" :size="11" aria-hidden="true">
              <ArrowRight />
            </el-icon>
            <slot name="badges" />
          </span>
          <span class="chat-shell__main-sub">{{ subtitle }}</span>
        </span>
      </button>
    </div>
    <slot name="header" :compact="width < 650" />
  </header>

  <div ref="body" class="main-body">
    <slot name="chat" :drawer-open="drawerOpen" />
    <div v-if="drawerOpen" class="room-details-mask" aria-hidden="true" @click="closeDrawer" />
    <aside
      v-show="visible"
      :id="panelId"
      ref="panel"
      class="rooms-aside detail-scroll"
      :class="{ 'is-drawer': !inline }"
      aria-label="房间详情"
    >
      <div v-if="!inline" class="room-details-head">
        <strong>房间详情</strong>
        <button type="button" class="room-details-close" aria-label="关闭房间详情" @click="closeDrawer">
          <el-icon :size="16">
            <Close />
          </el-icon>
        </button>
      </div>
      <slot name="details" />
    </aside>
  </div>
  <slot />
</template>

<style scoped lang="scss">
.room-identity {
  flex: 1;
  min-width: 0;
  column-gap: inherit;
}

.room-identity-button {
  display: flex;
  align-items: center;
  max-width: 100%;
  column-gap: inherit;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;

  &[aria-expanded='true'] .room-identity-arrow {
    transform: rotate(90deg);
  }

  &:hover .room-identity-arrow,
  &:hover .chat-shell__main-name {
    color: var(--color-rooms);
  }
}

.room-identity-arrow {
  flex: none;
  margin-left: -2px;
  color: var(--el-text-color-placeholder);
}

.main-body {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
}

.rooms-aside {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  width: clamp(232px, 100% - 560px, 264px);
  padding: 12px;
  border-left: 1px solid var(--el-border-color-lighter);
  overscroll-behavior: contain;

  &.is-drawer {
    position: absolute;
    inset: 0 0 0 auto;
    z-index: 2;
    width: min(320px, 90%);
    padding-top: 0;
    background: var(--el-bg-color);
    box-shadow: var(--shadow-md);
  }
}

.room-details-mask {
  position: absolute;
  inset: 0;
  z-index: 1;
  background: rgb(10 14 26 / 24%);
}

.room-details-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  padding: 10px 0 6px;
  background: var(--el-bg-color);
  color: var(--el-text-color-primary);
  font-size: 14px;
}

.room-details-close {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color);
    color: var(--el-text-color-primary);
  }
}

@media (prefers-reduced-motion: no-preference) {
  .rooms-aside.is-drawer {
    animation: room-slide-in 160ms ease-out;
  }
}

@keyframes room-slide-in {
  from {
    transform: translateX(24px);
    opacity: 0;
  }
}
</style>
