export interface ThemeRoot {
  classList: {
    contains: (token: string) => boolean
    toggle: (token: string, force?: boolean) => boolean
  }
  dataset: { themeSwitching?: string }
  style?: { colorScheme?: string }
}

export interface ApplyDarkThemeOptions {
  /** 交互切换时临时抑制全页 transition，避免大列表 DOM 过渡不同步闪烁 */
  suppressTransitions?: boolean
  flush?: () => void
  scheduleDone?: (cb: () => void) => void
}

function defaultFlush(): void {
  if (typeof document !== 'undefined')
    void document.documentElement.offsetHeight
}

function defaultScheduleDone(cb: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(cb)
    })
  }
  else {
    cb()
  }
}

let switchToken = 0

/** 唯一写入口：同步 html.dark 与 colorScheme，同值不重复触碰 DOM */
export function applyDarkTheme(
  root: ThemeRoot,
  dark: boolean,
  options: ApplyDarkThemeOptions = {},
): boolean {
  if (root.style)
    root.style.colorScheme = dark ? 'dark' : 'light'
  if (root.classList.contains('dark') === dark)
    return false

  if (options.suppressTransitions) {
    const token = String(++switchToken)
    root.dataset.themeSwitching = token
    root.classList.toggle('dark', dark)
    ;(options.flush ?? defaultFlush)()
    const done = () => {
      if (root.dataset.themeSwitching === token)
        delete root.dataset.themeSwitching
    }
    ;(options.scheduleDone ?? defaultScheduleDone)(done)
  }
  else {
    root.classList.toggle('dark', dark)
  }
  return true
}
