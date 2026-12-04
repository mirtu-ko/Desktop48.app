/**
 * 置顶能力判定：Linux 桌面的置顶由系统窗口菜单（如 GNOME/KDE 右键 Always on Top）承担，
 * 应用内不提供（Wayland 不支持、Crostini Ash 忽略、各合成器行为不一致）；Windows / macOS 保留。
 */
export function computeTopmostSupported(platform: string): boolean {
  return platform !== 'linux'
}

export function isTopmostSupported(): boolean {
  return computeTopmostSupported(process.platform)
}
