<script setup lang="ts">
import type { FavoriteTrack } from '@common/album-favorites'
import { Close } from '@element-plus/icons-vue'
import CoverImage from '@renderer/components/ui/CoverImage.vue'
import FavoriteButton from '@renderer/components/ui/FavoriteButton.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import BaseSkeleton from '@renderer/components/ui/skeleton/BaseSkeleton.vue'
import { useAlbumFavorites } from '@renderer/composables/use-album-favorites'
import useAudioPlayerStore from '@renderer/stores/audio-player'
import { favoriteTotalSeconds } from '@renderer/utils/album-favorites'
import { formatMediaTime } from '@renderer/utils/time-format'
import { computed } from 'vue'

/**
 * 收藏面板：左下角胶囊与播放条共用的唯一列表视图。
 * 结构为「合计 + 操作 → 正在播放 → 收藏列表」；列表排除正在播放那首，按快照渲染。
 */
const emit = defineEmits<{ close: [], openAlbum: [sid: string] }>()

const {
  items,
  count,
  ready,
  loadFailed,
  isFavorited,
  toggleFromAudio,
  unfavorite,
  playFavorite,
  playAllFavorites,
  clearAllFavorites,
  retryLoad,
} = useAlbumFavorites()
const { currentTrack, playing, isBroken } = useAudioPlayerStore()

const list = computed(() => items.value.filter(favorite => favorite.key !== currentTrack.value?.key))
const totalText = computed(() => {
  const total = favoriteTotalSeconds(items.value)
  return total > 0 ? formatMediaTime(total) : ''
})
const currentFavorited = computed(() => (currentTrack.value ? isFavorited(currentTrack.value.key) : false))

function onToggleCurrent() {
  if (currentTrack.value)
    void toggleFromAudio(currentTrack.value, 'panel')
}

function onUnfavorite(favorite: FavoriteTrack) {
  void unfavorite(favorite)
}

function onPlay(favorite: FavoriteTrack) {
  if (isBroken(favorite.url))
    return
  playFavorite(favorite)
}
</script>

<template>
  <section class="fav-panel frosted-surface" aria-label="我的收藏">
    <header class="fav-panel__head">
      <MediaIcon name="starFilled" :size="15" class="fav-panel__mark" />
      <span class="fav-panel__title">我的收藏</span>
      <span class="fav-panel__meta">
        {{ count }} 首<template v-if="totalText"> · {{ totalText }}</template>
      </span>
      <button type="button" class="fav-panel__close" title="关闭" aria-label="关闭收藏面板" @click="emit('close')">
        <el-icon :size="14">
          <Close />
        </el-icon>
      </button>
    </header>

    <div class="fav-panel__actions">
      <button
        type="button"
        class="fav-action fav-action--primary"
        :disabled="!count"
        @click="playAllFavorites(false)"
      >
        <MediaIcon name="playFilled" :size="12" />
        <span>播放全部</span>
      </button>
      <button type="button" class="fav-action" :disabled="!count" @click="playAllFavorites(true)">
        <MediaIcon name="shuffle" :size="12" />
        <span>随机</span>
      </button>
      <button type="button" class="fav-action fav-action--danger" :disabled="!count" @click="clearAllFavorites">
        清空
      </button>
    </div>

    <div v-if="loadFailed" class="fav-panel__empty" role="alert">
      <MediaIcon name="star" :size="26" />
      <p>收藏列表读取失败</p>
      <span>磁盘上的收藏未被修改，请重试</span>
      <button type="button" class="fav-action fav-action--primary fav-panel__retry" @click="retryLoad">
        重试
      </button>
    </div>

    <div v-else-if="!ready" class="fav-panel__loading" aria-busy="true">
      <BaseSkeleton
        v-for="placeholder in 3"
        :key="placeholder"
        width="100%"
        height="36px"
        radius="var(--radius-md)"
      />
    </div>

    <div v-else class="fav-panel__body">
      <div v-if="currentTrack" class="fav-now">
        <div class="fav-now__label">
          <span class="eq" :class="{ paused: !playing }"><i /><i /><i /></span>
          <span>正在播放</span>
        </div>
        <div class="fav-row fav-row--now">
          <CoverImage class="fav-row__cover" :src="currentTrack.cover" :alt="currentTrack.name" loading="lazy" />
          <div class="fav-row__main">
            <div class="fav-row__name ellipsis" :title="currentTrack.name">
              {{ currentTrack.name }}
            </div>
            <div class="fav-row__sub ellipsis">
              <button type="button" class="fav-row__album" @click="emit('openAlbum', currentTrack.sid)">
                {{ currentTrack.albumTitle }}
              </button>
              <span> · {{ currentTrack.singer }}</span>
            </div>
          </div>
          <FavoriteButton :active="currentFavorited" @toggle="onToggleCurrent" />
        </div>
      </div>

      <div v-if="!items.length" class="fav-panel__empty">
        <MediaIcon name="star" :size="26" />
        <p>还没有收藏的曲目</p>
        <span>在专辑详情或播放列表点 ☆ 收藏喜欢的歌</span>
      </div>

      <div v-else-if="list.length" class="fav-list">
        <div
          v-for="favorite in list"
          :key="favorite.key"
          class="fav-row"
          :class="{ 'is-broken': isBroken(favorite.url) }"
          :title="isBroken(favorite.url) ? `${favorite.name}（音频不可用）` : favorite.name"
          @click="onPlay(favorite)"
        >
          <CoverImage class="fav-row__cover" :src="favorite.cover" :alt="favorite.name" loading="lazy" />
          <div class="fav-row__main">
            <div class="fav-row__name ellipsis">
              {{ favorite.name }}
            </div>
            <div class="fav-row__sub ellipsis">
              <button type="button" class="fav-row__album" @click.stop="emit('openAlbum', favorite.sid)">
                {{ favorite.albumTitle || '未知专辑' }}
              </button>
              <span v-if="favorite.singer"> · {{ favorite.singer }}</span>
            </div>
          </div>
          <span class="fav-row__time">{{ favorite.time || '--:--' }}</span>
          <FavoriteButton :active="true" size="sm" @toggle="onUnfavorite(favorite)" />
        </div>
      </div>

      <div v-else class="fav-panel__only-current">
        正在播放的这首已收藏，暂无其它曲目
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.fav-panel {
  --glass-fill: color-mix(in srgb, var(--el-bg-color) 92%, transparent);
  display: flex;
  flex-direction: column;
  width: min(360px, calc(100vw - 32px));
  max-height: min(460px, calc(100vh - 160px));
  border: 1px solid color-mix(in srgb, var(--brand-primary) 18%, var(--el-border-color-lighter));
  border-radius: var(--radius-lg);
  box-shadow:
    0 12px 32px -10px rgba(var(--brand-rgb), 0.18),
    var(--shadow-lg),
    var(--glass-lip);
  overflow: hidden;
}

/* ===== 头部：标题 / 合计 / 关闭 ===== */
.fav-panel__head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 11px 12px 8px;
}

.fav-panel__mark {
  color: var(--color-albums);
}

.fav-panel__title {
  font-size: 13px;
  font-weight: 700;
  color: var(--el-text-color-primary);
}

.fav-panel__meta {
  min-width: 0;
  overflow: hidden;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.fav-panel__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 22px;
  height: 22px;
  margin-left: auto;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  transition:
    background-color 0.18s ease,
    color 0.18s ease;

  &:hover {
    background: color-mix(in srgb, var(--el-text-color-primary) 8%, transparent);
    color: var(--el-text-color-primary);
  }
}

/* ===== 操作行 ===== */
.fav-panel__actions {
  display: flex;
  gap: 6px;
  padding: 0 10px 9px;
}

.fav-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, var(--brand-primary) 22%, transparent);
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--brand-primary) 8%, var(--el-bg-color));
  color: var(--brand-primary);
  font-family: inherit;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color 0.18s ease,
    border-color 0.18s ease,
    color 0.18s ease,
    transform 0.12s ease;

  &:hover:not(:disabled) {
    border-color: transparent;
    background: var(--gradient-brand);
    color: #fff;
  }

  &:active:not(:disabled) {
    transform: scale(0.95);
  }

  &:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  &.fav-action--primary {
    border-color: transparent;
    background: var(--gradient-brand);
    color: #fff;
    box-shadow: var(--shadow-glow);
  }

  &.fav-action--danger {
    margin-left: auto;
    border-color: color-mix(in srgb, var(--el-color-danger) 24%, transparent);
    background: transparent;
    color: var(--el-color-danger);

    &:hover:not(:disabled) {
      background: var(--el-color-danger);
      color: #fff;
    }
  }
}

/* ===== 列表 ===== */
.fav-panel__body {
  flex: 1;
  min-height: 0;
  padding-bottom: 6px;
  overflow-y: auto;
}

.fav-now {
  padding: 0 6px 4px;
}

.fav-now__label {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 6px 3px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--el-text-color-placeholder);
}

.fav-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 2px 6px 0;
}

.fav-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 6px;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background-color 0.18s ease;

  &:hover {
    background: color-mix(in srgb, var(--brand-primary) 7%, transparent);
  }

  &.is-broken {
    opacity: 0.45;
    cursor: not-allowed;

    &:hover {
      background: transparent;
    }
  }

  /* 正在播放行不响应整行点击 */
  &.fav-row--now {
    background: color-mix(in srgb, var(--brand-primary) 6%, transparent);
    cursor: default;

    &:hover {
      background: color-mix(in srgb, var(--brand-primary) 6%, transparent);
    }
  }
}

.fav-row__cover {
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--el-fill-color-light);
}

.fav-row__main {
  flex: 1;
  min-width: 0;
}

.fav-row__name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.fav-row__sub {
  margin-top: 2px;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

/* 专辑名可点（跳详情），不抢整行播放语义 */
.fav-row__album {
  display: inline;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;

  &:hover {
    color: var(--brand-primary);
    text-decoration: underline;
  }
}

.fav-row__time {
  flex: none;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

/* ===== 空态 / 加载 / 只有一首 ===== */
.fav-panel__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 26px 16px 30px;
  color: var(--el-text-color-placeholder);
  text-align: center;

  p {
    margin: 2px 0 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--el-text-color-regular);
  }

  span {
    font-size: 11px;
  }
}

.fav-panel__retry {
  margin-top: 4px;
}

.fav-panel__loading {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 10px 12px;
}

.fav-panel__only-current {
  padding: 10px 12px 14px;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
  text-align: center;
}

@media (prefers-reduced-motion: reduce) {
  .fav-action:active:not(:disabled) {
    transform: none;
  }
}
</style>
