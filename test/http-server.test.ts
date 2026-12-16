import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createLiveStreamRequestHandler,
  getLocalStreamReady,
  startLocalStreamServer,
  stopLocalStreamServer,
} from '../src/main/http-server'
import {
  buildPortCandidates,
  getStreamServerPort,
  isStreamServerReady,
  resetStreamServerState,
  STREAM_SERVER_EPHEMERAL_PORT,
  STREAM_SERVER_HOST,
  STREAM_SERVER_PREFERRED_PORTS,
} from '../src/main/stream-server-state'

interface FakeFfmpeg extends EventEmitter {
  pid: number
  stdout: PassThrough
  killed: boolean
  killSignals: Array<string | undefined>
  kill: (signal?: NodeJS.Signals | number) => boolean
}

function createFakeFfmpeg(): FakeFfmpeg {
  const emitter = new EventEmitter() as FakeFfmpeg
  emitter.pid = 4242
  emitter.stdout = new PassThrough()
  emitter.killed = false
  emitter.killSignals = []
  emitter.kill = (signal?: NodeJS.Signals | number) => {
    emitter.killed = true
    emitter.killSignals.push(signal === undefined ? undefined : String(signal))
    return true
  }
  return emitter
}

function createFakeReq(url: string | undefined, headers: Record<string, string> = {}, method = 'GET') {
  const req = new EventEmitter() as http.IncomingMessage
  req.url = url
  req.method = method
  req.headers = headers
  return req
}

class FakeResponse extends Writable {
  statusCode = 0
  headersSent = false
  headers: Record<string, string | string[]> = {}
  chunks: Buffer[] = []
  ended = false

  setHeader(name: string, value: string | string[]) {
    this.headers[name.toLowerCase()] = value
  }

  writeHead(statusCode: number, headers?: Record<string, string | string[]>) {
    this.statusCode = statusCode
    this.headersSent = true
    if (headers) {
      for (const [k, v] of Object.entries(headers))
        this.headers[k.toLowerCase()] = v
    }
    return this
  }

  override _write(chunk: any, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.headersSent = true
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    callback()
  }

  override _final(callback: (error?: Error | null) => void) {
    this.ended = true
    callback()
  }

  bodyBuffer(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

function createFakeRes() {
  return new FakeResponse() as FakeResponse & http.ServerResponse
}

class FakeHttpServer extends EventEmitter {
  listening = false
  listeningPort = 0
  listenCalls: Array<{ port: number, host: string }> = []
  closeCalls = 0
  onListen?: (port: number, host: string, server: FakeHttpServer) => void

  listen(port: number, host: string) {
    // 真实 Node 对仍在监听的 server 再次 listen() 会同步抛这个错
    if (this.listening)
      throw Object.assign(new Error('Listen method has been called more than once without closing.'), { code: 'ERR_SERVER_ALREADY_LISTEN' })
    this.listenCalls.push({ port, host })
    this.listeningPort = port
    this.onListen?.(port, host, this)
    return this
  }

  /** 真实 http.Server 只能通过 address() 报实际端口（port=0 时由系统决定） */
  address() {
    return { address: '127.0.0.1', family: 'IPv4', port: this.listeningPort }
  }

  close() {
    this.closeCalls++
    this.listening = false
    return this
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  resetStreamServerState()
})

afterEach(() => {
  stopLocalStreamServer()
  resetStreamServerState()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('http-server（本地 HTTP-FLV 转流处理器）', () => {
  it('收到首块流数据后才发 200 video/x-flv 头并透传 FLV 二进制数据', async () => {
    const ffmpeg = createFakeFfmpeg()
    const handler = createLiveStreamRequestHandler({
      createFlvStreamProcess: () => ffmpeg,
      idleTimeoutMs: 5_000,
    })

    const req = createFakeReq('/live/room1.flv', { origin: 'null' })
    const res = createFakeRes()
    handler(req, res)

    // 未收到首块流数据前，不能提前发 200 头
    expect(res.headersSent).toBe(false)

    ffmpeg.stdout.write(Buffer.from('FLV\x01\x05'))
    expect(res.headersSent).toBe(true)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('video/x-flv')

    ffmpeg.stdout.write(Buffer.from('\x00\x00\x00\x09'))
    ffmpeg.stdout.end()
    ffmpeg.emit('close', 0, null)
    await new Promise<void>(resolve => res.once('finish', resolve))

    expect(res.ended).toBe(true)
    expect(res.bodyBuffer().equals(Buffer.from('FLV\x01\x05\x00\x00\x00\x09'))).toBe(true)
  })

  it('未出首帧即异常退出：返回 502 与错误文案', () => {
    const ffmpeg = createFakeFfmpeg()
    const handler = createLiveStreamRequestHandler({
      createFlvStreamProcess: () => ffmpeg,
      idleTimeoutMs: 5_000,
    })

    const res = createFakeRes()
    handler(createFakeReq('/live/room2.flv'), res)

    ffmpeg.emit('close', 1, null)

    expect(res.statusCode).toBe(502)
    expect(res.headers['content-type']).toContain('text/plain')
    expect(res.bodyBuffer().toString('utf8')).toBe('Stream closed unexpectedly')
  })

  it('已发 200 FLV 头后异常退出：仅空结束，不向二进制流追加纯文本污染 FLV', async () => {
    const ffmpeg = createFakeFfmpeg()
    const handler = createLiveStreamRequestHandler({
      createFlvStreamProcess: () => ffmpeg,
      idleTimeoutMs: 5_000,
    })

    const res = createFakeRes()
    handler(createFakeReq('/live/room3.flv'), res)

    const payload = Buffer.from('FLV\x01\x05binary-frame')
    ffmpeg.stdout.write(payload)
    ffmpeg.stdout.end()
    ffmpeg.emit('close', 1, null)
    await new Promise<void>(resolve => res.once('finish', resolve))

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('video/x-flv')
    expect(res.bodyBuffer().equals(payload)).toBe(true)
    expect(res.bodyBuffer().toString('utf8')).not.toContain('Stream closed unexpectedly')
  })

  it('未出首帧空闲超时返回 504，并 SIGKILL 挂死进程', () => {
    const ffmpeg = createFakeFfmpeg()
    const handler = createLiveStreamRequestHandler({
      createFlvStreamProcess: () => ffmpeg,
      idleTimeoutMs: 1_000,
    })

    const res = createFakeRes()
    handler(createFakeReq('/live/room4.flv'), res)

    vi.advanceTimersByTime(1_000)

    expect(res.statusCode).toBe(504)
    expect(res.bodyBuffer().length).toBe(0)
    expect(ffmpeg.killSignals).toContain('SIGKILL')
  })

  it('已出首帧后空闲超时：空结束响应并 SIGKILL 进程', () => {
    const ffmpeg = createFakeFfmpeg()
    const handler = createLiveStreamRequestHandler({
      createFlvStreamProcess: () => ffmpeg,
      idleTimeoutMs: 1_000,
    })

    const res = createFakeRes()
    handler(createFakeReq('/live/room5.flv'), res)

    const payload = Buffer.from('FLV\x01\x05first-chunk')
    ffmpeg.stdout.write(payload)
    vi.advanceTimersByTime(1_000)

    expect(res.statusCode).toBe(200)
    expect(res.ended).toBe(true)
    expect(res.bodyBuffer().equals(payload)).toBe(true)
    expect(ffmpeg.killSignals).toContain('SIGKILL')
  })

  it('响应背压持续不解除时仍由空闲超时结束并回收进程', async () => {
    const ffmpeg = createFakeFfmpeg()
    const handler = createLiveStreamRequestHandler({ createFlvStreamProcess: () => ffmpeg, idleTimeoutMs: 1_000 })
    const res = createFakeRes()
    res._write = () => {}
    handler(createFakeReq('/live/slow.flv'), res)

    ffmpeg.stdout.write(Buffer.alloc(64 * 1024))
    expect(ffmpeg.stdout.isPaused()).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(res.writableEnded).toBe(true)
    expect(ffmpeg.killSignals).toContain('SIGKILL')
  })

  it('进程关闭时等待背压中的数据送达后结束响应', async () => {
    const ffmpeg = createFakeFfmpeg()
    const handler = createLiveStreamRequestHandler({ createFlvStreamProcess: () => ffmpeg })
    const res = createFakeRes()
    let releaseWrite: (() => void) | undefined
    const received: Buffer[] = []
    res._write = (chunk, _encoding, callback) => {
      received.push(Buffer.from(chunk))
      if (!releaseWrite)
        releaseWrite = callback
      else
        callback()
    }
    handler(createFakeReq('/live/buffered.flv'), res)
    const first = Buffer.alloc(64 * 1024, 1)
    const last = Buffer.from('last')
    ffmpeg.stdout.write(first)
    ffmpeg.stdout.end(last)
    ffmpeg.emit('close', 0, null)
    expect(res.writableEnded).toBe(false)

    releaseWrite?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(Buffer.concat(received)).toEqual(Buffer.concat([first, last]))
    expect(res.writableFinished).toBe(true)
  })

  it('处理 Origin 403、OPTIONS 204、非法路径 400、无效路由 404 与建流抛错 500', () => {
    const handler = createLiveStreamRequestHandler({
      createFlvStreamProcess: () => {
        throw new Error('直播流不存在: room1')
      },
    })

    const forbidden = createFakeRes()
    handler(createFakeReq('/live/room1.flv', { origin: 'https://evil.example.com' }), forbidden)
    expect(forbidden.statusCode).toBe(403)

    const preflight = createFakeRes()
    handler(createFakeReq('/live/room1.flv', { origin: 'file://' }, 'OPTIONS'), preflight)
    expect(preflight.statusCode).toBe(204)

    const badPath = createFakeRes()
    handler(createFakeReq('/live/%E0%A4%A.flv'), badPath)
    expect(badPath.statusCode).toBe(400)

    const notFound = createFakeRes()
    handler(createFakeReq('/other/path.flv'), notFound)
    expect(notFound.statusCode).toBe(404)

    const spawnErr = createFakeRes()
    handler(createFakeReq('/live/room1.flv'), spawnErr)
    expect(spawnErr.statusCode).toBe(500)
    expect(spawnErr.bodyBuffer().toString('utf8')).toBe('直播流不存在: room1')
  })
})

const firstCandidate = STREAM_SERVER_PREFERRED_PORTS[0]
const secondCandidate = STREAM_SERVER_PREFERRED_PORTS[1]

function emitBindError(server: FakeHttpServer, code: string) {
  server.emit('error', Object.assign(new Error(code), { code }))
}

describe('startLocalStreamServer / getLocalStreamReady（端口退避与启停状态）', () => {
  it('首选端口被占用时按候选顺序退避，就绪后返回实际端口', async () => {
    const fakeServer = new FakeHttpServer()
    fakeServer.onListen = (port, _host, srv) => {
      if (port === firstCandidate) {
        emitBindError(srv, 'EADDRINUSE')
        return
      }
      srv.listening = true
      srv.emit('listening')
    }
    vi.spyOn(http, 'createServer').mockReturnValue(fakeServer as unknown as http.Server)

    const started = startLocalStreamServer(() => createFakeFfmpeg())
    expect(started).toBe(fakeServer)

    await expect(getLocalStreamReady()).resolves.toBe(secondCandidate)
    expect(fakeServer.listenCalls.map(c => c.port)).toEqual([firstCandidate, secondCandidate])
    // 只监听回环地址，不触发系统防火墙/本地网络授权弹窗
    expect(fakeServer.listenCalls.every(c => c.host === STREAM_SERVER_HOST)).toBe(true)
    expect(getStreamServerPort()).toBe(secondCandidate)
    expect(isStreamServerReady()).toBe(true)

    // 幂等：重复调用不重建 server
    expect(startLocalStreamServer(() => createFakeFfmpeg())).toBe(fakeServer)

    // 重复 stop 幂等：只关一次，端口状态复位
    stopLocalStreamServer()
    stopLocalStreamServer()
    expect(fakeServer.closeCalls).toBe(1)
    expect(isStreamServerReady()).toBe(false)
    expect(() => getStreamServerPort()).toThrow('尚未就绪')
    await expect(getLocalStreamReady()).rejects.toThrow('本地流媒体服务未启动')
  })

  it('端口报 EACCES（win32 保留端口段/安全软件拦监听）不算致命错误，继续退避下一个候选', async () => {
    const fakeServer = new FakeHttpServer()
    fakeServer.onListen = (port, _host, srv) => {
      if (port === firstCandidate) {
        emitBindError(srv, 'EACCES')
        return
      }
      srv.listening = true
      srv.emit('listening')
    }
    vi.spyOn(http, 'createServer').mockReturnValue(fakeServer as unknown as http.Server)

    startLocalStreamServer(() => createFakeFfmpeg())
    await expect(getLocalStreamReady()).resolves.toBe(secondCandidate)
  })

  it('固定端口整段 EACCES 时退到系统分配的临时端口，并按 address() 取实际端口', async () => {
    const fakeServer = new FakeHttpServer()
    fakeServer.onListen = (port, _host, srv) => {
      if (port !== STREAM_SERVER_EPHEMERAL_PORT) {
        emitBindError(srv, 'EACCES')
        return
      }
      // port=0 时系统给的真实端口只有 address() 知道
      srv.listeningPort = 51789
      srv.listening = true
      srv.emit('listening')
    }
    vi.spyOn(http, 'createServer').mockReturnValue(fakeServer as unknown as http.Server)

    startLocalStreamServer(() => createFakeFfmpeg())
    await expect(getLocalStreamReady()).resolves.toBe(51789)
    expect(fakeServer.listenCalls.map(c => c.port)).toEqual([...STREAM_SERVER_PREFERRED_PORTS, STREAM_SERVER_EPHEMERAL_PORT])
  })

  it('全部候选失败时报聚合原因，且不缓存失败——下次调用重新尝试绑定', async () => {
    const fakeServer = new FakeHttpServer()
    fakeServer.onListen = (_port, _host, srv) => emitBindError(srv, 'EADDRINUSE')
    vi.spyOn(http, 'createServer').mockReturnValue(fakeServer as unknown as http.Server)

    startLocalStreamServer(() => createFakeFfmpeg())
    await expect(getLocalStreamReady()).rejects.toThrow('固定端口与系统分配的临时端口均不可用')
    const firstRound = fakeServer.listenCalls.length
    expect(firstRound).toBe(buildPortCandidates().length)

    // 失败不判死：保留 server 与候选列表，下一次开播再试一轮
    await expect(getLocalStreamReady()).rejects.toThrow('EADDRINUSE')
    expect(fakeServer.listenCalls).toHaveLength(firstRound * 2)
    expect(fakeServer.closeCalls).toBe(0)
  })

  it('端口报 EPERM 时换端口也解决不了，只尝试一次并提示系统策略/沙盒', async () => {
    const fakeServer = new FakeHttpServer()
    fakeServer.onListen = (_port, _host, srv) => emitBindError(srv, 'EPERM')
    vi.spyOn(http, 'createServer').mockReturnValue(fakeServer as unknown as http.Server)

    startLocalStreamServer(() => createFakeFfmpeg())
    await expect(getLocalStreamReady()).rejects.toThrow('系统策略或应用沙盒')
    expect(fakeServer.listenCalls).toHaveLength(1)
  })

  it('运行期错误会关掉旧 server，下次开播重建新 server（不会对仍在监听的 server 再 listen）', async () => {
    const first = new FakeHttpServer()
    first.onListen = (_port, _host, srv) => {
      srv.listening = true
      srv.emit('listening')
    }
    const second = new FakeHttpServer()
    second.onListen = (_port, _host, srv) => {
      srv.listening = true
      srv.emit('listening')
    }
    vi.spyOn(http, 'createServer')
      .mockReturnValueOnce(first as unknown as http.Server)
      .mockReturnValueOnce(second as unknown as http.Server)

    startLocalStreamServer(() => createFakeFfmpeg())
    await expect(getLocalStreamReady()).resolves.toBe(firstCandidate)

    // accept 阶段句柄耗尽：真实 Node 里 server.listening 仍是 true，不会自己关
    first.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }))
    expect(first.closeCalls).toBe(1)
    expect(isStreamServerReady()).toBe(false)

    // 重建后恢复可用，且绝不能再对着旧 server 调 listen（否则 ERR_SERVER_ALREADY_LISTEN 无法自愈）
    await expect(getLocalStreamReady()).resolves.toBe(firstCandidate)
    expect(first.listenCalls).toHaveLength(1)
    expect(second.listenCalls.map(c => c.port)).toEqual([firstCandidate])
  })

  it('绑定未完成时停服会中断等待，不会让 getLocalStreamReady 永远挂起', async () => {
    const fakeServer = new FakeHttpServer()
    // 永远不 emit 'listening'/'error'，模拟「listen 已调用但还没就绪」
    fakeServer.onListen = () => {}
    vi.spyOn(http, 'createServer').mockReturnValue(fakeServer as unknown as http.Server)

    startLocalStreamServer(() => createFakeFfmpeg())
    const ready = getLocalStreamReady()

    stopLocalStreamServer()
    await expect(ready).rejects.toThrow('已停止')
    expect(fakeServer.closeCalls).toBe(1)
    expect(isStreamServerReady()).toBe(false)
  })

  it('停服后立即重启，旧尝试不会污染新 server 的端口状态', async () => {
    const stale = new FakeHttpServer()
    stale.onListen = () => {}
    const fresh = new FakeHttpServer()
    fresh.onListen = (_port, _host, srv) => {
      srv.listening = true
      srv.emit('listening')
    }
    vi.spyOn(http, 'createServer')
      .mockReturnValueOnce(stale as unknown as http.Server)
      .mockReturnValueOnce(fresh as unknown as http.Server)

    startLocalStreamServer(() => createFakeFfmpeg())
    const staleReady = getLocalStreamReady()

    stopLocalStreamServer()
    startLocalStreamServer(() => createFakeFfmpeg())
    await expect(staleReady).rejects.toThrow('已停止')

    await expect(getLocalStreamReady()).resolves.toBe(firstCandidate)
    expect(getStreamServerPort()).toBe(firstCandidate)
    expect(fresh.listenCalls.map(c => c.port)).toEqual([firstCandidate])
    expect(stale.listenCalls).toHaveLength(1)
  })
})
