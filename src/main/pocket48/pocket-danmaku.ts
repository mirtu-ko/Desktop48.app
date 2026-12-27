/**
 * 口袋48直播弹幕会话（主进程持有 TCP 长连接，协议见 nim-chatroom.ts）。
 *
 * 与 B 站弹幕（bilibili/danmaku-session.ts）同一套「会话 + 订阅者」模式：
 * 同房间多窗口共用一条连接，渲染层按 chatroomId 过滤。
 * 凭据（accid + imToken）与 appKey 只留主进程，渲染层接触不到。
 *
 * 进房身份恒为口袋48 客户端（`nimIdentity()`，与 HTTP 同源），建会话时取一次。
 * 登录态变更（登出 / 换号）时由 `resetPocketDanmakuSessions` 断开旧会话，
 * 避免已删 token 的连接残留。
 */
import type { PocketDanmakuStatus, PocketRawChatMessage } from '@preload/ipc-contract'
import type { WebContents } from 'electron'
import type { ChatroomSender, ChatroomSendResult, NimChatroomMessageTrace } from './nim-chatroom'
import { sendIpc } from '../ipc/send'
import { debug, error } from '../logger'
import { nimIdentity, POCKET_CLIENT, pocketDeviceId } from './client-profile'
import { NimChatroomClient } from './nim-chatroom'
import { getImCredentials, getPocketImKey, getRoomSenderProfile, IM_APP_KEY } from './pocket-auth'

interface PocketDanmakuSession {
  chatroomId: string
  liveId: string
  status: PocketDanmakuStatus
  client: NimChatroomClient
  /** 订阅窗口 → destroyed 兜底钩子（显式退订须同步摘除，避免监听累积） */
  subscribers: Map<WebContents, () => void>
  /** 待发消息（攒批下发，见 queueMessage） */
  pending: PocketRawChatMessage[]
  flushTimer: ReturnType<typeof setTimeout> | null
}

/** 攒批下发间隔（同 bilibili/danmaku-session.ts），逐条 IPC 在热门房间会打爆渲染层 */
const BATCH_INTERVAL_MS = 150
/** 待发队列上限：渲染层异常慢时丢最旧的（弹幕过期即无意义） */
const MAX_PENDING_MESSAGES = 200

const sessions = new Map<string, PocketDanmakuSession>()

export interface PocketDanmakuSessionSummary {
  chatroomId: string
  liveId: string
  status: PocketDanmakuStatus
  subscribers: number
}

export interface PocketDanmakuTraceEvent {
  chatroomId: string
  liveId: string
  trace: NimChatroomMessageTrace
}

let pocketDanmakuTraceObserver: ((event: PocketDanmakuTraceEvent) => void) | null = null

/** 通用观测缝隙：注册后转发 13/7 原始收包轨迹，生产默认未注册 */
export function setPocketDanmakuTraceObserver(observer: ((event: PocketDanmakuTraceEvent) => void) | null): void {
  pocketDanmakuTraceObserver = observer
}

function pushStatus(session: PocketDanmakuSession, status: PocketDanmakuStatus, message?: string): void {
  session.status = status
  for (const subscriber of session.subscribers.keys()) {
    if (!subscriber.isDestroyed())
      sendIpc(subscriber, 'pocketDanmakuBatch', { chatroomId: session.chatroomId, kind: 'status', status, message })
  }
}

/**
 * 消息入队并安排一次下发：同一 150 ms 窗口内的消息合成一个 IPC 事件。
 * 渲染层契约不变（`kind: 'messages'` + `items` 数组）。
 */
function queueMessage(session: PocketDanmakuSession, message: PocketRawChatMessage): void {
  session.pending.push(message)
  if (session.pending.length > MAX_PENDING_MESSAGES) {
    const dropped = session.pending.length - MAX_PENDING_MESSAGES
    session.pending.splice(0, dropped)
    debug(`[pocket-danmaku] 聊天室 ${session.chatroomId} 待发队列溢出，丢弃最旧 ${dropped} 条`)
  }
  if (!session.flushTimer)
    session.flushTimer = setTimeout(flushMessages, BATCH_INTERVAL_MS, session)
}

function flushMessages(session: PocketDanmakuSession): void {
  session.flushTimer = null
  if (session.pending.length === 0)
    return
  const items = session.pending.splice(0, session.pending.length)
  for (const subscriber of session.subscribers.keys()) {
    if (!subscriber.isDestroyed())
      sendIpc(subscriber, 'pocketDanmakuBatch', { chatroomId: session.chatroomId, kind: 'messages', items })
  }
}

function detachSubscriber(session: PocketDanmakuSession, sender: WebContents): boolean {
  const hook = session.subscribers.get(sender)
  if (!hook)
    return false
  session.subscribers.delete(sender)
  if (!sender.isDestroyed())
    sender.removeListener('destroyed', hook)
  return true
}

function subscribe(session: PocketDanmakuSession, sender: WebContents): void {
  if (session.subscribers.has(sender))
    return
  const hook = () => handlePocketDanmakuStop(session.chatroomId, sender)
  session.subscribers.set(sender, hook)
  // 播放窗关闭走 destroy()，不触发退订：随 webContents 销毁兜底清理
  sender.once('destroyed', hook)
}

function disposeSession(session: PocketDanmakuSession): void {
  // 待发消息一并丢掉：窗口即将关闭 / 连接已作废，迟到的弹幕没有接收方
  if (session.flushTimer) {
    clearTimeout(session.flushTimer)
    session.flushTimer = null
  }
  session.pending.length = 0
  for (const [subscriber, hook] of session.subscribers) {
    if (!subscriber.isDestroyed())
      subscriber.removeListener('destroyed', hook)
  }
  session.subscribers.clear()
  session.client.destroy()
}

/**
 * 起一个聊天室会话并登记订阅者；已存在时只追加订阅。
 * 返回 false 表示无法起会话（未登录 / 凭据失效 / 参数无效），渲染层据此报终态。
 */
export async function handlePocketDanmakuStart(chatroomId: string, liveId: string, sender: WebContents): Promise<boolean> {
  const roomKey = String(chatroomId || '').trim()
  if (!/^\d{1,32}$/.test(roomKey)) {
    error(`[pocket-danmaku] 无效的聊天室 ID: ${roomKey}`)
    return false
  }
  const existing = sessions.get(roomKey)
  if (existing) {
    subscribe(existing, sender)
    return true
  }

  let credentials
  try {
    credentials = await getImCredentials()
  }
  catch (err) {
    error('[pocket-danmaku] 获取 IM 凭据失败:', err)
    return false
  }
  // 等待凭据期间窗口可能已被关闭
  if (sender.isDestroyed())
    return false
  // 等凭据期间可能已有并发 start 建好会话（两个窗口同时打开同一直播）：直接订阅。
  // 否则两条连接都建起来，前一条泄漏（没人能再引用它去停）
  const racing = sessions.get(roomKey)
  if (racing) {
    subscribe(racing, sender)
    return true
  }

  const session: PocketDanmakuSession = {
    chatroomId: roomKey,
    liveId: String(liveId || ''),
    status: 'connecting',
    client: null as unknown as NimChatroomClient,
    subscribers: new Map(),
    pending: [],
    flushTimer: null,
  }
  sessions.set(roomKey, session)
  subscribe(session, sender)

  const client = new NimChatroomClient({
    appKey: IM_APP_KEY,
    account: credentials.accid,
    token: credentials.token,
    roomId: roomKey,
    nim: nimIdentity(),
    onConnected: () => {
      debug(`[pocket-danmaku] 聊天室 ${roomKey} 已进入`)
      pushStatus(session, 'connected')
    },
    onReconnecting: attempt => pushStatus(session, 'reconnecting', `第 ${attempt} 次重连`),
    onDisconnected: () => pushStatus(session, 'reconnecting'),
    onMessageTrace: trace => pocketDanmakuTraceObserver?.({ chatroomId: session.chatroomId, liveId: session.liveId, trace }),
    onMessage: message => queueMessage(session, message),
    onError: err => debug(`[pocket-danmaku] 聊天室 ${roomKey} 异常: ${err.message}`),
  })
  session.client = client
  pushStatus(session, 'connecting')

  // 初连失败不自动重连（断线重连在客户端内部）；渲染层重开浮窗会再起新会话
  void client.connect().catch((err: Error) => {
    error(`[pocket-danmaku] 聊天室 ${roomKey} 连接失败: ${err.message}`)
    pushStatus(session, 'disconnected', err.message)
    if (sessions.get(roomKey) === session)
      sessions.delete(roomKey)
    // 失败会话也要走完整清理：摘掉 destroyed 监听再销毁 client，否则同窗口重试会重复挂 hook，
    // 旧 hook 还会按 chatroomId 命中新会话
    disposeSession(session)
  })
  return true
}

/**
 * 拼发送者特征：账号资料（user/info/reload 快照）+ 客户端事实（fromApp / 版本 / 机型，与 HTTP 头同源）。
 * 放在发送时取而非建会话时：资料接口是 HTTP，不能拖慢进房；`getRoomSenderProfile` 自带缓存。
 */
async function buildChatroomSender(): Promise<ChatroomSender> {
  const info = POCKET_CLIENT.appInfo(pocketDeviceId())
  const sender = await getRoomSenderProfile()
  return {
    user: {
      userId: sender.userId,
      nickName: sender.nickname,
      avatar: sender.avatar,
      level: sender.level,
      roleId: sender.roleId,
      vip: sender.vip,
      pfUrl: sender.pfUrl,
      teamLogo: sender.teamLogo,
      badge: sender.badge,
    },
    appName: String(info.appName ?? ''),
    appVersion: String(info.appVersion ?? ''),
    deviceModel: String(info.deviceName ?? ''),
    osVersion: String(info.osVersion ?? ''),
  }
}

/**
 * 在**已存在**的聊天室会话上发送一条弹幕。
 * 找不到会话即拒绝：发送不负责建连（会话由播放器打开时的 pocketDanmakuStart 建立），
 * 否则关闭弹幕 / 未登录时点发送会偷偷拉起一条没人订阅的连接。
 */
export async function handlePocketDanmakuSend(chatroomId: string, liveId: string, content: string): Promise<ChatroomSendResult> {
  const roomKey = String(chatroomId || '').trim()
  if (!/^\d{1,32}$/.test(roomKey))
    throw new Error('聊天室信息无效，无法发送弹幕')
  const session = sessions.get(roomKey)
  if (!session)
    throw new Error('互动消息未连接，请稍后再试')
  const sender = await buildChatroomSender()
  return session.client.sendMessage({ text: content, liveId, sender, imKey: getPocketImKey() })
}

/** 当前在册聊天室会话快照（供外部观察/调试模块读取，不暴露内部会话对象） */
export function getPocketDanmakuSessionSummaries(): PocketDanmakuSessionSummary[] {
  return [...sessions.values()].map((session) => {
    let subscribers = 0
    for (const subscriber of session.subscribers.keys()) {
      if (!subscriber.isDestroyed())
        subscribers++
    }
    return {
      chatroomId: session.chatroomId,
      liveId: session.liveId,
      status: session.status,
      subscribers,
    }
  })
}

export interface PocketDanmakuRawEnqueueResult {
  chatroomId: string
}

/**
 * 向指定（缺省首个在册）聊天室排入一条原始报文，走正常攒批链路；
 * 仅入本地下发队列，不向服务端发送。找不到会话返回 null。
 */
export function enqueuePocketDanmakuRawMessage(raw: PocketRawChatMessage, chatroomId?: string): PocketDanmakuRawEnqueueResult | null {
  const requested = typeof chatroomId === 'string' ? chatroomId.trim() : ''
  const target = requested || sessions.keys().next().value || ''
  const session = target ? sessions.get(target) : undefined
  if (!session)
    return null
  queueMessage(session, raw)
  return { chatroomId: session.chatroomId }
}

/** 退订某聊天室；最后一个订阅者离开时断开连接 */
export function handlePocketDanmakuStop(chatroomId: string, sender: WebContents): void {
  // 键归一与 start 一致：不 trim 会键不对称，永远退订不掉
  const roomKey = String(chatroomId || '').trim()
  const session = sessions.get(roomKey)
  if (!session || !detachSubscriber(session, sender))
    return
  if (session.subscribers.size > 0)
    return
  sessions.delete(roomKey)
  disposeSession(session)
  debug(`[pocket-danmaku] 聊天室 ${roomKey} 会话已停止`)
}

/**
 * 登录态变更时断开全部会话并告知订阅者：旧连接用的是作废 token，继续挂着只会收到「已过期」；
 * 渲染层收到 disconnected 重开浮窗即会以新凭证重连。与 `cleanupPocketDanmakuSessions` 的分工：
 * 后者用于应用退出，窗口即将销毁，不再发 IPC。
 */
export function resetPocketDanmakuSessions(): void {
  for (const session of sessions.values()) {
    pushStatus(session, 'disconnected', '登录状态已变更，请重新打开弹幕')
    disposeSession(session)
  }
  sessions.clear()
}

/** 应用退出前清理全部会话；由 app.ts 的 before-quit 调用 */
export function cleanupPocketDanmakuSessions(): void {
  for (const session of sessions.values())
    disposeSession(session)
  sessions.clear()
}
