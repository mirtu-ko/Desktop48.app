import type { ChildProcess } from 'node:child_process'

/** 优雅停止 FFmpeg 子进程所需的最小接口，便于主进程多处复用及单测替身注入 */
export interface StoppableFfmpegChild {
  exitCode: number | null
  killed: boolean
  stdin?: NodeJS.WritableStream | null
  kill: (signal?: NodeJS.Signals | number) => boolean
  once: (event: 'close', listener: () => void) => unknown
}

export interface GracefulStopOptions {
  /** 写 'q' 后等待进程自收尾的超时时间（ms） */
  quitTimeoutMs: number
  /** 超时后先发 SIGTERM，再等待此时间升级 SIGKILL；不传则超时直接 SIGKILL */
  forceKillTimeoutMs?: number
  /** 写 'q' 失败时的直接回退信号（缺省走 SIGTERM/SIGKILL 升级） */
  fallbackSignal?: NodeJS.Signals
  /** 优雅退出时是否顺带关闭 stdin（piped 管道转流通常 true，录制任务保持 false 兼容既有行为） */
  endInput?: boolean
  onQuitTimeout?: () => void
  onError?: (message: string, err: unknown) => void
}

function sendForceKill(
  child: StoppableFfmpegChild,
  forceKillTimeoutMs: number | undefined,
  onError?: (message: string, err: unknown) => void,
): void {
  const sendSigkill = () => {
    if (child.exitCode !== null)
      return
    try {
      child.kill('SIGKILL')
    }
    catch (err) {
      onError?.('强制结束 FFmpeg 失败:', err)
    }
  }

  if (forceKillTimeoutMs === undefined) {
    sendSigkill()
    return
  }

  try {
    child.kill('SIGTERM')
    const timer = setTimeout(sendSigkill, forceKillTimeoutMs)
    timer.unref?.()
    child.once('close', () => clearTimeout(timer))
  }
  catch (err) {
    onError?.('发送 FFmpeg 终止信号失败:', err)
    sendSigkill()
  }
}

/**
 * 优雅退出 FFmpeg 子进程：向 stdin 写 'q'，挂 unref 超时强杀兜底。
 * 返回 true 表示已走优雅写 'q' 路径，false 表示已退回信号终止或进程本就不在运行。
 */
export function gracefulStopFfmpegChild(
  child: StoppableFfmpegChild | ChildProcess,
  options: GracefulStopOptions,
): boolean {
  const target = child as StoppableFfmpegChild
  if (target.exitCode !== null || target.killed)
    return false

  const stdin = target.stdin
  const canWrite = !!stdin && !('destroyed' in stdin && stdin.destroyed)
  if (canWrite) {
    try {
      stdin.write('q')
      if (options.endInput)
        stdin.end()
      const timer = setTimeout(() => {
        if (target.exitCode !== null || target.killed)
          return
        options.onQuitTimeout?.()
        sendForceKill(target, options.forceKillTimeoutMs, options.onError)
      }, options.quitTimeoutMs)
      timer.unref?.()
      target.once('close', () => clearTimeout(timer))
      return true
    }
    catch (err) {
      options.onError?.('发送 FFmpeg 退出指令失败:', err)
      if (options.fallbackSignal) {
        target.kill(options.fallbackSignal)
        return false
      }
    }
  }

  sendForceKill(target, options.forceKillTimeoutMs, options.onError)
  return false
}
