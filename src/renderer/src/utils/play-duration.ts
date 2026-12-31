// 播放时长上报。关闭独立播放窗会销毁渲染进程，Vue 的 onUnmounted 不会执行，时长因此不能挂在卸载
// 时机上；改为三段式：打开时登记类型、首次出画记起点、窗口即将消失时上报一次分桶。窗口消失有两条
// 路径（应用自带关闭按钮先上报再关、pagehide 覆盖 Alt+F4 / 任务栏关闭）；整体退出走 destroy()，
// 不触发渲染端回调，该场景的时长会丢失。
import { DURATION_BUCKET_FAILED, durationBucket, trackEvent } from '@renderer/utils/umami'

export type PlayDurationKind = 'live' | 'playback' | 'video'

// 枚举下沉到事件名：事件名不占配额，属性每条另算一条（该事件此前从未成功上报，改名没有历史序列要迁移）。
const EVENT_NAMES: Record<PlayDurationKind, string> = {
  live: 'live:duration',
  playback: 'playback:duration',
  video: 'video:duration',
}

let kind: PlayDurationKind | null = null
let started = false
let startedAt = 0
let reported = false

/** 播放窗打开时登记类型（kind 来自 URL） */
export function openPlayDuration(next: PlayDurationKind): void {
  kind = next
  started = false
  startedAt = 0
  reported = false
}

export function markPlayDurationStarted(): void {
  if (started)
    return
  started = true
  startedAt = Date.now()
}

/** 窗口即将消失：上报一次时长，重复调用只生效一次 */
export function flushPlayDuration(): void {
  if (reported || !kind)
    return
  reported = true
  const bucket = started ? durationBucket((Date.now() - startedAt) / 1000) : DURATION_BUCKET_FAILED
  trackEvent(EVENT_NAMES[kind], { bucket })
}
