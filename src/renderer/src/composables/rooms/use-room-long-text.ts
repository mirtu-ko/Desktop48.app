/**
 * 长文消息折叠控制器：增量测量新消息正文高度，窗口缩放 / 字号变化时全量重测。
 */
import type { MessageFontSize } from '@common/app-config'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { Ref, ShallowRef } from 'vue'
import { useDebounceFn, useResizeObserver } from '@vueuse/core'
import { nextTick, ref, watch } from 'vue'

/** 折叠行数：注入 CSS 变量 --collapse-lines */
export const COLLAPSE_LINES = 10

function isPlainTextBubble(message: PocketRoomMessageView): boolean {
  return message.kind !== 'system'
    && message.kind !== 'live'
    && message.kind !== 'share'
    && !(message.kind === 'flip' && message.quote)
    && !message.imageUrl
    && !message.audioUrl
    && !message.videoUrl
}

export function useRoomLongText(options: {
  listRef: Ref<HTMLElement | null>
  messages: ShallowRef<PocketRoomMessageView[]>
  messageFontSize: Ref<MessageFontSize>
  atBottom: Ref<boolean>
  scrollToBottom: () => void
}) {
  const longTextIds = ref<Set<string>>(new Set())
  const expandedTextIds = ref<Set<string>>(new Set())
  const measuredTextIds = new Set<string>()

  function isLongTextClamped(id: string): boolean {
    return longTextIds.value.has(id) && !expandedTextIds.value.has(id)
  }

  function toggleLongText(id: string): void {
    const next = new Set(expandedTextIds.value)
    if (next.has(id))
      next.delete(id)
    else
      next.add(id)
    expandedTextIds.value = next
  }

  function measureLongText(forceAll = false): void {
    const root = options.listRef.value
    if (!root)
      return

    if (forceAll) {
      measuredTextIds.clear()
      const next = new Set<string>()
      root.querySelectorAll<HTMLElement>('.msg-text').forEach((el) => {
        const id = el.dataset.msgId
        if (!id)
          return
        measuredTextIds.add(id)
        if (longTextIds.value.has(id) || el.scrollHeight > el.clientHeight + 1)
          next.add(id)
      })
      if (next.size !== longTextIds.value.size || [...next].some(id => !longTextIds.value.has(id)))
        longTextIds.value = next
      return
    }

    const unmeasured: string[] = []
    for (const message of options.messages.value) {
      if (isPlainTextBubble(message) && !measuredTextIds.has(message.id))
        unmeasured.push(message.id)
    }
    if (!unmeasured.length)
      return

    const newlyLong: string[] = []
    if (unmeasured.length <= 16 && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      for (const id of unmeasured) {
        const el = root.querySelector<HTMLElement>(`.msg-text[data-msg-id="${CSS.escape(id)}"]`)
        if (!el)
          continue
        measuredTextIds.add(id)
        if (!longTextIds.value.has(id) && el.scrollHeight > el.clientHeight + 1)
          newlyLong.push(id)
      }
    }
    else {
      root.querySelectorAll<HTMLElement>('.msg-text').forEach((el) => {
        const id = el.dataset.msgId
        if (!id || measuredTextIds.has(id))
          return
        measuredTextIds.add(id)
        if (!longTextIds.value.has(id) && el.scrollHeight > el.clientHeight + 1)
          newlyLong.push(id)
      })
    }

    let nextLong: Set<string> | null = null
    if (newlyLong.length) {
      nextLong = new Set(longTextIds.value)
      for (const id of newlyLong)
        nextLong.add(id)
    }
    if (measuredTextIds.size > options.messages.value.length + 200) {
      const alive = new Set(options.messages.value.map(item => item.id))
      for (const id of measuredTextIds) {
        if (!alive.has(id))
          measuredTextIds.delete(id)
      }
      const base = nextLong ?? longTextIds.value
      for (const id of base) {
        if (!alive.has(id)) {
          nextLong ??= new Set(longTextIds.value)
          nextLong.delete(id)
        }
      }
    }
    if (nextLong)
      longTextIds.value = nextLong
  }

  function resetLongText(): void {
    measuredTextIds.clear()
    longTextIds.value = new Set()
    expandedTextIds.value = new Set()
  }

  // 资料栏折叠会改变列表宽度，但不会触发 window.resize。只按宽度重测，忽略输入框增高。
  let measuredWidth = 0
  const measureLongTextDebounced = useDebounceFn(async () => {
    measureLongText(true)
    await nextTick()
    if (options.atBottom.value)
      options.scrollToBottom()
  }, 150)
  useResizeObserver(options.listRef, ([entry]) => {
    const width = entry?.contentRect.width
    if (!width || width === measuredWidth)
      return
    measuredWidth = width
    if (options.atBottom.value)
      options.scrollToBottom()
    void measureLongTextDebounced()
  })

  watch(options.messageFontSize, () => {
    measuredTextIds.clear()
    void nextTick(() => {
      measureLongText(true)
      if (options.atBottom.value)
        options.scrollToBottom()
    })
  })

  return {
    COLLAPSE_LINES,
    longTextIds,
    isLongTextClamped,
    toggleLongText,
    measureLongText,
    resetLongText,
  }
}
