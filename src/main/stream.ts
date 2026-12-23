import type { FlvStreamProcessLike } from './http-server'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { formatBilibiliQnLabel } from '../common/bilibili-rooms'
import { BILIBILI_REFERER, BILIBILI_USER_AGENT } from './bilibili/browser-headers'
import { clearBilibiliLiveCache, resolveBilibiliLiveStream } from './bilibili/live-playurl'
import { ConfigStore } from './config-store'
import { resolveFfmpegBinary } from './ffmpeg/ffmpeg-process'
import { getLocalStreamReady } from './http-server'
import { debug, error, log } from './logger'
import { isAllowedBilibiliMediaUrl, isAllowedStreamUrl } from './net/allowed-hosts'
import { STREAM_SERVER_HOST } from './stream-server-state'

// 直播播放只在这里维护「会话」与「活跃转流进程」的状态；拉流本身由 http-server.ts 触发。
interface StreamSession {
  sessionId: string
  liveId: string
  inputUrl: string
  /** pocket = 48 官方 rtmp；bilibili = B 站 HTTP-FLV（CDN 只校验 UA/Referer） */
  kind: 'pocket' | 'bilibili'
  /** B 站多 CDN 候选（FLV 优先，末尾追加 HLS 兜底；首项即 inputUrl） */
  candidates?: string[]
  /** B 站直播间真实房间号：流失败时用于精准清理 playurl 缓存 */
  roomId?: number
  /** B 站 CDN 所需的房间页 Referer */
  referer?: string
  /** 当前正在尝试的候选下标 */
  candidateIndex?: number
}

type SpawnedProcess = ReturnType<typeof spawn>
type ManagedStreamProcess = SpawnedProcess | BilibiliFlvProcess

/** ChildProcess 与 BilibiliFlvProcess 都只用到 close 事件；联合类型不能直接调用 once，抽出最小接口 */
interface CloseEmitter {
  once: (event: 'close', listener: () => void) => unknown
}

const streamSessions = new Map<string, StreamSession>()
const activeStreamProcesses = new Map<string, Set<ManagedStreamProcess>>()

function getSafeLiveId(liveId: string) {
  return liveId.replace(/[^\w-]/g, '_') || 'live'
}

// 对外直播地址统一走本地 HTTP-FLV 路由，渲染层不感知 FFmpeg。
function getStreamRoute(liveId: string) {
  return `/live/${encodeURIComponent(getSafeLiveId(liveId))}.flv`
}

/**
 * 播放和录制都复用用户配置的 FFmpeg（linux 上配置不可用时回落系统 ffmpeg），不在项目里捆绑二进制。
 * 判定与文案来自 resolveFfmpegBinary，此处只补修复引导：错误会经 IPC 直达渲染层，必须是用户能照做的说法。
 */
function getFfmpegPath() {
  const ffmpegDir = ConfigStore.instance().getConfig('ffmpegDirectory')
  try {
    return resolveFfmpegBinary(ffmpegDir)
  }
  catch (err) {
    const reason = err instanceof Error ? err.message : 'FFmpeg 不可用'
    const systemHint = process.platform === 'linux' ? '，或安装系统 ffmpeg（apt install ffmpeg）' : ''
    throw new Error(`${reason}，请在「设置」中下载或重新选择 FFmpeg 目录${systemHint}`)
  }
}

function registerActiveProcess(sessionId: string, process: ManagedStreamProcess) {
  const processSet = activeStreamProcesses.get(sessionId) ?? new Set<ManagedStreamProcess>()
  processSet.add(process)
  activeStreamProcesses.set(sessionId, processSet)
}

function unregisterActiveProcess(sessionId: string, process: ManagedStreamProcess) {
  const processSet = activeStreamProcesses.get(sessionId)
  if (!processSet)
    return

  processSet.delete(process)
  if (processSet.size === 0)
    activeStreamProcesses.delete(sessionId)
}

// 优雅退出（写 'q'）后等待自收尾的期限；正常毫秒级退出，2 秒足够宽裕。
const GRACEFUL_STOP_TIMEOUT_MS = 2000

function stopProcess(process: ManagedStreamProcess) {
  if (process.exitCode !== null || process.killed)
    return

  try {
    if ('stdin' in process && process.stdin && !process.stdin.destroyed) {
      process.stdin.write('q')
      process.stdin.end()
      // 写 'q' 成功不代表会退出：网络栈 hang 时 ffmpeg 可能永不收尾，挂超时强杀兜底，
      // 否则转流进程会泄漏并持续占用带宽。
      const timer = setTimeout(() => {
        if (process.exitCode !== null || process.killed)
          return
        error('[stream.ts] FFmpeg 优雅退出超时，强制结束进程')
        forceKill(process)
      }, GRACEFUL_STOP_TIMEOUT_MS)
      timer.unref()
      ;(process as unknown as CloseEmitter).once('close', () => clearTimeout(timer))
      return
    }
  }
  catch (err) {
    error('[stream.ts] 发送 FFmpeg 退出指令失败:', err)
  }

  forceKill(process)
}

const FORCE_KILL_TIMEOUT_MS = 1000

/** 先发 SIGTERM，超时仍未退出或发送失败再升级 SIGKILL */
function forceKill(process: ManagedStreamProcess) {
  const sendSigkill = () => {
    if (process.exitCode !== null)
      return
    try {
      process.kill('SIGKILL')
    }
    catch (killErr) {
      error('[stream.ts] 强制结束 FFmpeg 失败:', killErr)
    }
  }
  try {
    process.kill('SIGTERM')
    const timer = setTimeout(sendSigkill, FORCE_KILL_TIMEOUT_MS)
    timer.unref()
    ;(process as unknown as CloseEmitter).once('close', () => clearTimeout(timer))
  }
  catch (err) {
    error('[stream.ts] 发送 FFmpeg 终止信号失败:', err)
    sendSigkill()
  }
}

function stopActiveProcesses(sessionId: string) {
  const processSet = activeStreamProcesses.get(sessionId)
  if (!processSet)
    return

  for (const process of processSet)
    stopProcess(process)
}

function buildBilibiliInputArgs(referer: string): string[] {
  return [
    '-user_agent',
    BILIBILI_USER_AGENT,
    '-referer',
    referer,
  ]
}

/**
 * 音频输出参数：48 官方 RTMP（Zego 推流）的 AAC 音轨没有 AudioSpecificConfig，
 * `-c:a copy` 会写出只有 `af 00` 的空序列头，mpegts.js 的 FLVDemuxer 会告警
 * “Invalid AAC packet”并丢弃音轨元数据（最终无声），因此必须重编码 AAC 让 FFmpeg 合成合法 ASC。
 * B 站 HTTP-FLV 由 CDN 带完整 ASC，直接 copy 不转码。
 */
function buildAudioArgs(transcode: boolean): string[] {
  return transcode ? ['-c:a', 'aac', '-b:a', '64k'] : ['-c:a', 'copy']
}

function buildFfmpegArgs(inputArgs: string[], inputUrl: string, audioArgs: string[]): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-fflags',
    'nobuffer',
    '-flags',
    'low_delay',
    ...inputArgs,
    '-i',
    inputUrl,
    '-map',
    '0:v:0?',
    '-map',
    '0:a:0?',
    '-c:v',
    'copy',
    ...audioArgs,
    '-f',
    'flv',
    'pipe:1',
  ]
}

/**
 * B 站 HTTP-FLV 会话进程：对外暴露与 ChildProcess 等价的 stdout/close/kill，
 * 内部在「尚未输出任何字节就异常退出」时自动切换下一个 CDN 候选。
 */
class BilibiliFlvProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  exitCode: number | null = null
  killed = false

  private child: SpawnedProcess | null = null
  private candidateIndex = 0
  private hasOutput = false
  private stopped = false
  private finalized = false
  private readonly markOutput = () => {
    this.hasOutput = true
  }

  constructor(
    private readonly sessionId: string,
    private readonly liveId: string,
    private readonly ffmpegPath: string,
    private readonly candidates: string[],
    private readonly referer: string,
    private readonly roomId?: number,
  ) {
    super()
    this.startCandidate()
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  private startCandidate(): void {
    const url = this.candidates[this.candidateIndex]
    if (!url) {
      this.finalize(1, null)
      return
    }
    let child: SpawnedProcess
    try {
      child = spawn(this.ffmpegPath, buildFfmpegArgs(buildBilibiliInputArgs(this.referer), url, buildAudioArgs(false)), {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    }
    catch (err) {
      error(`[stream.ts] 启动 B 站 FFmpeg 失败 (${this.liveId}):`, err)
      this.finalize(1, null)
      return
    }
    this.child = child
    this.hasOutput = false

    child.stderr?.on('data', (data) => {
      log(`[stream.ts] ffmpeg stderr (${this.liveId}): ${data}`)
    })
    child.on('error', (err) => {
      error(`[stream.ts] ffmpeg error (${this.liveId}):`, err)
    })
    child.stdout?.once('data', this.markOutput)
    child.stdout?.pipe(this.stdout, { end: false })
    child.on('close', (code, signal) => {
      child.stdout?.unpipe(this.stdout)
      child.stdout?.removeListener('data', this.markOutput)
      this.handleChildClose(child, code, signal)
    })
    debug(`[stream.ts] B 站 FFmpeg 尝试候选 ${this.candidateIndex + 1}/${this.candidates.length} (${this.liveId})`)
  }

  private handleChildClose(child: SpawnedProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child)
      return
    // 未主动停止且没有任何输出视为该候选失败：无论退出码是 0（空 200）还是非零都切换下一个
    const canFailover = !this.stopped
      && !this.hasOutput
      && this.candidateIndex + 1 < this.candidates.length
    if (canFailover) {
      this.candidateIndex++
      debug(`[stream.ts] B 站候选失败，切换下一个 (${this.liveId}, code=${code})`)
      this.startCandidate()
      return
    }
    this.finalize(code, signal)
  }

  private finalize(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finalized)
      return
    this.finalized = true
    this.exitCode = code ?? (signal ? 1 : 0)
    this.child = null
    // 非主动停止却异常结束：清掉该房间缓存的 playurl，下一次重试才能拿到新鲜地址（CDN 404/过期）
    if (!this.stopped && this.roomId !== undefined && (code !== 0 || signal !== null || !this.hasOutput))
      clearBilibiliLiveCache(this.roomId)
    unregisterActiveProcess(this.sessionId, this)
    this.stdout.end()
    log(`[stream.ts] ffmpeg closed (${this.liveId}), code=${code}, signal=${signal}`)
    this.emit('close', code, signal)
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.finalized)
      return false
    this.stopped = true
    this.killed = true
    const child = this.child
    if (!child) {
      this.finalize(null, 'SIGTERM')
      return false
    }
    // 子进程 close 时统一解除旧候选管道；优雅停止时允许已缓冲的尾部继续转发。
    try {
      if (signal === 'SIGKILL') {
        if (child.exitCode === null)
          child.kill('SIGKILL')
      }
      else {
        stopProcess(child)
      }
    }
    catch (err) {
      error(`[stream.ts] 停止 B 站 FFmpeg 失败 (${this.liveId}):`, err)
    }
    return true
  }
}

export function createFlvStreamProcess(liveId: string): FlvStreamProcessLike {
  const sessionId = getSafeLiveId(liveId)
  const session = streamSessions.get(sessionId)
  if (!session)
    throw new Error(`直播流不存在: ${liveId}`)

  const ffmpegPath = getFfmpegPath()
  if (session.kind === 'bilibili') {
    const candidates = session.candidates && session.candidates.length > 0 ? session.candidates : [session.inputUrl]
    const wrapper = new BilibiliFlvProcess(
      sessionId,
      liveId,
      ffmpegPath,
      candidates,
      session.referer || BILIBILI_REFERER,
      session.roomId,
    )
    registerActiveProcess(sessionId, wrapper)
    return wrapper
  }

  // 输入专用参数必须在 -i 之前：B 站 CDN 只校验 Referer/UA，Cookie 只用于主进程 API 解析
  const ffmpeg = spawn(ffmpegPath, buildFfmpegArgs(['-rtmp_live', 'live'], session.inputUrl, buildAudioArgs(true)), {
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  registerActiveProcess(sessionId, ffmpeg)

  ffmpeg.stderr?.on('data', (data) => {
    log(`[stream.ts] ffmpeg stderr (${liveId}): ${data}`)
  })

  ffmpeg.on('error', (err) => {
    error(`[stream.ts] ffmpeg error (${liveId}):`, err)
  })

  ffmpeg.on('close', (code, signal) => {
    unregisterActiveProcess(sessionId, ffmpeg)
    log(`[stream.ts] ffmpeg closed (${liveId}), code=${code}, signal=${signal}`)
  })

  // spawn 时 stdio 已设置 pipe，stdout 必为非空可读流；http-server 只用到 stdout/close/kill
  return ffmpeg as unknown as FlvStreamProcessLike
}

// 这里只导出纯业务函数（可测试、无副作用）；IPC 通道在 ipc/register-stream-ipc.ts。
export async function handleCreateLiveStream(rtmpUrl: string, liveId: string) {
  // rtmpUrl 直接交给 ffmpeg 拉流，必须过白名单，否则渲染层被攻破即可诱导主进程连任意地址
  if (!isAllowedStreamUrl(rtmpUrl))
    throw new Error(`直播流地址不在允许范围内: ${rtmpUrl}`)
  // FFmpeg 缺失在此提前失败（真正 spawn 在播放器 GET 时，见 http-server.ts），
  // 否则渲染层只会看到播放器静默连不上，拿不到「去设置里修复」的引导
  getFfmpegPath()
  // 等本地服务真正 listen 成功后再拼地址：绑定失败时把真实原因（EACCES/EPERM…）抛给渲染层，
  // 而不是返回一个没人在听的端口让播放器静默连不上。失败后下次开播会重新尝试绑定。
  const port = await getLocalStreamReady()
  const sessionId = getSafeLiveId(liveId)
  const existingSession = streamSessions.get(sessionId)
  const publicPath = getStreamRoute(liveId)

  if (existingSession && existingSession.inputUrl === rtmpUrl) {
    const url = `http://${STREAM_SERVER_HOST}:${port}${publicPath}`
    debug(`[stream.ts] 复用已有直播会话: ${liveId} → ${url}`)
    return {
      // 用 127.0.0.1 而非 localhost：localhost 可能解析到 ::1，与回环 IPv4 监听不匹配。
      url,
      liveId,
    }
  }

  // 同 liveId 换新推流地址时，顺手停掉旧地址的残留转流进程
  if (existingSession)
    stopActiveProcesses(sessionId)

  streamSessions.set(sessionId, {
    sessionId,
    liveId,
    inputUrl: rtmpUrl,
    kind: 'pocket',
  })

  const url = `http://${STREAM_SERVER_HOST}:${port}${publicPath}`
  debug(`[stream.ts] 新建直播会话: ${liveId} → ${url}（FFmpeg 待播放器拉流时由 http-server 触发）`)
  return {
    url,
    liveId,
  }
}

/**
 * B 站直播间会话：主进程解析 playurl（WBI + Cookie）后登记 HTTP-FLV 地址并返回本地播放地址。
 * 与 48 源一样只登记不 spawn；FFmpeg 在播放器 GET 本地地址时由 http-server.ts 启动并带上 B 站请求头。
 */
export async function handleCreateBilibiliLiveStream(roomId: number, liveId: string, forceRefresh = false, qn?: number) {
  if (typeof liveId !== 'string' || !liveId)
    throw new Error('无效的直播标识')
  // FFmpeg 缺失在此提前失败，避免解析完网络地址后播放器静默连不上
  getFfmpegPath()
  const stream = await resolveBilibiliLiveStream(roomId, {
    ...(forceRefresh ? { forceRefresh: true } : {}),
    ...(typeof qn === 'number' ? { qn } : {}),
  })
  const rawCandidates = [
    ...(Array.isArray(stream.candidates) && stream.candidates.length > 0 ? stream.candidates : [stream.url]),
    ...(Array.isArray(stream.fallbackCandidates) ? stream.fallbackCandidates : []),
  ]
  const candidates = [...new Set(rawCandidates)].filter(url => typeof url === 'string' && url.length > 0)
  const referer = typeof stream.referer === 'string' && stream.referer ? stream.referer : BILIBILI_REFERER
  // 纵深防御：解析层已校验候选，这里登记前再校验一次（URL 直接交给 spawn）
  for (const candidate of candidates) {
    if (!isAllowedBilibiliMediaUrl(candidate))
      throw new Error('B 站直播流地址不在允许范围内')
  }
  if (candidates.length === 0)
    throw new Error('未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）')
  const qualities = Array.isArray(stream.qualities) && stream.qualities.length > 0
    ? stream.qualities
    : [{ qn: stream.qn, label: formatBilibiliQnLabel(stream.qn) }]
  const port = await getLocalStreamReady()
  const sessionId = getSafeLiveId(liveId)
  const existingSession = streamSessions.get(sessionId)
  const publicPath = getStreamRoute(liveId)
  const url = `http://${STREAM_SERVER_HOST}:${port}${publicPath}`
  const inputUrl = candidates[0]

  if (
    existingSession
    && existingSession.kind === 'bilibili'
    && existingSession.inputUrl === inputUrl
  ) {
    existingSession.candidates = candidates
    existingSession.referer = referer
    existingSession.roomId = stream.roomId
    debug(`[stream.ts] 复用已有 B 站直播会话: ${liveId} → ${url}`)
    return { url, liveId, qn: stream.qn, qualities }
  }

  if (existingSession)
    stopActiveProcesses(sessionId)

  streamSessions.set(sessionId, {
    sessionId,
    liveId,
    inputUrl,
    kind: 'bilibili',
    candidates,
    roomId: stream.roomId,
    referer,
    candidateIndex: 0,
  })

  debug(`[stream.ts] 新建 B 站直播会话: ${liveId} → ${url}（roomId=${roomId}, qn=${stream.qn}, candidates=${candidates.length}）`)
  return { url, liveId, qn: stream.qn, qualities }
}

export function handleStopLiveStream(liveId: string) {
  const sessionId = getSafeLiveId(liveId)
  const hadSession = streamSessions.delete(sessionId)
  stopActiveProcesses(sessionId)
  if (hadSession)
    log(`[stream.ts] 已移除直播会话: ${liveId}`)
}

/** 应用退出前清理所有直播会话与转流进程；由 app.ts 的 before-quit 显式调用 */
export function cleanupStreamSessions(): void {
  for (const sessionId of activeStreamProcesses.keys())
    stopActiveProcesses(sessionId)

  streamSessions.clear()
  activeStreamProcesses.clear()
}
