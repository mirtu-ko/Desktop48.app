import type { ThemeMode } from '@common/app-config'
import { resolveWindowBackgroundColor } from '@common/theme'
import { nativeTheme } from 'electron'

export interface NativeThemeLike {
  themeSource: ThemeMode
  readonly shouldUseDarkColors: boolean
  on: (event: 'updated', listener: () => void) => unknown
  off?: (event: 'updated', listener: () => void) => unknown
  removeListener?: (event: 'updated', listener: () => void) => unknown
}

export interface BackgroundWindowLike {
  isDestroyed: () => boolean
  setBackgroundColor: (color: string) => void
}

/** 同步设置 Electron nativeTheme.themeSource；纯 Node 测试环境 nativeTheme 可能为空，静默跳过 */
export function applyNativeThemeMode(
  mode: ThemeMode,
  theme: NativeThemeLike | undefined = nativeTheme,
): void {
  if (theme && theme.themeSource !== mode)
    theme.themeSource = mode
}

/** 读取当前原生深色状态；纯 Node 环境回退到显式 mode 判断 */
export function isNativeDark(
  fallbackMode: ThemeMode = 'light',
  theme: NativeThemeLike | undefined = nativeTheme,
): boolean {
  return theme ? Boolean(theme.shouldUseDarkColors) : fallbackMode === 'dark'
}

/** 计算当前应下发给 BrowserWindow 的底色 */
export function currentWindowBackgroundColor(
  fallbackMode: ThemeMode = 'light',
  theme: NativeThemeLike | undefined = nativeTheme,
): string {
  return resolveWindowBackgroundColor(isNativeDark(fallbackMode, theme))
}

/** 监听系统/应用主题变更，同步更新主窗口原生底色，防止缩放时闪现旧色 */
export function watchNativeThemeWindowBackground(
  getWindow: () => BackgroundWindowLike | null,
  theme: NativeThemeLike | undefined = nativeTheme,
): () => void {
  if (!theme)
    return () => {}
  const sync = () => {
    const win = getWindow()
    if (!win || win.isDestroyed())
      return
    win.setBackgroundColor(resolveWindowBackgroundColor(Boolean(theme.shouldUseDarkColors)))
  }
  theme.on('updated', sync)
  return () => {
    if (typeof theme.off === 'function')
      theme.off('updated', sync)
    else if (typeof theme.removeListener === 'function')
      theme.removeListener('updated', sync)
  }
}
