import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeWebContents {
  handlers: Map<string, Array<(...args: any[]) => void>>
  windowOpenHandler?: (details: { url: string }) => unknown
  setWindowOpenHandler: (handler: (details: { url: string }) => unknown) => void
  on: (event: string, handler: (...args: any[]) => void) => void
  emit: (event: string, ...args: any[]) => void
}

interface FakeWindow {
  webContents: FakeWebContents
  listeners: Map<string, Array<(...args: any[]) => void>>
  destroyed: boolean
  once: (event: string, handler: (...args: any[]) => void) => void
  on: (event: string, handler: (...args: any[]) => void) => void
  emit: (event: string, ...args: any[]) => void
  isMinimized: () => boolean
  restore: () => void
  focus: () => void
  show: () => void
  setMenuBarVisibility: () => void
  isDestroyed: () => boolean
  close: () => void
  loadURL: (url: string) => Promise<void>
}

const state = vi.hoisted(() => ({
  cookies: [] as Array<{ name: string, value: string }>,
  events: [] as string[],
  windows: [] as FakeWindow[],
  saveMock: vi.fn<(raw: string) => void>(),
  clearCacheMock: vi.fn<() => void>(),
}))

vi.mock('electron', () => {
  class FakeWebContentsImpl implements FakeWebContents {
    handlers = new Map<string, Array<(...args: any[]) => void>>()
    windowOpenHandler?: (details: { url: string }) => unknown
    setWindowOpenHandler = (handler: (details: { url: string }) => unknown) => {
      this.windowOpenHandler = handler
    }

    on = (event: string, handler: (...args: any[]) => void) => {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
    }

    emit = (event: string, ...args: any[]) => {
      for (const handler of this.handlers.get(event) ?? [])
        handler(...args)
    }
  }

  class FakeBrowserWindow implements FakeWindow {
    webContents = new FakeWebContentsImpl()
    listeners = new Map<string, Array<(...args: any[]) => void>>()
    destroyed = false

    constructor() {
      state.windows.push(this)
    }

    once = (event: string, handler: (...args: any[]) => void) => {
      const list = this.listeners.get(event) ?? []
      list.push(handler)
      this.listeners.set(event, list)
    }

    on = (event: string, handler: (...args: any[]) => void) => {
      const list = this.listeners.get(event) ?? []
      list.push(handler)
      this.listeners.set(event, list)
    }

    emit = (event: string, ...args: any[]) => {
      for (const handler of this.listeners.get(event) ?? [])
        handler(...args)
    }

    isMinimized = () => false
    restore = () => {}
    focus = () => {}
    show = () => {}
    setMenuBarVisibility = () => {}
    isDestroyed = () => this.destroyed

    close = () => {
      if (this.destroyed)
        return
      this.destroyed = true
      state.events.push('close')
      this.emit('closed')
    }

    loadURL = (url: string) => {
      state.events.push(`load:${url}`)
      return Promise.resolve()
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    session: {
      fromPartition: () => ({
        clearStorageData: async () => {
          state.events.push('clear')
          state.cookies = []
        },
        cookies: {
          get: async () => state.cookies.map(cookie => ({ name: cookie.name, value: cookie.value })),
        },
      }),
    },
  }
})

vi.mock('../src/main/bilibili/cookie-store', () => ({
  saveBilibiliCookie: (raw: string) => {
    state.saveMock(raw)
    return Promise.resolve({ configured: true, encrypted: false, updatedAt: 1 })
  },
}))

vi.mock('../src/main/bilibili/live-playurl', () => ({
  clearBilibiliLiveCache: () => state.clearCacheMock(),
}))

const { openBilibiliCookieLogin } = await import('../src/main/bilibili/cookie-login')

describe('openBilibiliCookieLogin（登录窗口会话清理与导航限制）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    state.cookies = []
    state.events = []
    state.windows = []
    state.saveMock.mockReset()
    state.clearCacheMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('打开前清空旧会话 Cookie，不会立即重存旧 SESSDATA；新登录后才保存并关窗', async () => {
    state.cookies = [{ name: 'SESSDATA', value: 'old' }, { name: 'buvid3', value: 'OLD' }]
    const promise = openBilibiliCookieLogin()
    await vi.advanceTimersByTimeAsync(0)

    expect(state.events[0]).toBe('clear')
    expect(state.events[1]).toBe('load:https://passport.bilibili.com/login')
    expect(state.saveMock).not.toHaveBeenCalled()

    // 旧 Cookie 已被清理：首次轮询不会自动保存并关窗
    await vi.advanceTimersByTimeAsync(800)
    expect(state.saveMock).not.toHaveBeenCalled()
    expect(state.windows[0].isDestroyed()).toBe(false)

    // 模拟用户在登录页完成登录后写入新 Cookie
    state.cookies = [{ name: 'SESSDATA', value: 'new' }, { name: 'buvid3', value: 'NEW' }]
    await vi.advanceTimersByTimeAsync(800)
    await expect(promise).resolves.toMatchObject({ configured: true, encrypted: false })
    expect(state.saveMock).toHaveBeenCalledWith('SESSDATA=new; buvid3=NEW')
    expect(state.clearCacheMock).toHaveBeenCalledTimes(1)
    expect(state.windows[0].isDestroyed()).toBe(true)
  })

  it('登录主窗与子弹窗都限制为 https B 站域名导航与弹窗', async () => {
    const { BrowserWindow } = await import('electron')
    const promise = openBilibiliCookieLogin()
    await vi.advanceTimersByTimeAsync(0)
    const win = state.windows[0]

    const mainOpenHandler = win.webContents.windowOpenHandler!
    expect(mainOpenHandler({ url: 'https://passport.bilibili.com/login' })).toEqual({ action: 'allow' })
    expect(mainOpenHandler({ url: 'https://evil.example/' })).toEqual({ action: 'deny' })
    expect(mainOpenHandler({ url: 'http://live.bilibili.com/' })).toEqual({ action: 'deny' })

    const evilEvent = { preventDefault: vi.fn() }
    win.webContents.emit('will-navigate', evilEvent, 'https://evil.example/')
    expect(evilEvent.preventDefault).toHaveBeenCalledTimes(1)
    const allowedEvent = { preventDefault: vi.fn() }
    win.webContents.emit('will-navigate', allowedEvent, 'https://live.bilibili.com/')
    expect(allowedEvent.preventDefault).not.toHaveBeenCalled()

    // 子窗口（验证码/登录弹窗）也必须安装同样的守卫
    const child = new (BrowserWindow as any)() as FakeWindow
    win.webContents.emit('did-create-window', child)
    const childOpenHandler = child.webContents.windowOpenHandler!
    expect(childOpenHandler).toBeTypeOf('function')
    expect(childOpenHandler({ url: 'https://evil.example/' })).toEqual({ action: 'deny' })
    expect(childOpenHandler({ url: 'https://passport.bilibili.com/login' })).toEqual({ action: 'allow' })
    const childEvilEvent = { preventDefault: vi.fn() }
    child.webContents.emit('will-navigate', childEvilEvent, 'https://evil.example/')
    expect(childEvilEvent.preventDefault).toHaveBeenCalledTimes(1)

    win.close()
    await expect(promise).resolves.toBeNull()
  })
})
