/**
 * 新消息到达高亮控制器：仅在贴底且非整批替换时闪亮新增消息行。
 * 使用响应式 Set 逐条 delete，只唤醒对应到达行组件，避免满窗 800 行全量重渲染。
 */
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { Ref, ShallowRef } from 'vue'
import { arrivalIdsAfter } from '@renderer/utils/room-arrivals'
import { reactive, watch } from 'vue'

/** 高亮动画时长（同步注入 CSS 变量 --arrive-flash） */
export const ARRIVE_FLASH_MS = 1200

export function useRoomArrivals(options: {
  messages: ShallowRef<PocketRoomMessageView[]>
  chatEpoch: Ref<number>
  atBottom: Ref<boolean>
}) {
  const arrivingIds = reactive(new Set<string>())
  let arrivingTimer: ReturnType<typeof setTimeout> | undefined
  let tailMessageId: string | null = null
  let seenChatEpoch = options.chatEpoch.value

  function clearArrivals(): void {
    for (const id of [...arrivingIds])
      arrivingIds.delete(id)
  }

  function flashArrivals(ids: string[]): void {
    for (const id of ids)
      arrivingIds.add(id)
    if (arrivingTimer)
      clearTimeout(arrivingTimer)
    arrivingTimer = setTimeout(() => {
      clearArrivals()
      arrivingTimer = undefined
    }, ARRIVE_FLASH_MS)
  }

  function resetArrivals(): void {
    clearArrivals()
    if (arrivingTimer) {
      clearTimeout(arrivingTimer)
      arrivingTimer = undefined
    }
  }

  watch(options.messages, (list) => {
    const prevTail = tailMessageId
    const replaced = options.chatEpoch.value !== seenChatEpoch
    seenChatEpoch = options.chatEpoch.value
    tailMessageId = list.length ? list[list.length - 1].id : null
    const arrivals = arrivalIdsAfter(prevTail, list, { replaced, atBottom: options.atBottom.value })
    if (arrivals.length)
      flashArrivals(arrivals)
  }, { flush: 'post' })

  return {
    ARRIVE_FLASH_MS,
    arrivingIds,
    resetArrivals,
  }
}
