/**
 * wheel -> 预览缩放步进折算（utils/wheel-zoom.ts）。
 * 背景：EP ImageViewer 对每个 wheel 事件无条件 ×1.2、不看 delta 大小，
 * macOS 触控板捏合连发的小 delta 会指数级冲到 maxScale，所以连续小 delta 必须按累计量折算。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createWheelZoomStepper, normalizeWheelDelta, WHEEL_ZOOM_DISCRETE_PX, WHEEL_ZOOM_STEP_PX } from '../src/renderer/src/utils/wheel-zoom'
import { expectSourceContains } from './helpers/source'

// 用例以 STEP 折算事件量，阈值调优（30 / 50…）不用改测试；单事件 ≤ 25px 保证走累计器
const STEP = WHEEL_ZOOM_STEP_PX
/** 攒满一步所需的最少事件数 */
function eventsToStep(perEventPx: number): number {
  return Math.ceil(STEP / perEventPx)
}

// 工具条的接线无法在 node 环境挂载组件验证，改从源码守（同 float-stream-link.test.ts 思路）
const TOOLBAR = readFileSync(
  fileURLToPath(new URL('../src/renderer/src/components/ui/ImageViewerToolbar.vue', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n')

/** 像素模式（deltaMode=0）事件的简写 */
function px(deltaY: number) {
  return { deltaY, deltaX: 0, deltaMode: 0 }
}

describe('wheel-zoom / createWheelZoomStepper', () => {
  it('连续小 delta（触控板捏合）攒满一步才缩放一次', () => {
    const step = createWheelZoomStepper()
    // 捏合每帧 -4px：跨阈值前只累计，第 n 帧出一步 zoomIn，余量不 carry 成下一步
    const n = eventsToStep(4)
    for (let i = 0; i < n - 1; i++)
      expect(step(px(-4), i * 16)).toBe(0)
    expect(step(px(-4), n * 16)).toBe(1)
    expect(step(px(-4), (n + 1) * 16)).toBe(0)
  })

  it('向下连续滚动折算为 zoomOut（负步数）', () => {
    const step = createWheelZoomStepper()
    const n = eventsToStep(10)
    for (let i = 0; i < n - 1; i++)
      expect(step(px(10), i * 16)).toBe(0)
    expect(step(px(10), n * 16)).toBe(-1)
  })

  it('鼠标滚轮一格一步：像素量大的事件不进累计器', () => {
    const step = createWheelZoomStepper()
    // 鼠标一格约 ±100px，逐格立即缩放，且不污染累计器
    expect(step(px(-120), 0)).toBe(1)
    expect(step(px(120), 16)).toBe(-1)
    expect(step(px(-4), 32)).toBe(0)
  })

  it('行模式（deltaMode=1）按一格一步处理，不等累计满页高', () => {
    const step = createWheelZoomStepper()
    expect(step({ deltaY: -3, deltaX: 0, deltaMode: 1 }, 0)).toBe(1)
    expect(step({ deltaY: 3, deltaX: 0, deltaMode: 1 }, 16)).toBe(-1)
  })

  it('换向时旧残量作废，反向需从头累计', () => {
    const step = createWheelZoomStepper()
    // 向 zoomIn 攒到 -25px 后换向：残量作废，重新从 25px 攒（未清则会和 -25 抵消）
    expect(step(px(-25), 0)).toBe(0)
    expect(step(px(25), 16)).toBe(0)
    expect(step(px(25), 32)).toBe(-1)
  })

  it('手势间隔太久则残量作废，下次从零攒', () => {
    const step = createWheelZoomStepper()
    // 先攒到 -29px；隔 1 秒残量作废（未清则 -29px 会让第二波当场出步）
    expect(step(px(-25), 0)).toBe(0)
    expect(step(px(-4), 16)).toBe(0)
    expect(step(px(-25), 1000)).toBe(0)
    expect(step(px(-25), 1016)).toBe(1)
  })

  it('纯水平 delta 在 deltaY 为 0 时兜底（与 EP 的取值一致）', () => {
    const step = createWheelZoomStepper()
    const n = eventsToStep(10)
    for (let i = 0; i < n; i++)
      expect(step({ deltaY: 0, deltaX: -10, deltaMode: 0 }, i * 16)).toBe(i === n - 1 ? 1 : 0)
  })

  it('零 delta 不出步', () => {
    const step = createWheelZoomStepper()
    expect(step(px(0), 0)).toBe(0)
  })

  it('累计行为与 STEP 常量自洽', () => {
    const step = createWheelZoomStepper()
    // 29px 单发不出步，累计 -58px 出一步；上一行守住「25px 事件走累计器」的前提
    expect(step(px(-29), 0)).toBe(0)
    expect(step(px(-29), 16)).toBe(1)
    expect(STEP).toBeGreaterThan(25)
    expect(WHEEL_ZOOM_DISCRETE_PX).toBeGreaterThan(25)
  })
})

describe('wheel-zoom / normalizeWheelDelta', () => {
  it('像素模式原样，行模式 ×16，页模式 ×页高', () => {
    expect(normalizeWheelDelta(px(-30))).toBe(-30)
    expect(normalizeWheelDelta({ deltaY: -2, deltaX: 0, deltaMode: 1 })).toBe(-32)
    expect(normalizeWheelDelta({ deltaY: 1, deltaX: 0, deltaMode: 2 }, 900)).toBe(900)
  })

  it('deltaY 为 0 时取 deltaX', () => {
    expect(normalizeWheelDelta({ deltaY: 0, deltaX: 12, deltaMode: 0 })).toBe(12)
  })
})

describe('预览工具条的 wheel 接线', () => {
  it('在 document 捕获阶段拦截 wheel 并吞掉 EP 自身的缩放', () => {
    expectSourceContains(TOOLBAR, 'useEventListener(document, \'wheel\', onWheel, { capture: true, passive: false })')
    const handler = TOOLBAR.match(/function onWheel\(event: WheelEvent\) \{[\s\S]*?\n\}/)?.[0] ?? ''
    expect(handler).toContain('event.stopPropagation()')
    expect(handler).toContain('wheelZoom(event)')
  })

  it('折算出的步数落到 viewer 的 zoomIn / zoomOut 动作上', () => {
    expectSourceContains(TOOLBAR, 'createWheelZoomStepper(')
    const handler = TOOLBAR.match(/function onWheel\(event: WheelEvent\) \{[\s\S]*?\n\}/)?.[0] ?? ''
    expect(handler).toContain('steps > 0 ? \'zoomIn\' : \'zoomOut\'')
    expect(handler).toContain('props.actions(action)')
  })
})
