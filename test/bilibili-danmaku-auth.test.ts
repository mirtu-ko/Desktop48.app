import type { WebContents } from 'electron'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DANMAKU_OP_AUTH,
  DANMAKU_OP_MESSAGE,
  packDanmakuPacket,
} from '../src/main/bilibili/danmaku-protocol'

const { wsMock, cookieMock, fetchState } = vi.hoisted(() => ({
  wsMock: {
    instances: [] as Array<any>,
  },
  cookieMock: {
    value: '',
  },
  fetchState: {
    nav: { isLogin: false, mid: 0 } as { isLogin: boolean, mid: number },
    getDanmuWithCookieCode: 0,
    navGate: null as Promise<void> | null,
    requests: [] as Array<{ url: string, headers: Record<string, string> }>,
  },
}))

vi.mock('ws', () => {
  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3

    url: string
    options: unknown
    readyState = FakeWebSocket.CONNECTING
    closeCalls = 0
    sent: Buffer[] = []
    private listeners = new Map<string, Array<(...args: any[]) => void>>()

    constructor(url: string, options?: unknown) {
      this.url = url
      this.options = options
      wsMock.instances.push(this)
    }

    on(event: string, listener: (...args: any[]) => void): this {
      const list = this.listeners.get(event) ?? []
      list.push(listener)
      this.listeners.set(event, list)
      return this
    }

    send(data: Buffer): void {
      this.sent.push(Buffer.from(data))
    }

    close(): void {
      this.closeCalls++
      this.readyState = FakeWebSocket.CLOSED
    }

    emit(event: string, ...args: any[]): void {
      if (event === 'open')
        this.readyState = FakeWebSocket.OPEN
      for (const listener of this.listeners.get(event) ?? [])
        listener(...args)
    }

    authBodies(): any[] {
      return this.sent
        .filter(packet => packet.readUInt32BE(8) === DANMAKU_OP_AUTH)
        .map(packet => JSON.parse(packet.subarray(16).toString('utf8')))
    }
  }
  return { default: FakeWebSocket }
})

vi.mock('../src/main/bilibili/cookie-store', () => ({
  getBilibiliCookie: async () => cookieMock.value,
}))

vi.mock('../src/main/ipc/send', () => ({
  sendIpc: () => {},
}))

const { cleanupDanmakuSessions, handleDanmakuStart, handleDanmakuStop, resetBilibiliDanmakuAuth } = await import('../src/main/bilibili/danmaku-session')

type FakeSender = WebContents & {
  listenerCount: () => number
}

function fakeSender(): FakeSender {
  const destroyed = false
  const listeners = new Set<() => void>()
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
  }
  return sender as unknown as FakeSender
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

function headerFrom(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>
}

function installFetchMock(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = headerFrom(init)
    fetchState.requests.push({ url, headers })

    if (url.includes('/room/v1/Room/get_info'))
      return jsonResponse({ code: 0, data: { room_id: 21452505 } })
    if (url.includes('/x/frontend/finger/spi'))
      return jsonResponse({ code: 0, data: { b_3: 'spi-buvid' } })
    if (url.includes('/x/web-interface/nav')) {
      if (fetchState.navGate)
        await fetchState.navGate
      return jsonResponse({
        code: fetchState.nav.isLogin ? 0 : -101,
        data: {
          isLogin: fetchState.nav.isLogin,
          mid: fetchState.nav.mid,
          uname: '测试用户',
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      })
    }
    if (url.includes('getDanmuInfo')) {
      if (headers.Cookie && fetchState.getDanmuWithCookieCode !== 0)
        return jsonResponse({ code: fetchState.getDanmuWithCookieCode, message: 'auth rejected' })
      return jsonResponse({
        code: 0,
        data: {
          token: 'danmu-token',
          host_list: [{ host: 'broadcastlv.chat.bilibili.com', wss_port: 443 }],
        },
      })
    }
    throw new Error(`unexpected fetch url: ${url}`)
  }))
}

function requestsMatching(path: string) {
  return fetchState.requests.filter(item => item.url.includes(path))
}

beforeEach(() => {
  wsMock.instances = []
  cookieMock.value = ''
  fetchState.nav = { isLogin: false, mid: 0 }
  fetchState.getDanmuWithCookieCode = 0
  fetchState.navGate = null
  fetchState.requests = []
  installFetchMock()
})

afterEach(() => {
  cleanupDanmakuSessions()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('bilibili/danmaku-session Cookie 认证', () => {
  it('无 Cookie 时保持匿名：nav/getDanmuInfo 均不带 Cookie，鉴权包 uid=0', async () => {
    const sender = fakeSender()
    expect(await handleDanmakuStart(48, sender)).toBe(true)

    expect(requestsMatching('/x/web-interface/nav')[0].headers.Cookie).toBeUndefined()
    expect(requestsMatching('getDanmuInfo')[0].headers.Cookie).toBeUndefined()

    const socket = wsMock.instances[0]
    socket.emit('open')
    expect(socket.authBodies()[0]).toMatchObject({
      uid: 0,
      roomid: 21452505,
      buvid: 'spi-buvid',
      key: 'danmu-token',
    })
  })

  it('有效 Cookie：nav 确认登录后带 Cookie 取密钥，鉴权包 uid=mid 且 buvid 取 Cookie 中的 buvid3', async () => {
    cookieMock.value = 'SESSDATA=valid; buvid3=COOKIE-BUVID'
    fetchState.nav = { isLogin: true, mid: 123456 }
    const sender = fakeSender()
    expect(await handleDanmakuStart(49, sender)).toBe(true)

    expect(requestsMatching('/x/web-interface/nav')[0].headers.Cookie).toBe('SESSDATA=valid; buvid3=COOKIE-BUVID')
    expect(requestsMatching('getDanmuInfo')[0].headers.Cookie).toBe('SESSDATA=valid; buvid3=COOKIE-BUVID')

    const socket = wsMock.instances[0]
    socket.emit('open')
    expect(socket.authBodies()[0]).toMatchObject({
      uid: 123456,
      buvid: 'COOKIE-BUVID',
      key: 'danmu-token',
    })
  })

  it('有效 Cookie 但缺 buvid3：给 getDanmuInfo 补上 buvid3，并与鉴权包一致', async () => {
    cookieMock.value = 'SESSDATA=valid'
    fetchState.nav = { isLogin: true, mid: 123456 }
    const sender = fakeSender()
    expect(await handleDanmakuStart(50, sender)).toBe(true)

    const danmuHeaders = requestsMatching('getDanmuInfo')[0].headers
    expect(danmuHeaders.Cookie).toBe('SESSDATA=valid; buvid3=spi-buvid')

    const socket = wsMock.instances[0]
    socket.emit('open')
    expect(socket.authBodies()[0]).toMatchObject({ uid: 123456, buvid: 'spi-buvid' })
  })

  it('无效 Cookie：nav 返回未登录时仍然匿名，不向 getDanmuInfo 发送 Cookie', async () => {
    cookieMock.value = 'SESSDATA=expired; buvid3=OLD-BUVID'
    fetchState.nav = { isLogin: false, mid: 0 }
    const sender = fakeSender()
    expect(await handleDanmakuStart(51, sender)).toBe(true)

    expect(requestsMatching('/x/web-interface/nav')[0].headers.Cookie).toBe('SESSDATA=expired; buvid3=OLD-BUVID')
    expect(requestsMatching('getDanmuInfo')[0].headers.Cookie).toBeUndefined()

    const socket = wsMock.instances[0]
    socket.emit('open')
    expect(socket.authBodies()[0]).toMatchObject({ uid: 0, buvid: 'spi-buvid' })
  })

  it('登录态 getDanmuInfo 失败时同次握手回落匿名重取密钥', async () => {
    cookieMock.value = 'SESSDATA=valid; buvid3=COOKIE-BUVID'
    fetchState.nav = { isLogin: true, mid: 123456 }
    fetchState.getDanmuWithCookieCode = 65530
    const sender = fakeSender()
    expect(await handleDanmakuStart(52, sender)).toBe(true)

    const calls = requestsMatching('getDanmuInfo')
    expect(calls).toHaveLength(2)
    expect(calls[0].headers.Cookie).toBe('SESSDATA=valid; buvid3=COOKIE-BUVID')
    expect(calls[1].headers.Cookie).toBeUndefined()

    const socket = wsMock.instances[0]
    socket.emit('open')
    expect(socket.authBodies()[0]).toMatchObject({ uid: 0, buvid: 'spi-buvid' })
  })

  it('登录态连接收到 LOG_IN_NOTICE 后回落匿名重连，且保留订阅者', async () => {
    vi.useFakeTimers()
    cookieMock.value = 'SESSDATA=valid; buvid3=COOKIE-BUVID'
    fetchState.nav = { isLogin: true, mid: 123456 }
    const sender = fakeSender()
    expect(await handleDanmakuStart(53, sender)).toBe(true)
    expect(wsMock.instances).toHaveLength(1)
    wsMock.instances[0].emit('open')
    expect(wsMock.instances[0].authBodies()[0].uid).toBe(123456)

    const notice = packDanmakuPacket(JSON.stringify({ cmd: 'LOG_IN_NOTICE', data: { title: '请登录' } }), DANMAKU_OP_MESSAGE)
    wsMock.instances[0].emit('message', notice)
    expect(wsMock.instances[0].closeCalls).toBe(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(wsMock.instances).toHaveLength(2)
    expect(sender.listenerCount()).toBe(1)
    wsMock.instances[1].emit('open')
    expect(wsMock.instances[1].authBodies()[0]).toMatchObject({ uid: 0, buvid: 'spi-buvid' })

    handleDanmakuStop(53, sender)
    expect(sender.listenerCount()).toBe(0)
    expect(wsMock.instances[1].closeCalls).toBe(1)
  })

  it('reconnect 握手在途时 reset：丢弃旧握手结果，只建立一条新连接', async () => {
    vi.useFakeTimers()
    cookieMock.value = 'SESSDATA=first; buvid3=FIRST-BUVID'
    fetchState.nav = { isLogin: true, mid: 111111 }
    const sender = fakeSender()
    expect(await handleDanmakuStart(55, sender)).toBe(true)
    const first = wsMock.instances[0]
    first.emit('open')
    expect(first.authBodies()[0]).toMatchObject({ uid: 111111, buvid: 'FIRST-BUVID' })

    // LOG_IN_NOTICE 让下一次重连必须重新握手
    const notice = packDanmakuPacket(JSON.stringify({ cmd: 'LOG_IN_NOTICE', data: { title: '请登录' } }), DANMAKU_OP_MESSAGE)
    first.emit('message', notice)
    first.emit('close', 1000)

    // 卡住重新握手里的 nav，模拟 reconnect() 在途
    let releaseNav!: () => void
    fetchState.navGate = new Promise<void>((resolve) => {
      releaseNav = resolve
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchState.requests.filter(item => item.url.includes('/x/web-interface/nav'))).toHaveLength(2)

    // 在途时切换 Cookie 并 reset：旧握手完成后不能建立旧连接
    cookieMock.value = 'SESSDATA=second; buvid3=SECOND-BUVID'
    fetchState.nav = { isLogin: true, mid: 222222 }
    resetBilibiliDanmakuAuth()
    fetchState.navGate = null
    releaseNav()
    await vi.advanceTimersByTimeAsync(0)
    expect(wsMock.instances).toHaveLength(1)

    // 新定时器按新凭据完成唯一一次重连
    await vi.advanceTimersByTimeAsync(1000)
    expect(wsMock.instances).toHaveLength(2)
    const second = wsMock.instances[1]
    second.emit('open')
    expect(second.authBodies()[0]).toMatchObject({ uid: 222222, buvid: 'SECOND-BUVID' })
    expect(first.closeCalls).toBe(1)
  })

  it('cookie 变更触发 reset 后重新握手并沿用新身份，订阅者不重复注册', async () => {
    vi.useFakeTimers()
    cookieMock.value = 'SESSDATA=first; buvid3=FIRST-BUVID'
    fetchState.nav = { isLogin: true, mid: 111111 }
    const sender = fakeSender()
    expect(await handleDanmakuStart(54, sender)).toBe(true)
    wsMock.instances[0].emit('open')
    expect(wsMock.instances[0].authBodies()[0]).toMatchObject({ uid: 111111, buvid: 'FIRST-BUVID' })

    cookieMock.value = 'SESSDATA=second; buvid3=SECOND-BUVID'
    fetchState.nav = { isLogin: true, mid: 222222 }
    resetBilibiliDanmakuAuth()

    await vi.advanceTimersByTimeAsync(1000)
    expect(wsMock.instances).toHaveLength(2)
    expect(sender.listenerCount()).toBe(1)
    wsMock.instances[1].emit('open')
    expect(wsMock.instances[1].authBodies()[0]).toMatchObject({ uid: 222222, buvid: 'SECOND-BUVID' })
  })
})
