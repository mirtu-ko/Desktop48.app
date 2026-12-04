import type { LiveDanmaku } from '@common/live-danmaku'
/**
 * B 站直播弹幕会话：一个房间一条长连接，按订阅者（播放窗）批量下发；协议解析在
 * danmaku-protocol.ts、签名在 wbi.ts，这里只管连接生命周期。
 *
 * 必须放主进程：渲染层建 WS 会绕过 allowed-hosts 白名单，且没有 brotli 解不了 protover 3；
 * 失败一律静默降级（除首次握手外不向渲染层抛错）。
 */
import type { WebContents } from 'electron'
import type { Buffer } from 'node:buffer'
import WebSocket from 'ws'
import { sendIpc } from '../ipc/send'
import { debug, error, isVerboseEnabled } from '../logger'
import { isAllowedBilibiliApiUrl, isAllowedBilibiliSocketUrl } from '../net/allowed-hosts'
import { BILIBILI_REFERER, BILIBILI_USER_AGENT } from './browser-headers'
import { BUVID_SPI_URL, createFallbackBuvid, pickBuvid } from './buvid'
import {
  buildDanmakuAuthBody,
  DANMAKU_HEARTBEAT_BODY,
  DANMAKU_OP_AUTH,
  DANMAKU_OP_HEARTBEAT,
  extractDanmakuList,
  listMessageCommands,
  packDanmakuPacket,
  unpackDanmakuPackets,
} from './danmaku-protocol'
import { buildWbiKey, buildWbiQuery } from './wbi'

let cachedBuvid = ''

const ROOM_INFO_URL = 'https://api.live.bilibili.com/room/v1/Room/get_info'
const WBI_NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const DANMU_INFO_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo'

/** 单次接口超时：握手失败要尽快回给渲染层 */
const API_TIMEOUT_MS = 10_000
/** 心跳间隔：服务端要求 30 秒内至少一次，否则主动断开 */
const HEARTBEAT_INTERVAL_MS = 30_000
/** 攒批下发间隔：逐条 IPC 会打爆渲染层 */
const BATCH_INTERVAL_MS = 150
/** 待发队列上限：渲染层慢时丢最旧的，弹幕过期即无意义 */
const MAX_PENDING_DANMAKU = 200
/** 重连退避 1s → 2s → 4s … 上限 30s */
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 30_000
/** 连续失败到此数就重新握手（token / 服务器列表可能失效） */
const REINIT_AFTER_ATTEMPTS = 5

interface DanmakuHost {
  host: string
  wss_port: number
}

interface DanmakuSession {
  /** 渲染层传入的房间号（可为短号），同时作为会话键 */
  roomId: number
  /** get_info 解析出的真实房间号，鉴权包用它 */
  realRoomId: number
  token: string
  hosts: DanmakuHost[]
  /** 订阅窗口 → destroyed 兜底钩子（退订时须同步摘除，避免监听累积） */
  subscribers: Map<WebContents, () => void>
  socket: WebSocket | null
  heartbeatTimer: ReturnType<typeof setInterval> | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  flushTimer: ReturnType<typeof setTimeout> | null
  reconnectAttempt: number
  pending: LiveDanmaku[]
  /** 累计弹幕条数：与渲染层计数对照，定位「少了」在哪段链路 */
  receivedDanmaku: number
  /** 置位后在途回包与定时器都不再生效 */
  closed: boolean
}

const sessions = new Map<number, DanmakuSession>()

async function fetchBilibiliJson(url: string): Promise<any> {
  if (!isAllowedBilibiliApiUrl(url))
    throw new Error(`B 站接口不在允许范围内: ${url}`)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': BILIBILI_USER_AGENT, 'Referer': BILIBILI_REFERER },
      signal: controller.signal,
    })
    if (!response.ok)
      throw new Error(`B 站接口 HTTP ${response.status}: ${url}`)
    return await response.json()
  }
  finally {
    clearTimeout(timer)
  }
}

/** 取设备标识，一次即可（接口每次返回值不同）；失败回落本地随机值（留空会降级）。 */
async function resolveBuvid(): Promise<string> {
  if (cachedBuvid)
    return cachedBuvid

  let source = '指纹接口'
  try {
    cachedBuvid = pickBuvid(await fetchBilibiliJson(BUVID_SPI_URL)) ?? ''
  }
  catch (err) {
    debug('[danmaku-session] 取 buvid 失败:', err)
  }

  if (!cachedBuvid) {
    cachedBuvid = createFallbackBuvid()
    source = '本地随机值'
  }
  debug(`[danmaku-session] buvid 取自${source}: ${cachedBuvid}`)
  return cachedBuvid
}

/**
 * 握手：房间号 → 真实房间号 → WBI 口令 → 弹幕服务器列表与 token。短号（如 48）在这一步
 * 换成真实号，后续鉴权与 getDanmuInfo 都用真实号。
 */
async function initSession(session: DanmakuSession): Promise<void> {
  // 设备标识与握手无依赖，并起来省一次往返；自身不抛
  const [roomInfo] = await Promise.all([
    fetchBilibiliJson(`${ROOM_INFO_URL}?room_id=${session.roomId}`),
    resolveBuvid(),
  ])
  const realRoomId = roomInfo?.data?.room_id
  if (typeof realRoomId !== 'number' || !Number.isFinite(realRoomId))
    throw new TypeError(`未取到 B 站房间号（room_id=${session.roomId}, code=${roomInfo?.code}）`)

  const nav = await fetchBilibiliJson(WBI_NAV_URL)
  const imgUrl = nav?.data?.wbi_img?.img_url
  const subUrl = nav?.data?.wbi_img?.sub_url
  if (typeof imgUrl !== 'string' || typeof subUrl !== 'string')
    throw new TypeError('未取到 WBI 签名口令')

  const query = buildWbiQuery(
    { id: realRoomId, type: 0 },
    buildWbiKey(imgUrl, subUrl),
    Math.floor(Date.now() / 1000),
  )
  const danmuInfo = await fetchBilibiliJson(`${DANMU_INFO_URL}?${query}`)
  if (danmuInfo?.code !== 0)
    throw new Error(`getDanmuInfo 失败：code=${danmuInfo?.code} ${danmuInfo?.message ?? ''}`)

  const hosts = danmuInfo?.data?.host_list
  const token = danmuInfo?.data?.token
  if (!Array.isArray(hosts) || hosts.length === 0 || typeof token !== 'string')
    throw new Error('弹幕服务器列表为空')

  session.realRoomId = realRoomId
  session.token = token
  session.hosts = hosts.filter(
    (item: any) => typeof item?.host === 'string' && Number.isFinite(item?.wss_port),
  )
}

function connectSocket(session: DanmakuSession): void {
  if (session.closed || session.hosts.length === 0)
    return

  // 服务器列表按序轮换，重连换一台，避免持续撞同一台故障机
  const host = session.hosts[session.reconnectAttempt % session.hosts.length]
  const url = `wss://${host.host}:${host.wss_port}/sub`
  if (!isAllowedBilibiliSocketUrl(url)) {
    error(`[danmaku-session] 弹幕服务器地址不在允许范围内: ${url}`)
    return
  }

  const socket = new WebSocket(url, { headers: { 'User-Agent': BILIBILI_USER_AGENT } })
  session.socket = socket

  socket.on('open', () => {
    if (session.closed)
      return
    debug(`[danmaku-session] 房间 ${session.roomId} 已连接 ${url}`)
    // 连上即清零：计数语义是「连续失败次数」，否则跨天累积会误触发重新握手
    session.reconnectAttempt = 0
    socket.send(
      packDanmakuPacket(
        buildDanmakuAuthBody(session.realRoomId, session.token, cachedBuvid),
        DANMAKU_OP_AUTH,
      ),
    )
    startHeartbeat(session, socket)
  })

  socket.on('message', (data) => {
    if (!session.closed)
      handleSocketMessage(session, data as Buffer)
  })

  // 重连只挂 close：error 之后必然跟一次 close，两处都排会排两次
  socket.on('close', (code) => {
    stopHeartbeat(session)
    session.socket = null
    if (session.closed)
      return
    scheduleReconnect(session)
    debug(`[danmaku-session] 房间 ${session.roomId} 连接关闭 code=${code}，已排入重连`)
  })

  socket.on('error', (err) => {
    error(`[danmaku-session] 房间 ${session.roomId} 连接错误:`, err)
  })
}

function startHeartbeat(session: DanmakuSession, socket: WebSocket): void {
  stopHeartbeat(session)
  session.heartbeatTimer = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN)
      socket.send(packDanmakuPacket(DANMAKU_HEARTBEAT_BODY, DANMAKU_OP_HEARTBEAT))
  }, HEARTBEAT_INTERVAL_MS)
}

function stopHeartbeat(session: DanmakuSession): void {
  if (!session.heartbeatTimer)
    return
  clearInterval(session.heartbeatTimer)
  session.heartbeatTimer = null
}

function handleSocketMessage(session: DanmakuSession, data: Buffer): void {
  const items: LiveDanmaku[] = []
  const ignored = new Map<string, number>()

  for (const packet of unpackDanmakuPackets(data)) {
    // 只有 op=Message 的正文会被解析成 JSON，其余恒为 null
    if (packet.body === null)
      continue
    const extracted = extractDanmakuList(packet.body)
    if (extracted.length > 0) {
      items.push(...extracted)
      continue
    }
    for (const cmd of listMessageCommands(packet.body))
      ignored.set(cmd, (ignored.get(cmd) ?? 0) + 1)
  }

  if (items.length > 0) {
    session.receivedDanmaku += items.length
    queueDanmaku(session, items)
    // 逐条打印：与网页对数、排查表情不显示都靠它。热路径，先看门控再拼字符串
    if (isVerboseEnabled()) {
      debug(
        `[danmaku-session] 房间 ${session.roomId} 收到 ${items.length} 条弹幕（累计 ${session.receivedDanmaku}）:`,
        items.map((item) => {
          const emoteCount = item.emots ? Object.keys(item.emots).length : 0
          return `${item.username}: ${item.text}${emoteCount > 0 ? ` [emots×${emoteCount}]` : ''}`
        }).join(' | '),
      )

      // 表情解析诊断：单独一行，免得被忽略
      const withEmotes = items.filter(item => item.emots)
      if (withEmotes.length > 0) {
        debug(
          `[danmaku-session] ★ 其中 ${withEmotes.length} 条带表情:`,
          withEmotes.map(item => `${item.text} → ${Object.entries(item.emots ?? {}).map(([name, emote]) => `${name}=${emote.url}`).join(' ')}`).join(' | '),
        )
      }
    }
  }

  if (ignored.size > 0) {
    const summary = [...ignored].map(([cmd, count]) => `${cmd}×${count}`).join(', ')
    debug(`[danmaku-session] 房间 ${session.roomId} 丢弃非弹幕指令: ${summary}`)
  }
}

function queueDanmaku(session: DanmakuSession, items: LiveDanmaku[]): void {
  session.pending.push(...items)
  if (session.pending.length > MAX_PENDING_DANMAKU) {
    const dropped = session.pending.length - MAX_PENDING_DANMAKU
    session.pending.splice(0, dropped)
    // 溢出说明渲染层收得比服务端慢，弹幕数会被上限削平
    debug(`[danmaku-session] 房间 ${session.roomId} 待发队列溢出，丢弃最旧 ${dropped} 条`)
  }
  if (!session.flushTimer)
    session.flushTimer = setTimeout(flushDanmaku, BATCH_INTERVAL_MS, session)
}

function flushDanmaku(session: DanmakuSession): void {
  session.flushTimer = null
  if (session.closed || session.pending.length === 0)
    return

  const items = session.pending.splice(0, session.pending.length)
  for (const subscriber of session.subscribers.keys()) {
    if (!subscriber.isDestroyed())
      sendIpc(subscriber, 'danmakuBatch', { roomId: session.roomId, items })
  }
}

function scheduleReconnect(session: DanmakuSession): void {
  if (session.closed || session.reconnectTimer)
    return

  session.reconnectAttempt += 1
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** (session.reconnectAttempt - 1), RECONNECT_MAX_MS)
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null
    void reconnect(session)
  }, delay)
}

async function reconnect(session: DanmakuSession): Promise<void> {
  if (session.closed)
    return

  // 连续失败多次说明 token / 服务器列表已失效，重新握手
  if (session.reconnectAttempt % REINIT_AFTER_ATTEMPTS === 0) {
    try {
      await initSession(session)
    }
    catch (err) {
      error(`[danmaku-session] 房间 ${session.roomId} 重新握手失败:`, err)
    }
  }

  if (!session.closed)
    connectSocket(session)
}

function disposeSession(session: DanmakuSession): void {
  session.closed = true
  stopHeartbeat(session)

  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer)
    session.reconnectTimer = null
  }
  if (session.flushTimer) {
    clearTimeout(session.flushTimer)
    session.flushTimer = null
  }
  session.pending = []

  const socket = session.socket
  session.socket = null
  // 主动 close 也走 close 回调，靠 closed 标记让重连分支提前返回
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING))
    socket.close()

  for (const [subscriber, hook] of session.subscribers) {
    if (!subscriber.isDestroyed())
      subscriber.removeListener('destroyed', hook)
  }
  session.subscribers.clear()
}

function detachSubscriber(session: DanmakuSession, sender: WebContents): boolean {
  const hook = session.subscribers.get(sender)
  if (!hook)
    return false
  session.subscribers.delete(sender)
  if (!sender.isDestroyed())
    sender.removeListener('destroyed', hook)
  return true
}

function subscribe(session: DanmakuSession, sender: WebContents): void {
  if (session.subscribers.has(sender))
    return

  const hook = () => handleDanmakuStop(session.roomId, sender)
  session.subscribers.set(sender, hook)
  // 播放窗关闭走 destroy()，不触发渲染层 unload：退订必须在主进程随 webContents 兜底
  sender.once('destroyed', hook)
}

/**
 * 开启（或复用）某房间的弹幕会话。只等握手不等建连 —— 建连与重连都在后台静默进行，避免网络
 * 抖动拖住 UI；握手失败返回 false 让渲染层提示一次。
 */
export async function handleDanmakuStart(roomId: number, sender: WebContents): Promise<boolean> {
  const existing = sessions.get(roomId)
  // 已登记会话可能正被销毁（closed 已置但条目还在表里），复用会拿到永不推送的死会话却返回
  // true，故先重建。
  if (existing && !existing.closed) {
    subscribe(existing, sender)
    return true
  }
  if (existing) {
    debug('[danmaku-session] 复用到已关闭的会话，重建:', roomId)
    sessions.delete(roomId)
  }

  const session: DanmakuSession = {
    roomId,
    realRoomId: roomId,
    token: '',
    hosts: [],
    subscribers: new Map(),
    socket: null,
    heartbeatTimer: null,
    reconnectTimer: null,
    flushTimer: null,
    reconnectAttempt: 0,
    pending: [],
    receivedDanmaku: 0,
    closed: false,
  }

  try {
    await initSession(session)
  }
  catch (err) {
    error(`[danmaku-session] 房间 ${roomId} 握手失败:`, err)
    return false
  }

  // 握手期间窗口可能已被关闭，此时不再登记会话
  if (sender.isDestroyed())
    return false

  // 握手期间同房间可能已被并发注册，复用已有会话，防止覆盖泄漏
  const racing = sessions.get(roomId)
  if (racing && !racing.closed) {
    subscribe(racing, sender)
    return true
  }

  sessions.set(roomId, session)
  subscribe(session, sender)
  connectSocket(session)
  debug(
    `[danmaku-session] 房间 ${roomId} → ${session.realRoomId} 会话已启动（${session.hosts.length} 台服务器可选）`,
    '表情解析：已启用',
  )
  return true
}

/** 退订某房间；最后一个订阅者离开时断开连接 */
export function handleDanmakuStop(roomId: number, sender: WebContents): void {
  const session = sessions.get(roomId)
  if (!session || !detachSubscriber(session, sender))
    return

  if (session.subscribers.size > 0)
    return

  sessions.delete(roomId)
  disposeSession(session)
  debug(`[danmaku-session] 房间 ${roomId} 会话已停止`)
}

/** 退出前清理全部会话；由 app.ts 的 before-quit 调用 */
export function cleanupDanmakuSessions(): void {
  for (const session of sessions.values())
    disposeSession(session)
  sessions.clear()
}
