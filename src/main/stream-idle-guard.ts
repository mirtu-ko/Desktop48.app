/**
 * FFmpeg 输出空闲守卫：上游 TCP 活着但不再吐数据（如断网）时 FFmpeg 不退出、本地 FLV 响应永不
 * 结束，播放器静默冻在最后一帧；到点结束响应，把「静默挂死」转成 mpegts 的 ended 信号交断流重试链。
 */
export const STREAM_IDLE_TIMEOUT_MS = 10_000

export interface StreamIdleGuard {
  touch: () => void
  /** 响应结束 / 进程退出时撤销，之后不再触发 */
  dispose: () => void
}

/** 从创建起算（首帧不来也要重建），touch 重新计时，只回调一次 */
export function createStreamIdleGuard(onIdle: () => void, timeoutMs = STREAM_IDLE_TIMEOUT_MS): StreamIdleGuard {
  let timer: ReturnType<typeof setTimeout> | null = null
  let fired = false
  let disposed = false

  function arm() {
    if (timer)
      clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (disposed || fired)
        return
      fired = true
      onIdle()
    }, timeoutMs)
  }

  arm()

  return {
    touch() {
      if (!disposed && !fired)
        arm()
    },
    dispose() {
      disposed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
