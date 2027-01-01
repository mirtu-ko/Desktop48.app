<script setup lang="ts">
import type { ChannelRef, PocketRoom, PocketRoomViewMode } from '@renderer/composables/rooms/types'
import { pocketAccountKey } from '@common/pocket-accounts'
import { BellFilled } from '@element-plus/icons-vue'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { sendingLiveTest, sendTestLiveNotification, sendTestNotification } from '@renderer/utils/room-alert-test'
import { ElMessage } from 'element-plus'
import { computed, ref } from 'vue'

const props = defineProps<{
  room: PocketRoom
  viewMode: PocketRoomViewMode
  /** 门禁未确认时不提供小房间开关。 */
  smallChannel: ChannelRef | null
}>()
const emit = defineEmits<{ smallAccessError: [channel: ChannelRef, error: unknown] }>()

// 读取已有未读快照。提醒的接收和当前查看频道的上报与弹层生命周期无关。
const { roomAlerts } = usePocketUnreadStore()
const isDev = import.meta.env.DEV
const selectedAlerts = computed(() => roomAlerts.value[props.room.userId] ?? { room: false, live: false, small: false })
const selectedAlertCount = computed(() =>
  Number(selectedAlerts.value.room)
  + Number(selectedAlerts.value.live)
  + Number(!!props.smallChannel && !!selectedAlerts.value.small))
const changingAlert = ref(false)

async function toggleAlert(kind: 'room' | 'small' | 'live') {
  const id = props.room.userId
  if (!id || changingAlert.value)
    return
  const channel = kind === 'small' ? props.smallChannel : null
  if (kind === 'small' && !channel)
    return
  const account = pocketAccountKey(pocketAuthState.value)
  changingAlert.value = true
  try {
    const prefs = selectedAlerts.value
    await window.mainAPI.pocketSetRoomAlerts(account, id, { ...prefs, [kind]: !prefs[kind] })
  }
  catch (error) {
    if (account !== pocketAccountKey(pocketAuthState.value) || props.room.userId !== id)
      return
    if (channel)
      emit('smallAccessError', channel, error)
    ElMessage.error(error instanceof Error ? error.message : '保存提醒设置失败')
  }
  finally {
    changingAlert.value = false
  }
}
</script>

<template>
  <el-popover
    placement="bottom-end"
    trigger="click"
    :width="232"
    popper-class="room-alerts-popper"
  >
    <template #reference>
      <button type="button" class="head-pin-btn" :class="{ 'is-on': selectedAlertCount > 0 }" aria-label="管理这位成员的消息通知" title="管理这位成员的消息通知">
        <el-icon><BellFilled /></el-icon>
        <span class="head-pin-label">通知</span>
      </button>
    </template>
    <div class="room-alerts" :class="{ 'is-busy': changingAlert }">
      <div class="room-alerts-head">
        <span class="room-alerts-title">消息通知</span>
        <span class="room-alerts-state" :class="{ 'is-on': selectedAlertCount > 0 }">
          {{ selectedAlertCount ? `已开 ${selectedAlertCount} 项` : '未开启' }}
        </span>
      </div>
      <label class="room-alert-row" :class="{ 'is-on': selectedAlerts.room }">
        <span class="room-alert-label">大房间消息通知</span>
        <el-switch size="small" :model-value="selectedAlerts.room" :disabled="changingAlert" @change="toggleAlert('room')" />
      </label>
      <label v-if="smallChannel" class="room-alert-row" :class="{ 'is-on': !!selectedAlerts.small }">
        <span class="room-alert-label">小房间消息通知</span>
        <el-switch size="small" :model-value="!!selectedAlerts.small" :disabled="changingAlert" @change="toggleAlert('small')" />
      </label>
      <label class="room-alert-row" :class="{ 'is-on': selectedAlerts.live }">
        <span class="room-alert-label">开播通知</span>
        <el-switch size="small" :model-value="selectedAlerts.live" :disabled="changingAlert" @change="toggleAlert('live')" />
      </label>
      <div v-if="isDev" class="room-alert-tests">
        <el-button link size="small" type="primary" @click="sendTestNotification(room.userId, viewMode === 'small' && smallChannel ? 'small' : 'room')">
          发送测试通知
        </el-button>
        <el-button
          link size="small" type="primary" :loading="sendingLiveTest"
          :title="room.live ? '用本场直播测试，点击通知打开播放器' : '用最近一场直播测试，点击通知查看结束页'"
          @click="sendTestLiveNotification(room)"
        >
          测试开播通知
        </el-button>
      </div>
    </div>
  </el-popover>
</template>

<style scoped lang="scss">
.room-alerts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  --el-switch-on-color: var(--color-rooms);

  &.is-busy .room-alert-row {
    cursor: not-allowed;
    opacity: 0.72;
  }
}

.room-alerts-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px 6px;
  margin-bottom: 2px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}

.room-alerts-title {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--el-text-color-primary);
}

.room-alerts-state {
  font-size: 11px;
  line-height: 1.4;
  color: var(--el-text-color-placeholder);

  &.is-on {
    font-weight: 500;
    color: var(--color-rooms);
  }
}

.room-alert-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--el-text-color-regular);
  cursor: pointer;
  user-select: none;
  transition:
    background-color 0.15s ease,
    color 0.15s ease;

  &:hover {
    background: var(--el-fill-color-light);
  }

  &.is-on {
    font-weight: 500;
    color: var(--el-text-color-primary);
  }
}

.room-alert-label {
  flex: 1;
  min-width: 0;
}

.room-alert-tests {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 4px;
  padding: 6px 4px 2px;
  border-top: 1px dashed var(--el-border-color-lighter);
}
</style>
