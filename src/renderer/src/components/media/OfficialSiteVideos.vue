<script setup lang="ts">
import type { FilterBarConfig } from '@renderer/components/ui/FilterBar.vue'
import type {
  OfficialSiteVideo,
  OfficialSiteVideoGroupData,
} from '@renderer/utils/official-site-video'
import FilterBar from '@renderer/components/ui/FilterBar.vue'
import FloatingRefreshDock from '@renderer/components/ui/FloatingRefreshDock.vue'
import CardSkeletonGrid from '@renderer/components/ui/skeleton/CardSkeletonGrid.vue'
import Apis from '@renderer/services/apis'
import { debugLog } from '@renderer/utils/debug'
import { readCachedOfficialSiteVideos, writeCachedOfficialSiteVideos } from '@renderer/utils/media-cache'
import {
  OFFICIAL_SITE_VIDEO_CATEGORY_FILTERS,
  OFFICIAL_SITE_VIDEO_GROUP_FILTERS,
  OFFICIAL_SITE_VIDEO_GROUPS,
  sortOfficialSiteVideos,
} from '@renderer/utils/official-site-video'
import { computed, onMounted, ref } from 'vue'
import OfficialSiteVideoCard from './OfficialSiteVideoCard.vue'

/**
 * 官网精选：SNH48 官网各团视频（外部播放页）。
 * 接口只能按 gid 单团查，没有跨团/分页参数；进入时并行拉五个团，之后的分团、栏目切换都在本地完成。
 */

const scrollRef = ref<any>(null)
const loading = ref(false)
const hasLoaded = ref(false)
const loadFailed = ref(false)
const failedGroups = ref<string[]>([])
// 先用上次成功的本地快照渲染，网络回来后再替换（stale-while-revalidate）
const groupData = ref<Record<string, OfficialSiteVideoGroupData>>(
  readCachedOfficialSiteVideos()?.data ?? {},
)

/** 一级：分团（all = 合并五团）；二级：官网栏目（官方MV / 其他） */
const groupFilter = ref('all')
const categoryFilter = ref('all')

const allItems = computed(() => Object.values(groupData.value).flatMap(group => group.items))

const filteredItems = computed(() => {
  const items = allItems.value.filter(item =>
    (groupFilter.value === 'all' || item.groupKey === groupFilter.value)
    && (categoryFilter.value === 'all' || item.categoryKey === categoryFilter.value),
  )
  return sortOfficialSiteVideos(items)
})

const showSkeleton = computed(() =>
  !allItems.value.length && (loading.value || !hasLoaded.value) && !loadFailed.value)
const isRefreshing = computed(() => loading.value && allItems.value.length > 0)
const failedGroupText = computed(() => failedGroups.value.join('、'))
/** 全部团都刷新失败且仍有旧数据：说明当前展示的是上次缓存/旧列表，而不是个别团缺数据 */
const isAllRefreshFailed = computed(() =>
  failedGroups.value.length > 0
  && failedGroups.value.length === OFFICIAL_SITE_VIDEO_GROUPS.length
  && allItems.value.length > 0)
const failureText = computed(() =>
  isAllRefreshFailed.value
    ? '刷新失败，当前显示上次缓存的内容'
    : `${failedGroupText.value} 加载失败`)

const hasActiveFilter = computed(() => groupFilter.value !== 'all' || categoryFilter.value !== 'all')
const emptyDescription = computed(() =>
  hasActiveFilter.value
    ? '当前筛选条件下暂无官网视频，换个分团或栏目试试'
    : '暂无官网视频，点击右上角刷新试试',
)

const groupFilterOptions = OFFICIAL_SITE_VIDEO_GROUP_FILTERS.map(option => ({
  ...option,
  title: `只看 ${option.label} 的官网视频`,
}))

const categoryFilterOptions = OFFICIAL_SITE_VIDEO_CATEGORY_FILTERS.map(option => ({
  ...option,
  title: option.key === 'all' ? '全部栏目' : `只看${option.label}`,
}))

const groupFilterConfig = computed<FilterBarConfig>(() => ({
  label: '分团',
  allKey: 'all',
  value: groupFilter.value,
  options: groupFilterOptions,
  defaultAccent: 'var(--color-albums)',
  popoverCols: 3,
}))

const categoryFilterConfig = computed<FilterBarConfig>(() => ({
  label: '栏目',
  allKey: 'all',
  value: categoryFilter.value,
  options: categoryFilterOptions,
  popoverCols: 3,
}))

/** 并行拉取五团；部分失败时保留已成功 / 上次成功的数据并提示具体失败团体 */
async function loadAll() {
  if (loading.value)
    return
  loading.value = true
  loadFailed.value = false
  failedGroups.value = []
  try {
    const results = await Promise.allSettled(
      OFFICIAL_SITE_VIDEO_GROUPS.map(group => Apis.officialSiteVideos(group.gid)),
    )
    const previous = groupData.value
    const next: Record<string, OfficialSiteVideoGroupData> = {}
    const failed: string[] = []
    let succeeded = 0
    results.forEach((result, index) => {
      const group = OFFICIAL_SITE_VIDEO_GROUPS[index]
      if (result.status === 'fulfilled') {
        next[group.key] = result.value
        succeeded += 1
        return
      }
      failed.push(group.label)
      debugLog('video', `${group.label} 官网视频加载失败`, result.reason)
      if (previous[group.key])
        next[group.key] = previous[group.key]
    })
    groupData.value = next
    failedGroups.value = failed
    loadFailed.value = Object.keys(next).length === 0
    // 至少有一个团成功才刷新缓存，避免把保持的旧数据重新标记成最新快照
    if (succeeded > 0)
      writeCachedOfficialSiteVideos(next)
  }
  catch (error) {
    debugLog('video', '官网视频加载失败', error)
    if (allItems.value.length === 0)
      loadFailed.value = true
  }
  finally {
    loading.value = false
    hasLoaded.value = true
  }
}

function pickGroup(key: string) {
  if (key === groupFilter.value)
    return
  groupFilter.value = key
  scrollRef.value?.setScrollTop?.(0)
}

function pickCategory(key: string) {
  if (key === categoryFilter.value)
    return
  categoryFilter.value = key
  scrollRef.value?.setScrollTop?.(0)
}

function resetFilters() {
  if (groupFilter.value === 'all' && categoryFilter.value === 'all')
    return
  groupFilter.value = 'all'
  categoryFilter.value = 'all'
  scrollRef.value?.setScrollTop?.(0)
}

/** 官网只给外部播放页：交给 window.open → 主进程 setWindowOpenHandler → 系统浏览器 */
function openVideo(video: OfficialSiteVideo) {
  window.open(video.href, '_blank', 'noopener')
}

onMounted(() => {
  void loadAll()
})

defineExpose({ refresh: loadAll })
</script>

<template>
  <div class="media-video-panel">
    <el-scrollbar
      ref="scrollRef"
      class="scrollbar-wrapper"
    >
      <div class="media-video-container">
        <FilterBar
          :primary="groupFilterConfig"
          :secondary="categoryFilterConfig"
          @select-primary="pickGroup"
          @select-secondary="pickCategory"
          @reset="resetFilters"
        />

        <div
          v-if="failedGroups.length && allItems.length"
          class="site-videos-warning"
          role="status"
        >
          <span>{{ failureText }}</span>
          <button type="button" @click="loadAll">
            重试
          </button>
        </div>

        <div v-if="showSkeleton" class="site-videos-skeleton" aria-busy="true">
          <CardSkeletonGrid
            :count="12"
            min-item-width="var(--show-min)"
            gap="var(--show-gap)"
            aspect-ratio="16 / 9"
            :line-widths="[82, 56]"
          />
        </div>

        <div v-else-if="loadFailed && !allItems.length" class="media-video-error" role="alert">
          <p class="media-video-error__title">
            官网视频加载失败
          </p>
          <p class="media-video-error__sub">
            请检查网络连接后重试
          </p>
          <el-button type="primary" round :loading="loading" @click="loadAll">
            重新加载
          </el-button>
        </div>

        <el-empty
          v-else-if="!filteredItems.length"
          class="page-empty"
          :image-size="120"
          :description="emptyDescription"
        />

        <template v-else>
          <div class="media-video-grid site-videos-grid" :class="{ 'is-refreshing': isRefreshing }">
            <OfficialSiteVideoCard
              v-for="video in filteredItems"
              :key="`${video.gid}:${video.id}`"
              :video="video"
              @open="openVideo(video)"
            />
          </div>

          <div class="list-end">
            共 {{ filteredItems.length }} 个官网视频 · 点击卡片在浏览器播放
          </div>
        </template>
      </div>
    </el-scrollbar>

    <FloatingRefreshDock
      :loading="loading"
      title="刷新官网精选"
      @refresh="loadAll"
    />
  </div>
</template>

<style scoped lang="scss">
@use './media-shared' as *;

@include media-video-list-base;

.site-videos-warning {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  padding: 8px 12px;
  border: 1px solid color-mix(in srgb, var(--color-shows) 30%, transparent);
  border-radius: var(--radius-md);
  font-size: 12px;
  color: color-mix(in srgb, var(--color-shows) 60%, var(--ink-deep));
  background: color-mix(in srgb, var(--color-shows) 8%, var(--el-bg-color));

  button {
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    font-weight: 600;
    cursor: pointer;

    &:hover {
      text-decoration: underline;
    }
  }
}

.site-videos-grid {
  transition:
    opacity 0.2s ease,
    filter 0.2s ease;

  &.is-refreshing {
    opacity: 0.6;
    filter: saturate(0.75);
    pointer-events: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .site-videos-grid,
  .site-videos-grid :deep(.site-video-card) {
    transition: none;
  }
}
</style>
