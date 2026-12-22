import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import http from 'node:http'
import { debug, error, log, perfLog } from './logger'
import { createStreamIdleGuard, STREAM_IDLE_TIMEOUT_MS } from './stream-idle-guard'
import { parseStreamRequestPath } from './stream-request-path'
import {
  buildPortCandidates,
  getStreamServerPort,
  isStreamServerReady,
  resetStreamServerState,
  setStreamServerPort,
  STREAM_SERVER_EPHEMERAL_PORT,
  STREAM_SERVER_HOST,
} from './stream-server-state'

const liveFlvPathRegex = /^\/live\/([^/]+)\.flv$/

export interface FlvStreamProcessLike {
  pid?: number
  stdout: NodeJS.ReadableStream & { unpipe: (destination?: NodeJS.WritableStream) => unknown }
  killed: boolean
  kill: (signal?: NodeJS.Signals | number) => boolean
  on: (event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void) => unknown
}

export interface LiveStreamServerOptions {
  /** 按 liveId 创建 FFmpeg 转流进程（由 app.ts 注入，避免与 stream.ts 循环依赖） */
  createFlvStreamProcess: (liveId: string) => FlvStreamProcessLike
  /** 空闲超时阈值（毫秒）；缺省 STREAM_IDLE_TIMEOUT_MS */
  idleTimeoutMs?: number
}

// 只认渲染进程来源（生产 file:// / Origin 'null'，开发 dev server），其余一律拒绝，
// 避免本机网页经 CORS 读走直播流。
function isAllowedOrigin(origin: string) {
  if (origin === 'null' || origin.startsWith('file://'))
    return true

  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  if (!rendererUrl)
    return false

  try {
    return origin === new URL(rendererUrl).origin
  }
  catch {
    return false
  }
}

/**
 * 本地 HTTP-FLV 请求处理器（无监听副作用，供 startLocalStreamServer 与单测复用）：把本地地址映射到
 * 直播会话，再把 FFmpeg stdout 作为 HTTP-FLV 响应输出。
 */
export function createLiveStreamRequestHandler(options: LiveStreamServerOptions): http.RequestListener {
  const { createFlvStreamProcess, idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS } = options

  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')

    // 无 Origin 头（同源导航、非浏览器客户端）不需要 CORS 授权，直接放行。
    const origin = req.headers.origin
    if (origin) {
      if (!isAllowedOrigin(origin)) {
        res.writeHead(403)
        res.end('Forbidden origin')
        return
      }

      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD')
      res.setHeader('Access-Control-Allow-Headers', 'Range')
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const requestPath = parseStreamRequestPath(req.url)
    if (requestPath === null) {
      res.writeHead(400)
      res.end('Bad request path')
      return
    }

    const liveMatch = requestPath.match(liveFlvPathRegex)

    if (!liveMatch) {
      res.writeHead(404)
      res.end('File not found')
      return
    }

    const liveId = liveMatch[1]
    const requestStartedAt = performance.now()
    debug(`[http-server.ts] 收到播放请求: ${requestPath} → liveId=${liveId}`)

    try {
      const ffmpeg = createFlvStreamProcess(liveId)
      debug(`[http-server.ts] 已为 ${liveId} spawn FFmpeg 转流进程, pid=${ffmpeg.pid}`)
      let responseClosed = false
      let hasReceivedData = false
      let firstByteMs = 0
      let bytesOut = 0
      // 上游 TCP 活着但不再吐数据时 FFmpeg 不退出，由守卫结束响应触发播放器重连
      let idleGuard: ReturnType<typeof createStreamIdleGuard> | null = null

      // 标签切换、播放器销毁或关闭页面时，尽快结束对应 FFmpeg。
      const closeResponse = () => {
        if (responseClosed)
          return

        responseClosed = true
        idleGuard?.dispose()
        debug(`[http-server.ts] 关闭 ${liveId} 的响应与转流管道（收到过数据: ${hasReceivedData}）`)
        const durationMs = Math.round(performance.now() - requestStartedAt)
        perfLog('live-stream', {
          event: 'closed',
          liveId,
          pid: ffmpeg.pid ?? 0,
          durationMs,
          firstByteMs,
          bytesOut,
          avgKbps: durationMs > 0 ? Math.round((bytesOut * 8) / durationMs) : 0,
          hasReceivedData,
        })
        try {
          ffmpeg.stdout.unpipe(res)
        }
        catch (err) {
          error('[http-server.ts] 断开直播流管道失败:', err)
        }

        try {
          if (!ffmpeg.killed)
            ffmpeg.kill('SIGKILL')
        }
        catch (err) {
          error('[http-server.ts] 关闭直播流进程失败:', err)
        }
      }

      req.on('close', closeResponse)
      res.on('close', closeResponse)
      res.on('finish', closeResponse)
      req.on('aborted', closeResponse)

      // 首块流数据到达才发 200 FLV 头；未出首帧即失败才能返回真实 502/504
      ffmpeg.stdout.on('data', (chunk: unknown) => {
        bytesOut += Buffer.isBuffer(chunk) ? chunk.length : 0
        if (!hasReceivedData) {
          hasReceivedData = true
          firstByteMs = Math.round(performance.now() - requestStartedAt)
          debug(`[http-server.ts] ${liveId} 收到首帧流数据，开始向播放器输出`)
          perfLog('live-stream', { event: 'first-frame', liveId, pid: ffmpeg.pid ?? 0, firstByteMs })
          if (!res.headersSent) {
            res.writeHead(200, {
              'Content-Type': 'video/x-flv',
              'Connection': 'close',
            })
          }
        }
        idleGuard?.touch()
      })

      idleGuard = createStreamIdleGuard(() => {
        if (responseClosed)
          return
        debug(`[http-server.ts] ${liveId} 超过 ${idleTimeoutMs}ms 无流数据，结束响应以触发重连`)
        // 未发 FLV 头返回 504；已出流空结束，复用既有 ended 断流重试链
        if (!res.headersSent)
          res.writeHead(504, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('')
        closeResponse()
      }, idleTimeoutMs)

      ffmpeg.stdout.on('error', (err) => {
        error('[http-server.ts] 读取直播流失败:', err)
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Read error')
        }
        else {
          res.end('')
        }
        closeResponse()
      })

      ffmpeg.on('close', (code, signal) => {
        if (responseClosed)
          return

        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(code === 0 || signal === 'SIGTERM' || signal === 'SIGKILL'
            ? ''
            : 'Stream closed unexpectedly')
          closeResponse()
        }
        // 已出流时由 stdout 的 end 和 pipe 结束响应，确保缓冲数据先送达。
      })

      ffmpeg.stdout.pipe(res)
    }
    catch (err: any) {
      error('[http-server.ts] 创建直播流失败:', err)
      res.writeHead(500)
      res.end(err?.message || 'Stream error')
    }
  }
}

let activeServer: http.Server | null = null
/** 首次启动时记下的建服工厂：运行期故障丢弃 server 后，下一次开播靠它重建 */
let serverFactory: (() => http.Server) | null = null
/** 进行中的绑定尝试；结束即置空，失败后由下一次 getLocalStreamReady() 惰性重试 */
let pendingBind: Promise<number> | null = null
/** pendingBind 的身份牌：旧尝试 settle 时只许清自己，不许清掉后来者 */
let bindToken: symbol | null = null
/** 进行中绑定的中断句柄：停服时 listen 等不到 'listening'，只能主动 abort */
let bindCancellation: AbortController | null = null
let stopped = false

/**
 * 换端口就能解决的错误：EADDRINUSE=被占用；EACCES=端口被系统保留或被安全软件拦截监听
 * （win32 的 WSAEACCES 10013 就是这类，netstat 里根本看不到占用者）；EADDRNOTAVAIL=回环地址不可用。
 */
const RETRYABLE_BIND_CODES = new Set(['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'])
/** 换端口无济于事：沙盒/系统策略拒绝（macOS App Sandbox 缺 network.server 时是 EPERM）、句柄耗尽、地址非法 */
const FATAL_BIND_CODES = new Set(['EPERM', 'EMFILE', 'ENFILE', 'EINVAL'])

interface BindFailure {
  port: number
  code: string
  syscall?: string
  address?: string
}

/** Node 的 errno 错误：ErrnoException 类型里没有 address，但 EACCES/EADDRINUSE 实际都带 */
interface BindErrorLike {
  code?: string
  syscall?: string
  address?: string
  message?: string
}

/** 就绪后的运行期错误（如 accept 阶段 EMFILE/ENFILE） */
function onRuntimeServerError(server: http.Server, err: BindErrorLike) {
  // 绑定阶段的错误由 listenOnce 负责；已被换下的旧 server 也不在这里处理
  if (!isStreamServerReady() || activeServer !== server)
    return

  error('[http-server.ts] 本地流媒体服务器运行期错误:', {
    code: err?.code,
    syscall: err?.syscall,
    address: err?.address,
  })

  // 实测（Node 22/26）：运行期 'error' 不会关闭底层 handle，server.listening 仍为 true，
  // 留着它再 listen() 只会同步抛 ERR_SERVER_ALREADY_LISTEN，且该码不在重试码里 → 之后每次开播都失败。
  // 所以直接关掉丢弃，下一次 createLiveStream 用 serverFactory 重建一个干净的 server。
  activeServer = null
  resetStreamServerState()
  server.close()
}

function createLocalServer(
  createFlvStreamProcess: LiveStreamServerOptions['createFlvStreamProcess'],
): http.Server {
  const server = http.createServer(createLiveStreamRequestHandler({ createFlvStreamProcess }))
  server.on('error', (err: BindErrorLike) => onRuntimeServerError(server, err))
  return server
}

/** 启动本地流媒体服务（固定端口 → 系统分配临时端口 退避监听回环地址）；幂等 */
export function startLocalStreamServer(
  createFlvStreamProcess: LiveStreamServerOptions['createFlvStreamProcess'],
): http.Server {
  if (activeServer)
    return activeServer

  stopped = false
  serverFactory = () => createLocalServer(createFlvStreamProcess)
  const server = serverFactory()
  activeServer = server
  // 启动先试一轮（正常路径开播前就绪）；失败不判死，等 createLiveStream 时惰性重试
  void ensureBind(server).catch(() => {})
  return server
}

/** 取当前 server，必要时按工厂重建（运行期故障丢弃后走这里） */
function ensureActiveServer(): http.Server | null {
  if (activeServer)
    return activeServer
  if (stopped || !serverFactory)
    return null
  activeServer = serverFactory()
  return activeServer
}

/**
 * 等待本地服务真正 listen 成功并返回实际端口：失败原因（EACCES/EPERM…）原样抛给渲染层，
 * 而不是下发一个没人在听的端口让播放器静默连不上。
 */
export function getLocalStreamReady(): Promise<number> {
  if (isStreamServerReady())
    return Promise.resolve(getStreamServerPort())

  const server = ensureActiveServer()
  if (!server)
    return Promise.reject(new Error('本地流媒体服务未启动'))

  return ensureBind(server)
}

function ensureBind(server: http.Server): Promise<number> {
  if (pendingBind)
    return pendingBind

  const controller = new AbortController()
  const token = Symbol('bind')
  bindToken = token
  bindCancellation = controller
  pendingBind = bindWithRetry(server, controller.signal).then(
    (port) => {
      clearBindAttempt(token)
      return port
    },
    (err) => {
      clearBindAttempt(token)
      throw err
    },
  )
  return pendingBind
}

/** 只清「这一次」尝试的状态：旧尝试晚到 settle 不能把新尝试的 pendingBind 清空 */
function clearBindAttempt(token: symbol) {
  if (bindToken !== token)
    return
  bindToken = null
  bindCancellation = null
  pendingBind = null
}

/** 停服或 server 已被换下时终止本次尝试，避免旧尝试继续占端口/覆盖端口状态 */
function throwIfStale(server: http.Server, signal: AbortSignal) {
  if (stopped || signal.aborted || activeServer !== server)
    throw new Error('本地流媒体服务已停止')
}

async function bindWithRetry(server: http.Server, signal: AbortSignal): Promise<number> {
  const failures: BindFailure[] = []

  for (const port of buildPortCandidates()) {
    throwIfStale(server, signal)

    try {
      const actualPort = await listenOnce(server, port, signal)
      throwIfStale(server, signal)
      setStreamServerPort(actualPort)
      log(`[http-server.ts] 本地流媒体服务器监听端口 ${actualPort}${port === STREAM_SERVER_EPHEMERAL_PORT ? '（系统分配）' : ''}`)
      return actualPort
    }
    catch (err) {
      // 停服/换 server 导致的失败不是真实原因，直接终止而不是换下一个端口
      throwIfStale(server, signal)

      const failure = toBindFailure(port, err)
      failures.push(failure)
      error('[http-server.ts] 端口监听失败:', failure)
      if (FATAL_BIND_CODES.has(failure.code) || !RETRYABLE_BIND_CODES.has(failure.code))
        break
      log(`[http-server.ts] 端口 ${port === STREAM_SERVER_EPHEMERAL_PORT ? '（系统分配）' : port} 不可用（${failure.code}），尝试下一个候选`)
    }
  }

  const reason = buildUnavailableReason(failures)
  error(`[http-server.ts] 本地流媒体服务启动失败（已尝试 ${failures.map(f => `${f.port === STREAM_SERVER_EPHEMERAL_PORT ? '临时端口' : f.port}:${f.code}`).join(', ')}）`)
  if (process.platform === 'win32') {
    log('[http-server.ts] win32 提示：EACCES(10013) 常见于 Hyper-V/WSL2/Docker 保留的端口段，'
      + '管理员 PowerShell 执行 `netsh int ipv4 show excludedportrange protocol=tcp` 可确认；'
      + '`net stop winnat && net start winnat` 可释放（会短暂中断 Docker/WSL 网络）')
  }

  throw new Error(reason)
}

/** 单次 listen：成功的端口只能问 address()（port=0 时由系统决定） */
function listenOnce(server: http.Server, port: number, signal: AbortSignal): Promise<number> {
  if (signal.aborted)
    return Promise.reject(new Error('本地流媒体服务已停止'))

  // events.once 等 'listening' 时会把 'error' 转成 reject；监听器挂在 per-call controller 上，
  // 成功、失败、listen() 同步抛错、停服四条路径都必须 abort，否则监听器会一次次累积。
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal.addEventListener('abort', onAbort, { once: true })
  const listening = once(server, 'listening', { signal: controller.signal })
  const finish = () => {
    signal.removeEventListener('abort', onAbort)
    controller.abort()
  }

  try {
    server.listen(port, STREAM_SERVER_HOST)
  }
  catch (err) {
    finish()
    // 同步抛错（如 ERR_SERVER_ALREADY_LISTEN）时 listening 必然以 AbortError 收尾，这里消化掉
    void listening.catch(() => {})
    throw err
  }

  return listening.then(
    () => {
      finish()
      const address = typeof server.address === 'function' ? server.address() : null
      return typeof address === 'object' && address ? address.port : port
    },
    (err) => {
      finish()
      throw err
    },
  )
}

function toBindFailure(port: number, err: unknown): BindFailure {
  const e = err as BindErrorLike | undefined
  return {
    port,
    code: e?.code || e?.message || 'UNKNOWN',
    syscall: e?.syscall,
    address: e?.address,
  }
}

/** 用户可读的失败原因：按「换端口还有没有用」分档，避免再出现「请检查权限」这种没有落点的话 */
function buildUnavailableReason(failures: BindFailure[]): string {
  const codes = new Set(failures.map(f => f.code))

  if (codes.has('EPERM'))
    return '本地播放服务启动失败（EPERM）：系统策略或应用沙盒拒绝了监听端口，请在安全软件中放行本应用后重启，macOS 还需确认应用已获网络权限'

  if (codes.size === 1 && codes.has('EACCES'))
    return '本地播放服务启动失败（EACCES）：端口被系统保留或被安全软件拦截，请在安全软件中放行本应用，或重启电脑后重试'

  // 句柄耗尽与参数非法换了端口也没用，提示别误导用户去关占用端口的应用
  if (codes.has('EMFILE') || codes.has('ENFILE'))
    return '本地播放服务启动失败（EMFILE/ENFILE）：系统文件句柄已耗尽，请关闭部分应用后重启本应用'

  if (codes.has('EINVAL'))
    return '本地播放服务启动失败（EINVAL）：监听参数被系统拒绝，请重启本应用；若持续出现请反馈日志'

  return `本地播放服务启动失败（${[...codes].join('/') || '未知错误'}）：固定端口与系统分配的临时端口均不可用，请关闭占用端口的应用后重启本应用`
}

/** 退出前关闭监听并复位端口状态；幂等 */
export function stopLocalStreamServer(): void {
  stopped = true
  // 绑定未完成时 close() 只触发 'close'（实测不触发 'listening' 也不触发 'error'）：
  // 不主动 abort，等待中的 listen 会永远悬着。
  bindCancellation?.abort()
  bindCancellation = null
  bindToken = null
  pendingBind = null
  resetStreamServerState()
  const server = activeServer
  activeServer = null
  server?.close()
}
