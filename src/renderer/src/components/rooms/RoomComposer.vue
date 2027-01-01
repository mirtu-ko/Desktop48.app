<script setup lang="ts">
import type { InputInstance } from 'element-plus'
import { Close, Lock, Refresh } from '@element-plus/icons-vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { ref } from 'vue'

/**
 * 房间输入条：回复摘要 + 输入框 + 发送按钮。只负责「长什么样」与把交互抛出去——
 * 草稿、连接状态、冷却、禁言判断、发送编排全部留在页面（use-pocket-rooms）；
 * 本地状态只有输入框实例，供页面调用 focus()。
 */
defineProps<{
  /** 引用摘要；null 表示不在回复态 */
  replyTarget: { senderName: string, text: string } | null
  /** 发送中（按钮 loading） */
  sendBusy: boolean
  draft: string
  /** 未关注或禁言时，用单行说明替代编辑和发送控件 */
  blocked: boolean
  status: string
  canEdit: boolean
  canSubmit: boolean
  sendHint: string
  sendLabel: string
  /** 实时连接未就绪时展示独立的重试连接图标按钮 */
  showRetry: boolean
  retryBusy: boolean
  /** 服务端明确允许本账号在当前房间送礼时才显示入口 */
  canGift: boolean
  /** 礼物面板是否展开 */
  giftOpen: boolean
}>()

const emit = defineEmits<{
  'update:draft': [value: string]
  'cancelReply': []
  'composerClick': []
  'draftEnter': [event: KeyboardEvent]
  'send': []
  'retry': []
  'gift': []
}>()

const draftInput = ref<InputInstance | null>(null)
const lockNotice = ref<HTMLButtonElement | null>(null)

/** Enter 发送（阻止默认换行）、Shift+Enter 正常换行；组词态不拦截 */
function onKeydown(event: KeyboardEvent | Event) {
  if (!(event instanceof KeyboardEvent))
    return
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing)
    return
  event.preventDefault()
  emit('draftEnter', event)
}

/** 供页面点「回复」后把焦点交回输入框 */
function focus(): void {
  const target = draftInput.value ?? lockNotice.value
  target?.focus()
}

defineExpose({ focus })
</script>

<template>
  <div class="chat-composer">
    <div v-if="replyTarget && !blocked" class="composer-reply">
      <span class="composer-reply-name">回复 {{ replyTarget.senderName }}</span>
      <span class="composer-reply-text">{{ replyTarget.text || '消息' }}</span>
      <button
        type="button"
        class="composer-reply-close"
        title="取消回复"
        aria-label="取消回复"
        @click="emit('cancelReply')"
      >
        <el-icon :size="12">
          <Close />
        </el-icon>
      </button>
    </div>
    <div v-if="status && !blocked" class="composer-status" role="status">
      {{ status }}
    </div>
    <div class="composer-row">
      <button
        v-if="canGift"
        type="button"
        class="composer-gift room-gift-toggle"
        :class="{ 'is-on': giftOpen }"
        :aria-expanded="giftOpen"
        :title="giftOpen ? '收起礼物' : '送礼物'"
        :aria-label="giftOpen ? '收起礼物' : '送礼物'"
        @click="emit('gift')"
      >
        <MediaIcon name="gift" />
      </button>
      <button
        v-if="blocked"
        ref="lockNotice"
        class="composer-lock"
        type="button"
        :title="sendHint"
        @click="emit('composerClick')"
      >
        <el-icon :size="14" aria-hidden="true">
          <Lock />
        </el-icon>
        {{ status }}
      </button>
      <template v-else>
        <el-input
          ref="draftInput"
          type="textarea"
          class="composer-input"
          aria-label="房间消息"
          :model-value="draft"
          :autosize="{ minRows: 1, maxRows: 4 }"
          resize="none"
          :placeholder="canEdit ? '说点什么…（Shift + Enter 换行）' : ''"
          :readonly="!canEdit"
          maxlength="500"
          :show-word-limit="draft.length >= 450"
          @update:model-value="emit('update:draft', $event)"
          @keydown="onKeydown"
        />
        <button
          v-if="showRetry"
          type="button"
          class="composer-retry"
          :disabled="retryBusy"
          :title="retryBusy ? '正在重新连接房间' : '连接未就绪，点击重试连接'"
          :aria-label="retryBusy ? '正在重新连接房间' : '重试连接'"
          @click="emit('retry')"
        >
          <el-icon :size="15" :class="{ 'is-loading': retryBusy }">
            <Refresh />
          </el-icon>
        </button>
        <el-button
          class="composer-send"
          type="primary"
          round
          :loading="sendBusy"
          :disabled="!canSubmit"
          :title="sendHint"
          @click="emit('send')"
        >
          {{ sendLabel }}
        </el-button>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.chat-composer {
  flex: none;
  padding: fluid(8px, 10px) var(--chat-pad-x) calc(fluid(8px, 10px) + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--el-border-color-lighter);
}

.composer-reply {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  padding: 4px 8px;
  border-radius: var(--radius-xs);
  font-size: 12px;
  background: var(--el-fill-color-lighter);
}

.composer-reply-name {
  flex: none;
  font-weight: 600;
  /* 房间语义色（与页签 / 图标同一支），不用品牌紫；随 --ink-deep 适配房间背景色调 */
  color: color-mix(in srgb, var(--color-rooms) 65%, var(--ink-deep));
}

.composer-reply-text {
  overflow: hidden;
  min-width: 0;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--el-text-color-secondary);
}

.composer-reply-close {
  display: inline-flex;
  flex: none;
  align-items: center;
  margin-left: auto;
  padding: 2px;
  border: none;
  border-radius: var(--radius-xs);
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--el-text-color-primary);
    background: var(--el-fill-color);
  }
}

.composer-input {
  min-width: 0;
  flex: 1;

  :deep(.el-textarea__inner) {
    line-height: 22px;
  }
}

.composer-status {
  margin-bottom: 6px;
  color: var(--el-text-color-regular);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.composer-lock {
  display: inline-flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-size: 13px;
  line-height: 20px;
  cursor: help;

  &:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }
}

.composer-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.composer-gift {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 50%;
  color: var(--el-text-color-regular);
  background: var(--el-fill-color-blank);
  font-size: 17px;
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease,
    background-color 0.15s ease,
    box-shadow 0.15s ease;

  &:hover {
    color: color-mix(in srgb, var(--color-gifts) 52%, var(--ink-deep));
    border-color: color-mix(in srgb, var(--color-gifts) 42%, transparent);
    background: color-mix(in srgb, var(--color-gifts) 18%, var(--el-fill-color-light));
  }

  &.is-on {
    color: #fff;
    border-color: var(--color-gifts);
    background: var(--color-gifts);
    box-shadow: 0 2px 6px -2px color-mix(in srgb, var(--color-gifts) 55%, transparent);
  }
}

/* 重试连接：独立于发送钮的圆形图标按钮，高度与礼物钮一致，不改变输入条高度 */
.composer-retry {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 50%;
  color: color-mix(in srgb, var(--color-rooms) 65%, var(--ink-deep));
  background: var(--el-fill-color-blank);
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease,
    background-color 0.15s ease;

  &:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--color-rooms) 45%, transparent);
    background: color-mix(in srgb, var(--color-rooms) 18%, var(--el-fill-color-light));
  }

  &:disabled {
    color: var(--el-text-color-placeholder);
    cursor: default;
  }
}

/* 发送钮定宽：文案在「发送 / 发送中 / 冷却倒数」之间切换，宽度跳变会抖 */
.composer-send {
  flex: none;
  min-width: 64px;
}
</style>
