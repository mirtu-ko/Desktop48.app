import type { LiveAnnouncement } from '@renderer/utils/pocket-chat-message'
import { ref, watch } from 'vue'

export function useLiveAnnouncement(liveId: () => string) {
  const announcement = ref<LiveAnnouncement>()
  let sequence = 0
  let applied = 0
  let lastPush: LiveAnnouncement | undefined

  watch(liveId, () => {
    announcement.value = undefined
    applied = ++sequence
    lastPush = undefined
  }, { flush: 'sync' })

  // 按请求发起顺序比较。推送只淘汰当时在途的请求，重连后仍可补到漏掉的公告。
  function beginDetail() {
    const request = ++sequence
    return (text?: string) => {
      if (text === undefined || request <= applied)
        return
      applied = request
      if (announcement.value?.text === text)
        return
      announcement.value = text ? { text } : undefined
    }
  }

  function fromChat(next: LiveAnnouncement) {
    // 补拉的详情不带时间，保留上次推送的时间用于过滤重放。
    // 同一时间戳的撤销优先，避免重连重放把已清空的公告再挂出来。
    if (lastPush?.time && next.time && (next.time < lastPush.time
      || (next.time === lastPush.time && (!lastPush.text || next.text === lastPush.text)))) {
      return
    }
    lastPush = next
    applied = ++sequence
    announcement.value = next.text ? next : undefined
  }

  return { announcement, beginDetail, fromChat }
}
