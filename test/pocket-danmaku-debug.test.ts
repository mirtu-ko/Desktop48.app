import type { WebContents } from 'electron'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanupPocketDanmakuSessions, handlePocketDanmakuStart } from '../src/main/pocket48/pocket-danmaku'

/**
 * 口袋聊天室调试（设置 → 开发「模拟口袋聊天室推送」）：会话枚举与报文注入由主进程持有。
 * 真实会话建在独立播放窗的 WebContents 下，故验证主进程会话表 + dev-only IPC 注册两者。
 */

const { electronMock, state, clientMock, authMock, sendMock, fsMock } = vi.hoisted(() => ({
  electronMock: {
    ipcMain: { handle: vi.fn() },
  },
  fsMock: {
    appendFileSync: vi.fn(),
  },
  state: {
    isDev: true,
  },
  clientMock: {
    instances: [] as Array<{
      options: Record<string, unknown>
      connectCalls: number
      sendCalls: unknown[]
      destroyCalls: number
    }>,
  },
  authMock: {
    credentials: { accid: 'acc-me', token: 'im-token' },
  },
  sendMock: { calls: [] as unknown[][] },
}))

vi.mock('electron', () => electronMock)
vi.mock('node:fs', () => ({ appendFileSync: fsMock.appendFileSync }))
vi.mock('../src/main/electron-platform', () => ({
  get isDev() {
    return state.isDev
  },
}))
vi.mock('../src/main/pocket48/nim-chatroom', () => ({
  NimChatroomClient: class {
    options: Record<string, unknown>
    connectCalls = 0
    sendCalls: unknown[] = []
    destroyCalls = 0

    constructor(options: Record<string, unknown>) {
      this.options = options
      clientMock.instances.push(this)
    }

    async connect(): Promise<void> {
      this.connectCalls++
    }

    async sendMessage(input: unknown): Promise<{ msgIdClient: string, msgIdServer: string, time: number }> {
      this.sendCalls.push(input)
      return { msgIdClient: 'ack-client-1', msgIdServer: 'ack-server-1', time: 1728000009 }
    }

    destroy(): void {
      this.destroyCalls++
    }
  },
}))
vi.mock('../src/main/pocket48/client-profile', () => ({
  nimIdentity: () => ({ sdkVersion: 92012, packageName: 'com.pocket.snh48.activity' }),
  POCKET_CLIENT: { appInfo: () => ({}) },
  pocketDeviceId: () => 'device-id',
}))
vi.mock('../src/main/pocket48/pocket-auth', () => ({
  IM_APP_KEY: 'fixed-app-key',
  getImCredentials: async () => authMock.credentials,
  getPocketImKey: () => 'im-key',
  getRoomSenderProfile: async () => ({}),
}))
vi.mock('../src/main/ipc/send', () => ({
  sendIpc: (...args: unknown[]) => {
    sendMock.calls.push(args)
  },
}))

const {
  DEV_POCKET_DANMAKU_CAPTURE_CHANNEL,
  DEV_POCKET_DANMAKU_CAPTURE_SET_CHANNEL,
  DEV_POCKET_DANMAKU_INJECT_CHANNEL,
  DEV_POCKET_DANMAKU_SESSIONS_CHANNEL,
  getPocketDanmakuCaptureDevState,
  injectPocketDanmakuRawForDev,
  listPocketDanmakuDevSessions,
  registerDevPocketDanmakuIPC,
  setPocketDanmakuCaptureEnabled,
} = await import('../src/main/dev/pocket-danmaku-debug')

/** 假 WebContents：只实现 destroyed 事件三件套，另暴露监听计数与触发 */
type FakeSender = WebContents & { listenerCount: () => number, emitDestroyed: () => void }

function fakeSender(): FakeSender {
  const listeners = new Set<() => void>()
  let destroyed = false
  const sender = {
    isDestroyed: () => destroyed,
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
      destroyed = true
      for (const listener of [...listeners])
        listener()
      listeners.clear()
    },
  }
  return sender as unknown as FakeSender
}

function messageBatches(): Array<{ target: unknown, batch: Record<string, unknown> }> {
  return sendMock.calls
    .filter(([, channel, batch]) => channel === 'pocketDanmakuBatch' && (batch as { kind?: string }).kind === 'messages')
    .map(([target, , batch]) => ({ target, batch: batch as Record<string, unknown> }))
}

beforeEach(() => {
  state.isDev = true
  clientMock.instances = []
  sendMock.calls = []
  fsMock.appendFileSync.mockClear()
  electronMock.ipcMain.handle.mockClear()
  cleanupPocketDanmakuSessions()
  setPocketDanmakuCaptureEnabled(false)
  vi.useFakeTimers()
})

afterEach(() => {
  cleanupPocketDanmakuSessions()
  vi.useRealTimers()
})

describe('pocket-danmaku 调试能力', () => {
  it('会话枚举读主进程会话表：含状态与订阅窗口数（忽略已销毁窗口）', async () => {
    const first = fakeSender()
    const second = fakeSender()
    await handlePocketDanmakuStart('111', 'live-1', first)
    await handlePocketDanmakuStart('111', 'live-1', second)

    expect(listPocketDanmakuDevSessions()).toEqual([
      { chatroomId: '111', liveId: 'live-1', status: 'connecting', subscribers: 2 },
    ])

    ;(clientMock.instances[0].options.onConnected as () => void)()
    expect(listPocketDanmakuDevSessions()[0].status).toBe('connected')

    second.emitDestroyed()
    expect(listPocketDanmakuDevSessions()).toEqual([
      { chatroomId: '111', liveId: 'live-1', status: 'connected', subscribers: 1 },
    ])
  })

  it('报文注入走主进程攒批链路下发到订阅窗口，不向服务端发送', async () => {
    const sender = fakeSender()
    await handlePocketDanmakuStart('111', 'live-1', sender)
    const raw = { type: 'custom', custom: { messageType: 'CLOSELIVE' } }

    expect(injectPocketDanmakuRawForDev(raw)).toEqual({ ok: true, message: '已注入到聊天室 111' })
    expect(clientMock.instances[0].sendCalls).toHaveLength(0)
    expect(messageBatches()).toHaveLength(0)

    vi.advanceTimersByTime(150)
    expect(messageBatches()).toEqual([
      {
        target: sender,
        batch: { chatroomId: '111', kind: 'messages', items: [raw] },
      },
    ])
  })

  it('聊天报文抓包开关实时控制主进程落盘', async () => {
    registerDevPocketDanmakuIPC()
    const sender = fakeSender()
    await handlePocketDanmakuStart('111', 'live-1', sender)
    const onTrace = clientMock.instances[0].options.onMessageTrace as (trace: unknown) => void
    const trace = {
      serviceId: 13,
      commandId: 7,
      serial: 1,
      resultCode: 0,
      body: Buffer.from('raw-body'),
      status: 'accepted' as const,
      message: { uuid: 'u-1', type: 'text' as const, msgType: 0, attach: '你好', text: '你好' },
    }

    expect(getPocketDanmakuCaptureDevState()).toMatchObject({ enabled: false })
    onTrace(trace)
    expect(fsMock.appendFileSync).not.toHaveBeenCalled()

    expect(setPocketDanmakuCaptureEnabled(true)).toMatchObject({ enabled: true })
    onTrace(trace)
    expect(fsMock.appendFileSync).toHaveBeenCalledTimes(1)
    const [file, line] = fsMock.appendFileSync.mock.calls[0] as [string, string]
    expect(file).toContain('desktop48-pocket-raw.ndjson')
    expect(JSON.parse(line)).toMatchObject({
      chatroomId: '111',
      liveId: 'live-1',
      status: 'accepted',
      message: { uuid: 'u-1' },
      frame: { serviceId: 13, commandId: 7, bodyText: 'raw-body' },
    })

    setPocketDanmakuCaptureEnabled(false)
    onTrace(trace)
    expect(fsMock.appendFileSync).toHaveBeenCalledTimes(1)
  })

  it('无在册会话或目标失效时返回明确失败，不抛错', () => {
    expect(listPocketDanmakuDevSessions()).toEqual([])
    expect(injectPocketDanmakuRawForDev({ type: 'custom' })).toEqual({
      ok: false,
      message: '当前没有在册的口袋聊天室会话，请先进入带口袋互动消息的直播间',
    })
    expect(injectPocketDanmakuRawForDev({ type: 'custom' }, '999')).toEqual({
      ok: false,
      message: '聊天室 999 不在册，或已失效',
    })
    expect(injectPocketDanmakuRawForDev('not-object')).toEqual({
      ok: false,
      message: '报文必须是 JSON 对象',
    })
  })
})

describe('dev pocket-danmaku IPC', () => {
  it('非开发模式不注册调试通道', () => {
    state.isDev = false
    registerDevPocketDanmakuIPC()
    expect(electronMock.ipcMain.handle).not.toHaveBeenCalled()
  })

  it('开发模式注册会话枚举与注入通道，经主进程会话表响应', async () => {
    state.isDev = true
    const sender = fakeSender()
    await handlePocketDanmakuStart('111', 'live-1', sender)

    registerDevPocketDanmakuIPC()
    expect(electronMock.ipcMain.handle).toHaveBeenCalledWith(DEV_POCKET_DANMAKU_SESSIONS_CHANNEL, expect.any(Function))
    expect(electronMock.ipcMain.handle).toHaveBeenCalledWith(DEV_POCKET_DANMAKU_INJECT_CHANNEL, expect.any(Function))
    expect(electronMock.ipcMain.handle).toHaveBeenCalledWith(DEV_POCKET_DANMAKU_CAPTURE_CHANNEL, expect.any(Function))
    expect(electronMock.ipcMain.handle).toHaveBeenCalledWith(DEV_POCKET_DANMAKU_CAPTURE_SET_CHANNEL, expect.any(Function))

    const listHandler = electronMock.ipcMain.handle.mock.calls
      .find(([channel]) => channel === DEV_POCKET_DANMAKU_SESSIONS_CHANNEL)![1] as () => unknown
    expect(listHandler()).toEqual([
      { chatroomId: '111', liveId: 'live-1', status: 'connecting', subscribers: 1 },
    ])

    const injectHandler = electronMock.ipcMain.handle.mock.calls
      .find(([channel]) => channel === DEV_POCKET_DANMAKU_INJECT_CHANNEL)![1] as (
      event: unknown,
      raw: unknown,
      chatroomId?: string,
    ) => unknown
    expect(injectHandler({}, { type: 'custom', custom: { messageType: 'CLOSELIVE' } }, '111')).toEqual({
      ok: true,
      message: '已注入到聊天室 111',
    })
    vi.advanceTimersByTime(150)
    expect(messageBatches()).toHaveLength(1)

    const captureHandler = electronMock.ipcMain.handle.mock.calls
      .find(([channel]) => channel === DEV_POCKET_DANMAKU_CAPTURE_CHANNEL)![1] as () => unknown
    expect(captureHandler()).toMatchObject({ enabled: false, file: expect.stringContaining('desktop48-pocket-raw.ndjson') })

    const captureSetHandler = electronMock.ipcMain.handle.mock.calls
      .find(([channel]) => channel === DEV_POCKET_DANMAKU_CAPTURE_SET_CHANNEL)![1] as (
      event: unknown,
      enabled: unknown,
    ) => unknown
    expect(captureSetHandler({}, true)).toMatchObject({ enabled: true })
    expect(captureHandler()).toMatchObject({ enabled: true })
    expect(captureSetHandler({}, false)).toMatchObject({ enabled: false })
  })
})
