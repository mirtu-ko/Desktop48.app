import type { Ref } from 'vue'
import { nextRetryAttempt } from '@renderer/utils/live-stream'
import { ref } from 'vue'

/** 直播断流重试状态机：定时器串行（避免并发重连），计满 maxRetries 次走 onExhausted；决策用纯函数 nextRetryAttempt（utils/live-stream.ts） */
export function useStreamRetry(options: {
  maxRetries?: number
  retryDelayMs?: number
  isDisposed: () => boolean
  mediaLoading: Ref<boolean>
  /** 单次恢复尝试：拉详情 → 重建流。抛错视为本次失败，进入下一次重试 */
  attempt: () => Promise<void>
  /** 重试耗尽：组件查状态判下播，未确认则切加载失败卡 */
  onExhausted: () => void
}) {
  const maxRetries = options.maxRetries ?? 3
  const retryDelayMs = options.retryDelayMs ?? 2000

  const retryCount = ref(0)
  const isRecoveringStream = ref(false)

  let retryTimer: ReturnType<typeof setTimeout> | null = null

  function clearTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  /** 计数与恢复态全部复位 */
  function reset() {
    clearTimer()
    retryCount.value = 0
    isRecoveringStream.value = false
  }

  /**
   * 播放成功（canplay）后只清计数与恢复态，不动计时器：计数语义是「连续失败次数」，
   * 不复位则累计断流 3 次（如反复连麦）会被误判为加载失败；计时器不能在此清——
   * 错误后等待的 2 秒内仍可能有旧元素 canplay 迟到，清掉会撤销已安排的重试。
   */
  function markRecovered() {
    retryCount.value = 0
    isRecoveringStream.value = false
  }

  /** 安排一次恢复（网络抖动、链接过期同此节奏）：未达上限 → 延迟 retryDelayMs 后 attempt；已达上限 → onExhausted */
  function schedule() {
    if (options.isDisposed() || isRecoveringStream.value)
      return

    const next = nextRetryAttempt(retryCount.value, maxRetries)
    if (next === null) {
      options.mediaLoading.value = false
      isRecoveringStream.value = false
      // 重试耗尽不上报：归并由调用方的终态事件统一记，避免一次会话两条
      options.onExhausted()
      return
    }

    retryCount.value = next
    isRecoveringStream.value = true
    options.mediaLoading.value = true
    clearTimer()
    retryTimer = setTimeout(async () => {
      try {
        await options.attempt()
        // 成功路径下流仍在加载（mediaLoading=true），复位恢复态让后续错误可再触发重试。
        // 只能在成功路径复位：catch 里 schedule() 已重设守卫；放 finally 会提前撤销等待期守卫，
        // 重复错误反复重入 schedule()，预算被加速耗尽。
        if (options.mediaLoading.value)
          isRecoveringStream.value = false
      }
      catch (error) {
        console.error('[use-stream-retry] 重试恢复直播流失败:', error)
        // 先让出守卫再重排：否则这次 schedule() 会被重入守卫（isRecoveringStream 仍为 true）挡掉，
        // 重试链断在第 1 次——计数不递增、onExhausted 永不触发、loading 一直转。
        isRecoveringStream.value = false
        schedule()
      }
    }, retryDelayMs)
  }

  return { retryCount, isRecoveringStream, schedule, reset, markRecovered, clearTimer }
}
