<script setup lang="ts">
import type { FilterBarConfig } from '@renderer/components/ui/FilterBar.vue'
import type { OfficialVideo, OfficialVideoType } from '@renderer/services/api-types'
import FilterBar from '@renderer/components/ui/FilterBar.vue'
import FloatingRefreshDock from '@renderer/components/ui/FloatingRefreshDock.vue'
import CardSkeletonGrid from '@renderer/components/ui/skeleton/CardSkeletonGrid.vue'
import usePagedList from '@renderer/composables/use-paged-list'
import Apis from '@renderer/services/apis'
import { useFloatPlayersStore } from '@renderer/stores/float-players'
import { debugLog } from '@renderer/utils/debug'
import { readCachedOfficialVideos, writeCachedOfficialVideos } from '@renderer/utils/media-cache'
import {
  mergeOfficialVideoTypes,
  normalizeOfficialVideoTypes,
  OFFICIAL_VIDEO_GROUP_FILTERS,
  OFFICIAL_VIDEO_PAGE_LIMIT,
  OFFICIAL_VIDEO_TYPES_STORAGE_KEY,
  officialVideoPage,
  resolveOfficialVideoUrl,
} from '@renderer/utils/official-video'
import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import Tools from '@renderer/utils/tools'
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref, watch } from 'vue'
import OfficialVideoCard from './OfficialVideoCard.vue'

/**
 * 官方视频：公共接口只读列表，按 ctime 游标无限加载；点击卡片再拉详情取 MP4 地址开独立播放窗。
 * 两级分类与服务端参数一一对应：一级 groupId（分团），二级 typeId（视频类型）。
 */

/** 分类字典先用上次结果立即渲染，等网络回来再合并（分类只增不减，分组筛选返回的子集不会冲掉全量） */
function readCachedVideoTypes(): OfficialVideoType[] {
  const raw = readStoredRaw(OFFICIAL_VIDEO_TYPES_STORAGE_KEY)
  if (!raw)
    return normalizeOfficialVideoTypes([])
  try {
    return normalizeOfficialVideoTypes(JSON.parse(raw))
  }
  catch {
    return normalizeOfficialVideoTypes([])
  }
}

const scrollRef = ref<any>(null)
const firstLoadPending = ref(true)
/** 软刷新失败时旧列表仍可用：与「触底加载失败」分开提示，避免误导成下一页出错 */
const refreshFailed = ref(false)
/** 正在为哪张卡解析播放地址：一次只开一扇窗，避免连点重复请求 */
const openingId = ref<number | null>(null)
const { openOfficialVideo } = useFloatPlayersStore()

/** 一级：分团（'0'=全部）；二级：视频类型（0=全部） */
const groupFilter = ref('0')
const typeFilter = ref(0)
const videoTypes = ref<OfficialVideoType[]>(readCachedVideoTypes())

/** 服务端只在 groupId=0 时返回完整分类；指定分团时 content.type 是该团可用类型的子集，故统一做并集 */
function absorbVideoTypes(incoming: unknown) {
  if (!Array.isArray(incoming) || !incoming.length)
    return
  const merged = mergeOfficialVideoTypes(videoTypes.value, incoming)
  if (JSON.stringify(merged) === JSON.stringify(videoTypes.value))
    return
  videoTypes.value = merged
  writeStoredRaw(OFFICIAL_VIDEO_TYPES_STORAGE_KEY, JSON.stringify(merged))
}

const {
  list,
  listNext,
  loading,
  noMore,
  loadFailed,
  refreshFromTop,
  getList,
  onInfiniteScroll,
} = usePagedList<OfficialVideo>({
  loadPage: async (next) => {
    const groupId = Number(groupFilter.value)
    const typeId = typeFilter.value
    const content = await Apis.officialVideos({
      ctime: Number(next) || 0,
      typeId,
      groupId,
      limit: OFFICIAL_VIDEO_PAGE_LIMIT,
    })
    absorbVideoTypes(content.type)
    const page = officialVideoPage(content.data || [])
    // 只缓存无筛选的第一页：带筛选/翻页的结果体积大且复用价值低
    if ((Number(next) || 0) === 0 && groupId === 0 && typeId === 0 && page.items.length)
      writeCachedOfficialVideos({ next: page.next, items: page.items })
    return page
  },
  itemKey: video => String(video.videoId),
  scrollbarRef: scrollRef,
})

// 先用本地缓存的第一页立即渲染；onMounted 的软刷新成功后再整体替换，失败则保留旧内容
const cachedVideos = readCachedOfficialVideos()
if (cachedVideos) {
  list.value = cachedVideos.data.items
  listNext.value = cachedVideos.data.next
  noMore.value = cachedVideos.data.next === '0'
}

const showSkeleton = computed(() =>
  !list.value.length && (firstLoadPending.value || loading.value))

const hasActiveFilter = computed(() => groupFilter.value !== '0' || typeFilter.value !== 0)
const emptyDescription = computed(() =>
  hasActiveFilter.value
    ? '当前筛选条件下暂无官方视频，换个分团或类型试试'
    : '暂无官方视频，点击右上角刷新试试',
)

const groupFilterOptions = OFFICIAL_VIDEO_GROUP_FILTERS.map(option => ({
  ...option,
  title: `只看 ${option.label} 的视频`,
}))

const groupFilterConfig = computed<FilterBarConfig>(() => ({
  label: '分团',
  allKey: '0',
  value: groupFilter.value,
  options: groupFilterOptions,
  defaultAccent: 'var(--color-albums)',
  popoverCols: 3,
}))

const typeFilterConfig = computed<FilterBarConfig>(() => ({
  label: '类型',
  allKey: '0',
  value: String(typeFilter.value),
  options: videoTypes.value.map(option => ({
    key: String(option.typeId),
    label: option.typeName,
    title: option.typeId === 0 ? '全部类型' : `只看${option.typeName}类视频`,
  })),
  maxInline: 4,
  popoverCols: 3,
}))

/** 切换筛选：清空旧结果、回到顶部、按新参数从第一页重拉 */
function resetWithFilters() {
  refreshFailed.value = false
  scrollRef.value?.setScrollTop?.(0)
  void refreshFromTop()
}

function pickGroup(key: string) {
  if (groupFilter.value === key)
    return
  groupFilter.value = key
  resetWithFilters()
}

function pickType(key: string) {
  const typeId = Number(key)
  if (typeFilter.value === typeId)
    return
  typeFilter.value = typeId
  resetWithFilters()
}

function resetFilters() {
  if (groupFilter.value === '0' && typeFilter.value === 0)
    return
  groupFilter.value = '0'
  typeFilter.value = 0
  resetWithFilters()
}

/** 点击卡片：详情接口取 filePath，补齐为完整 MP4 地址后交给独立播放窗 */
async function openVideo(video: OfficialVideo) {
  if (openingId.value !== null)
    return
  openingId.value = video.videoId
  try {
    const content = await Apis.officialVideoDetail(video.videoId)
    const detail = content.data
    const videoUrl = resolveOfficialVideoUrl(detail?.filePath)
    if (!videoUrl) {
      ElMessage.warning('未获取到该视频的播放地址')
      return
    }
    openOfficialVideo({
      liveId: String(detail.videoId ?? video.videoId),
      title: detail.title || video.title,
      startTime: detail.ctime ?? video.ctime,
      cover: Tools.sourceUrl(detail.thumbPath || video.thumbPath || ''),
      videoUrl,
    })
  }
  catch (error) {
    // Apis.request 已按统一策略弹错；这里只留调试日志，便于对照网络调试面板
    debugLog('video', '获取视频播放地址失败', error)
  }
  finally {
    openingId.value = null
  }
}

/** 手动刷新 / 双击当前标签：保留旧列表做软刷新，避免整页闪空 */
async function refreshVideos() {
  refreshFailed.value = false
  const ok = await refreshFromTop({ keepList: true })
  refreshFailed.value = !ok && list.value.length > 0
}

/** 单页加载失败后的重试：从头拉第一页（首屏失败）或重试当前游标（触底失败） */
async function retry() {
  if (!list.value.length)
    await refreshFromTop({ keepList: true })
  else
    await getList()
}

onMounted(async () => {
  await refreshVideos()
  firstLoadPending.value = false
})

// 任何一次新的分页请求都会清掉 loadFailed；刷新失败的提示也随下一次加载开始收起
watch(loading, (value) => {
  if (value)
    refreshFailed.value = false
})

defineExpose({ refresh: refreshVideos, retry })
</script>

<template>
  <div class="media-video-panel">
    <el-scrollbar
      ref="scrollRef"
      class="scrollbar-wrapper"
      :distance="10"
      @end-reached="onInfiniteScroll"
    >
      <div class="media-video-container">
        <!-- 两级分类：宽屏高频平铺 + 浮层网格，窄屏渐进折叠为下拉胶囊 -->
        <FilterBar
          :primary="groupFilterConfig"
          :secondary="typeFilterConfig"
          @select-primary="pickGroup"
          @select-secondary="pickType"
          @reset="resetFilters"
        />

        <div v-if="showSkeleton" class="videos-skeleton">
          <CardSkeletonGrid
            :count="12"
            min-item-width="var(--show-min)"
            gap="var(--show-gap)"
            aspect-ratio="16 / 9"
            :line-widths="[82, 56]"
          />
        </div>

        <div v-else-if="!list.length && loadFailed" class="media-video-error" role="alert">
          <p class="media-video-error__title">
            官方视频加载失败
          </p>
          <p class="media-video-error__sub">
            请检查网络连接后重试
          </p>
          <el-button type="primary" round :loading="loading" @click="retry">
            重新加载
          </el-button>
        </div>

        <el-empty
          v-else-if="!list.length"
          class="page-empty"
          :image-size="120"
          :description="emptyDescription"
        />

        <template v-else>
          <div class="media-video-grid">
            <OfficialVideoCard
              v-for="video in list"
              :key="video.videoId"
              :video="video"
              :opening="openingId === video.videoId"
              @open="openVideo(video)"
            />
          </div>

          <div v-if="loading" class="list-end">
            加载中…
          </div>
          <div v-else-if="refreshFailed" class="videos-more-error">
            <span>刷新失败，当前仍显示之前的内容</span>
            <button type="button" @click="refreshVideos">
              点击重试
            </button>
          </div>
          <div v-else-if="loadFailed" class="videos-more-error">
            <span>加载更多失败</span>
            <button type="button" @click="retry">
              点击重试
            </button>
          </div>
          <div v-else-if="noMore" class="list-end">
            已加载全部 {{ list.length }} 个视频
          </div>
        </template>
      </div>
    </el-scrollbar>

    <FloatingRefreshDock
      :loading="loading"
      title="刷新官方视频"
      @refresh="refreshVideos"
    />
  </div>
</template>

<style scoped lang="scss">
@use './media-shared' as *;

@include media-video-list-base;

.videos-more-error {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 16px 0 24px;
  color: var(--el-text-color-secondary);
  font-size: 12px;

  button {
    padding: 0;
    border: none;
    background: transparent;
    color: var(--brand-primary);
    font: inherit;
    cursor: pointer;

    &:hover {
      text-decoration: underline;
    }
  }
}

@media (prefers-reduced-motion: reduce) {
  .media-video-grid :deep(.video-card) {
    transition: none;
  }
}
</style>
