/**
 * 公演 → B 站直播间的在线匹配（退避重试）。
 *
 * 匹配依赖房间的**实时**标题：开播瞬间官方往往还没把标题改成当场公演名，一次判无就等于整场
 * 没有弹幕。所以解析从「点击开窗时」下移到播放窗，并按退避重试；一旦命中就停，不再打扰。
 * 完整链路见 docs/live-playback-pipeline.md。
 */
import type { BilibiliRoomHint } from '@common/bilibili-rooms'
import { pickBilibiliRoom } from '@renderer/utils/bilibili-room'
import { debugLog } from '@renderer/utils/debug'
import { trackEvent } from '@renderer/utils/umami'
import { onScopeDispose, ref } from 'vue'

/** 首次立即试，之后退避：覆盖「开播瞬间标题未改」，全部走完约 1 分 45 秒 */
export const BILIBILI_ROOM_RETRY_DELAYS_MS = [0, 8_000, 16_000, 32_000, 48_000]

/**
 * `options.hint` 返回匹配线索，undefined 表示本场没有可匹配的线索（个人直播）；
 * `options.enabled` 说是否还需要匹配，直播结束 / 卸载由调用方止损。
 */
export function useBilibiliRoom(options: {
  hint: () => BilibiliRoomHint | undefined
  enabled: () => boolean
}) {
  /** 命中的房间号；undefined = 尚未命中（可能仍在重试） */
  const roomId = ref<number>()
  /** 退避用尽仍无命中：播放入口据此给一句可解释的空态，而不是静默没有弹幕 */
  const exhausted = ref(false)

  let attempt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  /** 已开始匹配（个人直播不该在关窗时报 abort） */
  let started = false
  /** 终态只报一条 */
  let reported = false
  /** 末次尝试是否抛异常：耗尽时区分接口挂了与标题对不上 */
  let lastAttemptErrored = false

  /** 一场只报一条终态；none / error 的 attempt 恒等于上限，不带 */
  function report(result: 'ok' | 'none' | 'error' | 'abort', attempt?: number): void {
    if (reported)
      return
    reported = true
    trackEvent('danmaku:room', attempt === undefined ? { result } : { result, attempt })
  }

  function stop(): void {
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    // 没等到裁决就结束（关窗 / 下播 / 卸载）：不报会让命中率的分母偏高
    if (started)
      report('abort', attempt)
  }

  async function resolve(): Promise<void> {
    timer = undefined
    const hint = options.hint()
    // 直播结束 / 线索消失：本场没有裁决，按中断计
    if (stopped || !options.enabled() || !hint) {
      stop()
      return
    }
    attempt += 1
    started = true
    lastAttemptErrored = false
    try {
      // 首次允许读主进程缓存（同一场多点几次开窗不重复打接口）；重试必须 force，
      // 否则缓存里「标题还没改」的那份会一直判无
      const infos = await window.mainAPI.bilibiliRoomInfos(attempt > 1)
      if (stopped || !options.enabled()) {
        stop()
        return
      }
      const matched = pickBilibiliRoom(infos, hint)
      if (matched !== undefined) {
        roomId.value = matched
        debugLog('show', `B站直播间: 命中 roomId=${matched}（第 ${attempt} 次）`, hint)
        report('ok', attempt)
        stop()
        return
      }
    }
    catch (error) {
      // 节奏上与「标题对不上」同等对待（下次再来，不弹窗），终态分开报
      lastAttemptErrored = true
      debugLog('show', `B站直播间: 第 ${attempt} 次匹配失败 ${error}`)
    }
    if (attempt >= BILIBILI_ROOM_RETRY_DELAYS_MS.length) {
      exhausted.value = true
      debugLog('show', `B站直播间: ${attempt} 次均无命中，本场不出 B 站弹幕`, hint)
      report(lastAttemptErrored ? 'error' : 'none')
      stop()
      return
    }
    timer = setTimeout(() => void resolve(), BILIBILI_ROOM_RETRY_DELAYS_MS[attempt])
  }

  onScopeDispose(stop)

  if (options.enabled() && options.hint())
    void resolve()

  return { roomId, exhausted }
}
