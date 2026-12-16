/**
 * B 站登录窗口：在独立的内存 session 中打开 live.bilibili.com，用户扫码/账号登录后
 * 由主进程直接读取该 session 的 Cookie（SESSDATA 是 HttpOnly，页面 JS 读不到），
 * 归一化后交给 cookie-store 保存。Cookie 不回传渲染层、不写日志。
 */
import type { BrowserWindow as BrowserWindowType } from 'electron'
import type { BilibiliCookieStatus } from './cookie-store'
import { BrowserWindow, session } from 'electron'
import { debug, error } from '../logger'
import { saveBilibiliCookie } from './cookie-store'
import { clearBilibiliLiveCache } from './live-playurl'

const LOGIN_PAGE_URL = 'https://passport.bilibili.com/login'
const COOKIE_LOOKUP_URL = 'https://live.bilibili.com/'
const COOKIE_POLL_INTERVAL_MS = 800
/** 内存 session：不落盘到 Electron 的 Cookies 库，应用退出即销毁；每次打开登录窗前清空，避免旧 Cookie 自动关窗 */
const LOGIN_PARTITION = 'bilibili-cookie-login'

let loginWindow: BrowserWindowType | null = null
let loginOpening: Promise<BilibiliCookieStatus | null> | null = null
let pollTimer: NodeJS.Timeout | null = null

function isBilibiliHost(hostname: string): boolean {
  return hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com')
}

function isAllowedLoginUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && isBilibiliHost(parsed.hostname)
  }
  catch {
    return false
  }
}

function attachLoginNavigationGuards(contents: Electron.WebContents): void {
  // 仅允许 B 站域名的弹窗（登录/验证码可能走 passport）；其他链接系统浏览器打开，避免在登录窗里浏览任意站点
  contents.setWindowOpenHandler(({ url }) => {
    return isAllowedLoginUrl(url) ? { action: 'allow' } : { action: 'deny' }
  })
  contents.on('will-navigate', (event, url) => {
    if (!isAllowedLoginUrl(url))
      event.preventDefault()
  })
}

function guardChildWindow(child: BrowserWindowType): void {
  child.setMenuBarVisibility(false)
  attachLoginNavigationGuards(child.webContents)
  child.webContents.on('did-create-window', (grandchild) => {
    guardChildWindow(grandchild)
    child.once('closed', () => {
      if (!grandchild.isDestroyed())
        grandchild.close()
    })
  })
}

async function readLoginCookie(cookieSession: Electron.Session): Promise<string> {
  const cookies = await cookieSession.cookies.get({ url: COOKIE_LOOKUP_URL })
  const hasSessdata = cookies.some(cookie => cookie.name === 'SESSDATA' && cookie.value)
  if (!hasSessdata)
    return ''
  return cookies
    .filter(cookie => cookie.name && cookie.value)
    .map(cookie => `${cookie.name}=${cookie.value}`)
    .join('; ')
}

/**
 * 打开 B 站登录窗口并等待登录完成（扫码/账号密码均可）。
 * 成功即保存 Cookie 并关闭窗口；用户直接关窗口则返回当前状态（未登录时 configured=false）。
 */
export function openBilibiliCookieLogin(): Promise<BilibiliCookieStatus | null> {
  if (loginWindow) {
    if (loginWindow.isMinimized())
      loginWindow.restore()
    loginWindow.focus()
    return Promise.resolve(null)
  }
  if (loginOpening)
    return loginOpening

  const cookieSession = session.fromPartition(LOGIN_PARTITION)
  loginOpening = cookieSession.clearStorageData()
    .catch((err) => {
      // 清理失败不阻断登录：仍会打开窗口，但旧 Cookie 可能导致自动关窗，记录供排查
      error('[bilibili-cookie] 清理登录会话失败:', err)
    })
    .then(() => new Promise<BilibiliCookieStatus | null>((resolve) => {
      let settled = false
      const finish = (status: BilibiliCookieStatus | null) => {
        if (settled)
          return
        settled = true
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        const win = loginWindow
        loginWindow = null
        // close 事件里 finish 已被 settled 拦住，这里只负责真正销毁窗口
        if (win && !win.isDestroyed())
          win.close()
        resolve(status)
      }

      const win = new BrowserWindow({
        width: 1024,
        height: 760,
        minWidth: 760,
        minHeight: 560,
        title: '登录 B 站',
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
          session: cookieSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      })
      loginWindow = win

      win.once('ready-to-show', () => win.show())
      attachLoginNavigationGuards(win.webContents)

      // 登录/验证码弹窗跟随主登录窗一起关闭，并同样限制导航域名
      win.webContents.on('did-create-window', (child) => {
        guardChildWindow(child)
        win.once('closed', () => {
          if (!child.isDestroyed())
            child.close()
        })
      })

      win.on('closed', () => {
        finish(null)
      })

      pollTimer = setInterval(async () => {
        if (settled || win.isDestroyed())
          return
        try {
          const cookie = await readLoginCookie(cookieSession)
          if (!cookie)
            return
          const status = await saveBilibiliCookie(cookie)
          clearBilibiliLiveCache()
          debug('[bilibili-cookie] 登录窗口已获取 Cookie 并保存')
          finish(status)
        }
        catch (err) {
          // Cookie 暂时不完整/格式校验失败时保持窗口打开，等待用户完成登录
          debug('[bilibili-cookie] 等待登录完成:', err instanceof Error ? err.message : err)
        }
      }, COOKIE_POLL_INTERVAL_MS)
      pollTimer.unref?.()

      void win.loadURL(LOGIN_PAGE_URL).catch((err) => {
        error('[bilibili-cookie] 打开 B 站登录页失败:', err)
        finish(null)
      })
    }))
    .finally(() => {
      loginOpening = null
    })
  return loginOpening
}
