<script setup lang="ts">
import { hasUnreadPocketMessages } from '@renderer/composables/use-pocket-messages'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { ElMessage } from 'element-plus'
import { computed } from 'vue'
import { useRouter } from 'vue-router'

const props = defineProps<{
  active: 'rooms' | 'messages'
}>()

const router = useRouter()
const { totalUnread } = usePocketUnreadStore()
const isLoggedIn = computed(() => pocketAuthState.value.loggedIn)

const roomUnreadText = computed(() => {
  const count = totalUnread.value
  if (count <= 0)
    return ''
  return count > 99 ? '99+' : String(count)
})

function switchTo(target: 'rooms' | 'messages') {
  if (props.active === target)
    return
  // 游客没有私信会话能力：消息页签保留展示但禁用，点击给出登录提示
  if (target === 'messages' && !isLoggedIn.value) {
    ElMessage.info('登录后查看消息')
    return
  }
  void router.replace(target === 'rooms' ? '/rooms' : '/rooms/messages')
}
</script>

<template>
  <div class="rooms-section-switch" role="tablist" aria-label="房间与消息切换">
    <button
      type="button"
      role="tab"
      class="switch-tab switch-tab--rooms"
      :class="{ 'is-active': active === 'rooms' }"
      :aria-selected="active === 'rooms'"
      @click="switchTo('rooms')"
    >
      <span>房间</span>
      <span v-if="roomUnreadText" class="unread-badge">{{ roomUnreadText }}</span>
    </button>
    <button
      type="button"
      role="tab"
      class="switch-tab switch-tab--messages"
      :class="{ 'is-active': active === 'messages', 'is-disabled': !isLoggedIn }"
      :aria-selected="active === 'messages'"
      :aria-disabled="!isLoggedIn || undefined"
      :title="isLoggedIn ? undefined : '登录后查看消息'"
      @click="switchTo('messages')"
    >
      <span>消息</span>
      <span
        v-if="hasUnreadPocketMessages"
        class="switch-dot"
        aria-label="有未读消息"
      />
    </button>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.rooms-section-switch {
  display: flex;
  flex: none;
  gap: 3px;
  margin: 0 12px fluid(6px, 8px);
  padding: 3px;
  border-radius: var(--radius-pill);
  background: var(--el-fill-color-light);
}

.switch-tab {
  position: relative;
  display: inline-flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  padding: fluid(4px, 5px) 10px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease,
    box-shadow 0.15s ease;

  &:hover {
    color: var(--el-text-color-primary);
  }

  &.is-active {
    font-weight: 600;
    color: #fff;
  }

  &.is-disabled {
    color: var(--el-text-color-placeholder);
    cursor: not-allowed;

    &:hover {
      color: var(--el-text-color-placeholder);
    }
  }
}

.switch-tab--rooms {
  &:hover:not(.is-active) {
    color: var(--color-rooms);
  }

  &.is-active {
    background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 74%, #fff), var(--color-rooms));
    box-shadow: 0 3px 10px -4px color-mix(in srgb, var(--color-rooms) 60%, transparent);
  }
}

.switch-tab--messages {
  &:hover:not(.is-active) {
    color: var(--color-messages);
  }

  &.is-active {
    background: linear-gradient(135deg, color-mix(in srgb, var(--color-messages) 74%, #fff), var(--color-messages));
    box-shadow: 0 3px 10px -4px color-mix(in srgb, var(--color-messages) 60%, transparent);
  }

  /* 游客禁用态覆盖上面的 hover 主题色（同优先级需写在本段之后） */
  &.is-disabled,
  &.is-disabled:hover {
    color: var(--el-text-color-placeholder);
    cursor: not-allowed;
  }
}

.switch-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--el-color-danger);
}

.switch-tab.is-active .switch-dot {
  background: #fff;
}
</style>
