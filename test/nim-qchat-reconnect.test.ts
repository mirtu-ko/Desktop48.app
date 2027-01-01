import type { WirePacket } from '../src/main/pocket48/nim-common'
import type { NimSession, SessionOptions } from '../src/main/pocket48/nim-session'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setVerboseEnabled } from '../src/common/log'
import { decodeProperties, encodeProperties, encodeVarint } from '../src/main/pocket48/nim-common'
import { NimQChatClient } from '../src/main/pocket48/nim-qchat'
import { setRoomTraceEnabled } from '../src/main/pocket48/room-stats'

const debug = vi.hoisted(() => vi.fn())
vi.mock('./stubs/logger', async importOriginal => ({ ...await importOriginal<object>(), debug }))

/**
 * QChat 断线重连（nim-qchat.ts 的 establish）：订阅恢复与 connected 广播的先后。
 * 假会话替掉 TCP（options.sessionFactory），只验「请求进了哪条会话」「哪条会话断了」，不碰编解码。
 */

vi.mock('../src/main/pocket48/client-profile', () => ({
  pocketDeviceId: () => 'device-for-test',
}))

/** 24/1：在 NIM 会话上索取 QChat 接入地址 */
const ADDRESS_REQUEST = { serviceId: 24, commandId: 1 }
/** 24/15：正式成员订阅频道（优先）；被拒才退 25/9 访客订阅 */
const MEMBER_SUBSCRIBE = { serviceId: 24, commandId: 15 }
/** 25/10 / 25/11：访客进入 / 退出 server（官方客户端流程） */
const VISITOR_ENTER = { serviceId: 25, commandId: 10 }
const VISITOR_LEAVE = { serviceId: 25, commandId: 11 }
const VISITOR_SUBSCRIBE = { serviceId: 25, commandId: 9 }

/** varint(数量) + N × (varint(len) + bytes)，对应 decodeQChatStringArray 的格式 */
function stringArrayBody(items: string[]): Buffer {
  const parts = [encodeVarint(items.length)]
  for (const item of items) {
    const bytes = Buffer.from(item, 'utf8')
    parts.push(encodeVarint(bytes.length), bytes)
  }
  return Buffer.concat(parts)
}

function packet(serviceId: number, commandId: number, body: WirePacket['body'] = Buffer.alloc(0)): WirePacket {
  return { serviceId, commandId, serial: 2, resultCode: 200, body }
}

/** 假会话：记录请求；simulateClose 走真实的 onClose 分支触发重连 */
let connectGate: Promise<void> | null = null
let subscribeHook: ((serviceId: number, commandId: number, body: Buffer) => Promise<void> | void) | null = null
let failSubscriptions: boolean | Promise<void> = false

class FakeSession implements NimSession {
  connected = false
  destroyed = false
  /** 非空时：成员订阅 24/15 抛出带该业务码的拒绝，用来验证回退访客订阅 */
  memberRejectCode: number | null = null
  /** 非空时：访客订阅 25/9 抛出带该业务码的拒绝，用来验证回退成员订阅 */
  visitorRejectCode: number | null = null
  /** 非空时：访客进入 server 25/10 回包失败清单命中该 serverId（真实长度前缀 JSON） */
  visitorEnterFailedServer: string | null = null
  /** 非空时：访客订阅 25/9 回包失败清单命中该 channelId（真实 df 格式） */
  visitorFailedChannel: string | null = null
  /** 非空时：成员订阅 24/15 回包失败清单命中该 channelId（真实 dg 格式） */
  memberFailedChannel: string | null = null
  /** 为 true 时：第一次成员订阅抛出超时（code 0），用来验证自动重发一次 */
  memberTimeoutOnce = false
  /** 为 true 时：第一次访客进入 server 25/10 抛出超时（code 0），用来验证自动重发一次 */
  visitorEnterTimeoutOnce = false
  requests: Array<{ serviceId: number, commandId: number }> = []
  /** 含 body 的请求记录（仅新用例断言编码内容用；requests 保持旧结构兼容既有断言） */
  requestBodies: Array<{ serviceId: number, commandId: number, body: Buffer }> = []
  sent: Array<{ serviceId: number, commandId: number, body: Buffer }> = []

  constructor(private options: SessionOptions, private events: string[]) {}

  async connect(): Promise<void> {
    if (connectGate)
      await connectGate
    this.connected = true
  }

  async request(serviceId: number, commandId: number, body: Buffer, _failureMessage: string): Promise<WirePacket> {
    this.requests.push({ serviceId, commandId })
    this.requestBodies.push({ serviceId, commandId, body })
    this.events.push(`request:${serviceId}/${commandId}`)
    if (subscribeHook && ((serviceId === 24 && commandId === 15) || (serviceId === 25 && commandId === 9)))
      await subscribeHook(serviceId, commandId, body)
    if (failSubscriptions && ((serviceId === 24 && commandId === 15) || (serviceId === 25 && commandId === 9))) {
      if (failSubscriptions instanceof Promise)
        await failSubscriptions
      const error = new Error('订阅房间频道失败（403）') as Error & { code?: number }
      error.code = 403
      throw error
    }
    if (serviceId === 24 && commandId === 15 && this.memberTimeoutOnce) {
      this.memberTimeoutOnce = false
      const error = new Error('订阅房间频道失败：请求超时') as Error & { code?: number }
      error.code = 0
      throw error
    }
    if (serviceId === 24 && commandId === 15 && this.memberRejectCode !== null) {
      const error = new Error(`订阅房间频道失败（${this.memberRejectCode}）`) as Error & { code?: number }
      error.code = this.memberRejectCode
      throw error
    }
    if (serviceId === 25 && commandId === 9 && this.visitorRejectCode !== null) {
      const error = new Error(`订阅房间频道失败（${this.visitorRejectCode}）`) as Error & { code?: number }
      error.code = this.visitorRejectCode
      throw error
    }
    if (serviceId === 25 && commandId === 10 && this.visitorEnterTimeoutOnce) {
      this.visitorEnterTimeoutOnce = false
      const error = new Error('进入访客房间失败：请求超时') as Error & { code?: number }
      error.code = 0
      throw error
    }
    if (serviceId === 25 && commandId === 10 && this.visitorEnterFailedServer !== null) {
      const json = `[${this.visitorEnterFailedServer}]`
      return packet(serviceId, commandId, Buffer.concat([encodeVarint(json.length), Buffer.from(json, 'utf8')]))
    }
    if (serviceId === 25 && commandId === 9 && this.visitorFailedChannel !== null) {
      const body = Buffer.concat([encodeVarint(1), encodeProperties({ 1: '1001', 2: this.visitorFailedChannel })])
      return packet(serviceId, commandId, body)
    }
    if (serviceId === 24 && commandId === 15 && this.memberFailedChannel !== null) {
      // 24/15：varint(未读数) + 未读表 + varint(失败数) + 失败表
      const body = Buffer.concat([
        encodeVarint(0),
        encodeVarint(1),
        encodeProperties({ 1: '1001', 2: this.memberFailedChannel }),
      ])
      return packet(serviceId, commandId, body)
    }
    if (serviceId === ADDRESS_REQUEST.serviceId && commandId === ADDRESS_REQUEST.commandId)
      return packet(serviceId, commandId, stringArrayBody(['127.0.0.1:9939']))
    return packet(serviceId, commandId)
  }

  send(serviceId: number, commandId: number, body: Buffer): void {
    this.sent.push({ serviceId, commandId, body })
  }

  destroy(): void {
    this.destroyed = true
    this.connected = false
  }

  simulatePacket(frame: WirePacket): void {
    this.options.onPacket?.(frame)
  }

  simulateClose(): void {
    this.connected = false
    this.options.onClose(this)
  }
}

let sessions: FakeSession[]
let events: string[]

beforeEach(() => {
  sessions = []
  events = []
  connectGate = null
  subscribeHook = null
  failSubscriptions = false
  vi.useFakeTimers()
  // LBS 取地址：establish 的第一步，假会话接管之前唯一的外部依赖
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ common: { link: ['127.0.0.1:9939'] } }),
  })))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function createClient(onRestoreFailed?: (serverId: string, channelId: string, denied: boolean) => boolean): NimQChatClient {
  return new NimQChatClient({
    appKey: 'app-key',
    account: 'acc-1',
    token: 'im-token',
    nim: { sdkVersion: 92012, packageName: 'com.pocket.snh48.activity' },
    sessionFactory: (options) => {
      const session = new FakeSession(options, events)
      sessions.push(session)
      return session
    },
    onConnected: () => events.push('connected'),
    onRestoreFailed,
    onDisconnected: () => events.push('disconnected'),
    onReconnecting: attempt => events.push(`reconnecting:${attempt}`),
    onError: error => events.push(`error:${error.message}`),
  })
}

describe('nim-qchat / 断线重连', () => {
  it('已连接的 NIM 会话不重连即可切换逐帧日志', async () => {
    setVerboseEnabled(true)
    setRoomTraceEnabled(false)
    try {
      const client = createClient()
      await client.connect()
      const nim = sessions[0]
      debug.mockClear()
      nim.simulatePacket(packet(1, 2))
      expect(debug).not.toHaveBeenCalled()
      setRoomTraceEnabled(true)
      nim.simulatePacket(packet(1, 2))
      expect(debug).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('NIM 帧'))
      setRoomTraceEnabled(false)
      nim.simulatePacket(packet(1, 2))
      expect(debug).toHaveBeenCalledTimes(1)
      expect(sessions).toHaveLength(2)
    }
    finally {
      setRoomTraceEnabled(false)
      setVerboseEnabled(false)
    }
  })

  it('断线后旧连接的订阅立即作废，恢复失败不能沿用旧确认', async () => {
    const client = createClient()
    await client.connect()
    await client.subscribeChannel('1001', '2002')
    expect(client.confirmedConnection('1001', '2002')).toBeDefined()
    sessions[1].simulateClose()
    expect(client.confirmedConnection('1001', '2002')).toBeUndefined()
    vi.spyOn(client, 'subscribeChannel').mockRejectedValueOnce(new Error('订阅被拒'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(client.connected).toBe(false)
    expect(client.confirmedConnection('1001', '2002')).toBeUndefined()
  })

  it('重连后先恢复订阅再广播 connected（订阅不被 disconnected 状态拦下）', async () => {
    const client = createClient()
    await client.connect()
    await client.subscribeChannel('1001', '2002')
    expect(sessions[1].requests).toContainEqual(MEMBER_SUBSCRIBE)

    events.length = 0
    // QChat 会话断开：第 1 次重连退避 2s（1000 × 2^1）
    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)

    const reconnected = sessions.at(-1)!
    expect(client.connected).toBe(true)
    expect(reconnected.requests).toContainEqual(MEMBER_SUBSCRIBE)
    // 顺序断言：恢复请求先发出，connected 后广播。反过来就是「报已连接但收不到推送」
    const subscribeAt = events.indexOf(`request:${MEMBER_SUBSCRIBE.serviceId}/${MEMBER_SUBSCRIBE.commandId}`)
    expect(subscribeAt).toBeGreaterThan(-1)
    expect(events.indexOf('connected')).toBeGreaterThan(subscribeAt)
    // 恢复不该因为「未连接」而失败
    expect(events).not.toContainEqual(expect.stringContaining('房间连接已断开'))
  })

  it('成员订阅返回其他服务端拒绝码（如 400）时也回退访客订阅', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].memberRejectCode = 400

    await client.subscribeChannel('1001', '2002')

    expect(sessions[1].requests).toContainEqual(MEMBER_SUBSCRIBE)
    expect(sessions[1].requests).toContainEqual(VISITOR_SUBSCRIBE)
  })

  it('成员订阅超时（408）不当作被拒，不回退访客订阅', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].memberRejectCode = 408

    await expect(client.subscribeChannel('1001', '2002')).rejects.toThrow('订阅房间频道失败（408）')
    expect(sessions[1].requests).not.toContainEqual(VISITOR_SUBSCRIBE)
  })

  it('订阅请求超时（code 0）：同一连接自动重发一次后成功', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].memberTimeoutOnce = true

    await client.subscribeChannel('1001', '2002')

    expect(sessions[1].requests.filter(item => item.serviceId === 24 && item.commandId === 15)).toHaveLength(2)
  })

  it('preferVisitor=true：先 25/10 进入 server，再访客订阅 25/9，不先发成员订阅', async () => {
    const client = createClient()
    await client.connect()

    await client.subscribeChannel('1001', '2002', true)

    expect(sessions[1].requests).toContainEqual(VISITOR_SUBSCRIBE)
    expect(sessions[1].requests).not.toContainEqual(MEMBER_SUBSCRIBE)
    const enterAt = events.indexOf(`request:${VISITOR_ENTER.serviceId}/${VISITOR_ENTER.commandId}`)
    const subscribeAt = events.indexOf(`request:${VISITOR_SUBSCRIBE.serviceId}/${VISITOR_SUBSCRIBE.commandId}`)
    expect(enterAt).toBeGreaterThan(-1)
    expect(subscribeAt).toBeGreaterThan(enterAt)
  })

  it('同连接同 server 的多个频道只进入访客态一次', async () => {
    const client = createClient()
    await client.connect()

    await client.subscribeChannel('1001', '2002', true)
    await client.subscribeChannel('1001', '2003', true)

    expect(sessions[1].requests.filter(item => item.serviceId === 25 && item.commandId === 10)).toHaveLength(1)
    expect(sessions[1].requests.filter(item => item.serviceId === 25 && item.commandId === 9)).toHaveLength(2)
  })

  it('成员订阅被拒回退访客时，也先 25/10 再 25/9', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].memberRejectCode = 403

    await client.subscribeChannel('1001', '2002')

    const enterAt = events.indexOf(`request:${VISITOR_ENTER.serviceId}/${VISITOR_ENTER.commandId}`)
    const subscribeAt = events.indexOf(`request:${VISITOR_SUBSCRIBE.serviceId}/${VISITOR_SUBSCRIBE.commandId}`)
    expect(enterAt).toBeGreaterThan(events.indexOf(`request:${MEMBER_SUBSCRIBE.serviceId}/${MEMBER_SUBSCRIBE.commandId}`))
    expect(subscribeAt).toBeGreaterThan(enterAt)
  })

  it('25/10 拒绝清单命中 server：访客路径失败并回退成员订阅', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].visitorEnterFailedServer = '1001'

    await client.subscribeChannel('1001', '2002', true)

    expect(sessions[1].requests).toContainEqual(VISITOR_ENTER)
    expect(sessions[1].requests).not.toContainEqual(VISITOR_SUBSCRIBE)
    expect(sessions[1].requests).toContainEqual(MEMBER_SUBSCRIBE)
  })

  it('25/10 超时（code 0）：同一连接自动重发一次后继续 25/9', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].visitorEnterTimeoutOnce = true

    await client.subscribeChannel('1001', '2002', true)

    expect(sessions[1].requests.filter(item => item.serviceId === 25 && item.commandId === 10)).toHaveLength(2)
    expect(sessions[1].requests).toContainEqual(VISITOR_SUBSCRIBE)
  })

  it('退订访客频道：仍有同 server 访客订阅时不退服，退掉最后一个时发 25/11', async () => {
    const client = createClient()
    await client.connect()
    await client.subscribeChannel('1001', '2002', true)
    await client.subscribeChannel('1001', '2003', true)

    await client.unsubscribeChannel('1001', '2002')
    expect(sessions[1].requests).not.toContainEqual(VISITOR_LEAVE)

    await client.unsubscribeChannel('1001', '2003')
    expect(sessions[1].requests).toContainEqual(VISITOR_LEAVE)
  })

  it('25/10 成功后若 25/9 仍被拒：立即发 25/11 释放游客名额', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].visitorFailedChannel = '2002'

    await client.subscribeChannel('1001', '2002', true)

    expect(sessions[1].requests).toContainEqual(VISITOR_ENTER)
    expect(sessions[1].requests).toContainEqual(VISITOR_SUBSCRIBE)
    expect(sessions[1].requests).toContainEqual(VISITOR_LEAVE)
    expect(sessions[1].requests).toContainEqual(MEMBER_SUBSCRIBE)
  })

  it('preferVisitor=true 且访客订阅被业务拒绝时回退成员订阅', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].visitorRejectCode = 403

    await client.subscribeChannel('1001', '2002', true)

    expect(sessions[1].requests).toContainEqual(VISITOR_SUBSCRIBE)
    expect(sessions[1].requests).toContainEqual(MEMBER_SUBSCRIBE)
  })

  it('访客订阅回包失败清单命中频道：回退成员订阅', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].visitorFailedChannel = '2002'

    await client.subscribeChannel('1001', '2002', true)

    expect(sessions[1].requests).toContainEqual(VISITOR_SUBSCRIBE)
    expect(sessions[1].requests).toContainEqual(MEMBER_SUBSCRIBE)
  })

  it('成员订阅回包失败清单命中频道：回退访客订阅', async () => {
    const client = createClient()
    await client.connect()
    sessions[1].memberFailedChannel = '2002'

    await client.subscribeChannel('1001', '2002')

    expect(sessions[1].requests).toContainEqual(MEMBER_SUBSCRIBE)
    expect(sessions[1].requests).toContainEqual(VISITOR_SUBSCRIBE)
  })

  it('重连后按上次成功的身份优先恢复订阅（访客先重新进入 server）', async () => {
    const client = createClient()
    await client.connect()
    await client.subscribeChannel('1001', '2002', true)

    events.length = 0
    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)

    const reconnected = sessions.at(-1)!
    expect(reconnected.requests).toContainEqual(VISITOR_SUBSCRIBE)
    expect(reconnected.requests).not.toContainEqual(MEMBER_SUBSCRIBE)
    const enterAt = events.indexOf(`request:${VISITOR_ENTER.serviceId}/${VISITOR_ENTER.commandId}`)
    const subscribeAt = events.indexOf(`request:${VISITOR_SUBSCRIBE.serviceId}/${VISITOR_SUBSCRIBE.commandId}`)
    expect(enterAt).toBeGreaterThan(-1)
    expect(subscribeAt).toBeGreaterThan(enterAt)
  })

  it('两种身份均被拒的频道被单独移交，其余频道正常恢复，下轮不再重试已移交频道', async () => {
    const denied = vi.fn(() => {
      failSubscriptions = false
      return true
    })
    const client = createClient(denied)
    await client.connect()
    await client.subscribeChannel('1001', '2002')
    await client.subscribeChannel('1001', '2003')
    events.length = 0
    failSubscriptions = true
    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)

    expect(denied).toHaveBeenCalledExactlyOnceWith('1001', '2002', true)
    expect(sessions.at(-1)!.requests).toContainEqual(VISITOR_SUBSCRIBE)
    expect(client.connected).toBe(true)
    expect(events.at(-1)).toBe('connected')
    expect(events.some(event => event.startsWith('error:'))).toBe(false)
    sessions.at(-1)!.simulateClose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(sessions.at(-1)!.requests).toEqual([MEMBER_SUBSCRIBE])
  })

  it.each([408, 429, 503])('单频道恢复报 %i 时不切身份，其他频道在当前连接继续恢复', async (code) => {
    const failed = vi.fn(() => true)
    const client = createClient(failed)
    await client.connect()
    await client.subscribeChannel('1001', '2002')
    await client.subscribeChannel('1001', '2003')
    subscribeHook = async () => {
      subscribeHook = null
      throw Object.assign(new Error('订阅失败'), { code })
    }
    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(failed).toHaveBeenCalledExactlyOnceWith('1001', '2002', false)
    expect(sessions.at(-1)!.requests).toEqual([MEMBER_SUBSCRIBE, MEMBER_SUBSCRIBE])
    expect(client.confirmedConnection('1001', '2002')).toBeUndefined()
    expect(client.confirmedConnection('1001', '2003')).toBeDefined()
    expect(events.at(-1)).toBe('connected')
  })

  it('恢复在途退订，迟到的拒绝不再通知，也不影响其余频道', async () => {
    const denied = vi.fn(() => true)
    const client = createClient(denied)
    await client.connect()
    await client.subscribeChannel('1001', '2002')
    let release!: () => void
    failSubscriptions = new Promise<void>((resolve) => {
      release = resolve
    })
    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(sessions.at(-1)!.requests).toContainEqual(MEMBER_SUBSCRIBE)
    const leaving = client.unsubscribeChannel('1001', '2002')
    release()
    await leaving
    await vi.advanceTimersByTimeAsync(0)
    expect(denied).not.toHaveBeenCalled()
    expect(sessions.at(-1)!.requests).not.toContainEqual(VISITOR_SUBSCRIBE)
    expect(events.at(-1)).toBe('connected')
  })

  it('重连时订阅恢复失败：不广播 connected，继续退避重连，恢复成功后补报', async () => {
    const client = createClient()
    await client.connect()
    await client.subscribeChannel('1001', '2002')

    events.length = 0
    failSubscriptions = true
    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)

    expect(client.connected).toBe(false)
    expect(events).not.toContain('connected')
    expect(events).toContain('reconnecting:2')

    failSubscriptions = false
    await vi.advanceTimersByTimeAsync(4000)

    expect(client.connected).toBe(true)
    expect(events).toContain('connected')
  })
})

describe('nim-qchat / 销毁竞态', () => {
  it('建连在途 destroy：迟到结果不发布 connected 且会话被销毁', async () => {
    let releaseConnect!: () => void
    connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    const client = createClient()
    const connecting = client.connect()
    await vi.waitFor(() => expect(sessions.length).toBeGreaterThan(0))

    client.destroy()
    releaseConnect()
    await connecting

    expect(client.connected).toBe(false)
    expect(events).not.toContain('connected')
    expect(sessions.every(session => session.destroyed)).toBe(true)
  })

  it('重连恢复进行中：已恢复频道在全部恢复完成前 confirmedConnection 仍返回 undefined', async () => {
    const client = createClient()
    await client.connect()
    await client.subscribeChannel('1001', '2002')
    await client.subscribeChannel('1001', '2003')

    let restoreCalls = 0
    let releaseSecond!: () => void
    let confirmedFirstDuringRestore: symbol | undefined = Symbol('unset')
    subscribeHook = () => {
      restoreCalls++
      if (restoreCalls === 2) {
        // 第 1 条频道已恢复，第 2 条仍在恢复中：此时整体尚未就绪，第 1 条也不能被判有效
        confirmedFirstDuringRestore = client.confirmedConnection('1001', '2002')
        return new Promise<void>((resolve) => {
          releaseSecond = resolve
        })
      }
      return undefined
    }

    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)
    await vi.waitFor(() => expect(releaseSecond).toBeTypeOf('function'))

    expect(confirmedFirstDuringRestore).toBeUndefined()
    expect(client.confirmedConnection('1001', '2002')).toBeUndefined()

    releaseSecond()
    await vi.waitFor(() => expect(client.confirmedConnection('1001', '2002')).toBeDefined())
    expect(client.confirmedConnection('1001', '2003')).toBeDefined()
  })

  it('订阅在途连接销毁：迟到响应抛错且不得重新写回订阅表', async () => {
    const client = createClient()
    await client.connect()
    let releaseSubscribe!: () => void
    subscribeHook = () => new Promise<void>((resolve) => {
      releaseSubscribe = resolve
    })

    const pending = client.subscribeChannel('1001', '2002')
    await vi.waitFor(() => expect(releaseSubscribe).toBeTypeOf('function'))

    client.destroy()
    releaseSubscribe()

    await expect(pending).rejects.toThrow('房间连接已断开')
    expect(client.confirmedConnection('1001', '2002')).toBeUndefined()
  })

  it('重连恢复订阅期间 connect 复用在途 Promise，不把半恢复连接当作就绪', async () => {
    const client = createClient()
    await client.connect()
    await client.subscribeChannel('1001', '2002')
    let release!: () => void
    subscribeHook = () => new Promise<void>((resolve) => {
      release = resolve
    })

    sessions[1].simulateClose()
    await vi.advanceTimersByTimeAsync(2000)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(client.isRestoring()).toBe(true)

    let settled = false
    const pending = client.connect().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    release()
    await vi.waitFor(() => expect(settled).toBe(true))
    await pending
    expect(client.isRestoring()).toBe(false)
    expect(client.confirmedConnection('1001', '2002')).toBeDefined()
  })
})

describe('nim-qchat / requestService 通用协议请求', () => {
  it('将属性表编码进指定 24/x 请求，并返回原始回包体', async () => {
    const client = createClient()
    await expect(client.requestService(24, 16, { 1: '1001' }, '读取失败')).rejects.toThrow('房间连接已断开')
    await client.connect()

    const body = await client.requestService(24, 16, { 1: '1001', 2: '2002', 3: 0, 6: 30, 7: 1 }, '读取失败', 12_000)

    expect(body.length).toBe(0)
    const request = sessions[1].requestBodies.at(-1)
    expect(request).toMatchObject({ serviceId: 24, commandId: 16 })
    const properties = decodeProperties(request!.body)
    expect(properties.get(1)?.toString()).toBe('1001')
    expect(properties.get(2)?.toString()).toBe('2002')
    expect(properties.get(6)?.toString()).toBe('30')
    expect(properties.get(7)?.toString()).toBe('1')
  })
})
