import type { FloatTopmost } from '@common/app-config'
import type { WindowSize } from '@common/float-window'
import type { FloatPlayerKind, FloatPlayerPayload, FloatWindowOpenResult } from '@preload/ipc-contract'
/**
 * 独立播放窗口（直播 / 回放 / 官方视频）的生命周期：按 `kind:liveId` 去重并集中持有引用与载荷（渲染端经
 * floatPlayerGetPayload 回取）；控制通道由 register-window-ipc.ts 按 event.sender 定位，本模块不注册。
 */
import type { WebContents } from 'electron'
import { fileURLToPath } from 'node:url'
import { isFloatTopmost } from '@common/app-config'
import { computeInitialWindowSize, decideAutoFit, FLOAT_MIN_HEIGHT, FLOAT_MIN_WIDTH, FLOAT_WINDOW_HASH_PATH, isFloatTopmostPinned, MAX_FLOAT_WINDOWS, resolveFloatWindowPosition, resolveFloatWindowScale, resolveInitialFloatAspect } from '@common/float-window'
import { BrowserWindow, screen, shell } from 'electron'
import iconWin from '../../../resources/icon-win.ico?asset'
import icon from '../../../resources/icon.png?asset'
import { ConfigStore } from '../config-store'
import { isDev } from '../electron-platform'
import { sendIpc } from '../ipc/send'
import { log } from '../logger'
import { wireRendererConsole } from './renderer-console'
import { isTopmostSupported } from './topmost-support'
import { wireWindowStateEvents } from './window-events'

/** 窗口图标：与主窗口同口径，Windows 取多尺寸 ico，macOS / Linux 取带留白的方形图稿（见 app.ts） */
const appIcon = process.platform === 'win32' ? iconWin : icon

/** 判定「用户手动缩放过」的尺寸容差（DIP），避免 Linux 窗口管理器取整被误判 */
const RESIZE_DETECT_EPSILON = 2

interface FloatWindowRecord {
  win: BrowserWindow
  payload: FloatPlayerPayload
  /** 用户缩放过或最大化过：置位后不再自动改尺寸 */
  userResized: boolean
  /** 自动定形是否已落定（首次定形完成 / 用户最大化）；判据与原因见 common/float-window.ts 的 FloatFitState */
  autoFitSettled: boolean
  /** 最近一次程序设置的尺寸（Linux 靠它反推用户缩放） */
  lastProgrammaticSize: WindowSize | null
  /** null 表示尚未上报，与标题栏图钉共用建窗时的判定 */
  playing: boolean | null
  /** 本窗置顶策略：图钉改动只作用于本窗、不落盘 */
  topmost: FloatTopmost
}

const records = new Map<string, FloatWindowRecord>()

function keyOf(kind: FloatPlayerKind, liveId: string): string {
  return `${kind}:${liveId}`
}

/** 夹取到 [min, max]；min > max 时返回 min */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

function findByWindow(win: BrowserWindow): FloatWindowRecord | undefined {
  for (const record of records.values()) {
    if (record.win === win)
      return record
  }
  return undefined
}

/** 存活窗口数：records 里的已销毁窗口要等 closed 回调才移除，计数不能直接用它 */
function aliveWindowCount(): number {
  let count = 0
  for (const record of records.values()) {
    if (!record.win.isDestroyed())
      count += 1
  }
  return count
}

/** 全局置顶偏好（新窗初值）；未知取值按「仅播放时」处理 */
function topmostPreference(): FloatTopmost {
  const value = ConfigStore.instance().getConfig('floatTopmost')
  return isFloatTopmost(value) ? value : 'playing'
}

/**
 * 以窗口实际层级做幂等判断。Windows 上 Electron 会把默认 floating 层排到任务栏之后，
 * 任务栏自身未置顶时可能连带清掉窗口的置顶标记。仅在默认层失效时改用不依赖任务栏的层级。
 */
function applyTopmost({ win, topmost, playing }: FloatWindowRecord, raise = false): void {
  if (!isTopmostSupported() || win.isDestroyed())
    return
  const desired = isFloatTopmostPinned(topmost, playing)
  const changed = win.isAlwaysOnTop() !== desired
  if (changed) {
    win.setAlwaysOnTop(desired)
    if (desired && process.platform === 'win32' && !win.isAlwaysOnTop())
      win.setAlwaysOnTop(true, 'pop-up-menu')
  }
  // 多个置顶窗重叠时，点击的那一扇要升到最前。普通失焦不重排。
  if (desired && (changed || raise) && win.isVisible() && !win.isMinimized())
    win.moveTop()
}

/** 改本窗策略：先回推渲染端（图钉跟手），再落层级 */
function setRecordTopmost(record: FloatWindowRecord, topmost: FloatTopmost): void {
  if (record.topmost === topmost)
    return
  record.topmost = topmost
  sendIpc(record.win.webContents, 'windowOnTopmostChange', topmost)
  applyTopmost(record)
}

/** 主窗口所在显示器，不可用时退回主显示器（screen 须在 whenReady 后使用） */
function resolveAnchorDisplay(mainWindow: BrowserWindow | null) {
  return mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds())
    : screen.getPrimaryDisplay()
}

/**
 * 加载播放窗页面：与主窗口共用 index.html，靠 hash 分流到播放器根组件；hash 只带短 key，
 * 全量载荷由渲染端经 floatPlayerGetPayload 回取。
 */
function loadFloatWindow(win: BrowserWindow, kind: FloatPlayerKind, liveId: string): void {
  // encodeURIComponent 保证 liveId 里的 & # ? 与中文不会破坏 hash 结构
  const hash = `${FLOAT_WINDOW_HASH_PATH}?kind=${kind}&liveId=${encodeURIComponent(liveId)}`
  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(`${process.env.ELECTRON_RENDERER_URL.replace(/\/$/, '')}#${hash}`)
  }
  else {
    // LoadFileOptions.hash 经 url.format() 透传，不能带前导 '#'
    void win.loadFile(fileURLToPath(new URL('../renderer/index.html', import.meta.url)), { hash })
  }
}

/**
 * 打开播放窗；同一 kind:liveId 已存在时聚焦复用。窗口数上限及「转流不在任务池、没有天然闸门」
 * 的缘由见 common/float-window.ts 的 MAX_FLOAT_WINDOWS。
 */
export function openFloatWindow(kind: FloatPlayerKind, payload: FloatPlayerPayload, mainWindow: BrowserWindow | null): FloatWindowOpenResult {
  const key = keyOf(kind, payload.liveId)
  const existing = records.get(key)
  if (existing && !existing.win.isDestroyed()) {
    if (existing.win.isMinimized())
      existing.win.restore()
    existing.win.show()
    existing.win.focus()
    return { ok: true, focused: true }
  }

  const alive = aliveWindowCount()
  if (alive >= MAX_FLOAT_WINDOWS) {
    log(`[float-window] 拒绝开窗 ${key}：已达上限 ${MAX_FLOAT_WINDOWS}`)
    return { ok: false, reason: 'limit', limit: MAX_FLOAT_WINDOWS }
  }

  // 公演（source==='open'）与官方视频恒横屏，直接 16:9 建窗避免首帧跳变；其余按 9:16 兜底。
  // 电台（liveType===2）没有视频轨，比例取 7:10（宽一点，弹幕字号吃短边）、再按
  // FLOAT_RADIO_WINDOW_SCALE 缩到 80%，免得一张轮播图占视频窗那么大
  const workArea = resolveAnchorDisplay(mainWindow).workArea
  const { w: width, h: height } = computeInitialWindowSize(
    resolveInitialFloatAspect(payload.source, payload.liveType, kind),
    workArea,
    resolveFloatWindowScale(payload.liveType),
  )
  const { x, y } = resolveFloatWindowPosition(workArea, { w: width, h: height }, alive)
  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: FLOAT_MIN_WIDTH,
    minHeight: FLOAT_MIN_HEIGHT,
    frame: false, // 纯自定义标题栏，整条 fw-bar 即拖动区
    resizable: true,
    maximizable: true, // 标题栏自带最大化 / 还原按钮，见 FloatWindowApp.vue
    fullscreenable: true, // 播放器容器全屏依赖它，关掉会被系统拒绝
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#000000',
    icon: appIcon,
    webPreferences: {
      preload: fileURLToPath(new URL('../preload/index.mjs', import.meta.url)),
      sandbox: false,
      // 失焦 / 被遮挡时 Chromium 节流 rAF 与定时器，弹幕与轮询会卡顿，播放窗必须关掉
      backgroundThrottling: false,
      // 纯中文应用，同主窗口：不加载拼写词典（每个播放窗都是独立渲染进程，省下的是一份）
      spellcheck: false,
    },
  })

  const record: FloatWindowRecord = {
    win,
    payload,
    userResized: false,
    autoFitSettled: false,
    lastProgrammaticSize: { w: width, h: height },
    playing: null,
    topmost: topmostPreference(),
  }
  records.set(key, record)
  // 首次显示前就应用并核对层级，避免加载时被主窗口盖住。
  applyTopmost(record)
  wireRendererConsole(win, `float:${kind}`)

  win.once('ready-to-show', () => {
    if (win.isDestroyed())
      return
    win.show()
    win.focus()
  })

  // 最大化 / 还原推给本窗渲染进程：标题栏图标要跟着换
  wireWindowStateEvents(win)
  // 最大化 / 全屏视同用户接管尺寸（否则后续 aspect 定形会把它抹掉），同时置位 autoFitSettled
  const takeOverSize = () => {
    record.userResized = true
    record.autoFitSettled = true
  }
  win.on('maximize', takeOverSize)
  win.on('enter-full-screen', takeOverSize)

  win.on('focus', () => applyTopmost(record, true))
  // 切窗或还原时系统可能重新排列窗口，此时播放器仍在播放，不会再上报 play。
  if (process.platform === 'win32') {
    const syncTopmost = () => applyTopmost(record)
    win.on('blur', syncTopmost)
    win.on('restore', syncTopmost)
    win.on('leave-full-screen', syncTopmost)
  }
  // will-resize 只在用户手动缩放时触发（程序化设置不触发，Linux 不发射，漏掉的由 fitFloatWindowAspect 按尺寸比对兜底）
  win.on('will-resize', () => {
    record.userResized = true
  })
  // 窗口销毁后必须解除引用，否则 records 会一直持有已销毁窗口
  win.on('closed', () => {
    if (records.get(key)?.win === win)
      records.delete(key)
  })

  // 与主窗口一致：外链转系统浏览器，不在播放窗内开新 BrowserWindow
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url))
      void shell.openExternal(url)
    return { action: 'deny' }
  })

  loadFloatWindow(win, kind, payload.liveId)
  log('[float-window] 已创建独立播放窗:', key)
  return { ok: true }
}

/** 渲染端回取载荷（IPC 握手）；reload 后仍可用 */
export function getFloatWindowPayload(kind: FloatPlayerKind, liveId: string): FloatPlayerPayload | null {
  return records.get(keyOf(kind, liveId))?.payload ?? null
}

/**
 * 按视频宽高比定形（元数据到达 / 旋屏时调用）：首次无条件执行，落定后才尊重手动缩放（判据见
 * common/float-window.ts 的 decideAutoFit）；必须按工作区整体重算，否则横屏会停在 9:16 兜底的窄宽度上。
 */
export function fitFloatWindowAspect(sender: WebContents, aspect: number): void {
  if (!(aspect > 0))
    return
  const win = BrowserWindow.fromWebContents(sender)
  if (!win || win.isDestroyed())
    return
  const record = findByWindow(win)
  if (!record)
    return
  // 最大化 / 全屏期间几何归窗口管理器：setBounds 会被忽略，部分窗口管理器上还会直接退出全屏，
  // 故定形推迟到还原 / 退出全屏后的下一次元数据到达
  if (win.isMaximized() || win.isFullScreen()) {
    log('[float-window] 最大化或全屏中，跳过自动定形:', record.payload.liveId, aspect)
    return
  }

  const [currentW, currentH] = win.getSize()
  const { userResized, fit } = decideAutoFit(record, { w: currentW, h: currentH }, RESIZE_DETECT_EPSILON)
  record.userResized = userResized
  if (!fit) {
    log('[float-window] 用户已接管尺寸，跳过自动定形:', record.payload.liveId, aspect)
    return
  }

  const bounds = win.getBounds()
  const { workArea } = screen.getDisplayMatching(bounds)
  const { w, h } = computeInitialWindowSize(aspect, workArea, resolveFloatWindowScale(record.payload.liveType))
  // 保持右上角不动（初始就在工作区右上角）：变宽时向左扩，不会顶出屏幕
  const x = clamp(bounds.x + bounds.width - w, workArea.x, workArea.x + workArea.width - w)
  const y = clamp(bounds.y, workArea.y, workArea.y + workArea.height - h)
  // Wayland 下 setBounds 的 x/y 不保证被合成器采纳（位置由合成器决定），尺寸通常仍生效；不额外分支，
  // 采纳与否都不影响「尺寸按比例定形」这一主目标
  win.setBounds({ x, y, width: w, height: h })
  record.lastProgrammaticSize = { w, h }
  record.autoFitSettled = true
}

/**
 * 播放状态驱动置顶：只记录状态，目标层级由 applyTopmost 统一判定；渲染端仅在状态变化时上报。
 */
export function setFloatWindowPlaying(sender: WebContents, playing: boolean): void {
  const win = BrowserWindow.fromWebContents(sender)
  if (!win || win.isDestroyed())
    return
  const record = findByWindow(win)
  if (!record)
    return
  record.playing = playing
  applyTopmost(record)
}

/** 置顶偏好变更后作用到所有已开窗（全局策略覆盖图钉的临时选择，各窗图钉复位）；参数用写入后的值，避免两个真值 */
export function applyFloatTopmostPreference(preference: FloatTopmost): void {
  for (const record of records.values())
    setRecordTopmost(record, preference)
}

/** 图钉初值：本窗当前策略（渲染端挂载时取一次，之后靠 windowOnTopmostChange 推） */
export function getFloatWindowTopmost(sender: WebContents): FloatTopmost | null {
  const win = BrowserWindow.fromWebContents(sender)
  if (!win || win.isDestroyed())
    return null
  return findByWindow(win)?.topmost ?? null
}

/** 图钉切换：只改本窗、不落盘（关窗即失效）；非法值忽略 */
export function setFloatWindowTopmost(sender: WebContents, topmost: FloatTopmost): void {
  if (!isFloatTopmost(topmost))
    return
  const win = BrowserWindow.fromWebContents(sender)
  if (!win || win.isDestroyed())
    return
  const record = findByWindow(win)
  if (!record || record.topmost === topmost)
    return
  setRecordTopmost(record, topmost)
}

/**
 * 关闭全部播放窗（主窗口关闭 / 应用退出时调用，确保 window-all-closed 能触发退出）。用 destroy()
 * 而非 close()：退出路径不能等渲染端确认；destroy 不触发 unload，转流靠 http-server 连接关闭回收。
 */
export function closeAllFloatWindows(): void {
  for (const { win } of [...records.values()]) {
    if (!win.isDestroyed())
      win.destroy()
  }
  records.clear()
}
