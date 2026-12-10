import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { error } from '../logger'

/**
 * 全局并发上限（下载 + 录制共用）：转封装很吃 CPU、磁盘与带宽，无上限时连点 N 个回放会同时跑
 * N 个进程；同 liveId 的串行保护在 TaskRegistry（closePromise），这里做全局熔断。
 */
export const MAX_CONCURRENT_FFMPEG_TASKS = 5

/** 运行中的任务进程（跨实例共享），供退出时统一收尾 */
const activeProcesses = new Set<FfmpegProcess>()

/** 应用退出收尾中：此后不再拉起新进程（含续录），否则退出时可能留下孤儿 ffmpeg */
let shuttingDown = false

export function isFfmpegShuttingDown(): boolean {
  return shuttingDown
}

/** 退出时对所有 ffmpeg 写 'q' 优雅收尾，避免残留孤儿进程；超时强杀兜底在 gracefulStop 内。 */
export function stopAllFfmpegTasks(): void {
  shuttingDown = true
  for (const proc of activeProcesses) {
    try {
      proc.gracefulStop()
    }
    catch {
      // stdin 已关闭等场景忽略，进程即将随应用生命周期结束
    }
  }
}

/** 是否还有并发余量 */
export function hasFfmpegSlot(): boolean {
  return activeProcesses.size < MAX_CONCURRENT_FFMPEG_TASKS
}

/** FFmpeg 不可用的原因分类：渲染层据此外化不同的修复引导，不要用错误文案反向判断 */
export type FfmpegProblem = 'unset' | 'missing-dir' | 'missing-binary'

/** 生效来源：显式目录（用户配置或下载产物） / 系统安装 */
export type FfmpegSource = 'directory' | 'system'

/**
 * FFmpeg 就绪状态：主进程唯一判定，渲染层（启动门禁 / 设置页 / 下载前校验）只消费该结构，
 * 不再各自 existsSync，避免「启动认为就绪、用时才发现缺失」。
 */
export interface FfmpegStatus {
  ok: boolean
  /** ok 为 true 时恒为 null */
  problem: FfmpegProblem | null
  /** 当前生效的目录；未配置时为空串 */
  directory: string
  /** 校验通过时的完整路径；未通过时为空串 */
  binaryPath: string
  source: FfmpegSource
  /** 当前平台是否支持一键下载（Linux 的静态构建缺陷见 findSystemFfmpeg） */
  canDownload?: boolean
}

/** 平台相关的可执行文件名拼装，唯一取值点（状态判定 / 二进制解析 / 下载落盘共用） */
export function ffmpegBinaryPath(ffmpegDir: string): string {
  return path.join(ffmpegDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
}

/** 判定目录是否构成可用的 FFmpeg 环境（纯函数，可单测）：逐层区分未配置 / 目录不存在 / 缺二进制 */
export function inspectFfmpegDir(ffmpegDir: string): FfmpegStatus {
  const canDownload = process.platform !== 'linux'
  const directory = ffmpegDir?.trim() ?? ''
  if (!directory)
    return { ok: false, problem: 'unset', directory: '', binaryPath: '', source: 'directory', canDownload }
  if (!fs.existsSync(directory))
    return { ok: false, problem: 'missing-dir', directory, binaryPath: '', source: 'directory', canDownload }
  const binaryPath = ffmpegBinaryPath(directory)
  if (!fs.existsSync(binaryPath))
    return { ok: false, problem: 'missing-binary', directory, binaryPath: '', source: 'directory', canDownload }
  return { ok: true, problem: null, directory, binaryPath, source: 'directory', canDownload }
}

/** 系统 ffmpeg 兜底搜索位置：从 .desktop 启动时的 PATH 可能不含 /usr/local/bin */
const SYSTEM_FFMPEG_FALLBACK_DIRS = ['/usr/local/bin', '/usr/bin']

/** 存在 + 普通文件 + 有执行位；断链或权限不足一律视为不可用 */
function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK)
    return fs.statSync(candidate).isFile()
  }
  catch {
    return false
  }
}

export interface SystemFfmpegProbeOptions {
  platform?: NodeJS.Platform
  pathValue?: string
  isExecutable?: (candidate: string) => boolean
}

/**
 * 探测包管理器安装的 ffmpeg，只在 linux 上做：下载产物是 glibc 静态链接，域名解析要 dlopen
 * libnss_dns.so.2 而静态程序没有动态加载器 —— 普通发行版 getaddrinfo 返回 EAI_SYSTEM，
 * Crostini 里直接 SIGSEGV；系统版动态链接，与容器 ABI 一致。
 */
export function findSystemFfmpeg(options: SystemFfmpegProbeOptions = {}): string | null {
  if ((options.platform ?? process.platform) !== 'linux')
    return null
  const isExecutable = options.isExecutable ?? isExecutableFile
  const pathValue = options.pathValue ?? process.env.PATH ?? ''
  const dirs = [...new Set([...pathValue.split(path.delimiter), ...SYSTEM_FFMPEG_FALLBACK_DIRS].filter(Boolean))]
  for (const dir of dirs) {
    const candidate = path.join(dir, 'ffmpeg')
    if (isExecutable(candidate))
      return candidate
  }
  return null
}

/**
 * 实际生效的环境：显式目录可用就用它，否则 linux 回落系统 ffmpeg；都没有时原样返回显式目录的
 * 判定，让渲染层展示具体原因。下载目录不另开来源——下载后会写进 ffmpegDirectory，本身就是显式目录。
 */
export function resolveFfmpegEnvironment(
  configuredDir: string,
  probe: () => string | null = findSystemFfmpeg,
): FfmpegStatus {
  const status = inspectFfmpegDir(configuredDir)
  if (status.ok)
    return status
  const systemBinary = probe()
  if (!systemBinary)
    return status
  return { ok: true, problem: null, directory: path.dirname(systemBinary), binaryPath: systemBinary, source: 'system', canDownload: false }
}

/** 各类不可用原因对应的失败信息：与 inspectFfmpegDir 同一口径 */
const RESOLVE_ERROR_MESSAGE: Record<FfmpegProblem, string> = {
  'unset': '尚未设置 ffmpeg 目录',
  'missing-dir': 'ffmpeg 目录不存在',
  'missing-binary': 'ffmpeg 二进制文件不存在',
}

/** 校验 ffmpeg 二进制并返回完整路径（Windows 下补 .exe）；不可用时抛错，供任务/拉流链路快速失败 */
export function resolveFfmpegBinary(configuredDir: string, probe: () => string | null = findSystemFfmpeg): string {
  const status = resolveFfmpegEnvironment(configuredDir, probe)
  if (!status.ok)
    throw new Error(RESOLVE_ERROR_MESSAGE[status.problem ?? 'missing-binary'])
  return status.binaryPath
}

const TIME_REGEX = /time=(\d+:\d+:\d+\.\d+)/

/**
 * 写 'q' 后等进程收尾的期限；超时视为卡死强杀。任务要写 MP4 moov 等文件尾，比纯管道转流慢，
 * 给到 5 秒。
 */
const GRACEFUL_STOP_TIMEOUT_MS = 5000

/** 从 ffmpeg stderr 输出里解析进度时间（无匹配返回 null）——纯函数，可单测 */
export function parseProgressTime(message: string): string | null {
  return TIME_REGEX.exec(message)?.[1] ?? null
}

export interface FfmpegProcessHandlers {
  /** stderr 匹配到 time=xx:xx:xx.xx 的进度行 */
  onProgress?: (time: string) => void
  /** 未匹配的 stderr 输出（调试用） */
  onStderr?: (message: string) => void
  /** spawn 失败（ffmpeg 可执行文件损坏、参数错误等） */
  onError?: (err: Error) => void
  /** 进程退出；SIGINT 视为正常收尾 */
  onClose?: (code: number | null, signal: NodeJS.Signals | null) => void
}

/**
 * 单个 ffmpeg 子进程的封装：spawn、stderr 解析、优雅退出、退出 Promise。创建即进入全局
 * activeProcesses（供并发计数与退出收尾），close/error 都移出——spawn 失败可能不触发 close。
 */
export class FfmpegProcess {
  readonly child: ChildProcess
  /** 进程完全退出（含写文件尾收尾）后 resolve */
  readonly closePromise: Promise<void>

  constructor(options: {
    ffmpegPath: string
    url: string
    ffmpegArgs: string[]
    filePath: string
    handlers?: FfmpegProcessHandlers
  }) {
    const { ffmpegPath, url, ffmpegArgs, filePath, handlers = {} } = options
    // 输出参数由具体任务（MP4 转封装 / FLV 录制）提供，位于 '-c copy' 之后、输出文件之前
    this.child = spawn(ffmpegPath, [
      '-hide_banner',
      '-loglevel',
      'info',
      '-y',
      '-i',
      url,
      '-c',
      'copy',
      ...ffmpegArgs,
      filePath,
    ])
    activeProcesses.add(this)
    this.child.once('close', () => activeProcesses.delete(this))
    this.closePromise = new Promise<void>((resolve) => {
      this.child.once('close', () => resolve())
    })

    // 解析 stderr 进度；Windows 上 kill('SIGINT') 是强杀、来不及写文件尾，优雅退出统一走 writeQuit()
    this.child.stderr?.on('data', (chunk) => {
      const message = chunk.toString()
      const time = parseProgressTime(message)
      if (time)
        handlers.onProgress?.(time)
      else
        handlers.onStderr?.(message)
    })
    this.child.once('error', (err) => {
      error('[ffmpeg-process]spawn ffmpeg error', err)
      activeProcesses.delete(this)
      handlers.onError?.(err)
    })
    this.child.on('close', (code, signal) => {
      handlers.onClose?.(code, signal)
    })
  }

  get running(): boolean {
    return !this.child.killed && this.child.exitCode === null
  }

  /**
   * 优雅退出：向 stdin 写 'q'，让 ffmpeg 自己写完文件尾（MP4 moov / FLV onMetaData）后退出；
   * 返回是否走了优雅路径。写 'q' 成功不代表会退出——网络栈 hang 时 ffmpeg 可能永不收尾，
   * 必须挂超时强杀，否则挂死进程永久占槽、让同任务重启与应用退出一起挂住。
   */
  gracefulStop(): boolean {
    if (!this.running)
      return false
    try {
      this.child.stdin?.write('q')
      this.scheduleForceKill()
      return true
    }
    catch (e) {
      // 写 q 失败（stdin 已关闭 / 管道断开）只能回退到信号终止；不打日志，上层只看到「已强杀」
      error('[ffmpeg-process] 写 q 失败，回退 SIGINT:', e)
      this.child.kill('SIGINT')
      return false
    }
  }

  /** 超时未自行退出则强杀兜底；正常退出（close）时取消 */
  private scheduleForceKill(): void {
    const timer = setTimeout(() => {
      if (!this.running)
        return
      error('[ffmpeg-process]ffmpeg 优雅退出超时，强制结束进程')
      try {
        this.child.kill('SIGKILL')
      }
      catch (err) {
        error('[ffmpeg-process]强制结束 ffmpeg 失败:', err)
      }
    }, GRACEFUL_STOP_TIMEOUT_MS)
    timer.unref()
    this.child.once('close', () => clearTimeout(timer))
  }
}
