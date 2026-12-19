<script setup lang="ts">
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import BilibiliFollowCard from '@renderer/components/ui/BilibiliFollowCard.vue'
import FloatingRefreshDock from '@renderer/components/ui/FloatingRefreshDock.vue'
import LiveTabBar from '@renderer/components/ui/LiveTabBar.vue'
import CardSkeletonGrid from '@renderer/components/ui/skeleton/CardSkeletonGrid.vue'
import { useBilibiliAccess } from '@renderer/composables/use-bilibili-access'
import EventBus from '@renderer/services/event-bus'
import { useFloatPlayersStore } from '@renderer/stores/float-players'
import { countBucket, trackEvent } from '@renderer/utils/umami'
import { onActivated, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

/**
 * 直播页 · Bilibili 子页：用已保存的 B 站 Cookie 展示「关注的、正在直播的」房间。
 *
 * 只在自己的路由被打开时才请求关注接口（带 Cookie，主进程有 60 秒缓存与风控冷却），
 * 不跟随 48 成员直播的定时轮询；列表为空 / 失败 / 加载中各自成态，不借用直播页的空态灵动岛。
 * Cookie 未配置或失效时入口不展示，误入本路由则回退到「直播」子页。
 */
const route = useRoute()
const router = useRouter()
const { bilibiliEnabled, refreshBilibiliAccess } = useBilibiliAccess()
const { openBilibiliLive } = useFloatPlayersStore()

const scrollRef = ref<any>(null)
const rooms = ref<BilibiliFollowedRoom[]>([])
const loading = ref(false)
const loaded = ref(false)
const error = ref('')
/** 请求序号：重复刷新或 Cookie 切换时丢弃旧响应的落库，避免旧账号结果覆盖新列表 */
let loadSeq = 0

function getErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^Error:\s*/, '')
    .replace(/^BilibiliFollowListError:\s*/, '')
    .trim()
}

/** 失败原因只上报低基数分类，不把接口原始文案带进埋点 */
function getBilibiliFollowFailReason(message: string): string {
  if (message.includes('Cookie'))
    return 'cookie'
  if (message.includes('风控'))
    return 'risk'
  if (message.includes('网络') || message.includes('HTTP'))
    return 'network'
  return 'api'
}

/** Cookie 不可用：本子页不对外开放，退回 48 成员直播页 */
function leaveDisabled() {
  if (route.path === '/lives/bilibili')
    void router.replace('/lives')
}

async function loadRooms(force = false) {
  const seq = ++loadSeq
  loading.value = true
  error.value = ''
  // 空列表时的重试 / 刷新回到骨架态，不让「暂时都没有开播」在请求期间冒充结果
  loaded.value = false
  try {
    const roomsList = await window.mainAPI.getBilibiliFollowedLiveRooms(force)
    if (seq !== loadSeq)
      return
    rooms.value = roomsList
    loaded.value = true
    trackEvent('bilibili:follow_load', { result: 'ok', count: countBucket(roomsList.length) })
  }
  catch (err) {
    if (seq !== loadSeq)
      return
    rooms.value = []
    loaded.value = true
    const message = getErrorMessage(err) || '获取 B 站关注直播失败'
    error.value = message
    trackEvent('bilibili:follow_load', { result: 'fail', reason: getBilibiliFollowFailReason(message) })
    // Cookie 在新请求时失效：重新校验，确认失效后由这里回退（tab 由 LiveTabBar 据共享状态隐藏）
    if (message.includes('Cookie')) {
      void refreshBilibiliAccess().then(() => {
        if (!bilibiliEnabled.value)
          leaveDisabled()
      })
    }
  }
  finally {
    if (seq === loadSeq)
      loading.value = false
  }
}

/** 进入 / 切回本页：先校验 Cookie，再按缓存策略拉关注列表（force 仅手动刷新 / 重试用） */
async function enter() {
  await refreshBilibiliAccess()
  if (!bilibiliEnabled.value) {
    leaveDisabled()
    return
  }
  scrollRef.value?.setScrollTop?.(0)
  trackEvent('bilibili:tab_open')
  void loadRooms(false)
}

/** 手动刷新（右上角按钮 / 双击当前 tab）：绕过缓存，主进程侧有 15 秒强制刷新冷却 */
function refresh() {
  if (!bilibiliEnabled.value)
    return
  scrollRef.value?.setScrollTop?.(0)
  void loadRooms(true)
}

function openBilibiliRoom(room: BilibiliFollowedRoom) {
  trackEvent('bilibili:follow_open')
  openBilibiliLive(room)
}

/** 双击底部 Dock「直播」：根组件广播，只刷新当前可见的子页 */
function onLivesRefresh() {
  if (route.path !== '/lives/bilibili')
    return
  refresh()
}

let hasActivated = false
onMounted(() => {
  EventBus.on('lives-refresh', onLivesRefresh)
  void enter()
})

// KeepAlive 从设置页 / 其它子页切回：Cookie 可能刚保存或清除，重新校验并按需重拉
onActivated(() => {
  if (!hasActivated) {
    hasActivated = true
    return
  }
  void enter()
})

onUnmounted(() => {
  EventBus.off('lives-refresh', onLivesRefresh)
})
</script>

<template>
  <div class="page-root">
    <!-- 左上角浮层 tab：直播 / 回放 / Bilibili（Cookie 有效时）；双击当前 tab 刷新 -->
    <LiveTabBar @refresh="refresh" />

    <el-scrollbar
      ref="scrollRef"
      class="scrollbar-wrapper"
      :distance="10"
    >
      <div class="bili-page">
        <template v-if="rooms.length">
          <h2 class="section-title section-title--bili">
            正在直播
          </h2>
          <div class="bili-list">
            <div
              v-for="room in rooms"
              :key="room.roomId"
              class="bili-item lift-card clickable"
              @click="openBilibiliRoom(room)"
            >
              <BilibiliFollowCard :room="room" />
            </div>
          </div>
        </template>

        <div v-else-if="error" class="bili-error" role="alert">
          <p class="bili-error-title">
            B 站关注直播加载失败
          </p>
          <p class="bili-error-sub">
            {{ error }}
          </p>
          <el-button type="primary" @click="loadRooms(true)">
            重试
          </el-button>
        </div>

        <el-empty
          v-else-if="loaded"
          class="page-empty"
          :image-size="120"
          description="关注的直播间暂时都没有开播"
        />

        <CardSkeletonGrid
          v-else
          class="bili-skeleton"
          :line-widths="[72, 42]"
          aspect-ratio="25 / 12"
          heading
        />
      </div>
    </el-scrollbar>

    <!-- 右上角浮动操作条：与直播页同构；计数只统计 B 站关注直播 -->
    <FloatingRefreshDock
      :loading="loading"
      title="刷新"
      @refresh="refresh"
    >
      <span v-if="rooms.length" class="dock-note">
        已加载 {{ rooms.length }} 个 B 站直播
      </span>
    </FloatingRefreshDock>
  </div>
</template>

<style scoped>
.bili-page {
  /* 顶部留出左上角浮动切换器的空间，左右与直播页 .card-grid 同口径 */
  padding: var(--page-pad);
}

.bili-list {
  display: grid;
  gap: var(--card-gap);
  /* 列宽公式与全局 .card-grid 一致：切回直播 / 回放页时网格不换列 */
  grid-template-columns: repeat(auto-fill, minmax(min(var(--card-min), 100%), 1fr));
  padding-bottom: 20px;
}

.bili-item {
  min-width: 0;
}

.bili-skeleton {
  padding: 0;
}

.bili-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 64px 16px;
  color: var(--el-text-color-secondary);
  text-align: center;
}

.bili-error-title {
  margin: 0;
  color: var(--el-text-color-primary);
  font-size: 15px;
  font-weight: 600;
}

.bili-error-sub {
  margin: 0 0 6px;
  font-size: 13px;
  line-height: 1.5;
  word-break: break-word;
}
</style>
