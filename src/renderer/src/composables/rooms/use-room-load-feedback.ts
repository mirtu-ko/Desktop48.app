import { isRoomAccessDeniedError, isRoomRateLimited, isTemporaryRoomFailure } from '@common/pocket-room-access'
import { computed, ref, watch } from 'vue'

/** IPC 仅保留错误文案。倒计时仅用于提示，实际冷却仍由主进程统一执行。 */
export function useRoomLoadFeedback(error: () => string, loading?: () => boolean) {
  const retrySeconds = ref(0)
  watch(() => (loading?.() ? '' : error()), (message, _, onCleanup) => {
    retrySeconds.value = 0
    if (!isRoomRateLimited(message))
      return
    const seconds = Number(message.match(/请在 (\d+) 秒后重试/)?.[1])
    if (!seconds || !Number.isFinite(seconds))
      return
    const until = Date.now() + seconds * 1000
    retrySeconds.value = seconds
    const timer = setInterval(() => {
      retrySeconds.value = Math.max(0, Math.ceil((until - Date.now()) / 1000))
      if (!retrySeconds.value)
        clearInterval(timer)
    }, 1000)
    onCleanup(() => clearInterval(timer))
  }, { immediate: true, flush: 'sync' })

  const reason = computed(() => roomLoadErrorReason(error()))
  return { reason, retrySeconds }
}

export function roomLoadErrorReason(message: string): string {
  if (isRoomRateLimited(message))
    return '请求过于频繁'
  if (isRoomAccessDeniedError(message))
    return '暂无权限访问该频道'
  if (isTemporaryRoomFailure(message))
    return '网络或服务暂时不可用'
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}
