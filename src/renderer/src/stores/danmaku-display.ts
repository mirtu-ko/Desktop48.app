import type { DanmakuDisplayKey, DanmakuDisplayToggle } from '@common/app-config'
import { DANMAKU_DISPLAY_KEYS, isDanmakuDisplayKey } from '@common/app-config'
import { debugLog } from '@renderer/utils/debug'
import { trackEvent } from '@renderer/utils/umami'
import { ref } from 'vue'

export type DanmakuDisplayState = Record<DanmakuDisplayKey, boolean>

export interface DanmakuDisplayOption {
  key: DanmakuDisplayKey
  label: string
  description: string
}

/** 设置页展示清单：顺序即 UI 卡片顺序，均支持独立开关 */
export const DANMAKU_DISPLAY_OPTIONS: readonly DanmakuDisplayOption[] = [
  {
    key: 'danmakuShowBadges',
    label: '徽章',
    description: '粉丝牌、名牌、榜单标与各类头衔徽章',
  },
  {
    key: 'danmakuShowSkins',
    label: '气泡皮肤',
    description: '自定义弹幕气泡底板与配色（关闭后统一用默认气泡）',
  },
  {
    key: 'danmakuShowEntryEffects',
    label: '进场特效',
    description: '高阶用户进场时的顶部横幅动效',
  },
  {
    key: 'danmakuShowGiftEffects',
    label: '礼物特效',
    description: '高价值礼物的全屏动画特效',
  },
]

/**
 * 直播弹幕显示偏好（模块级单例，同 danmaku-placement / message-font）：
 * 主窗设置页改开关后，主进程会经 `danmakuDisplayChanged` 广播到所有已打开的播放窗实时生效。
 */
export const danmakuDisplay = ref<DanmakuDisplayState>({
  danmakuShowBadges: true,
  danmakuShowSkins: true,
  danmakuShowEntryEffects: true,
  danmakuShowGiftEffects: true,
})

let pending: Promise<void> | null = null
let subscribed = false

function applyToggle(key: DanmakuDisplayKey, raw: unknown): void {
  danmakuDisplay.value = {
    ...danmakuDisplay.value,
    [key]: raw !== 'off',
  }
}

function subscribeCrossWindow(): void {
  if (subscribed)
    return
  const api = typeof window !== 'undefined' ? window.mainAPI : undefined
  if (!api?.danmakuDisplayChanged)
    return
  subscribed = true
  api.danmakuDisplayChanged((payload) => {
    if (payload && isDanmakuDisplayKey(payload.key))
      applyToggle(payload.key, payload.value)
  })
}

/** 首次读取全部四项偏好（并发调用共用一次），并建立跨窗口同步监听 */
export function ensureDanmakuDisplay(): Promise<void> {
  subscribeCrossWindow()
  pending ??= Promise.all(
    DANMAKU_DISPLAY_KEYS.map(async (key) => {
      try {
        const value = await window.mainAPI.getConfig(key)
        applyToggle(key, value)
      }
      catch (error) {
        debugLog('live', `弹幕显示偏好读取失败（${key}），按开启处理`, error)
      }
    }),
  ).then(() => {})
  return pending
}

/** 写入单项开关：先改内存让开关跟手，写盘失败回滚 */
export async function setDanmakuDisplay(key: DanmakuDisplayKey, enabled: boolean): Promise<boolean> {
  const previous = danmakuDisplay.value[key]
  if (previous === enabled)
    return true
  const wire: DanmakuDisplayToggle = enabled ? 'on' : 'off'
  applyToggle(key, wire)
  try {
    await window.mainAPI.setConfig(key, wire)
    trackEvent('setting:change', { key, value: wire, result: 'ok' })
    return true
  }
  catch (error) {
    applyToggle(key, previous ? 'on' : 'off')
    trackEvent('setting:change', { key, value: wire, result: 'fail' })
    debugLog('live', `弹幕显示偏好写入失败（${key}=${wire}）`, error)
    return false
  }
}
