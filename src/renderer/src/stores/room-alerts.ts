import type { LiveListItem } from '@renderer/services/api-types'
import { debugLog } from '@renderer/utils/debug'
import { getCurrentScope, onScopeDispose, watch } from 'vue'
import { useFloatPlayersStore } from './float-players'
import { canReportLiveStatus, confirmLiveHints, resetLiveHintSession, resolveAlertLive, useLiveStatusStore } from './live-status'
import { ensurePocketAuthState, pocketAccountKey, pocketAuthState } from './pocket-auth'
import { usePocketUnreadStore } from './pocket-unread'

const FRESH_MS = 120_000

/** 只在主窗口安装一次。页面正常刷新时也可发现没有投递开播卡片的新场次。 */
export function installRoomAlerts(): void {
  const { liveItems } = useLiveStatusStore()
  const { roomAlerts } = usePocketUnreadStore()
  const { openLive } = useFloatPlayersStore()
  const current = () => pocketAccountKey(pocketAuthState.value)
  const pending = new Map<string, { userId: number, expiresAt: number }>()
  const reported = new Map<string, number>()
  let checking: Map<string, number> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  ensurePocketAuthState()

  function prune() {
    const now = Date.now()
    for (const [id, hint] of pending) {
      if (hint.expiresAt <= now || !roomAlerts.value[hint.userId]?.live)
        pending.delete(id)
    }
    if (!pending.size) {
      clearTimeout(timer)
      timer = undefined
    }
    for (const [id, expiresAt] of reported) {
      if (expiresAt < now)
        reported.delete(id)
    }
  }

  function report(account: string, items: LiveListItem[]) {
    if (current() !== account)
      return
    for (const item of items) {
      const liveId = String(item.liveId)
      const userId = Number(item.userInfo?.userId)
      const startTime = Number(item.ctime)
      if (!roomAlerts.value[userId]?.live || Number(item.liveMode ?? 0) !== 0)
        continue
      if (pending.get(liveId)?.userId === userId)
        pending.delete(liveId)
      if (reported.has(liveId) || !Number.isFinite(startTime)
        || Date.now() - startTime > FRESH_MS || startTime > Date.now() + 10_000) {
        continue
      }
      reported.set(liveId, startTime + FRESH_MS)
      void window.mainAPI.pocketConfirmLive(account, {
        userId,
        liveId,
        title: item.title?.trim(),
        nickname: item.userInfo?.nickname?.trim(),
        liveType: Number(item.liveType) || 1,
        startTime,
      }).catch(error => debugLog('room-alerts', '场次确认已失效', error))
    }
    prune()
  }

  function schedule(at?: number) {
    if (!checking && !timer && pending.size) {
      const delay = at === undefined ? 3000 + Math.random() * 7000 : Math.max(0, at - Date.now())
      timer = setTimeout(() => void flush(), delay)
    }
  }

  async function flush() {
    timer = undefined
    prune()
    if (!pending.size)
      return
    const account = current()
    // batch 只记录发起时的线索。请求途中到达的卡片也能匹配回包，但未匹配时仍有自己的查询机会。
    const batch = new Map(pending)
    const hints = new Map([...batch].map(([id, hint]) => [id, hint.userId]))
    checking = hints
    let retryAt: number | undefined
    try {
      const items = await confirmLiveHints(hints, (at) => {
        retryAt = at
      })
      prune()
      // 在途期间页面可能已确认、用户可能已切号或重新订阅。只消费同一批仍有效的线索。
      if (checking === hints)
        report(account, items.filter(item => pending.get(String(item.liveId))?.userId === Number(item.userInfo?.userId)))
    }
    catch (error) {
      debugLog('room-alerts', '开播确认失败，等待常规刷新', error)
    }
    finally {
      if (checking === hints) {
        checking = undefined
        for (const [id, hint] of batch) {
          if (pending.get(id) === hint && (retryAt === undefined || retryAt >= hint.expiresAt))
            pending.delete(id)
        }
        schedule(retryAt)
      }
    }
  }

  function reset() {
    pending.clear()
    reported.clear()
    resetLiveHintSession()
    checking = undefined
    clearTimeout(timer)
    timer = undefined
  }

  watch(liveItems, (items) => {
    if (canReportLiveStatus())
      report(current(), items)
  })
  watch(current, reset, { flush: 'sync' })
  watch(() => roomAlerts.value, prune, { deep: true, flush: 'sync' })
  const stopHints = window.mainAPI.pocketLiveHint((account, userId, liveId) => {
    if (account !== current() || !roomAlerts.value[userId]?.live || pending.has(liveId) || reported.has(liveId))
      return
    pending.set(liveId, { userId, expiresAt: Date.now() + FRESH_MS })
    checking?.set(liveId, userId)
    schedule()
  })
  const scope = getCurrentScope()
  const stopOpen = window.mainAPI.openAlertLive(async (original, name) => {
    const live = await resolveAlertLive(original)
    if (scope?.active)
      openLive({ ...live, title: live.title || `${name}的直播`, nickname: name })
  })
  onScopeDispose(() => {
    reset()
    stopHints?.()
    stopOpen?.()
  })
}
