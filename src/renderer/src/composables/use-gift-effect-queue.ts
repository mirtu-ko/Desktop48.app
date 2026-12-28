/**
 * 全屏礼物特效播放队列（纯逻辑、不碰 DOM；组件注入实际取包与 PAG 播放实现，便于单测）。
 *
 * - 同一时刻只播一条，按到达顺序串行；队列上限 maxQueue（满则丢最旧，保住最新礼物）。
 * - 每条按 asset.playTime 计时（≥1s），到点停止并播下一条；取包/播放失败静默跳过该条。
 * - clear()（下播/加载中/换场）丢弃未播队列并立即收尾当前；dispose() 后不再接受入队。
 */
import type { PocketGiftEffectAsset } from '@preload/ipc-contract'
import type { PocketGiftEffect } from '@renderer/utils/pocket-chat-message'

export interface GiftEffectPlaybackHandle {
  /** 停止并销毁当前动画 */
  stop: () => void
}

export interface UseGiftEffectQueueOptions {
  /** 取特效包（主进程 IPC）；失败 reject 或返回 null 即跳过该条 */
  requestAsset: (effect: PocketGiftEffect) => Promise<PocketGiftEffectAsset | null>
  /** 用资源启动播放（如 PAGView 绑定 canvas）；返回 null/抛错表示失败 */
  startPlayback: (effect: PocketGiftEffect, asset: PocketGiftEffectAsset) => Promise<GiftEffectPlaybackHandle | null>
  /** 播放状态变化（组件据此控制 canvas 显隐） */
  onPlayingChange?: (playing: boolean) => void
  /** 异常日志（缺省静默） */
  debug?: (message: string, error?: unknown) => void
  /** 待播队列上限，缺省 8 */
  maxQueue?: number
}

export function useGiftEffectQueue(options: UseGiftEffectQueueOptions) {
  const maxQueue = Math.max(1, options.maxQueue ?? 8)
  const queue: PocketGiftEffect[] = []
  let running = false
  let disposed = false
  /** 代次计数：clear/dispose 时递增，取消进行中的异步取包或启动播放 */
  let generation = 0
  let currentHandle: GiftEffectPlaybackHandle | null = null
  let activeTimer: ReturnType<typeof setTimeout> | null = null
  /** 当前播放等待的完成回调：clear/dispose 时提前收尾，避免 pump 悬在死等上 */
  let finishCurrent: (() => void) | null = null

  function setPlaying(playing: boolean): void {
    options.onPlayingChange?.(playing)
  }

  function stopCurrent(): void {
    if (activeTimer) {
      clearTimeout(activeTimer)
      activeTimer = null
    }
    const handle = currentHandle
    currentHandle = null
    setPlaying(false)
    if (handle) {
      try {
        handle.stop()
      }
      catch (error) {
        options.debug?.('全屏礼物特效停止失败', error)
      }
    }
  }

  function enqueue(effect: PocketGiftEffect): void {
    if (disposed || !effect?.zipPath)
      return
    if (queue.length >= maxQueue)
      queue.shift()
    queue.push(effect)
    void pump()
  }

  async function pump(): Promise<void> {
    if (running || disposed)
      return
    running = true
    try {
      while (queue.length > 0) {
        if (disposed)
          break
        const gen = generation
        const effect = queue.shift()!
        if (disposed || gen !== generation)
          break
        let asset: PocketGiftEffectAsset | null = null
        try {
          asset = await options.requestAsset(effect)
        }
        catch (error) {
          options.debug?.('全屏礼物特效加载失败', error)
        }
        if (!asset || disposed || gen !== generation)
          continue
        let handle: GiftEffectPlaybackHandle | null = null
        try {
          handle = await options.startPlayback(effect, asset)
        }
        catch (error) {
          options.debug?.('全屏礼物特效播放失败', error)
        }
        if (!handle || disposed || gen !== generation) {
          if (handle) {
            try {
              handle.stop()
            }
            catch (error) {
              options.debug?.('全屏礼物特效停止失败', error)
            }
          }
          continue
        }
        currentHandle = handle
        setPlaying(true)
        const durationMs = Math.max(1000, asset.playTime * 1000)
        await new Promise<void>((resolve) => {
          finishCurrent = resolve
          if (activeTimer)
            clearTimeout(activeTimer)
          activeTimer = setTimeout(() => {
            activeTimer = null
            finishCurrent?.()
          }, durationMs)
        })
        finishCurrent = null
        stopCurrent()
      }
    }
    finally {
      running = false
    }
  }

  /** 丢弃未播队列并立即收尾当前（下播/加载中/换场） */
  function clear(): void {
    generation++
    queue.length = 0
    finishCurrent?.()
  }

  /** 销毁（组件卸载）：之后入队无效；若正卡在取包/启动播放，醒来后按 disposed 自弃 */
  function dispose(): void {
    disposed = true
    generation++
    queue.length = 0
    finishCurrent?.()
  }

  return { enqueue, clear, dispose }
}
