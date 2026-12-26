import type { NimChatroomMessageTrace } from '../src/main/pocket48/nim-chatroom'
import type { WirePacket } from '../src/main/pocket48/nim-common'
import type { NimSession, SessionOptions } from '../src/main/pocket48/nim-session'
import type { PocketRawChatMessage } from '../src/preload/ipc-contract'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChatroomLoginBody, buildChatroomMessageBody, NimChatroomClient } from '../src/main/pocket48/nim-chatroom'
import { decodeProperties, encodeProperties, text } from '../src/main/pocket48/nim-common'
import { normalizePocketChatMessage } from '../src/renderer/src/utils/pocket-chat-message'

/**
 * 聊天室客户端的会话消费行为：消息归一与去重、回执（13/35 走 session.send）、
 * 断线退避重连（重连壳仍在客户端，会话层只报 onClose）、初连失败不内部重试。
 * TCP/握手/心跳属会话层（nim-session.test.ts），这里一律假会话。
 */

vi.mock('../src/main/pocket48/client-profile', () => ({
  pocketDeviceId: () => 'device-for-test',
}))

/** 假会话：deliver 注入 13/7 消息帧，simulateClose 触发 onClose 重连分支 */
class FakeSession implements NimSession {
  connected = false
  destroyed = false
  failConnect = false
  connectGate: Promise<void> | null = null
  sent: Array<{ serviceId: number, commandId: number, body: Buffer }> = []
  /** 收到的请求（13/6 等需要回包的指令）；requestReply 为回包帧体，缺省空体 */
  requests: Array<{ serviceId: number, commandId: number, body: Buffer }> = []
  requestReply: Buffer = encodeProperties({})

  constructor(private options: SessionOptions) {}

  async connect(): Promise<void> {
    if (this.connectGate)
      await this.connectGate
    if (this.failConnect)
      throw new Error('聊天室 登录失败（417）')
    this.connected = true
  }

  async request(serviceId: number, commandId: number, body: Buffer, _failureMessage: string): Promise<WirePacket> {
    this.requests.push({ serviceId, commandId, body })
    return { serviceId, commandId, serial: 0, resultCode: 200, body: this.requestReply }
  }

  send(serviceId: number, commandId: number, body: Buffer): void {
    this.sent.push({ serviceId, commandId, body })
  }

  destroy(): void {
    this.destroyed = true
    this.connected = false
  }

  deliver(body: Buffer): void {
    this.options.onPacket?.({ serviceId: 13, commandId: 7, serial: 0, resultCode: 200, body })
  }

  simulateClose(): void {
    this.connected = false
    this.options.onClose(this)
  }
}

/** 13/7 消息体：属性 1=uuid、2=msgType（0 文本）、3=正文、7=昵称、20=时刻、21=发送者、38=要求回执 */
function messageBody(uuid: string, content: string, needAck = false): Buffer {
  const properties: Record<number, string> = {
    1: uuid,
    2: '0',
    3: content,
    7: `昵称${uuid}`,
    20: '1728000000000',
    21: '10001',
  }
  if (needAck)
    properties[38] = '1'
  return encodeProperties(properties)
}

let sessions: FakeSession[]
let events: string[]

beforeEach(() => {
  sessions = []
  events = []
  vi.useFakeTimers()
  // LBS chat.jsp：客户端建连前的唯一外部依赖
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ link: ['127.0.0.1:9939'] }),
  })))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function createClient(firstSessionFails = false, onMessage?: (message: PocketRawChatMessage) => void, connectGate?: Promise<void>, onMessageTrace?: (trace: NimChatroomMessageTrace) => void): NimChatroomClient {
  return new NimChatroomClient({
    appKey: 'app-key',
    account: 'acc-1',
    token: 'im-token',
    roomId: '12345',
    nim: { sdkVersion: 92012, packageName: 'com.pocket.snh48.activity' },
    sessionFactory: (options) => {
      const session = new FakeSession(options)
      session.failConnect = firstSessionFails && sessions.length === 0
      session.connectGate = connectGate ?? null
      sessions.push(session)
      return session
    },
    onConnected: () => events.push('connected'),
    onDisconnected: () => events.push('disconnected'),
    onReconnecting: attempt => events.push(`reconnecting:${attempt}`),
    onMessage: onMessage ?? (message => events.push(`message:${message.uuid}:${message.text}`)),
    onMessageTrace,
    onError: error => events.push(`error:${error.message}`),
  })
}

describe('nim-chatroom / 会话消费', () => {
  it('公告报文缺少正文时忽略，明确传空串时才撤销', async () => {
    const received: unknown[] = []
    const client = createClient(false, msg => received.push(normalizePocketChatMessage({ ...msg }, '1')?.announcement?.text))
    await client.connect()
    const custom = JSON.stringify({ messageType: 'LIVE_ANNOUNCE', sourceId: 1 })
    sessions[0].deliver(encodeProperties({ 1: 'no', 2: '0', 4: custom }))
    // 编码器会省略空字符串。用零长度字节表示明确存在的空正文。
    sessions[0].deliver(encodeProperties({ 1: 'clear', 2: '0', 3: Buffer.alloc(0), 4: custom }))
    expect(received).toEqual([undefined, ''])
  })

  it('消息归一为 text 视图并按 uuid 去重（长直播不重复上屏）', async () => {
    const client = createClient()
    await client.connect()
    expect(events).toContain('connected')

    sessions[0].deliver(messageBody('u1', '大家好'))
    sessions[0].deliver(messageBody('u1', '大家好'))
    expect(events.filter(item => item.startsWith('message:'))).toEqual(['message:u1:大家好'])
  })

  it('msgType=10（tip）与文本帧一样从属性 3 取正文', async () => {
    const received: PocketRawChatMessage[] = []
    const client = createClient(false, msg => received.push(msg))
    await client.connect()
    sessions[0].deliver(encodeProperties({
      1: 'tip-1',
      2: '10',
      3: '提示正文',
      4: JSON.stringify({ messageType: 'BARRAGE_NORMAL', sourceId: '12345', text: '提示正文' }),
      7: '用户',
      20: '1728000000000',
      21: '10001',
    }))
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ type: 'text', msgType: 10, attach: '提示正文', text: '提示正文' })
    expect(normalizePocketChatMessage({ ...received[0] }, '12345')).toMatchObject({ kind: 'barrage', text: '提示正文' })
  })

  it('收包轨迹覆盖解析失败、正常与重复帧，且保留原始 body', async () => {
    const traces: NimChatroomMessageTrace[] = []
    const received: PocketRawChatMessage[] = []
    const client = createClient(false, msg => received.push(msg), undefined, trace => traces.push(trace))
    await client.connect()

    const badBody = Buffer.from([0xFF, 0x00])
    const body = messageBody('u1', '大家好')
    sessions[0].deliver(badBody)
    sessions[0].deliver(body)
    sessions[0].deliver(body)

    expect(traces.map(trace => trace.status)).toEqual(['decode-error', 'accepted', 'duplicate'])
    expect(traces[0]).toMatchObject({ serviceId: 13, commandId: 7 })
    expect(traces[0].body.equals(badBody)).toBe(true)
    expect(traces[0].error).toBeTruthy()
    expect(traces[1].body.equals(body)).toBe(true)
    expect(traces[1].message?.text).toBe('大家好')
    expect(traces[2].message?.text).toBe('大家好')
    expect(received.map(message => message.text)).toEqual(['大家好'])
  })

  it('属性 38=1 的消息回执 13/35：body 带 uuid 与房间号', async () => {
    const client = createClient()
    await client.connect()

    sessions[0].deliver(messageBody('u2', '收到请回执', true))
    expect(sessions[0].sent).toHaveLength(1)
    const ack = sessions[0].sent[0]
    expect([ack.serviceId, ack.commandId]).toEqual([13, 35])
    const props = decodeProperties(ack.body)
    expect(text(props.get(1))).toBe('u2')
    expect(text(props.get(2))).toBe('12345')
  })

  it('已进入过的会话断开：onDisconnected → 退避 2s 重连，重连后消息照收', async () => {
    const client = createClient()
    await client.connect()
    events.length = 0

    sessions[0].simulateClose()
    expect(events).toEqual(['disconnected', 'reconnecting:1'])
    await vi.advanceTimersByTimeAsync(2000)

    expect(sessions).toHaveLength(2)
    expect(client.connected).toBe(true)
    expect(events).toContain('connected')
    sessions[1].deliver(messageBody('u3', '重连后的消息'))
    expect(events).toContain('message:u3:重连后的消息')
    // 去重环跨会话保留：重连后重放旧 uuid 不再上屏
    sessions[1].deliver(messageBody('u3', '重连后的消息'))
    expect(events.filter(item => item === 'message:u3:重连后的消息')).toHaveLength(1)
  })

  it('迟到的旧会话 onClose 被忽略：新会话已建立，旧连接的回调不触发掉线/重连', async () => {
    const client = createClient()
    await client.connect()
    expect(sessions).toHaveLength(1)

    sessions[0].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(sessions).toHaveLength(2)
    expect(client.connected).toBe(true)
    events.length = 0

    // 旧会话的关闭迟到了（例如已被 destroy 才回调）：只认当前会话，必须静默忽略
    sessions[0].simulateClose()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(events).toEqual([])
    expect(sessions).toHaveLength(2)
    expect(client.connected).toBe(true)
  })

  it('初连失败是终态：connect 拒绝，不内部重试（重连壳只服务已进房）', async () => {
    const client = createClient(true)
    await expect(client.connect()).rejects.toThrow('聊天室 登录失败')
    await vi.advanceTimersByTimeAsync(120_000)

    expect(sessions).toHaveLength(1)
    expect(events.some(item => item.startsWith('reconnecting'))).toBe(false)
  })

  it('destroy 后不再重连', async () => {
    const client = createClient()
    await client.connect()
    sessions[0].simulateClose()
    client.destroy()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(sessions).toHaveLength(1)
    expect(client.connected).toBe(false)
  })

  it('请求聊天室地址期间 destroy：迟到地址回包不再建会话 / 不发布 connected', async () => {
    let releaseFetch!: (value: unknown) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => {
      releaseFetch = resolve
    })))
    const client = createClient()
    const connecting = client.connect()
    await vi.waitFor(() => expect(releaseFetch).toBeTypeOf('function'))

    client.destroy()
    releaseFetch({ ok: true, status: 200, json: async () => ({ link: ['127.0.0.1:9939'] }) })
    await connecting

    expect(sessions).toHaveLength(0)
    expect(client.connected).toBe(false)
    expect(events).not.toContain('connected')
  })

  it('会话 connect 在途 destroy：迟到成功不发布 connected 且会话被销毁', async () => {
    let releaseConnect!: () => void
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    const client = createClient(false, undefined, connectGate)
    const connecting = client.connect()
    await vi.waitFor(() => expect(sessions).toHaveLength(1))

    client.destroy()
    releaseConnect()
    await connecting

    expect(sessions[0].destroyed).toBe(true)
    expect(client.connected).toBe(false)
    expect(events).not.toContain('connected')
  })
})

describe('nim-chatroom / 发送弹幕', () => {
  /** 发送者特征：字段名与 Android `AppIMMessage` 的 user / config 对齐 */
  const sender = {
    user: {
      userId: '10001',
      nickName: '测试用户',
      avatar: 'https://example.com/a.png',
      level: 12,
      roleId: 3,
      vip: true,
      pfUrl: 'https://example.com/pf.png',
      teamLogo: 'https://example.com/team.png',
      badge: ['粉丝团'],
    },
    appName: 'pocket48',
    appVersion: '7.1.44',
    deviceModel: 'PocketPhone',
    osVersion: 'Android 14',
  }

  it('13/2 聊天室登录属性 4 与模拟机型系统版本一致', () => {
    const body = buildChatroomLoginBody({
      appKey: 'app-key',
      account: 'acc-1',
      token: 'tok-1',
      roomId: '12345',
      deviceId: 'dev-1',
      nim: { sdkVersion: 92012, packageName: 'com.pocket.snh48.activity' },
    })
    // 认证属性表位于末尾，解出后属性 4 应为 Android 14 而非 8.0.0
    expect(body.toString('utf8')).toContain('14')
    expect(body.toString('utf8')).not.toContain('8.0.0')
  })

  it('13/6 报文与官方 APK 同构：文本消息(0)、正文进属性 3、扩展带 DialogConfig 与 md5', () => {
    const body = buildChatroomMessageBody({
      uuid: 'uuid-1',
      roomId: '12345',
      liveId: '888',
      text: '晚上好',
      sender,
      fromAccount: 'acc-1',
      imKey: 'secret-key',
    })
    const props = decodeProperties(body)

    expect(text(props.get(1))).toBe('uuid-1')
    expect(text(props.get(2))).toBe('0')
    expect(text(props.get(3))).toBe('晚上好')
    expect(text(props.get(10))).toBe('1')
    expect(JSON.parse(text(props.get(11)))).toEqual({ type: '1', data: '晚上好' })

    const extension = JSON.parse(text(props.get(4)))
    expect(extension).toMatchObject({
      messageType: 'BARRAGE_NORMAL',
      module: 'live',
      text: '晚上好',
      roomId: '12345',
      sourceId: '888',
      fromApp: '201811',
      sessionRole: 0,
      bubbleId: '0',
      inTop: false,
      md5: createHash('md5').update('uuid-1acc-1secret-key').digest('hex'),
    })
    expect(extension.user).toMatchObject({ userId: 10001, nickName: '测试用户', level: 12 })
    expect(extension.user).not.toHaveProperty('userAvatar')
    expect(extension.config).toEqual({
      build: '181022',
      mobileOperators: '',
      phoneName: 'PocketPhone',
      phoneSystemVersion: 'Android 14',
      version: '7.1.44',
    })
  })

  it('已连接时在既有会话上发 13/6，并按回执取消息 ID 与时刻', async () => {
    const client = createClient()
    await client.connect()
    sessions[0].requestReply = encodeProperties({ 1: 'server-uuid', 20: '1728000000123' })

    const result = await client.sendMessage({ text: '  晚上好  ', liveId: '888', sender })

    expect(result).toEqual({ uuid: 'server-uuid', time: 1728000000123 })
    expect(sessions[0].requests).toHaveLength(1)
    const request = sessions[0].requests[0]
    expect([request.serviceId, request.commandId]).toEqual([13, 6])
    const extension = JSON.parse(text(decodeProperties(request.body).get(4)))
    expect(extension.text).toBe('晚上好')
    expect(extension.sourceId).toBe('888')
  })

  it('空回执按本地生成值兜底：消息已发出就不算失败', async () => {
    const client = createClient()
    await client.connect()

    const result = await client.sendMessage({ text: '晚上好', liveId: '888', sender })

    expect(result.uuid).toMatch(/^[0-9a-f-]{36}$/)
    expect(result.time).toBeGreaterThan(0)
  })

  it('未连接 / 空内容 / 超长 / 缺 liveId 一律拒绝且不发帧', async () => {
    const client = createClient()
    await expect(client.sendMessage({ text: '晚上好', liveId: '888', sender })).rejects.toThrow('未连接')

    await client.connect()
    await expect(client.sendMessage({ text: '   ', liveId: '888', sender })).rejects.toThrow('请输入弹幕内容')
    await expect(client.sendMessage({ text: '字'.repeat(101), liveId: '888', sender })).rejects.toThrow('不能超过')
    await expect(client.sendMessage({ text: '晚上好', liveId: '', sender })).rejects.toThrow('直播信息未就绪')

    expect(sessions[0].requests).toHaveLength(0)
  })
})
