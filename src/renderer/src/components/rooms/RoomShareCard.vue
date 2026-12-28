<script setup lang="ts">
import { Link, TopRight } from '@element-plus/icons-vue'

/**
 * 网页分享卡（SHARE_WEB）：标题 + 摘要 + 方形缩略图，整卡是外链。
 *
 * 目标只接受归一层校验过的 http/https 链接；空链接降级为只读卡片。
 * 点击经主进程 `openShareWeb`：h5.48.cn 走带 dsbridge 注入的应用内窗口（不然 Chrome 缺 token），
 * 其他外链仍交系统浏览器。
 */
const props = defineProps<{
  /** 封面直链；空串回退链接图标 */
  cover: string
  /** 分享标题（已剥掉归一层加的 [分享] 前缀）；空则用摘要 / 兜底文案 */
  title: string
  /** 分享摘要；空串不渲染 */
  desc: string
  /** 外链目标；空串 = 只读不可点 */
  url: string
}>()

const emit = defineEmits<{ open: [] }>()

function openCard() {
  if (props.url)
    emit('open')
}
</script>

<template>
  <component
    :is="url ? 'button' : 'div'"
    class="msg-share"
    :class="{ 'is-clickable': !!url }"
    :type="url ? 'button' : undefined"
    :title="url ? '打开网页' : undefined"
    :aria-label="url ? `打开网页：${title || desc || '分享'}` : undefined"
    @click="openCard"
  >
    <span class="msg-share-body">
      <span class="msg-share-title">{{ title || desc || '网页分享' }}</span>
      <span v-if="desc && title" class="msg-share-desc">{{ desc }}</span>
      <span class="msg-share-foot">
        <el-icon :size="11">
          <Link />
        </el-icon>
        <span>网页分享</span>
        <span v-if="url" class="msg-share-action">
          打开网页
          <el-icon :size="11">
            <TopRight />
          </el-icon>
        </span>
      </span>
    </span>
    <span class="msg-share-cover">
      <img
        v-if="cover"
        class="msg-share-cover-img"
        :src="cover"
        alt=""
        loading="lazy"
        referrerpolicy="no-referrer"
      >
      <span v-else class="msg-share-cover-ph">
        <el-icon :size="22">
          <Link />
        </el-icon>
      </span>
    </span>
  </component>
</template>

<style scoped lang="scss">
.msg-share {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 280px;
  max-width: 100%;
  padding: 10px 10px 10px 12px;
  border: none;
  border-radius: var(--radius-sm);
  font: inherit;
  text-align: left;
  color: inherit;
  text-decoration: none;
  background: var(--el-bg-color);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
  transition:
    box-shadow 0.18s ease,
    transform 0.18s ease;

  &.is-clickable {
    cursor: pointer;

    &:hover {
      box-shadow:
        inset 0 0 0 1px color-mix(in srgb, var(--color-rooms) 35%, transparent),
        0 4px 14px color-mix(in srgb, var(--color-rooms) 10%, transparent);

      .msg-share-title {
        color: color-mix(in srgb, var(--color-rooms) 70%, var(--ink-deep));
      }

      .msg-share-cover-img {
        transform: scale(1.05);
      }

      .msg-share-action {
        color: color-mix(in srgb, var(--color-rooms) 70%, var(--ink-deep));
        transform: translateX(1px);
      }
    }

    &:focus-visible {
      outline: 2px solid color-mix(in srgb, var(--color-rooms) 60%, transparent);
      outline-offset: 1px;
    }
  }
}

.msg-share-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.msg-share-title {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  font-size: var(--msg-font-sm, 12px);
  font-weight: 600;
  line-height: 1.45;
  word-break: break-word;
  color: var(--el-text-color-primary);
  transition: color 0.18s ease;
}

.msg-share-desc {
  overflow: hidden;
  font-size: var(--msg-font-xs, 11px);
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-secondary);
}

.msg-share-foot {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
  font-size: var(--msg-font-2xs, 10px);
  line-height: 1.4;
  color: var(--el-text-color-placeholder);
}

.msg-share-action {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  margin-left: auto;
  color: var(--el-text-color-secondary);
  transition:
    color 0.18s ease,
    transform 0.18s ease;
}

.msg-share-cover {
  position: relative;
  flex: none;
  width: 64px;
  height: 64px;
  overflow: hidden;
  border-radius: var(--radius-xs);
  background: var(--el-fill-color-light);
}

.msg-share-cover-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.25s ease;
}

.msg-share-cover-ph {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  color: #fff;
  background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 70%, #fff), var(--color-rooms));
}

@media (prefers-reduced-motion: reduce) {
  .msg-share,
  .msg-share-title,
  .msg-share-action,
  .msg-share-cover-img {
    transition: none;
  }
}
</style>
