import type { PocketConversation, PocketMessagePage } from '@preload/ipc-contract'
import { pocketAccountKey, pocketAuthErrorMessage, pocketAuthState } from '@renderer/stores/pocket-auth'
import { ref, shallowRef } from 'vue'

/** 会话列表和聊天记录分别分页，切换账号或会话时作废旧请求。 */
function useMessagePages<T extends { id: string }>(fetchPage: (lastTime: number) => Promise<PocketMessagePage<T>>) {
  const items = shallowRef<T[]>([])
  const cursor = ref(0)
  const loading = ref(false)
  const error = ref('')
  const seenCursors = new Set<number>()
  let revision = 0
  let requestedCursor = 0

  function cancelPending() {
    revision++
    loading.value = false
  }

  function reset() {
    cancelPending()
    items.value = []
    cursor.value = 0
    error.value = ''
    requestedCursor = 0
    seenCursors.clear()
  }

  async function load(from = 0) {
    if (loading.value)
      return false
    const request = revision
    requestedCursor = from
    loading.value = true
    error.value = ''
    try {
      const page = await fetchPage(from)
      if (request !== revision)
        return false

      if (from === 0)
        seenCursors.clear()
      seenCursors.add(from)
      const next = from ? [...items.value] : []
      const ids = new Set(next.map(item => item.id))
      for (const item of page.items) {
        if (item.id && ids.has(item.id))
          continue
        ids.add(item.id)
        next.push(item)
      }
      items.value = next
      cursor.value = page.items.length && !seenCursors.has(page.lastTime) ? page.lastTime : 0
      return true
    }
    catch (reason) {
      if (request === revision)
        error.value = pocketAuthErrorMessage(reason)
      return false
    }
    finally {
      if (request === revision)
        loading.value = false
    }
  }

  return {
    items,
    cursor,
    loading,
    error,
    load,
    loadMore: () => cursor.value ? load(cursor.value) : Promise.resolve(false),
    retry: () => load(requestedCursor),
    cancelPending,
    reset,
  }
}

/** 最近一次拉取到的消息盒子是否存在未读（只读会话无后台轮询，供房间/消息切换条展示红点） */
export const hasUnreadPocketMessages = ref(false)

let unreadCheckRevision = 0
let unreadCheckInflight: Promise<void> | undefined

/** 轻量探测消息盒子首页是否有未读：供切到房间页时按需刷新红点，失败静默忽略。 */
export function refreshUnreadPocketMessages(): Promise<void> {
  if (!pocketAuthState.value.loggedIn) {
    unreadCheckRevision++
    hasUnreadPocketMessages.value = false
    return Promise.resolve()
  }
  if (unreadCheckInflight)
    return unreadCheckInflight
  const owner = pocketAccountKey(pocketAuthState.value)
  const revision = unreadCheckRevision
  const task = window.mainAPI.pocketGetConversations(0).then((page) => {
    if (revision !== unreadCheckRevision || pocketAccountKey(pocketAuthState.value) !== owner)
      return
    hasUnreadPocketMessages.value = page.items.some(item => item.unreadCount > 0)
  }).catch(() => {
    // 红点仅作轻量提示，拉取失败静默降级
  }).finally(() => {
    if (unreadCheckInflight === task)
      unreadCheckInflight = undefined
  })
  unreadCheckInflight = task
  return task
}

export function usePocketMessages() {
  const selected = shallowRef<PocketConversation | null>(null)
  const conversations = useMessagePages(async (lastTime) => {
    const page = await window.mainAPI.pocketGetConversations(lastTime)
    if (lastTime === 0)
      hasUnreadPocketMessages.value = page.items.some(item => item.unreadCount > 0)
    else if (page.items.some(item => item.unreadCount > 0))
      hasUnreadPocketMessages.value = true
    return page
  })
  const history = useMessagePages((lastTime) => {
    const targetUserId = selected.value?.targetUserId
    if (!targetUserId)
      throw new Error('当前无法读取此会话的聊天记录')
    return window.mainAPI.pocketGetConversationMessages(targetUserId, lastTime)
  })

  function selectConversation(next: PocketConversation | null) {
    history.reset()
    selected.value = next
  }

  /**
   * 会话内看过即清零本地未读：服务端在拉取聊天记录时同步已读，本地同步抹掉角标，
   * 不必等切页重拉列表（否则要切到房间页再回来角标才消失）。
   */
  function clearConversationUnread(id: string): void {
    const rows = conversations.items.value
    if (!rows.some(row => row.id === id && row.unreadCount > 0))
      return
    conversations.items.value = rows.map(row => row.id === id ? { ...row, unreadCount: 0 } : row)
    hasUnreadPocketMessages.value = conversations.items.value.some(row => row.unreadCount > 0)
  }

  function reset() {
    unreadCheckRevision++
    unreadCheckInflight = undefined
    hasUnreadPocketMessages.value = false
    conversations.reset()
    selectConversation(null)
  }

  return { selected, conversations, history, selectConversation, clearConversationUnread, reset }
}
