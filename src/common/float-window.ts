/** 独立播放窗的共享常量与几何工具，主进程与渲染端跨进程共用的唯一来源。 */
import type { FloatTopmost } from './app-config'

export interface WindowSize {
  w: number
  h: number
}

/** 直播数据源：个人直播 / 开放公演 / B 站关注直播间 */
export type LiveSource = 'user' | 'open' | 'bilibili'

/** 回放数据源：个人直播回放 / 开放公演回放 */
export type PlaybackSource = 'user' | 'open'

/**
 * 独立播放窗的 hash 路由路径（不含前导 #，也不含 query）。
 * 主进程拼 loadFile hash、渲染端判断挂载根组件共用；主窗口路由表不得占用 /float 前缀。
 */
export const FLOAT_WINDOW_HASH_PATH = '/float'

/**
 * 浮窗标题栏高度的上端值，同时是主窗口标题栏（.app-title-bar）的固定高度。
 * 浮窗按窗口宽度在 30–34 之间取（见 floatBarHeight），主窗口不参与该曲线。
 */
export const FLOAT_BAR_HEIGHT = 34

/** 浮窗标题栏在窄窗（≤320 宽）下的高度：再低头像与点击目标就挤了 */
export const FLOAT_BAR_HEIGHT_MIN = 30

/**
 * 栏高曲线的宽度区间，与渲染层 `--fp-step` 的 320 → 1200 一致，两端之外钳住
 *  （终点 1200 而非 900：让横屏 16:9 常见宽度 680–900 落在曲线中段，标题栏与按钮不至于顶到上限）
 */
const FLOAT_BAR_WIDTH_START = 320
const FLOAT_BAR_WIDTH_END = 1200

/**
 * 浮窗标题栏高度：由窗口宽度决定，渲染层 .fw-bar 的 CSS 走同一条曲线。
 * 窄窗栏矮、视频区更高；宽窗回到 FLOAT_BAR_HEIGHT 的整条通栏。
 */
export function floatBarHeight(windowWidth: number): number {
  const progress = Math.min(
    1,
    Math.max(0, (windowWidth - FLOAT_BAR_WIDTH_START) / (FLOAT_BAR_WIDTH_END - FLOAT_BAR_WIDTH_START)),
  )
  return Math.round(FLOAT_BAR_HEIGHT_MIN + (FLOAT_BAR_HEIGHT - FLOAT_BAR_HEIGHT_MIN) * progress)
}

/**
 * 视频元数据未就绪时的兜底宽高比（多数个人直播为竖屏）。
 * 电台窗（liveType===2）不走这里：它无视频轨、永不上报 aspect，用 FLOAT_RADIO_ASPECT。
 */
export const FLOAT_DEFAULT_ASPECT = 9 / 16

/** 公演直播与公演录播的初始宽高比（恒为横屏，避免首帧到达后再从竖屏跳变） */
export const FLOAT_LANDSCAPE_ASPECT = 16 / 9

/**
 * 电台窗（liveType===2）的初始宽高比。
 * 9:16 是为了容纳一条竖屏画面，电台窗里却没有画面 —— 只有一张轮播封面加弹幕层，
 * 窄长窗把弹幕挤在 300px 上下的一条里（弹幕字号取渲染区短边，竖屏窗的短边就是宽度）。
 * 放到 7:10 后短边够到窗口态 14px 的字号上限，窗面积只多一两成。
 */
export const FLOAT_RADIO_ASPECT = 7 / 10

/**
 * 建窗初始宽高比：电台（liveType===2）取 7:10，公演（source === 'open'）直接开 16:9 横屏窗，
 * 其余默认 9:16 兜底。电台优先于 source 判断：电台恒无画面，与来源无关。
 */
export function resolveInitialFloatAspect(source?: string, liveType?: number, kind?: string): number {
  // 官方视频都是 16:9 横屏成片，不等详情元数据到达再撑开，直接按横屏建窗
  if (kind === 'video')
    return FLOAT_LANDSCAPE_ASPECT
  if (liveType === 2)
    return FLOAT_RADIO_ASPECT
  return source === 'open' || source === 'bilibili' ? FLOAT_LANDSCAPE_ASPECT : FLOAT_DEFAULT_ASPECT
}

/**
 * 电台窗（liveType===2）的初始尺寸对普通播放窗的缩放。
 * 电台没有视频轨，窗口里只是一张轮播图 + 播放控制，按视频窗的尺寸开窗显得空得慌；
 * 缩到 80% 后仍明显小于视频窗，轮播图、控制条与弹幕都放得下。
 * 与 FLOAT_RADIO_ASPECT 搭配时窗口高度与 9:16 的旧窗持平，只往右侧长一截，
 * 屏幕纵向占用不变 —— 字号仍从（9:16 时的）10px 换到 12px。
 */
export const FLOAT_RADIO_WINDOW_SCALE = 0.8

/** 建窗缩放：电台（liveType===2）缩到 80%，其余比例不变（回放与直播同一条判据） */
export function resolveFloatWindowScale(liveType?: number): number {
  return liveType === 2 ? FLOAT_RADIO_WINDOW_SCALE : 1
}

/** 窗口最小尺寸：再小控制条会挤爆，且比例内接需要有效输入 */
export const FLOAT_MIN_WIDTH = 240
export const FLOAT_MIN_HEIGHT = 160

/**
 * 同时打开的独立播放窗上限。
 * 每个直播窗背后是一条 ffmpeg 转流 + 一条弹幕长连接 + 一个完整渲染进程，
 * 转流进程不在 ffmpeg 任务池（MAX_CONCURRENT_FFMPEG_TASKS 只统计录制 / 下载）里，没有天然闸门。
 * 6 路 1080p 已是普通机器的上限，再多只会互相拖累。
 */
export const MAX_FLOAT_WINDOWS = 6

/** 在 box 内为给定宽高比内接出最大矩形（宽优先，超高再回缩），即窗口视频区尺寸 */
export function fitAspectInBox(aspect: number, boxW: number, boxH: number): WindowSize {
  let w = boxW
  let h = w / aspect
  if (h > boxH) {
    h = boxH
    w = h * aspect
  }
  return { w: Math.round(w), h: Math.round(h) }
}

/* 初始尺寸策略：以 1280×800 / 1920×1080 两档工作区为锚点做连续插值。
   小屏直接套用大屏比例会因 1280 的硬下限而出现「1440 反而比 1280 小」的非单调结果，
   连续插值既保留小屏可读尺寸，也保证窗口随工作区增大而平稳增长。 */

/** 紧凑 / 常规工作区的尺寸锚点 */
const FLOAT_COMPACT_WORK_WIDTH = 1280
const FLOAT_COMPACT_WORK_HEIGHT = 800
const FLOAT_REGULAR_WORK_WIDTH = 1920
const FLOAT_REGULAR_WORK_HEIGHT = 1080

/** 横屏初始视频区宽度占工作区宽度：1280 档 53%，到 1920 档平滑回落到 45% */
const FLOAT_COMPACT_WIDTH_RATIO = 0.53
const FLOAT_REGULAR_WIDTH_RATIO = 0.45

/** 竖屏初始视频区高度占工作区高度：800 档 80%，到 1080 档平滑回落到 70% */
const FLOAT_COMPACT_HEIGHT_RATIO = 0.8
const FLOAT_REGULAR_HEIGHT_RATIO = 0.7

/**
 * 视频区宽度的兜底下限：极端窄屏或超宽屏下仍要留出控制条与弹幕空间；
 * 工作区装不下时按可容纳范围回缩，不做硬保证。
 */
export const FLOAT_INITIAL_MIN_WIDTH_PORTRAIT = 320
export const FLOAT_INITIAL_MIN_WIDTH_LANDSCAPE = 680

/** 窗口与工作区边缘的留白：初始尺寸的可容纳上限与创建位置共用同一数值 */
const FLOAT_EDGE_MARGIN = 24

/** 显示器工作区（DIP，含原点），只取计算所需字段 */
interface WorkArea {
  x: number
  y: number
  width: number
  height: number
}

/** 视频区初始宽度下限：竖屏看短边，横屏看宽边 */
function initialMinVideoWidth(aspect: number): number {
  return aspect < 1 ? FLOAT_INITIAL_MIN_WIDTH_PORTRAIT : FLOAT_INITIAL_MIN_WIDTH_LANDSCAPE
}

/** 尺寸越大比例越克制；锚点区间外固定取对应端点的比例 */
function responsiveRatio(
  value: number,
  compactAnchor: number,
  regularAnchor: number,
  compactRatio: number,
  regularRatio: number,
): number {
  const progress = Math.min(1, Math.max(0, (value - compactAnchor) / (regularAnchor - compactAnchor)))
  return compactRatio + (regularRatio - compactRatio) * progress
}

/** 横屏档位看宽度，竖屏档位看高度：任一维度变大都不会让对应方向的窗口反向缩小 */
function initialRatios(workArea: Pick<WorkArea, 'width' | 'height'>): { width: number, height: number } {
  return {
    width: responsiveRatio(
      workArea.width,
      FLOAT_COMPACT_WORK_WIDTH,
      FLOAT_REGULAR_WORK_WIDTH,
      FLOAT_COMPACT_WIDTH_RATIO,
      FLOAT_REGULAR_WIDTH_RATIO,
    ),
    height: responsiveRatio(
      workArea.height,
      FLOAT_COMPACT_WORK_HEIGHT,
      FLOAT_REGULAR_WORK_HEIGHT,
      FLOAT_COMPACT_HEIGHT_RATIO,
      FLOAT_REGULAR_HEIGHT_RATIO,
    ),
  }
}

/**
 * 计算独立播放窗的尺寸（含标题栏）：视频区在比例框内内接，结果不小于最小尺寸。
 * 建窗与真实比例到达时共用此函数整体重算，不能只保住兜底宽度。
 *
 * videoScale 只缩放视频区（标题栏不缩）：电台窗按此缩到 80%，宽高比与总高-栏高的关系都不变，
 * 只是整体小一号；缩完仍夹回最小尺寸，小屏上不会缩成不可用的窗。
 *
 * 比例框先按工作区比例算出，再按下限撑开（竖屏撑高、横屏撑宽），
 * 撑开后夹回工作区可容纳范围——下限只在小屏上起效，不能把窗口顶出屏幕。
 *
 * 栏高由窗口宽决定，而宽度又受可用高度（含栏高）约束：先按上端估一轮，
 * 再把算出的宽度回代，收敛后栏高与宽度才自洽（窄窗省下的栏高归视频区）。
 */
export function computeInitialWindowSize(aspect: number, workArea: WorkArea, videoScale = 1): WindowSize {
  const minVideoW = initialMinVideoWidth(aspect)
  const ratios = initialRatios(workArea)

  const layout = (bar: number): WindowSize => {
    const maxW = Math.min(
      Math.max(Math.round(workArea.width * ratios.width), minVideoW),
      workArea.width - FLOAT_EDGE_MARGIN * 2,
    )
    const maxH = Math.min(
      Math.max(
        Math.round(workArea.height * ratios.height) - bar,
        Math.round(minVideoW / aspect),
      ),
      workArea.height - bar - FLOAT_EDGE_MARGIN * 2,
    )
    const video = fitAspectInBox(aspect, maxW, maxH)
    const videoW = Math.round(video.w * videoScale)
    const videoH = Math.round(video.h * videoScale)
    return {
      w: Math.max(FLOAT_MIN_WIDTH, videoW),
      h: Math.max(FLOAT_MIN_HEIGHT, videoH + bar),
    }
  }

  let size = layout(FLOAT_BAR_HEIGHT)
  // 回代到不动点；栏高是宽度的阶梯函数，最多两轮即稳定，guard 防意外振荡
  for (let guard = 0; guard < 4; guard += 1) {
    const next = layout(floatBarHeight(size.w))
    if (next.w === size.w && next.h === size.h)
      break
    size = next
  }
  return size
}

/* 自动定形前的状态判定（纯函数：主进程侧依赖 electron，无法单测） */

/** 判定所需的状态快照（主进程 record 的结构子集） */
export interface FloatFitState {
  /** 用户是否手动缩放过 / 最大化过：置位后不再自动改尺寸 */
  userResized: boolean
  /**
   * 自动定形是否已落定（首次定形完成 / 用户最大化时置位）。
   * 落定前不采信 userResized 并直接清零：建窗用 9:16 兜底，实际尺寸 ≠ 请求值
   * 是常态（Windows DPI electron#10862、Linux 取整、will-resize 可能随建窗误报）；
   * 误报若不清零，会永久禁掉后续所有自动定形。
   */
  autoFitSettled: boolean
  /** 最近一次程序设置的尺寸，用于反推用户缩放（Linux 上 will-resize 不触发） */
  lastProgrammaticSize: WindowSize | null
}

/**
 * 结算「本次是否应当自动定形」。
 *
 * - `userResized`：结算后的标志（含按尺寸比对反推出来的），调用方需写回 record
 * - `fit`：本次是否执行定形
 */
export function decideAutoFit(
  state: FloatFitState,
  currentSize: WindowSize,
  epsilon: number,
): { userResized: boolean, fit: boolean } {
  // 落定前无条件定形并清零 userResized（原因见 autoFitSettled）
  if (!state.autoFitSettled)
    return { userResized: false, fit: true }

  let userResized = state.userResized
  if (!userResized && state.lastProgrammaticSize) {
    const { w: expectedW, h: expectedH } = state.lastProgrammaticSize
    // Linux 兜底：will-resize 不触发，靠「当前尺寸偏离上次程序设置值」反推用户缩放
    if (Math.abs(currentSize.w - expectedW) > epsilon || Math.abs(currentSize.h - expectedH) > epsilon)
      userResized = true
  }
  return { userResized, fit: !userResized }
}

/* ---------------------------------------------------------------------------
 * 置顶策略：偏好（always / playing / never）× 播放状态 → 目标置顶态。
 * 判定只此一处，主进程负责把结果写回窗口，别在别处再拼一遍条件。
 * ------------------------------------------------------------------------- */

/**
 * 目标置顶态：`always` 恒置顶；`playing` 随播放状态走（暂停 / 结束让出层级）；`never` 恒不置顶。
 */
export function resolveFloatTopmost(preference: FloatTopmost, playing: boolean): boolean {
  if (preference === 'always')
    return true
  return preference === 'playing' && playing
}

/**
 * 建窗瞬间的置顶态：此刻还没有播放状态上报，`playing` 策略下也要先置顶，
 * 否则新窗一出现就被主窗口盖住，像是没打开；`never` 是用户明确拒绝，照办。
 */
export function initialFloatTopmost(preference: FloatTopmost): boolean {
  return preference !== 'never'
}

/**
 * 图钉亮灭 = 窗口当前是否真的置顶，而不是策略字面值：
 * 「仅播放时」在播放中也算点亮，否则图钉与窗口层级相反，用户第一下点击会得到相反的结果。
 * `playing` 为 null 表示播放器尚未上报，按建窗态算（见 initialFloatTopmost）。
 */
export function isFloatTopmostPinned(preference: FloatTopmost, playing: boolean | null): boolean {
  return playing === null ? initialFloatTopmost(preference) : resolveFloatTopmost(preference, playing)
}

/**
 * 图钉是**本窗**的二态开关：点亮时点击取消置顶，未点亮时点击改为始终置顶。
 * 「仅播放时」只是从设置页继承来的默认策略，图钉不做三态循环——窗口级临时选择用不到它。
 */
export function nextFloatTopmost(preference: FloatTopmost, playing: boolean | null): FloatTopmost {
  return isFloatTopmostPinned(preference, playing) ? 'never' : 'always'
}

/* ---------------------------------------------------------------------------
 * 创建位置：锚定工作区右上角，多窗按对角级联错开，避免新窗完全叠在旧窗上。
 * ------------------------------------------------------------------------- */

/** 级联偏移步长（DIP）：约一行标题栏高，错开即可辨认 */
export const FLOAT_CASCADE_STEP = 28

/**
 * 计算新播放窗的位置。
 *
 * cascadeIndex 传当前已存在的播放窗数（含其它显示器的，仅影响错开档位）：
 * 第 0 个贴右上角，后续每窗向左下错开一步；可用空间算出的步数用尽后回绕。
 * 结果始终夹在工作区内 —— 工作区比窗口还小时钉在原点。
 */
export function resolveFloatWindowPosition(
  workArea: WorkArea,
  size: WindowSize,
  cascadeIndex: number,
): { x: number, y: number } {
  const baseX = workArea.x + workArea.width - size.w - FLOAT_EDGE_MARGIN
  const baseY = workArea.y + FLOAT_EDGE_MARGIN
  // 四周各留一份 margin 后的对角可用距离；窗口比工作区还大时取 0（步数只剩回绕的 1 档）
  const room = Math.max(
    0,
    Math.min(workArea.width - size.w - FLOAT_EDGE_MARGIN * 2, workArea.height - size.h - FLOAT_EDGE_MARGIN * 2),
  )
  const maxSteps = Math.floor(room / FLOAT_CASCADE_STEP) + 1
  const offset = (cascadeIndex % maxSteps) * FLOAT_CASCADE_STEP
  return {
    x: Math.round(Math.max(workArea.x, baseX - offset)),
    y: Math.round(Math.min(baseY + offset, Math.max(workArea.y, workArea.y + workArea.height - size.h))),
  }
}
