/**
 * 媒体快捷键分派（composables/use-media-shortcuts.ts）：node 环境无 DOM，媒体元素与键盘事件都是桩，
 * 断言重点是「按键是否被消费」与「播放状态是否真的变了」。
 */
import { describe, expect, it, vi } from 'vitest'
import { dispatchMediaShortcut } from '../src/renderer/src/composables/use-media-shortcuts'

interface MediaStub {
  currentTime: number
  volume: number
  controls: boolean
}

function makeMedia(overrides: Partial<MediaStub> = {}): HTMLMediaElement {
  return {
    currentTime: 30,
    volume: 0.5,
    controls: false,
    ...overrides,
  } as unknown as HTMLMediaElement
}

function makeEvent(key: string, target: unknown = null, init: Record<string, unknown> = {}): KeyboardEvent {
  return {
    key,
    target,
    repeat: false,
    shiftKey: false,
    ...init,
  } as unknown as KeyboardEvent
}

function makeActions() {
  return {
    togglePlay: vi.fn(),
    toggleFullscreen: vi.fn(),
    rotateLeft: vi.fn(),
    rotateRight: vi.fn(),
    resetRotation: vi.fn(),
    volumeUp: vi.fn(),
    volumeDown: vi.fn(),
  }
}

const button = { tagName: 'BUTTON' }
const plain = { tagName: 'DIV' }

describe('dispatchMediaShortcut / 方向键 seek', () => {
  it('焦点落在全屏按钮上时方向键仍消费并前进 5 秒', () => {
    const media = makeMedia()
    expect(dispatchMediaShortcut(makeEvent('ArrowRight', button), makeActions(), media)).toBe(true)
    expect(media.currentTime).toBe(35)
  })

  it('焦点落在全屏按钮上时左键后退 5 秒，且不会越过 0', () => {
    const media = makeMedia({ currentTime: 3 })
    expect(dispatchMediaShortcut(makeEvent('ArrowLeft', button), makeActions(), media)).toBe(true)
    expect(media.currentTime).toBe(0)
  })

  it('反向：焦点在输入框 / 可编辑区时不消费，进度保持不动', () => {
    const media = makeMedia()
    expect(dispatchMediaShortcut(makeEvent('ArrowRight', { tagName: 'INPUT' }), makeActions(), media)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('ArrowRight', { isContentEditable: true }), makeActions(), media)).toBe(false)
    expect(media.currentTime).toBe(30)
  })

  it('反向：没有媒体元素时不消费 ←/→（直播浮窗不接 seek）', () => {
    expect(dispatchMediaShortcut(makeEvent('ArrowRight'), makeActions(), null)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('ArrowLeft'), makeActions(), null)).toBe(false)
  })
})

describe('dispatchMediaShortcut / ↑↓ 音量', () => {
  it('↑↓ 分派给宿主的音量动作，不直接写 media.volume', () => {
    const actions = makeActions()
    const media = makeMedia({ volume: 0.95 })
    expect(dispatchMediaShortcut(makeEvent('ArrowUp', button), actions, media)).toBe(true)
    expect(actions.volumeUp).toHaveBeenCalledTimes(1)
    expect(media.volume).toBe(0.95)
    expect(dispatchMediaShortcut(makeEvent('ArrowDown', button), actions, media)).toBe(true)
    expect(actions.volumeDown).toHaveBeenCalledTimes(1)
    expect(media.volume).toBe(0.95)
  })

  it('没有音量动作的宿主（旧宿主）不消费 ↑↓，也不动音量', () => {
    const legacyActions = { rotateLeft: vi.fn(), rotateRight: vi.fn(), resetRotation: vi.fn() }
    const media = makeMedia({ volume: 0.5 })
    expect(dispatchMediaShortcut(makeEvent('ArrowUp', button), legacyActions, media)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('ArrowDown', button), legacyActions, media)).toBe(false)
    expect(media.volume).toBe(0.5)
  })

  it('反向：焦点在滑块 / 输入框时不消费，方向键留给控件本身', () => {
    const actions = makeActions()
    expect(dispatchMediaShortcut(makeEvent('ArrowUp', { tagName: 'INPUT' }), actions, makeMedia())).toBe(false)
    expect(actions.volumeUp).not.toHaveBeenCalled()
  })
})

describe('dispatchMediaShortcut / 原生控件让行', () => {
  it('空格在按钮上让行以免按钮被二次激活，普通区域则切换播放', () => {
    const actions = makeActions()
    expect(dispatchMediaShortcut(makeEvent(' ', button), actions, makeMedia())).toBe(false)
    expect(actions.togglePlay).not.toHaveBeenCalled()
    expect(dispatchMediaShortcut(makeEvent(' ', plain), actions, makeMedia())).toBe(true)
    expect(actions.togglePlay).toHaveBeenCalledTimes(1)
  })

  it('没有原生 controls 的媒体元素不吞方向键', () => {
    const media = makeMedia()
    expect(dispatchMediaShortcut(makeEvent('ArrowRight', media), makeActions(), media)).toBe(true)
    expect(media.currentTime).toBe(35)
  })

  it('反向：带原生 controls 的媒体元素交还给原生，进度不动', () => {
    const media = makeMedia({ controls: true })
    expect(dispatchMediaShortcut(makeEvent('ArrowRight', media), makeActions(), media)).toBe(false)
    expect(media.currentTime).toBe(30)
  })

  it('反向：直播只传旋转动作时空格 / 全屏键不消费', () => {
    const liveActions = { rotateLeft: vi.fn(), rotateRight: vi.fn(), resetRotation: vi.fn() }
    expect(dispatchMediaShortcut(makeEvent(' '), liveActions, null)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('f'), liveActions, null)).toBe(false)
  })
})

describe('dispatchMediaShortcut / 全屏、静音与旋转', () => {
  it('f 切换全屏；m 切换静音；r / Shift+R / 0 分派到对应旋转动作', () => {
    const actions = { ...makeActions(), toggleMute: vi.fn() }
    expect(dispatchMediaShortcut(makeEvent('f'), actions, null)).toBe(true)
    expect(actions.toggleFullscreen).toHaveBeenCalledTimes(1)
    expect(dispatchMediaShortcut(makeEvent('m'), actions, null)).toBe(true)
    expect(actions.toggleMute).toHaveBeenCalledTimes(1)
    expect(dispatchMediaShortcut(makeEvent('M'), actions, null)).toBe(true)
    expect(actions.toggleMute).toHaveBeenCalledTimes(2)
    expect(dispatchMediaShortcut(makeEvent('r'), actions, null)).toBe(true)
    expect(actions.rotateRight).toHaveBeenCalledTimes(1)
    expect(dispatchMediaShortcut(makeEvent('R', null, { shiftKey: true }), actions, null)).toBe(true)
    expect(actions.rotateLeft).toHaveBeenCalledTimes(1)
    expect(dispatchMediaShortcut(makeEvent('0'), actions, null)).toBe(true)
    expect(actions.resetRotation).toHaveBeenCalledTimes(1)
  })

  it('提供 seekBackward / seekForward 时优先走宿主回调', () => {
    const seekBackward = vi.fn()
    const seekForward = vi.fn()
    const actions = { ...makeActions(), seekBackward, seekForward }
    const media = makeMedia({ currentTime: 30 })

    expect(dispatchMediaShortcut(makeEvent('ArrowLeft'), actions, media)).toBe(true)
    expect(seekBackward).toHaveBeenCalledTimes(1)
    expect(dispatchMediaShortcut(makeEvent('ArrowRight'), actions, media)).toBe(true)
    expect(seekForward).toHaveBeenCalledTimes(1)
    expect(media.currentTime).toBe(30)
  })

  it('反向：长按 repeat 不重复旋转、全屏或静音，未知键不消费', () => {
    const actions = { ...makeActions(), toggleMute: vi.fn() }
    expect(dispatchMediaShortcut(makeEvent('r', null, { repeat: true }), actions, null)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('0', null, { repeat: true }), actions, null)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('f', null, { repeat: true }), actions, null)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('m', null, { repeat: true }), actions, null)).toBe(false)
    expect(dispatchMediaShortcut(makeEvent('x'), actions, null)).toBe(false)
    expect(actions.rotateRight).not.toHaveBeenCalled()
    expect(actions.resetRotation).not.toHaveBeenCalled()
    expect(actions.toggleFullscreen).not.toHaveBeenCalled()
    expect(actions.toggleMute).not.toHaveBeenCalled()
  })
})
