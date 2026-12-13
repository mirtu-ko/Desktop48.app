<script setup lang="ts">
import type { AlbumSong, MusicAlbum } from '@renderer/services/api-types'
import { Close, Headset, Link, Plus, ShoppingCart, VideoPlay } from '@element-plus/icons-vue'
import CoverImage from '@renderer/components/ui/CoverImage.vue'
import FavoriteButton from '@renderer/components/ui/FavoriteButton.vue'
import { useAlbumFavorites } from '@renderer/composables/use-album-favorites'
import { useAlbumPlayer } from '@renderer/composables/use-album-player'
import { playableCount, releaseDate, tagClass, tagLabel, totalTime, trackKey } from '@renderer/utils/album'
import { computed, onBeforeUnmount, onMounted } from 'vue'

/** 专辑详情卡片：左栏封面 / 黑胶 / 元信息 / 全部操作，右栏曲目列表独立滚动。播放规则见 composables/use-album-player */
const props = defineProps<{
  album: MusicAlbum | null
  /** 上一个 / 下一个专辑是否存在；不传则 ↑ / ↓ 不响应 */
  hasPrev?: boolean
  hasNext?: boolean
}>()
const emit = defineEmits<{
  close: []
  prev: []
  next: []
}>()

const {
  playing,
  isCurrentTrack,
  isBrokenTrack,
  playWholeAlbum,
  queueWholeAlbum,
  playFromAlbum,
  addSingle,
  openAlbumConcept,
  openAlbumShop,
} = useAlbumPlayer()

/** 收藏：曲目行右侧星标，点星不触发行播放（按钮内部已 stop） */
const { isFavorited, toggleFromSong } = useAlbumFavorites()

function onToggleFavorite(album: MusicAlbum, song: AlbumSong) {
  void toggleFromSong(album, song, 'detail')
}

const playable = computed(() => (props.album ? playableCount(props.album) : 0))
const duration = computed(() => (props.album ? totalTime(props.album) : ''))

/** 点击曲目：无音源 / 已失效的曲目不响应（置灰行的 cursor 只是提示，得真拦住） */
function onTrackClick(album: MusicAlbum, song: AlbumSong) {
  if (isBrokenTrack(song)) {
    return
  }
  playFromAlbum(album, song)
}

/** ===== 键盘：↑ / ↓ 切专辑，Esc 关闭由 el-dialog 自带 ===== */
function onKeydown(event: KeyboardEvent) {
  if (!props.album) {
    return
  }
  const target = event.target as HTMLElement | null
  if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) {
    return
  }
  // 曲目列表本身可滚动，↑ / ↓ 会被原生滚动吃掉：先 preventDefault 抢过来，列表滚动交给滚轮
  if (event.key === 'ArrowUp' && props.hasPrev) {
    event.preventDefault()
    emit('prev')
  }
  else if (event.key === 'ArrowDown' && props.hasNext) {
    event.preventDefault()
    emit('next')
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))

/** 关闭卡片（点击蒙版 / ESC / 关闭按钮） */
function onVisibilityChange(value: boolean) {
  if (!value) {
    emit('close')
  }
}
</script>

<template>
  <el-dialog
    class="detail-card-dialog"
    modal-class="detail-card-overlay"
    :model-value="!!album"
    :show-close="false"
    align-center
    append-to-body
    @update:model-value="onVisibilityChange"
  >
    <div v-if="album" :key="album.sid" class="detail-card">
      <div class="detail-side">
        <div class="side-bg" :style="{ backgroundImage: `url(${album.image})` }" />
        <div class="side-scrim" />

        <div class="detail-side-body detail-scroll">
          <div class="detail-side-inner">
            <div class="hero-cover">
              <div class="vinyl">
                <span class="vinyl-label" :style="{ backgroundImage: `url(${album.image})` }" />
              </div>
              <div class="cover-img">
                <CoverImage
                  class="cover-src media-fill"
                  :src="album.image"
                  :alt="album.title"
                >
                  <div class="cover-fallback">
                    <el-icon><Headset /></el-icon>
                  </div>
                </CoverImage>
              </div>
            </div>

            <h3 class="detail-side-title" :title="album.title">
              {{ album.title }}
            </h3>

            <div class="side-meta">
              <span class="album-tag" :class="tagClass(album.tag)">{{ tagLabel(album.tag) }}</span>
              <span class="ellipsis">{{ album.singer }}</span>
              <span class="meta-dot">·</span>
              <span>{{ releaseDate(album) }}</span>
            </div>

            <div class="detail-side-count">
              {{ playable }} 首可播放<template v-if="playable !== album.song.length">
                （共 {{ album.song.length }} 首）
              </template>
              <template v-if="duration">
                · {{ duration }}
              </template>
            </div>

            <!-- 顺序刻意是「外链在上、播放在下」，别按主次重排 -->
            <div v-if="album.link || album.href" class="side-links">
              <el-button v-if="album.link" :icon="Link" @click="openAlbumConcept(album)">
                专辑概念
              </el-button>
              <el-button v-if="album.href" :icon="ShoppingCart" @click="openAlbumShop(album, 'detail')">
                购买专辑
              </el-button>
            </div>

            <div class="side-actions">
              <el-button type="primary" :icon="VideoPlay" @click="playWholeAlbum(album, 'detail')">
                播放全部
              </el-button>
              <el-button :icon="Plus" @click="queueWholeAlbum(album)">
                加入队列
              </el-button>
            </div>
          </div>
        </div>
      </div>

      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="detail-pane-title">曲目</span>
          <span class="detail-pane-sub">{{ album.song.length }} 首</span>
          <span v-if="hasPrev || hasNext" class="tracks-hint">↑ ↓ 切换专辑</span>
        </div>

        <!-- tabindex 让列表可聚焦：↑ / ↓ 已被卡片占用，键盘滚动靠聚焦后的 PgUp / PgDn -->
        <div class="track-list detail-scroll" tabindex="0">
          <div
            v-for="(song, index) in album.song"
            :key="song.songs_id"
            class="track-row detail-pane-row"
            :class="{
              'is-current': isCurrentTrack(album, song),
              'is-broken': isBrokenTrack(song),
            }"
            :style="{ '--i': index }"
            @click="onTrackClick(album, song)"
          >
            <span class="track-index">
              <span
                v-if="isCurrentTrack(album, song)"
                class="eq"
                :class="{ paused: !playing }"
              ><i /><i /><i /></span>
              <template v-else>{{ String(index + 1).padStart(2, '0') }}</template>
            </span>
            <span class="track-name ellipsis">{{ song.songs_name }}</span>
            <FavoriteButton
              :active="isFavorited(trackKey(album, song))"
              @toggle="onToggleFavorite(album, song)"
            />
            <button
              v-if="song.url"
              class="track-add"
              title="加入播放列表"
              aria-label="加入播放列表"
              @click.stop="addSingle(album, song)"
            >
              <el-icon><Plus /></el-icon>
            </button>
            <span class="track-time">{{ song.songs_time || '--:--' }}</span>
          </div>
        </div>
      </div>

      <button class="detail-close" title="关闭" @click="emit('close')">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>

<!-- 外壳 / 卡面 / 关闭钮 / 滚动列 / 左右栏骨架与入场错峰见全局 app.scss 的「详情卡片共用」，
     这里只留本卡独有的样式与骨架变量 -->
<style scoped lang="scss">
/* 入场：外壳不动，左栏元素与右栏曲目错峰上浮（规则见全局 .detail-side-inner / .detail-pane-row）。
 * 别给 .detail-card 整体加淡入：卡片按 album.sid 重挂，切专辑时整卡会从 opacity: 0 重放一遍，
 * 看着就是「消失再出现」的闪烁 */

/* 栏宽注入给全局 .detail-side：窄窗口时收到 300px 为止，不再继续压，剩余宽度全给曲目列表 */
.detail-card {
  --side-basis: clamp(300px, 40%, 420px);
}

/* ===== 左栏：封面 / 黑胶 / 元信息 / 操作 ===== */

.side-bg {
  position: absolute;
  inset: -40px;
  background-position: center;
  background-size: cover;
  filter: blur(46px) saturate(160%);
  opacity: 0.5;
  pointer-events: none;
}

/* 压一层浅色渐变保证文字可读 */
.side-scrim {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.12),
    color-mix(in srgb, var(--el-bg-color) 78%, transparent)
  );
  pointer-events: none;
}

/* 封面尺寸跟着卡片高度走（卡片高 min(86vh, 660px)）：矮窗口时自己缩回，左栏不撑出滚动条。
 * 250px 是封面之外要占的高度；右端留 16px 给黑胶探出，否则被 .detail-side 的 overflow:hidden 切平。
 * 内容列用 space-evenly 而非「贴顶 + 按钮钉底」：定高 660px 装 ~570px 内容，
 * 钉底会把差额全堆成标题区与按钮之间的一块空白 */
.hero-cover {
  position: relative;
  flex: none;
  width: clamp(160px, calc(min(86vh, 660px) - 250px), calc(100% - 16px));
  aspect-ratio: 1;
}

/* 黑胶：探出量用 px，按比例放大会出界（纹理见全局 .vinyl） */
.vinyl {
  top: 6.5%;
  right: -20px;
  width: 86%;
  height: 86%;
}

.vinyl-label {
  width: 40%;
  height: 40%;
  margin: -20% 0 0 -20%;
}

.cover-img {
  position: absolute;
  inset: 0;
  z-index: 1;
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow: var(--shadow-md);
  /* 骨架底色：图片在途时占位，避免出现透明空洞 */
  background: var(--el-fill-color-light);
}

/* 兜底图标基础样式见全局 .cover-fallback */
.cover-fallback .el-icon {
  font-size: 44px;
}

.detail-side-title {
  max-width: 100%;
  margin: 2px 0 0;
  line-height: 1.32;
  overflow: hidden;
  display: -webkit-box;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.side-meta {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  max-width: 100%;
  font-size: 12px;
  color: var(--el-text-color-secondary);

  .meta-dot {
    color: var(--el-text-color-placeholder);
  }
}

/* 播放全部 / 加入队列：左栏唯一的两个按钮，等宽平分（圆角走全局胶囊，与卡内其他按钮一致） */
.side-actions {
  display: flex;
  gap: 10px;
  width: 100%;

  :deep(.el-button) {
    flex: 1;
    margin-left: 0;
  }
}

/* 专辑概念 / 购买专辑是外链（交给系统浏览器），不是播放操作，降为文字链接。
 * 四个等宽按钮并排会读成「一个实心 + 三个一样的白框」，收成链接后两行才有主次 */
.side-links {
  display: flex;
  justify-content: center;
  gap: 20px;
  width: 100%;

  :deep(.el-button) {
    flex: none;
    height: auto;
    margin-left: 0;
    padding: 2px 0;
    border: none;
    background: transparent;
    box-shadow: none;
    font-size: 12px;
    font-weight: 500;
    color: var(--el-text-color-regular);

    &:hover {
      background: transparent;
      color: var(--brand-primary);
      text-decoration: underline;
    }
  }
}

/* ===== 右栏：曲目列表（骨架见全局 .detail-pane*） ===== */
.tracks-hint {
  margin-left: auto;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
}

.track-list {
  flex: 1;
  padding: 8px 12px 16px;
}

.track-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background-color 0.2s ease;

  &:hover {
    background: color-mix(in srgb, var(--brand-primary) 6%, transparent);

    .track-index {
      color: var(--brand-primary);
    }

    .track-add {
      opacity: 1;
    }
  }

  &.is-current {
    background: color-mix(in srgb, var(--brand-primary) 9%, transparent);

    .track-name {
      color: var(--brand-primary);
      font-weight: 600;
    }
  }

  &.is-broken {
    opacity: 0.45;
    cursor: not-allowed;
  }

  & + .track-row {
    border-top: 1px solid var(--el-border-color-extra-light);
  }
}

.track-add {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  opacity: 0;
  transition:
    opacity 0.15s ease,
    background-color 0.15s ease,
    color 0.15s ease;

  .el-icon {
    font-size: 14px;
  }

  &:hover {
    background: color-mix(in srgb, var(--brand-primary) 14%, transparent);
    color: var(--brand-primary);
  }
}

/* 收藏星标：未收藏时由行 hover 唤醒，已收藏常显（与「加入播放列表」同一套出现逻辑） */
.track-row :deep(.fav-btn) {
  opacity: 0;
}

.track-row:hover :deep(.fav-btn),
.track-row :deep(.fav-btn.is-active),
.track-row :deep(.fav-btn:focus-visible) {
  opacity: 1;
}

.track-index {
  flex: none;
  width: 24px;
  font-size: 12px;
  font-style: italic;
  font-weight: 700;
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
  transition: color 0.2s ease;
}

.track-name {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  color: var(--el-text-color-primary);
}

.track-time {
  flex: none;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

/* 关闭钮浮在浅色曲目栏上，改用深色图标（几何见全局 .detail-close） */
.detail-close {
  --detail-close-bg: color-mix(in srgb, var(--el-text-color-primary) 8%, transparent);
  --detail-close-ink: var(--el-text-color-secondary);
}

/* 系统「减少动态效果」下关掉装饰性动画（入场规则见全局 .detail-*） */
@media (prefers-reduced-motion: reduce) {
  .vinyl-label,
  .cover-src {
    animation: none;
  }
}
</style>
