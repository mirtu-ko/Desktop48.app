import { FLOAT_WINDOW_HASH_PATH } from '@common/float-window'
import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import App from './App.vue'
import { installSettingsRouter } from './composables/use-settings-nav'
import { installElement } from './plugins/element-plus'
import routes from './routes'
import { installFloatPlayers } from './stores/float-players'
import { installRemoteConfig, mediaConfig } from './stores/remote-config'
import { installTasks } from './stores/tasks'
import { installThemeSignal } from './stores/theme-mode'
import { installDensitySignal } from './utils/apply-density'
import { syncDevRoomTrace } from './utils/dev-flags'
import { trackEvent, trackPage } from './utils/umami'

// 只引 Element Plus 的变量层、官方深色变量与基础重置，组件样式随 plugins/element-plus 按需进入；
// 必须排在 app.scss 之前（app.scss 的 --el-* 覆盖已提特异性，这里只是保持「基础在前」的直觉）
import 'element-plus/theme-chalk/base.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import './assets/css/app.scss'

// 密度档与主题在首次渲染前同步写入 html：晚一步会先按默认档画一帧再跳。
// 主窗口与独立播放窗共用本入口，两处都装。
installDensitySignal()
installThemeSignal()

// 播放窗正体走动态 import：FloatWindowApp → LivePlayer/PlaybackPlayer → mpegts.js / hls.js，
// 两条库合计 1.2 MB 级；静态引入时主窗口为画一个房间列表也要解析它们。现在主窗口入口链上没有播放器代码。
async function bootstrapFloatWindow(): Promise<void> {
  // 播放窗也要安装任务系统：任务列表是主进程注册表的镜像（不跨进程共享），不装就看不到别处发起的
  // 录制 / 下载（播放器按钮状态错），也不会把本窗发起的任务同步给主窗口；
  // silent：完成提示留给发起窗口弹，避免两个窗口各弹一次。
  installTasks({ silent: true })
  const { default: FloatWindowApp } = await import('./components/floats/FloatWindowApp.vue')
  const floatApp = createApp(FloatWindowApp)
  installElement(floatApp)
  floatApp.mount('#app')
  trackPage(FLOAT_WINDOW_HASH_PATH)
}

// 独立播放窗与主窗口复用同一份 index.html，靠 hash 分流：命中 FLOAT_WINDOW_HASH_PATH 即播放窗。
// 该常量与主进程拼 loadFile hash 时用的是同一个（src/common/float-window.ts），避免两侧各写一份
// '/float' 字面量而悄悄漂移。播放窗刻意不挂 App.vue、不装 router，因此不会触发 Initialize 的 ffmpeg
// 初始化门与 useMemberSync 等主界面副作用，打开即播（任务系统例外，见上）。
if (window.location.hash.slice(1).startsWith(FLOAT_WINDOW_HASH_PATH)) {
  void bootstrapFloatWindow().catch((error: unknown) => {
    console.error('[main] 独立播放窗启动失败:', error)
  })
}
else {
  if (import.meta.env.DEV) {
    void syncDevRoomTrace().catch((error: unknown) => {
      console.error('[main] 同步房间详细日志设置失败', error)
    })
  }
  installRemoteConfig()

  const app = createApp(App)

  const router = createRouter({
    history: createWebHashHistory(),
    routes,
  })

  // 远程紧急开关关闭影音入口后，拦截后续进入；已经停留在影音页的情况由页面展示不可用占位
  router.beforeEach((to) => {
    const isAlbums = to.path === '/albums' || to.path.startsWith('/albums/')
    if (isAlbums && !mediaConfig.value.visible)
      return '/lives'
    return true
  })

  app.use(router)
  installElement(app)

  // afterEach 对首次导航同样触发；无上一页时 referrer 由 trackPage 置空
  router.afterEach((to, from) => trackPage(to.fullPath, from.fullPath))

  // 设置页跳转的全局 Router：开播校验等在组件之外触发（stores/float-players.ts 的
  // openLive），拿不到组件实例上的 $router，只能由这里安装一次
  installSettingsRouter(router)

  // 显式安装任务系统（早于任何组件 setup 订阅事件并恢复一次任务快照）：
  // 副作用集中在唯一入口，避免"import use-tasks 即触发"的隐式行为
  installTasks()

  // 主窗口侧的独立播放窗桥接：把主进程转发来的 live-unavailable 重新注入本地 EventBus
  installFloatPlayers()

  app.mount('#app')

  // UA 只能解析出 OS，应用版本需显式上报
  void window.mainAPI.getAppVersion().then(version => trackEvent('app:start', { version }))
}
