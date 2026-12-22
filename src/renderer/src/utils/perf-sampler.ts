import { perfLog } from '@renderer/utils/debug'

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
 * 仅开发模式运行，生产构建直接返回空句柄（不建 rAF/定时器）。
 */
export function startPerfSampler(scope: string, options: PerfSamplerOptions = {}): PerfSamplerHandle {
  if (!import.meta.env.DEV || typeof window === 'undefined' || typeof requestAnimationFrame !== 'function')
    return { stop: () => {} }

  const intervalMs = options.intervalMs ?? 5_000
  let stopped = false
  let rafId = 0
  let frames = 0
  let lastSampleAt = performance.now()
  let longTaskCount = 0
  let longTaskMs = 0
  let longTaskObserver: PerformanceObserver | null = null

  try {
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      longTaskObserver = new PerformanceObserver((list) => {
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

  const countFrame = () => {
    if (stopped)
      return
    frames++
    rafId = requestAnimationFrame(countFrame)
  }
  rafId = requestAnimationFrame(countFrame)

  const timer = window.setInterval(() => {
    if (stopped)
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

  return {
    stop: () => {
      if (stopped)
        return
      stopped = true
      cancelAnimationFrame(rafId)
      window.clearInterval(timer)
      longTaskObserver?.disconnect()
    },
  }
}
