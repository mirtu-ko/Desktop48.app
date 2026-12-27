<script setup lang="ts">
// 精华消息弹层与按日期查看弹层共用的消息列表渲染组件。
// 统一处理图片预览索引（按消息 id 反查，避免同图出现两次时总跳到第一张）与「房主 / 成员」徽标口径。
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import PreviewImage from '@renderer/components/ui/PreviewImage.vue'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { isPlaceholderText } from '@renderer/utils/pocket-room-message'
import dayjs from 'dayjs'
import { computed } from 'vue'

const props = withDefaults(defineProps<{
  messages: PocketRoomMessageView[]
  variant: 'date' | 'essence'
  ownerName: string
  /** 当前房间房主 userId；提供时区分「房主」与串门「成员」，未传时回退「房主」 */
  ownerUserId?: number | string | null
}>(), {
  ownerUserId: null,
})

const imageEntries = computed(() => props.messages.filter(item => item.imageUrl))
const imageUrls = computed(() => imageEntries.value.map(item => item.imageUrl))
const imageMetas = computed(() => imageEntries.value.map(item => ({ nickname: item.nick, timestamp: item.msgTime })))
const imageIndexById = computed(() => {
  const map = new Map<string, number>()
  imageEntries.value.forEach((item, index) => map.set(item.id, index))
  return map
})

const prefix = computed(() => props.variant)

function formatTime(msgTime: number): string {
  if (!msgTime)
    return ''
  return props.variant === 'date'
    ? dayjs(msgTime).format('YYYY-MM-DD HH:mm')
    : dayjs(msgTime).format('MM-DD HH:mm')
}

function memberBadgeText(message: PocketRoomMessageView): string {
  if (props.ownerUserId === null || props.ownerUserId === undefined || props.ownerUserId === '')
    return '房主'
  return String(props.ownerUserId) === message.userId ? '房主' : '成员'
}

function showText(message: PocketRoomMessageView): boolean {
  if (props.variant === 'date')
    return !!message.text
  return !isPlaceholderText(message.text)
}
</script>

<template>
  <article
    v-for="(item, index) in messages"
    :key="item.id"
    :class="`${prefix}-item detail-pane-row`"
    :style="{ '--i': index }"
  >
    <img
      v-if="item.avatar"
      :class="`${prefix}-avatar`"
      :src="pocketAvatarUrl(item.avatar)"
      :alt="item.nick"
      referrerpolicy="no-referrer"
    >
    <span v-else :class="`${prefix}-avatar ${prefix}-avatar--fallback`">{{ item.nick.slice(0, 1) }}</span>

    <div :class="`${prefix}-body`">
      <div :class="`${prefix}-meta`">
        <span :class="[`${prefix}-nick`, { 'is-member': item.isMember }]">{{ item.nick }}</span>
        <span v-if="item.isMember" :class="`${prefix}-owner`">{{ memberBadgeText(item) }}</span>
        <span :class="`${prefix}-time`">{{ formatTime(item.msgTime) }}</span>
      </div>
      <p v-if="variant === 'date' && item.quote" class="date-quote">
        {{ item.quote.nick }}：{{ item.quote.text }}
      </p>
      <p
        v-if="showText(item)"
        :class="[`${prefix}-text`, { 'is-placeholder': variant === 'date' && isPlaceholderText(item.text) }]"
      >
        {{ item.text }}
      </p>
      <PreviewImage
        v-if="item.imageUrl"
        :class="`${prefix}-image`"
        :from="variant"
        :src="item.imageUrl"
        :image-width="item.imageWidth"
        :image-height="item.imageHeight"
        :preview-list="imageUrls"
        :initial-index="imageIndexById.get(item.id) ?? 0"
        :name-metas="imageMetas"
        :owner-name="ownerName"
        :max-width="variant === 'date' ? 260 : 300"
        :max-height="variant === 'date' ? 220 : 260"
      />
    </div>
  </article>
</template>

<style scoped lang="scss">
@use './room-dialog-shared' as shared;

@include shared.room-message-list(
  $prefix: date,
  $avatar-size: 30px,
  $font-size: var(--msg-font-sm),
  $meta-margin: 3px,
  $item-pad: 10px,
  $owner-height: 17px,
  $fallback-font-size: 12px,
  $empty-icon-color: color-mix(in srgb, var(--color-rooms) 62%, var(--el-text-color-secondary))
);

@include shared.room-message-list(
  $prefix: essence,
  $avatar-size: 36px,
  $font-size: var(--msg-font),
  $meta-margin: 4px,
  $item-pad: 12px 10px,
  $owner-height: 18px,
  $fallback-font-size: 13px,
  $empty-icon-color: color-mix(in srgb, var(--color-follow) 62%, var(--el-text-color-secondary))
);

.date-quote {
  margin: 0 0 4px;
  padding: 4px 7px;
  border-radius: var(--radius-sm);
  font-size: var(--msg-font-xs);
  line-height: 1.5;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  word-break: break-word;
}

.date-text.is-placeholder {
  color: var(--el-text-color-placeholder);
}

.date-image {
  display: block;
  max-width: min(260px, 100%);
  max-height: 220px;
  margin-top: 6px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--el-fill-color-light);
  cursor: zoom-in;
}

.essence-image {
  display: block;
  max-width: min(300px, 100%);
  max-height: 260px;
  margin-top: 8px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--el-fill-color-light);
  cursor: zoom-in;
}
</style>
