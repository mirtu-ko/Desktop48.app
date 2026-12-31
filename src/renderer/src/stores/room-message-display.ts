import type { RoomMessageDisplayKey, RoomMessageDisplayToggle } from '@common/app-config'
import { isRoomMessageDisplayKey, ROOM_MESSAGE_DISPLAY_KEYS } from '@common/app-config'
import { debugLog } from '@renderer/utils/debug'
import { trackEvent } from '@renderer/utils/umami'
import { ref } from 'vue'

export type RoomMessageDisplayState = Record<RoomMessageDisplayKey, boolean>

export interface RoomMessageDisplayOption {
  key: RoomMessageDisplayKey
  label: string
  description: string
}

/** 设置页展示清单：字号单独用 messageFontSize，这里控制装饰与背景开关 */
export const ROOM_MESSAGE_DISPLAY_OPTIONS: readonly RoomMessageDisplayOption[] = [
  {
    key: 'roomMessageShowAvatarFrames',
    label: '头像框',
    description: '成员头像上的头像框装饰（关闭后只显示头像）',
  },
  {
    key: 'roomMessageShowBubbleSkins',
    label: '气泡皮肤',
    description: '房间消息自定义气泡底板与配色（关闭后统一用默认气泡）',
  },
  {
    key: 'roomMessageShowBackground',
    label: '房间背景',
    description: '房间自定义聊天背景（关闭或未配置时使用应用默认背景）',
  },
]

/**
 * 房间消息显示偏好（模块级单例，同 danmaku-display / message-font）：
 * 设置页修改后，主进程经 `roomMessageDisplayChanged` 广播到各窗口实时生效。
 */
export const roomMessageDisplay = ref<RoomMessageDisplayState>({
  roomMessageShowAvatarFrames: false,
  roomMessageShowBubbleSkins: false,
  roomMessageShowBackground: false,
})

let pending: Promise<void> | null = null
let subscribed = false

function applyToggle(key: RoomMessageDisplayKey, raw: unknown): void {
  roomMessageDisplay.value = {
    ...roomMessageDisplay.value,
    [key]: raw === 'on',
  }
}

function subscribeCrossWindow(): void {
  if (subscribed)
    return
  const api = typeof window !== 'undefined' ? window.mainAPI : undefined
  if (!api?.roomMessageDisplayChanged)
    return
  subscribed = true
  api.roomMessageDisplayChanged((payload) => {
    if (payload && isRoomMessageDisplayKey(payload.key))
      applyToggle(payload.key, payload.value)
  })
}

/** 首次读取全部偏好（并发调用共用一次），并建立跨窗口同步监听 */
export function ensureRoomMessageDisplay(): Promise<void> {
  subscribeCrossWindow()
  pending ??= Promise.all(
    ROOM_MESSAGE_DISPLAY_KEYS.map(async (key) => {
      try {
        const value = await window.mainAPI.getConfig(key)
        applyToggle(key, value)
      }
      catch (error) {
        debugLog('live', `房间消息显示偏好读取失败（${key}），按关闭处理`, error)
      }
    }),
  ).then(() => {})
  return pending
}

/** 写入单项开关：先改内存让界面跟手，写盘失败回滚 */
export async function setRoomMessageDisplay(key: RoomMessageDisplayKey, enabled: boolean): Promise<boolean> {
  const previous = roomMessageDisplay.value[key]
  if (previous === enabled)
    return true
  const wire: RoomMessageDisplayToggle = enabled ? 'on' : 'off'
  applyToggle(key, wire)
  try {
    await window.mainAPI.setConfig(key, wire)
    trackEvent('setting:change', { key, value: wire, result: 'ok' })
    return true
  }
  catch (error) {
    applyToggle(key, previous ? 'on' : 'off')
    trackEvent('setting:change', { key, value: wire, result: 'fail' })
    debugLog('live', `房间消息显示偏好写入失败（${key}=${wire}）`, error)
    return false
  }
}
