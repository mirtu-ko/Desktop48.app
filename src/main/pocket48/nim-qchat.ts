/**
 * 网易云信圈组（QChat）TCP 客户端：成员房间消息的收发。
 *
 * 与聊天室同源不同族，且需要**两条 TCP**：
 * 1. NIM 会话（2/2 登录）：LBS `conf.jsp` 取地址 → 在其上发 24/1 索取 QChat 接入地址；
 * 2. QChat 会话（24/2 登录）：用该地址另建连接 → 订阅频道（正式成员 24/15 优先，
 *    被业务拒绝才退访客：先 25/10 进入 server 再 25/9）→ 收发 24/10 / 24/11。
 * 任一条断开即整体重连（QChat 地址需重新索取）。
 *
 * 身份取自 client-profile.ts 的 `nimIdentity()`，终端类型（属性 3）恒为 AOS。
 * 会话骨架见 nim-session.ts，帧 / 属性表 / RC4 原语见 nim-common.ts。
 */
import type { NimClientIdentity } from './client-profile'
import type { WirePacket } from './nim-common'
import type { NimSession, SessionFactory, SessionOptions, TcpAddress } from './nim-session'
import { Buffer } from 'node:buffer'
import { ANDROID_DEVICE } from '@common/android-device'
import { debug } from '../logger'
import { pocketDeviceId } from './client-profile'
import {
  decodeProperties,
  decodePropertiesAt,
  encodeProperties,
  encodeVarint,
  makePacket,
  readVarint,
  text,
} from './nim-common'
import { CommonlinkSession, LBS_TIMEOUT_MS, parseTcpAddress, protocolError, RECONNECT_MAX_DELAY_MS } from './nim-session'
import { countRoomEvent, roomTraceEnabled } from './room-stats'

// ===== 协议常量 =====

/** NIM LBS（与聊天室的 lbs/chat.jsp 是两个端点；回包取 common.link[0]） */
const NIM_LBS_URL = 'https://lbs.netease.im/lbs/conf.jsp'

const SERVICE_NIM = 2
const CMD_NIM_LOGIN = 2
const SERVICE_QCHAT = 24
const CMD_QCHAT_ADDRESS = 1
const CMD_QCHAT_LOGIN = 2
const CMD_QCHAT_SEND = 10
const CMD_QCHAT_MESSAGE = 11
/** 访客进入/离开 server 25/10 / 25/11、访客订阅 25/9，正式成员订阅 24/15（服务号与指令号都不同） */
const SERVICE_QCHAT_VISITOR = 25
const CMD_ENTER_VISITOR = 10
const CMD_LEAVE_VISITOR = 11
const CMD_SUBSCRIBE_VISITOR = 9
const CMD_SUBSCRIBE_MEMBER = 15

/** 单连接订阅频道数上限 */
const CHANNEL_SUBSCRIBE_LIMIT = 100
/**
 * 订阅请求单独用更短超时：实测偶发服务端不回订阅响应，
 * 等满默认 12s 会让用户长时间卡在「正在连接」；2s 无响应即自动重发一次（新 serial），仍超时交给调用方处理单个频道。
 */
const SUBSCRIBE_TIMEOUT_MS = 2_000

// ===== 传输层形状 =====

/** QChat 消息（推送 24/11 与发送 ACK 共用同一解码；业务归一在渲染层） */
export interface QChatRawMessage {
  serverId: string
  channelId: string
  fromAccount: string
  fromClientType: number
  fromNick: string
  time: number
  /** 0 = 文本，100 = 自定义（回复等，正文在 attachment） */
  type: number
  body: string
  attachment: string
  ext: string
  msgIdClient: string
  msgIdServer: string
}

/** 发送入参：文本走 body（属性 10），自定义（回复）走 attachment（属性 11） */
export interface QChatSendInput {
  serverId: string
  channelId: string
  type: 'text' | 'custom'
  body?: string
  attachment?: string
  ext: string
  msgIdClient: string
}

export interface QChatSendResult {
  msgIdClient: string
  msgIdServer: string
  time: number
}

export interface NimQChatClientOptions {
  appKey: string
  account: string
  token: string
  /** 登录身份（SDK 版本 + 包名），与聊天室同档口径 */
  nim: NimClientIdentity
  onConnected?: () => void
  /** 后台频道交还给限速队列，前台频道仍须恢复成功才能报告 connected。 */
  backgroundOnly?: () => boolean
  deferRestore?: (serverId: string, channelId: string) => boolean
  /** 调用方接管单频道失败，其他频道继续恢复。只有两种身份均被拒才标记 denied。 */
  onRestoreFailed?: (serverId: string, channelId: string, denied: boolean) => boolean
  /** 已进入过的连接断开：开始重连 */
  onDisconnected?: () => void
  onReconnecting?: (attempt: number) => void
  onError?: (error: Error) => void
  /** 致命凭证/认证错误（如 302 Token失效、403 禁止访问、422 账号封禁），自动重连已停止 */
  onFatalAuthError?: (error: Error) => void
  onMessage?: (message: QChatRawMessage) => void
  /** 仅供测试：替换 TCP 会话实现，缺省走 CommonlinkSession（生产不传） */
  sessionFactory?: SessionFactory
}

// ===== 纯函数：报文构造与解码（单测直接断言） =====

/** SDK 版本号 → 人读版本：92012 → 9.20.12，91701 → 9.17.1 */
export function sdkHumanVersion(sdkVersion: number): string {
  const raw = String(sdkVersion)
  if (!/^\d{5}$/.test(raw))
    return raw
  return `${raw[0]}.${Number(raw.slice(1, 3))}.${Number(raw.slice(3))}`
}

/** 云信 Android SDK 9.20.12 的原生 UA 带构建号 `.13893`（来自 nimlib/push/a.smali & qchat/c/a.smali） */
function nimSdkUserAgent(sdkVersion: number): string {
  const human = sdkHumanVersion(sdkVersion)
  return sdkVersion === 92012 ? `Native/${human}.13893` : `Native/${human}`
}

/**
 * NIM 登录包（2/2）：属性 3=终端类型、6=SDK 版本、25=包名即「以哪个客户端身份登录」。
 */
export function buildNimLoginPacket(input: {
  appKey: string
  account: string
  token: string
  deviceId: string
  nim: NimClientIdentity
}): Buffer {
  const human = sdkHumanVersion(input.nim.sdkVersion)
  return makePacket(SERVICE_NIM, CMD_NIM_LOGIN, 1, encodeProperties({
    3: 1,
    4: ANDROID_DEVICE.osVersion,
    6: input.nim.sdkVersion,
    8: 1,
    9: 1,
    13: input.deviceId,
    14: 'WIFI',
    16: 4,
    18: input.appKey,
    19: input.account,
    25: input.nim.packageName,
    27: ANDROID_DEVICE.model,
    28: ANDROID_DEVICE.brand,
    40: human,
    41: 1,
    42: nimSdkUserAgent(input.nim.sdkVersion),
    1000: input.token,
  }))
}

/** QChat 登录包（24/2） */
export function buildQChatLoginPacket(input: {
  appKey: string
  account: string
  token: string
  deviceId: string
  nim: NimClientIdentity
}): Buffer {
  const human = sdkHumanVersion(input.nim.sdkVersion)
  return makePacket(SERVICE_QCHAT, CMD_QCHAT_LOGIN, 1, encodeProperties({
    1: input.appKey,
    2: input.account,
    3: 0,
    4: input.token,
    6: 1,
    8: input.deviceId,
    9: input.nim.sdkVersion,
    10: 1,
    11: nimSdkUserAgent(input.nim.sdkVersion),
    14: human,
    30: ANDROID_DEVICE.osVersion,
    32: input.nim.packageName,
    33: 'WIFI',
    35: 4,
    37: ANDROID_DEVICE.model,
    38: ANDROID_DEVICE.brand,
  }))
}

/**
 * 发送消息属性表：1/2=房间、3=发送者、9=类型（0 文本 / 100 自定义）、10=正文、
 * 11=附件、12=ext、13=客户端消息 ID；3=发送者，20/100-105 为开关位（恒开）。
 */
export function buildQChatMessageProperties(input: QChatSendInput, fromAccount: string): Record<number, string | number> {
  const properties: Record<number, string | number> = {
    1: input.serverId,
    2: input.channelId,
    3: fromAccount,
    9: input.type === 'custom' ? 100 : 0,
    12: input.ext,
    13: input.msgIdClient,
    20: 0,
    21: 'QChat',
    100: 1,
    101: 1,
    102: 1,
    103: 1,
    105: 1,
  }
  if (input.body)
    properties[10] = input.body
  if (input.attachment)
    properties[11] = input.attachment
  return properties
}

/**
 * 订阅 / 退订 body：操作属性 {1: 访客?6:1, 2: 订阅?1:2} + varint(1) + 房间属性 {1: serverId, 2: channelId}。
 */
export function buildQChatSubscriptionBody(serverId: string, channelId: string, visitor: boolean, subscribe: boolean): Buffer {
  if (!/^\d{1,32}$/.test(String(serverId || '')) || !/^\d{1,32}$/.test(String(channelId || '')))
    throw new Error('缺少有效的云信订阅房间 ID')
  return Buffer.concat([
    encodeProperties({ 1: visitor ? 6 : 1, 2: subscribe ? 1 : 2 }),
    encodeVarint(1),
    encodeProperties({ 1: String(serverId), 2: String(channelId) }),
  ])
}

/**
 * 访客进入 server（25/10）body：属性 {1: "[serverId]"}。
 * 官方客户端非好友房间先发 25/10 再发 25/9；直接 25/9 会被部分 server 拒掉。
 */
export function buildQChatEnterVisitorBody(serverId: string): Buffer {
  if (!/^\d{1,32}$/.test(String(serverId || '')))
    throw new Error('缺少有效的云信订阅房间 ID')
  return encodeProperties({ 1: `[${String(serverId)}]` })
}

/**
 * 25/10 回包：长度前缀 UTF-8 字符串（JSON 数组，未进入的 serverId 列表）。
 * 空回包 / 解析失败按无失败处理，由后续 25/9 的失败清单兜底。
 */
export function decodeQChatEnterVisitorFailures(body: Buffer): string[] {
  if (!body.length)
    return []
  let payload = body.toString('utf8')
  const length = readVarint(body)
  if (length && length.size + length.value <= body.length) {
    const decoded = body.subarray(length.size, length.size + length.value).toString('utf8')
    if (decoded.trimStart().startsWith('['))
      payload = decoded
  }
  try {
    const parsed: unknown = JSON.parse(payload)
    if (!Array.isArray(parsed))
      return []
    return parsed.map(item => String(item).trim()).filter(Boolean)
  }
  catch {
    return []
  }
}

/** 24/1 回包解析：varint(数量) + N × (varint(len) + bytes) 的字符串数组 */
export function decodeQChatStringArray(body: Buffer): string[] {
  const count = readVarint(body)
  if (!count || count.value > 100)
    return []
  const list: string[] = []
  let offset = count.size
  for (let index = 0; index < count.value; index++) {
    const length = readVarint(body, offset)
    if (!length)
      break
    offset += length.size
    if (offset + length.value > body.length)
      break
    list.push(body.subarray(offset, offset + length.value).toString('utf8'))
    offset += length.value
  }
  return list.filter(item => item.trim())
}

/** 消息属性表 → 传输层消息（推送 24/11、发送 ACK 与调试历史 24/16 共用） */
export function qchatMessageFromProperties(properties: Map<number, Buffer>): QChatRawMessage {
  return {
    serverId: text(properties.get(1)),
    channelId: text(properties.get(2)),
    fromAccount: text(properties.get(3)),
    fromClientType: Number(text(properties.get(4)) || 0),
    fromNick: text(properties.get(6)),
    time: Number(text(properties.get(7)) || 0),
    type: Number(text(properties.get(9)) || 0),
    body: text(properties.get(10)),
    attachment: text(properties.get(11)),
    ext: text(properties.get(12)),
    msgIdClient: text(properties.get(13)),
    msgIdServer: text(properties.get(14)),
  }
}

export function normalizeQChatMessage(body: Buffer): QChatRawMessage {
  return qchatMessageFromProperties(decodeProperties(body))
}

/**
 * 订阅回包里的失败频道（按 Pocket48 7.1.44 内嵌 QChat SDK 的真实格式）：
 * - 25/9（访客订阅，qchat/d/c/df）：varint failedCount + failedCount × 属性表 {1: serverId, 2: channelId}
 * - 24/15（成员订阅，qchat/d/c/dg）：varint unreadCount + unreadCount × 未读属性表，
 *   随后可选 varint failedCount + failedCount × 属性表 {1: serverId, 2: channelId}
 * 空回包 / 截断返回已解析到的失败项（解不出视为无失败）。
 */
export function readSubscribeFailures(body: Buffer, visitor: boolean): string[] {
  const failed: string[] = []
  let offset = 0
  const readCount = (): number | null => {
    const count = readVarint(body, offset)
    if (!count || count.value > 1000)
      return null
    offset += count.size
    return count.value
  }
  const skipEntries = (count: number): boolean => {
    for (let index = 0; index < count; index++) {
      const table = decodePropertiesAt(body, offset)
      if (!table)
        return false
      offset = table.next
    }
    return true
  }
  const readFailedEntries = (count: number): void => {
    for (let index = 0; index < count; index++) {
      const table = decodePropertiesAt(body, offset)
      if (!table)
        return
      offset = table.next
      const channelId = text(table.properties.get(2))
      if (channelId)
        failed.push(channelId)
    }
  }

  if (visitor) {
    const failedCount = readCount()
    if (failedCount === null)
      return []
    readFailedEntries(failedCount)
    return failed
  }

  const unreadCount = readCount()
  if (unreadCount === null)
    return []
  if (!skipEntries(unreadCount))
    return []
  if (offset >= body.length)
    return []
  const failedCount = readCount()
  if (failedCount === null)
    return []
  readFailedEntries(failedCount)
  return failed
}

// ===== 内部工具 =====

/** NIM LBS 取接入地址（回包 common.link[0]，旧形态 link[0] 兼容） */
async function requestNimAddress(appKey: string, account: string, sdkVersion: number): Promise<TcpAddress> {
  const url = new URL(NIM_LBS_URL)
  url.search = new URLSearchParams({
    k: appKey,
    id: account,
    v: String(sdkVersion),
    tp: '1',
    dt: '0',
  }).toString()
  const response = await fetch(url, { signal: AbortSignal.timeout(LBS_TIMEOUT_MS) })
  if (!response.ok)
    throw new Error(`获取云信地址失败（HTTP ${response.status}）`)
  const result = await response.json() as { common?: { link?: unknown }, link?: unknown }
  const raw = Array.isArray(result.common?.link) ? result.common.link[0] : (Array.isArray(result.link) ? result.link[0] : '')
  return parseTcpAddress(String(raw || '').trim())
}

// ===== 客户端：两条会话 + 订阅表 + 断线整体重连 =====

interface ChannelSubscription {
  connection: symbol
  serverId: string
  channelId: string
  visitor: boolean
}

class SubscriptionDenied extends Error {
  readonly code = 403
}

export class NimQChatClient {
  connected = false

  private options: NimQChatClientOptions
  private nimSession: NimSession | null = null
  private qchatSession: NimSession | null = null
  /** 恢复清单会跨连接保留，只有当前连接确认过的订阅才可用。 */
  private connection = Symbol('QChat connection')
  /** 已订阅频道：断线重连后按此表恢复 */
  private subscriptions = new Map<string, ChannelSubscription>()
  /** 当前 QChat 连接上已 25/10 进入访客态的 serverId（连接重建即清空） */
  private visitorServers = new Set<string>()
  private stopped = true
  private restoring = false
  private everConnected = false
  private connectPromise: Promise<void> | null = null
  /** 建连代际：destroy / 会话关闭 / 新一次 connect 使旧 establish 作废，迟到结果不得发布 connected */
  private generation = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0

  constructor(options: NimQChatClientOptions) {
    this.options = options
  }

  /** 仅当前连接上确认过的订阅返回 connection 标识；重连恢复中 / 旧连接的订阅不算 */
  confirmedConnection(serverId: string, channelId: string): symbol | undefined {
    const subscription = this.subscriptions.get(channelKey(serverId, channelId))
    return this.connected && !this.restoring && subscription?.connection === this.connection ? this.connection : undefined
  }

  /** 重连后是否仍在恢复旧订阅（此时 connected 已置位，但整体尚未对外就绪） */
  isRestoring(): boolean {
    return this.restoring
  }

  /** 建立双会话并恢复订阅；已在连/已连则复用在途 Promise */
  connect(): Promise<void> {
    if (this.connectPromise)
      return this.connectPromise
    if (!this.stopped && this.connected)
      return Promise.resolve()
    this.stopped = false
    const generation = ++this.generation
    const tracked = this.establish(generation).finally(() => {
      if (this.connectPromise === tracked)
        this.connectPromise = null
    })
    this.connectPromise = tracked
    return tracked
  }

  /**
   * 订阅频道：默认优先正式成员订阅（24/15）；preferVisitor=true 时优先访客订阅（25/9）。
   * 首选身份被业务拒绝才回退另一种身份。
   * APK 证据：官方客户端按 JumpResp.isFriend() 选择订阅身份——口袋账号已关注/好友走
   * subscribeChannel 成员订阅，非好友（本地关注 / 临时房间）才走 subscribeChannelAsVisitor。
   */
  async subscribeChannel(serverId: string, channelId: string, preferVisitor = false): Promise<void> {
    if (!this.connected || !this.qchatSession)
      throw new Error('房间连接已断开')
    const key = channelKey(serverId, channelId)
    const connection = this.connection
    const session = this.qchatSession
    if (this.subscriptions.size >= CHANNEL_SUBSCRIBE_LIMIT && !this.subscriptions.has(key))
      throw new Error('云信频道订阅数已达上限')
    const previous = this.subscriptions.get(key)
    const assertSameConnection = (): void => {
      if (previous && this.subscriptions.get(key) !== previous)
        throw new Error('房间订阅已变更')
      if (this.stopped || !this.connected || this.connection !== connection || this.qchatSession !== session)
        throw new Error('房间连接已断开')
    }
    let visitor = preferVisitor
    try {
      await this.requestSubscribe(serverId, channelId, visitor)
    }
    catch (error) {
      assertSameConnection()
      if (!isSubscribeRejected(error))
        throw error
      debug(`[nim-qchat] ${preferVisitor ? '访客' : '成员'}订阅被拒，退${preferVisitor ? '成员' : '访客'}订阅：${key}`)
      visitor = !preferVisitor
      try {
        await this.requestSubscribe(serverId, channelId, visitor)
      }
      catch (fallback) {
        if (error.code === 403 && isSubscribeRejected(fallback) && fallback.code === 403)
          throw new SubscriptionDenied(fallback instanceof Error ? fallback.message : '订阅房间频道被拒（403）', { cause: fallback })
        throw fallback
      }
    }
    assertSameConnection()
    this.subscriptions.set(key, { serverId, channelId, visitor, connection })
    debug(`[nim-qchat] 订阅成功：${key}（${visitor ? '访客' : '成员'}）`)
  }

  /** 退订频道：失败不抛（连接断开时退订本无意义），仅从订阅表摘除；同 server 无剩余访客订阅时顺带 25/11 释放游客名额 */
  async unsubscribeChannel(serverId: string, channelId: string): Promise<void> {
    const key = channelKey(serverId, channelId)
    const subscription = this.subscriptions.get(key)
    this.subscriptions.delete(key)
    if (!subscription || !this.connected || !this.qchatSession)
      return
    const session = this.qchatSession
    const shouldLeaveServer = subscription.visitor
      && ![...this.subscriptions.values()].some(other => other.visitor && other.serverId === serverId)
    try {
      await session.request(
        subscription.visitor ? SERVICE_QCHAT_VISITOR : SERVICE_QCHAT,
        subscription.visitor ? CMD_SUBSCRIBE_VISITOR : CMD_SUBSCRIBE_MEMBER,
        buildQChatSubscriptionBody(serverId, channelId, subscription.visitor, false),
        '退订房间频道失败',
      )
    }
    catch (error) {
      debug(`[nim-qchat] 退订失败（忽略）：${key} ${error instanceof Error ? error.message : error}`)
    }
    if (shouldLeaveServer && this.visitorServers.has(serverId))
      await this.leaveServerAsVisitor(serverId, session)
  }

  /** 通用属性表请求：按指定 service/command 发送属性表，返回原始回包体（业务语义由调用方解码） */
  async requestService(
    serviceId: number,
    commandId: number,
    properties: Record<number, string | number>,
    failureMessage: string,
    timeoutMs?: number,
  ): Promise<Buffer> {
    if (!this.connected || !this.qchatSession)
      throw new Error('房间连接已断开')
    const response = await this.qchatSession.request(
      serviceId,
      commandId,
      encodeProperties(properties),
      failureMessage,
      timeoutMs,
    )
    return response.body
  }

  /** 发送消息（24/10）；ACK 里带回服务端消息 ID 与时刻 */
  async sendMessage(input: QChatSendInput): Promise<QChatSendResult> {
    if (!this.connected || !this.qchatSession)
      throw new Error('房间连接已断开')
    const response = await this.qchatSession.request(
      SERVICE_QCHAT,
      CMD_QCHAT_SEND,
      encodeProperties(buildQChatMessageProperties(input, this.options.account)),
      '发送房间消息失败',
    )
    const acknowledged = response.body.length ? normalizeQChatMessage(response.body) : null
    return {
      msgIdClient: acknowledged?.msgIdClient || input.msgIdClient,
      msgIdServer: acknowledged?.msgIdServer || '',
      time: acknowledged?.time || Date.now(),
    }
  }

  destroy(): void {
    this.stopped = true
    this.generation += 1
    this.connectPromise = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.subscriptions.clear()
    this.destroySessions()
  }

  /** 建会话：生产走真实 TCP（CommonlinkSession），测试可经 options.sessionFactory 注入假会话 */
  private createSession(options: SessionOptions): NimSession {
    return this.options.sessionFactory ? this.options.sessionFactory(options) : new CommonlinkSession(options)
  }

  private isCurrentAttempt(generation: number): boolean {
    return !this.stopped && generation === this.generation
  }

  /** 只清理本次尝试自己的会话：旧尝试迟到收尾时不能误杀新代际已建立的连接 */
  private releaseOwnedSessions(nimSession: NimSession | null, qchatSession: NimSession | null): void {
    nimSession?.destroy()
    qchatSession?.destroy()
    if (this.nimSession === nimSession)
      this.nimSession = null
    if (this.qchatSession === qchatSession)
      this.qchatSession = null
  }

  /**
   * 双会话建立 + 订阅恢复；任一步失败即整体作废（静默清理，不触发重连）。
   * 登录身份恒为 AOS（属性 3 = 1，见 buildNimLoginPacket）。
   */
  private async establish(generation: number): Promise<void> {
    const { appKey, account, token, nim } = this.options
    if (!appKey || !account || !token)
      throw new Error('缺少云信 AppKey、账号或令牌')
    if (!this.isCurrentAttempt(generation))
      return
    this.destroySessions()
    let nimSession: NimSession | null = null
    let qchatSession: NimSession | null = null
    try {
      const address = await requestNimAddress(appKey, account, nim.sdkVersion)
      if (!this.isCurrentAttempt(generation)) {
        this.releaseOwnedSessions(nimSession, qchatSession)
        return
      }
      const deviceId = pocketDeviceId()

      nimSession = this.createSession({
        address,
        loginPacket: buildNimLoginPacket({ appKey, account, token, deviceId, nim }),
        loginServiceId: SERVICE_NIM,
        loginCommandId: CMD_NIM_LOGIN,
        loginLabel: 'NIM',
        onPacket: (packet) => {
          if (roomTraceEnabled())
            debug(`[nim-qchat] NIM 帧 s=${packet.serviceId} c=${packet.commandId} code=${packet.resultCode}`)
        },
        onClose: session => this.handleSessionClose(session),
      })
      this.nimSession = nimSession
      await nimSession.connect()
      if (!this.isCurrentAttempt(generation)) {
        this.releaseOwnedSessions(nimSession, qchatSession)
        return
      }

      // NIM 会话上索取 QChat 接入地址，再建第二条连接
      const addressResponse = await nimSession.request(
        SERVICE_QCHAT,
        CMD_QCHAT_ADDRESS,
        encodeProperties({ 1: 0 }),
        '获取 QChat 地址失败',
      )
      if (!this.isCurrentAttempt(generation)) {
        this.releaseOwnedSessions(nimSession, qchatSession)
        return
      }
      const qchatAddresses = decodeQChatStringArray(addressResponse.body)
      if (!qchatAddresses.length)
        throw new Error('云信没有返回 QChat 连接地址')

      const qchatAddress = qchatAddresses[this.reconnectAttempt % qchatAddresses.length]
      qchatSession = this.createSession({
        address: parseTcpAddress(qchatAddress),
        loginPacket: buildQChatLoginPacket({ appKey, account, token, deviceId, nim }),
        loginServiceId: SERVICE_QCHAT,
        loginCommandId: CMD_QCHAT_LOGIN,
        loginLabel: 'QChat',
        onReceiveBytes: bytes => countRoomEvent('qchatReceivedBytes', bytes),
        onPacket: (packet) => {
          if (packet.serviceId !== SERVICE_QCHAT || packet.commandId !== CMD_QCHAT_MESSAGE || !packet.body.length)
            return
          countRoomEvent('pushFrames')
          countRoomEvent('pushBodyBytes', packet.body.length)
          // 推送帧的 serial 是「会不会撞上在途请求」的唯一实测证据（正常应为 0 或独立序列）
          if (roomTraceEnabled())
            debug(`[nim-qchat] 推送 24/11 serial=${packet.serial}`)
          try {
            this.options.onMessage?.(normalizeQChatMessage(packet.body))
          }
          catch (error) {
            this.reportError(error instanceof Error ? error : new Error(String(error)))
          }
        },
        onClose: session => this.handleSessionClose(session),
      })
      this.qchatSession = qchatSession
      await qchatSession.connect()
      if (!this.isCurrentAttempt(generation)) {
        this.releaseOwnedSessions(nimSession, qchatSession)
        return
      }

      // 置位必须在恢复订阅之前：subscribeChannel 以 connected 为守卫，晚于循环会让
      // 每条恢复都抛「房间连接已断开」；同时用 restoring 屏蔽恢复期间的 confirmedConnection，
      // 直到全部订阅恢复成功才对外放行。
      this.restoring = this.subscriptions.size > 0
      this.connected = true
      this.everConnected = true

      // 重连后恢复订阅：按上次成功的身份优先恢复，subscribeChannel 内部会更新订阅表
      const restoring = [...this.subscriptions.values()].filter(({ serverId, channelId }) => {
        if (!this.options.deferRestore?.(serverId, channelId))
          return true
        this.subscriptions.delete(channelKey(serverId, channelId))
        return false
      })
      let restored = 0
      let required = restoring.length
      for (const subscription of restoring) {
        if (!this.isCurrentAttempt(generation)) {
          this.releaseOwnedSessions(nimSession, qchatSession)
          return
        }
        const { serverId, channelId, visitor } = subscription
        const key = channelKey(serverId, channelId)
        if (this.subscriptions.get(key) !== subscription) {
          required--
          continue
        }
        try {
          await this.subscribeChannel(serverId, channelId, visitor)
          restored++
        }
        catch (error) {
          if (!this.isCurrentAttempt(generation))
            break
          // 恢复在途时退出或重订的频道，旧回包不能撤掉新的订阅。
          if (this.subscriptions.get(key) !== subscription) {
            required--
            continue
          }
          if (!this.connected || [302, 422].includes((error as { code?: number })?.code ?? 0))
            throw error
          if (this.options.onRestoreFailed?.(serverId, channelId, error instanceof SubscriptionDenied)) {
            this.subscriptions.delete(key)
            required--
            continue
          }
          this.reportError(error instanceof Error ? error : new Error(String(error)))
        }
      }
      if (!this.isCurrentAttempt(generation)) {
        this.releaseOwnedSessions(nimSession, qchatSession)
        return
      }
      // 「已连接」的语义是「订阅可用」：有订阅恢复失败就不能广播 connected，交给退避重连
      if (restored < required)
        throw new Error(`QChat 订阅恢复失败（${restored}/${required}）`)
      this.restoring = false
      this.reconnectAttempt = 0

      // 恢复期间若连接又断了，不再补报
      debug(`[nim-qchat] QChat 已连接：订阅恢复=${restored}/${required}`)
      if (this.connected)
        this.options.onConnected?.()
    }
    catch (error) {
      if (this.isCurrentAttempt(generation))
        this.destroySessions()
      else
        this.releaseOwnedSessions(nimSession, qchatSession)
      throw error
    }
  }

  /** 静默作废两条会话：不走 onClose，因此不会触发重连（建立失败与显式销毁共用） */
  private destroySessions(): void {
    this.connection = Symbol('QChat connection')
    this.connected = false
    this.restoring = false
    this.visitorServers.clear()
    this.nimSession?.destroy()
    this.qchatSession?.destroy()
    this.nimSession = null
    this.qchatSession = null
  }

  /**
   * 任一会话异常断开：整体作废并按退避重连（QChat 地址需重新索取，无法单条续）。
   * 只认当前两条会话的关闭——上一次建立尝试残留的 socket 会在事件循环的任意时刻补到，
   * 放行会连「新会话」一起误杀。
   */
  private handleSessionClose(session: NimSession): void {
    if (session !== this.nimSession && session !== this.qchatSession)
      return
    if (this.stopped)
      return
    // 当前会话已断：作废在途 establish 与共享 Promise，避免旧建连结果回写 connected
    this.generation += 1
    this.connectPromise = null
    this.destroySessions()
    if (!this.everConnected)
      return
    this.options.onDisconnected?.()
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer)
      clearTimeout(this.reconnectTimer)
    const attempt = this.reconnectAttempt + 1
    this.reconnectAttempt = attempt
    const delay = this.options.backgroundOnly?.()
      ? Math.min(300_000, 2000 * 2 ** Math.min(attempt, 8) + Math.random() * 3000)
      : Math.min(RECONNECT_MAX_DELAY_MS, 1000 * 2 ** Math.min(attempt, 5))
    this.options.onReconnecting?.(attempt)
    this.reconnectTimer = setTimeout(() => {
      if (this.stopped)
        return
      // 走 connect 而非直接 establish：进房时的 connect 与此处共用同一 Promise，
      // 不会出现两条 establish 并发互毁会话
      const promise = this.connect()
      const attemptGeneration = this.generation
      promise.catch((error: Error) => {
        if (this.stopped || attemptGeneration !== this.generation)
          return
        this.reportError(error)
        if (isFatalAuthError(error)) {
          this.destroy()
          this.options.onFatalAuthError?.(error)
          return
        }
        this.scheduleReconnect()
      })
    }, delay)
  }

  private async requestSubscribe(serverId: string, channelId: string, visitor: boolean): Promise<void> {
    const session = this.qchatSession
    if (!session)
      throw new Error('房间连接已断开')
    const enteredVisitor = visitor ? await this.enterServerAsVisitor(serverId, session) : false
    const body = buildQChatSubscriptionBody(serverId, channelId, visitor, true)
    const send = () => session.request(
      visitor ? SERVICE_QCHAT_VISITOR : SERVICE_QCHAT,
      visitor ? CMD_SUBSCRIBE_VISITOR : CMD_SUBSCRIBE_MEMBER,
      body,
      '订阅房间频道失败',
      SUBSCRIBE_TIMEOUT_MS,
    )
    let response: WirePacket
    try {
      try {
        response = await send()
      }
      catch (error) {
        // 订阅请求超时（code 0）多为服务端漏回包：同一连接重发一次即可恢复，不当作订阅被拒
        if ((error as { code?: number } | null)?.code !== 0)
          throw error
        debug(`[nim-qchat] 订阅请求超时，自动重试一次：${channelKey(serverId, channelId)}（${visitor ? '访客' : '成员'}）`)
        response = await send()
      }
      if (readSubscribeFailures(response.body, visitor).includes(String(channelId)))
        throw protocolError('订阅房间频道被拒', 403)
    }
    catch (error) {
      // 本次刚通过 25/10 进入 server 但 25/9 未成功：立即 25/11 退出，避免占用 10 个游客名额
      if (enteredVisitor)
        await this.leaveServerAsVisitor(serverId, session)
      throw error
    }
  }

  /**
   * 访客订阅前先进入 server（25/10，按 APK 官方流程）。同连接同 server 只进一次；
   * 返回本次是否新进入了该 server（供 25/9 失败时回滚 25/11）。
   * 回包失败清单命中该 server 视为拒绝，交给 subscribeChannel 回退成员订阅。
   */
  private async enterServerAsVisitor(serverId: string, session: NimSession): Promise<boolean> {
    if (this.visitorServers.has(serverId))
      return false
    const body = buildQChatEnterVisitorBody(serverId)
    const send = () => session.request(
      SERVICE_QCHAT_VISITOR,
      CMD_ENTER_VISITOR,
      body,
      '进入访客房间失败',
      SUBSCRIBE_TIMEOUT_MS,
    )
    let response: WirePacket
    try {
      response = await send()
    }
    catch (error) {
      if ((error as { code?: number } | null)?.code !== 0)
        throw error
      debug(`[nim-qchat] 访客进入 server 超时，自动重试一次：${serverId}`)
      response = await send()
    }
    const failed = decodeQChatEnterVisitorFailures(response.body)
    if (failed.includes(String(serverId))) {
      debug(`[nim-qchat] 访客进入 server 被拒：${serverId} failed=${JSON.stringify(failed)}`)
      throw protocolError('订阅房间频道被拒', 403)
    }
    this.visitorServers.add(serverId)
    debug(`[nim-qchat] 访客进入 server 成功：${serverId}`)
    return true
  }

  /** 退出访客 server（25/11）：释放单个用户最多同时进入 10 个访客 server 的名额，失败静默忽略 */
  private async leaveServerAsVisitor(serverId: string, session: NimSession): Promise<void> {
    if (!this.visitorServers.delete(serverId))
      return
    try {
      await session.request(
        SERVICE_QCHAT_VISITOR,
        CMD_LEAVE_VISITOR,
        buildQChatEnterVisitorBody(serverId),
        '退出访客房间失败',
        SUBSCRIBE_TIMEOUT_MS,
      )
      debug(`[nim-qchat] 访客退出 server 成功：${serverId}`)
    }
    catch (error) {
      debug(`[nim-qchat] 访客退出 server 失败（忽略）：${serverId} ${error instanceof Error ? error.message : error}`)
    }
  }

  private reportError(error: Error): void {
    this.options.onError?.(error)
    debug(`[nim-qchat] ${error.message}`)
  }
}

function channelKey(serverId: string, channelId: string): string {
  return `${serverId}:${channelId}`
}

function isSubscribeRejected(error: unknown): error is { code: number } {
  const code = (error as { code?: number } | null)?.code
  // 首选身份被服务端拒绝时回退另一种身份：除了 403/404，也覆盖其他业务拒绝码；
  // 超时、限流、服务端异常与认证致命码不触发另一种身份的额外请求。
  return typeof code === 'number' && code > 0 && !(code >= 500 && code < 600) && ![302, 408, 422, 429].includes(code)
}

/** 云信不可恢复的认证类致命错误码（302 凭证失效、403 禁止访问、422 账号封禁） */
export const FATAL_AUTH_CODES = new Set([302, 403, 422])

/** 凭证失效 / 不可恢复的认证错误：重试无意义，必须立即停止重连 */
export function isFatalAuthError(error: unknown): boolean {
  if (!error)
    return false
  if (error instanceof Error && error.message.includes('缺少云信'))
    return true
  const code = (error as { code?: number } | null)?.code
  return typeof code === 'number' && FATAL_AUTH_CODES.has(code)
}
