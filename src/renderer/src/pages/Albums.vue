<script setup lang="ts">
import type { AlbumSong, MusicAlbum } from '@renderer/services/api-types'
import { Headset, Link, ShoppingCart, VideoPlay } from '@element-plus/icons-vue'
import AlbumDetailCard from '@renderer/components/ui/AlbumDetailCard.vue'
import CoverImage from '@renderer/components/ui/CoverImage.vue'
import FavoriteButton from '@renderer/components/ui/FavoriteButton.vue'
import FloatingRefreshDock from '@renderer/components/ui/FloatingRefreshDock.vue'
import FloatingTabBar from '@renderer/components/ui/FloatingTabBar.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import BaseSkeleton from '@renderer/components/ui/skeleton/BaseSkeleton.vue'
import { useAlbumFavorites } from '@renderer/composables/use-album-favorites'
import { useAlbumPlayer } from '@renderer/composables/use-album-player'
import Apis from '@renderer/services/apis'
import { RANDOM_PICK_COUNT, tagClass, tagLabel, totalTime, trackKey } from '@renderer/utils/album'
import { useDebounceFn } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const albumList = ref<MusicAlbum[]>([])
const loading = ref(false)
const route = useRoute()
const router = useRouter()

/** 搜索行收藏入口 + 快照对齐 */
const { isFavorited, toggleFromSong, refreshSnapshots } = useAlbumFavorites()

/** 年份筛选：全部 + 数据中出现的年份（新→旧） */
const yearFilter = ref('0')

const yearTabs = computed(() => {
  const years = [...new Set(albumList.value.map(album => album.year).filter(Boolean))]
    .sort((a, b) => Number(b) - Number(a))
  return [{ label: '全部', key: '0' }, ...years.map(year => ({ label: year, key: year }))]
})

const filteredAlbums = computed(() =>
  yearFilter.value === '0'
    ? albumList.value
    : albumList.value.filter(album => album.year === yearFilter.value),
)

/** 拉取 CDN 音乐 JSON 并按发行时间倒序 */
async function fetchAlbums() {
  loading.value = true
  try {
    const list: MusicAlbum[] = await Apis.musicAlbums()
    list.sort((a, b) => Number(b.start_time) - Number(a.start_time))
    albumList.value = list
    // 对齐收藏快照（无变化不写盘）
    refreshSnapshots(list)
  }
  catch (error) {
    console.error('获取专辑信息失败:', error)
    // 失败原因已由 apis.musicAlbums 统一弹窗提示，这里不重复弹
  }
  finally {
    loading.value = false
  }
}

/** 已有数据时的轻量刷新反馈：卡片降透明度，完成后恢复 */
const isRefreshing = computed(() => loading.value && albumList.value.length > 0)

// 首次加载或刷新后无专辑时展示骨架；已有数据刷新不整页遮罩
const showSkeleton = computed(() => loading.value && albumList.value.length === 0)

// ===== 歌曲播放：全局迷你播放条（use-album-player） =====
const { playWholeAlbum, playRandomTracks, playFromAlbum, isCurrentTrack, isBrokenTrack, openAlbumConcept, openAlbumShop } = useAlbumPlayer()
const hasAlbums = computed(() => albumList.value.length > 0)

// ===== 单曲搜索（全曲库，不受年份 Tab 影响）：曲名命中优先，专辑名/歌手名命中次之 =====
interface SongSearchEntry {
  song: AlbumSong
  album: MusicAlbum
  songKey: string
  albumKey: string
}

function onToggleSongFavorite(entry: SongSearchEntry) {
  void toggleFromSong(entry.album, entry.song, 'search')
}

/** 全曲库扁平索引：小写键预计算，输入时只做 includes */
const songIndex = computed<SongSearchEntry[]>(() =>
  albumList.value.flatMap(album =>
    album.song.map(song => ({
      song,
      album,
      songKey: song.songs_name.toLowerCase(),
      albumKey: `${album.title} ${album.singer}`.toLowerCase(),
    })),
  ),
)

const keyword = ref('')
/** 防抖后的搜索词（120 ms）：输入即时回显，过滤/高亮与结果列表合并成一次重算；清空立即生效 */
const debouncedKeyword = ref('')
const syncDebouncedKeyword = useDebounceFn((value: string) => {
  // 防抖窗口内输入已被改写或清空时丢弃过期写入（清空路径直接赋值 debouncedKeyword，不会取消已排队定时器）
  if (keyword.value !== value)
    return
  debouncedKeyword.value = value
}, 120)
watch(keyword, (value) => {
  if (!value) {
    debouncedKeyword.value = ''
    return
  }
  syncDebouncedKeyword(value)
})
const trimmedKeyword = computed(() => debouncedKeyword.value.trim().toLowerCase())
const searchPending = computed(() => keyword.value.trim().toLowerCase() !== trimmedKeyword.value)
const searchOpen = ref(false)
const searchInputRef = ref<HTMLInputElement>()
/** 与 Shows 页同型：el-scrollbar 实例 ref，关键词变化/开搜索时回顶（同 Shows 的 any 写法） */
const albumsScrollRef = ref<any>(null)

watch(trimmedKeyword, () => {
  albumsScrollRef.value?.setScrollTop?.(0)
}, { flush: 'post' })

interface HighlightPart {
  text: string
  hit: boolean
}

interface SongResultView extends SongSearchEntry {
  nameParts: HighlightPart[]
  albumTitleParts: HighlightPart[]
  singerParts: HighlightPart[]
}

/** 歌手名等宽命中可达整库量级：结果截断渲染（计数仍报全量），高亮分片只算一次 */
const SONG_SEARCH_MAX = 300

const songSearch = computed<{ total: number, items: SongResultView[] }>(() => {
  const kw = trimmedKeyword.value
  if (!kw)
    return { total: 0, items: [] }
  const nameHits: SongSearchEntry[] = []
  const albumHits: SongSearchEntry[] = []
  for (const entry of songIndex.value) {
    if (entry.songKey.includes(kw))
      nameHits.push(entry)
    else if (entry.albumKey.includes(kw))
      albumHits.push(entry)
  }
  const all = [...nameHits, ...albumHits]
  return {
    total: all.length,
    items: all.slice(0, SONG_SEARCH_MAX).map(entry => ({
      ...entry,
      nameParts: highlightParts(entry.song.songs_name, kw),
      albumTitleParts: highlightParts(entry.album.title, kw),
      singerParts: highlightParts(entry.album.singer, kw),
    })),
  }
})

async function openSearch() {
  searchOpen.value = true
  await nextTick()
  albumsScrollRef.value?.setScrollTop?.(0)
  searchInputRef.value?.focus()
}

function closeSearch() {
  searchOpen.value = false
  keyword.value = ''
  debouncedKeyword.value = ''
}

function toggleSearch() {
  if (searchOpen.value)
    closeSearch()
  else
    void openSearch()
}

function clearKeyword() {
  keyword.value = ''
  debouncedKeyword.value = ''
  searchInputRef.value?.focus()
}

/** 把文本按关键词切成命中/未命中片段，供结果行高亮（不敏感于大小写） */
function highlightParts(text: string, kw: string): HighlightPart[] {
  if (!kw)
    return [{ text, hit: false }]
  const parts: HighlightPart[] = []
  let rest = text
  for (;;) {
    const idx = rest.toLowerCase().indexOf(kw)
    if (idx < 0) {
      if (rest)
        parts.push({ text: rest, hit: false })
      break
    }
    if (idx > 0)
      parts.push({ text: rest.slice(0, idx), hit: false })
    parts.push({ text: rest.slice(idx, idx + kw.length), hit: true })
    rest = rest.slice(idx + kw.length)
    if (!rest)
      break
  }
  return parts.length ? parts : [{ text, hit: false }]
}

/** 点击结果行：与详情卡曲目一致，已失效曲目不响应 */
function onSongResultClick(entry: SongSearchEntry) {
  if (isBrokenTrack(entry.song))
    return
  playFromAlbum(entry.album, entry.song)
}

/** 输入框回车播第一首（排序后首个命中）；输入法组合中回车只是选词，不触发 */
function onSearchEnter(event: KeyboardEvent) {
  if (event.isComposing)
    return
  // 回车早于防抖窗口时先落定当前输入，避免播到上一次结果
  if (debouncedKeyword.value !== keyword.value)
    debouncedKeyword.value = keyword.value
  const first = songSearch.value.items[0]
  if (first)
    onSongResultClick(first)
}

/** 无论当前处于哪个年份 Tab，都固定从全曲库随机抽取 15 首并播放 */
function onRandomPlay() {
  playRandomTracks(albumList.value, RANDOM_PICK_COUNT)
}

/** 专辑详情卡片（null = 卡片关闭） */
const currentAlbum = ref<MusicAlbum | null>(null)

function openDetail(album: MusicAlbum) {
  currentAlbum.value = album
}

/** 盘标悬停背景：url() 用双引号包裹并转义引号/换行，空封面不写 CSS 变量 */
function vinylCoverStyle(image: string) {
  if (!image)
    return undefined
  const escaped = image.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '')
  return { '--album-cover-url': `url("${escaped}")` }
}

/** 收藏面板的「打开专辑」深链：/albums?album=<sid> 打开详情后清掉 query（不 immediate，等曲库落定） */
function consumeAlbumQuery() {
  const sid = typeof route.query.album === 'string' ? route.query.album : ''
  if (!sid || !albumList.value.length)
    return
  const album = albumList.value.find(item => item.sid === sid)
  if (album)
    currentAlbum.value = album
  const query = { ...route.query }
  delete query.album
  void router.replace({ path: route.path, query })
}

watch([() => route.query.album, albumList], consumeAlbumQuery)

/** 按当前可见顺序（年份筛选后）铺平，切专辑不跳出当前年份 tab */
const selectedIndex = computed(() =>
  currentAlbum.value
    ? filteredAlbums.value.findIndex(album => album.sid === currentAlbum.value?.sid)
    : -1,
)

const hasPrevAlbum = computed(() => selectedIndex.value > 0)
const hasNextAlbum = computed(() =>
  selectedIndex.value >= 0 && selectedIndex.value < filteredAlbums.value.length - 1,
)

function stepAlbum(delta: number) {
  const next = filteredAlbums.value[selectedIndex.value + delta]
  if (next) {
    currentAlbum.value = next
  }
}

/** Esc 退出搜索：全局监听（输入框失焦后、点了结果行后也生效），仅搜索打开时响应 */
function onGlobalKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && searchOpen.value)
    closeSearch()
}

onMounted(() => {
  fetchAlbums()
  window.addEventListener('keydown', onGlobalKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
})
</script>

<template>
  <div class="page-root">
    <!-- 左上角浮动年份切换：磨砂玻璃，双击当前年份刷新 -->
    <FloatingTabBar
      :tabs="yearTabs"
      :active="yearFilter"
      @change="yearFilter = $event"
      @refresh="fetchAlbums"
    />

    <div v-if="showSkeleton" class="albums-skeleton" aria-busy="true">
      <div class="albums-grid">
        <div
          v-for="albumSkeleton in 8"
          :key="albumSkeleton"
          class="album-skeleton"
        >
          <BaseSkeleton
            class="album-cover"
            width="var(--album-cover)"
            height="var(--album-cover)"
            radius="var(--radius-lg)"
          />
          <div class="album-skeleton-info">
            <BaseSkeleton class="album-title-line" width="72%" height="18px" />
            <BaseSkeleton class="album-meta-line" width="48%" />
            <BaseSkeleton class="album-count-line" width="32%" />
          </div>
        </div>
      </div>
    </div>
    <el-scrollbar v-else ref="albumsScrollRef" class="scrollbar-wrapper">
      <!-- 单曲搜索结果：全曲库范围，与年份筛选无关；未打开时走下方专辑网格 -->
      <div v-if="searchOpen" class="song-results">
        <div v-if="trimmedKeyword" class="song-results__head">
          <span>「{{ debouncedKeyword.trim() }}」共 {{ songSearch.total }} 首<template v-if="songSearch.total > songSearch.items.length">（显示前 {{ songSearch.items.length }} 首）</template></span>
          <span class="song-results__scope">曲名 / 专辑 / 歌手</span>
        </div>
        <el-empty
          v-if="!keyword.trim()"
          class="page-empty"
          :image-size="120"
          description="输入曲名、专辑名或歌手名开始搜索"
        />
        <el-empty
          v-else-if="!searchPending && !songSearch.total"
          class="page-empty"
          :image-size="120"
          description="没有匹配的单曲，试试其他关键词"
        />
        <div v-else-if="songSearch.items.length" class="song-result-list">
          <div
            v-for="entry in songSearch.items"
            :key="`${entry.album.sid}:${entry.song.songs_id}`"
            class="song-result-row"
            :class="{
              'is-current': isCurrentTrack(entry.album, entry.song),
              'is-broken': isBrokenTrack(entry.song),
            }"
            @click="onSongResultClick(entry)"
          >
            <div class="song-result-cover">
              <CoverImage class="media-fill" :src="entry.album.image" loading="lazy" />
            </div>
            <div class="song-result-main">
              <div class="song-result-name ellipsis">
                <template v-for="(part, i) in entry.nameParts" :key="i">
                  <mark v-if="part.hit" class="song-hit">{{ part.text }}</mark>
                  <template v-else>
                    {{ part.text }}
                  </template>
                </template>
              </div>
              <div class="song-result-sub ellipsis">
                <template v-for="(part, i) in entry.albumTitleParts" :key="i">
                  <mark v-if="part.hit" class="song-hit">{{ part.text }}</mark>
                  <template v-else>
                    {{ part.text }}
                  </template>
                </template>
                <span> · </span>
                <template v-for="(part, i) in entry.singerParts" :key="i">
                  <mark v-if="part.hit" class="song-hit">{{ part.text }}</mark>
                  <template v-else>
                    {{ part.text }}
                  </template>
                </template>
                <span> · {{ entry.album.year }}</span>
              </div>
            </div>
            <FavoriteButton
              :active="isFavorited(trackKey(entry.album, entry.song))"
              size="sm"
              @toggle="onToggleSongFavorite(entry)"
            />
            <span class="song-result-time">{{ entry.song.songs_time || '--:--' }}</span>
            <span v-if="!isBrokenTrack(entry.song)" class="song-result-play">
              <el-icon><VideoPlay /></el-icon>
            </span>
          </div>
        </div>
      </div>

      <div v-else class="albums-container">
        <div
          class="albums-grid"
          :class="{ 'is-refreshing': isRefreshing }"
          :aria-busy="isRefreshing"
        >
          <!-- 专辑卡片：唱片套 + 探出的黑胶唱片，悬浮时唱片滑出旋转 -->
          <div
            v-for="album in filteredAlbums"
            :key="album.sid"
            class="album-card glass-card"
            :style="vinylCoverStyle(album.image)"
            @click="openDetail(album)"
          >
            <div class="album-cover">
              <div class="vinyl">
                <!-- 盘标复用封面图（悬停时才应用 background，和封面共享缓存，不再额外挂一份 img / CoverImage） -->
                <span class="vinyl-label" />
              </div>
              <!-- 原生懒加载：视口外不请求，滚动接近时浏览器提前预取，比 el-image 的滚动节流更早就位 -->
              <div class="cover-img">
                <CoverImage class="cover-src media-fill" :src="album.image" loading="lazy">
                  <div class="cover-fallback">
                    <el-icon><Headset /></el-icon>
                  </div>
                </CoverImage>
              </div>
            </div>

            <div class="album-info">
              <div class="album-title ellipsis">
                {{ album.title }}
              </div>
              <div class="album-meta">
                <span class="album-tag" :class="tagClass(album.tag)">{{ tagLabel(album.tag) }}</span>
                <span class="album-singer ellipsis">{{ album.singer }} · {{ album.year }}</span>
              </div>
              <div class="album-count">
                {{ album.song.length }} 首<template v-if="totalTime(album)">
                  · {{ totalTime(album) }}
                </template>
              </div>
            </div>

            <!-- 悬浮快捷操作列：播放 / 概念 / 购买（hover 滑入，阻止冒泡不打开详情）
                 用全局 title 浮层（data-title-delay 保持 300ms），避免 83 张卡挂载 249 个 el-tooltip 组件树 -->
            <div class="card-actions" data-title-delay="300">
              <button
                type="button"
                class="quick-btn quick-btn--play"
                title="播放专辑"
                aria-label="播放专辑"
                @click.stop="playWholeAlbum(album)"
              >
                <el-icon><VideoPlay /></el-icon>
              </button>
              <button
                type="button"
                class="quick-btn"
                :class="{ 'is-disabled': !album.link }"
                title="专辑概念"
                aria-label="专辑概念"
                @click.stop="openAlbumConcept(album)"
              >
                <el-icon><Link /></el-icon>
              </button>
              <button
                type="button"
                class="quick-btn"
                :class="{ 'is-disabled': !album.href }"
                title="购买专辑"
                aria-label="购买专辑"
                @click.stop="openAlbumShop(album)"
              >
                <el-icon><ShoppingCart /></el-icon>
              </button>
            </div>
          </div>
        </div>

        <el-empty
          v-if="!filteredAlbums.length && !loading"
          class="page-empty"
          :image-size="120"
          description="暂无专辑数据，点击右上角刷新试试"
        />
      </div>
      <div v-if="!searchOpen && filteredAlbums.length" class="list-end">
        共 {{ filteredAlbums.length }} 张{{ yearFilter === '0' ? '' : `（${yearFilter} 年）` }}
      </div>
    </el-scrollbar>

    <!-- 右上角浮动操作条：全曲库随机播放 + 刷新 -->
    <FloatingRefreshDock
      :loading="loading"
      @refresh="fetchAlbums"
    >
      <button
        type="button"
        class="dock-pill-btn"
        :disabled="loading || !hasAlbums"
        :title="`从全曲库随机播放 ${RANDOM_PICK_COUNT} 首`"
        @click="onRandomPlay"
      >
        <MediaIcon name="shuffle" :size="14" />
        <span>随机播放</span>
      </button>
      <button
        type="button"
        class="dock-pill-btn search-btn"
        :class="{ 'is-active': searchOpen }"
        :disabled="loading || !hasAlbums"
        title="搜索"
        @click="toggleSearch"
      >
        <MediaIcon name="search" :size="14" />
        <span>搜索</span>
      </button>
    </FloatingRefreshDock>

    <!-- 单曲搜索框：贴在右上角浮动条下方展开，Esc 关闭并退回专辑网格 -->
    <div v-if="searchOpen" class="song-search-bar frosted-surface">
      <MediaIcon name="search" :size="14" />
      <input
        ref="searchInputRef"
        v-model="keyword"
        class="song-search-bar__input"
        type="text"
        placeholder="搜索曲名 / 专辑 / 歌手"
        aria-label="搜索单曲"
        @keydown.enter="onSearchEnter"
      >
      <button
        v-if="keyword"
        type="button"
        class="song-search-bar__clear"
        title="清空"
        aria-label="清空搜索"
        @click="clearKeyword"
      >
        <MediaIcon name="close" :size="12" />
      </button>
    </div>

    <!-- 专辑详情卡片：全屏蒙版 + 左专辑栏 / 右曲目列表，↑ / ↓ 切专辑 -->
    <AlbumDetailCard
      :album="currentAlbum"
      :has-prev="hasPrevAlbum"
      :has-next="hasNextAlbum"
      @close="currentAlbum = null"
      @prev="stepAlbum(-1)"
      @next="stepAlbum(1)"
    />
  </div>
</template>

<style scoped lang="scss">
@use '../assets/css/fluid' as *;

/* ===== 页面骨架：与直播/公演页同构（相对定位 + 裁剪见全局 .page-root；
 * 滚动区给 Dock 的底部预留也由全局 .page-root .el-scrollbar__view 统一提供） ===== */

.dock-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: fluid(28px, 32px);
  padding: 0 12px;
  border: 1px solid color-mix(in srgb, var(--brand-primary) 26%, transparent);
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--brand-primary) 10%, var(--el-bg-color));
  color: var(--brand-primary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color 0.2s ease,
    border-color 0.2s ease,
    color 0.2s ease,
    box-shadow 0.2s ease,
    transform 0.12s ease;

  &:hover:not(:disabled) {
    border-color: transparent;
    background: var(--gradient-brand);
    color: #fff;
    box-shadow: var(--shadow-glow);
  }

  &:active:not(:disabled) {
    transform: scale(0.95);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

/* 搜索钮：展开搜索时与 hover 同款品牌渐变实心 */
.search-btn.is-active {
  border-color: transparent;
  background: var(--gradient-brand);
  color: #fff;
}

/* 单曲搜索框：右上角浮动条下方的磨砂胶囊，宽度随视口收 */
.song-search-bar {
  position: absolute;
  right: 8px;
  top: calc(var(--float-top) + fluid(38px, 44px));
  z-index: 7;
  display: flex;
  align-items: center;
  gap: 8px;
  width: min(340px, calc(100% - 16px));
  padding: 8px 8px 8px 12px;
  border-radius: var(--radius-pill);
  color: var(--el-text-color-secondary);
}

.song-search-bar__input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--el-text-color-primary);
  font: inherit;
  font-size: 13px;
}

.song-search-bar__input::placeholder {
  color: var(--el-text-color-placeholder);
}

.song-search-bar__clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
  border: none;
  border-radius: 50%;
  background: color-mix(in srgb, var(--el-text-color-regular) 12%, transparent);
  color: var(--el-text-color-regular);
  cursor: pointer;
  transition:
    background-color 0.2s ease,
    color 0.2s ease;

  &:hover {
    background: var(--brand-primary);
    color: #fff;
  }
}

/* 单曲搜索结果：与专辑网格同页边距，行式列表 */
.song-results {
  padding: var(--page-pad);
}

.song-results__head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 12px;
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.song-results__scope {
  margin-left: auto;
  font-size: 12px;
  font-weight: 400;
  color: var(--el-text-color-placeholder);
}

.song-result-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.song-result-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px;
  border-radius: var(--radius-md);
  cursor: pointer;
  /* 单曲搜索最多渲染 300 行：跳过视口外行的布局与绘制。
   * contain-intrinsic-size 指定的是内容盒：40px + 上下 padding 16px = 实际行高 56px；
   * 若写 56px 会把被跳过行撑成 72px，长列表滚动条会跳动 */
  content-visibility: auto;
  contain-intrinsic-size: auto 40px;
  transition: background-color 0.2s ease;

  &.is-current {
    background: color-mix(in srgb, var(--brand-primary) 10%, transparent);
  }

  &.is-broken {
    opacity: 0.45;
    cursor: not-allowed;
  }

  &:hover:not(.is-broken) {
    background: color-mix(in srgb, var(--brand-primary) 8%, transparent);

    .song-result-play {
      opacity: 1;
    }
  }
}

.song-result-cover {
  width: 40px;
  height: 40px;
  flex: none;
  border-radius: var(--radius-md);
  overflow: hidden;
  background: var(--el-fill-color-light);
}

.song-result-main {
  flex: 1;
  min-width: 0;
}

.song-result-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.song-result-sub {
  margin-top: 3px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.song-hit {
  padding: 0 1px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--brand-primary) 22%, transparent);
  color: inherit;
}

.song-result-time {
  flex: none;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

/* 星标：hover 浮现，已收藏常显 */
.song-result-row :deep(.fav-btn) {
  opacity: 0;
}

.song-result-row:hover :deep(.fav-btn),
.song-result-row :deep(.fav-btn.is-active),
.song-result-row :deep(.fav-btn:focus-visible) {
  opacity: 1;
}

.song-result-play {
  display: inline-flex;
  flex: none;
  color: var(--brand-primary);
  font-size: 16px;
  opacity: 0;
  transition: opacity 0.2s ease;
}

.albums-container {
  /* 顶部留出左上角年份切换器空间（--tabbar-offset-top） */
  padding: var(--page-pad);
}

.albums-skeleton {
  padding: var(--page-pad);
}

.album-skeleton {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--album-inner-gap);
  padding: var(--album-inset);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-lg);
  background: var(--el-bg-color);
  box-shadow: var(--shadow-sm);
}

.album-skeleton-info {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.albums-grid {
  display: grid;
  gap: var(--card-gap);
  grid-template-columns: repeat(auto-fill, minmax(var(--album-min), 1fr));
  transition:
    opacity 0.25s ease,
    filter 0.25s ease;

  &.is-refreshing {
    opacity: 0.58;
    filter: saturate(0.75);
    pointer-events: none;
  }
}

/* 空态：样式见全局 .page-empty */

/* ===== 专辑卡片：唱片套 + 探出的黑胶 ===== */
.album-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--album-inner-gap);
  padding: var(--album-inset);
  border-radius: var(--radius-lg);
  cursor: pointer;

  &:hover {
    .vinyl {
      transform: translateX(10px);
    }

    .vinyl-label {
      animation-play-state: running;
    }

    .album-title {
      color: var(--brand-primary);
    }

    .card-actions {
      opacity: 1;
      transform: translateY(-50%) translateX(0);
    }
  }
}

/* 悬浮快捷操作列：播放 / 概念 / 购买，默认隐藏，hover 从右侧滑入 */
.card-actions {
  position: absolute;
  right: 10px;
  top: 50%;
  z-index: 2;
  display: flex;
  flex-direction: column;
  gap: 6px;
  opacity: 0;
  transform: translateY(-50%) translateX(8px);
  transition:
    opacity 0.2s ease,
    transform 0.25s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.quick-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 1px solid color-mix(in srgb, var(--el-border-color-lighter) 80%, transparent);
  border-radius: 50%;
  background: color-mix(in srgb, var(--el-bg-color) 85%, transparent);
  backdrop-filter: blur(8px);
  color: var(--el-text-color-regular);
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition:
    color 0.2s ease,
    border-color 0.2s ease,
    box-shadow 0.2s ease,
    background 0.2s ease;

  .el-icon {
    font-size: 15px;
  }

  &:hover {
    color: var(--brand-primary);
    border-color: color-mix(in srgb, var(--brand-primary) 45%, transparent);
    box-shadow: var(--shadow-glow);
  }

  /* 播放：品牌渐变实心圆 */
  &.quick-btn--play {
    border: none;
    background: var(--gradient-brand);
    color: #fff;
    box-shadow: var(--shadow-glow);

    &:hover {
      background: var(--gradient-brand-hover);
      color: #fff;
    }
  }

  /* 无对应链接：置灰不可点（tooltip 仍可用） */
  &.is-disabled {
    opacity: 0.4;
    cursor: not-allowed;

    &:hover {
      color: var(--el-text-color-regular);
      border-color: color-mix(in srgb, var(--el-border-color-lighter) 80%, transparent);
      box-shadow: var(--shadow-sm);
    }
  }
}

.album-cover {
  position: relative;
  width: var(--album-cover);
  height: var(--album-cover);
  flex: none;
}

/* 黑胶唱片：藏在封面右侧（纹理见全局 .vinyl），列表里悬停才滑出并起转 */
.vinyl {
  top: 7px;
  left: calc(var(--album-cover) * 0.375);
  width: var(--album-vinyl);
  height: var(--album-vinyl);
}

/* 唱片中心盘标：用封面图充当 */
.vinyl-label {
  width: var(--album-label);
  height: var(--album-label);
  margin: calc(var(--album-label) / -2) 0 0 calc(var(--album-label) / -2);
  animation-play-state: paused;
}

/* 盘标封面只在悬停滑出时取用（和封面 img 共享已加载缓存）：不额外占一份 img，也不提前请求视口外封面 */
.album-card:hover .vinyl-label {
  background-image: var(--album-cover-url);
}

.cover-img {
  position: relative;
  z-index: 1;
  display: block;
  width: var(--album-cover);
  height: var(--album-cover);
  border-radius: var(--radius-md);
  overflow: hidden;
  box-shadow: var(--shadow-sm);
  /* 骨架底色：图片在途时占位，避免快速滚动出现透明空洞 */
  background: var(--el-fill-color-light);
}

.album-info {
  position: relative;
  z-index: 1;
  flex: 1;
  min-width: 0;
}

.album-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--el-text-color-primary);
  transition: color 0.2s ease;
}

.album-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 7px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.album-singer {
  min-width: 0;
}

.album-count {
  margin-top: 8px;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}
</style>
