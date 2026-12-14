import type { TaskChannelPrefix } from '@preload/ipc-contract'
import { broadcastIpc } from '../ipc/send'
import { handleTraced } from '../ipc/trace'
import { warn } from '../logger'
import { isAllowedStreamUrl } from '../net/allowed-hosts'

/**
 * 续录前向渲染端索要最新源地址。直播的 RTMP 地址会随推流轮换，拿旧地址重连多半拉不到流；
 * 地址只有渲染端的直播会话能拿到（详情接口在渲染层），主进程不重复实现那套接口调用。
 */

const REFRESH_TIMEOUT_MS = 3000

interface PendingRefresh {
  /** 同一 liveId 并发索要的调用方，全部一起 settle */
  waiters: Array<(url: string | null) => void>
  timer: NodeJS.Timeout
}

const pending = new Map<string, PendingRefresh>()

function keyOf(channelPrefix: TaskChannelPrefix, liveId: string): string {
  return `${channelPrefix}:${liveId}`
}

function settle(key: string, url: string | null): void {
  const entry = pending.get(key)
  if (!entry)
    return
  clearTimeout(entry.timer)
  pending.delete(key)
  for (const resolve of entry.waiters)
    resolve(url)
}

/** 注册「渲染端回填最新源地址」通道（每个任务通道组一次，与 registerFfmpegTask 同批注册） */
export function registerTaskUrlSupply(channelPrefix: TaskChannelPrefix): void {
  handleTraced(`${channelPrefix}SupplyUrl`, (_event, liveId: string, url: string) => {
    // 空串是渲染端回报“直播已下播/已删除”：直接 settle，主进程据此收尾，不能当成非法地址忽略
    if (url === '') {
      settle(keyOf(channelPrefix, liveId), '')
      return
    }
    // 不合法地址直接忽略（等同无人应答），等超时退回原地址
    if (!isAllowedStreamUrl(url))
      return
    settle(keyOf(channelPrefix, liveId), url)
  })
}

/**
 * 广播索要该 liveId 的最新源地址；首个合法回填即采纳。
 * 返回 '' = 渲染端明确回报直播已结束；返回 null = 超时/无人应答（调用方按原逻辑退回原地址）。
 */
export function requestFreshTaskUrl(channelPrefix: TaskChannelPrefix, liveId: string): Promise<string | null> {
  const key = keyOf(channelPrefix, liveId)
  return new Promise<string | null>((resolve) => {
    const existing = pending.get(key)
    if (existing) {
      existing.waiters.push(resolve)
      return
    }
    const timer = setTimeout(() => {
      warn(`[task-url-refresh] ${channelPrefix} ${liveId} 无人回填最新地址，退回原地址`)
      settle(key, null)
    }, REFRESH_TIMEOUT_MS)
    timer.unref?.()
    pending.set(key, { waiters: [resolve], timer })
    broadcastIpc(`${channelPrefix}NeedUrl`, liveId)
  })
}
