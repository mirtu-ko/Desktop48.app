import type { ThemeMode } from '../src/common/app-config'
import type { BackgroundWindowLike, NativeThemeLike } from '../src/main/window/native-theme'
import type { ThemeRoot } from '../src/renderer/src/utils/apply-theme'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DARK_WINDOW_BG, LIGHT_WINDOW_BG, resolveIsDark, resolveWindowBackgroundColor } from '../src/common/theme'
import { applyNativeThemeMode, currentWindowBackgroundColor, isNativeDark, watchNativeThemeWindowBackground } from '../src/main/window/native-theme'
import { applyDarkTheme } from '../src/renderer/src/utils/apply-theme'
import { expectSourceContains } from './helpers/source'

vi.mock('electron', () => ({
  nativeTheme: undefined,
}))

const { trackEventMock } = vi.hoisted(() => ({
  trackEventMock: vi.fn(),
}))

vi.mock('@renderer/utils/umami', () => ({
  trackEvent: trackEventMock,
}))

function createMockRoot(initialDark = false): { root: ThemeRoot, toggles: boolean[], getDark: () => boolean } {
  let dark = initialDark
  const toggles: boolean[] = []
  const root: ThemeRoot = {
    classList: {
      contains: token => token === 'dark' && dark,
      toggle: (token, force) => {
        if (token !== 'dark')
          return false
        dark = force === undefined ? !dark : force
        toggles.push(dark)
        return dark
      },
    },
    dataset: {},
    style: {},
  }
  return { root, toggles, getDark: () => dark }
}

function createFakeNativeTheme(initialSource: ThemeMode = 'system', initialDark = false) {
  const listeners = new Set<() => void>()
  let shouldUseDarkColors = initialDark
  const theme: NativeThemeLike = {
    themeSource: initialSource,
    get shouldUseDarkColors() {
      return shouldUseDarkColors
    },
    on(event, listener) {
      if (event === 'updated')
        listeners.add(listener)
    },
    off(event, listener) {
      if (event === 'updated')
        listeners.delete(listener)
    },
  }
  return {
    theme,
    setDark(next: boolean) {
      shouldUseDarkColors = next
      for (const listener of [...listeners])
        listener()
    },
    listenerCount: () => listeners.size,
  }
}

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
}

afterEach(() => {
  trackEventMock.mockClear()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('common/theme 纯函数', () => {
  it('resolveIsDark 正确解析三态主题', () => {
    expect(resolveIsDark('dark', false)).toBe(true)
    expect(resolveIsDark('dark', true)).toBe(true)
    expect(resolveIsDark('light', true)).toBe(false)
    expect(resolveIsDark('light', false)).toBe(false)
    expect(resolveIsDark('system', true)).toBe(true)
    expect(resolveIsDark('system', false)).toBe(false)
  })

  it('resolveWindowBackgroundColor 与页面底色 token 一致', () => {
    expect(resolveWindowBackgroundColor(false)).toBe(LIGHT_WINDOW_BG)
    expect(resolveWindowBackgroundColor(true)).toBe(DARK_WINDOW_BG)
  })
})

describe('main/window/native-theme 桥接', () => {
  it('applyNativeThemeMode 幂等写入 themeSource，且对 undefined 安全', () => {
    expect(() => applyNativeThemeMode('dark', undefined)).not.toThrow()

    let writes = 0
    let current: ThemeMode = 'system'
    const theme: NativeThemeLike = {
      get themeSource() { return current },
      set themeSource(next: ThemeMode) {
        writes += 1
        current = next
      },
      shouldUseDarkColors: false,
      on() {},
    }
    applyNativeThemeMode('dark', theme)
    applyNativeThemeMode('dark', theme)
    expect(writes).toBe(1)
    expect(current).toBe('dark')
  })

  it('isNativeDark / currentWindowBackgroundColor 在无 Electron 环境回退到 fallbackMode', () => {
    expect(isNativeDark('dark', undefined)).toBe(true)
    expect(isNativeDark('light', undefined)).toBe(false)
    expect(isNativeDark('system', undefined)).toBe(false)
    expect(currentWindowBackgroundColor('dark', undefined)).toBe(DARK_WINDOW_BG)
    expect(currentWindowBackgroundColor('light', undefined)).toBe(LIGHT_WINDOW_BG)
  })

  it('watchNativeThemeWindowBackground 在 updated 时同步窗口底色，退订或销毁后停止', () => {
    const fake = createFakeNativeTheme('system', false)
    let destroyed = false
    const setBackgroundColor = vi.fn()
    const win: BackgroundWindowLike = {
      isDestroyed: () => destroyed,
      setBackgroundColor,
    }
    const dispose = watchNativeThemeWindowBackground(() => win, fake.theme)
    expect(fake.listenerCount()).toBe(1)

    fake.setDark(true)
    expect(setBackgroundColor).toHaveBeenLastCalledWith(DARK_WINDOW_BG)

    fake.setDark(false)
    expect(setBackgroundColor).toHaveBeenLastCalledWith(LIGHT_WINDOW_BG)

    destroyed = true
    fake.setDark(true)
    expect(setBackgroundColor).toHaveBeenCalledTimes(2)

    dispose()
    expect(fake.listenerCount()).toBe(0)
  })
})

describe('renderer applyDarkTheme', () => {
  it('同步 dark 类与 colorScheme，同值不重复 toggle', () => {
    const { root, toggles, getDark } = createMockRoot(false)
    expect(applyDarkTheme(root, false)).toBe(false)
    expect(root.style?.colorScheme).toBe('light')
    expect(toggles).toEqual([])

    expect(applyDarkTheme(root, true)).toBe(true)
    expect(getDark()).toBe(true)
    expect(root.style?.colorScheme).toBe('dark')
    expect(toggles).toEqual([true])

    expect(applyDarkTheme(root, true)).toBe(false)
    expect(toggles).toEqual([true])
  })

  it('suppressTransitions 在切换期间挂 data-theme-switching 并在回调后清理', () => {
    const { root } = createMockRoot(false)
    const events: string[] = []
    let finish: (() => void) | undefined

    applyDarkTheme(root, true, {
      suppressTransitions: true,
      flush: () => {
        events.push(`flush:${'themeSwitching' in root.dataset}:${root.classList.contains('dark')}`)
      },
      scheduleDone: (cb) => {
        finish = cb
      },
    })

    expect(events).toEqual(['flush:true:true'])
    expect('themeSwitching' in root.dataset).toBe(true)
    finish?.()
    expect('themeSwitching' in root.dataset).toBe(false)
  })

  it('连续两次 suppressTransitions 切换时，前一次回调不提前清除 data-theme-switching', () => {
    const { root } = createMockRoot(false)
    const callbacks: (() => void)[] = []

    applyDarkTheme(root, true, {
      suppressTransitions: true,
      flush: () => {},
      scheduleDone: cb => callbacks.push(cb),
    })
    applyDarkTheme(root, false, {
      suppressTransitions: true,
      flush: () => {},
      scheduleDone: cb => callbacks.push(cb),
    })

    expect(callbacks).toHaveLength(2)
    callbacks[0]()
    expect('themeSwitching' in root.dataset).toBe(true)
    callbacks[1]()
    expect('themeSwitching' in root.dataset).toBe(false)
  })
})

describe('renderer stores/theme-mode', () => {
  it('setThemeMode 乐观更新、落盘上报，失败时回滚并同步跨窗广播', async () => {
    const { root } = createMockRoot(false)
    let onBroadcast: ((mode: ThemeMode) => void) | undefined
    const setConfig = vi.fn<(_key: string, _value: ThemeMode) => Promise<void>>(async () => {})
    const getConfig = vi.fn(async () => 'system' as ThemeMode)
    const mql = {
      matches: false,
      addEventListener: vi.fn(),
    }

    vi.stubGlobal('document', { documentElement: root, createElement: () => ({}) })
    vi.stubGlobal('window', {
      matchMedia: () => mql,
      mainAPI: {
        getConfig,
        setConfig,
        themeModeChanged: (cb: (mode: ThemeMode) => void) => {
          onBroadcast = cb
          return () => {}
        },
      },
    })

    const store = await import('../src/renderer/src/stores/theme-mode')
    store.installThemeSignal()
    await store.ensureThemeMode()

    expect(store.themeMode.value).toBe('system')
    expect(store.isDark.value).toBe(false)

    expect(await store.setThemeMode('dark')).toBe(true)
    expect(store.themeMode.value).toBe('dark')
    expect(store.isDark.value).toBe(true)
    expect(root.classList.contains('dark')).toBe(true)
    expect(setConfig).toHaveBeenCalledWith('themeMode', 'dark')
    expect(trackEventMock).toHaveBeenCalledWith('setting:change', { key: 'themeMode', value: 'dark', result: 'ok' })

    setConfig.mockRejectedValueOnce(new Error('disk full'))
    expect(await store.setThemeMode('light')).toBe(false)
    expect(store.themeMode.value).toBe('dark')
    expect(store.isDark.value).toBe(true)
    expect(root.classList.contains('dark')).toBe(true)
    expect(trackEventMock).toHaveBeenLastCalledWith('setting:change', { key: 'themeMode', value: 'light', result: 'fail' })

    onBroadcast?.('light')
    expect(store.themeMode.value).toBe('light')
    expect(store.isDark.value).toBe(false)
    expect(root.classList.contains('dark')).toBe(false)
  })

  it('ensureThemeMode 迟到回包不覆盖更新的 setThemeMode，失败后可重试', async () => {
    const { root } = createMockRoot(false)
    const initialGet = Promise.withResolvers<ThemeMode>()
    const getConfig = vi.fn<() => Promise<ThemeMode>>()
      .mockRejectedValueOnce(new Error('ipc timeout'))
      .mockReturnValueOnce(initialGet.promise)
    const setConfig = vi.fn<(_key: string, _value: ThemeMode) => Promise<void>>(async () => {})

    vi.stubGlobal('document', { documentElement: root, createElement: () => ({}) })
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
      mainAPI: { getConfig, setConfig, themeModeChanged: () => () => {} },
    })

    const store = await import('../src/renderer/src/stores/theme-mode')
    await store.ensureThemeMode()
    expect(getConfig).toHaveBeenCalledTimes(1)

    // 失败后再次调用应重新发起读取
    const retry = store.ensureThemeMode()
    expect(getConfig).toHaveBeenCalledTimes(2)

    // 读取在途期间用户主动切换为 dark，随后旧的 getConfig 返回 light 不得覆盖
    expect(await store.setThemeMode('dark')).toBe(true)
    initialGet.resolve('light')
    await retry
    expect(store.themeMode.value).toBe('dark')
    expect(store.isDark.value).toBe(true)
  })

  it('连续 setThemeMode 时，先发出的失败写入不回滚后一次已生效的设置', async () => {
    const { root } = createMockRoot(false)
    const firstWrite = Promise.withResolvers<void>()
    const setConfig = vi.fn<(_key: string, _value: ThemeMode) => Promise<void>>()
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValueOnce(undefined)

    vi.stubGlobal('document', { documentElement: root, createElement: () => ({}) })
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
      mainAPI: {
        getConfig: vi.fn(async () => 'system' as ThemeMode),
        setConfig,
        themeModeChanged: () => () => {},
      },
    })

    const store = await import('../src/renderer/src/stores/theme-mode')
    await store.ensureThemeMode()

    const p1 = store.setThemeMode('dark')
    const p2 = store.setThemeMode('light')
    expect(await p2).toBe(true)

    firstWrite.reject(new Error('stale write failed'))
    expect(await p1).toBe(false)
    expect(store.themeMode.value).toBe('light')
    expect(store.isDark.value).toBe(false)
  })
})

describe('深色主题入口与样式契约', () => {
  it('main.ts 在 app.scss 前引入官方 dark/css-vars.css 并在 mount 前安装主题信号', () => {
    const main = readSource('../src/renderer/src/main.ts')
    const baseIdx = main.indexOf('element-plus/theme-chalk/base.css')
    const darkIdx = main.indexOf('element-plus/theme-chalk/dark/css-vars.css')
    const appIdx = main.indexOf('./assets/css/app.scss')

    expect(baseIdx).toBeGreaterThan(-1)
    expect(darkIdx).toBeGreaterThan(baseIdx)
    expect(appIdx).toBeGreaterThan(darkIdx)
    expect(main.indexOf('installThemeSignal()')).toBeGreaterThan(-1)
    expect(main.indexOf('installThemeSignal()')).toBeLessThan(main.indexOf('app.mount'))
  })

  it('app.scss 包含 html:root.dark 紫调覆写与切换过渡抑制规则', () => {
    const scss = readSource('../src/renderer/src/assets/css/app.scss')
    expectSourceContains(scss, 'html:root.dark {')
    expectSourceContains(scss, 'html[data-theme-switching]')
    expectSourceContains(scss, '--ink-deep: #f0edfa;')
    expectSourceContains(scss, '--brand-ink: #b8aff9;')
  })
})
