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
import type { PocketChatroomDevSession, PocketDanmakuCaptureDevState, PocketDanmakuDevInjectResult } from '@common/pocket-danmaku-dev'
import type { PocketDanmakuStatus, PocketRawChatMessage } from '@preload/ipc-contract'
import type { WebContents } from 'electron'
import type { ChatroomSender, ChatroomSendResult, NimChatroomMessageTrace } from './nim-chatroom'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

/** 原始报文抓包：默认跟随 POCKET_DANMAKU_CAPTURE=1，运行中可由设置页「开发」分组切换 */
let pocketCaptureEnabled = process.env.POCKET_DANMAKU_CAPTURE === '1'
const POCKET_CAPTURE_FILE = join(tmpdir(), 'desktop48-pocket-raw.ndjson')
const POCKET_WATCH_TYPES = new Set(['BARRAGE_MEMBER', 'BARRAGE_SUPERMAN', 'BARRAGE_PAY', 'BARRAGE_STARTWO'])
let pocketCaptureAnnounced = false

/** 重点关注的协议分支：一旦出现就立刻在终端提示，便于回头查对应样本 */
function describeWatchedPocketMessage(message: PocketRawChatMessage): string {
  if (message.msgType === 10)
    return 'tip(10)'
  if (message.msgType !== 0 && message.msgType !== 100)
    return `msgType=${message.msgType}`
  if (typeof message.custom !== 'string' || !message.custom.trim())
    return ''
  try {
    const extension = JSON.parse(message.custom) as { messageType?: unknown, user?: { roleId?: unknown } }
    const messageType = typeof extension.messageType === 'string' ? extension.messageType.toUpperCase() : ''
    if (POCKET_WATCH_TYPES.has(messageType))
      return messageType
    const rawRoleId = extension.user?.roleId
    if (rawRoleId !== undefined && rawRoleId !== null && rawRoleId !== '' && Number(rawRoleId) !== 1)
      return `${messageType || '?'} roleId=${String(rawRoleId)}`
    return ''
  }
  catch {
    return ''
  }
}

/**
 * 抓包落在 13/7 收包轨迹上（属性解析与 uuid 去重之前），解析失败与重复帧也能留证；
 * 原文同时保留 bodyText（可直接 grep 扩展字段）与 bodyBase64（可离线逐字节还原）。
 * 抓包落盘失败不能影响弹幕链路；原始报文含昵称/头像/用户 ID，定位完及时清理。
 */
function capturePocketMessageTrace(session: PocketDanmakuSession, trace: NimChatroomMessageTrace): void {
  if (!pocketCaptureEnabled)
    return
  if (!pocketCaptureAnnounced) {
    pocketCaptureAnnounced = true
    debug(`[pocket-danmaku] 原始报文抓包已开启: ${POCKET_CAPTURE_FILE}`)
  }
  if (trace.status === 'decode-error') {
    debug(`[pocket-danmaku] 抓到无法解析的 13/7 帧: chatroom=${session.chatroomId} serial=${trace.serial} body=${trace.body.length}B error=${trace.error}`)
  }
  else if (trace.message) {
    const watched = describeWatchedPocketMessage(trace.message)
    if (watched)
      debug(`[pocket-danmaku] 抓到特殊报文 ${watched}: chatroom=${session.chatroomId} uuid=${trace.message.uuid || '∅'} status=${trace.status}`)
    if (trace.status === 'duplicate')
      debug(`[pocket-danmaku] 抓到重复 uuid 报文: chatroom=${session.chatroomId} uuid=${trace.message.uuid}`)
  }
  try {
    appendFileSync(POCKET_CAPTURE_FILE, `${JSON.stringify({
      at: Date.now(),
      chatroomId: session.chatroomId,
      liveId: session.liveId,
      status: trace.status,
      error: trace.error,
      frame: {
        serviceId: trace.serviceId,
        commandId: trace.commandId,
        serial: trace.serial,
        resultCode: trace.resultCode,
        bodyLen: trace.body.length,
        bodyText: trace.body.toString('utf8'),
        bodyBase64: trace.body.toString('base64'),
      },
      message: trace.message,
    })}\n`)
  }
  catch (err) {
    debug('[pocket-danmaku] 原始报文落盘失败:', err)
  }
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
    onMessageTrace: trace => capturePocketMessageTrace(session, trace),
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

/** 开发调试：读取聊天报文抓包状态；生产构建不注册该 IPC */
export function getPocketDanmakuCaptureDevState(): PocketDanmakuCaptureDevState {
  return { enabled: pocketCaptureEnabled, file: POCKET_CAPTURE_FILE }
}

/** 开发调试：运行时开关聊天报文抓包（可关掉 POCKET_DANMAKU_CAPTURE=1 开启的默认状态） */
export function setPocketDanmakuCaptureEnabled(enabled: boolean): PocketDanmakuCaptureDevState {
  if (pocketCaptureEnabled !== enabled) {
    pocketCaptureEnabled = enabled
    // 主动切换时已打印提示，避免首条报文再重复一次
    pocketCaptureAnnounced = enabled
    debug(enabled
      ? `[pocket-danmaku] 原始报文抓包已开启: ${POCKET_CAPTURE_FILE}`
      : '[pocket-danmaku] 原始报文抓包已关闭')
  }
  return getPocketDanmakuCaptureDevState()
}

/**
 * 开发调试：当前在册聊天室会话快照（供设置 → 开发「模拟口袋聊天室推送」使用）。
 * 会话表归主进程持有，设置页经 dev-only IPC 调用这里，才能看到独立播放窗里的会话。
 */
export function listPocketDanmakuDevSessions(): PocketChatroomDevSession[] {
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

/**
 * 开发调试：向指定（缺省首个在册）聊天室注入伪造原始报文。
 * 只入该会话的待发队列，由 150 ms 攒批链路推给订阅窗口（与真实推送同一归一 + fan-out），
 * 不向服务端发送。
 */
export function injectPocketDanmakuRawForDev(raw: unknown, chatroomId?: string): PocketDanmakuDevInjectResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { ok: false, message: '报文必须是 JSON 对象' }
  const requested = typeof chatroomId === 'string' ? chatroomId.trim() : ''
  const target = requested || sessions.keys().next().value || ''
  const session = target ? sessions.get(target) : undefined
  if (!session) {
    return {
      ok: false,
      message: requested
        ? `聊天室 ${requested} 不在册，或已失效`
        : '当前没有在册的口袋聊天室会话，请先进入带口袋互动消息的直播间',
    }
  }
  queueMessage(session, raw as PocketRawChatMessage)
  debug(`[pocket-danmaku] 开发注入：${session.chatroomId}`)
  return { ok: true, message: `已注入到聊天室 ${session.chatroomId}` }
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
