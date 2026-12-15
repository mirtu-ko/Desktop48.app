<script setup lang="ts">
import type { PocketServerDetail } from '@preload/ipc-contract'
import { Calendar, ChatDotRound, Trophy, User } from '@element-plus/icons-vue'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { computed, ref, watch } from 'vue'

/** 右侧频道资料卡：封面大图 + server 名称/成员/守护统计 + 当前访客的关注/守护天数 */
const props = withDefaults(defineProps<{
  server: PocketServerDetail | null
  loading?: boolean
}>(), {
  loading: false,
})

const coverFailed = ref(false)

const coverUrl = computed(() => pocketAvatarUrl(props.server?.serverBgWallImg || ''))
watch(coverUrl, () => {
  coverFailed.value = false
})

const serverName = computed(() => props.server?.serverName || '当前频道')
/** 官方服务器（袋王 owner=63）不展示守护数和连续守护天数，与 App 保持一致 */
const isOfficialServer = computed(() => (props.server?.serverOwner || '').trim() === '63')
const fansText = computed(() => props.server?.fansNum || '')
const guardText = computed(() => isOfficialServer.value ? '' : (props.server?.guardNum || ''))
const followDays = computed(() => props.server?.visitorFollowDays ?? '')
const guardDays = computed(() => isOfficialServer.value ? '' : (props.server?.visitorCardMonthDays ?? ''))
const showFollowDays = computed(() => followDays.value !== '')
const showGuardDays = computed(() => guardDays.value !== '')
const showCover = computed(() => !!coverUrl.value && !coverFailed.value)
</script>

<template>
  <section class="channel-card" :class="{ 'is-loading': loading }" aria-label="频道资料">
    <template v-if="loading">
      <div class="channel-skeleton-hero" />
      <div class="channel-skeleton-footer">
        <span class="channel-skeleton-chip" />
        <span class="channel-skeleton-chip" />
      </div>
    </template>

    <template v-else>
      <div class="channel-hero" :class="{ 'has-image': showCover }">
        <el-image
          v-if="showCover"
          class="channel-cover-image"
          :src="coverUrl"
          fit="cover"
          :preview-src-list="[coverUrl]"
          preview-teleported
          hide-on-click-modal
          @error="coverFailed = true"
        />
        <div v-else class="channel-hero-empty">
          <el-icon :size="30">
            <ChatDotRound />
          </el-icon>
        </div>
        <div class="channel-hero-scrim" />
        <div class="channel-hero-top">
          <h4 class="channel-title ellipsis" :title="serverName">
            {{ serverName }}
          </h4>
          <div v-if="fansText || guardText" class="channel-stats">
            <span v-if="fansText" class="channel-stat" :title="`成员 ${fansText}`">
              <el-icon :size="13">
                <User />
              </el-icon>
              {{ fansText }}
            </span>
            <span v-if="guardText" class="channel-stat" :title="`守护 ${guardText}`">
              <el-icon :size="13">
                <Trophy />
              </el-icon>
              {{ guardText }}
            </span>
          </div>
        </div>
      </div>

      <div v-if="showFollowDays || showGuardDays" class="channel-footer">
        <span v-if="showFollowDays" class="channel-day channel-day--follow">
          <el-icon :size="12">
            <Calendar />
          </el-icon>
          关注 {{ followDays }} 天
        </span>
        <span v-if="showGuardDays" class="channel-day channel-day--guard">
          <el-icon :size="12">
            <Trophy />
          </el-icon>
          连续守护 {{ guardDays }} 天
        </span>
      </div>
    </template>
  </section>
</template>

<style scoped lang="scss">
.channel-card {
  flex: none;
  padding: 4px;
  overflow: hidden;
  border-radius: 18px;
  background:
    radial-gradient(
      120% 130% at 0% 0%,
      color-mix(in srgb, var(--color-rooms) 46%, var(--el-bg-color)) 0%,
      transparent 62%
    ),
    linear-gradient(
      135deg,
      color-mix(in srgb, var(--color-rooms) 40%, var(--el-bg-color)),
      color-mix(in srgb, #8f7cff 34%, var(--el-bg-color)) 55%,
      color-mix(in srgb, #79d6a0 38%, var(--el-bg-color))
    );
  box-shadow:
    0 12px 24px -18px color-mix(in srgb, var(--color-rooms) 65%, transparent),
    inset 0 0 0 1px rgb(255 255 255 / 26%);
}

.channel-hero {
  position: relative;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  border-radius: 14px 14px 10px 10px;
  background:
    radial-gradient(circle at 18% 18%, color-mix(in srgb, var(--color-rooms) 38%, transparent), transparent 55%),
    linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 26%, var(--el-fill-color)), var(--el-fill-color));
}

.channel-cover-image {
  display: block;
  width: 100%;
  height: 100%;
  cursor: zoom-in;
}

.channel-hero-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: color-mix(in srgb, var(--color-rooms) 55%, var(--el-text-color-secondary));
}

.channel-hero-scrim {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    linear-gradient(to bottom, rgb(0 0 0 / 40%) 0%, transparent 48%),
    linear-gradient(to top, rgb(0 0 0 / 32%) 0%, transparent 38%);
}

.channel-hero-top {
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 11px 0;
  pointer-events: none;
}

.channel-title {
  margin: 0;
  overflow: hidden;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
  color: #fff;
  text-overflow: ellipsis;
  white-space: nowrap;
  letter-spacing: 0.2px;
  text-shadow:
    0 1px 2px rgb(0 0 0 / 55%),
    0 2px 10px rgb(0 0 0 / 45%);
}

.channel-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.channel-stat {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  line-height: 1.2;
  color: rgb(255 255 255 / 92%);
  text-shadow: 0 1px 4px rgb(0 0 0 / 55%);
}

.channel-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  margin-top: 4px;
  padding: 8px 10px;
  border-radius: 10px 10px 14px 14px;
  font-size: 11px;
  line-height: 1.3;
  background: linear-gradient(
    90deg,
    color-mix(in srgb, var(--el-bg-color) 76%, transparent),
    color-mix(in srgb, var(--color-rooms) 12%, var(--el-bg-color) 76%)
  );
  box-shadow: inset 0 0 0 1px rgb(255 255 255 / 22%);
  backdrop-filter: blur(8px);
}

.channel-day {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.channel-day--follow {
  font-weight: 600;
  color: color-mix(in srgb, var(--color-rooms) 78%, var(--el-text-color-primary));
}

.channel-day--guard {
  font-weight: 600;
  color: color-mix(in srgb, #c07a2b 82%, var(--el-text-color-primary));
}

.channel-skeleton-hero {
  aspect-ratio: 16 / 9;
  border-radius: 14px 14px 10px 10px;
  background: color-mix(in srgb, var(--el-fill-color) 88%, transparent);
}

.channel-skeleton-footer {
  display: flex;
  gap: 6px;
  margin-top: 4px;
  padding: 9px 8px;
  border-radius: 10px 10px 14px 14px;
  background: color-mix(in srgb, var(--el-bg-color) 55%, transparent);
}

.channel-skeleton-chip {
  height: 18px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--el-fill-color) 88%, transparent);

  &:first-child {
    width: 46%;
  }

  &:last-child {
    width: 36%;
  }
}
</style>
