import type { ThemeMode } from './app-config'

/** 窗口原生背景色：与 app.scss 浅色 / 深色 `--el-bg-color-page` 同值，防首帧与缩放白闪 */
export const LIGHT_WINDOW_BG = '#f6f4fc'
export const DARK_WINDOW_BG = '#12111a'

/** 按用户主题偏好与系统偏好推导当前是否启用深色 */
export function resolveIsDark(mode: ThemeMode, systemDark: boolean): boolean {
  if (mode === 'dark')
    return true
  if (mode === 'light')
    return false
  return systemDark
}

/** 窗口原生底色（浅/深） */
export function resolveWindowBackgroundColor(isDark: boolean): string {
  return isDark ? DARK_WINDOW_BG : LIGHT_WINDOW_BG
}
