<script setup lang="ts">
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { Close, StarFilled } from '@element-plus/icons-vue'
// 房间精华消息弹层：置顶消息完整列表（msgTime 倒序；数据与翻页在父级 use-pocket-rooms）。
// 外壳 / 标题头 / 滚动列复用 app.scss 的「详情卡片共用」；图片预览与下载走 PreviewImage（与消息流同一套工具条）。
// 本组件只做展示与「加载更早」上抛。
import PreviewImage from '@renderer/components/ui/PreviewImage.vue'
import { isPlaceholderText } from '@renderer/utils/pocket-room-message'
import Tools from '@renderer/utils/tools'
import dayjs from 'dayjs'
import { computed } from 'vue'

const props = defineProps<{
  modelValue: boolean
  messages: PocketRoomMessageView[]
  loading: boolean
  /** 翻页到底：true 时底部按钮换成「没有更多了」 */
  exhausted: boolean
  /** 房主名：仅透传给 PreviewImage 做埋点，不参与展示 */
  roomName?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'loadMore': []
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

/** 头像 URL：口袋扩展给的是相对/完整路径混杂，统一过 sourceUrl */
function avatarUrl(avatar: string) {
  return avatar ? Tools.sourceUrl(avatar) : ''
}

/** 条目时刻（MM-DD HH:mm） */
function shortTime(msgTime: number) {
  return msgTime ? dayjs(msgTime).format('MM-DD HH:mm') : ''
}

/** 精华图片列表（保持列表序）：点开任一张后可在精华图片范围内左右切换 */
const essenceImageUrls = computed(() =>
  props.messages
    .filter(item => item.imageUrl)
    .map(item => item.imageUrl as string),
)

/** 与 essenceImageUrls 严格同序，供预览左右切换时按 activeIndex 取名（下载命名用） */
const essenceImageMetas = computed(() =>
  props.messages
    .filter(item => item.imageUrl)
    .map(item => ({ nickname: item.nick, timestamp: item.msgTime })),
)
</script>

<template>
  <el-dialog
    v-model="visible"
    class="detail-card-dialog essence-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    align-center
    append-to-body
  >
    <div class="detail-card essence-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="detail-pane-title">精华消息</span>
          <span class="detail-pane-sub">{{ messages.length }} 条</span>
          <span class="essence-hint">房间置顶 · 按时间倒序</span>
        </div>

        <div v-if="messages.length" class="essence-list detail-scroll">
          <article
            v-for="(item, index) in messages"
            :key="item.id"
            class="essence-item detail-pane-row"
            :style="{ '--i': index }"
          >
            <img
              v-if="item.avatar"
              class="essence-avatar"
              :src="avatarUrl(item.avatar)"
              :alt="item.nick"
              referrerpolicy="no-referrer"
            >
            <span v-else class="essence-avatar essence-avatar--fallback">{{ item.nick.slice(0, 1) }}</span>

            <div class="essence-body">
              <div class="essence-meta">
                <span class="essence-nick" :class="{ 'is-member': item.isMember }">{{ item.nick }}</span>
                <span v-if="item.isMember" class="essence-owner">房主</span>
                <span class="essence-time">
                  {{ shortTime(item.msgTime) }}
                </span>
              </div>

              <!-- 媒体消息的正文只是「[图片消息]」这类占位，有图时不再重复一行 -->
              <p v-if="!isPlaceholderText(item.text)" class="essence-text">
                {{ item.text }}
              </p>

              <PreviewImage
                v-if="item.imageUrl"
                class="essence-image"
                from="essence"
                :src="item.imageUrl"
                :image-width="item.imageWidth"
                :image-height="item.imageHeight"
                :preview-list="essenceImageUrls"
                :initial-index="essenceImageUrls.indexOf(item.imageUrl)"
                :name-metas="essenceImageMetas"
                :owner-name="roomName ?? ''"
                :max-width="300"
                :max-height="260"
              />
            </div>
          </article>
        </div>

        <div v-else class="essence-empty">
          <el-icon :size="26">
            <StarFilled />
          </el-icon>
          <p>{{ loading ? '正在加载精华消息…' : '这个房间还没有精华消息' }}</p>
          <p class="essence-empty-hint">
            房主或管理员设为精华的消息会出现在这里
          </p>
        </div>

        <div v-if="messages.length" class="essence-foot">
          <el-button
            v-if="!exhausted"
            size="small"
            :loading="loading"
            @click="emit('loadMore')"
          >
            加载更早的精华
          </el-button>
          <span v-else class="essence-end">没有更多了</span>
        </div>
      </div>

      <button class="detail-close" title="关闭" @click="visible = false">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
@use './room-dialog-shared' as shared;

/* 消息列表配方与按日期弹层共用（room-dialog-shared）：本弹层头像 36px、正文字号基准档，
   空态图标走关注金（--color-follow），行距比日期弹层略松 */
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

/* 列表自持滚动，撑满标题头与底部翻页条之间的空间 */
.essence-list {
  flex: 1;
  padding: 6px 10px 14px;
}

/* 图片可点开全屏预览（PreviewImage 内置 viewer），与消息流一样给 zoom-in 光标 */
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

/* 底部翻页条：固定在栏底，列表再长也不用来回滚到底找按钮 */
.essence-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 10px;
  border-top: 1px solid var(--el-border-color-extra-light);
}
</style>
