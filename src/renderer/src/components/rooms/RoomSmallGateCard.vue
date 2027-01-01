<script setup lang="ts">
// 小房间门禁卡片：暗号作答表单与不可作答门禁说明两种形态，支持普通居中门牌与只读预览底部紧凑输入行。
import type { PocketRoomGate, PocketRoomQuestion } from '@preload/ipc-contract'
import { Lock } from '@element-plus/icons-vue'
import { roomLoadErrorReason } from '@renderer/composables/rooms/use-room-load-feedback'
import { trackEvent } from '@renderer/utils/umami'
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  compact: boolean
  channelName: string
  preview: { text: string, starName: string, msgTime: number } | null
  gateNotice: PocketRoomGate | null
  retrySeconds: number
  question: PocketRoomQuestion | null
  questionLoading: boolean
  /** 复位键（成员 / 视图 / 频道 / 题目 / 账号变化时清空输入与报错） */
  resetKey: string
  unlockSmall: (answer: string) => Promise<{ ok: boolean, message?: string }>
}>()

const emit = defineEmits<{
  submittingChange: [busy: boolean]
  retry: []
}>()

const gateMessage = computed(() => roomLoadErrorReason(props.gateNotice?.message ?? ''))
const smallAnswer = ref('')
const smallSubmitting = ref(false)
const smallAnswerError = ref('')

watch(smallSubmitting, value => emit('submittingChange', value))

watch(() => props.resetKey, () => {
  smallAnswer.value = ''
  smallAnswerError.value = ''
  smallSubmitting.value = false
}, { flush: 'sync' })

const smallGateHint = computed(() => {
  const kind = props.gateNotice?.kind
  if (kind === 'chicken-leg')
    return '这是成员设置的小房间门槛，条件满足后可进入'
  if (kind === 'contribution')
    return '这是成员设置的小房间贡献 / 守护门槛；条件满足后可进入'
  if (kind === 'unknown')
    return '确认权限后可进入小房间'
  return '当前账号未通过该小房间的准入条件，本应用无法代为解锁'
})

async function submitSmallAnswer() {
  const answer = smallAnswer.value.trim()
  if (smallSubmitting.value || !answer)
    return
  smallSubmitting.value = true
  smallAnswerError.value = ''
  const result = await props.unlockSmall(answer)
  smallSubmitting.value = false
  trackEvent('room:unlock_small', { result: result.ok ? 'ok' : 'fail' })
  if (!result.ok) {
    smallAnswerError.value = result.message || '暗号不正确'
    return
  }
  smallAnswer.value = ''
}
</script>

<template>
  <div
    class="small-lock"
    :class="{ 'is-compact': compact }"
  >
    <div class="small-lock-card">
      <span class="small-lock-badge">
        <el-icon :size="compact ? 14 : 18">
          <Lock />
        </el-icon>
      </span>
      <p class="small-lock-title">
        {{ compact
          ? (questionLoading && !gateNotice && !question ? '正在确认入房权限…' : gateNotice ? '入房权限' : '入房暗号')
          : questionLoading ? '正在确认入房权限…' : `「${channelName || '小房间'}」${gateNotice ? '需要权限' : '需要暗号'}` }}
      </p>
      <div v-if="!compact && preview" class="small-lock-preview">
        <span class="small-lock-preview-head">
          <span class="small-lock-preview-tag">最新消息</span>
          <span v-if="preview.starName" class="small-lock-preview-nick">{{ preview.starName }}</span>
        </span>
        <span class="small-lock-preview-text">{{ preview.text }}</span>
      </div>
      <template v-if="gateNotice">
        <blockquote v-if="gateMessage" class="small-lock-question">
          {{ gateMessage }}
        </blockquote>
        <p class="small-lock-hint">
          {{ smallGateHint }}
        </p>
        <el-button size="small" :loading="questionLoading" :disabled="!!retrySeconds" @click="emit('retry')">
          {{ questionLoading ? '检查中…' : retrySeconds ? `${retrySeconds} 秒后重试` : '重新检查权限' }}
        </el-button>
      </template>
      <template v-else-if="question">
        <blockquote v-if="question.question" class="small-lock-question">
          {{ question.question }}
        </blockquote>
        <p v-else class="small-lock-hint">
          未取到暗号问题，可直接输入暗号
        </p>

        <div class="small-lock-form">
          <el-input
            v-model="smallAnswer"
            placeholder="输入暗号"
            clearable
            autofocus
            :disabled="smallSubmitting"
            @input="smallAnswerError = ''"
            @keyup.enter="submitSmallAnswer"
          />
          <el-button
            type="primary"
            :loading="smallSubmitting"
            @click="submitSmallAnswer"
          >
            进入
          </el-button>
        </div>

        <p v-if="smallAnswerError" class="small-lock-error">
          {{ smallAnswerError }}
        </p>
      </template>
      <template v-else-if="!questionLoading">
        <p class="small-lock-hint">
          暂时无法确认入房权限
        </p>
        <el-button size="small" :disabled="!!retrySeconds" @click="emit('retry')">
          {{ retrySeconds ? `${retrySeconds} 秒后重试` : '重新检查权限' }}
        </el-button>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.small-lock {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  min-height: 0;
  padding: 24px;
  overflow-y: auto;
}

.small-lock.is-compact {
  order: 1;
  flex: none;
  padding: fluid(8px, 10px) var(--chat-pad-x) calc(fluid(8px, 10px) + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--el-border-color-lighter);

  .small-lock-card {
    flex-flow: row wrap;
    gap: 6px;
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    box-shadow: none;
    text-align: left;
  }

  .small-lock-badge {
    width: auto;
    height: auto;
    color: var(--color-rooms);
    background: none;
  }

  .small-lock-title {
    font-size: 12px;
    color: var(--color-rooms);
  }

  .small-lock-question {
    flex: 1 1 180px;
    padding: 0;
    border: 0;
    background: none;
  }

  .small-lock-hint {
    flex: 1 1 180px;
  }

  .small-lock-form {
    flex: 1 1 300px;
    min-width: min(240px, 100%);
    max-width: 480px;
  }

  .small-lock-error {
    flex-basis: 100%;
  }
}

.small-lock-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  width: min(340px, 100%);
  padding: 26px 22px 22px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-lg);
  background: var(--el-bg-color);
  box-shadow: 0 8px 28px rgb(0 0 0 / 6%);
  text-align: center;
}

.small-lock-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  color: var(--el-color-warning);
  background: var(--el-color-warning-light-9);
}

.small-lock-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--el-text-color-primary);
}

.small-lock-question {
  box-sizing: border-box;
  width: 100%;
  margin: 0;
  padding: 9px 12px;
  border-left: 3px solid var(--el-color-warning-light-3);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--el-text-color-primary);
  background: var(--el-fill-color-light);
  text-align: left;
  overflow-wrap: anywhere;
}

.small-lock-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-text-color-placeholder);
  overflow-wrap: anywhere;
}

.small-lock-form {
  display: flex;
  gap: 8px;
  width: 100%;

  .el-input {
    flex: 1;
  }
}

.small-lock-preview {
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-sizing: border-box;
  width: 100%;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  background: var(--el-fill-color-lighter);
  text-align: left;
}

.small-lock-preview-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  line-height: 1.4;
}

.small-lock-preview-tag {
  flex: none;
  color: var(--color-rooms);
  font-weight: 600;
}

.small-lock-preview-nick {
  overflow: hidden;
  min-width: 0;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.small-lock-preview-text {
  display: -webkit-box;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-regular);
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.small-lock-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-color-danger);
  overflow-wrap: anywhere;
}
</style>
