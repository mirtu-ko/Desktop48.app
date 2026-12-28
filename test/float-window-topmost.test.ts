/// <reference types="electron-vite/node" />
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyFloatTopmostPreference, closeAllFloatWindows, openFloatWindow, setFloatWindowPlaying, setFloatWindowTopmost } from '../src/main/window/float-window'

const { TestWindow } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  class TestWindow extends EventEmitter {
    static windows: TestWindow[] = []
    static failFloating = false
    static fromWebContents = (sender: object) => TestWindow.windows.find(win => win.webContents === sender)
    webContents = { setWindowOpenHandler: vi.fn(), isDestroyed: () => false, send: vi.fn() }
    isDestroyed = () => false
    visible = false
    isVisible = () => this.visible
    isMinimized = () => false
    destroy = vi.fn()
    loadFile = vi.fn()
    moveTop = vi.fn()
    pinned = false
    isAlwaysOnTop = () => this.pinned
    setAlwaysOnTop = vi.fn((flag: boolean, level?: string) => {
      // 模拟 Windows 任务栏未置顶，Electron 把默认层放到任务栏后面时丢掉置顶标记。
      this.pinned = flag && (!TestWindow.failFloating || level === 'pop-up-menu')
    })

    constructor() {
      super()
      TestWindow.windows.push(this)
    }
  }
  return { TestWindow }
})

vi.mock('electron', () => ({
  app: { isPackaged: true },
  BrowserWindow: TestWindow,
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
}))
vi.mock('../src/main/config-store', () => ({
  ConfigStore: { instance: () => ({ getConfig: () => 'playing' }) },
}))

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

function openPlayer(platform: NodeJS.Platform = 'win32', kind: 'live' | 'playback' = 'live') {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  openFloatWindow(kind, { liveId: '1', title: '测试', startTime: 0 }, null)
  const win = TestWindow.windows.at(-1)!
  win.visible = true
  return { win, sender: win.webContents as unknown as WebContents }
}

afterEach(() => {
  closeAllFloatWindows()
  Object.defineProperty(process, 'platform', originalPlatform)
  TestWindow.windows.length = 0
  TestWindow.failFloating = false
})

describe('独立播放窗的系统置顶状态', () => {
  it('默认层失效时，建窗和暂停后恢复播放都能真正置顶', () => {
    TestWindow.failFloating = true
    const { win, sender } = openPlayer()
    expect(win.pinned).toBe(true)
    expect(win.setAlwaysOnTop.mock.calls).toEqual([[true], [true, 'pop-up-menu']])
    setFloatWindowPlaying(sender, true)
    setFloatWindowPlaying(sender, false)
    expect(win.pinned).toBe(false)
    win.emit('blur')
    expect(win.pinned).toBe(false)
    setFloatWindowPlaying(sender, true)
    expect(win.pinned).toBe(true)
  })

  it.each(['blur', 'focus', 'restore', 'leave-full-screen'])('播放中丢失置顶标记，%s 时无须新的 play 事件即可恢复', (event) => {
    const { win, sender } = openPlayer()
    setFloatWindowPlaying(sender, true)
    win.pinned = false
    TestWindow.failFloating = true
    win.emit(event)
    expect(win.pinned).toBe(true)
  })

  it('默认层正常时不反复置顶，直播和回放之间切换只提升获得焦点的窗', () => {
    const live = openPlayer()
    const playback = openPlayer('win32', 'playback')
    setFloatWindowPlaying(live.sender, true)
    setFloatWindowPlaying(playback.sender, true)
    live.win.emit('blur')
    playback.win.emit('restore')
    playback.win.emit('focus')
    expect(live.win.setAlwaysOnTop.mock.calls).toEqual([[true]])
    expect(playback.win.setAlwaysOnTop.mock.calls).toEqual([[true]])
    expect(live.win.moveTop).not.toHaveBeenCalled()
    expect(playback.win.moveTop).toHaveBeenCalledOnce()

    setFloatWindowPlaying(live.sender, false)
    expect(live.win.pinned).toBe(false)
    expect(playback.win.pinned).toBe(true)
  })

  it('首次上报前切回仅播放时置顶，保持与图钉一致的加载态', () => {
    const { win, sender } = openPlayer()
    setFloatWindowTopmost(sender, 'never')
    expect(win.pinned).toBe(false)
    applyFloatTopmostPreference('playing')
    expect(win.pinned).toBe(true)
    setFloatWindowPlaying(sender, false)
    expect(win.pinned).toBe(false)
  })

  it('手动取消置顶后切窗不强行置顶，始终置顶则暂停也能恢复', () => {
    const { win, sender } = openPlayer()
    setFloatWindowPlaying(sender, true)
    setFloatWindowTopmost(sender, 'never')
    win.emit('blur')
    win.emit('focus')
    expect(win.pinned).toBe(false)
    applyFloatTopmostPreference('always')
    setFloatWindowPlaying(sender, false)
    win.pinned = false
    win.emit('blur')
    expect(win.pinned).toBe(true)
  })

  it('其他平台不使用 Windows 兜底层，Linux 不修改系统层级', () => {
    const { win } = openPlayer('linux')
    expect(win.setAlwaysOnTop).not.toHaveBeenCalled()
    closeAllFloatWindows()
    TestWindow.failFloating = true
    const { win: mac } = openPlayer('darwin')
    expect(mac.setAlwaysOnTop.mock.calls).toEqual([[true]])
  })
})
