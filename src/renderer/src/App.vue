<script setup lang="ts">
import type { ComponentInternalInstance, ComponentPublicInstance } from 'vue'
import { ChatDotRound, Headset, Microphone, Setting, Trophy, User, VideoCamera } from '@element-plus/icons-vue'
import AppDock from '@renderer/components/app/AppDock.vue'
import AppTitleBar from '@renderer/components/app/AppTitleBar.vue'
import BackTopButton from '@renderer/components/app/BackTopButton.vue'
import DownloadsEntry from '@renderer/components/app/DownloadsEntry.vue'
import Initialize from '@renderer/components/app/Initialize.vue'
import AlbumFavoritesDock from '@renderer/components/floats/AlbumFavoritesDock.vue'
import FloatAudioBar from '@renderer/components/floats/FloatAudioBar.vue'
import DownloadsCard from '@renderer/components/ui/DownloadsCard.vue'
import UpdateBanner from '@renderer/components/updater/UpdateBanner.vue'
import { closeFavoritesPanel } from '@renderer/composables/use-album-favorites'
import { useMemberSync } from '@renderer/composables/use-member-sync'
import { useNativeTitle } from '@renderer/composables/use-native-title'
import EventBus from '@renderer/services/event-bus'
import { ensureAlbumFavoritesLoaded } from '@renderer/stores/album-favorites'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { installPocketUnread, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { installRoomAlerts } from '@renderer/stores/room-alerts'
import Constants from '@renderer/utils/constants'
import { copyDevPocketToken } from '@renderer/utils/dev-token'
import { scrollPageToTop } from '@renderer/utils/page-scroll'
import { trackEvent } from '@renderer/utils/umami'
import { useEventListener } from '@vueuse/core'
import { computed, KeepAlive, onErrorCaptured, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

/** 应用根组件：标题栏 + 初始化门 + 主界面骨架（Dock 导航 / 路由视图 / 全局浮层） */

const router = useRouter()
const route = useRoute()

// 浏览器原生 title 在 Electron 里常不弹，全局改用静止 1 秒后的轻量浮层
useNativeTitle()

// 开发模式：⌘/Ctrl+Shift+T 复制当前账号 Token（与设置 → 开发的调试按钮共用同一能力）
if (import.meta.env.DEV) {
  useEventListener(window, 'keydown', (event) => {
    if (event.repeat || event.altKey || !event.shiftKey || !(event.metaKey || event.ctrlKey))
      return
    if (event.key.toLowerCase() !== 't')
      return
    event.preventDefault()
    void copyDevPocketToken()
  })
}

// 曲目收藏：启动即从主进程读盘（几毫秒），左下角胶囊/播放条入口随后拿到真实计数
void ensureAlbumFavoritesLoaded()

// 初始化门：Initialize 完成 ffmpeg 环境自检后 emit，之后才渲染主界面
const isInitialized = ref(false)

function onInitialized() {
  isInitialized.value = true
}

// 菜单值即路由 path，两者共用同一份定义（见 utils/constants.ts 的 Menu）
const MENU_PATHS: string[] = Object.values(Constants.Menu)

/** 解析路由所属 Dock 菜单；子页复用父菜单高亮，未知回退直播 */
function resolveActiveMenu(path: string): string {
  return MENU_PATHS.find(menuPath =>
    path === menuPath || path.startsWith(`${menuPath}/`),
  ) ?? Constants.Menu.LIVES
}

const activeIndex = ref(resolveActiveMenu(route.path))

/** 直播 / 房间子页路径；从其他 Dock 切回时恢复 */
let lastLivePath = '/lives'
let lastRoomPath = '/rooms'

// 底部 Dock 菜单项（语义色引用 app.scss 的 --color-* 变量）。
// index 就是路由 path（Constants.Menu 的值），同时充当激活态匹配标识；
// 房间项带未读总数角标（主进程检测 → stores/pocket-unread 镜像，同下载入口角标语言）
const { totalUnread } = usePocketUnreadStore()
installPocketUnread()
installRoomAlerts()

// 菜单栏 / 托盘点未读房间：切到房间页并带上成员 query（Rooms.vue 的 watch 负责选中房间）
window.mainAPI.openRoomFromTray((userId, smallChannelId) => {
  const member = String(userId)
  const target = { path: Constants.Menu.ROOMS, query: { member, small: smallChannelId } }
  // 已在同一个 ?member= 时 push 不触发 watch，先清空再带上，重复点击也能重新定位
  if (route.path === Constants.Menu.ROOMS && route.query.member === member)
    void router.replace({ path: Constants.Menu.ROOMS }).then(() => router.push(target))
  else
    void router.push(target)
})

const dockItems = computed(() => [
  { index: Constants.Menu.LIVES, label: '直播', icon: VideoCamera, color: 'var(--color-lives)' },
  { index: Constants.Menu.ROOMS, label: '房间', icon: ChatDotRound, color: 'var(--color-rooms)', badge: totalUnread.value || undefined },
  { index: Constants.Menu.SHOWS, label: '公演', icon: Microphone, color: 'var(--color-shows)' },
  { index: Constants.Menu.ALBUMS, label: '专辑', icon: Headset, color: 'var(--color-albums)' },
  { index: Constants.Menu.MEMBERS, label: '成员', icon: User, color: 'var(--color-members)' },
  { index: Constants.Menu.ELECTIONS, label: '总选', icon: Trophy, color: 'var(--color-elections)' },
  { index: Constants.Menu.SETTING, label: '设置', icon: Setting, color: 'var(--color-setting)' },
])

/** 任务中心卡片显隐：入口是右下角常驻的 DownloadsEntry */
const downloadsOpen = ref(false)

/** 右下角任务中心入口：每次打开上报一次，用于统计入口点击量 */
function openTaskCenter() {
  downloadsOpen.value = true
  trackEvent('task:page_open')
}

/** 导航 path 必须带前导斜杠，确保 vue-router 按绝对路径解析 */
function changeMenu(path: string) {
  activeIndex.value = path

  // 已在同一菜单时不重复 push，避免子页被推回 /lives
  if (resolveActiveMenu(route.path) === path)
    return

  // 从其他 Dock 切回直播 / 房间时恢复上次子页签
  if (path === Constants.Menu.LIVES)
    router.push(lastLivePath)
  else if (path === Constants.Menu.ROOMS)
    router.push(lastRoomPath)
  else
    router.push(path)
}

/**
 * 双击 Dock 当前项：页面回到顶部；直播页再刷新列表。回顶是通用 DOM 动作（复用 BackTopButton 的容器口径）；
 * 刷新必须由页面自己执行 —— 根组件拿不到页面实例，故走事件广播（services/event-bus.ts 的 lives-refresh）
 */
function onDockRevisit(path: string) {
  scrollPageToTop()
  if (path === Constants.Menu.LIVES)
    EventBus.emit('lives-refresh')
}

watch(
  () => route.path,
  (newPath) => {
    activeIndex.value = resolveActiveMenu(newPath)

    // 离开专辑页收起收藏面板，避免回到专辑页时自动弹出
    if (resolveActiveMenu(newPath) !== Constants.Menu.ALBUMS)
      closeFavoritesPanel()

    // 只记 path，不携带临时 query
    const menu = resolveActiveMenu(newPath)
    if (menu === Constants.Menu.LIVES)
      lastLivePath = newPath
    else if (menu === Constants.Menu.ROOMS)
      lastRoomPath = newPath
  },
  { immediate: true },
)

// 启动兜底：数据库没有成员信息时自动同步一次（逻辑见 use-member-sync.ts）
const { ensureMembers } = useMemberSync()

// ffmpeg 环境自检完成后再访问数据库，避免初始化阶段触发数据依赖
watch(isInitialized, async (ready) => {
  if (ready) {
    // 本地升格是账号级配置：启动灌一次，登录态变化由 store 自己重拉
    void useMemberTeamPromotionStore().ensureLoaded()
    await ensureMembers()
  }
})

/**
 * 页面层渲染兜底：页面被 keep-alive 缓存后，一次渲染错误会让它永久卡在半更新的 DOM 上，
 * 而桌面端没有重载入口（用户只能重启应用）。这里捕获页面层的渲染错误，自动重挂整层
 * （key 变化 → keep-alive 重建、缓存清空），页面重新挂载即重新拉数据；
 * 浮动播放器在 keep-alive 之外，不受影响。
 */
const pageLayerKey = ref(0)
/** 已自动重挂过的路由 path：同一 path 只重挂一次，确定性错误（如脏数据）不至于反复重挂 */
let remountedPath: string | null = null

// 切页后允许新页面再享受一次自动恢复
watch(() => route.path, () => {
  remountedPath = null
})

/** 错误是否来自 keep-alive 包裹的页面层：标题栏 / Dock / 浮动播放器等全局浮层不算（公开实例要经 `$` 取内部实例） */
function isFromPageLayer(instance: ComponentPublicInstance | null): boolean {
  let cur: ComponentInternalInstance | null | undefined = instance?.$
  while (cur) {
    if (cur.vnode.type === KeepAlive)
      return true
    cur = cur.parent
  }
  return false
}

/** 只有渲染/更新期出错才重挂：事件回调里的普通报错不该把页面状态一起清掉 */
const RENDER_ERROR_INFO = ['render function', 'component update']

onErrorCaptured((error, instance, info) => {
  if (!isFromPageLayer(instance) || !RENDER_ERROR_INFO.includes(info))
    return
  if (remountedPath === route.path) {
    console.error(`[app] 页面渲染再次失败，停止自动恢复（${info}）:`, error)
    return false
  }
  remountedPath = route.path
  console.error(`[app] 页面渲染失败，自动重挂页面层（${info}）:`, error)
  pageLayerKey.value += 1
  return false
})
</script>

<template>
  <div id="app">
    <AppTitleBar />
    <!-- 更新横幅：夹在标题栏与内容区之间，有更新时压一行高度，不遮挡页面 -->
    <UpdateBanner />
    <div class="app-body">
      <Initialize v-if="!isInitialized" @initialized="onInitialized" />

      <div v-else class="app-layout">
        <div class="app-content">
          <router-view v-slot="{ Component }">
            <!-- key 只在页面渲染失败时递增，用来重建 keep-alive（清掉坏掉的缓存实例），平时恒为 0。
                 max：LRU 上限，不设会把 9 个页面全留在内存里（房间页光消息 DOM 就有上千行）；
                 取 5 而不用 include 白名单（它按组件名匹配，script setup 页面靠文件名推导，改名就静默全不缓存） -->
            <KeepAlive :key="pageLayerKey" :max="5">
              <component :is="Component" />
            </KeepAlive>
          </router-view>
        </div>

        <!-- 底部 Dock 导航栏（玻璃配方复用全局 --glass-* token） -->
        <AppDock
          :items="dockItems"
          :active="activeIndex"
          @change="changeMenu"
          @revisit="onDockRevisit"
        />

        <!-- 右下角全局回到顶部按钮：自动定位当前页面的主滚动容器 -->
        <BackTopButton />

        <!-- 右下角常驻下载入口：打开任务中心卡片 -->
        <DownloadsEntry @open="openTaskCenter" />

        <!-- 任务中心卡片（录制 / 下载）：全屏蒙版 + 左类型切换 / 右任务列表 -->
        <DownloadsCard :open="downloadsOpen" @close="downloadsOpen = false" />

        <!-- 全局音乐迷你播放条：跨页面持续播放专辑歌曲 -->
        <FloatAudioBar />

        <!-- 左下角收藏入口：没有播放条时以胶囊出现，播放条存在时入口收进播放条 -->
        <AlbumFavoritesDock />
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
#app {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.app-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;

  /* 整窗唯一的画布背景：淡薰衣草紫 + 右上暖粉柔光；
   * 页面内容与底部 Dock、右上浮层都透明地叠在它之上，彼此无色差 */
  background:
    radial-gradient(640px 360px at 8% 0%, rgba(var(--brand-rgb), 0.085), transparent 72%),
    radial-gradient(560px 340px at 92% 4%, rgba(236, 72, 153, 0.065), transparent 70%),
    linear-gradient(180deg, #faf8fe 0%, #f4f1fb 100%);

  > * {
    flex: 1;
    min-height: 0;
  }
}

/* 内容区：撑满剩余空间并自身滚动；背景透明，直接透出 .app-body 的画布层 */
.app-content {
  flex: 1;
  min-width: 0;
  height: 100%;
  box-sizing: border-box;
  padding: 0px;
  overflow: auto;
}
</style>
