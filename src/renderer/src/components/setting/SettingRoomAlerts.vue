<script setup lang="ts">
import { BellFilled } from '@element-plus/icons-vue'
import DetailDialog from '@renderer/components/ui/DetailDialog.vue'
import { useRoomAlertManager } from '@renderer/composables/use-room-alert-manager'
import { sendTestNotification } from '@renderer/utils/room-alert-test'

const isDev = import.meta.env.DEV
const { visible, loading, members, roomAlerts, saving, smallLocked, open, toggle } = useRoomAlertManager()
const columns = [
  { key: 'room', label: '大房间' },
  { key: 'small', label: '小房间' },
  { key: 'live', label: '个人开播' },
] as const
</script>

<template>
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span class="row-icon icon-tile" :style="{ '--tile-color': 'var(--color-rooms)' }">
        <el-icon><BellFilled /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          消息通知
        </div>
        <div class="row-desc">
          已为 {{ Object.keys(roomAlerts).length }} 名成员开启通知
        </div>
      </div>
      <div class="row-actions">
        <el-button type="primary" :loading="loading" aria-label="管理消息通知" @click="open">
          管理
        </el-button>
      </div>
    </div>
  </section>

  <DetailDialog v-model="visible" title="管理消息通知" width="narrow" :busy="saving.size > 0">
    <table v-if="members.length" class="alert-members" aria-label="成员消息通知">
      <thead>
        <tr>
          <th scope="col">
            成员
          </th>
          <th v-for="column in columns" :key="column.key" scope="col">
            {{ column.label }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="member in members" :key="member.userId">
          <th scope="row" :title="member.name">
            {{ member.name }}
          </th>
          <td v-for="{ key, label } in columns" :key="key">
            <label :title="key === 'small' && smallLocked(member) ? '请先进入该成员的小房间解锁' : label">
              <input
                type="checkbox"
                :aria-label="`${member.name} · ${label}`"
                :checked="!!roomAlerts[member.userId]?.[key]"
                :disabled="saving.has(member.userId) || (key === 'small' && smallLocked(member))"
                @click.prevent="toggle(member, key)"
              >
            </label>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty-hint">
      暂无通知，去成员房间点击「提醒」即可开启
    </div>
    <template v-if="isDev" #actions>
      <el-button @click="sendTestNotification()">
        发送测试通知
      </el-button>
    </template>
  </DetailDialog>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 把表头上方的留白移到滚动区外，避免成员行从吸顶表头上方露出。 */
:global(.detail-dialog-body:has(.alert-members)) {
  margin-top: fluid(12px, 16px);
  padding-top: 0;
}

.alert-members {
  width: 100%;
  table-layout: fixed;
  border-spacing: 0;
  font-size: 14px;
  color: var(--el-text-color-primary);

  th,
  td {
    padding: 0;
    text-align: center;
    border-bottom: 1px solid var(--el-border-color-lighter);
  }

  th:first-child {
    width: 36%;
    padding-left: 8px;
    text-align: left;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    height: 34px;
    font-size: 12px;
    color: var(--el-text-color-secondary);
    background: var(--el-bg-color);
  }

  tbody th {
    font-weight: 500;
  }

  tbody tr:last-child > * {
    border-bottom: 0;
  }

  tbody tr:hover {
    background: var(--el-fill-color-light);
  }

  label {
    display: grid;
    place-items: center;
    height: 42px;
    cursor: pointer;

    &:has(:disabled) {
      cursor: not-allowed;
    }
  }

  input {
    width: 16px;
    height: 16px;
    margin: 0;
    accent-color: var(--brand-primary);
    cursor: inherit;
  }
}
</style>
