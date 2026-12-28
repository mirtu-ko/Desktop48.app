import type { DanmakuLayerRect } from '../src/renderer/src/composables/use-danmaku-layer'
import { describe, expect, it } from 'vitest'
import { computeDanmakuLayout, DANMAKU_CONTROL_CLEARANCE, DANMAKU_INSET, useDanmakuLayer } from '../src/renderer/src/composables/use-danmaku-layer'

/** 1920×1080 全屏里的 9:16 竖屏画面：高度撑满，左右各 656px 黑边 */
const PORTRAIT: DanmakuLayerRect = { left: 656, top: 0, width: 607, height: 1080, bottom: 0 }
/** 主窗 1280×760 里的同比例竖屏画面 */
const PORTRAIT_WINDOW: DanmakuLayerRect = { left: 426, top: 0, width: 427, height: 760, bottom: 0 }
/** 横屏画面：铺满容器，没有黑边 */
const LANDSCAPE: DanmakuLayerRect = { left: 0, top: 0, width: 1920, height: 1080, bottom: 0 }
/** 16:9 画面落在更高的窗口里：上下各 60px 黑边 */
const LETTERBOX: DanmakuLayerRect = { left: 0, top: 60, width: 1280, height: 720, bottom: 60 }

function layout(
  rect: DanmakuLayerRect | null,
  placement: 'video' | 'left' = 'video',
  compact = false,
  fullscreen = true,
) {
  return computeDanmakuLayout(rect, { compact, fullscreen, placement })
}

describe('computeDanmakuLayout', () => {
  it('横屏按短边取字号，左右各内缩后宽度落在画面内', () => {
    const result = layout(LANDSCAPE)
    expect(result.fontSize).toBe(18)
    expect(result.width).toBe(`max(0px, calc(1920.0px - 2 * ${DANMAKU_INSET}))`)
    expect(result.left).toBe(`calc(0.0px + ${DANMAKU_INSET})`)
    expect(result.bottom).toBe(DANMAKU_CONTROL_CLEARANCE)
  })

  it('画面上下有黑边时底边仍贴窗口，不随渲染区抬升', () => {
    // bottom 与渲染区无关：上下黑边留得再宽，气泡也照旧铺到控制条上方
    expect(layout(LETTERBOX).bottom).toBe(DANMAKU_CONTROL_CLEARANCE)
    expect(layout(LETTERBOX).left).toBe(`calc(0.0px + ${DANMAKU_INSET})`)
    expect(layout(LETTERBOX).width).toBe(`max(0px, calc(1280.0px - 2 * ${DANMAKU_INSET}))`)
  })

  it('横屏非全屏时缩短边缩放，但字号封顶 14px', () => {
    // 1080p 显示器上的初始播放窗约 864×486；同一系数会得到 16px，相对画幅偏大
    const windowed: DanmakuLayerRect = { left: 0, top: 0, width: 864, height: 486, bottom: 0 }
    expect(layout(windowed, 'video', false, false).fontSize).toBe(14)
    expect(layout(windowed, 'video', false, true).fontSize).toBe(16)
  })

  it('竖屏字号按宽度缩放，不因高度撑满而顶到上限', () => {
    // 短边 427 × 0.033 ≈ 14px：按高度算会是 25 → 被 18 上限截住，相对画面大一圈
    expect(layout(PORTRAIT_WINDOW).fontSize).toBe(14)
    expect(layout(PORTRAIT).fontSize).toBe(18)
  })

  it('左侧栏贴屏幕最左，宽度铺满屏幕（不按黑边收窄）', () => {
    const result = layout(PORTRAIT, 'left')
    expect(result.floating).toBe(true)
    expect(result.left).toBe(DANMAKU_INSET)
    // 宽度只让出左右各一个内缩量：长句不折行，短句仍落在黑边内
    expect(result.width).toBe(`calc(100% - 2 * ${DANMAKU_INSET})`)
    expect(result.bottom).toBe(DANMAKU_CONTROL_CLEARANCE)
  })

  it('黑边低于 60px 时回落画面内，但仍记录「能否浮到左侧」', () => {
    const narrow: DanmakuLayerRect = { left: 59, top: 0, width: 607, height: 1080, bottom: 0 }
    const result = layout(narrow, 'left')
    expect(result.canFloatLeft).toBe(false)
    expect(result.floating).toBe(false)
    expect(result.left).toBe(`calc(59.0px + ${DANMAKU_INSET})`)
  })

  it('黑边达到 60px 边界时允许左侧摆放', () => {
    const edge: DanmakuLayerRect = { left: 60, top: 0, width: 607, height: 1080, bottom: 0 }
    const result = layout(edge, 'left')
    expect(result.canFloatLeft).toBe(true)
    expect(result.floating).toBe(true)
    expect(result.left).toBe(DANMAKU_INSET)
  })

  it('渲染区未知时不给宽度，交给 .danmaku-list 的 CSS 兜底', () => {
    const result = layout(null)
    expect(result.width).toBeUndefined()
    expect(result.left).toBe(DANMAKU_INSET)
    expect(result.bottom).toBe(DANMAKU_CONTROL_CLEARANCE)
  })

  it('渲染区窄于两倍内缩量时宽度兜底 0，不产出负值', () => {
    // 负宽度会被 CSS 整条忽略、退回 min(90%, 37em) 兜底，面板宽度反而失控
    const tiny: DanmakuLayerRect = { left: 0, top: 0, width: 12, height: 800, bottom: 0 }
    // 兜 0 交给 CSS 的 max()：内缩量是变量，脚本算不出最终像素值
    expect(layout(tiny).width).toBe(`max(0px, calc(12.0px - 2 * ${DANMAKU_INSET}))`)
  })

  it('紧凑档字号上下限更小', () => {
    const mini: DanmakuLayerRect = { left: 0, top: 0, width: 300, height: 200, bottom: 0 }
    expect(layout(mini, 'video', true).fontSize).toBe(10)
  })

  it('弹幕区目标高度随视频方向与摆放模式自适应', () => {
    // 画面内竖屏 30%（1080 × 0.30 = 324px，760 × 0.30 = 228px）
    expect(layout(PORTRAIT, 'video').targetHeight).toBe('324px')
    expect(layout(PORTRAIT_WINDOW, 'video').targetHeight).toBe('228px')
    // 画面内横屏 36%（1080 × 0.36 = 389px，720 × 0.36 = 259px）
    expect(layout(LANDSCAPE, 'video').targetHeight).toBe('389px')
    expect(layout(LETTERBOX, 'video').targetHeight).toBe('259px')
    // 左侧黑边模式不遮挡画面，放开至 55%
    expect(layout(PORTRAIT, 'left').targetHeight).toBe('55%')
    // 渲染区未知时回退 34%
    expect(layout(null, 'video').targetHeight).toBe('34%')
  })
})

describe('useDanmakuLayer', () => {
  it('左侧栏模式下互动榜锚点跟气泡层一起去屏幕左上角', () => {
    const layer = useDanmakuLayer({
      videoRect: () => PORTRAIT,
      compact: () => false,
      fullscreen: () => true,
      placement: () => 'left',
    })
    expect(layer.topLeft.value).toEqual({ left: DANMAKU_INSET, top: DANMAKU_INSET })
  })

  it('画面内模式下互动榜锚渲染区左边缘、贴近窗口顶', () => {
    const layer = useDanmakuLayer({
      videoRect: () => PORTRAIT,
      compact: () => false,
      fullscreen: () => true,
      placement: () => 'video',
    })
    // 纵向与气泡层同口径贴窗口，不跟画面顶边的黑边下沉
    expect(layer.topLeft.value).toEqual({ left: `calc(656.0px + ${DANMAKU_INSET})`, top: DANMAKU_INSET })
  })
})
