/**
 * 房间 QChat 气泡皮肤缓存（渲染层）：按消息 bubbleId 懒加载，经主进程 `pocketRoomBubbleSkin`
 * 同步气泡 DB 资源表、下载并解包 qchatAndroidUrl。
 *
 * - 同一 bubbleId 并发只请求一次；成功常驻（LRU 上限 64）；失败记 failed，本会话不再重试（回落默认气泡）。
 * - reactive Map：皮肤到位后引用它的气泡样式自动更新，无需刷新消息列表。
 */
import type { PocketRoomBubbleSkin } from '@preload/ipc-contract'
import { debugLog } from '@renderer/utils/debug'
import { reactive } from 'vue'

interface RoomBubbleSkinEntry {
  status: 'loading' | 'ready' | 'failed'
  skin?: PocketRoomBubbleSkin
}

const MAX_SKIN_ENTRIES = 64
const entries = reactive(new Map<string, RoomBubbleSkinEntry>())

function normalizeBubbleId(raw: string): string {
  const id = String(raw ?? '').trim()
  return id && id !== '0' ? id : ''
}

/** 懒加载某 bubbleId 的房间气泡皮肤（幂等）：空 ID / '0' 直接忽略 */
export function ensureRoomBubbleSkin(rawBubbleId: string): void {
  const id = normalizeBubbleId(rawBubbleId)
  if (!id || entries.has(id))
    return
  if (entries.size >= MAX_SKIN_ENTRIES) {
    for (const [key, entry] of entries) {
      if (entry.status !== 'loading') {
        entries.delete(key)
        break
      }
    }
  }
  entries.set(id, { status: 'loading' })
  const api = typeof window !== 'undefined' ? window.mainAPI : undefined
  if (!api?.pocketRoomBubbleSkin) {
    entries.set(id, { status: 'failed' })
    return
  }
  Promise.resolve(api.pocketRoomBubbleSkin(id))
    .then((skin) => {
      if (skin && !skin.isDefault) {
        entries.set(id, { status: 'ready', skin })
        return
      }
      entries.set(id, { status: 'failed' })
    })
    .catch((error) => {
      entries.set(id, { status: 'failed' })
      debugLog('pocket-rooms', '房间气泡皮肤加载失败', id, error)
    })
}

/** 取已就绪皮肤；未到位 / 失败返回 undefined（调用方回落默认气泡） */
export function getRoomBubbleSkin(rawBubbleId: string): PocketRoomBubbleSkin | undefined {
  const id = normalizeBubbleId(rawBubbleId)
  return id ? entries.get(id)?.skin : undefined
}

/** 会话/账号切换或测试清理 */
export function resetRoomBubbleSkins(): void {
  entries.clear()
}
