<script setup lang="ts">
import type { PocketRoomViewMode } from '@renderer/composables/use-pocket-rooms'
import { ArrowDown, ChatDotRound, Check, Lock } from '@element-plus/icons-vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { unreadBadgeText } from '@renderer/utils/room-unread'
import { computed, ref } from 'vue'

export interface RoomChannelTab {
  mode: PocketRoomViewMode
  name: string
  icon: string
  unread: number
  locked: boolean
  closed: boolean
}

const props = defineProps<{
  tabs: RoomChannelTab[]
  mode: PocketRoomViewMode
  compact: boolean
  requiresAnswer: boolean
}>()
const emit = defineEmits<{ select: [mode: PocketRoomViewMode] }>()
const current = computed(() => props.tabs.find(tab => tab.mode === props.mode) ?? props.tabs[0])
const other = computed(() => props.tabs.find(tab => tab.mode !== props.mode))
const triggerTitle = computed(() => {
  const target = other.value
  const hint = target?.unread ? `，「${target.name}」有 ${unreadBadgeText(target.unread)} 条未读` : ''
  const unread = current.value.unread ? `，有 ${unreadBadgeText(current.value.unread)} 条未读` : ''
  return `切换频道，当前为「${current.value.name}」${unread}${hint}`
})

function roomTabTitle(tab: RoomChannelTab): string {
  const lockHint = tab.mode === 'small' && props.requiresAnswer
    ? '需要暗号，点击后输入'
    : '需要满足成员设置的访问条件，点击查看'
  if (tab.locked && tab.closed)
    return `「${tab.name}」已关闭（${lockHint}）`
  if (tab.locked)
    return `「${tab.name}」${lockHint}`
  if (tab.closed)
    return `「${tab.name}」已关闭`
  return `切换到「${tab.name}」`
}

const failedTabIcons = ref<Set<string>>(new Set())
function tabIconUrl(tab: { icon: string }): string {
  if (!tab.icon || failedTabIcons.value.has(tab.icon))
    return ''
  return pocketAvatarUrl(tab.icon)
}
function markTabIconFailed(tab: { icon: string }): void {
  if (!tab.icon)
    return
  const next = new Set(failedTabIcons.value)
  next.add(tab.icon)
  failedTabIcons.value = next
}
</script>

<template>
  <div v-if="tabs.length === 1" class="room-single" :title="current.name">
    <span class="room-tab-name">{{ current.name }}</span>
    <MediaIcon v-if="current.closed" name="ban" :size="14" aria-label="已关闭" />
    <span v-if="current.unread" class="unread-badge">{{ unreadBadgeText(current.unread) }}</span>
  </div>
  <el-dropdown
    v-else-if="current && compact"
    class="room-channel-picker"
    trigger="click"
    placement="bottom-end"
    @command="emit('select', $event)"
  >
    <button type="button" class="room-picker-trigger" :title="triggerTitle" :aria-label="triggerTitle">
      <span class="room-tab-name">{{ current.name }}</span>
      <el-icon v-if="current.locked" :size="12">
        <Lock />
      </el-icon>
      <MediaIcon v-if="current.closed" name="ban" :size="14" />
      <span v-if="other?.unread" class="unread-badge">{{ unreadBadgeText(other.unread) }}</span>
      <span v-else-if="current.unread" class="unread-badge">{{ unreadBadgeText(current.unread) }}</span>
      <el-icon :size="12">
        <ArrowDown />
      </el-icon>
    </button>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item v-for="tab in tabs" :key="tab.mode" :command="tab.mode" :title="roomTabTitle(tab)">
          <span class="room-choice" :class="{ 'is-current': mode === tab.mode }">
            <span class="room-choice-kind">{{ tab.mode === 'small' ? '小房间' : '大房间' }}</span>
            <span class="room-tab-name">{{ tab.name }}</span>
            <el-icon v-if="tab.locked" aria-label="有门禁"><Lock /></el-icon>
            <MediaIcon v-if="tab.closed" name="ban" :size="14" aria-label="已关闭" />
            <span v-if="tab.unread" class="unread-badge">{{ unreadBadgeText(tab.unread) }}</span>
            <el-icon v-if="mode === tab.mode" aria-label="当前频道"><Check /></el-icon>
          </span>
        </el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
  <div v-else-if="tabs.length" class="room-tabs" role="group" aria-label="房间频道">
    <button
      v-for="tab in tabs"
      :key="tab.mode"
      type="button"
      class="room-tab"
      :class="{ 'is-active': mode === tab.mode, 'is-closed': tab.closed }"
      :aria-pressed="mode === tab.mode"
      :title="roomTabTitle(tab)"
      @click="emit('select', tab.mode)"
    >
      <img
        v-if="tabIconUrl(tab)"
        class="room-tab-icon"
        :src="tabIconUrl(tab)"
        alt=""
        referrerpolicy="no-referrer"
        @error="markTabIconFailed(tab)"
      >
      <el-icon v-else class="room-tab-icon-fallback" :size="13">
        <ChatDotRound />
      </el-icon>
      <span class="room-tab-name">{{ tab.name }}</span>
      <el-icon v-if="tab.locked" :size="12" class="room-tab-lock" aria-label="有门禁">
        <Lock />
      </el-icon>
      <MediaIcon v-if="tab.closed" class="room-tab-closed" name="ban" :size="14" aria-label="已关闭" />
      <span v-if="tab.unread" class="unread-badge">{{ unreadBadgeText(tab.unread) }}</span>
    </button>
  </div>
</template>

<style scoped lang="scss">
@use './room-tokens' as *;

.room-single,
.room-choice,
.room-picker-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 12px;

  > :not(.room-tab-name) {
    flex: none;
  }
}

.room-single {
  max-width: min(26%, 210px);
  color: var(--el-text-color-regular);
}

.room-channel-picker {
  min-width: 0;
  max-width: min(30%, 164px);
}

.room-picker-trigger {
  max-width: 100%;
  height: 30px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  color: var(--el-text-color-primary);
  font-weight: 600;
  cursor: pointer;
}

.room-choice {
  max-width: min(340px, 75vw);
  padding-block: 3px;

  &.is-current {
    font-weight: 600;
  }
}

.room-choice-kind {
  color: var(--el-text-color-secondary);
}

.room-tabs {
  @extend %segmented;

  min-width: 0;
  max-width: min(43%, 420px);
}

.room-tab {
  @extend %pill-tab;

  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 4px;
  padding-inline: 9px;

  &:hover {
    color: var(--color-rooms);
  }

  &.is-active {
    font-weight: 600;
    color: #fff;
    background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 74%, #fff), var(--color-rooms));
    box-shadow: 0 3px 10px -4px color-mix(in srgb, var(--color-rooms) 60%, transparent);
  }

  .unread-badge {
    flex: none;
  }
}

.room-tab-icon,
.room-tab-icon-fallback {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 4px;
}

.room-tab-icon {
  object-fit: cover;
}

.room-tab-icon-fallback {
  color: var(--color-rooms);
  opacity: 0.8;
}

.room-tab.is-active .room-tab-icon-fallback {
  color: inherit;
  opacity: 0.92;
}

.room-tab-lock {
  flex: none;
  color: var(--el-color-warning);
}

.room-tab.is-active .room-tab-lock {
  color: inherit;
}

.room-tab.is-closed .room-tab-name {
  text-decoration: line-through;
}

.room-tab-closed {
  flex: none;
  color: var(--el-text-color-regular);
}

.room-tab.is-active .room-tab-closed {
  color: inherit;
}

.room-tab-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
</style>
