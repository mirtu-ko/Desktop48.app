<script setup lang="ts">
import type { PocketRoomMessageScope } from '@renderer/composables/rooms/types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { MESSAGE_FONT_TIERS } from '@common/app-config'
import { Calendar, StarFilled } from '@element-plus/icons-vue'
import { messageFontSize, setMessageFontSize } from '@renderer/stores/message-font'
import { computed } from 'vue'

const props = defineProps<{
  essenceMessages: readonly PocketRoomMessageView[]
  smallLocked: boolean
  scopeSwitchDisabled: boolean
}>()
const emit = defineEmits<{ openDate: [], openEssence: [] }>()
const messageScope = defineModel<PocketRoomMessageScope>('scope', { required: true })
const newestEssence = computed(() => props.essenceMessages[0] ?? null)
const essenceSummary = computed(() => newestEssence.value?.text || (newestEssence.value ? '[消息]' : ''))
const essenceBarTitle = computed(() => newestEssence.value
  ? `查看精华 · ${newestEssence.value.nick}：${essenceSummary.value}`
  : '查看房间精华消息')

const messageFontLabel = computed(
  () => MESSAGE_FONT_TIERS.find(tier => tier.value === messageFontSize.value)?.label ?? '标准',
)
</script>

<template>
  <div class="chat-tools">
    <button
      v-if="!smallLocked && newestEssence"
      type="button"
      class="essence-bar"
      :title="essenceBarTitle"
      @click="emit('openEssence')"
    >
      <span class="essence-tag">
        <el-icon :size="11"><StarFilled /></el-icon>
        精华
      </span>
      <span class="essence-bar-nick">{{ newestEssence.nick }}：</span>
      <span class="essence-bar-text">{{ essenceSummary }}</span>
      <span v-if="essenceMessages.length > 1" class="essence-bar-count">{{ essenceMessages.length }}</span>
    </button>
    <button
      v-if="!smallLocked"
      type="button"
      class="date-jump-btn"
      aria-label="按日期查看历史消息"
      title="按日期查看历史消息"
      @click="emit('openDate')"
    >
      <el-icon :size="12">
        <Calendar />
      </el-icon>
      <span class="tool-label">按日期</span>
    </button>
    <el-popover
      placement="bottom-end"
      :width="168"
      trigger="click"
      popper-class="msg-font-popper"
    >
      <template #reference>
        <button
          type="button"
          class="font-btn"
          :aria-label="`消息字号：${messageFontLabel}`"
          :title="`消息字号：${messageFontLabel}，点击切换`"
        >
          <span class="font-btn-sample">Aa</span>
          <span class="tool-label">{{ messageFontLabel }}</span>
        </button>
      </template>
      <div class="msg-font-menu" role="radiogroup" aria-label="消息字号">
        <button
          v-for="tier in MESSAGE_FONT_TIERS"
          :key="tier.value"
          type="button"
          role="radio"
          class="msg-font-item"
          :class="{ 'is-active': messageFontSize === tier.value }"
          :aria-checked="messageFontSize === tier.value"
          @click="setMessageFontSize(tier.value)"
        >
          <span class="msg-font-sample" :style="{ fontSize: `${tier.px}px` }">Aa</span>
          <span class="msg-font-name">{{ tier.label }}</span>
          <span class="msg-font-px">{{ tier.px }}px</span>
        </button>
      </div>
    </el-popover>
    <div class="scope-tabs" role="group" aria-label="消息范围">
      <button
        type="button"
        class="scope-tab"
        :class="{ 'is-active': messageScope === 'member' }"
        :aria-pressed="messageScope === 'member'"
        :disabled="scopeSwitchDisabled"
        title="查看该成员的发言，保留自己发送的消息"
        @click="messageScope = 'member'"
      >
        只看成员
      </button>
      <button
        type="button"
        class="scope-tab"
        :class="{ 'is-active': messageScope === 'all' }"
        :aria-pressed="messageScope === 'all'"
        :disabled="scopeSwitchDisabled"
        title="全部消息：包含粉丝发言、回复与其他成员串门；切换后重新拉取"
        @click="messageScope = 'all'"
      >
        全部消息
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;
@use './room-tokens' as *;

.chat-tools {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-end;
  gap: fluid(8px, 12px);
  padding: fluid(6px, 10px) var(--chat-pad-x) 0;
}

.essence-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  min-width: 0;
  max-width: min(520px, 66%);
  margin-right: auto;
  padding: 4px 10px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-regular);
  background: color-mix(in srgb, var(--color-follow) 16%, var(--el-fill-color-light));
  cursor: pointer;
  transition: background-color 0.15s ease;

  &:hover {
    background: color-mix(in srgb, var(--color-follow) 26%, var(--el-fill-color-light));
  }
}

.essence-tag {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
  font-weight: 600;
  color: color-mix(in srgb, var(--color-follow) 62%, var(--ink-deep));
}

.essence-bar-nick {
  flex: 0 1 auto;
  overflow: hidden;
  min-width: 0;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.essence-bar-text {
  overflow: hidden;
  min-width: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.essence-bar-count {
  flex: none;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  color: var(--el-text-color-secondary);
  background: var(--el-bg-color);
}

.scope-tabs {
  @extend %segmented;
}

.scope-tab:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.scope-tab {
  @extend %pill-tab;

  flex: none;
  white-space: nowrap;

  &:hover {
    color: var(--el-text-color-primary);
  }

  &.is-active {
    font-weight: 600;
    color: var(--el-text-color-primary);
    background: var(--el-bg-color);
    box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
  }
}

.main-chat[data-bg-tone='dark'] .scope-tab.is-active {
  box-shadow:
    0 1px 3px rgb(0 0 0 / 35%),
    inset 0 0 0 1px rgb(255 255 255 / 16%);
}

.date-jump-btn,
.font-btn {
  @extend %pill-tab;

  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  background: var(--el-fill-color-light);

  &:hover {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--color-rooms) 18%, var(--el-fill-color-light));
  }
}

.font-btn {
  gap: 5px;
}

.font-btn-sample {
  font-size: var(--msg-font-sm);
  font-weight: 600;
  line-height: 1;
}

@container (max-width: 620px) {
  .tool-label {
    display: none;
  }

  .date-jump-btn,
  .font-btn {
    padding: 3px 8px;
  }
}

@container (max-width: 520px) {
  .essence-bar-nick,
  .essence-bar-text {
    display: none;
  }
}

.msg-font-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.msg-font-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: var(--radius-xs);
  font-family: inherit;
  font-size: var(--msg-font-2xs);
  color: var(--el-text-color-regular);
  text-align: left;
  background: none;
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color-light);
  }

  &.is-active {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  }
}

.msg-font-sample {
  flex: none;
  width: 26px;
  font-weight: 600;
  line-height: 1.3;
}

.msg-font-name {
  flex: 1;
}

.msg-font-px {
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.msg-font-item.is-active .msg-font-px {
  color: inherit;
}
</style>
