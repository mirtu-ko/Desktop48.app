<script setup lang="ts">
import type { MemberFlag } from '@preload/ipc-contract'
import { MESSAGE_FONT_TIERS } from '@common/app-config'
import { ChatLineSquare, Hide } from '@element-plus/icons-vue'
import { messageFontSize, setMessageFontSize } from '@renderer/stores/message-font'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import Tools from '@renderer/utils/tools'
import { ElMessageBox } from 'element-plus'
import { computed } from 'vue'

/**
 * 内容与可见性组：屏蔽成员名单、消息字号。
 * 名单是 stores/member-flags 的模块级共享状态（成员页也会改），
 * 这里只做展示，并提供清空 / 去成员页 / 解除单个屏蔽三个出口。
 * 字号住在 stores/message-font（房间页聊天工具条也改同一个值），这里只接线；
 * 消息字号只服务于已登录后的房间聊天，未登录整行连带卡片一起隐藏。
 */
const props = defineProps<{ blockedMembers: MemberFlag[] }>()
const emit = defineEmits<{
  unblock: [userId: number]
  goMembers: []
  clearAll: []
}>()

/** 登录态由设置页挂载时 refreshPocketAuthState 拉好；这里只读，登录/退出即时切换 */
const loggedIn = computed(() => pocketAuthState.value.loggedIn)

/** 清空名单前二次确认 */
async function onClear(): Promise<void> {
  try {
    await ElMessageBox.confirm(`确定清空全部 ${props.blockedMembers.length} 个屏蔽成员？`, '清空屏蔽名单', {
      type: 'warning',
      customClass: 'app-confirm',
      modalClass: 'detail-card-overlay',
      confirmButtonText: '清空',
      cancelButtonText: '取消',
    })
  }
  catch {
    return // 用户取消
  }
  emit('clearAll')
}

/** 单选组的事件是宽联合类型，这里收窄成三个合法取值再落盘，其余值忽略（埋点在 store 里一并做） */
async function onPickMessageFont(value: string | number | boolean | undefined): Promise<void> {
  if (value !== 'compact' && value !== 'normal' && value !== 'large')
    return
  await setMessageFontSize(value)
}
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="content">
    内容与可见性
  </h2>
  <section v-if="loggedIn" class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-rooms)' }"
      >
        <el-icon><ChatLineSquare /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          消息字号
        </div>
        <div class="row-desc">
          房间聊天里消息文字的大小。昵称、时间这类辅助文字会跟着一起缩放
        </div>
      </div>
      <div class="row-actions">
        <el-radio-group
          :model-value="messageFontSize"
          @update:model-value="onPickMessageFont"
        >
          <el-radio-button
            v-for="tier in MESSAGE_FONT_TIERS"
            :key="tier.value"
            :value="tier.value"
          >
            {{ tier.label }}
          </el-radio-button>
        </el-radio-group>
      </div>
    </div>
  </section>
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-members)' }"
      >
        <el-icon><Hide /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          屏蔽成员
        </div>
        <div class="row-desc">
          已屏蔽 {{ blockedMembers.length }} 名成员，其直播、回放与房间消息将不再展示
        </div>
      </div>
      <div class="row-actions">
        <el-button
          type="danger"
          plain
          :disabled="!blockedMembers.length"
          @click="onClear"
        >
          清空
        </el-button>
        <el-button
          type="primary"
          @click="emit('goMembers')"
        >
          屏蔽成员
        </el-button>
      </div>
    </div>
    <div class="row-body">
      <div v-if="blockedMembers.length" class="tag-list">
        <el-tag
          v-for="member in blockedMembers"
          :key="member.userId"
          closable
          :color="Tools.toHex(member.teamColor)"
          effect="dark"
          @close="emit('unblock', member.userId)"
        >
          {{ member.realName }}
        </el-tag>
      </div>
      <div v-else class="empty-hint">
        尚未屏蔽任何成员，点击「屏蔽成员」前往成员页操作
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;

  :deep(.el-tag) {
    color: #fff !important;
    border-color: rgba(255, 255, 255, 0.45) !important;

    .el-tag__close {
      color: #fff;

      &:hover {
        color: #fff;
        background: rgba(255, 255, 255, 0.3);
      }
    }
  }
}

/* 屏蔽名单空态：样式见全局 .empty-hint */
</style>
