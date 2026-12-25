/**
 * 口袋48直播聊天室会话（渲染侧接线）。
 *
 * 连接在主进程（main/pocket48/pocket-danmaku.ts，自研云信 TCP 客户端——口袋的云信应用封禁
 * Web 端登录，官方 Web SDK 必然 403）；渲染层只做起/停订阅 + 把推送来的原始消息归一后上抛。
 *
 * 会话按聊天室 ID 在册管理（entries），与主进程「会话 + 订阅者」同构：同一聊天室多消费者共用一条连接，
 * 各持独立订阅，最后一个订阅者离开才退订；同房并发 connect 复用在途/活跃会话，避免双订阅与双连接。
 *
 * 失败一律静默降级：连不上只回调 status，不影响直播播放（与 B 站弹幕同一策略）。
 */
import type { PocketDanmakuSendResult } from '@preload/ipc-contract'
import type { PocketChatMessage } from '@renderer/utils/pocket-chat-message'
import { debugLog } from '@renderer/utils/debug'
import { normalizePocketChatMessage } from '@renderer/utils/pocket-chat-message'

export type PocketChatStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

export interface PocketChatSessionOptions {
  /** 聊天室 ID（getLiveOne 详情的 chatroomId） */
  chatroomId: string
  /** 直播 ID：消息串扰过滤 + 日志 */
  liveId: string
  onMessage: (message: PocketChatMessage) => void
  /** 连接状态回调；disconnected 为终态（初连失败不自动重试） */
  onStatus?: (status: PocketChatStatus, message?: string) => void
}

export interface PocketChatSession {
  destroy: () => void
}

/** 单个订阅者：destroy 只摘掉自己 */
interface ChatroomSubscriber {
  onMessage: (_message: PocketChatMessage) => void
  onStatus?: (_status: PocketChatStatus, _message?: string) => void
}

/**
 * 在册会话记录。
 * - starting：起会话在途标记，同房间并发 connect 只发一次 start；
 * - unsubscribe：每房一条的批次订阅，fan-out 给 subscribers；
 * - dead：墓碑——订阅者已清空但记录仍在册，用于让在途 start 回包时区分
 *   「已被同房新会话顶替」（绝不能补退订）与「拆掉后无人重建」（必须补退订）。
 */
interface ChatroomEntry {
  chatroomId: string
  liveId: string
  subscribers: Set<ChatroomSubscriber>
  starting: boolean
  unsubscribe: (() => void) | null
  dead: boolean
  /**
   * 最近一次连接状态：新订阅者加入时先按它回填一次。
   * 复用已建会话不会再触发状态推送，只靠事件会让后加入的消费者（如后打开的播放窗）
   * 一直以为「未连接」，发送入口永远置灰。
   */
  status: PocketChatStatus
}

/** 按聊天室 ID 在册：每个聊天室最多一条连接 */
const entries = new Map<string, ChatroomEntry>()

/** 摘掉一个订阅者；订阅者清空即转墓碑（退批次订阅 + 通知主进程退订） */
function removeSubscriber(entry: ChatroomEntry, subscriber: ChatroomSubscriber): void {
  entry.subscribers.delete(subscriber)
  if (entry.subscribers.size > 0 || entry.dead)
    return
  entry.dead = true
  entry.unsubscribe?.()
  entry.unsubscribe = null
  void window.mainAPI.pocketDanmakuStop(entry.chatroomId)
}

/** 起会话失败（未登录/凭据失效）：广播终态并摘掉在册记录，之后可重连 */
function failEntry(entry: ChatroomEntry, message: string): void {
  entry.status = 'disconnected'
  for (const subscriber of [...entry.subscribers])
    subscriber.onStatus?.('disconnected', message)
  if (entries.get(entry.chatroomId) === entry)
    entries.delete(entry.chatroomId)
  entry.unsubscribe?.()
  entry.unsubscribe = null
}

/**
 * 起会话（由 entry.starting 收敛，同房间只发一次 start）。
 * 回包时若已转墓碑且无人顶替：补一次退订才收得回连接（与 B 站弹幕同款竞态）；已被新会话顶替则绝不能补——那会杀死新会话。
 */
async function startEntry(entry: ChatroomEntry): Promise<void> {
  try {
    const ok = await window.mainAPI.pocketDanmakuStart(entry.chatroomId, entry.liveId)
    entry.starting = false
    if (entries.get(entry.chatroomId) !== entry)
      return
    if (!ok) {
      failEntry(entry, '未登录或登录已过期，无法接收互动消息')
      return
    }
    if (entry.dead)
      void window.mainAPI.pocketDanmakuStop(entry.chatroomId)
  }
  catch (error) {
    entry.starting = false
    if (entries.get(entry.chatroomId) !== entry)
      return
    failEntry(entry, error instanceof Error ? error.message : String(error))
  }
}

/**
 * 把原始报文走「归一 → fan-out」全链（与主进程推送同一路径）。
 * 返回是否送达（无在册会话或归一丢弃为 false）。
 */
function dispatchRawMessage(chatroomId: string, raw: Record<string, unknown>): boolean {
  const entry = entries.get(chatroomId)
  if (!entry || entry.dead)
    return false
  // 归一只做一次（同房间 liveId 一致），再 fan-out
  let normalized: PocketChatMessage | null
  try {
    normalized = normalizePocketChatMessage(raw, entry.liveId)
  }
  catch (error) {
    // 一批里混有榜单、礼物和弹幕，单条异常不应截断同批剩余消息。
    debugLog('live', '口袋弹幕: 消息解析异常', raw?.uuid, error)
    return false
  }
  if (!normalized) {
    if (import.meta.env.DEV)
      debugLog('live', '口袋弹幕: 归一丢弃', raw)
    return false
  }
  let delivered = false
  for (const subscriber of [...entry.subscribers]) {
    try {
      subscriber.onMessage(normalized)
      delivered = true
    }
    catch (error) {
      debugLog('live', '口袋弹幕: 订阅回调异常', normalized.uuid, error)
    }
  }
  return delivered
}

/** 开发调试：当前在册聊天室会话快照（供设置 → 开发分组使用） */
export interface PocketChatroomDevSession {
  chatroomId: string
  liveId: string
  status: PocketChatStatus
  subscribers: number
}

/** 开发调试：列出当前在册聊天室（仅开发模式；生产返回空数组） */
export function listPocketChatroomDevSessions(): PocketChatroomDevSession[] {
  if (!import.meta.env.DEV)
    return []
  return [...entries.values()]
    .filter(entry => !entry.dead)
    .map(entry => ({
      chatroomId: entry.chatroomId,
      liveId: entry.liveId,
      status: entry.status,
      subscribers: entry.subscribers.size,
    }))
}

/** 开发调试：向指定（或首个在册）聊天室注入一条伪造原始报文，走与真实推送相同的归一 + fan-out */
export function injectPocketRawForDev(raw: Record<string, unknown>, chatroomId?: string): { ok: boolean, message: string } {
  if (!import.meta.env.DEV)
    return { ok: false, message: '仅开发模式可用' }
  const target = chatroomId || [...entries.values()].find(entry => !entry.dead)?.chatroomId || ''
  if (!target)
    return { ok: false, message: '当前没有在册的口袋聊天室会话，请先进入带口袋互动消息的直播间' }
  const delivered = dispatchRawMessage(target, raw)
  const message = delivered
    ? `已注入到聊天室 ${target}`
    : `注入未送达：聊天室 ${target} 可能已失效，或报文未被识别`
  debugLog('live', `开发注入：${message}`, raw)
  return { ok: delivered, message }
}

/**
 * 建立聊天室会话（订阅）。任何一步失败都走 onStatus('disconnected')，不抛错——调用方无需 try/catch。
 * 同房间已有活跃/在途会话时直接复用（fan-out 给新订阅者，不重连、不双订阅）。
 */
export function connectPocketChatroom(options: PocketChatSessionOptions): PocketChatSession {
  let entry = entries.get(options.chatroomId)
  // 墓碑不复用：顶替旧记录重起新会话（主进程按 chatroomId 去重，不会双连接）
  if (!entry || entry.dead) {
    entry = {
      chatroomId: options.chatroomId,
      liveId: options.liveId,
      subscribers: new Set(),
      starting: false,
      unsubscribe: null,
      dead: false,
      status: 'connecting',
    }
    entries.set(options.chatroomId, entry)
  }

  const subscriber: ChatroomSubscriber = {
    onMessage: options.onMessage,
    onStatus: options.onStatus,
  }
  entry.subscribers.add(subscriber)
  // 回填已知状态（复用已连通会话即 connected）
  subscriber.onStatus?.(entry.status)

  // 每房一条批次订阅：先订阅再起会话，免得起会话初期到达的状态/消息被丢掉
  if (!entry.unsubscribe) {
    const current = entry
    current.unsubscribe = window.mainAPI.pocketDanmakuBatch((batch) => {
      if (batch.chatroomId !== current.chatroomId)
        return
      if (batch.kind === 'status') {
        current.status = batch.status ?? 'connecting'
        for (const subscriber of [...current.subscribers])
          subscriber.onStatus?.(current.status, batch.message)
        return
      }
      for (const raw of batch.items ?? [])
        dispatchRawMessage(current.chatroomId, raw as unknown as Record<string, unknown>)
      if (import.meta.env.DEV)
        debugLog('live', `口袋弹幕: 批次 ${batch.items?.length ?? 0} 条 → ${current.subscribers.size} 个订阅者`)
    })
  }

  // 在途/已建都不重复发 start
  if (!entry.starting) {
    entry.starting = true
    void startEntry(entry)
  }

  return {
    destroy: () => removeSubscriber(entry!, subscriber),
  }
}

/**
 * 在指定聊天室发送一条弹幕。不自建会话：主进程按 chatroomId 找已建连接，找不到直接 reject
 * （未连接时调用方应先提示，而不是等一次注定失败的往返）。
 */
export function sendPocketBarrage(chatroomId: string, liveId: string, text: string): Promise<PocketDanmakuSendResult> {
  return window.mainAPI.pocketDanmakuSend(chatroomId, liveId, text)
}

/** 退订某聊天室的全部订阅者（最后一个离开时停主进程会话）；无在册会话 no-op */
export function disconnectPocketChatroom(chatroomId: string): void {
  const entry = entries.get(chatroomId)
  if (!entry || entry.dead)
    return
  // 拷贝后再遍历：removeSubscriber 会改 subscribers
  for (const subscriber of [...entry.subscribers])
    removeSubscriber(entry, subscriber)
}
