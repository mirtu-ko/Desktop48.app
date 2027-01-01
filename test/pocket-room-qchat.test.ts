import type { WebContents } from 'electron'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchRoomQChatHistory } from '../src/main/dev/room-qchat-history'
import {
  assertRoomWriteAllowed,
  cleanupRoomQChatSessions,
  handleRoomQChatEnter,
  handleRoomQChatLeave,
  hasRoomQChatSubscription,
  readSubscribedRoomHistory,
  resetRoomQChatSessions,
  sendRoomMessage,
  watchRoomChannel,
} from '../src/main/pocket48/pocket-room-qchat'
import { RoomAlerts } from '../src/main/pocket48/room-alerts'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('../src/main/electron-platform', () => ({ isDev: true }))

/**
 * 房间发言会话层（pocket-room-qchat.ts）：订阅登记与失败摘除、发送冷却、
 * 回显合成、退订销毁。协议客户端与口袋接口整体 mock，只验会话表状态机
 * （TCP 行为不在这层）。
 */

const { clientMock, authMock, sendMock, expireAuthMock } = vi.hoisted(() => ({
  clientMock: {
    /** 构造出的实例（按序） */
    instances: [] as Array<{
      connected: boolean
      options: Record<string, unknown>
      connectCalls: number
      subscribeCalls: Array<{ serverId: string, channelId: string, preferVisitor: boolean }>
      unsubscribeCalls: Array<{ serverId: string, channelId: string }>
      sendCalls: unknown[]
      historyCalls: Array<Record<string, unknown>>
      destroyCalls: number
    }>,
    /** connect 行为覆写：抛错即模拟连接失败 */
    connectImpl: null as null | (() => Promise<void>),
    /** subscribeChannel 行为覆写 */
    subscribeImpl: null as null | (() => Promise<void>),
    /** unsubscribeChannel 行为覆写（挂起即模拟服务端不响应退订） */
    unsubscribeImpl: null as null | (() => Promise<void>),
    /** sendMessage 覆写；默认回成功 ACK */
    sendImpl: null as null | (() => Promise<{ msgIdClient: string, msgIdServer: string, time: number }>),
    /** getHistoryMessages 覆写；默认回空历史 */
    historyImpl: null as null | ((query: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>),
  },
  authMock: {
    credentials: { accid: 'acc-me', token: 'im-token' } as { accid: string, token: string },
    generation: 0,
    profile: {
      userId: '999',
      nickname: '我',
      avatar: '/avatar.jpg',
      level: 12,
      roleId: 0,
      vip: false,
      pfUrl: '',
      teamLogo: '',
      badge: [] as string[],
    },
    /** getImCredentials 抛错（凭据失效） */
    credentialsImpl: null as null | (() => Promise<{ accid: string, token: string }>),
    /** 发言资料延迟 / 替换（模拟等待期间发生账号切换） */
    profileImpl: null as null | (() => Promise<{
      userId: string
      nickname: string
      avatar: string
      level: number
      roleId: number
      vip: boolean
      pfUrl: string
      teamLogo: string
      badge: string[]
    }>),
    /** 房间上下文生效装扮（getRoomEffectiveDressUp 的 mock 返回值） */
    dressUp: null as { avatarFrame: string, bubbleId: string } | null,
    /** getRoomEffectiveDressUp 调用记录 */
    dressUpCalls: [] as number[],
    /** channelId → 服务端发言权限（cdTime 即真实冷却）；未设置权限时主进程应阻止推送与发言 */
    permissions: {} as Record<string, { cdTime: number, sendText?: boolean, serverId?: string, hasMsgBoard?: boolean, ownerId?: number, bubbleId?: string } | Error>,
    inspectCalls: [] as Array<{ channelId: string, force: boolean }>,
  },
  sendMock: { calls: [] as unknown[][] },
  expireAuthMock: vi.fn(),
}))

vi.mock('../src/main/pocket48/nim-qchat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/pocket48/nim-qchat')>()
  return {
    ...actual,
    isFatalAuthError: (error: unknown) => {
      const code = (error as { code?: number } | null)?.code
      return code === 302 || code === 403 || code === 422
    },
    NimQChatClient: class {
      connected = false
      connection = Symbol('QChat connection')
      options: Record<string, unknown>
      connectCalls = 0
      subscriptions = new Set<string>()
      subscribeCalls: Array<{ serverId: string, channelId: string, preferVisitor: boolean }> = []
      unsubscribeCalls: Array<{ serverId: string, channelId: string }> = []
      sendCalls: unknown[] = []
      historyCalls: Array<Record<string, unknown>> = []
      destroyCalls = 0

      constructor(options: Record<string, unknown>) {
        this.options = options
        clientMock.instances.push(this)
      }

      async connect(): Promise<void> {
        this.connectCalls++
        if (clientMock.connectImpl)
          await clientMock.connectImpl()
        this.connected = true
        ;(this.options.onConnected as (() => void) | undefined)?.()
      }

      confirmedConnection(serverId: string, channelId: string): symbol | undefined {
        const subscribed = this.subscribeCalls.some(call => call.serverId === serverId && call.channelId === channelId)
        return this.connected && subscribed ? this.connection : undefined
      }

      isRestoring(): boolean {
        return false
      }

      async subscribeChannel(serverId: string, channelId: string, preferVisitor = false): Promise<void> {
        const key = `${serverId}:${channelId}`
        if (this.subscriptions.size >= 100 && !this.subscriptions.has(key))
          throw new Error('云信频道订阅数已达上限')
        if (clientMock.subscribeImpl)
          await clientMock.subscribeImpl()
        this.subscriptions.add(key)
        this.subscribeCalls.push({ serverId, channelId, preferVisitor })
      }

      async unsubscribeChannel(serverId: string, channelId: string): Promise<void> {
        this.subscriptions.delete(`${serverId}:${channelId}`)
        if (clientMock.unsubscribeImpl)
          await clientMock.unsubscribeImpl()
        this.unsubscribeCalls.push({ serverId, channelId })
      }

      async sendMessage(input: unknown): Promise<{ msgIdClient: string, msgIdServer: string, time: number }> {
        this.sendCalls.push(input)
        if (clientMock.sendImpl)
          return clientMock.sendImpl()
        return { msgIdClient: 'ack-client-1', msgIdServer: 'ack-server-1', time: 1728000009 }
      }

      async requestService(
        serviceId: number,
        commandId: number,
        properties: Record<number, string | number>,
        _failureMessage: string,
        _timeoutMs?: number,
      ): Promise<Buffer> {
        if (serviceId !== 24 || commandId !== 16)
          throw new Error(`unexpected requestService ${serviceId}/${commandId}`)
        const query = {
          serverId: String(properties[1] ?? ''),
          channelId: String(properties[2] ?? ''),
          beginTime: Number(properties[3] ?? 0),
          endTime: Number(properties[4] ?? 0),
          excludeMsgId: properties[5] === undefined ? undefined : String(properties[5]),
          limit: Number(properties[6] ?? 0),
          reverse: properties[7] === 1,
        }
        this.historyCalls.push(query)
        const messages = clientMock.historyImpl ? await clientMock.historyImpl(query) : []
        const { encodeProperties, encodeVarint } = await import('../src/main/pocket48/nim-common')
        const toProperties = (message: Record<string, unknown>) => {
          const props: Record<number, string | number> = {}
          const put = (key: number, value: unknown) => {
            if (value !== undefined && value !== null)
              props[key] = typeof value === 'number' ? value : String(value)
          }
          put(1, message.serverId)
          put(2, message.channelId)
          put(3, message.fromAccount)
          put(4, message.fromClientType)
          put(6, message.fromNick)
          put(7, message.time)
          put(9, message.type)
          put(10, message.body)
          put(11, message.attachment)
          put(12, message.ext)
          put(13, message.msgIdClient)
          put(14, message.msgIdServer)
          return encodeProperties(props)
        }
        return Buffer.concat([encodeVarint(messages.length), ...messages.map(toProperties)])
      }

      destroy(): void {
        this.destroyCalls++
        this.connection = Symbol('QChat connection')
        this.connected = false
      }
    },
  }
})

vi.mock('../src/main/pocket48/pocket-auth', () => ({
  detachPendingRoomPages: vi.fn(),
  IM_APP_KEY: 'fixed-app-key',
  getImCredentials: async () => (authMock.credentialsImpl ? authMock.credentialsImpl() : authMock.credentials),
  getSessionGeneration: () => authMock.generation,
  getRoomSenderProfile: async () => (authMock.profileImpl ? authMock.profileImpl() : authMock.profile),
  getRoomEffectiveDressUp: async (starId: number | undefined) => {
    authMock.dressUpCalls.push(Number(starId))
    return authMock.dressUp
  },
  inspectRoomChannel: async (channelId: string, options?: { force?: boolean }) => {
    authMock.inspectCalls.push({ channelId, force: Boolean(options?.force) })
    const permission = authMock.permissions[channelId]
    if (permission instanceof Error) {
      const cause = permission.cause as { kind?: string, status?: number, message?: string } | undefined
      if (cause?.kind) {
        return {
          status: 'gated' as const,
          gate: { kind: cause.kind, status: cause.status, message: cause.message ?? permission.message },
          question: null,
        }
      }
      throw permission
    }
    if (!permission)
      return { status: 'missing' as const, message: '' }
    const full = { channelId, sendText: true, roomRole: '0', followFlag: true, hasMsgBoard: true, ...permission }
    return {
      status: 'ok' as const,
      meta: { channelId, serverId: '', ownerId: full.ownerId ?? 0, hasMsgBoard: full.hasMsgBoard, bubbleId: full.bubbleId },
      permission: full,
      closed: full.hasMsgBoard === false,
    }
  },
  expireStoredAuth: expireAuthMock,
}))

vi.mock('../src/main/pocket48/client-profile', () => ({
  nimIdentity: () => ({ sdkVersion: 92012, packageName: 'com.pocket.snh48.activity' }),
}))

vi.mock('../src/main/ipc/send', () => ({
  sendIpc: (...args: unknown[]) => {
    sendMock.calls.push(args)
  },
}))

/** 假 WebContents：只实现 destroyed 事件三件套，另暴露监听计数与触发 */
type FakeSender = WebContents & { listenerCount: () => number, emitDestroyed: () => void }

function fakeSender(): FakeSender {
  const listeners = new Set<() => void>()
  const sender = {
    isDestroyed: () => false,
    once: (event: string, listener: () => void) => {
      if (event === 'destroyed')
        listeners.add(listener)
    },
    removeListener: (event: string, listener: () => void) => {
      if (event === 'destroyed')
        listeners.delete(listener)
    },
    listenerCount: () => listeners.size,
    emitDestroyed: () => {
      for (const listener of [...listeners])
        listener()
      listeners.clear()
    },
  }
  return sender as unknown as FakeSender
}

function codedError(message: string, code: number): Error & { code: number } {
  const error = new Error(message) as Error & { code: number }
  error.code = code
  return error
}

beforeEach(() => {
  clientMock.instances = []
  clientMock.connectImpl = null
  clientMock.subscribeImpl = null
  clientMock.unsubscribeImpl = null
  clientMock.sendImpl = null
  clientMock.historyImpl = null
  authMock.credentialsImpl = null
  authMock.profileImpl = null
  authMock.credentials = { accid: 'acc-me', token: 'im-token' }
  authMock.generation = 0
  authMock.profile.pfUrl = ''
  authMock.dressUp = null
  authMock.dressUpCalls = []
  authMock.permissions = { 222: { cdTime: 0 } }
  authMock.inspectCalls = []
  sendMock.calls = []
  expireAuthMock.mockClear()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  // 会话表是模块级单例：每个用例后清空，防止订阅漏到下一个用例
  cleanupRoomQChatSessions()
})

describe('pocket-room-qchat / 进房订阅', () => {
  it('首进房间：建会话、连接、订阅频道', async () => {
    const sender = fakeSender()

    expect(await handleRoomQChatEnter('111', '222', sender)).toEqual({ ok: true })

    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    expect(clientMock.instances[0].subscribeCalls).toEqual([{ serverId: '111', channelId: '222', preferVisitor: false }])
    // 建连用内置常量 appKey（后端不下发）
    expect(clientMock.instances[0].options.appKey).toBe('fixed-app-key')
    // 连接过程的状态事件送到订阅窗口
    expect(sendMock.calls.some(([, channel]) => channel === 'pocketRoomBatch')).toBe(true)
  })

  it('同房重进（同房重选 / 多窗口）：不重复连接与订阅，只补订阅者', async () => {
    const first = fakeSender()
    await handleRoomQChatEnter('111', '222', first)
    const second = fakeSender()

    expect(await handleRoomQChatEnter('111', '222', second)).toEqual({ ok: true })

    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(1)
  })

  it('preferVisitor：本地关注 / 临时房间把访客优先传给客户端', async () => {
    const sender = fakeSender()

    expect(await handleRoomQChatEnter('111', '222', sender, false, true)).toEqual({ ok: true })

    expect(clientMock.instances[0].subscribeCalls).toEqual([
      { serverId: '111', channelId: '222', preferVisitor: true },
    ])
  })

  it('强制重连请求不能拆掉其他窗口或后台使用的连接', async () => {
    const win = fakeSender()
    const interest = { wanted: () => true, receive: vi.fn(), lost: vi.fn() }
    const stop = await watchRoomChannel('111', '222', false, interest)
    await handleRoomQChatEnter('111', '333', win, true)
    expect(interest.lost).not.toHaveBeenCalled()
    stop()
    await handleRoomQChatEnter('111', '444', fakeSender(), true)
    expect(clientMock.instances).toHaveLength(1)
    expect(hasRoomQChatSubscription('111', '333', win)).toBe(true)
  })

  it('forceReconnect：销毁旧会话（含旧频道与订阅）并重建新会话', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    expect(clientMock.instances).toHaveLength(1)

    const result = await handleRoomQChatEnter('333', '444', sender, true)

    expect(result).toEqual({ ok: true })
    // 旧客户端被销毁，新建了第二个客户端并重新订阅目标频道
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    expect(clientMock.instances).toHaveLength(2)
    expect(clientMock.instances[1].connectCalls).toBe(1)
    expect(clientMock.instances[1].subscribeCalls).toEqual([{ serverId: '333', channelId: '444', preferVisitor: false }])
    // 旧订阅者 destroyed 钩子已摘除，新订阅只挂一个
    expect(sender.listenerCount()).toBe(1)
  })

  it('连接失败：摘除本次登记，不留幽灵订阅（再进会重新走订阅）', async () => {
    clientMock.connectImpl = async () => {
      throw new Error('连接超时')
    }
    const sender = fakeSender()

    const result = await handleRoomQChatEnter('111', '222', sender)

    expect(result.ok).toBe(false)
    expect(result.message).toBe('连接超时')
    // 空频道会话连同连接一并销毁
    expect(clientMock.instances[0].destroyCalls).toBe(1)

    // 恢复连接后再进同一频道：订阅必须重新发生（幽灵订阅会让它跳过）
    clientMock.connectImpl = null
    expect((await handleRoomQChatEnter('111', '222', fakeSender())).ok).toBe(true)
    expect(clientMock.instances.at(-1)!.subscribeCalls).toEqual([{ serverId: '111', channelId: '222', preferVisitor: false }])
  })

  it('凭据失效：不进协议层，如实返回原因', async () => {
    authMock.credentialsImpl = async () => {
      throw new Error('IM 凭据已失效')
    }

    const result = await handleRoomQChatEnter('111', '222', fakeSender())

    expect(result.ok).toBe(false)
    expect(result.message).toBe('IM 凭据已失效')
    expect(clientMock.instances).toHaveLength(0)
  })

  it('建连返回认证错误：清凭证并按登录过期提示', async () => {
    clientMock.connectImpl = async () => {
      throw codedError('NIM 登录失败（302）', 302)
    }

    const result = await handleRoomQChatEnter('111', '222', fakeSender())

    expect(result).toEqual({ ok: false, message: '登录已过期，请重新登录口袋48账号' })
    expect(expireAuthMock).toHaveBeenCalledTimes(1)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it('频道订阅 403：只回订阅失败，不把用户踢下线', async () => {
    clientMock.subscribeImpl = async () => {
      throw codedError('订阅房间频道被拒（403）', 403)
    }
    const sender = fakeSender()

    const result = await handleRoomQChatEnter('111', '222', sender)

    expect(result).toEqual({ ok: false, message: '订阅房间频道被拒（403）' })
    expect(expireAuthMock).not.toHaveBeenCalled()
    expect(sender.listenerCount()).toBe(0)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it('等凭据期间切号：丢弃旧凭据，不创建会话', async () => {
    let releaseCredentials!: () => void
    authMock.credentialsImpl = () => new Promise((resolve) => {
      releaseCredentials = () => resolve(authMock.credentials)
    })
    const pending = handleRoomQChatEnter('111', '222', fakeSender())
    await vi.waitFor(() => expect(releaseCredentials).toBeTypeOf('function'))

    authMock.generation += 1
    releaseCredentials()
    const result = await pending

    expect(result.ok).toBe(false)
    expect(clientMock.instances).toHaveLength(0)
  })

  it('建连在途切号重置：迟到 connect 不再订阅、不返回 ok、不清新凭证', async () => {
    let releaseConnect!: () => void
    clientMock.connectImpl = () => new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    const sender = fakeSender()
    const pending = handleRoomQChatEnter('111', '222', sender)
    await vi.waitFor(() => expect(releaseConnect).toBeTypeOf('function'))

    resetRoomQChatSessions()
    authMock.generation += 1
    releaseConnect()
    const result = await pending

    expect(result.ok).toBe(false)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(0)
    expect(expireAuthMock).not.toHaveBeenCalled()
    expect(sender.listenerCount()).toBe(0)
  })

  it('旧会话迟到的致命认证错误：不清除当前账号凭证', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    const staleFatal = clientMock.instances[0].options.onFatalAuthError as () => void

    resetRoomQChatSessions()
    expireAuthMock.mockClear()
    staleFatal()

    expect(expireAuthMock).not.toHaveBeenCalled()
  })
})

describe('pocket-room-qchat / 退订与销毁', () => {
  it('最后订阅者退订：退频道、断连接、会话表清空（再发送即拒绝）', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)

    await handleRoomQChatLeave('111', '222', sender)

    expect(clientMock.instances[0].unsubscribeCalls).toEqual([{ serverId: '111', channelId: '222' }])
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    await expect(sendRoomMessage('111', '222', sender, '在吗')).rejects.toThrow('房间连接已失效，请重新进入房间')
  })

  it('多窗口同频道：一个窗口退订不断连，订阅仍在', async () => {
    const first = fakeSender()
    const second = fakeSender()
    await handleRoomQChatEnter('111', '222', first)
    await handleRoomQChatEnter('111', '222', second)

    await handleRoomQChatLeave('111', '222', first)

    expect(clientMock.instances[0].unsubscribeCalls).toHaveLength(0)
    expect(clientMock.instances[0].destroyCalls).toBe(0)
  })

  it('退订请求不响应时 leave 也立即返回，不阻塞后续切房', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    await handleRoomQChatEnter('333', '444', sender)
    // 模拟服务端不回应退订：unsubscribe 永远挂起
    clientMock.unsubscribeImpl = () => new Promise(() => {})

    await expect(handleRoomQChatLeave('111', '222', sender)).resolves.toBeUndefined()
    // 还有另一个频道订阅，连接不能销毁
    expect(clientMock.instances[0].destroyCalls).toBe(0)

    // 最后一个频道退订：同样立即返回，并立刻销毁会话
    await expect(handleRoomQChatLeave('333', '444', sender)).resolves.toBeUndefined()
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it('登录态变更：广播 disconnected 后销毁全部会话', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)

    resetRoomQChatSessions()

    const statusBatches = sendMock.calls
      .filter(([, channel]) => channel === 'pocketRoomBatch')
      .map(([, , batch]) => batch as { kind: string, status?: string })
    expect(statusBatches.some(item => item.kind === 'status' && item.status === 'disconnected')).toBe(true)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })
})

describe('pocket-room-qchat / 订阅簿记', () => {
  it('切房来回：destroyed 钩子随退订摘除，不随进出次数累积', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    expect(sender.listenerCount()).toBe(1)

    await handleRoomQChatLeave('111', '222', sender)
    expect(sender.listenerCount()).toBe(0)

    await handleRoomQChatEnter('333', '444', sender)
    expect(sender.listenerCount()).toBe(1)
    await handleRoomQChatLeave('333', '444', sender)

    await handleRoomQChatEnter('111', '222', sender)
    // 三次登记、两次摘除后仍是 1：累积会让窗口关闭前就撞上监听上限告警
    expect(sender.listenerCount()).toBe(1)
  })

  it('进房失败：本次登记的钩子一并摘除', async () => {
    clientMock.connectImpl = async () => {
      throw new Error('连接超时')
    }
    const sender = fakeSender()

    await handleRoomQChatEnter('111', '222', sender)

    expect(sender.listenerCount()).toBe(0)
  })

  it('多窗口：已有频道连不上时，失败窗口不留在订阅表（收不到推送）', async () => {
    const first = fakeSender()
    await handleRoomQChatEnter('111', '222', first)
    clientMock.instances[0].connected = false
    clientMock.connectImpl = async () => {
      throw new Error('重连失败')
    }
    const second = fakeSender()

    expect((await handleRoomQChatEnter('111', '222', second)).ok).toBe(false)
    expect(second.listenerCount()).toBe(0)

    // 模拟原连接恢复，新窗口先前失败的登记不得复活
    clientMock.instances[0].connected = true
    sendMock.calls = []
    const onMessage = clientMock.instances[0].options.onMessage as (message: unknown) => void
    onMessage({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls.filter(([target]) => target === second)).toHaveLength(0)
    expect(sendMock.calls.filter(([target]) => target === first)).toHaveLength(1)
  })

  it('订阅失败：连接已建立也要回收（不留占着账号在线态的空转连接）', async () => {
    // 连接已通时空转连接会把手机端顶下线
    let connectedWhenSubscribing = false
    clientMock.subscribeImpl = async () => {
      connectedWhenSubscribing = clientMock.instances[0].connected
      throw new Error('订阅被拒')
    }
    const sender = fakeSender()

    expect((await handleRoomQChatEnter('111', '222', sender)).ok).toBe(false)
    expect(connectedWhenSubscribing).toBe(true)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    await expect(sendRoomMessage('111', '222', sender, '在吗')).rejects.toThrow('房间连接已失效，请重新进入房间')
  })

  it('建连途中的错误不推 disconnected（状态留在 connecting）', async () => {
    clientMock.connectImpl = async () => {
      const onError = clientMock.instances[0].options.onError as (error: Error) => void
      onError(new Error('握手异常'))
      throw new Error('握手异常')
    }
    const sender = fakeSender()

    await handleRoomQChatEnter('111', '222', sender)

    const statuses = sendMock.calls
      .filter(([, channel]) => channel === 'pocketRoomBatch')
      .map(([, , batch]) => (batch as { status?: string }).status)
    expect(statuses).toContain('connecting')
    expect(statuses).not.toContain('disconnected')
  })
})

describe('pocket-room-qchat / 发送', () => {
  async function enter() {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    return sender
  }

  it('同频道的只读窗口与未订阅窗口不能借用普通窗口权限', async () => {
    const sender = await enter()
    const preview = fakeSender()
    await handleRoomQChatEnter('111', '222', preview, false, false, true)
    expect(() => assertRoomWriteAllowed(preview, '222')).toThrow('只读')
    expect(() => assertRoomWriteAllowed(sender, '222')).not.toThrow()
    await expect(sendRoomMessage('111', '222', preview, '测试')).rejects.toThrow('只读')
    await expect(sendRoomMessage('111', '222', fakeSender(), '测试')).rejects.toThrow('房间连接已失效')
    expect(clientMock.instances[0].sendCalls).toHaveLength(0)
  })

  it('权限未知 / 归属错误 / 禁言：主进程拒绝发送与实时消息', async () => {
    const sender = await enter()
    const push = clientMock.instances[0].options.onMessage as (message: Record<string, unknown>) => void
    authMock.permissions = {}
    sendMock.calls = []
    push({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toEqual([])
    await expect(sendRoomMessage('111', '222', sender, '测试')).rejects.toThrow('无法确认')
    authMock.permissions['222'] = { cdTime: 0, serverId: 'other' }
    sendMock.calls = []
    push({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toEqual([])
    await expect(sendRoomMessage('111', '222', sender, '测试')).rejects.toThrow('无法确认')
    authMock.permissions['222'] = new Error('无法进入', { cause: { kind: 'contribution' } })
    sendMock.calls = []
    push({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toEqual([])
    authMock.permissions['222'] = { cdTime: 0, sendText: false }
    await expect(sendRoomMessage('111', '222', sender, '测试')).rejects.toThrow('禁止发言')
    expect(clientMock.instances[0].sendCalls).toHaveLength(0)
  })

  it('推送权限查询异常：只通知普通订阅窗口 sync-needed，不转发消息内容', async () => {
    const sender = await enter()
    await handleRoomQChatEnter('111', '222', fakeSender(), false, false, true)
    const push = clientMock.instances[0].options.onMessage as (message: Record<string, unknown>) => void
    sendMock.calls = []
    authMock.permissions['222'] = new Error('请求超时')
    push({ serverId: '111', channelId: '222', body: 'test' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toEqual([[sender, 'pocketRoomBatch', { kind: 'sync-needed', serverId: '111', channelId: '222' }]])
  })

  it('推送权限查询返回 unknown 业务错误：仍通知 sync-needed，不当作明确门禁拒绝', async () => {
    const sender = await enter()
    await handleRoomQChatEnter('111', '222', fakeSender(), false, false, true)
    const push = clientMock.instances[0].options.onMessage as (message: Record<string, unknown>) => void
    sendMock.calls = []
    authMock.permissions['222'] = new Error('系统繁忙', { cause: { kind: 'unknown', status: 500, message: '系统繁忙' } })
    push({ serverId: '111', channelId: '222', body: 'test' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toEqual([[sender, 'pocketRoomBatch', { kind: 'sync-needed', serverId: '111', channelId: '222' }]])
  })

  it('等待权限或资料时切到只读，迟到的发送作废', async () => {
    const sender = await enter()
    const profile = Promise.withResolvers<typeof authMock.profile>()
    authMock.profileImpl = () => profile.promise
    const pending = sendRoomMessage('111', '222', sender, '测试')
    await vi.advanceTimersByTimeAsync(0)
    await handleRoomQChatEnter('111', '222', sender, false, false, true)
    profile.resolve(authMock.profile)
    await expect(pending).rejects.toThrow('房间连接已变更')
    expect(clientMock.instances[0].sendCalls).toHaveLength(0)
  })

  it('文本发送：回显由发送入参与 ACK 合成（ACK 只回 ID 与时刻）', async () => {
    const sender = await enter()

    const result = await sendRoomMessage('111', '222', sender, '大家晚安')

    expect(result.msgIdClient).toBe('ack-client-1')
    expect(result.message).toMatchObject({
      serverId: '111',
      channelId: '222',
      fromAccount: 'acc-me',
      fromNick: '我',
      type: 0,
      body: '大家晚安',
      attachment: '',
      msgIdClient: result.msgIdClient,
      msgIdServer: 'ack-server-1',
      time: 1728000009,
    })
    // ext 是真实构造的发言者快照，不是空壳
    expect(JSON.parse(result.message.ext).user).toMatchObject({ userId: 999, nickName: '我' })
    // 入参：type=text、正文在 body、msgIdClient 为 32 位 hex
    expect(clientMock.instances[0].sendCalls[0]).toMatchObject({
      type: 'text',
      body: '大家晚安',
      msgIdClient: expect.stringMatching(/^[0-9a-f]{32}$/),
    })
  })

  it('房间上下文生效装扮：用 starId 查询 dress_up/use 并写入 ext 的 pfUrl/bubbleId', async () => {
    const sender = await enter()
    authMock.permissions['222'] = { cdTime: 0, sendText: true, ownerId: 12345 }
    authMock.dressUp = { avatarFrame: '/room-frame.png', bubbleId: '777' }
    const result = await sendRoomMessage('111', '222', sender, '专属装扮')
    expect(authMock.dressUpCalls).toContain(12345)
    const ext = JSON.parse(result.message.ext)
    expect(ext.user.pfUrl).toBe('/room-frame.png')
    expect(ext.bubbleId).toBe('777')
  })

  it('生效装扮查询失败（null）时回落全局 pfUrl 与 room/info 的 bubbleId', async () => {
    const sender = await enter()
    authMock.permissions['222'] = { cdTime: 0, sendText: true, ownerId: 12345, bubbleId: '555' }
    authMock.dressUp = null
    authMock.profile.pfUrl = '/global-frame.png'
    const result = await sendRoomMessage('111', '222', sender, '回落全局')
    const ext = JSON.parse(result.message.ext)
    expect(ext.user.pfUrl).toBe('/global-frame.png')
    expect(ext.bubbleId).toBe('555')
  })

  it('生效装扮查询成功返回空值时覆盖旧缓存（卸下头像框 / 切回默认气泡）', async () => {
    const sender = await enter()
    authMock.permissions['222'] = { cdTime: 0, sendText: true, ownerId: 12345, bubbleId: '555' }
    authMock.profile.pfUrl = '/stale-frame.png'
    authMock.dressUp = { avatarFrame: '', bubbleId: '' }
    const result = await sendRoomMessage('111', '222', sender, '已卸下')
    const ext = JSON.parse(result.message.ext)
    expect(ext.user.pfUrl).toBe('')
    expect(ext.bubbleId).toBe('0')
  })

  it('回复消息对齐 APK sendReplyTextMsg，bubbleId 固定为 0', async () => {
    const sender = await enter()
    authMock.permissions['222'] = { cdTime: 0, sendText: true, ownerId: 12345, bubbleId: '555' }
    authMock.dressUp = { avatarFrame: '/room-frame.png', bubbleId: '777' }
    const result = await sendRoomMessage('111', '222', sender, '回复你', {
      msgIdClient: 'orig-1',
      senderName: '成员甲',
      text: '原消息',
    })
    const ext = JSON.parse(result.message.ext)
    expect(ext.user.pfUrl).toBe('/room-frame.png')
    expect(ext.bubbleId).toBe('0')
  })

  it('等待发言资料期间账号重置：旧会话不再发送消息', async () => {
    const sender = await enter()
    let release!: () => void
    authMock.profileImpl = () => new Promise((resolve) => {
      release = () => resolve(authMock.profile)
    })
    const pending = sendRoomMessage('111', '222', sender, '切号')
    expect(release).toBeTypeOf('function')

    resetRoomQChatSessions()
    release()
    await expect(pending).rejects.toThrow('登录状态已变更，请重新进入房间')
    expect(clientMock.instances[0].sendCalls).toHaveLength(0)
  })

  it('回复发送：回显 type=100、附件带 replyInfo', async () => {
    const sender = await enter()

    const result = await sendRoomMessage('111', '222', sender, '不客气～', {
      msgIdClient: 'orig-1',
      senderName: '成员甲',
      text: '谢谢应援',
    })

    expect(result.message.type).toBe(100)
    expect(JSON.parse(result.message.attachment)).toMatchObject({
      messageType: 'REPLY',
      replyInfo: { replyMessageId: 'orig-1', replyName: '成员甲', text: '不客气～' },
    })
  })

  it('冷却 1.5s 内拒发；到点放行', async () => {
    const sender = await enter()
    await sendRoomMessage('111', '222', sender, '第一条')

    await vi.advanceTimersByTimeAsync(1400)
    await expect(sendRoomMessage('111', '222', sender, '太快')).rejects.toThrow('发送太快，请')

    await vi.advanceTimersByTimeAsync(200)
    await expect(sendRoomMessage('111', '222', sender, '第二条')).resolves.toMatchObject({ msgIdServer: 'ack-server-1' })
  })

  it('服务端 cdTime 才是真实窗口：1.5s 后仍拒发，满 10s 才放行', async () => {
    // 实测：常规房间 userFunction.cdTime=10，只按本地 1.5s 放行等于把拒绝留给服务端
    authMock.permissions['222'] = { cdTime: 10 }
    const sender = await enter()
    await sendRoomMessage('111', '222', sender, '第一条')

    await vi.advanceTimersByTimeAsync(2000)
    await expect(sendRoomMessage('111', '222', sender, '太快')).rejects.toThrow('发送太快，请 8 秒后再试')

    await vi.advanceTimersByTimeAsync(8100)
    await expect(sendRoomMessage('111', '222', sender, '第二条')).resolves.toMatchObject({ msgIdServer: 'ack-server-1' })
  })

  it('发送失败：冷却清零（网络抖动不该让用户干等 1.5s）', async () => {
    const sender = await enter()
    clientMock.sendImpl = async () => {
      throw new Error('发送被拒')
    }

    await expect(sendRoomMessage('111', '222', sender, '失败一条')).rejects.toThrow('发送被拒')

    clientMock.sendImpl = null
    await expect(sendRoomMessage('111', '222', sender, '重发')).resolves.toBeTruthy()
  })

  it('未订阅的频道：拒绝发送（防切房后发到旧频道）', async () => {
    await expect(sendRoomMessage('999', '888', fakeSender(), '在吗')).rejects.toThrow('房间连接已失效，请重新进入房间')
  })

  it('发言强制刷新权限（force=true），推送复核走短缓存（force=false）', async () => {
    const sender = await enter()
    authMock.inspectCalls = []
    const push = clientMock.instances[0].options.onMessage as (message: Record<string, unknown>) => void
    push({ serverId: '111', channelId: '222', body: 'hi' })
    await vi.advanceTimersByTimeAsync(0)
    expect(authMock.inspectCalls).toEqual([{ channelId: '222', force: false }])

    authMock.inspectCalls = []
    await sendRoomMessage('111', '222', sender, '发言')
    expect(authMock.inspectCalls).toEqual([{ channelId: '222', force: true }])
  })
})

describe('pocket-room-qchat / 广播去重与并发订阅', () => {
  it('切房双订窗口期内，同一窗口只收到一次状态事件且消息按频道隔离', async () => {
    const winA = fakeSender()
    const winB = fakeSender()
    await handleRoomQChatEnter('111', '222', winA)
    await handleRoomQChatEnter('111', '333', winA)
    await handleRoomQChatEnter('111', '333', winB)

    sendMock.calls.length = 0
    const instance = clientMock.instances[0]
    ;(instance.options.onReconnecting as ((attempt: number) => void))(1)

    // winA 同时在两个频道下，去重后只推一次；winB 同样一次
    expect(sendMock.calls.filter(call => call[0] === winA)).toHaveLength(1)
    expect(sendMock.calls.filter(call => call[0] === winB)).toHaveLength(1)

    sendMock.calls.length = 0
    ;(instance.options.onMessage as ((msg: Record<string, unknown>) => void))({
      serverId: '111',
      channelId: '222',
      fromAccount: 'star',
      fromClientType: 0,
      fromNick: '成员',
      type: 0,
      body: '你好',
      attachment: '',
      ext: '',
      msgIdClient: 'c1',
      msgIdServer: 's1',
      time: 1728000010,
    })
    await vi.advanceTimersByTimeAsync(0)

    // 222 的消息不推给只订 333 的 winB
    expect(sendMock.calls.filter(call => call[0] === winA)).toHaveLength(1)
    expect(sendMock.calls.filter(call => call[0] === winB)).toHaveLength(0)
  })

  it('并发进入同一新频道时，后进者等待在途订阅完成后才返回 ok', async () => {
    const winA = fakeSender()
    const winB = fakeSender()
    let releaseSubscribe!: () => void
    clientMock.subscribeImpl = () => new Promise<void>((resolve) => {
      releaseSubscribe = resolve
    })

    const enterA = handleRoomQChatEnter('111', '222', winA)
    await vi.waitFor(() => expect(releaseSubscribe).toBeTypeOf('function'))

    let enterBDone = false
    const enterB = handleRoomQChatEnter('111', '222', winB).then((res) => {
      enterBDone = true
      return res
    })

    await vi.advanceTimersByTimeAsync(0)
    // 在途订阅未结束前，后进者不得提前返回 ok
    expect(enterBDone).toBe(false)

    releaseSubscribe()
    await expect(enterA).resolves.toEqual({ ok: true })
    await expect(enterB).resolves.toEqual({ ok: true })
    expect(enterBDone).toBe(true)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(1)
  })
})

describe('pocket-room-qchat / dev 历史直读（24/16）', () => {
  it('独立查询：建会话并连接，latest-first 排序并给出游标', async () => {
    clientMock.historyImpl = async () => [
      { serverId: '111', channelId: '222', time: 1000, msgIdServer: 's1', body: '旧' },
      { serverId: '111', channelId: '222', time: 2000, msgIdServer: 's2', body: '新' },
    ]

    const page = await fetchRoomQChatHistory({
      serverId: '111',
      channelId: '222',
      beginTime: 0,
      endTime: 0,
      limit: 2,
    })

    expect(page.messages.map(item => item.msgIdServer)).toEqual(['s2', 's1'])
    expect(page.hasMore).toBe(true)
    expect(page.nextTime).toBe(1000)
    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    expect(clientMock.instances[0].historyCalls).toEqual([
      { serverId: '111', channelId: '222', beginTime: 0, endTime: 0, excludeMsgId: undefined, limit: 2, reverse: false },
    ])
  })

  it('未满页：hasMore=false 且 nextTime=0；空回包同口径', async () => {
    clientMock.historyImpl = async () => [
      { serverId: '111', channelId: '222', time: 3000, msgIdServer: 's3', body: 'only' },
    ]
    const page = await fetchRoomQChatHistory({ serverId: '111', channelId: '222', limit: 100 })
    expect(page.hasMore).toBe(false)
    expect(page.nextTime).toBe(0)

    clientMock.historyImpl = async () => []
    const empty = await fetchRoomQChatHistory({ serverId: '111', channelId: '222', limit: 100 })
    expect(empty).toEqual({ messages: [], hasMore: false, nextTime: 0 })
  })

  it('与进房订阅共用账号会话（不新建第二条 QChat 连接）', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    clientMock.historyImpl = async () => []

    await fetchRoomQChatHistory({ serverId: '111', channelId: '222' })

    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    expect(clientMock.instances[0].historyCalls).toHaveLength(1)
  })

  it('连接被认证拒绝：清登录态并抛可读错误', async () => {
    clientMock.connectImpl = async () => {
      throw codedError('禁止访问', 403)
    }

    await expect(fetchRoomQChatHistory({ serverId: '111', channelId: '222' }))
      .rejects
      .toThrow('登录已过期，请重新登录口袋48账号')
    expect(expireAuthMock).toHaveBeenCalledTimes(1)
  })

  it('历史请求业务失败（含 403/302）只回失败，不清登录态', async () => {
    clientMock.historyImpl = async () => {
      throw codedError('读取房间历史消息失败（403）', 403)
    }

    await expect(fetchRoomQChatHistory({ serverId: '111', channelId: '222' }))
      .rejects
      .toThrow('读取房间历史消息失败（403）')
    expect(expireAuthMock).not.toHaveBeenCalled()
  })

  it('纯历史会话空闲 60s 自动销毁，不常驻连接', async () => {
    clientMock.historyImpl = async () => []
    await fetchRoomQChatHistory({ serverId: '111', channelId: '222' })

    expect(clientMock.instances[0].destroyCalls).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it('参数非法直接拒绝，不建会话', async () => {
    await expect(fetchRoomQChatHistory({ serverId: '0', channelId: '222' })).rejects.toThrow('缺少有效的房间')
    await expect(fetchRoomQChatHistory({ serverId: '111', channelId: 'abc' })).rejects.toThrow('缺少有效的房间')
    expect(clientMock.instances).toHaveLength(0)
  })

  it('回包逐条校验 serverId / channelId，串房直接拒绝', async () => {
    clientMock.historyImpl = async () => [
      { serverId: '111', channelId: '999', time: 1000, msgIdServer: 's1', body: '别房消息' },
    ]
    await expect(fetchRoomQChatHistory({ serverId: '111', channelId: '222' }))
      .rejects
      .toThrow('云信历史消息与当前频道不一致')
  })

  it('只读订阅前置：未订阅窗口不能读历史；只读订阅拒绝写入，切回普通订阅/退订后恢复', async () => {
    const sender = fakeSender()
    const other = fakeSender()
    clientMock.historyImpl = async () => [
      { serverId: '111', channelId: '222', time: 1000, msgIdServer: 's1', body: '历史' },
    ]

    // 未建立只读订阅：带 sender 的 dev 读取被拒绝
    await expect(fetchRoomQChatHistory({ serverId: '111', channelId: '222' }, sender))
      .rejects
      .toThrow('房间历史预览尚未订阅')

    expect(await handleRoomQChatEnter('111', '222', sender, false, false, true)).toEqual({ ok: true })
    expect(hasRoomQChatSubscription('111', '222', sender, true)).toBe(true)
    expect(hasRoomQChatSubscription('111', '222', sender, false)).toBe(false)

    const page = await fetchRoomQChatHistory({ serverId: '111', channelId: '222' }, sender)
    expect(page.messages).toHaveLength(1)
    // 只读订阅窗口被禁止写操作；其他频道 / 其他普通订阅窗口不受影响
    expect(() => assertRoomWriteAllowed(sender, '222')).toThrow('只读预览不允许此操作')
    expect(() => assertRoomWriteAllowed(sender, '333')).not.toThrow()
    expect(await handleRoomQChatEnter('111', '222', other)).toEqual({ ok: true })
    expect(() => assertRoomWriteAllowed(other, '222')).not.toThrow()

    // 同窗口同频道切回普通订阅：写保护解除
    expect(await handleRoomQChatEnter('111', '222', sender)).toEqual({ ok: true })
    expect(hasRoomQChatSubscription('111', '222', sender, true)).toBe(false)
    expect(hasRoomQChatSubscription('111', '222', sender, false)).toBe(true)
    expect(() => assertRoomWriteAllowed(sender, '222')).not.toThrow()

    // 退订 / 窗口销毁后不再有只读订阅残留
    await handleRoomQChatLeave('111', '222', sender)
    expect(hasRoomQChatSubscription('111', '222', sender, true)).toBe(false)
  })

  it('只读订阅不接收实时消息推送', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender, false, false, true)
    sendMock.calls = []

    const onMessage = clientMock.instances[0].options.onMessage as (message: Record<string, unknown>) => void
    onMessage({
      serverId: '111',
      channelId: '222',
      fromAccount: 'acc-1',
      fromClientType: 0,
      fromNick: '甲',
      type: 0,
      body: '实时消息',
      attachment: '',
      ext: '',
      msgIdClient: 'c1',
      msgIdServer: 's1',
      time: 1000,
    })

    expect(sendMock.calls.some(([, channel]) => channel === 'pocketRoomBatch')).toBe(false)
  })

  it('写保护守卫对空 / 非字符串 channelId 抛出可读错误而非 TypeError', () => {
    const sender = fakeSender()
    expect(() => assertRoomWriteAllowed(sender, undefined)).toThrow('房间频道 ID 无效')
    expect(() => assertRoomWriteAllowed(sender, null)).toThrow('房间频道 ID 无效')
    expect(() => assertRoomWriteAllowed(sender, '')).toThrow('房间频道 ID 无效')
    expect(() => assertRoomWriteAllowed(sender, { channelId: '222' })).toThrow('房间频道 ID 无效')
  })
})

describe('pocket-room-qchat / 重进失败回滚', () => {
  it('同频道同模式重进失败：保留调用前已有的订阅与 destroyed 钩子', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    const client = clientMock.instances[0]
    client.connected = false
    clientMock.connectImpl = async () => {
      throw new Error('连接超时')
    }

    const result = await handleRoomQChatEnter('111', '222', sender)

    expect(result).toEqual({ ok: false, message: '连接超时' })
    // 原有订阅不能被 catch 误摘，窗口仍保有该频道订阅与 destroyed 钩子
    expect(sender.listenerCount()).toBe(1)
    expect(() => assertRoomWriteAllowed(sender, '222')).not.toThrow()
    // 模拟连接恢复后，保留的订阅仍可确认使用
    client.connected = true
    expect(hasRoomQChatSubscription('111', '222', sender, false)).toBe(true)
  })

  it('同频道只读 ↔ 普通模式切换失败：恢复旧只读订阅并保持写保护', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender, false, false, true)
    const client = clientMock.instances[0]
    client.connected = false
    clientMock.connectImpl = async () => {
      throw new Error('连接超时')
    }

    const result = await handleRoomQChatEnter('111', '222', sender, false, false, false)

    expect(result).toEqual({ ok: false, message: '连接超时' })
    expect(() => assertRoomWriteAllowed(sender, '222')).toThrow('只读预览不允许此操作')
    expect(sender.listenerCount()).toBe(1)
    // 模拟连接恢复后，旧只读订阅仍在
    client.connected = true
    expect(hasRoomQChatSubscription('111', '222', sender, true)).toBe(true)
    expect(hasRoomQChatSubscription('111', '222', sender, false)).toBe(false)

    // 再次切换普通模式成功，写保护解除
    clientMock.connectImpl = null
    expect(await handleRoomQChatEnter('111', '222', sender)).toEqual({ ok: true })
    expect(hasRoomQChatSubscription('111', '222', sender, false)).toBe(true)
    expect(() => assertRoomWriteAllowed(sender, '222')).not.toThrow()
    expect(sender.listenerCount()).toBe(1)
  })

  it('同会话已有其他频道时，新频道确认失败回滚应主动退订避免幽灵订阅', async () => {
    const keepSender = fakeSender()
    await handleRoomQChatEnter('111', '222', keepSender)
    const client = clientMock.instances[0]
    // 模拟新频道 subscribeChannel 在途完成瞬间连接已断开，confirmedConnection 校验失败
    clientMock.subscribeImpl = async () => {
      client.connected = false
    }
    const secondSender = fakeSender()

    const result = await handleRoomQChatEnter('333', '444', secondSender)

    expect(result).toEqual({ ok: false, message: '房间连接已变更，请重试' })
    // 会话仍有 111:222 不得销毁，但必须主动退订 333:444 清理底层订阅表
    expect(client.destroyCalls).toBe(0)
    expect(client.unsubscribeCalls).toEqual([{ serverId: '333', channelId: '444' }])
    expect(secondSender.listenerCount()).toBe(0)
  })
})

describe('房间提醒与窗口共享连接', () => {
  function watch(channelId: string) {
    return watchRoomChannel('111', channelId, false, { wanted: () => true, receive: vi.fn(), lost: vi.fn() })
  }

  function startAlerts(count: number) {
    const alerts = new RoomAlerts({
      watch: watchRoomChannel,
      allowed: () => true,
      show: vi.fn(),
      prepare: () => true,
      preview: vi.fn(),
      hint: vi.fn(),
      clear: vi.fn(),
    }, () => false)
    alerts.sync(Array.from({ length: count }, (_, i) => ({
      userId: i + 1,
      channelId: String(i + 500),
      kind: 'room',
      serverId: '111',
      visitor: false,
      live: true,
      room: true,
    })))
    return alerts
  }

  it('限速队列逐个订阅 20 个频道时，只取一次凭据并建一条连接', async () => {
    const credentials = vi.fn(async () => authMock.credentials)
    authMock.credentialsImpl = credentials
    const alerts = startAlerts(20)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(credentials).toHaveBeenCalledTimes(1)
    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(20)
    alerts.reset()
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it.each(['取凭据', '建连'])('95 个频道在%s立即失败时共享指数退避，恢复后同一连接继续订阅', async (phase) => {
    let offline = true
    const credentials = vi.fn(async () => {
      if (offline && phase === '取凭据')
        throw new Error('网络不可用')
      return authMock.credentials
    })
    authMock.credentialsImpl = credentials
    clientMock.connectImpl = async () => {
      if (offline)
        throw new Error('连接被拒绝')
    }
    const alerts = startAlerts(95)
    await vi.advanceTimersByTimeAsync(59_999)
    // 5s / 10s / 20s / 40s 的共享冷却下，首分钟最多 4 次尝试。
    expect(credentials).toHaveBeenCalledTimes(4)
    expect(clientMock.instances).toHaveLength(phase === '建连' ? 4 : 0)
    expect(clientMock.instances.every(client => client.connectCalls === 1 && client.destroyCalls === 1)).toBe(true)

    offline = false
    await vi.advanceTimersByTimeAsync(180_000)
    expect(credentials).toHaveBeenCalledTimes(5)
    expect(clientMock.instances.at(-1)?.subscribeCalls).toHaveLength(95)
    alerts.reset()
  })

  it('前后台并发进入共享在途凭据与建连，释放最后一个频道后不缓存令牌', async () => {
    let finishConnect!: () => void
    clientMock.connectImpl = () => new Promise<void>((resolve) => {
      finishConnect = resolve
    })
    const credentials = vi.fn(async () => authMock.credentials)
    authMock.credentialsImpl = credentials
    const win = fakeSender()
    const first = watch('222')
    const enter = handleRoomQChatEnter('111', '222', win)
    await vi.advanceTimersByTimeAsync(0)
    const second = watch('333')
    await vi.advanceTimersByTimeAsync(0)
    expect(credentials).toHaveBeenCalledTimes(1)
    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    finishConnect()
    const [stopFirst, result, stopSecond] = await Promise.all([first, enter, second])
    expect(result).toEqual({ ok: true })
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(2)
    stopFirst()
    stopSecond()
    await handleRoomQChatLeave('111', '222', win)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    clientMock.connectImpl = null
    const stop = await watch('444')
    expect(credentials).toHaveBeenCalledTimes(2)
    stop()
  })

  it('断线期间后台等待原连接自动恢复，前台主动进房仍可立即重连', async () => {
    const credentials = vi.fn(async () => authMock.credentials)
    authMock.credentialsImpl = credentials
    const stop = await watch('222')
    const client = clientMock.instances[0]
    client.connected = false
    await expect(watch('333')).rejects.toThrow('等待已有房间连接恢复')
    expect(client.connectCalls).toBe(1)
    expect(await handleRoomQChatEnter('111', '333', fakeSender())).toEqual({ ok: true })
    expect(client.connectCalls).toBe(2)
    expect(credentials).toHaveBeenCalledTimes(1)
    stop()
  })

  it('前台可主动越过后台冷却，成功建连后清除冷却；订阅 403 不影响其它频道', async () => {
    clientMock.connectImpl = async () => {
      throw new Error('连接超时')
    }
    await expect(watch('222')).rejects.toThrow('连接超时')
    clientMock.connectImpl = null
    const win = fakeSender()
    expect(await handleRoomQChatEnter('111', '333', win)).toEqual({ ok: true })
    await handleRoomQChatLeave('111', '333', win)
    clientMock.subscribeImpl = async () => {
      throw codedError('订阅被拒（403）', 403)
    }
    await expect(watch('444')).rejects.toThrow('订阅被拒（403）')
    clientMock.subscribeImpl = null
    const stop = await watch('555')
    expect(expireAuthMock).not.toHaveBeenCalled()
    stop()
  })

  it('凭据接口的 HTTP 403 不会让当前频道进入权限拒绝的长冷却', async () => {
    const credentials = vi.fn(async () => authMock.credentials)
    authMock.credentialsImpl = credentials.mockRejectedValueOnce(new Error('接口异常（HTTP 403）'))
    const alerts = startAlerts(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(credentials).toHaveBeenCalledTimes(2)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(1)
    expect(expireAuthMock).not.toHaveBeenCalled()
    alerts.reset()
  })

  it('取云信地址时的 HTTP 403 走连接退避，不能被当作频道订阅拒绝', async () => {
    clientMock.connectImpl = vi.fn(async () => {}).mockRejectedValueOnce(new Error('获取云信地址失败（HTTP 403）'))
    const alerts = startAlerts(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(clientMock.connectImpl).toHaveBeenCalledTimes(2)
    expect(clientMock.instances[1].subscribeCalls).toHaveLength(1)
    expect(expireAuthMock).not.toHaveBeenCalled()
    alerts.reset()
  })

  it('原账号连接不会跨登录世代复用，旧释放钩子也不影响新账号', async () => {
    const stopOld = await watch('222')
    authMock.generation += 1
    authMock.credentials = { accid: 'next', token: 'next-token' }
    const stopNext = await watch('222')
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    expect(clientMock.instances[1].options.account).toBe('next')
    stopOld()
    expect(clientMock.instances[1].destroyCalls).toBe(0)
    stopNext()
    expect(clientMock.instances[1].destroyCalls).toBe(1)
  })

  it('旧登录世代的在途凭据与退避不会阻止新账号订阅', async () => {
    let finishOld!: () => void
    authMock.credentialsImpl = () => new Promise((resolve) => {
      finishOld = () => resolve({ accid: 'old', token: 'old-token' })
    })
    const stale = watch('222')
    authMock.generation += 1
    authMock.credentialsImpl = async () => {
      throw new Error('网络不可用')
    }
    await expect(watch('333')).rejects.toThrow('获取房间连接凭据失败')
    authMock.generation += 1
    authMock.credentialsImpl = null
    const stop = await watch('444')
    finishOld()
    await expect(stale).rejects.toThrow()
    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].options.account).toBe('acc-me')
    stop()
  })

  it('等待凭据时重置会话，迟到的凭据不会重新建连', async () => {
    const pending = watch('222')
    resetRoomQChatSessions()
    await expect(pending).rejects.toThrow('登录状态已变更')
    expect(clientMock.instances).toHaveLength(0)
  })

  it('共享建连认证失败只过期一次，强制重连后旧连接迟到的认证错误无效', async () => {
    clientMock.connectImpl = async () => {
      throw codedError('凭证无效', 302)
    }
    const failed = await Promise.allSettled([watch('222'), watch('333')])
    expect(failed.every(item => item.status === 'rejected')).toBe(true)
    expect(expireAuthMock).toHaveBeenCalledTimes(1)
    resetRoomQChatSessions()
    expireAuthMock.mockClear()
    let failOld!: () => void
    clientMock.connectImpl = () => new Promise<void>((_resolve, reject) => {
      failOld = () => reject(codedError('凭证无效', 302))
    })
    const old = watch('222')
    await vi.advanceTimersByTimeAsync(0)
    clientMock.connectImpl = null
    expect(await handleRoomQChatEnter('111', '444', fakeSender(), true)).toEqual({ ok: true })
    failOld()
    await expect(old).rejects.toThrow()
    expect(expireAuthMock).not.toHaveBeenCalled()
  })

  it('一个底层订阅，最后一个使用方离开才断开，后台不能发言或查历史', async () => {
    const win = fakeSender()
    const interest = { wanted: () => true, receive: vi.fn(), lost: vi.fn() }
    const stop = await watchRoomChannel('111', '222', true, interest)
    const client = clientMock.instances[0]
    await expect(sendRoomMessage('111', '222', win, '测试')).rejects.toThrow('连接已失效')
    expect(await readSubscribedRoomHistory('111', '222', 0, '', win)).toBeNull()
    await handleRoomQChatEnter('111', '222', win)
    await readSubscribedRoomHistory('111', '222', 1730000000000, '123', win)
    expect(client.historyCalls).toEqual([expect.objectContaining({ limit: 50, excludeMsgId: '123', endTime: 1730000000000 })])
    expect(clientMock.instances).toHaveLength(1)
    expect(client.subscribeCalls).toHaveLength(1)
    await handleRoomQChatLeave('111', '222', win)
    expect(client.destroyCalls).toBe(0)
    const emit = client.options.onMessage as (message: unknown) => void
    emit({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(interest.receive).toHaveBeenCalledTimes(1)
    expect(win.listenerCount()).toBe(0)
    stop()
    expect(client.unsubscribeCalls).toHaveLength(1)
    expect(client.destroyCalls).toBe(1)
    emit({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(interest.receive).toHaveBeenCalledTimes(1)
  })

  it('纯后台先过滤无关发言，进房后前台仍能接收粉丝消息，断线状态同步到后台', async () => {
    const win = fakeSender()
    const interest = {
      wanted: () => true,
      accepts: () => false,
      receive: vi.fn(),
      lost: vi.fn(),
      connectionChanged: vi.fn(),
    }
    const stop = await watchRoomChannel('111', '222', false, interest)
    const client = clientMock.instances[0]
    const emit = client.options.onMessage as (message: unknown) => void
    const fan = { serverId: '111', channelId: '222', body: '粉丝消息' }
    emit(fan)
    await vi.advanceTimersByTimeAsync(0)
    expect(authMock.inspectCalls).toHaveLength(0)
    await handleRoomQChatEnter('111', '222', win)
    emit(fan)
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toContainEqual([win, 'pocketRoomBatch', { kind: 'message', message: fan }])
    expect(interest.receive).not.toHaveBeenCalled()
    expect(client.subscribeCalls).toHaveLength(1)
    ;(client.options.onDisconnected as () => void)()
    ;(client.options.onConnected as () => void)()
    expect(interest.connectionChanged.mock.calls).toEqual([[false], [true]])
    stop()
    await handleRoomQChatLeave('111', '222', win)
  })

  it('后台独占订阅也要复核权限，门禁、关房和网络错误都不向提醒服务转发正文', async () => {
    const interest = { wanted: () => true, receive: vi.fn(), lost: vi.fn() }
    const stop = await watchRoomChannel('111', '222', false, interest)
    const push = clientMock.instances[0].options.onMessage as (message: unknown) => void
    const message = { serverId: '111', channelId: '222', body: '消息' }
    for (const permission of [
      new Error('无法进入', { cause: { kind: 'contribution' } }),
      new Error('请求超时'),
      { cdTime: 0, hasMsgBoard: false },
      { cdTime: 0, serverId: 'other' },
    ]) {
      authMock.permissions['222'] = permission
      push(message)
      await vi.advanceTimersByTimeAsync(0)
      expect(interest.receive).not.toHaveBeenCalled()
    }
    authMock.permissions['222'] = { cdTime: 0 }
    push(message)
    await vi.advanceTimersByTimeAsync(0)
    expect(interest.receive).toHaveBeenCalledExactlyOnceWith(message)
    stop()
  })

  it.each([
    { status: 403, message: '访问被拒' },
    { status: 500, message: '暂无权限访问该频道' },
  ])('room/info 归类为 unknown 时仍识别明确拒绝（$status $message），历史不回退、推送不触发补拉', async ({ status, message }) => {
    const win = fakeSender()
    await handleRoomQChatEnter('111', '222', win)
    authMock.permissions['222'] = new Error(message, { cause: { kind: 'unknown', status } })
    const client = clientMock.instances[0]
    const push = client.options.onMessage as (message: unknown) => void
    sendMock.calls = []
    push({ serverId: '111', channelId: '222', body: '消息' })
    await vi.advanceTimersByTimeAsync(0)
    await expect(readSubscribedRoomHistory('111', '222', 0, '', win)).rejects.toThrow('暂无权限')
    expect(client.historyCalls).toHaveLength(0)
    expect(sendMock.calls).toEqual([])
  })

  it('room/info 瞬时业务异常仍允许历史回退 HTTP', async () => {
    const win = fakeSender()
    await handleRoomQChatEnter('111', '222', win)
    authMock.permissions['222'] = new Error('系统繁忙', { cause: { kind: 'unknown', status: 500 } })
    await expect(readSubscribedRoomHistory('111', '222', 0, '', win)).resolves.toBeNull()
    expect(clientMock.instances[0].historyCalls).toHaveLength(0)
  })

  it('已订阅历史遇到明确门禁拒绝时终止，退房重进后也不能接收上次订阅的在途回包', async () => {
    const win = fakeSender()
    const stop = await watchRoomChannel('111', '222', false, { wanted: () => true, receive: vi.fn(), lost: vi.fn() })
    await handleRoomQChatEnter('111', '222', win)
    const read = () => readSubscribedRoomHistory('111', '222', 0, '', win)
    authMock.permissions['222'] = new Error('门禁', { cause: { kind: 'question' } })
    await expect(read()).rejects.toThrow('暂无权限')
    expect(clientMock.instances[0].historyCalls).toHaveLength(0)
    authMock.permissions['222'] = { cdTime: 0 }
    const history = Promise.withResolvers<Array<Record<string, unknown>>>()
    clientMock.historyImpl = () => history.promise
    const pending = read()
    await vi.advanceTimersByTimeAsync(0)
    expect(clientMock.instances[0].historyCalls).toHaveLength(1)
    await handleRoomQChatLeave('111', '222', win)
    await handleRoomQChatEnter('111', '222', win)
    history.resolve([])
    await expect(pending).rejects.toThrow('房间连接已变更')
    stop()
  })

  it('只读窗口和其他窗口都不能借用普通历史入口', async () => {
    const win = fakeSender()
    await handleRoomQChatEnter('111', '222', win, false, false, true)
    expect(await readSubscribedRoomHistory('111', '222', 0, '', win)).toBeNull()
    expect(await readSubscribedRoomHistory('111', '222', 0, '', fakeSender())).toBeNull()
    expect(clientMock.instances[0].historyCalls).toHaveLength(0)
  })

  it('共享频道恢复被拒只断开该频道，禁止旧窗口读写，主动重进成功后恢复', async () => {
    const win = fakeSender()
    const preview = fakeSender()
    const other = fakeSender()
    const interest = { wanted: () => true, receive: vi.fn(), lost: vi.fn() }
    const stop = await watchRoomChannel('111', '222', false, interest)
    await handleRoomQChatEnter('111', '222', win)
    await handleRoomQChatEnter('111', '222', preview, false, false, true)
    await handleRoomQChatEnter('111', '333', other)
    const client = clientMock.instances[0]
    const deny = client.options.onRestoreFailed as (server: string, channel: string, denied: boolean) => boolean
    expect(deny('111', 'missing', true)).toBe(false)
    sendMock.calls = []
    const sending = sendRoomMessage('111', '222', win, '在途消息')
    expect(deny('111', '222', true)).toBe(true)
    ;(client.options.onConnected as () => void)()
    ;(client.options.onMessage as (message: unknown) => void)({ serverId: '111', channelId: '222' })
    expect(interest.lost).toHaveBeenCalledExactlyOnceWith(true)
    expect(interest.receive).not.toHaveBeenCalled()
    for (const sender of [win, preview]) {
      expect(sendMock.calls.filter(call => call[0] === sender)).toEqual([
        [sender, 'pocketRoomBatch', expect.objectContaining({ status: 'disconnected' })],
      ])
      expect(sender.listenerCount()).toBe(0)
      expect(hasRoomQChatSubscription('111', '222', sender)).toBe(false)
      expect(() => assertRoomWriteAllowed(sender, '222')).toThrow('当前窗口未进入房间')
      expect(await readSubscribedRoomHistory('111', '222', 0, '', sender)).toBeNull()
    }
    await expect(sending).rejects.toThrow('房间连接已变更')
    expect(client.sendCalls).toHaveLength(0)
    expect(sendMock.calls).toContainEqual([other, 'pocketRoomBatch', { kind: 'status', status: 'connected' }])
    expect(hasRoomQChatSubscription('111', '333', other)).toBe(true)
    expect(expireAuthMock).not.toHaveBeenCalled()
    expect(await handleRoomQChatEnter('111', '222', win)).toEqual({ ok: true })
    stop()
    expect(client.subscribeCalls.filter(call => call.channelId === '222')).toHaveLength(2)
    expect(() => assertRoomWriteAllowed(win, '222')).not.toThrow()
    expect(() => assertRoomWriteAllowed(preview, '222')).toThrow('当前窗口未进入房间')
  })

  it('仅前台频道恢复超时也隔离处理，已切号忽略迟到拒绝', async () => {
    const win = fakeSender()
    const interest = { wanted: () => true, receive: vi.fn(), lost: vi.fn() }
    await handleRoomQChatEnter('111', '222', win)
    const stop = await watchRoomChannel('111', '222', false, interest)
    const deny = clientMock.instances[0].options.onRestoreFailed as (server: string, channel: string, denied: boolean) => boolean
    stop()
    expect(deny('111', '222', false)).toBe(true)
    expect(win.listenerCount()).toBe(0)
    await handleRoomQChatEnter('111', '222', win)
    await watchRoomChannel('111', '222', false, interest)
    authMock.generation += 1
    expect(deny('111', '222', true)).toBe(false)
    expect(interest.lost).not.toHaveBeenCalled()
    expect(win.listenerCount()).toBe(1)
  })

  it('重连时仅后台频道回到限速队列，前台频道直接恢复', async () => {
    const win = fakeSender()
    const interest = { wanted: () => true, receive: vi.fn(), lost: vi.fn() }
    await handleRoomQChatEnter('111', '222', win)
    await watchRoomChannel('111', '222', false, interest)
    await watchRoomChannel('333', '444', false, interest)
    const defer = clientMock.instances[0].options.deferRestore as (server: string, channel: string) => boolean
    expect(defer('111', '222')).toBe(false)
    expect(defer('333', '444')).toBe(true)
    expect(interest.lost).toHaveBeenCalledTimes(1)
    expect(hasRoomQChatSubscription('111', '222', win)).toBe(true)
  })

  it('95 后台 + 5 前台占满 100 上限时，RoomAlerts 通过 watchRoomChannel 抢占末尾非优先频道', async () => {
    const wins = Array.from({ length: 5 }, () => fakeSender())
    for (let i = 0; i < 5; i++) {
      expect(await handleRoomQChatEnter('fg', `fg-${i + 1}`, wins[i])).toEqual({ ok: true })
    }
    const alerts = new RoomAlerts({
      watch: watchRoomChannel,
      show: vi.fn(),
      allowed: () => true,
      prepare: () => true,
      preview: vi.fn(),
      hint: vi.fn(),
      clear: vi.fn(),
    }, () => false)
    const targets = Array.from({ length: 96 }, (_, i) => ({
      kind: 'room' as const,
      serverId: 'bg',
      channelId: `bg-${i + 1}`,
      userId: i + 1,
      visitor: false,
      room: false,
      live: false,
    }))
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(alerts.isRealtime('bg-95')).toBe(true)
    expect(alerts.isRealtime('bg-96')).toBe(false)

    targets[95] = { ...targets[95], room: true }
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(1)
    expect(alerts.isRealtime('bg-96')).toBe(true)
    expect(alerts.isRealtime('bg-95')).toBe(false)
    expect(alerts.isRealtime('bg-94')).toBe(true)
    for (let i = 0; i < 5; i++) {
      expect(hasRoomQChatSubscription('fg', `fg-${i + 1}`, wins[i])).toBe(true)
    }
    alerts.sync([])
  })
})
