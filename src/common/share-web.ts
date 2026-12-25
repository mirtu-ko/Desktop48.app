/**
 * 口袋 H5 网页分享（SHARE_WEB）的打开规则与 dsbridge 载荷。
 *
 * 官方 H5 页面（h5.48.cn）在 App 内通过 dsbridge 的 `snhAppInfo` / `snhUserInfo` 取 token 与设备信息，
 * 直接丢系统浏览器会没有 token（服务端报「token解密失败」）。只有受信任的口袋 H5 域名才注入桥接，
 * 其余外链仍交给系统浏览器。
 */

/** 允许在应用内分享窗里注入口袋桥接的 H5 域名（https） */
const POCKET_SHARE_WEB_HOSTS = new Set(['h5.48.cn'])

/** 是否受信任的口袋网页分享地址（仅 https + 白名单域名） */
export function isPocketShareWebUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim())
    return false
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && POCKET_SHARE_WEB_HOSTS.has(url.hostname)
  }
  catch {
    return false
  }
}

/** 是否 http(s) 外链：非受信任分享域名交给系统浏览器前只放行这两种协议 */
export function isHttpWebUrl(raw: string): boolean {
  return /^https?:\/\//i.test(String(raw || '').trim())
}

export interface PocketShareBridgeProfile {
  userId: string
  nickname: string
  avatar: string
}

/**
 * 生成写入 userData 的 CJS preload 源码：
 * 1. 注入官方 H5 需要的 dsbridge 垫片（snhAppInfo / snhUserInfo / 导航）；
 * 2. 给移动端手势页补桌面鼠标输入：滚轮/按住拖动优先滚动原生可滚动容器，
 *    没有可滚动容器时合成 touch 事件（官方 H5 常用 overflow:hidden + touch 手势翻页/滚动）。
 */
export function buildShareWebPreloadSource(payloadChannel: string, navChannel: string): string {
  return `'use strict'
const { contextBridge, ipcRenderer } = require('electron')

const payload = ipcRenderer.sendSync('${payloadChannel}') || {}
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
        ipcRenderer.send('${navChannel}', target)
      return wrap(true)
    }
    if (name === 'snhGoBack') {
      ipcRenderer.send('${navChannel}', 'back')
      return wrap(true)
    }
    return wrap(null)
  },
});

// ===== 桌面鼠标输入兼容（滚轮 / 按住拖动）=====
// H5 页面按移动端 App 编写，常见 overflow:hidden + touch-action:none + 只监听 touchstart/touchend。
// 桌面窗口没有 touch 事件，这里把滚轮与鼠标拖动映射为滚动或合成 touch 事件。
(function installMouseInputCompat() {
  if (typeof window === 'undefined' || typeof document === 'undefined')
    return

  var TOUCH_ID = 1
  var DRAG_THRESHOLD = 6
  var SWIPE_DISTANCE = 96
  var WHEEL_TRIGGER = 40
  var WHEEL_COOLDOWN_MS = 520
  var SKIP_DRAG_SELECTOR = 'button,a,input,textarea,select,option,label,[contenteditable="true"],video,audio'
  var SCROLLABLE_OVERFLOW = { auto: true, scroll: true, overlay: true }

  function elementOf(target) {
    return target && target.nodeType === 1 ? target : (document.body || document.documentElement)
  }

  function scrollCandidate(node, dx, dy) {
    if (!node || node.nodeType !== 1)
      return null
    var style = window.getComputedStyle(node)
    var root = node === document.scrollingElement || node === document.documentElement || node === document.body
    var allowY = SCROLLABLE_OVERFLOW[style.overflowY] === true || (root && style.overflowY === 'visible')
    var allowX = SCROLLABLE_OVERFLOW[style.overflowX] === true || (root && style.overflowX === 'visible')
    if (root) {
      var htmlStyle = window.getComputedStyle(document.documentElement)
      var bodyStyle = document.body ? window.getComputedStyle(document.body) : htmlStyle
      if (htmlStyle.overflowY === 'hidden' || bodyStyle.overflowY === 'hidden')
        allowY = false
      if (htmlStyle.overflowX === 'hidden' || bodyStyle.overflowX === 'hidden')
        allowX = false
    }
    if (dy && allowY && node.scrollHeight > node.clientHeight + 1) {
      if ((dy < 0 && node.scrollTop > 0) || (dy > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1))
        return { axis: 'y', element: node }
    }
    if (dx && allowX && node.scrollWidth > node.clientWidth + 1) {
      if ((dx < 0 && node.scrollLeft > 0) || (dx > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1))
        return { axis: 'x', element: node }
    }
    return null
  }

  function findScrollable(target, dx, dy) {
    var node = elementOf(target)
    while (node && node !== document.body && node !== document.documentElement) {
      var found = scrollCandidate(node, dx, dy)
      if (found)
        return found
      node = node.parentElement
    }
    var root = document.scrollingElement || document.documentElement
    var rootFound = scrollCandidate(root, dx, dy)
    if (rootFound)
      return rootFound
    if (document.body && document.body !== root)
      return scrollCandidate(document.body, dx, dy)
    return null
  }

  function dispatchTouch(type, target, x, y, active) {
    var node = elementOf(target)
    var touchInit = {
      identifier: TOUCH_ID,
      target: node,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      pageX: x + (window.scrollX || 0),
      pageY: y + (window.scrollY || 0),
    }
    var touch
    try {
      touch = typeof Touch === 'function' ? new Touch(touchInit) : touchInit
    } catch (error) {
      touch = touchInit
    }
    var init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      touches: active ? [touch] : [],
      targetTouches: active ? [touch] : [],
      changedTouches: [touch],
    }
    var event
    try {
      event = typeof TouchEvent === 'function'
        ? new TouchEvent(type, init)
        : new Event(type, { bubbles: true, cancelable: true, composed: true })
    } catch (error) {
      event = new Event(type, { bubbles: true, cancelable: true, composed: true })
    }
    if (typeof TouchEvent !== 'function') {
      try {
        Object.defineProperties(event, {
          touches: { value: init.touches },
          targetTouches: { value: init.targetTouches },
          changedTouches: { value: init.changedTouches },
        })
      } catch (error) {
        // 构造受限时忽略，页面仍可收到事件类型
      }
    }
    return node.dispatchEvent(event)
  }

  function clearSelection() {
    try {
      var selection = window.getSelection()
      if (selection && selection.removeAllRanges)
        selection.removeAllRanges()
    } catch (error) {
      // 忽略
    }
  }

  // ---- 滚轮：可原生滚动则放行，否则合成一次 touch 滑动 ----
  var wheelDX = 0
  var wheelDY = 0
  var wheelCooldownUntil = 0
  var wheelResetTimer = 0

  function resetWheelAccum() {
    wheelDX = 0
    wheelDY = 0
    if (wheelResetTimer) {
      clearTimeout(wheelResetTimer)
      wheelResetTimer = 0
    }
  }

  function onWheel(event) {
    if (event.ctrlKey || event.metaKey)
      return
    var scale = event.deltaMode === 1 ? 16 : (event.deltaMode === 2 ? window.innerHeight : 1)
    var dx = (event.deltaX || 0) * scale
    var dy = (event.deltaY || 0) * scale
    if (!dx && !dy)
      return
    if (findScrollable(event.target, dx, dy))
      return
    event.preventDefault()
    var now = Date.now()
    if (now < wheelCooldownUntil)
      return
    wheelDX += dx
    wheelDY += dy
    if (wheelResetTimer)
      clearTimeout(wheelResetTimer)
    wheelResetTimer = setTimeout(resetWheelAccum, 140)
    if (Math.abs(wheelDX) < WHEEL_TRIGGER && Math.abs(wheelDY) < WHEEL_TRIGGER)
      return
    var vertical = Math.abs(wheelDY) >= Math.abs(wheelDX)
    var delta = vertical ? wheelDY : wheelDX
    var distance = Math.min(220, Math.max(SWIPE_DISTANCE, Math.abs(delta) * 0.8)) * (delta >= 0 ? 1 : -1)
    var target = elementOf(event.target)
    var startX = event.clientX
    var startY = event.clientY
    var endX = vertical ? startX : startX - distance
    var endY = vertical ? startY - distance : startY
    dispatchTouch('touchstart', target, startX, startY, true)
    dispatchTouch('touchmove', target, startX + (endX - startX) * 0.5, startY + (endY - startY) * 0.5, true)
    dispatchTouch('touchend', target, endX, endY, false)
    resetWheelAccum()
    wheelCooldownUntil = now + WHEEL_COOLDOWN_MS
    clearSelection()
  }

  // ---- 按住拖动：优先拖动原生滚动容器，否则合成 touchstart/move/end ----
  var drag = null
  var suppressClickUntil = 0

  function onMouseDown(event) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey)
      return
    var target = elementOf(event.target)
    if (target.closest && target.closest(SKIP_DRAG_SELECTOR))
      return
    drag = {
      target: target,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      mode: null,
      scroll: null,
      startScrollTop: 0,
      startScrollLeft: 0,
    }
  }

  function beginDragMode(event, dx, dy) {
    var scroll = findScrollable(drag.target, -dx, -dy)
    if (scroll) {
      drag.mode = 'scroll'
      drag.scroll = scroll
      drag.startScrollTop = scroll.element.scrollTop
      drag.startScrollLeft = scroll.element.scrollLeft
    } else {
      drag.mode = 'touch'
      dispatchTouch('touchstart', drag.target, drag.startX, drag.startY, true)
    }
    clearSelection()
    if (event.cancelable)
      event.preventDefault()
  }

  function onMouseMove(event) {
    if (!drag)
      return
    var x = event.clientX
    var y = event.clientY
    if (!drag.mode) {
      var dx = x - drag.startX
      var dy = y - drag.startY
      if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD)
        return
      beginDragMode(event, dx, dy)
    }
    drag.lastX = x
    drag.lastY = y
    if (drag.mode === 'scroll') {
      var scroll = drag.scroll
      if (scroll.axis === 'y')
        scroll.element.scrollTop = drag.startScrollTop - (y - drag.startY)
      else
        scroll.element.scrollLeft = drag.startScrollLeft - (x - drag.startX)
    } else if (drag.mode === 'touch') {
      dispatchTouch('touchmove', drag.target, x, y, true)
    }
    if (event.cancelable)
      event.preventDefault()
  }

  function finishDrag(event, cancel) {
    if (!drag)
      return
    var current = drag
    drag = null
    if (!current.mode)
      return
    if (current.mode === 'touch') {
      var x = event && typeof event.clientX === 'number' ? event.clientX : current.lastX
      var y = event && typeof event.clientY === 'number' ? event.clientY : current.lastY
      if (cancel) {
        dispatchTouch('touchcancel', current.target, x, y, false)
      } else {
        dispatchTouch('touchmove', current.target, x, y, true)
        dispatchTouch('touchend', current.target, x, y, false)
      }
      suppressClickUntil = Date.now() + 260
    }
    if (event && event.cancelable)
      event.preventDefault()
  }

  window.addEventListener('wheel', onWheel, { capture: true, passive: false })
  window.addEventListener('mousedown', onMouseDown, true)
  window.addEventListener('mousemove', onMouseMove, true)
  window.addEventListener('mouseup', function (event) { finishDrag(event, false) }, true)
  window.addEventListener('click', function (event) {
    if (Date.now() < suppressClickUntil) {
      suppressClickUntil = 0
      event.preventDefault()
      event.stopPropagation()
    }
  }, true)
  window.addEventListener('blur', function () { finishDrag(null, true) })
  window.addEventListener('dragstart', function (event) { event.preventDefault() }, true)
})()
`
}

export interface PocketShareBridgePayload {
  /** 供 H5 `snhAppInfo` 使用的客户端身份（与主进程 App 档同源） */
  appInfo: Record<string, unknown>
  /** 供 H5 `snhUserInfo` 使用的当前账号信息与 token */
  userInfo: {
    token: string
    userInfo: {
      userId: string
      nickname: string
      nickName: string
      avatar: string
      roleId: number
      bigSmallInfo: {
        bigUserInfo: {
          userId: string
          nickname: string
          avatar: string
        }
      }
    }
  }
}

/** 组装注入给 H5 的 snhAppInfo / snhUserInfo 数据；token 只经 preload 交给受信任页面 */
export function buildPocketShareBridgePayload(
  profile: PocketShareBridgeProfile,
  token: string,
  appInfo: Record<string, unknown>,
): PocketShareBridgePayload {
  const userId = String(profile.userId || '')
  const nickname = String(profile.nickname || '')
  const avatar = String(profile.avatar || '')
  return {
    appInfo: { ...appInfo, os: 'android' },
    userInfo: {
      token: String(token || ''),
      userInfo: {
        userId,
        nickname,
        nickName: nickname,
        avatar,
        roleId: 1,
        bigSmallInfo: {
          bigUserInfo: { userId, nickname, avatar },
        },
      },
    },
  }
}
