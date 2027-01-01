/**
 * 成员房间消息发送会话（主进程持有 QChat 长连接，协议见 nim-qchat.ts）。
 *
 * 与 pocket-danmaku.ts 同一「会话 + 订阅者」模式：同账号复用一条连接，按频道引用计数订阅；
 * 切房必须 **先订新房再退旧房**——旧频道若已是最后一条订阅，退了会销毁整条连接。
 * 凭据（accid + imToken）由主进程内部取用（getImCredentials），渲染层接触不到。
 * 登录态变更时 resetRoomQChatSessions 断掉全部会话：旧连接带的是已作废 token。
 */
import type {
  PocketRoomBatch,
  PocketRoomQChatEnterResult,
  PocketRoomQChatMessage,
  PocketRoomReplyTarget,
  PocketRoomSendResult,
} from '@preload/ipc-contract'
import type { WebContents } from 'electron'
import type { ChannelAccessGate, PocketImCredentials } from './pocket-auth'
import { isRoomAccessDeniedMessage } from '@common/pocket-room-access'
import { normalizeRoomQChatHistoryQuery } from '@common/room-qchat-history'
import { sendIpc } from '../ipc/send'
import { debug } from '../logger'
import { nimIdentity } from './client-profile'
import { isFatalAuthError, NimQChatClient } from './nim-qchat'
import { detachPendingRoomPages, expireStoredAuth, getImCredentials, getRoomEffectiveDressUp, getRoomSenderProfile, getSessionGeneration, IM_APP_KEY, inspectRoomChannel } from './pocket-auth'
import { buildRoomSendInput } from './room-message-payload'
import { requestRoomHistory } from './room-qchat-history'
import { countRoomEvent } from './room-stats'

/** 冷却下限；实际取 max(本值, 服务端房间级 cdTime)——cdTime 才是真限流窗口（常规房间 10s） */
const SEND_INTERVAL_MS = 1500
/** 实时推送复核时，已验证为公开大房间的 room/info 缓存放宽窗口（小房间与门禁频道仍沿用 5s 短缓存） */
const PUSH_BIG_ROOM_INFO_TTL_MS = 60_000

interface RoomSubscriber {
  onDestroyed: () => void
  /** 仅用于收紧权限：读取历史预览用只读订阅，不接收实时推送、不允许写入。 */
  readOnly: boolean
}

export interface BackgroundInterest {
  wanted: () => boolean
  accepts?: (message: PocketRoomQChatMessage) => boolean
  connectionChanged?: (online: boolean) => void
  syncNeeded?: () => void
  receive: (message: PocketRoomQChatMessage) => void
  lost: (denied?: boolean) => void
}

interface ChannelState {
  background?: BackgroundInterest
  serverId: string
  channelId: string
  /**
   * 订阅该频道的窗口 → 订阅登记与 destroyed 钩子。钩子必须随订阅一起摘：
   * 切房 A→B→A 会重新登记订阅，只删订阅者不摘钩子会逐次累积到监听上限。
   */
  subscribers: Map<WebContents, RoomSubscriber>
  /** 本频道上次发送时刻：冷却按房间算（服务端 cdTime 是房间级） */
  lastSentAt: number
  /** 服务端房间级发言冷却（毫秒），进房预热写入；0 = 未知，按本地下限 */
  cooldownMs: number
  /** 仅标记本条目已完成首订，使用时还要核对当前连接。 */
  subscribed?: boolean
  /** 在途的频道订阅 Promise：并发进同频道时复用等待，防止提前返回 ok */
  subscribing: Promise<void> | null
}

interface RoomSession {
  client: NimQChatClient
  generation: number
  accid: string
  channels: Map<string, ChannelState>
  /** 首次连接 / 重连进行中：此间的 onError 不代表「已断开」，别推 disconnected 翻转指示 */
  connecting: Promise<void> | null
  /** 当前持有连接的临时任务数（无频道订阅时如 dev 历史查询）；>0 时不得空闲销毁 */
  leases: number
  /** 无频道订阅、无租约时的空闲销毁定时器 */
  idleTimer: ReturnType<typeof setTimeout> | null
}

/** 账号维度会话表：切换账号（登出 → 换号登录）时整体重置 */
const sessions = new Map<string, RoomSession>()

/** 一个登录世代只有一个激活账号。失败时空会话会立即销毁，退避必须独立于会话存活。 */
interface RoomLogin {
  generation: number
  credentials?: Promise<PocketImCredentials>
  /** 恢复被拒的窗口已不在订阅表里，仍须拦住该窗口的删除、送礼等 HTTP 写入。 */
  revoked: WeakMap<WebContents, Set<string>>
  failures: number
  retryAt: number
}

let login: RoomLogin | undefined

function currentLogin(): RoomLogin {
  const generation = getSessionGeneration()
  if (login?.generation !== generation)
    login = { generation, revoked: new WeakMap(), failures: 0, retryAt: 0 }
  return login
}

function activeSession(auth: RoomLogin): RoomSession | undefined {
  return [...sessions.values()].find(session => session.generation === auth.generation)
}

function isCurrentSession(session: RoomSession): boolean {
  return sessions.get(session.accid) === session && session.generation === getSessionGeneration()
}

function delayBackgroundConnect(auth: RoomLogin): void {
  const wait = Math.min(300_000, 5000 * 2 ** Math.min(6, auth.failures++) + Math.random() * 3000)
  auth.retryAt = Date.now() + wait
}

/** 前后台只共享在途请求。拿到凭据后由客户端保管，断开销毁后下次重新获取。 */
function roomCredentials(auth: RoomLogin): Promise<PocketImCredentials> {
  auth.credentials ??= getImCredentials().catch((error) => {
    delayBackgroundConnect(auth)
    throw error
  }).finally(() => {
    delete auth.credentials
  })
  return auth.credentials
}

/** 写操作入口统一守卫：只读订阅窗口不得发消息 / 删除 / 送礼 */
export function assertRoomWriteAllowed(sender: WebContents, channelId: unknown): void {
  if (!sender || typeof sender.isDestroyed !== 'function' || sender.isDestroyed())
    throw new Error('窗口已关闭')
  if (typeof channelId !== 'string' || !channelId || channelId !== channelId.trim())
    throw new Error('房间频道 ID 无效')
  for (const session of sessions.values()) {
    for (const channel of session.channels.values()) {
      if (channel.channelId !== channelId)
        continue
      if (channel.background && !channel.subscribers.has(sender))
        throw new Error('当前窗口未进入房间')
      if (channel.subscribers.get(sender)?.readOnly)
        throw new Error('只读预览不允许此操作')
    }
  }
  if (login?.generation === getSessionGeneration() && login.revoked.get(sender)?.has(channelId))
    throw new Error('当前窗口未进入房间')
}

/** 当前窗口是否已在该频道建立只读/普通订阅（dev 历史预览读取前的窗口归属校验） */
export function hasRoomQChatSubscription(serverId: string, channelId: string, sender: WebContents, readOnly?: boolean): boolean {
  if (!sender || typeof sender.isDestroyed !== 'function' || sender.isDestroyed())
    return false
  const key = channelKey(serverId, channelId)
  for (const session of sessions.values()) {
    if (session.generation !== getSessionGeneration() || !session.client.confirmedConnection(serverId, channelId))
      continue
    const channel = session.channels.get(key)
    const subscriber = channel?.subscribers.get(sender)
    if (channel && subscriber && isCurrentChannel(session, channel) && isCurrentSubscriber(channel, sender, subscriber)
      && (readOnly === undefined || subscriber.readOnly === readOnly)) {
      return true
    }
  }
  return false
}

function clearIdleTimer(session: RoomSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
}

function disposeIdleSession(session: RoomSession, accid: string): void {
  if (sessions.get(accid) !== session || session.channels.size > 0 || session.leases > 0)
    return
  clearIdleTimer(session)
  session.client.destroy()
  sessions.delete(accid)
  debug('[pocket-room-qchat] 无订阅会话空闲，连接已断开')
}

function scheduleIdleDestroy(session: RoomSession, accid: string, idleMs: number): void {
  if (session.channels.size > 0 || session.leases > 0)
    return
  clearIdleTimer(session)
  if (idleMs <= 0) {
    disposeIdleSession(session, accid)
    return
  }
  session.idleTimer = setTimeout(() => {
    session.idleTimer = null
    disposeIdleSession(session, accid)
  }, idleMs)
  // 临时租约会话不阻止进程退出（Electron 主进程仍可正常关闭）
  ;(session.idleTimer as { unref?: () => void }).unref?.()
}

/**
 * 创建账号房间会话（进房订阅与 dev 历史直读共用同一条 QChat 连接，避免同账号多连接互踢）。
 * 回调用 session 闭包而非实例参数：客户端在 connect 之后才会触发这些回调。
 */
function createRoomSession(accid: string, token: string, generation: number): RoomSession {
  let session: RoomSession
  const client = new NimQChatClient({
    appKey: IM_APP_KEY,
    account: accid,
    token,
    // 会话建立时定档：与本次凭据同源（云信登录身份恒为 AOS）
    nim: nimIdentity(),
    deferRestore: (serverId, channelId) => {
      const key = channelKey(serverId, channelId)
      const channel = session.channels.get(key)
      if (!channel?.background || channel.subscribers.size)
        return false
      session.channels.delete(key)
      channel.background.lost()
      return true
    },
    onRestoreFailed: (serverId, channelId, denied) => {
      const key = channelKey(serverId, channelId)
      const channel = session.channels.get(key)
      if (!isCurrentSession(session) || !channel)
        return false
      // 从状态广播与实时推送中摘除，避免其它频道恢复时误报本窗口已连接。
      session.channels.delete(key)
      const { revoked } = currentLogin()
      for (const sender of channel.subscribers.keys()) {
        detachSubscriber(channel, sender)
        if (sender.isDestroyed())
          continue
        const blocked = revoked.get(sender) ?? new Set<string>()
        revoked.set(sender, blocked.add(channelId))
        const message = denied ? '暂无权限访问该频道，请重新进入房间' : '频道订阅恢复失败，请重试'
        sendIpc(sender, 'pocketRoomBatch', { kind: 'status', status: 'disconnected', message })
      }
      channel.background?.lost(denied)
      return true
    },
    backgroundOnly: () => [...session.channels.values()].every(channel => !channel.subscribers.size),
    onConnected: () => {
      if (!isCurrentSession(session))
        return
      const auth = currentLogin()
      auth.failures = 0
      auth.retryAt = 0
      pushBatch(session, { kind: 'status', status: 'connected' })
      // 纯后台重连后所有频道暂时移交给队列；此时取消最后一个关注也能释放连接。
      scheduleIdleDestroy(session, accid, 60_000)
    },
    onReconnecting: attempt => pushBatch(session, { kind: 'status', status: 'reconnecting', message: `第 ${attempt} 次重连` }),
    onDisconnected: () => pushBatch(session, { kind: 'status', status: 'disconnected' }),
    onFatalAuthError: () => {
      // 旧账号 / 已销毁会话迟到的认证错误不能清除当前账号凭证，也不能发给已切走会话的窗口
      if (!isCurrentSession(session))
        return
      pushBatch(session, {
        kind: 'status',
        status: 'disconnected',
        message: '登录已过期，请重新登录口袋48账号',
      })
      discardSession(session, undefined, '')
      expireStoredAuth()
    },
    // 建连途中的错误不是「已断开」：此时推 disconnected 会让指示闪一下再跳回，与 ok=false 自相矛盾
    onError: (err) => {
      if (session.connecting)
        return
      pushBatch(session, {
        kind: 'status',
        status: client.connected ? 'connected' : 'disconnected',
        message: err.message,
      })
    },
    onMessage: (message: PocketRoomQChatMessage) => pushBatch(session, { kind: 'message', message }),
  })
  session = {
    client,
    generation,
    accid,
    channels: new Map(),
    connecting: null,
    leases: 0,
    idleTimer: null,
  }
  sessions.set(accid, session)
  return session
}

function sessionForCredentials(auth: RoomLogin, credentials: PocketImCredentials): RoomSession {
  if (auth !== login || getSessionGeneration() !== auth.generation)
    throw new Error('登录状态已变更，请重试')
  // 账号切换的统一清理还没到达时，旧登录世代的连接也不得继续占用频道。
  for (const session of sessions.values()) {
    if (session.generation !== auth.generation)
      discardSession(session)
  }
  return sessions.get(credentials.accid) ?? createRoomSession(credentials.accid, credentials.token, auth.generation)
}

/** 同一次建连只记一次失败、只处理一次认证错误。频道订阅失败不参与账号退避。 */
function connectSession(session: RoomSession, onConnectError?: (error: unknown) => void): Promise<void> {
  if (session.connecting)
    return session.connecting
  const auth = currentLogin()
  session.connecting = Promise.resolve().then(async () => {
    if (!isCurrentSession(session))
      throw new Error('房间连接已变更，请重试')
    await session.client.connect()
    if (!isCurrentSession(session) || !session.client.connected)
      throw new Error('房间连接已变更，请重试')
  }).catch((error) => {
    // 迟到的错误（包括同账号强制重建前的错误）不得影响新连接或清除新凭证。
    if (!isCurrentSession(session))
      throw new Error('房间连接已变更，请重试')
    delayBackgroundConnect(auth)
    if (onConnectError) {
      onConnectError(error)
    }
    else if (isFatalAuthError(error)) {
      expireStoredAuth()
      throw new Error('登录已过期，请重新登录口袋48账号')
    }
    throw error
  }).finally(() => {
    session.connecting = null
  })
  return session.connecting
}

function channelKey(serverId: string, channelId: string): string {
  return `${serverId}:${channelId}`
}

function isCurrentChannel(session: RoomSession, channel: ChannelState): boolean {
  return session.generation === getSessionGeneration() && sessions.get(session.accid) === session
    && session.channels.get(channelKey(channel.serverId, channel.channelId)) === channel
}

function isCurrentSubscriber(channel: ChannelState, sender: WebContents, subscriber: RoomSubscriber): boolean {
  return !sender.isDestroyed() && channel.subscribers.get(sender) === subscriber
}

/** 使用 room/info 短缓存与在途合并查询状态（写操作可 force 绕过短缓存）；ok 时校验字段归属当前频道/服务器 */
async function inspectChannel(channel: ChannelState, force = false, bigRoomMaxAgeMs?: number) {
  const state = await inspectRoomChannel(channel.channelId, bigRoomMaxAgeMs ? { force, bigRoomMaxAgeMs } : { force })
  if (state.status !== 'ok')
    return state
  if (state.permission.channelId !== channel.channelId || (state.permission.serverId && state.permission.serverId !== channel.serverId))
    return null
  return state
}

// unknown 只表示未识别出门禁类型，业务 403 和权限拒绝文案仍是明确拒绝。
function isGateDenied(gate: ChannelAccessGate): boolean {
  return gate.kind !== 'unknown' || gate.status === 403 || isRoomAccessDeniedMessage(gate.message)
}

async function pushMessage(session: RoomSession, batch: Extract<PocketRoomBatch, { kind: 'message' }>): Promise<void> {
  const channel = session.channels.get(channelKey(batch.message.serverId, batch.message.channelId))
  const connection = session.client.confirmedConnection(batch.message.serverId, batch.message.channelId)
  if (!channel || channel.subscribing || !connection || !isCurrentChannel(session, channel))
    return
  const targets = [...channel.subscribers].filter(([, subscriber]) => !subscriber.readOnly)
  let background = channel.background
  // 纯后台频道的粉丝消息在权限查询前丢弃，避免热门房间触发大量 room/info。
  if (background?.accepts && !background.accepts(batch.message))
    background = undefined
  if (!targets.length && !background) {
    if (channel.background)
      countRoomEvent('backgroundFiltered')
    return
  }
  let event: PocketRoomBatch = batch
  try {
    const state = await inspectChannel(channel, false, PUSH_BIG_ROOM_INFO_TTL_MS)
    if (!state || state.status === 'missing')
      return
    if (state.status === 'ok' && state.closed)
      background = undefined
    if (state.status === 'gated') {
      // 服务端明确门禁拒绝时不重试；未知业务异常只通知窗口复查，不携带消息内容
      if (isGateDenied(state.gate))
        return
      event = { kind: 'sync-needed', serverId: channel.serverId, channelId: channel.channelId }
    }
  }
  catch {
    // 网络异常只通知窗口复查，不携带消息内容
    event = { kind: 'sync-needed', serverId: channel.serverId, channelId: channel.channelId }
  }
  if (!isCurrentChannel(session, channel)
    || session.client.confirmedConnection(channel.serverId, channel.channelId) !== connection) {
    return
  }
  if (background && channel.background === background && background.wanted()) {
    if (event.kind === 'message')
      background.receive(event.message)
    else
      background.syncNeeded?.()
  }
  for (const [sender, subscriber] of targets) {
    if (isCurrentSubscriber(channel, sender, subscriber))
      sendIpc(sender, 'pocketRoomBatch', event)
  }
}

function pushBatch(session: RoomSession, batch: Exclude<PocketRoomBatch, { kind: 'sync-needed' }>): void {
  if (!isCurrentSession(session))
    return
  if (batch.kind === 'message') {
    void pushMessage(session, batch).catch(() => {
      debug('[pocket-room-qchat] 无法确认房间权限，已丢弃实时消息')
    })
    return
  }
  // 状态事件属于会话级，切房「先订新房再退旧房」期间同一窗口会在两个频道下出现，去重后只发一次
  const targets = new Set<WebContents>()
  for (const channel of session.channels.values()) {
    // 前后台共用的频道由协议层直接恢复，不会经过纯后台频道的 lost 回调。
    if (batch.status !== 'connecting')
      channel.background?.connectionChanged?.(batch.status === 'connected')
    for (const subscriber of channel.subscribers.keys()) {
      if (!subscriber.isDestroyed())
        targets.add(subscriber)
    }
  }
  for (const subscriber of targets)
    sendIpc(subscriber, 'pocketRoomBatch', batch)
}

/** 摘掉窗口在该频道的订阅与 destroyed 钩子；不在订阅表返回 false（钩子与显式退订可能先后到达） */
function detachSubscriber(channel: ChannelState, sender: WebContents): boolean {
  const subscriber = channel.subscribers.get(sender)
  if (!subscriber)
    return false
  channel.subscribers.delete(sender)
  sender.removeListener('destroyed', subscriber.onDestroyed)
  return true
}

/** 摘除某窗口对某频道的订阅（含 destroyed 钩子）；无剩余订阅者即退订，连接上无剩余频道即销毁 */
async function leaveChannel(session: RoomSession, key: string, sender: WebContents): Promise<void> {
  const channel = session.channels.get(key)
  if (!channel || !detachSubscriber(channel, sender))
    return
  releaseUnusedChannel(session, key, channel)
}

function releaseUnusedChannel(session: RoomSession, key: string, channel: ChannelState): void {
  if (channel.subscribers.size || channel.background || session.channels.get(key) !== channel)
    return
  session.channels.delete(key)
  // 退订请求不阻塞 leave：服务端偶发不回退订响应，等待会卡住后续切房的 enter；
  // 请求本身在 unsubscribeChannel 内部吞掉失败，连接销毁时未完成请求也会随之作废
  void session.client.unsubscribeChannel(channel.serverId, channel.channelId)
  if (session.channels.size === 0 && session.leases === 0) {
    clearIdleTimer(session)
    session.client.destroy()
    // 身份守卫：登出重登后旧会话的钩子可能晚到，不能顺手删掉同账号的新会话
    if (sessions.get(session.accid) === session)
      sessions.delete(session.accid)
    debug('[pocket-room-qchat] 无剩余订阅，连接已断开')
  }
}

/** 进房时预热本频道冷却（cdTime）：不阻塞进房，失败静默按本地下限走 */
function primeChannelCooldown(channel: ChannelState): void {
  void inspectRoomChannel(channel.channelId).then((state) => {
    if (state.status !== 'ok')
      return
    const cdMs = (state.permission.cdTime ?? 0) * 1000
    if (cdMs > channel.cooldownMs)
      channel.cooldownMs = cdMs
  }).catch((error) => {
    debug(`[pocket-room-qchat] 拉取发言冷却失败，按本地下限处理：${error instanceof Error ? error.message : String(error)}`)
  })
}

/** 销毁一个账号会话：摘掉所有订阅者钩子并通知其他窗口，随后销毁连接、移出会话表 */
function discardSession(session: RoomSession, except?: WebContents, message = '房间连接已重置，请重试'): void {
  for (const channel of session.channels.values()) {
    channel.background?.lost()
    for (const [subscriber, { onDestroyed }] of channel.subscribers) {
      subscriber.removeListener('destroyed', onDestroyed)
      if (message && subscriber !== except && !subscriber.isDestroyed())
        sendIpc(subscriber, 'pocketRoomBatch', { kind: 'status', status: 'disconnected', message })
    }
  }
  session.channels.clear()
  clearIdleTimer(session)
  session.client.destroy()
  if (sessions.get(session.accid) === session)
    sessions.delete(session.accid)
}

/**
 * 进房：确保当前账号的 QChat 会话存在、连接就绪、频道已订阅；
 * 连接状态经 pocketRoomBatch 送达，失败返回 !ok 与原因，不抛给渲染层。
 * forceReconnect=true：仅允许重建未共享的连接。
 * preferVisitor=true：本地关注 / 临时房间按官方客户端口径优先访客订阅（25/9）。
 */
export async function handleRoomQChatEnter(
  serverId: string,
  channelId: string,
  sender: WebContents,
  forceReconnect = false,
  preferVisitor = false,
  readOnly = false,
): Promise<PocketRoomQChatEnterResult> {
  // 本次登记（新建的频道条目 / 订阅者）：失败时只回滚本次改动，别动调用前已存在的订阅
  let enteredChannel: ChannelState | null = null
  let subscriber: RoomSubscriber | undefined
  let addedSubscriber = false
  let previousSubscriber: RoomSubscriber | undefined
  let session: RoomSession | null = null
  try {
    if (sender.isDestroyed())
      return { ok: false, message: '窗口已关闭' }
    const auth = currentLogin()
    const existing = activeSession(auth)
    // 兼容旧窗口的强制重连请求。凭据查询期间也可能有其他窗口或后台订阅加入。
    const shared = () => existing && ((existing.client.connected && existing.leases > 0)
      || [...existing.channels.values()].some(channel =>
        channel.background || [...channel.subscribers.keys()].some(win => win !== sender)))
    if (existing && (!forceReconnect || shared())) {
      session = existing
    }
    else {
      const credentials = await roomCredentials(auth)
      if (sender.isDestroyed())
        return { ok: false, message: '窗口已关闭' }
      // 强制重建只丢弃调用时的旧连接，不误杀并发进房已建好的新连接。
      if (existing && isCurrentSession(existing) && !shared())
        discardSession(existing, sender)
      session = sessionForCredentials(auth, credentials)
    }
    const key = channelKey(serverId, channelId)
    const client = session.client
    let channel = session.channels.get(key)
    if (!channel) {
      channel = { serverId, channelId, subscribers: new Map(), lastSentAt: 0, cooldownMs: 0, subscribing: null }
      session.channels.set(key, channel)
    }
    // 已有频道订阅（或即将订阅）：历史查询留下的空闲回收定时器作废
    clearIdleTimer(session)
    enteredChannel = channel
    // 先登记订阅者再连接：连接过程的状态事件才能送到这个窗口
    subscriber = channel.subscribers.get(sender)
    if (!subscriber || subscriber.readOnly !== readOnly) {
      previousSubscriber = subscriber
      if (subscriber)
        detachSubscriber(channel, sender)
      const onDestroyed = () => {
        void leaveChannel(session!, key, sender)
      }
      subscriber = { onDestroyed, readOnly }
      channel.subscribers.set(sender, subscriber)
      sender.once('destroyed', onDestroyed)
      addedSubscriber = true
    }

    if (!client.connected || client.isRestoring() || session.connecting) {
      pushBatch(session, { kind: 'status', status: 'connecting' })
      await connectSession(session)
    }
    if (!isCurrentChannel(session, channel) || !isCurrentSubscriber(channel, sender, subscriber))
      throw new Error('房间连接已变更，请重试')
    await ensureSubscribed(session, channel, preferVisitor)
    if (!client.confirmedConnection(serverId, channelId) || !isCurrentChannel(session, channel)
      || !isCurrentSubscriber(channel, sender, subscriber)) {
      throw new Error('房间连接已变更，请重试')
    }
    if (!readOnly) {
      // 订阅前发出的首页仍可返回给原调用方，但不能充当窗口加入后的补查。
      detachPendingRoomPages(serverId, channelId)
      auth.revoked.get(sender)?.delete(channelId)
      primeChannelCooldown(channel)
    }
    return { ok: true }
  }
  catch (error) {
    // 只回滚本次登记：同模式原有订阅保持不动；模式切换失败时恢复旧订阅（连同 destroyed 钩子）。
    // 空频道条目 / 刚建且已无频道的会话才一并清理。
    if (session && enteredChannel) {
      const key = channelKey(serverId, channelId)
      if (session.channels.get(key) === enteredChannel && addedSubscriber
        && enteredChannel.subscribers.get(sender) === subscriber) {
        detachSubscriber(enteredChannel, sender)
        if (previousSubscriber) {
          enteredChannel.subscribers.set(sender, previousSubscriber)
          sender.once('destroyed', previousSubscriber.onDestroyed)
        }
        else if (enteredChannel.subscribers.size === 0 && !enteredChannel.background) {
          session.channels.delete(key)
          void session.client.unsubscribeChannel(serverId, channelId)
        }
      }
    }
    // 空频道会话一律销毁，不看 client.connected：连接成功但订阅失败时不保留空转连接
    const sessionDestroyed = !!session && sessions.get(session.accid) === session && session.channels.size === 0 && session.leases === 0
    if (sessionDestroyed) {
      session!.client.destroy()
      sessions.delete(session!.accid)
    }
    const message = error instanceof Error ? error.message : String(error)
    debug(`[pocket-room-qchat] 进入房间连接失败：${serverId}/${channelId} ${message}`)
    return { ok: false, message }
  }
}

/** 离开房间频道：退订；无剩余订阅者时断开连接（切房先订新房再退旧房，见文件头） */
export async function handleRoomQChatLeave(serverId: string, channelId: string, sender: WebContents): Promise<void> {
  const key = channelKey(serverId, channelId)
  for (const session of sessions.values()) {
    const channel = session.channels.get(key)
    if (!channel || !channel.subscribers.has(sender))
      continue
    await leaveChannel(session, key, sender)
    return
  }
}

/** 前后台共享在途请求，包括建连期间两个入口同时进入同一频道的情形。 */
function ensureSubscribed(session: RoomSession, channel: ChannelState, visitor: boolean): Promise<void> {
  if (channel.subscribed && session.client.confirmedConnection(channel.serverId, channel.channelId))
    return Promise.resolve()
  if (channel.subscribing)
    return channel.subscribing
  const { serverId, channelId } = channel
  const key = channelKey(serverId, channelId)
  channel.subscribing = session.client.subscribeChannel(serverId, channelId, visitor).then(() => {
    if (!session.channels.has(key))
      void session.client.unsubscribeChannel(serverId, channelId)
    channel.subscribed = true
  }).finally(() => {
    channel.subscribing = null
  })
  return channel.subscribing
}

/** 后台只占一个引用，不登记窗口、不预热发言权限，不持有写入能力。 */
export async function watchRoomChannel(serverId: string, channelId: string, visitor: boolean, interest: BackgroundInterest): Promise<() => void> {
  if (!interest.wanted())
    throw new Error('房间提醒已失效')
  const auth = currentLogin()
  let session = activeSession(auth)
  if (!session) {
    if (!auth.credentials && auth.retryAt > Date.now())
      throw new Error('等待房间连接重试')
    const credentials = await roomCredentials(auth).catch((error) => {
      // IM 凭据接口的 HTTP 403 不能被提醒队列识别成该频道拒绝访问。
      throw new Error('获取房间连接凭据失败', { cause: error })
    })
    if (!interest.wanted())
      throw new Error('房间提醒已失效')
    session = sessionForCredentials(auth, credentials)
  }
  else if (!session.client.connected && !session.connecting) {
    // 已断线的会话由协议层重连。后台只等正在进行的建连，不替其它频道抢跑重试。
    throw new Error('等待已有房间连接恢复')
  }
  return withRoomSession(session, async () => {
    if (!interest.wanted() || !isCurrentSession(session))
      throw new Error('房间提醒已失效')
    const key = channelKey(serverId, channelId)
    let channel = session.channels.get(key)
    if (!channel) {
      channel = { serverId, channelId, subscribers: new Map(), lastSentAt: 0, cooldownMs: 0, subscribing: null }
      session.channels.set(key, channel)
    }
    channel.background = interest
    const release = () => {
      if (channel.background === interest) {
        delete channel.background
        releaseUnusedChannel(session, key, channel)
      }
    }
    try {
      await ensureSubscribed(session, channel, visitor)
      if (!interest.wanted() || !isCurrentChannel(session, channel) || !session.client.confirmedConnection(serverId, channelId))
        throw new Error('房间提醒已失效')
      return release
    }
    catch (error) {
      release()
      throw error
    }
  })
}

/** 普通历史不建立连接、不进入其他频道，也不借用只读预览的订阅。 */
export async function readSubscribedRoomHistory(serverId: string, channelId: string, endTime: number, excludeMsgId: string, sender: WebContents) {
  const subscription = findSubscription(serverId, channelId, sender)
  if (!subscription || subscription.subscriber.readOnly)
    return null
  const query = normalizeRoomQChatHistoryQuery({ serverId, channelId, endTime, excludeMsgId, limit: 50 })
  const state = await inspectChannel(subscription.channel)
  subscription.assertCurrent()
  if (state?.status === 'gated' && isGateDenied(state.gate))
    throw new Error('暂无权限访问该频道')
  if (state?.status !== 'ok' || state.closed)
    return null
  const page = await requestRoomHistory(subscription.session.client, query, 3500)
  subscription.assertCurrent()
  if (page.nextTime > 0 && page.nextTime < 1e12)
    page.nextTime *= 1000
  return page
}

/** 记录本次订阅对象，防止同一窗口退房重进后复用旧的在途响应；发送/历史仅认调用窗口自己的订阅 */
function findSubscription(serverId: string, channelId: string, sender: WebContents) {
  const key = channelKey(serverId, channelId)
  for (const session of sessions.values()) {
    const channel = session.channels.get(key)
    if (!channel || channel.subscribing || session.generation !== getSessionGeneration())
      continue
    const subscriber = channel.subscribers.get(sender)
    const connection = session.client.confirmedConnection(serverId, channelId)
    if (connection && subscriber && !sender.isDestroyed() && isCurrentChannel(session, channel)) {
      return {
        session,
        channel,
        subscriber,
        assertCurrent() {
          if (session.client.confirmedConnection(serverId, channelId) !== connection
            || !isCurrentChannel(session, channel) || !isCurrentSubscriber(channel, sender, subscriber)) {
            throw new Error('房间连接已变更，请重新进入房间')
          }
        },
      }
    }
  }
  return null
}

/**
 * 在房间频道发言：冷却 = max(1.5s, 服务端 cdTime)；目标频道必须由发起窗口正常订阅且当前连接确认。
 * 返回的**发送回显**由入参补全（ACK 只回 ID 与时刻），渲染层按 msgIdClient 与推送 / HTTP 回包三源去重。
 */
export async function sendRoomMessage(
  serverId: string,
  channelId: string,
  sender: WebContents,
  text: string,
  reply?: PocketRoomReplyTarget,
): Promise<PocketRoomSendResult> {
  const subscription = findSubscription(serverId, channelId, sender)
  if (!subscription)
    throw new Error('房间连接已失效，请重新进入房间')
  if (subscription.subscriber.readOnly)
    throw new Error('只读预览不允许此操作')
  const { session, channel } = subscription
  const now = Date.now()
  // cdTime 是服务端真正的限流窗口（常规房间 10s），只按本地下限放行等于把拒绝留给服务端
  const cooldownMs = Math.max(SEND_INTERVAL_MS, channel.cooldownMs)
  const waitMs = channel.lastSentAt + cooldownMs - now
  if (channel.lastSentAt > 0 && waitMs > 0)
    throw new Error(`发送太快，请 ${Math.ceil(waitMs / 1000)} 秒后再试`)
  // 发言资料（ext.user）首次发送时才拉取并缓存：level / roleId 只有 reload 接口才给
  const profile = await getRoomSenderProfile()
  // 等待资料期间若切换账号，长连接已被 reset 掉：不能用旧会话继续发消息
  if (!isCurrentSession(session))
    throw new Error('登录状态已变更，请重新进入房间')
  subscription.assertCurrent()
  const state = await inspectChannel(channel, true)
  subscription.assertCurrent()
  if (!state || state.status !== 'ok') {
    const message = state?.status === 'gated'
      ? state.gate.message
      : state?.status === 'missing'
        ? state.message
        : ''
    throw new Error(message || '无法确认房间访问权限')
  }
  if (!state.permission.sendText)
    throw new Error('当前房间禁止发言')
  // 房间内生效装扮：传 starId=房间所属成员 ownerId，由服务端按「房间专属 > 通用 > 默认」解析；
  // 接口成功时以返回的生效值为准（空串代表未佩戴/默认，不回落旧缓存）；仅查询失败或无 starId（null）时回落全局与 room/info。
  // 回复消息与塞纳河 APK（sendReplyTextMsg）对齐，bubbleId 固定为 '0'。
  const dressUp = await getRoomEffectiveDressUp(state.meta.ownerId)
  if (!isCurrentSession(session))
    throw new Error('登录状态已变更，请重新进入房间')
  subscription.assertCurrent()
  const effectiveProfile = dressUp !== null
    ? { ...profile, pfUrl: dressUp.avatarFrame }
    : profile
  const effectiveBubbleId = reply
    ? '0'
    : dressUp !== null
      ? dressUp.bubbleId || '0'
      : state.meta.bubbleId
  const input = buildRoomSendInput({
    serverId,
    channelId,
    text,
    reply,
    profile: effectiveProfile,
    bubbleId: effectiveBubbleId,
  })
  // 在拉取资料后、即将发出前记录冷却起点，避免资料请求耗时挤占服务端 cdTime 窗口
  channel.lastSentAt = Date.now()
  try {
    const result = await session.client.sendMessage(input)
    debug(`[pocket-room-qchat] 已发送：${channelKey(serverId, channelId)} msgIdClient=${result.msgIdClient}`)
    return {
      msgIdClient: result.msgIdClient,
      msgIdServer: result.msgIdServer,
      time: result.time,
      message: {
        serverId,
        channelId,
        fromAccount: session.accid,
        fromClientType: 0,
        fromNick: profile.nickname,
        type: input.type === 'custom' ? 100 : 0,
        body: input.body || '',
        attachment: input.attachment || '',
        ext: input.ext,
        msgIdClient: result.msgIdClient,
        msgIdServer: result.msgIdServer,
        time: result.time,
      },
    }
  }
  catch (error) {
    // 失败清零冷却：网络抖动不该让用户干等一整个 cdTime
    channel.lastSentAt = 0
    throw error
  }
}

export interface RoomQChatClientLeaseOptions {
  /** 任务结束且无频道订阅时的空闲销毁延迟（毫秒）；0 / 缺省 = 立即销毁 */
  idleDestroyMs?: number
  /** 建连失败回调（仅 connect 阶段）；调用方据此识别认证失效 */
  onConnectError?: (error: unknown) => void
}

/**
 * 以临时租约使用账号 QChat 会话：复用已有连接（避免同账号多连接互踢），
 * 无频道订阅时连接由任务租约保护，释放后再按 idleDestroyMs 空闲回收。
 * 供开发调试/诊断类临时请求复用会话，不携带业务语义。
 */
export async function withRoomQChatClient<T>(
  credentials: PocketImCredentials,
  task: (client: NimQChatClient) => Promise<T>,
  options: RoomQChatClientLeaseOptions = {},
): Promise<T> {
  return withRoomSession(sessionForCredentials(currentLogin(), credentials), task, options)
}

async function withRoomSession<T>(
  session: RoomSession,
  task: (client: NimQChatClient) => Promise<T>,
  options: RoomQChatClientLeaseOptions = {},
): Promise<T> {
  clearIdleTimer(session)
  session.leases += 1
  const client = session.client
  try {
    if (!client.connected || client.isRestoring() || session.connecting)
      await connectSession(session, options.onConnectError)
    return await task(client)
  }
  finally {
    session.leases = Math.max(0, session.leases - 1)
    if (sessions.get(session.accid) === session) {
      scheduleIdleDestroy(
        session,
        session.accid,
        client.connected && options.idleDestroyMs !== undefined ? options.idleDestroyMs : 0,
      )
    }
  }
}

/** 登录态变更（登出 / token 失效）时断开全部会话并告知订阅者；应用退出走 cleanupRoomQChatSessions（没必再发 IPC） */
export function resetRoomQChatSessions(): void {
  login = undefined
  for (const session of [...sessions.values()]) {
    pushBatch(session, { kind: 'status', status: 'disconnected', message: '登录状态已变更，请重新进入房间' })
    discardSession(session, undefined, '')
  }
}

/** 应用退出前清理全部会话；由 app.ts 的 before-quit 显式调用 */
export function cleanupRoomQChatSessions(): void {
  login = undefined
  for (const session of sessions.values()) {
    clearIdleTimer(session)
    session.client.destroy()
  }
  sessions.clear()
}
