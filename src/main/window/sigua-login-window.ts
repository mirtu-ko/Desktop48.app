/**
 * 丝瓜账号 OAuth 登录窗。
 *
 * 官方 App 的丝瓜登录并不是账号密码 API，而是打开 `user.48.cn` 的 OAuth 页面；网页登录成功后
 * 通过 dsbridge 把一次性 code 交给原生端，原生端再调口袋 `app_login` 换 token。桌面端没有
 * dsbridge，因此在页面里注入 `window._dsbridge` 垫片，主进程轮询垫片记录的 bridge 调用，
 * 解析出 code 后关闭窗口，交给 pocket-auth-session 换 token。
 *
 * 安全边界：窗口不挂 preload、不开 Node、不允许离开 user.48.cn / h5.48.cn；
 * 丝瓜账号密码只留在官方页面内，主进程只接触 code。
 */
import type { BrowserWindow } from 'electron'
import { extractSiguaCode } from '@common/sigua-login'
import { BrowserWindow as ElectronBrowserWindow, screen, shell } from 'electron'
import { log } from '../logger'

/** 官方登录入口（APK `r9.龘颱鼕鼕竈癵`） */
const SIGUA_OAUTH_URL = 'https://user.48.cn/Oauth2/authorize?client_id=2020060301358&response_type=code'

/** 移动端浏览器 UA：网页按移动布局渲染，避免桌面布局把登录表单撑成两栏 */
const SIGUA_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'

/** 登录窗口最长存活时间：用户中途放弃时不能永远挂着一个 IPC 请求 */
const SIGUA_LOGIN_TIMEOUT_MS = 5 * 60_000

/** OAuth 页内容是固定宽度的移动端卡片，窗口宽度保持稳定；高度按页面内容自适应 */
const SIGUA_WINDOW_WIDTH = 480
const SIGUA_MIN_CONTENT_HEIGHT = 400
const SIGUA_INITIAL_CONTENT_HEIGHT = 480

/** 允许在登录窗内导航的站点；其余外链一律交给系统浏览器 */
const SIGUA_ALLOWED_HOSTS = new Set(['user.48.cn', 'h5.48.cn'])

/** 注入到页面主世界的 dsbridge 垫片：只记录登录回调，不执行页面传来的任何代码 */
const INSTALL_BRIDGE_JS = `(() => {
  window.__pocketSiguaBridgeCall = window.__pocketSiguaBridgeCall || null
  window._dsbridge = {
    call(method, argsJson) {
      if (method === 'snhSiguaLoginParams') {
        window.__pocketSiguaBridgeCall = { method: String(method), args: String(argsJson == null ? '{}' : argsJson) }
      }
      return JSON.stringify({ data: null })
    },
  }
})()`

/** 读取 bridge 记录 + 页面实际内容高度（移动端 CSS 把 .page/.container 设为 100% 高，不能量它们） */
const READ_PAGE_STATE_JS = `(() => {
  const page = document.querySelector('.page')
  const body = document.body
  const root = document.documentElement
  let height = 0
  if (page) {
    // 只量有实际高度的内容块：移动端 .login/.register 是绝对定位，.page 高度却是 inherit，
    // 直接量 .page 会得到当前视口高度，窗口就再也缩不回去。
    let bottom = 0
    for (const el of page.querySelectorAll('h1, .login:not(.hidden), .register:not(.hidden), footer')) {
      const rect = el.getBoundingClientRect()
      if (rect.height > 0)
        bottom = Math.max(bottom, rect.bottom + window.scrollY)
    }
    if (bottom > 0) {
      const paddingBottom = Number.parseFloat(getComputedStyle(page).paddingBottom) || 0
      height = Math.ceil(bottom + Math.max(24, paddingBottom))
    }
  }
  if (!height)
    height = Math.max(body ? body.scrollHeight : 0, root ? root.scrollHeight : 0)
  return { bridge: window.__pocketSiguaBridgeCall || null, height }
})()`

interface ActiveSiguaLogin {
  win: ElectronBrowserWindow
  promise: Promise<string>
}

let active: ActiveSiguaLogin | null = null

function isAllowedNavigation(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && SIGUA_ALLOWED_HOSTS.has(parsed.hostname)
  }
  catch {
    return false
  }
}

function isAbortedLoadError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null)
    return false
  const record = error as { code?: unknown, errno?: unknown }
  return record.code === 'ERR_ABORTED' || record.errno === -3
}

/** 主进程轮询页面里的 bridge 记录；页面脚本自己也可能写同名变量，类型不对就忽略 */
function readBridgeCall(value: unknown): { method: string, args: string } | null {
  if (typeof value !== 'object' || value === null)
    return null
  const record = value as Record<string, unknown>
  if (typeof record.method !== 'string' || typeof record.args !== 'string')
    return null
  return { method: record.method, args: record.args }
}

function readPageState(value: unknown): { call: { method: string, args: string } | null, height: number } {
  if (typeof value !== 'object' || value === null)
    return { call: null, height: 0 }
  const record = value as Record<string, unknown>
  return {
    call: readBridgeCall(record.bridge),
    height: typeof record.height === 'number' && Number.isFinite(record.height) ? record.height : 0,
  }
}

/**
 * 打开丝瓜 OAuth 登录窗并等待 code。
 *
 * 同一时间只允许一个登录窗：重复调用会聚焦已有窗口并复用同一个 Promise，
 * 避免用户连点按钮开出多个窗口、或多个 IPC 请求争抢同一登录态。
 */
export function openSiguaLoginWindow(parent: BrowserWindow | null): Promise<string> {
  const validParent = parent && !parent.isDestroyed() ? parent : null
  if (active && !active.win.isDestroyed()) {
    if (active.win.isMinimized())
      active.win.restore()
    active.win.show()
    active.win.focus()
    return active.promise
  }

  const win = new ElectronBrowserWindow({
    width: SIGUA_WINDOW_WIDTH,
    height: SIGUA_INITIAL_CONTENT_HEIGHT,
    minWidth: 380,
    minHeight: SIGUA_MIN_CONTENT_HEIGHT,
    // 不用 modal：macOS 会把 modal 子窗渲染成没有关闭按钮的 sheet，用户无法退出
    parent: validParent ?? undefined,
    modal: false,
    closable: true,
    resizable: false,
    maximizable: false,
    useContentSize: true,
    show: false,
    autoHideMenuBar: true,
    title: '丝瓜账号登录',
    backgroundColor: '#ffffff',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // 独立内存 session：不把丝瓜网页 cookie 混进主窗口，也不落盘
      partition: 'pocket-sigua-login',
    },
  })
  win.webContents.setUserAgent(SIGUA_USER_AGENT)
  const siguaSession = win.webContents.session

  const promise = new Promise<string>((resolve, reject) => {
    let settled = false
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let lastContentHeight = 0

    const cleanup = (): void => {
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      void siguaSession.clearStorageData().catch(() => {})
    }

    const finish = (action: () => void): void => {
      if (settled)
        return
      settled = true
      cleanup()
      if (active?.win === win)
        active = null
      action()
      if (!win.isDestroyed())
        win.close()
    }

    const fail = (message: string): void => {
      log('[sigua-login] 失败:', message)
      finish(() => reject(new Error(message)))
    }

    const succeed = (code: string): void => {
      log('[sigua-login] 已取得 OAuth code，关闭登录窗')
      finish(() => resolve(code))
    }

    const installBridge = (): void => {
      if (win.isDestroyed() || settled)
        return
      void win.webContents.executeJavaScript(INSTALL_BRIDGE_JS).catch((error: unknown) => {
        // 页面跳转中途执行失败是常态；下一次 dom-ready / did-finish-load 会重装
        log('[sigua-login] 注入 dsbridge 垫片失败:', error)
      })
    }

    const syncContentHeight = (rawHeight: number): void => {
      if (settled || win.isDestroyed() || rawHeight < SIGUA_MIN_CONTENT_HEIGHT)
        return
      const display = screen.getDisplayMatching(win.getBounds())
      const maxHeight = Math.max(SIGUA_MIN_CONTENT_HEIGHT, display.workAreaSize.height - 80)
      const nextHeight = Math.min(Math.round(rawHeight), maxHeight)
      if (Math.abs(nextHeight - lastContentHeight) < 4)
        return
      lastContentHeight = nextHeight
      const [width] = win.getContentSize()
      win.setContentSize(width, nextHeight)
    }

    const guardNavigation = (event: { preventDefault: () => void }, url: string): void => {
      if (isAllowedNavigation(url))
        return
      event.preventDefault()
      if (/^https?:/.test(url))
        void shell.openExternal(url)
    }

    win.webContents.on('dom-ready', installBridge)
    win.webContents.on('did-finish-load', installBridge)
    win.webContents.on('will-navigate', guardNavigation)
    win.webContents.on('will-redirect', guardNavigation)
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url))
        void shell.openExternal(url)
      return { action: 'deny' }
    })

    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      // -3 = ERR_ABORTED（用户中途导航/关闭），不是加载失败
      if (isMainFrame && errorCode !== -3)
        fail(`丝瓜登录页加载失败：${errorDescription || '请检查网络连接'}`)
    })

    win.on('closed', () => {
      if (settled)
        return
      settled = true
      cleanup()
      if (active?.win === win)
        active = null
      reject(new Error('已取消丝瓜账号登录'))
    })

    win.once('ready-to-show', () => {
      if (win.isDestroyed())
        return
      win.show()
      win.focus()
    })

    const schedulePoll = (): void => {
      if (settled || win.isDestroyed())
        return
      pollTimer = setTimeout(() => {
        pollTimer = null
        if (settled || win.isDestroyed())
          return
        void win.webContents.executeJavaScript(READ_PAGE_STATE_JS)
          .then((value: unknown) => {
            const state = readPageState(value)
            syncContentHeight(state.height)
            if (!state.call)
              return
            const code = extractSiguaCode(state.call.method, state.call.args)
            if (code)
              succeed(code)
          })
          .catch(() => {
            // 页面尚未就绪或正在跳转：下一轮再试
          })
          .finally(schedulePoll)
      }, 400)
    }
    schedulePoll()

    timeoutTimer = setTimeout(() => {
      fail('丝瓜登录超时，请重试')
    }, SIGUA_LOGIN_TIMEOUT_MS)

    void siguaSession.clearStorageData()
      .catch(() => {})
      .then(() => {
        if (settled || win.isDestroyed())
          return
        return win.loadURL(SIGUA_OAUTH_URL)
      })
      .catch((error: unknown) => {
        if (settled || win.isDestroyed() || isAbortedLoadError(error))
          return
        log('[sigua-login] 打开 OAuth 页失败:', error)
        fail('无法打开丝瓜登录页，请检查网络后重试')
      })
  })

  active = { win, promise }
  return promise
}
