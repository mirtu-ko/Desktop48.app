/**
 * wheel 事件 -> 图片预览缩放步进的折算。
 *
 * Element Plus 的 ImageViewer 给 wheel 注册的处理是「一个事件就 ×zoomRate（默认 1.2）」，
 * 完全不看 deltaY 的大小，节流也只有 lodash throttle 的默认 0ms。物理滚轮一格一个事件，
 * 用着没问题；但 macOS 触控板捏合在 Chromium 里是 ctrlKey + wheel，一次手势以高频连发
 * 几十个小 delta —— 按 EP 的算法就是几十次连乘 ×1.2，手指刚动一点就撞到 maxScale(7)。
 * 所以这里把事件先归一化：离散滚轮（鼠标一格）保持「一格一步」，连续小 delta
 * （捏合 / 惯性滚动 / 高精度滚轮）按累计量折算，攒够一步才缩放一次。
 */

/** 连续 delta 累计多少像素折算一步（EP 一步 = ×1.2）；捏合偏钝时优先调小这里 */
export const WHEEL_ZOOM_STEP_PX = 30
/** 单个事件超过这个像素量就按鼠标滚轮一格处理：一步，不进累计器 */
export const WHEEL_ZOOM_DISCRETE_PX = 40
/** 两次事件间隔超过这个毫秒数视为新手势，残量作废，避免上次的余量窜进这次手势 */
export const WHEEL_ZOOM_GAP_MS = 200

/** 一行文本的像素高近似：deltaMode=1（行模式）归一化用 */
const LINE_HEIGHT_PX = 16

export interface WheelZoomInput {
  deltaY: number
  deltaX: number
  deltaMode: number
}

/** 返回值的符号约定：正 = zoomIn 步数，负 = zoomOut 步数 */
export type WheelZoomStepper = (input: WheelZoomInput, now?: number) => number

interface WheelZoomStepperOptions {
  /** deltaMode=2（整页模式）归一化用的页高；不传按 800px 算，量级只影响「是否离散」判定 */
  pageHeightPx?: () => number
}

/** 把不同 deltaMode 的 delta 统一到像素：0=像素原样，1=行 ×16，2=页 ×页高 */
export function normalizeWheelDelta(input: WheelZoomInput, pageHeightPx = 800): number {
  const delta = input.deltaY || input.deltaX
  if (input.deltaMode === 1)
    return delta * LINE_HEIGHT_PX
  if (input.deltaMode === 2)
    return delta * pageHeightPx
  return delta
}

/**
 * 创建一个带累计器的一次性折算器（每次打开预览新建一个，关掉即丢）。
 * 方向以 delta 为准：deltaY < 0（向上滚 / 捏合放大）为 zoomIn，与 EP 的判断一致。
 */
export function createWheelZoomStepper(options: WheelZoomStepperOptions = {}): WheelZoomStepper {
  let accumulated = 0
  let lastAt = Number.NEGATIVE_INFINITY

  return (input, now = Date.now()) => {
    const delta = normalizeWheelDelta(input, options.pageHeightPx?.() ?? 800)
    if (!delta)
      return 0

    if (now - lastAt > WHEEL_ZOOM_GAP_MS)
      accumulated = 0
    lastAt = now

    // 离散滚轮：行/页模式的浏览器按格发事件，像素模式下鼠标一格约 100px。
    // 这类事件一格就该一步，不进累计器（否则滚一格要等攒满 100px 才动）。
    if (input.deltaMode !== 0 || Math.abs(delta) >= WHEEL_ZOOM_DISCRETE_PX) {
      accumulated = 0
      return delta < 0 ? 1 : -1
    }

    // 连续小 delta：换向时旧残量作废，再累加本事件
    if (Math.sign(delta) !== Math.sign(accumulated))
      accumulated = 0
    accumulated += delta

    const steps = Math.trunc(accumulated / WHEEL_ZOOM_STEP_PX)
    accumulated -= steps * WHEEL_ZOOM_STEP_PX
    // accumulated 为负 = 向 zoomIn 方向攒出的步数，故取负号对齐约定；0 步吐 +0 而非 -0
    return steps === 0 ? 0 : -steps
  }
}
