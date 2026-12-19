/**
 * 直播页 Bilibili 子页的入口状态：Cookie 有效性校验结果放模块级单例。
 *
 * 直播页三个子页（直播 / 回放 / Bilibili）各自挂一条 LiveTabBar，tab 是否追加
 * Bilibili 都读这一份状态；页面被 KeepAlive 缓存，切回时由 LiveTabBar 在
 * onActivated 里重新校验（设置页可能刚保存 / 清除了 Cookie）。
 * 主进程对校验结果带缓存（有效 60 秒），重复调用不会反复打 B 站接口。
 */
import { ref } from 'vue'

/** Cookie 有效才展示 Bilibili 入口；首次校验返回前保持隐藏 */
const enabled = ref(false)
/** 在途校验：三个子页的 tab 栏与页面自身可能同时触发，共用一次请求 */
let inflight: Promise<void> | null = null

async function runValidation(): Promise<void> {
  try {
    const validation = await window.mainAPI.validateBilibiliCookie()
    if (validation.state === 'valid')
      enabled.value = true
    else if (validation.state === 'missing' || validation.state === 'invalid')
      enabled.value = false
    // error（网络抖动 / 412 风控）：保留当前入口状态，避免临时错误误隐藏入口或把用户切走
  }
  catch {
    // 同 error：保留现有入口状态
  }
  finally {
    inflight = null
  }
}

export function useBilibiliAccess() {
  function refreshBilibiliAccess(): Promise<void> {
    if (!inflight)
      inflight = runValidation()
    return inflight
  }

  return { bilibiliEnabled: enabled, refreshBilibiliAccess }
}
