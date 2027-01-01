import { isVerboseEnabled, perfLog } from '@common/log'

let traceOverride: boolean | undefined

/** 未保存开关时沿用启动环境。生产模式始终关闭。 */
export function setRoomTraceEnabled(enabled: boolean): boolean {
  traceOverride = enabled
  return roomTraceEnabled()
}

// 逐帧及详细回包仅限开发环境显式启用，关闭时不构造日志载荷。
export function roomTraceEnabled(): boolean {
  return isVerboseEnabled() && (traceOverride ?? process.env.DESKTOP48_ROOM_TRACE === '1')
}

// 指标只接受固定字段和数值，不保存账号、频道、消息正文或完整请求。
function emptySample() {
  return {
    startedAt: Date.now(),
    pushFrames: 0,
    pushBodyBytes: 0,
    qchatReceivedBytes: 0,
    backgroundFiltered: 0,
    ownerPreviews: 0,
    unreadWrites: 0,
    unreadBroadcasts: 0,
    rateLimited: 0,
    cooldownSkips: 0,
    reads: { messages: 0, info: 0, previews: 0, essence: 0, jump: 0, directory: 0 },
  }
}

let sample: ReturnType<typeof emptySample> | undefined
let timer: ReturnType<typeof setInterval> | undefined

export function countRoomEvent(key: Exclude<keyof ReturnType<typeof emptySample>, 'startedAt' | 'reads'>, amount = 1): void {
  if (sample)
    sample[key] += amount
}

export function countRoomRead(key: keyof ReturnType<typeof emptySample>['reads']): void {
  if (sample)
    sample.reads[key]++
}

export function stopRoomStats(): void {
  clearInterval(timer)
  timer = undefined
  sample = undefined
}

export function startRoomStats(online: () => number): void {
  stopRoomStats()
  if (!isVerboseEnabled())
    return
  sample = emptySample()
  timer = setInterval(() => {
    if (!sample)
      return
    const { startedAt, ...counts } = sample
    sample = emptySample()
    perfLog('room-minute', { elapsedMs: sample.startedAt - startedAt, backgroundOnline: online(), ...counts })
  }, 60_000)
  timer.unref?.()
}
