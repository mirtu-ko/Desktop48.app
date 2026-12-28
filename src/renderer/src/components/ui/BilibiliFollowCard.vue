<script setup lang="ts">
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import { computed, ref } from 'vue'

const props = defineProps<{
  room: BilibiliFollowedRoom
}>()

const coverFailed = ref(false)
const avatarFailed = ref(false)

const coverSrc = computed(() => props.room.cover || props.room.face)
const avatarSrc = computed(() => props.room.face)
const fallbackInitial = computed(() => (props.room.uname || props.room.title || 'B').slice(0, 1))

function formatOnline(num: number): string {
  if (!Number.isFinite(num) || num <= 0)
    return ''
  if (num >= 100_000_000)
    return `${(num / 100_000_000).toFixed(1).replace(/\.0$/, '')}亿`
  if (num >= 10_000)
    return `${(num / 10_000).toFixed(1).replace(/\.0$/, '')}万`
  return String(Math.floor(num))
}
</script>

<template>
  <div class="bili-card">
    <div class="bili-cover">
      <img
        v-if="coverSrc && !coverFailed"
        :src="coverSrc"
        :alt="room.title || room.uname"
        referrerpolicy="no-referrer"
        loading="lazy"
        @error="coverFailed = true"
      >
      <div v-else class="bili-cover-fallback">
        {{ room.title || room.uname }}
      </div>
      <span class="bili-live-tag">直播中</span>
      <span v-if="formatOnline(room.online)" class="bili-online">
        {{ formatOnline(room.online) }}
      </span>
    </div>
    <div class="bili-info">
      <div class="bili-avatar">
        <img
          v-if="avatarSrc && !avatarFailed"
          :src="avatarSrc"
          :alt="room.uname"
          referrerpolicy="no-referrer"
          loading="lazy"
          @error="avatarFailed = true"
        >
        <span v-else>{{ fallbackInitial }}</span>
      </div>
      <div class="bili-text">
        <h3 class="bili-title ellipsis">
          {{ room.title || room.uname }}
        </h3>
        <div class="bili-meta">
          <span class="bili-uname ellipsis">{{ room.uname }}</span>
          <span v-if="room.areaName" class="bili-area">{{ room.areaName }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.bili-card {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-md, 12px);
  background: var(--el-bg-color-overlay, var(--el-bg-color));
}

.bili-cover {
  position: relative;
  width: 100%;
  padding-top: 48%;
  overflow: hidden;
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #00a1d6 12%, var(--el-bg-color)) 0%,
    color-mix(in srgb, #00a1d6 4%, var(--el-bg-color)) 100%
  );
}

.bili-cover img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.bili-cover-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px 16px;
  color: var(--el-text-color-secondary);
  font-size: 15px;
  line-height: 1.4;
  text-align: center;
  word-break: break-all;
}

.bili-live-tag {
  position: absolute;
  bottom: 10px;
  left: 10px;
  z-index: 1;
  padding: 3px 8px;
  border-radius: var(--radius-xs, 4px);
  background: #00a1d6;
  color: #fff;
  font-size: 12px;
  line-height: 1.2;
}

.bili-online {
  position: absolute;
  right: 8px;
  bottom: 8px;
  z-index: 1;
  padding: 3px 8px;
  border-radius: var(--radius-xs, 4px);
  background: rgba(0, 0, 0, 70%);
  color: #fff;
  font-size: 13px;
  line-height: 1;
  backdrop-filter: blur(4px);
}

.bili-info {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 10px 12px;
}

.bili-avatar {
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  overflow: hidden;
  border-radius: 50%;
  background: #00a1d6;
  color: #fff;
  font-size: 15px;
  font-weight: 600;
  line-height: 36px;
  text-align: center;
}

.bili-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.bili-text {
  flex: 1;
  min-width: 0;
}

.bili-title {
  margin: 0 0 4px;
  color: var(--el-text-color-primary);
  font-size: 15px;
  font-weight: 500;
}

.bili-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.bili-uname {
  min-width: 0;
}

.bili-area {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-xs, 4px);
  background: var(--el-fill-color-light);
}
</style>
