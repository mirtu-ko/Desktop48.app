import { perfLog } from '@renderer/utils/debug'
import { isDevPerfSamplerEnabled, onDevFlagsChange } from '@renderer/utils/dev-flags'

export interface PerfSamplerOptions {
  /** 采样间隔，默认 5s；只输出一行 JSON，低频不刷屏 */
  intervalMs?: number
  /** 返回 false 时跳过本次输出（例如页面不可见 / 播放已结束） */
  enabled?: () => boolean
  /** 业务自定义指标；elapsedMs 为距上次采样的毫秒数（用于算速率） */
  extra?: (elapsedMs: number) => Record<string, unknown>
}

export interface PerfSamplerHandle {
  stop: () => void
}

interface PerfMemory {
  usedJSHeapSize?: number
}

/**
 * 渲染层轻量性能采样：FPS、long task、DOM 节点数、JS heap，加上调用方的业务指标。
 * 仅开发模式运行，且受设置 → 开发 → 性能采样日志开关控制：
 * 开关关闭时立即停止 rAF / 定时器，重新打开时为已挂载的采样器恢复运行。
 */
export function startPerfSampler(scope: string, options: PerfSamplerOptions = {}): PerfSamplerHandle {
  if (!import.meta.env.DEV || typeof window === 'undefined' || typeof requestAnimationFrame !== 'function')
    return { stop: () => {} }

  const intervalMs = options.intervalMs ?? 5_000
  let stopped = false
  let running = false
  let rafId = 0
  let timer: number | null = null
  let longTaskObserver: PerformanceObserver | null = null
  let frames = 0
  let lastSampleAt = 0
  let longTaskCount = 0
  let longTaskMs = 0

  const stopRuntime = () => {
    if (!running)
      return
    running = false
    cancelAnimationFrame(rafId)
    rafId = 0
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
    longTaskObserver?.disconnect()
    longTaskObserver = null
  }

  const countFrame = () => {
    if (!running)
      return
    frames++
    rafId = requestAnimationFrame(countFrame)
  }

  const startRuntime = () => {
    if (stopped || running || !isDevPerfSamplerEnabled())
      return
    running = true
    frames = 0
    longTaskCount = 0
    longTaskMs = 0
    lastSampleAt = performance.now()

    try {
      if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
        longTaskObserver = new PerformanceObserver((list) => {
          if (!running)
            return
          for (const entry of list.getEntries()) {
            longTaskCount++
            longTaskMs += entry.duration
          }
        })
        longTaskObserver.observe({ entryTypes: ['longtask'] })
      }
    }
    catch {
      // 某些环境不支持 longtask，跳过该指标
    }

    rafId = requestAnimationFrame(countFrame)

    timer = window.setInterval(() => {
      if (!running)
        return
      const now = performance.now()
      const elapsedMs = now - lastSampleAt
      lastSampleAt = now
      const sampledFrames = frames
      frames = 0
      const tasks = longTaskCount
      const taskMs = longTaskMs
      longTaskCount = 0
      longTaskMs = 0
      if (options.enabled && !options.enabled())
        return
      const memory = (performance as Performance & { memory?: PerfMemory }).memory
      const fps = elapsedMs > 0 ? (sampledFrames * 1000) / elapsedMs : 0
      perfLog(scope, {
        fps: Number(fps.toFixed(1)),
        longTasks: tasks,
        longTaskMs: Math.round(taskMs),
        domNodes: typeof document === 'undefined' ? 0 : document.getElementsByTagName('*').length,
        heapMB: memory?.usedJSHeapSize ? Number((memory.usedJSHeapSize / 1024 / 1024).toFixed(1)) : 0,
        ...options.extra?.(elapsedMs),
      })
    }, intervalMs)
  }

  const unsubscribe = onDevFlagsChange((flags) => {
    if (flags.perfSampler)
      startRuntime()
    else
      stopRuntime()
  })
  startRuntime()

  return {
    stop: () => {
      if (stopped)
        return
      stopped = true
      unsubscribe()
      stopRuntime()
    },
  }
}
