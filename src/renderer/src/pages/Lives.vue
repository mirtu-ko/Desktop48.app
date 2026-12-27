<script setup lang="ts">
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import type { MemberInfo } from '@preload/ipc-contract'
import type { LiveListItem as LiveListItemData, LiveListItemView } from '@renderer/services/api-types'
import FloatingRefreshDock from '@renderer/components/ui/FloatingRefreshDock.vue'
import LiveCompanionSection from '@renderer/components/ui/LiveCompanionSection.vue'
import LiveItem from '@renderer/components/ui/LiveItem.vue'
import LiveTabBar from '@renderer/components/ui/LiveTabBar.vue'
import MemberDetailCard from '@renderer/components/ui/MemberDetailCard.vue'
import CardSkeletonGrid from '@renderer/components/ui/skeleton/CardSkeletonGrid.vue'
import { useLiveIdle } from '@renderer/composables/use-live-idle'
import { useMemberDetail } from '@renderer/composables/use-member-detail'
import { useActiveFollows } from '@renderer/composables/use-pocket-follow'
import {
  MAX_ONGOING_SHOWS,
  shouldShowOngoingShowsInList,
  useShowActions,
} from '@renderer/composables/use-show-actions'
import EventBus from '@renderer/services/event-bus'
import useFloatPlayersStore from '@renderer/stores/float-players'
import { LIVE_STATUS_POLL_MS, useLiveStatusStore } from '@renderer/stores/live-status'
import { useBlockedMembersStore } from '@renderer/stores/member-flags'
import { debugLog } from '@renderer/utils/debug'
import Tools from '@renderer/utils/tools'
import dayjs from 'dayjs'
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const route = useRoute()
const router = useRouter()

// 独立播放窗：直播/回放/公演共用全局播放挂载点
const { openLive, openPlayback, openBilibiliLive } = useFloatPlayersStore()

// 空态公演预告的点击选路：与公演页同一份实现（进行中开直播 / 其余提示原因），见 use-show-actions
const { onShowClick } = useShowActions()

// 关注与屏蔽名单：模块级共享状态（与成员页共用同一份），页面被 keep-alive 缓存，
// 屏蔽与关注变更均直接驱动当前列表就地响应，无需等下次手动刷新
const { followedMembers, refreshFollowedMembers, isFollowed } = useActiveFollows()
const { ensureBlockedLoaded, isBlocked } = useBlockedMembersStore()
const { lastFetchedAt, refreshLiveStatus, removeLive, acquireLiveStatusPolling } = useLiveStatusStore()

// 成员详情卡片：点卡片上的成员名打开，详情按 userId 反查（数据源见 stores/member-directory）
const {
  selectedMember,
  detailFollowed,
  detailBlocked,
  openMemberDetail,
  closeMemberDetail,
  toggleFollowMember,
  toggleBlockMember,
} = useMemberDetail()

const liveScrollRef = ref<any>(null)

/** 页面可见期间持续持有共享直播轮询（列表态与空态同一套 180s 定时） */
const pageActive = ref(false)
let releaseLiveStatusPolling: (() => void) | null = null
function syncLiveStatusPolling(): void {
  if (pageActive.value && !releaseLiveStatusPolling) {
    releaseLiveStatusPolling = acquireLiveStatusPolling()
  }
  else if (!pageActive.value && releaseLiveStatusPolling) {
    releaseLiveStatusPolling()
    releaseLiveStatusPolling = null
  }
}

/** 直播列表状态：refreshLiveStatus 已返回全量数组，shallowRef 避免为不可变快照逐项创建深层代理 */
const liveList = shallowRef<LiveListItemView[]>([])
const loading = ref(false)
const loadFailed = ref(false)
const listSettled = ref(false)
const lastLoadFailed = ref(false)
let liveListRequestSeq = 0
/** 本页最近一次成功同步到共享 store 的时刻：onActivated 用来判断切回时是否过期 */
let lastSyncedAt = 0

/** 会话级成员信息缓存：刷新列表时复用同批在播成员，避免重复 IPC；成员库更新时清空 */
const memberInfoCache = new Map<number, MemberInfo | null>()

function onMembersUpdated(): void {
  memberInfoCache.clear()
}

async function enrichLiveItemCached(item: LiveListItemData): Promise<LiveListItemView> {
  const userId = Tools.normalizeUserId(item.userInfo.userId)
  let member: MemberInfo | null
  if (memberInfoCache.has(userId)) {
    member = memberInfoCache.get(userId) ?? null
  }
  else {
    try {
      member = await window.mainAPI.getMemberInfo(userId) ?? null
      memberInfoCache.set(userId, member)
    }
    catch (e) {
      member = null
      console.error('获取成员信息失败:', e)
      debugLog('list', `②补全降级: liveId=${item.liveId} 成员 ${item.userInfo.userId} 查询失败 → member=null（卡片降级渲染）`)
    }
  }
  return {
    ...item,
    cover: Tools.pictureUrls(item.coverPath),
    date: dayjs(Number.parseFloat(item.ctime)).format('YYYY-MM-DD HH:mm:ss'),
    member,
  }
}

/** 拉取全量在播列表并补全展示信息；序号拦截乱序回包，软刷新失败保留旧列表 */
async function loadLiveList({ force = false, silent = false }: { force?: boolean, silent?: boolean } = {}): Promise<void> {
  const seq = ++liveListRequestSeq
  loading.value = true
  loadFailed.value = false
  try {
    const [items] = await Promise.all([
      refreshLiveStatus(force, { silent }),
      ensureBlockedLoaded(),
    ])
    if (seq !== liveListRequestSeq)
      return
    lastSyncedAt = lastFetchedAt.value || Date.now()
    const unblocked = items.filter(item => !isBlocked(item.userInfo?.userId))
    const enriched = await Promise.all(unblocked.map(item => enrichLiveItemCached(item)))
    if (seq !== liveListRequestSeq)
      return
    liveList.value = enriched
  }
  catch (e: any) {
    if (seq !== liveListRequestSeq)
      return
    loadFailed.value = true
    debugLog('list', `直播列表加载失败: ${e?.message || e}`)
  }
  finally {
    if (seq === liveListRequestSeq) {
      loading.value = false
      listSettled.value = true
      lastLoadFailed.value = loadFailed.value
    }
  }
}

/** 手动刷新递增，让同一封面的失败图也强制重新请求 */
const imageVersion = ref(0)
const noMore = computed(() => listSettled.value && !loading.value)

/** 已过滤本地屏蔽成员的可见直播列表：在详情卡内屏蔽/取消屏蔽成员时就地生效 */
const visibleLiveList = computed(() => liveList.value.filter(item => !isBlocked(item.userInfo?.userId)))

/**
 * 页面展示态的唯一真值来源（模板分支与空态轮询共用，避免多处各写一遍判定）：
 * - list：有直播。刷新走软刷新，期间旧卡片保留，不会掉回下面三种状态
 * - skeleton：首屏尚未落定
 * - error：列表为空且最近一次加载失败 —— 与「确实没人直播」区分开，不让断网伪装成空态
 * - idle：列表为空且加载成功 —— 白天无人直播的等待位
 */
type LiveViewState = 'list' | 'skeleton' | 'error' | 'idle'
const viewState = computed<LiveViewState>(() => {
  if (visibleLiveList.value.length > 0)
    return 'list'
  if (!listSettled.value)
    return 'skeleton'
  return lastLoadFailed.value ? 'error' : 'idle'
})

/** 关注名单非空才值得重排：空名单直接复用原数组，省掉一次全量拷贝 + 排序 */
const hasFollowed = computed(() => followedMembers.value.length > 0)

/** 关注成员优先展示：比较器只输出布尔值差，配合稳定排序，组内各自保持接口返回顺序。
 * userId 归一化集中在 store 的 isFollowed，页面不自己 parseInt */
const orderedLiveList = computed(() => {
  const list = visibleLiveList.value
  if (!hasFollowed.value)
    return list
  return [...list].sort(
    (a, b) => Number(isFollowed(b.userInfo.userId)) - Number(isFollowed(a.userInfo.userId)),
  )
})

/** 已加载列表里关注成员的直播条数：dock 文案据此说明「优先展示」是否已生效 */
const followedLiveCount = computed(() => visibleLiveList.value.filter(item => isFollowed(item.userInfo.userId)).length)

/** 只看关注成员开关（点右上角 Dock 关注数切换）；无关注直播时自动复位，避免停在空筛选页 */
const onlyFollowed = ref(false)
watch(followedLiveCount, (count) => {
  if (count === 0 && onlyFollowed.value)
    onlyFollowed.value = false
})

const displayedLiveList = computed(() => (
  onlyFollowed.value
    ? orderedLiveList.value.filter(item => isFollowed(item.userInfo.userId))
    : orderedLiveList.value
))

/** 列表态直播人数较少（<10）且未开启「只看关注」时伴随展示进行中公演（复用 useLiveIdle 排期缓存） */
const needOngoingShows = computed(() => (
  viewState.value === 'list' && shouldShowOngoingShowsInList(visibleLiveList.value.length, onlyFollowed.value)
))

/**
 * 空态（白天无人直播）的等待期内容：静默轮询感知开播 + 公演排期预告 + 最近回放。
 * 轮询只在「本页可见 + 空态」时运行，发现新直播即交回列表（refreshList）；
 * 可见性由 composable 自己挂 onMounted / onActivated / onDeactivated 维护，页面无需接线。
 * B 站关注直播预览同时服务空态与列表态在播较少（与进行中公演同一判定条件）。
 */
const {
  shows: previewShows,
  showsTitle: previewShowsTitle,
  showsLoaded: previewShowsLoaded,
  hasShows: hasPreviewShows,
  ongoingShows,
  refreshShows,
  removeShow,
  playbacks: previewPlaybacks,
  playbacksTitle: previewPlaybacksTitle,
  hasPlaybacks: hasPreviewPlaybacks,
  previewBilibiliRooms,
  bilibiliRoomCount,
  hasBilibiliRooms,
  refreshBilibiliRooms,
  lastCheckText,
  waitedText,
} = useLiveIdle({
  // 首屏未落定 / 加载失败都不算空态：前者会在每次进页面时白拉一次公演，后者应由用户重试
  isEmpty: () => viewState.value === 'idle',
  onLiveFound: () => refreshList(false, true),
  wantBilibiliRooms: () => needOngoingShows.value,
})

const showOngoingShowsSection = computed(() => (
  needOngoingShows.value && ongoingShows.value.length > 0
))

/** 列表态在播较少且 Cookie 有效、B 站关注里有正在开播的房间时，额外展示 Bilibili 直播分区 */
const showBilibiliRoomsSection = computed(() => (
  needOngoingShows.value && hasBilibiliRooms.value
))

/** 卡片区最多展示 4 场，标题仍保留进行中总场数（与空态 todayShows/previewShows 同口径） */
const displayedOngoingShows = computed(() => ongoingShows.value.slice(0, MAX_ONGOING_SHOWS))

watch(needOngoingShows, (need) => {
  if (need)
    void refreshShows(false)
}, { immediate: true })

// 点击卡片：以独立播放窗打开直播，可边看边继续浏览列表
function play(item: LiveListItemData) {
  openLive({
    liveId: item.liveId,
    nickname: item.userInfo.nickname,
    title: item.title ?? '',
    startTime: Number.parseInt(item.ctime),
    liveType: item.liveType ?? 1,
    liveMode: item.liveMode ?? 0,
  })
}

/**
 * 空态里的回放卡片：以独立播放窗打开（与回放页 onPlaybackClick 同口径，
 * 标题缺失时用主播名兜底 —— 播放窗标题栏需要非空）。
 */
function openPlaybackItem(item: LiveListItemView) {
  openPlayback({
    liveId: item.liveId,
    nickname: item.userInfo.nickname,
    title: item.title || item.userInfo.nickname,
    startTime: Number.parseInt(item.ctime),
    liveType: item.liveType ?? 1,
  })
}

/** 空态里的 B 站关注直播：与 Bilibili 子页打开同一路独立播放窗（liveId 加 bili- 前缀） */
function openBilibiliRoom(room: BilibiliFollowedRoom) {
  openBilibiliLive(room)
}

/** 空态分区的「查看全部」：跳到对应列表页；本页被 keep-alive 缓存，返回时等待状态仍在 */
function goToAll(path: string) {
  router.push(path)
}

// 只刷新当前可见列表
function onLivesRefresh() {
  if (route.path === '/lives')
    refreshList()
}

/**
 * 浮窗放流失败（流已不存在/直播下架）：只把这一条从本页列表摘掉，不整页重拉。
 * 摘空后 viewState 自然进入 idle，由空态轮询接管。
 * 必须同步摘掉共享 store 里的同一场，避免空态轮询立刻判定「发现新直播」形成循环。
 */
function onLiveUnavailable(liveId: string) {
  const index = liveList.value.findIndex(item => item.liveId === liveId)
  debugLog('list', `③收到下架广播: ${liveId}（来自播放器链的 live-unavailable 事件）在本页列表中: ${index !== -1}${index !== -1 ? ' → 从列表移除' : ' → 忽略'}`)
  if (index !== -1)
    liveList.value = liveList.value.filter(item => item.liveId !== liveId)
  removeLive(liveId)
  removeShow(liveId)
}

// 手动/自动刷新：回到列表顶部并软刷新（旧卡片保留到新数据落地，失败则原样保留）。
// forceLiveStatus=false 用于空态唤醒或切回同步，直接复用共享 store 缓存，零重复请求。
function refreshList(forceLiveStatus = true, silent = false) {
  imageVersion.value += 1
  liveScrollRef.value?.setScrollTop?.(0)
  void loadLiveList({ force: forceLiveStatus, silent })
  // 空态或列表态少直播时同步刷新公演排期，手动刷新可立即感知公演开演/结束
  if (viewState.value === 'idle' || needOngoingShows.value) {
    void refreshShows(forceLiveStatus)
    // B 站关注直播由 useLiveCompanionFeeds 随空态/列表条件与页面激活自动加载；
    // 这里只在手动刷新时强制刷新，避免激活回页时与 watcher 重复请求
    if (forceLiveStatus)
      void refreshBilibiliRooms(true)
  }
}

/** 后台共享刷新落定后，列表态本地列表同步最新缓存（命中新鲜缓存，不再打接口） */
watch(lastFetchedAt, (at) => {
  if (!at || !pageActive.value || loading.value || viewState.value !== 'list' || at <= lastSyncedAt)
    return
  refreshList(false, true)
})

function activatePage(): void {
  pageActive.value = true
  syncLiveStatusPolling()
}

function deactivatePage(): void {
  pageActive.value = false
  syncLiveStatusPolling()
}

onMounted(() => {
  activatePage()
  void loadLiveList()
  refreshFollowedMembers()
  EventBus.on('live-unavailable', onLiveUnavailable)
  // 双击底部 Dock 的直播项（根组件广播）：回顶由根组件做，这里只负责刷新当前可见的列表
  EventBus.on('lives-refresh', onLivesRefresh)
  EventBus.on('members-updated', onMembersUpdated)
})

// KeepAlive 切回直播页：若列表超过新鲜期或其它页已更新共享直播状态，静默软刷新避免停留在旧列表
onActivated(() => {
  activatePage()
  if (!listSettled.value || loading.value || viewState.value !== 'list')
    return
  const stale = Date.now() - lastSyncedAt >= LIVE_STATUS_POLL_MS
  const storeNewer = lastFetchedAt.value > lastSyncedAt
  if (stale || storeNewer)
    refreshList(false, true)
  else if (needOngoingShows.value)
    void refreshShows(false)
})

onDeactivated(() => {
  deactivatePage()
})

// keep-alive 缓存页面重开不重复 mount，轮询与事件都要在停用/卸载时收尾
onUnmounted(() => {
  deactivatePage()
  EventBus.off('live-unavailable', onLiveUnavailable)
  EventBus.off('lives-refresh', onLivesRefresh)
  EventBus.off('members-updated', onMembersUpdated)
})
</script>

<template>
  <div class="page-root">
    <!-- 左上角浮层 tab：在直播与回放之间切换，悬浮于列表之上；双击当前 tab 刷新 -->
    <LiveTabBar @refresh="refreshList" />

    <div class="live-main">
      <!-- 空态灵动岛：脱离滚动流，固定在页面顶部 -->
      <div
        v-if="viewState === 'idle'"
        class="idle-head frosted-surface"
        :class="{ 'is-checking': loading }"
        role="status"
      >
        <span class="idle-dot" aria-hidden="true" />
        <div class="idle-head-main">
          <p class="idle-title">
            当前没有成员直播
          </p>
          <p class="idle-sub">
            {{ loading ? '正在检查开播…' : '监控中，每 180 秒自动刷新检查' }}
          </p>
        </div>
        <div class="idle-meta">
          <span class="idle-waited">{{ waitedText }}</span>
          <span class="idle-check">上次检查 {{ lastCheckText }}</span>
        </div>
      </div>
      <!-- 首屏骨架：比全屏 loading 蒙层更稳定，能预先表达卡片布局和即将出现的内容 -->
      <el-scrollbar
        v-if="viewState === 'skeleton'"
        class="scrollbar-wrapper"
      >
        <CardSkeletonGrid
          class="live-skeleton"
        />
      </el-scrollbar>

      <!-- 错误态：列表为空且加载失败。单独成页，不让断网伪装成「当前没有直播」 -->
      <el-scrollbar
        v-else-if="viewState === 'error'"
        class="scrollbar-wrapper"
      >
        <div class="live-error" role="alert">
          <p class="live-error-title">
            直播列表加载失败
          </p>
          <p class="live-error-sub">
            请检查网络连接后重试
          </p>
          <el-button type="primary" round :loading="loading" @click="refreshList()">
            重新加载
          </el-button>
        </div>
      </el-scrollbar>

      <!-- 空态：白天无人直播时的等待位 -->
      <el-scrollbar
        v-else-if="viewState === 'idle'"
        class="scrollbar-wrapper"
      >
        <div class="live-idle">
          <!-- Cookie 有效且 B 站关注里有正在开播的直播间：排在最前，时间敏感度最高 -->
          <LiveCompanionSection
            v-if="hasBilibiliRooms"
            kind="bilibili"
            :title="`Bilibili 正在直播 · ${bilibiliRoomCount} 个`"
            more-label="查看全部 Bilibili 关注直播"
            :bilibili-rooms="previewBilibiliRooms"
            @more="goToAll('/lives/bilibili')"
            @select-bilibili-room="openBilibiliRoom"
          />

          <LiveCompanionSection
            v-if="hasPreviewShows"
            kind="shows"
            :title="previewShowsTitle"
            more-label="查看全部公演"
            :shows="previewShows"
            enable-show-tooltip
            @more="goToAll('/shows')"
            @select-show="onShowClick"
          />
          <p v-else-if="previewShowsLoaded" class="idle-hint">
            近期也没有公演排期，晚点再来看看吧
          </p>

          <template v-if="hasPreviewPlaybacks">
            <h2 class="section-title">
              {{ previewPlaybacksTitle }}
              <button
                type="button"
                class="section-more"
                aria-label="查看全部回放"
                @click="goToAll('/lives/playbacks')"
              >
                查看全部
              </button>
            </h2>
            <div class="idle-playbacks">
              <div
                v-for="item in previewPlaybacks"
                :key="item.liveId"
                class="idle-playback"
                @click="openPlaybackItem(item)"
              >
                <!-- enrichLiveItem 已在取数阶段补全 cover/date/member，渲染时必然就绪。
                     空态回放只作等待期消遣，不传 followed：去掉关注成员的黄色描边与徽章，
                     关注来源由分区标题「看看回放 · 你关注的成员」说明 -->
                <LiveItem
                  :item="item"
                  :image-version="imageVersion"
                  date-mode="relative"
                  @select-member="id => openMemberDetail(id, 'live')"
                />
              </div>
            </div>
          </template>
        </div>
      </el-scrollbar>

      <el-scrollbar
        v-else
        ref="liveScrollRef"
        class="scrollbar-wrapper"
      >
        <div class="card-grid">
          <div
            v-for="item in displayedLiveList"
            :key="item.liveId"
            class="live-item"
            @click="play(item)"
          >
            <LiveItem
              :item="item"
              :image-version="imageVersion"
              :followed="isFollowed(item.userInfo.userId)"
              @select-member="id => openMemberDetail(id, 'live')"
            />
          </div>
        </div>
        <section v-if="showOngoingShowsSection" class="live-ongoing-shows">
          <LiveCompanionSection
            kind="shows"
            :title="`正在公演 · ${ongoingShows.length} 场`"
            more-label="查看全部公演"
            :shows="displayedOngoingShows"
            @more="goToAll('/shows')"
            @select-show="onShowClick"
          />
        </section>
        <section v-if="showBilibiliRoomsSection" class="live-bilibili-rooms">
          <LiveCompanionSection
            kind="bilibili"
            :title="`Bilibili直播 · ${bilibiliRoomCount} 场`"
            more-label="查看全部 Bilibili 关注直播"
            :bilibili-rooms="previewBilibiliRooms"
            @more="goToAll('/lives/bilibili')"
            @select-bilibili-room="openBilibiliRoom"
          />
        </section>
        <div v-if="onlyFollowed" class="list-end">
          已筛选 · 仅显示关注的 {{ displayedLiveList.length }} 个直播
        </div>
        <div v-else-if="noMore" class="list-end">
          没有更多直播了
        </div>
      </el-scrollbar>

      <!-- 右上角浮动操作条：不占行，内容从下方滚过呈现磨砂玻璃 -->
      <FloatingRefreshDock
        :loading="loading"
        title="刷新"
        @refresh="refreshList"
      >
        <!-- 已加载计数；有关注直播时多出「只看关注 / 全部」切换 -->
        <span v-if="visibleLiveList.length" class="dock-note">
          已加载 {{ visibleLiveList.length }} 个直播<template v-if="followedLiveCount">
            ·
            <button
              type="button"
              class="dock-filter"
              :class="{ 'is-active': onlyFollowed }"
              :aria-pressed="onlyFollowed"
              :title="onlyFollowed ? '点击显示全部直播' : '点击只看关注成员'"
              @click="onlyFollowed = !onlyFollowed"
            >
              只看关注 ({{ followedLiveCount }})
            </button>
          </template>
        </span>
      </FloatingRefreshDock>
    </div>

    <!-- 成员详情卡片：与成员页共用同一份合并详情（点卡片上的成员名打开） -->
    <MemberDetailCard
      :member="selectedMember"
      :blocked="detailBlocked"
      :followed="detailFollowed"
      @close="closeMemberDetail"
      @toggle-block="toggleBlockMember"
      @toggle-follow="toggleFollowMember"
    />
  </div>
</template>

<style scoped lang="scss">
/* 页面骨架（相对定位 + 裁剪）由模板上的全局 .page-root 提供 */

.live-main {
  position: relative;
  height: 100%;
  overflow: hidden;
}

/* 滚动区给 Dock 的底部预留见全局 .page-root .el-scrollbar__view */

.live-skeleton {
  padding: var(--page-pad);
}

/* 空态（白天无人直播）：顶部灵动岛 + 公演预告。
 * 外层是 el-scrollbar，内容随页面滚动，故这里只负责内边距与纵向节奏 */
.live-idle {
  display: flex;
  flex-direction: column;
  padding: var(--page-pad);
}

/* 空态灵动岛：与左上 tab / 右上 Dock 共用 .frosted-surface 浅色玻璃，三个顶部浮层同一套观感。
 * 严格水平居中（left:50% + translateX(-50%)）；左上 tab 栏右边界约 216px，两侧各预留 224px，
 * 居中时不压任一浮层；主窗口 minWidth 720px，max() 兜住缩放后的极窄视口 */
.idle-head {
  --idle-side-reserve: 224px;

  position: absolute;
  top: var(--float-top);
  left: 50%;
  z-index: 6;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 14px;
  width: fit-content;
  max-width: max(160px, calc(100% - var(--idle-side-reserve) - var(--idle-side-reserve)));
  padding: 8px 20px;
  border-radius: var(--radius-pill);
  animation: idle-head-in 0.32s ease-out;

  /* 直播语义色呼吸点：静态柔光底 + 雷达扩散圈，表达「正在自动检查开播」而非纯装饰 */
  .idle-dot {
    position: relative;
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--color-lives);
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--color-lives) 14%, transparent);

    &::after {
      content: '';
      position: absolute;
      inset: -4px;
      border-radius: 50%;
      background: color-mix(in srgb, var(--color-lives) 32%, transparent);
      animation: idle-dot-ping 2.4s ease-out infinite;
    }
  }

  &.is-checking .idle-dot::after {
    animation-duration: 1.1s;
  }

  .idle-head-main {
    min-width: 0;
  }

  .idle-title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    line-height: 1.4;
    white-space: nowrap;
    color: var(--el-text-color-primary);
  }

  .idle-sub {
    margin: 2px 0 0;
    overflow: hidden;
    font-size: 11px;
    line-height: 1.5;
    white-space: nowrap;
    color: var(--el-text-color-secondary);
    text-overflow: ellipsis;
  }

  /* 右侧动态信息区：两行右对齐，与左侧标题/副题的高度节奏对齐，发丝线分隔 */
  .idle-meta {
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    padding-left: 14px;
    border-left: 1px solid var(--el-border-color-lighter);
  }

  /* 已等待时长是唯一随时间跳动的值，用直播玫红混主文字色兼顾浅/深色对比度 */
  .idle-waited {
    font-size: 12px;
    font-weight: 600;
    line-height: 1.4;
    color: color-mix(in srgb, var(--color-lives) 72%, var(--el-text-color-primary));
    white-space: nowrap;
  }

  .idle-check {
    font-size: 11px;
    line-height: 1.4;
    color: var(--el-text-color-placeholder);
    white-space: nowrap;
  }
}

/* 居中依赖 transform，入场动画必须连同横向 -50% 一起写，否则入场瞬间会横向跳动 */
@keyframes idle-head-in {
  from {
    opacity: 0;
    transform: translate(-50%, -8px);
  }

  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}

@keyframes idle-dot-ping {
  0% {
    opacity: 0.5;
    transform: scale(0.6);
  }

  100% {
    opacity: 0;
    transform: scale(1.9);
  }
}

@media (prefers-reduced-motion: reduce) {
  .idle-head {
    animation: none;
  }

  .idle-dot::after {
    opacity: 0;
    animation: none;
  }
}

/* 回放预告网格：列宽与直播/回放列表页的 .card-grid 同口径（1:1 封面） */
.idle-playbacks {
  display: grid;
  gap: var(--card-gap);
  grid-template-columns: repeat(auto-fill, minmax(min(var(--card-min), 100%), 1fr));
}

.idle-playback {
  min-width: 0;
}

/* 错误态：与空态同一套留白节奏，居中给出原因 + 重试入口 */
.live-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: calc(var(--page-pad) * 4) var(--page-pad);
  text-align: center;

  .live-error-title {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .live-error-sub {
    margin: 0 0 8px;
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }
}

.idle-hint {
  margin: 20px 0 0;
  font-size: 13px;
  color: var(--el-text-color-placeholder);
}

/* 回放分区标题右侧的「查看全部」 */
.section-more {
  order: 1;
  flex: none;
  margin-left: 8px;
  padding: 2px 8px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--st-accent);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color 0.2s ease,
    box-shadow 0.2s ease;

  &::after {
    content: '→';
    margin-left: 4px;
  }

  &:hover {
    background: color-mix(in srgb, var(--st-accent) 14%, transparent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--st-accent) 30%, transparent);
  }
}

/* 窗口下限 720px：760px 以下先收起右侧动态信息，680px 以下再收起副题，
 * 始终不让胶囊压住左上 tab 栏 */
@media (max-width: 760px) {
  .idle-head .idle-meta {
    display: none;
  }
}

@media (max-width: 680px) {
  .idle-head .idle-sub {
    display: none;
  }
}

.live-item {
  min-width: 0;
}

/* 列表态直播人数较少时伴随展示的进行中公演 / Bilibili 直播分区，左右边距与 .card-grid 对齐 */
.live-ongoing-shows,
.live-bilibili-rooms {
  padding: 0 var(--space-page-x) 8px;
}

/* Dock 关注过滤按钮：默认低调融入计数文案，hover/激活呈关注金胶囊 */
.dock-filter {
  padding: 1px 8px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  transition:
    background-color 0.2s ease,
    color 0.2s ease,
    box-shadow 0.2s ease;

  &:hover {
    background: color-mix(in srgb, var(--color-follow) 14%, transparent);
    color: color-mix(in srgb, var(--color-follow) 72%, var(--el-text-color-primary));
  }

  &.is-active {
    background: color-mix(in srgb, var(--color-follow) 18%, transparent);
    color: color-mix(in srgb, var(--color-follow) 78%, var(--el-text-color-primary));
    font-weight: 600;
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--color-follow) 40%, transparent);
  }
}
</style>
