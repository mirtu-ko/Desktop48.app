<script setup lang="ts">
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import type { OpenLive } from '@renderer/services/api-types'
import BilibiliFollowCard from '@renderer/components/ui/BilibiliFollowCard.vue'
import FloatingRefreshDock from '@renderer/components/ui/FloatingRefreshDock.vue'
import FloatingTabBar from '@renderer/components/ui/FloatingTabBar.vue'
import ShowCard from '@renderer/components/ui/ShowCard.vue'
import CardSkeletonGrid from '@renderer/components/ui/skeleton/CardSkeletonGrid.vue'
import useLoadMore from '@renderer/composables/use-load-more'
import usePagedList from '@renderer/composables/use-paged-list'
import { isShowLive, isTodayShow, showLockedHint, useShowActions } from '@renderer/composables/use-show-actions'
import Apis from '@renderer/services/apis'
import { useFloatPlayersStore } from '@renderer/stores/float-players'
import Constants from '@renderer/utils/constants'
import Tools from '@renderer/utils/tools'
import { countBucket, trackEvent } from '@renderer/utils/umami'
import { computed, onActivated, onMounted, ref, watch } from 'vue'

// 公演卡片点击选路（进行中开直播 / 其余提示原因 / 历史开回放）：与直播页空态预告共用，见 use-show-actions
const { onShowClick, openShowPlayback } = useShowActions()

/** 当前激活 tab：48 团体 groupId（'0'/'10'/...）或 'bilibili'（关注直播） */
const activeTab = ref('0')
/** 48 接口使用的团体 groupId；切到 B 站 tab 时不请求 48 接口 */
const groupId = computed(() => (activeTab.value === 'bilibili' ? '0' : activeTab.value))

/** 团体切换 tab 选项（左上角浮动磨砂玻璃切换器），与成员页共用同一份分团配置 */
const groupTabs = Constants.GroupTabs
const bilibiliTab = { label: 'Bilibili', key: 'bilibili', color: '#00a1d6' }

/** Cookie 有效时才在 tab 栏最右侧追加 Bilibili 入口 */
const bilibiliEnabled = ref(false)
const visibleTabs = computed(() => (bilibiliEnabled.value ? [...groupTabs, bilibiliTab] : groupTabs))

const { openBilibiliLive } = useFloatPlayersStore()
const bilibiliRooms = ref<BilibiliFollowedRoom[]>([])
const bilibiliLoading = ref(false)
const bilibiliLoaded = ref(false)
const bilibiliError = ref('')
/** 请求序号：Cookie 切换或重复刷新时丢弃旧响应的落库，避免旧账号结果覆盖列表 */
let bilibiliLoadSeq = 0

/** 排期/进行中公演（按开演时间升序）：分页状态、追加去重、触底补拉由 usePagedList 管理 */
const {
  list: showList,
  loading,
  noMore,
  reset: resetShows,
  getList: fetchShows,
} = usePagedList<OpenLive>({
  loadPage: async (next) => {
    const content = await Apis.openLives(Number.parseInt(groupId.value), next, false)
    // getOpenLiveList 的 next 是"最后一场开演时间"游标：有数据时永远是时间戳，
    // 只有拉回空列表（或返回 '0'）才算没有更多
    return {
      next: content.next || '0',
      items: [...(content.liveList || [])].sort((a, b) => Number.parseInt(a.stime) - Number.parseInt(b.stime)),
    }
  },
  processItem: (item) => {
    // coverPath 可能是相对路径（如 /mediasource/...），统一补全为 source.48.cn 完整 URL
    if (item.coverPath)
      item.coverPath = Tools.sourceUrl(item.coverPath)
  },
})

/** 历史公演（已结束可回放，按开演时间降序新→旧）：与排期列表同一套分页骨架 */
const {
  list: historyList,
  loading: historyLoading,
  noMore: historyNoMore,
  reset: resetHistory,
  getList: fetchHistoryShows,
} = usePagedList<OpenLive>({
  loadPage: async (next) => {
    const content = await Apis.openLives(Number.parseInt(groupId.value), next, true)
    return {
      next: content.next || '0',
      items: [...(content.liveList || [])].sort((a, b) => Number.parseInt(b.stime) - Number.parseInt(a.stime)),
    }
  },
  processItem: (item) => {
    if (item.coverPath)
      item.coverPath = Tools.sourceUrl(item.coverPath)
  },
})

/** 触底加载禁用态：任一列表加载中、或两份列表都无更多时禁用 */
const disabled = computed(() =>
  activeTab.value === 'bilibili'
  || bilibiliLoading.value
  || loading.value
  || historyLoading.value
  || (noMore.value && historyNoMore.value))

const showsScrollRef = ref<any>(null)

// 统一的触底加载：直播/回放/公演三页共用同一套交互逻辑。
// 最近的公演翻完后无缝衔接历史公演，避免用户需要再滚一次触底。
// 返回 false 表示本轮加载失败：useLoadMore 据此终止“不足一屏自动补拉”，
// 否则空列表 + 不足一屏会让补拉无限递归（网络错误时页面卡死刷错误提示的根因）
const { onInfiniteScroll } = useLoadMore({
  load: async () => {
    if (activeTab.value === 'bilibili')
      return false
    if (!noMore.value) {
      const ok = await fetchShows()
      if (noMore.value)
        return await fetchHistoryShows()
      return ok
    }
    return await fetchHistoryShows()
  },
  disabled,
  scrollbarRef: showsScrollRef,
})

/** 首屏加载中：覆盖“拉第一页 → 补满首屏（含衔接历史公演）”的整段串行请求，
 *  全页遮罩只呈现一次；避免多接口轮流置 loading 导致页面连续刷新多次 */
const initialLoading = ref(false)

/** 首次进入 / 刷新 / 切换团体共用的首屏加载序列 */
async function loadFirstScreen() {
  initialLoading.value = true
  try {
    await fetchShows()
    showsScrollRef.value?.setScrollTop?.(0)
    // 首屏数据太少（不足一屏）时不会触发 end-reached，主动补拉下一页直到填满或无更多
    await onInfiniteScroll()
  }
  finally {
    initialLoading.value = false
  }
}

/** 刷新/切换团体：重置两份游标后重拉，回顶在 loadFirstScreen 内 */
async function reload() {
  resetShows()
  resetHistory()
  await loadFirstScreen()
}

function getErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^Error:\s*/, '')
    .replace(/^BilibiliFollowListError:\s*/, '')
    .trim()
}

/** 关注列表失败原因只上报低基数分类，不把接口原始文案带进埋点 */
function getBilibiliFollowFailReason(message: string): string {
  if (message.includes('Cookie'))
    return 'cookie'
  if (message.includes('风控'))
    return 'risk'
  if (message.includes('网络') || message.includes('HTTP'))
    return 'network'
  return 'api'
}

/**
 * 校验已保存的 B 站 Cookie：
 * - valid：展示 Bilibili tab；
 * - missing/invalid：隐藏入口，若正停留在该 tab 则回到全部公演；
 * - error（网络抖动/412 风控）：保留当前入口状态，避免临时错误误隐藏入口或切走用户。
 */
async function refreshBilibiliAccess() {
  try {
    const validation = await window.mainAPI.validateBilibiliCookie()
    if (validation.state === 'valid') {
      bilibiliEnabled.value = true
      return
    }
    if (validation.state === 'missing' || validation.state === 'invalid') {
      bilibiliEnabled.value = false
      if (activeTab.value === 'bilibili')
        activeTab.value = '0'
    }
  }
  catch {
    // 同 error：保留现有入口状态
  }
}

async function loadBilibiliRooms(force = false) {
  const seq = ++bilibiliLoadSeq
  bilibiliLoading.value = true
  bilibiliError.value = ''
  try {
    const rooms = await window.mainAPI.getBilibiliFollowedLiveRooms(force)
    if (seq !== bilibiliLoadSeq)
      return
    bilibiliRooms.value = rooms
    bilibiliLoaded.value = true
    trackEvent('bilibili:follow_load', { result: 'ok', count: countBucket(rooms.length) })
  }
  catch (error) {
    if (seq !== bilibiliLoadSeq)
      return
    bilibiliRooms.value = []
    bilibiliLoaded.value = true
    const message = getErrorMessage(error) || '获取 B 站关注直播失败'
    bilibiliError.value = message
    trackEvent('bilibili:follow_load', { result: 'fail', reason: getBilibiliFollowFailReason(message) })
    // Cookie 在新请求时失效：重新校验后隐藏 tab 并回到 48 列表
    if (message.includes('Cookie'))
      void refreshBilibiliAccess()
  }
  finally {
    if (seq === bilibiliLoadSeq)
      bilibiliLoading.value = false
  }
}

/** 刷新：B 站 tab 强制刷新关注列表，其余 tab 重拉 48 公演 */
async function refresh() {
  if (activeTab.value === 'bilibili') {
    await loadBilibiliRooms(true)
    return
  }
  await reload()
}

watch(activeTab, (tab) => {
  if (tab === 'bilibili') {
    trackEvent('bilibili:tab_open')
    showsScrollRef.value?.setScrollTop?.(0)
    void loadBilibiliRooms(false)
    return
  }
  void reload()
})

function openBilibiliRoom(room: BilibiliFollowedRoom) {
  trackEvent('bilibili:follow_open')
  openBilibiliLive(room)
}

onMounted(async () => {
  await refreshBilibiliAccess()
  await loadFirstScreen()
})

// KeepAlive 页面从设置页返回时重新校验 Cookie 有效性（设置页可能刚保存/清除 Cookie）
let hasActivated = false
onActivated(async () => {
  if (!hasActivated) {
    hasActivated = true
    return
  }
  await refreshBilibiliAccess()
  if (activeTab.value === 'bilibili' && bilibiliEnabled.value)
    void loadBilibiliRooms(false)
})

const todayShows = computed(() => showList.value.filter(show => isTodayShow(show)))
const recentShows = computed(() => showList.value.filter(show => !isTodayShow(show)))

// 首屏/切换团体时展示接近真实分区的骨架；已有数据刷新不整页遮罩
const showSkeleton = computed(() =>
  initialLoading.value && showList.value.length === 0 && historyList.value.length === 0)
const pageSkeleton = computed(() => {
  if (activeTab.value === 'bilibili')
    return bilibiliLoading.value && bilibiliRooms.value.length === 0
  return showSkeleton.value
})
</script>

<template>
  <div class="page-root">
    <!-- 左上角浮动切换：48 分团 + Cookie 有效时的 Bilibili 关注直播；双击当前 tab 刷新列表 -->
    <FloatingTabBar
      :tabs="visibleTabs"
      :active="activeTab"
      @change="activeTab = $event"
      @refresh="refresh"
    />
    <el-scrollbar
      ref="showsScrollRef"
      class="scrollbar-wrapper"
      :distance="10"
      @end-reached="onInfiniteScroll"
    >
      <div v-if="pageSkeleton" class="shows-container">
        <CardSkeletonGrid
          :count="3"
          min-item-width="var(--show-min)"
          gap="var(--show-gap)"
          aspect-ratio="16 / 9"
          :line-widths="[72, 42]"
          heading
        />
        <CardSkeletonGrid
          class="skeleton-section"
          :count="3"
          min-item-width="var(--show-min)"
          gap="var(--show-gap)"
          aspect-ratio="16 / 9"
          :line-widths="[72, 42]"
          heading
        />
      </div>

      <div v-else class="shows-container">
        <template v-if="activeTab === 'bilibili'">
          <template v-if="bilibiliRooms.length">
            <h2 class="section-title section-title--live">
              正在直播
            </h2>
            <div class="shows-list">
              <div
                v-for="room in bilibiliRooms"
                :key="room.roomId"
                class="show-item lift-card clickable"
                @click="openBilibiliRoom(room)"
              >
                <BilibiliFollowCard :room="room" />
              </div>
            </div>
          </template>
          <div v-else-if="bilibiliError" class="bilibili-error">
            <p>{{ bilibiliError }}</p>
            <el-button type="primary" @click="loadBilibiliRooms(true)">
              重试
            </el-button>
          </div>
          <el-empty
            v-else-if="bilibiliLoaded && !bilibiliLoading"
            class="page-empty"
            :image-size="120"
            description="关注的直播间暂时都没有开播"
          />
        </template>

        <template v-else>
          <template v-if="todayShows.length">
            <h2 class="section-title section-title--live">
              即将开始
            </h2>
            <div class="shows-list">
              <el-tooltip
                v-for="show in todayShows"
                :key="show.liveId"
                :content="showLockedHint(show)"
                :disabled="isShowLive(show)"
                placement="top"
                :show-after="300"
              >
                <div
                  class="show-item lift-card"
                  :class="isShowLive(show) ? 'clickable' : 'is-disabled'"
                  @click="onShowClick(show)"
                >
                  <ShowCard :show="show" :hint="showLockedHint(show)" />
                </div>
              </el-tooltip>
            </div>
          </template>

          <template v-if="recentShows.length">
            <h2 class="section-title">
              最近公演
            </h2>
            <div class="shows-list">
              <el-tooltip
                v-for="show in recentShows"
                :key="show.liveId"
                :content="showLockedHint(show)"
                :disabled="isShowLive(show)"
                placement="top"
                :show-after="300"
              >
                <div
                  class="show-item lift-card"
                  :class="isShowLive(show) ? 'clickable' : 'is-disabled'"
                  @click="onShowClick(show)"
                >
                  <ShowCard :show="show" :hint="showLockedHint(show)" />
                </div>
              </el-tooltip>
            </div>
          </template>

          <template v-if="historyList.length">
            <h2 class="section-title section-title--muted">
              历史公演
            </h2>
            <div class="shows-list">
              <div
                v-for="show in historyList"
                :key="show.liveId"
                class="show-item lift-card clickable"
                @click="openShowPlayback(show)"
              >
                <ShowCard :show="show" />
              </div>
            </div>
          </template>

          <el-empty
            v-if="!showList.length && !historyList.length && !initialLoading && !loading && !historyLoading"
            class="page-empty"
            :image-size="120"
            description="暂无演出信息，换个团体看看吧"
          />
        </template>
      </div>
      <div v-if="activeTab !== 'bilibili' && noMore && historyNoMore" class="list-end">
        没有更多公演了
      </div>
    </el-scrollbar>
    <!-- 右上角浮动操作条：磨砂玻璃 dock 衬托刷新按钮，空数据时也可用 -->
    <FloatingRefreshDock
      :loading="loading || historyLoading || bilibiliLoading"
      @refresh="refresh"
    />
  </div>
</template>

<style scoped>
/* 页面骨架（相对定位 + 裁剪）见全局 .page-root */

.shows-container {
  /* 顶部留出左上角浮动切换器的空间（--tabbar-offset-top），避免遮挡内容 */
  padding: var(--page-pad);
}

.skeleton-section {
  margin-top: 20px;
}

.shows-list {
  padding-bottom: 20px;
  display: grid;
  gap: var(--show-gap);
  grid-template-columns: repeat(auto-fill, minmax(var(--show-min), 1fr));
}

/* 排期卡片外层的 el-tooltip 包裹层承接 grid 列宽，卡片自己撑满 */
.shows-list :deep(.el-tooltip__trigger) {
  display: block;
  min-width: 0;
  height: 100%;
}

.show-item {
  min-width: 0;
  height: 100%;
  /* 拉满行高，与其他卡片等高 */
  display: flex;
  flex-direction: column;
}

.show-item > :deep(.show-card) {
  flex: 1;
  display: flex;
  flex-direction: column;
}

/* 卡片皮肤与 .clickable / .is-disabled 的差别见全局 .lift-card */

.bilibili-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 48px 16px;
  color: var(--el-text-color-secondary);
  font-size: 14px;
  text-align: center;
}
</style>
