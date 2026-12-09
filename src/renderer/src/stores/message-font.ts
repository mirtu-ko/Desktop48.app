import type { MessageFontSize } from '@common/app-config'
import { messageFontPx } from '@common/app-config'
import { debugLog } from '@renderer/utils/debug'
import { trackEvent } from '@renderer/utils/umami'
import { ref, watch } from 'vue'

/**
 * 房间消息字号偏好（模块级单例，同 danmaku-placement / float-topmost）。
 * 存的是「档位」不是像素：具体 px 由 MESSAGE_FONT_TIERS 决定，CSS 里其余刻度从 --msg-font 派生。
 */
export const messageFontSize = ref<MessageFontSize>('normal')

/** 首次读取的 Promise：并发调用共用一次 IPC */
let pending: Promise<void> | null = null

/** 读取偏好；失败 / 未知取值按标准档（标准档与重构前的硬编码字号逐像素一致） */
export function ensureMessageFontSize(): Promise<void> {
  pending ??= window.mainAPI.getConfig('messageFontSize')
    .then((value) => {
      messageFontSize.value = value === 'compact' || value === 'large' ? value : 'normal'
    })
    .catch((error) => {
      debugLog('live', '消息字号偏好读取失败，按标准档处理', error)
    })
  return pending
}

/** 写入偏好：先改内存让界面跟手，写盘失败回滚（否则下次启动悄悄变回旧值） */
export async function setMessageFontSize(next: MessageFontSize): Promise<void> {
  const previous = messageFontSize.value
  if (previous === next)
    return
  messageFontSize.value = next
  try {
    await window.mainAPI.setConfig('messageFontSize', next)
    // 值本身是低基数枚举（compact / normal / large），直接带上比只记「改过」有用
    trackEvent('setting:change', { key: 'messageFontSize', value: next, result: 'ok' })
  }
  catch (error) {
    messageFontSize.value = previous
    trackEvent('setting:change', { key: 'messageFontSize', value: next, result: 'fail' })
    debugLog('live', `消息字号偏好写入失败：${next}`, error)
  }
}

/**
 * 把档位换算成根变量：聊天流、私信页、精华 / 按日期弹窗都挂在 html 上一起跟随，
 * 不必逐组件传参。写行内 style 而非切 class——新档位不需要再往 CSS 里加一条规则。
 * 模块级 watch 只注册一次（不依赖哪个页面先挂载），初始值即标准档，配置回来后再覆盖。
 */
watch(messageFontSize, (value) => {
  document.documentElement.style.setProperty('--msg-font', `${messageFontPx(value)}px`)
}, { immediate: true })
