/**
 * 网页分享（SHARE_WEB）应用内窗口。
 *
 * 官方 H5（h5.48.cn）在 App 里依赖 dsbridge 的 `snhAppInfo` / `snhUserInfo` 取设备信息与登录 token；
 * 直接丢系统浏览器（Chrome）没有 bridge，会拿空 token 请求接口并显示「token解密失败」。
 * 这里用独立 BrowserWindow + 仅受信任域生效的 preload，把主进程当前账号的 snhAppInfo/snhUserInfo
 * 注入页面主世界，页面即可按官方 App 同款链路正常加载；其他外链仍交系统浏览器。
 *
 * 安全边界：token 只通过受信任 sender 的同步 IPC 交给 preload，仅对 shareWindow 且当前文档为
 * h5.48.cn 的页面返回；窗口禁止离开受信任域名（外部链接转系统浏览器）。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { SITE_USER_AGENT } from '@common/android-device'
import { buildPocketShareBridgePayload, isHttpWebUrl, isPocketShareWebUrl } from '@common/share-web'
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { log } from '../logger'
import { POCKET_CLIENT, pocketDeviceId } from '../pocket48/client-profile'
import { getAuthState, getToken } from '../pocket48/pocket-auth'

const SHARE_BRIDGE_PAYLOAD_CHANNEL = 'pocketShareWebBridgePayload'
const SHARE_BRIDGE_NAV_CHANNEL = 'pocketShareWebBridgeNavigate'
const SHARE_PRELOAD_FILE = 'pocket-share-web-preload.cjs'
const SHARE_WINDOW_TITLE = '网页分享'

/**
 * 注入页面主世界的 dsbridge 垫片（CJS preload）：
 * 页面通过 `window._dsbridge.call(method, argsJson)` 同步取数，返回 `{"data": ...}` 字符串。
 * `snhAppInfo` / `snhUserInfo` 的值本身也必须是 JSON 字符串（官方 H5 会再 JSON.parse 一次）。
 */
const SHARE_PRELOAD_SOURCE = `'use strict'
const { contextBridge, ipcRenderer } = require('electron')

const payload = ipcRenderer.sendSync('${SHARE_BRIDGE_PAYLOAD_CHANNEL}') || {}
const appInfoJson = JSON.stringify(payload.appInfo || {})
const userInfoJson = JSON.stringify(payload.userInfo || { token: '', userInfo: {} })
// 官方 common_v1.js 的 isFromMobile() 判断 'ontouchstart' in window；桌面 Electron 没有触摸事件，
// 补一个同名属性让它把当前窗口识别为移动端 App WebView（UA 仍是正常 Android UA）
contextBridge.exposeInMainWorld('ontouchstart', null)

const wrap = data => JSON.stringify({ data })
const unwrap = (raw) => {
  try {
    const parsed = JSON.parse(String(raw == null ? '{}' : raw))
    return parsed && typeof parsed === 'object' ? parsed.data : undefined
  } catch (error) {
    return undefined
  }
}

contextBridge.exposeInMainWorld('_dsbridge', {
  call(method, argsJson) {
    const name = String(method || '')
    if (name === 'snhAppInfo')
      return wrap(appInfoJson)
    if (name === 'snhUserInfo')
      return wrap(userInfoJson)
    if (name === '_dsb.hasNativeMethod')
      return wrap(false)
    if (name === 'snhOpenWebUrl' || name === 'snhOpenRouterPage') {
      const target = unwrap(argsJson)
      if (typeof target === 'string' && target)
        ipcRenderer.send('${SHARE_BRIDGE_NAV_CHANNEL}', target)
      return wrap(true)
    }
    if (name === 'snhGoBack') {
      ipcRenderer.send('${SHARE_BRIDGE_NAV_CHANNEL}', 'back')
      return wrap(true)
    }
    return wrap(null)
  },
})
`

let shareWindow: BrowserWindow | null = null
let bridgeInstalled = false
/** 允许请求桥接载荷的 webContents id：只有 shareWindow 自己，防止其他页面窃取 token */
const trustedSenderIds = new Set<number>()

function closeShareWindow(): void {
  if (shareWindow && !shareWindow.isDestroyed())
    shareWindow.close()
}

function ensureShareWebBridgeInstalled(): void {
  if (bridgeInstalled)
    return
  bridgeInstalled = true
  ipcMain.on(SHARE_BRIDGE_PAYLOAD_CHANNEL, (event) => {
    const senderId = event.sender.id
    const win = BrowserWindow.fromWebContents(event.sender)
    const frameUrl = event.senderFrame?.url || ''
    if (!trustedSenderIds.has(senderId) || !win || win !== shareWindow
      || event.senderFrame !== win.webContents.mainFrame
      || !frameUrl || !isPocketShareWebUrl(frameUrl)) {
      event.returnValue = null
      return
    }
    const auth = getAuthState()
    event.returnValue = buildPocketShareBridgePayload(
      { userId: auth.userId, nickname: auth.nickname, avatar: auth.avatar },
      getToken(),
      POCKET_CLIENT.appInfo(pocketDeviceId()),
    )
  })
  ipcMain.on(SHARE_BRIDGE_NAV_CHANNEL, (event, action: unknown) => {
    if (!trustedSenderIds.has(event.sender.id) || !shareWindow
      || shareWindow.webContents !== event.sender
      || event.senderFrame !== shareWindow.webContents.mainFrame) {
      return
    }
    if (action === 'back') {
      const history = event.sender.navigationHistory
      if (history.canGoBack())
        history.goBack()
      return
    }
    if (typeof action !== 'string' || !action)
      return
    try {
      const target = new URL(action, event.sender.getURL() || 'https://h5.48.cn/').toString()
      if (isPocketShareWebUrl(target)) {
        void event.sender.loadURL(target)
      }
      else if (isHttpWebUrl(target)) {
        void shell.openExternal(target)
      }
    }
    catch {
      // 非 URL 动作（原生路由名等）忽略，不离开受信任页面
    }
  })
}

/** 把 preload 垫片写到 userData（内容变更时覆盖），返回绝对路径供 BrowserWindow.webPreferences.preload */
function ensureShareWebPreload(): string {
  const file = path.join(app.getPath('userData'), SHARE_PRELOAD_FILE)
  try {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== SHARE_PRELOAD_SOURCE)
      writeFileSync(file, SHARE_PRELOAD_SOURCE, 'utf8')
  }
  catch (error) {
    log('[share-web] 写入 preload 失败:', error)
  }
  return file
}

/**
 * 打开网页分享：h5.48.cn 走应用内带 bridge 的窗口；其他 http(s) 外链仍交系统浏览器。
 */
export function openShareWebWindow(rawUrl: string, parent: BrowserWindow | null): void {
  const url = String(rawUrl || '').trim()
  if (!isPocketShareWebUrl(url)) {
    if (isHttpWebUrl(url))
      void shell.openExternal(url)
    return
  }

  ensureShareWebBridgeInstalled()

  if (shareWindow && !shareWindow.isDestroyed()) {
    void shareWindow.loadURL(url)
    if (shareWindow.isMinimized())
      shareWindow.restore()
    shareWindow.show()
    shareWindow.focus()
    return
  }

  const validParent = parent && !parent.isDestroyed() ? parent : null
  const win = new BrowserWindow({
    width: 430,
    height: 860,
    minWidth: 360,
    minHeight: 520,
    parent: validParent ?? undefined,
    modal: false,
    show: false,
    autoHideMenuBar: true,
    title: SHARE_WINDOW_TITLE,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: ensureShareWebPreload(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // 独立内存 session：不带主窗口 cookie，也不把 H5 状态混进主窗口
      partition: 'pocket-share-web',
    },
  })
  shareWindow = win
  const senderId = win.webContents.id
  trustedSenderIds.add(senderId)
  win.webContents.setUserAgent(SITE_USER_AGENT)

  win.once('ready-to-show', () => {
    if (win.isDestroyed())
      return
    win.show()
    win.focus()
  })
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isPocketShareWebUrl(target))
      void win.loadURL(target)
    else if (isHttpWebUrl(target))
      void shell.openExternal(target)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, target) => {
    if (target === 'about:blank' || isPocketShareWebUrl(target))
      return
    event.preventDefault()
    if (isHttpWebUrl(target))
      void shell.openExternal(target)
  })
  win.on('closed', () => {
    trustedSenderIds.delete(senderId)
    if (shareWindow === win)
      shareWindow = null
  })
  void win.loadURL(url)
}

/** 退出前关闭共享窗，避免残留 WebContents 阻断退出 */
export function closeAllShareWebWindows(): void {
  closeShareWindow()
}
