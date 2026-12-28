import type { ThemeMode } from '@common/app-config'
import { isThemeMode } from '@common/app-config'
import { resolveIsDark } from '@common/theme'
import { applyDarkTheme } from '@renderer/utils/apply-theme'
import { debugLog } from '@renderer/utils/debug'
import { trackEvent } from '@renderer/utils/umami'
import { ref } from 'vue'

/**
 * 外观主题偏好（模块级单例，同 danmaku-display / message-font）：
 * 主进程 nativeTheme 为唯一真相源，启动前已写入 themeSource，
 * 因此首帧同步读 matchMedia 即可无白闪挂载；跨窗同步同时监听 matchMedia 与 IPC 广播。
 */
export const themeMode = ref<ThemeMode>('system')
export const isDark = ref(false)

let mediaQuery: MediaQueryList | null = null
let hydrated = false
let installed = false
let subscribed = false
let pending: Promise<void> | null = null
let writeSeq = 0

function systemPrefersDark(): boolean {
  return mediaQuery ? mediaQuery.matches : false
}

function syncTheme(suppressTransitions: boolean): void {
  const nextDark = hydrated
    ? resolveIsDark(themeMode.value, systemPrefersDark())
    : systemPrefersDark()
  isDark.value = nextDark
  if (typeof document !== 'undefined')
    applyDarkTheme(document.documentElement, nextDark, { suppressTransitions })
}

function subscribeCrossWindow(): void {
  if (subscribed)
    return
  const api = typeof window !== 'undefined' ? window.mainAPI : undefined
  if (!api?.themeModeChanged)
    return
  subscribed = true
  api.themeModeChanged((mode) => {
    if (!isThemeMode(mode))
      return
    writeSeq += 1
    themeMode.value = mode
    hydrated = true
    syncTheme(true)
  })
}

/** 入口首帧同步安装：主窗口与独立播放窗共用（早于 app.mount） */
export function installThemeSignal(): void {
  if (installed || typeof window === 'undefined')
    return
  installed = true
  mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
  isDark.value = mediaQuery.matches
  applyDarkTheme(document.documentElement, mediaQuery.matches)
  mediaQuery.addEventListener('change', () => syncTheme(true))
  subscribeCrossWindow()
  void ensureThemeMode()
}

/** 读取持久化主题偏好；并发调用共用一次 IPC，失败后允许重试，且不覆盖在途写入/广播 */
export function ensureThemeMode(): Promise<void> {
  subscribeCrossWindow()
  if (hydrated)
    return Promise.resolve()
  if (!pending) {
    const seq = writeSeq
    const task = window.mainAPI.getConfig('themeMode')
      .then((value) => {
        if (hydrated || writeSeq !== seq)
          return
        if (isThemeMode(value)) {
          themeMode.value = value
          hydrated = true
          syncTheme(false)
        }
      })
      .catch((error) => {
        if (pending === task)
          pending = null
        debugLog('live', '外观主题偏好读取失败，按跟随系统处理', error)
      })
    pending = task
  }
  return pending
}

/** 写入偏好：乐观更新让界面即时跟手，写盘失败回滚（旧失败不覆盖更新一次写入） */
export async function setThemeMode(next: ThemeMode): Promise<boolean> {
  const previous = themeMode.value
  const wasHydrated = hydrated
  if (wasHydrated && previous === next)
    return true
  const seq = ++writeSeq
  themeMode.value = next
  hydrated = true
  syncTheme(true)
  try {
    await window.mainAPI.setConfig('themeMode', next)
    trackEvent('setting:change', { key: 'themeMode', value: next, result: 'ok' })
    return true
  }
  catch (error) {
    if (writeSeq === seq) {
      themeMode.value = previous
      hydrated = wasHydrated
      syncTheme(true)
    }
    trackEvent('setting:change', { key: 'themeMode', value: next, result: 'fail' })
    debugLog('live', `外观主题偏好写入失败：${next}`, error)
    return false
  }
}
