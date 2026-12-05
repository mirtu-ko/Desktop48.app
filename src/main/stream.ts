import { spawn } from 'node:child_process'
import { ConfigStore } from './config-store'
import { resolveFfmpegBinary } from './ffmpeg/ffmpeg-process'
import { getLocalStreamReady } from './http-server'
import { debug, error, log } from './logger'
import { isAllowedStreamUrl } from './net/allowed-hosts'
import { STREAM_SERVER_HOST } from './stream-server-state'

// 直播播放只在这里维护「会话」与「活跃转流进程」的状态；拉流本身由 http-server.ts 触发。
interface StreamSession {
  sessionId: string
  liveId: string
  inputUrl: string
}

const streamSessions = new Map<string, StreamSession>()
const activeStreamProcesses = new Map<string, Set<ReturnType<typeof spawn>>>()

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

function registerActiveProcess(sessionId: string, process: ReturnType<typeof spawn>) {
  const processSet = activeStreamProcesses.get(sessionId) ?? new Set<ReturnType<typeof spawn>>()
  processSet.add(process)
  activeStreamProcesses.set(sessionId, processSet)
}

function unregisterActiveProcess(sessionId: string, process: ReturnType<typeof spawn>) {
  const processSet = activeStreamProcesses.get(sessionId)
  if (!processSet)
    return

  processSet.delete(process)
  if (processSet.size === 0)
    activeStreamProcesses.delete(sessionId)
}

// 优雅退出（写 'q'）后等待自收尾的期限；正常毫秒级退出，2 秒足够宽裕。
const GRACEFUL_STOP_TIMEOUT_MS = 2000

function stopProcess(process: ReturnType<typeof spawn>) {
  if (process.exitCode !== null || process.killed)
    return

  try {
    if (process.stdin && !process.stdin.destroyed) {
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
      process.once('close', () => clearTimeout(timer))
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
function forceKill(process: ReturnType<typeof spawn>) {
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
    process.once('close', () => clearTimeout(timer))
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

export function createFlvStreamProcess(liveId: string) {
  const sessionId = getSafeLiveId(liveId)
  const session = streamSessions.get(sessionId)
  if (!session)
    throw new Error(`直播流不存在: ${liveId}`)

  const ffmpegPath = getFfmpegPath()
  const ffmpeg = spawn(ffmpegPath, [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-fflags',
    'nobuffer',
    '-flags',
    'low_delay',
    '-rtmp_live',
    'live',
    '-i',
    session.inputUrl,
    '-map',
    '0:v:0?',
    '-map',
    '0:a:0?',
    '-c:v',
    'copy',
    '-c:a',
    'copy',
    '-f',
    'flv',
    'pipe:1',
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  registerActiveProcess(sessionId, ffmpeg)

  ffmpeg.stderr.on('data', (data) => {
    log(`[stream.ts] ffmpeg stderr (${liveId}): ${data}`)
  })

  ffmpeg.on('error', (err) => {
    error(`[stream.ts] ffmpeg error (${liveId}):`, err)
  })

  ffmpeg.on('close', (code, signal) => {
    unregisterActiveProcess(sessionId, ffmpeg)
    log(`[stream.ts] ffmpeg closed (${liveId}), code=${code}, signal=${signal}`)
  })

  return ffmpeg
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
  })

  const url = `http://${STREAM_SERVER_HOST}:${port}${publicPath}`
  debug(`[stream.ts] 新建直播会话: ${liveId} → ${url}（FFmpeg 待播放器拉流时由 http-server 触发）`)
  return {
    url,
    liveId,
  }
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
