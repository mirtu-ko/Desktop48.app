import type { WebContents } from 'electron'

export interface SubscriberBatchHubOptions<TItem> {
  /** 攒批下发间隔（ms），默认 150ms */
  batchIntervalMs?: number
  /** 待发队列上限，超出丢弃最旧条目，默认 200 */
  maxPending?: number
  /** 队列溢出回调（日志/调试） */
  onOverflow?: (dropped: number) => void
  /** 向单个未销毁订阅者发送一批条目 */
  sendBatch: (subscriber: WebContents, items: TItem[]) => void
}

export interface SubscriberBatchHub<TItem> {
  subscribe: (sender: WebContents, onDestroyed: () => void) => void
  unsubscribe: (sender: WebContents) => boolean
  enqueue: (items: TItem | TItem[]) => void
  flush: () => void
  clearPending: () => void
  forEachSubscriber: (callback: (subscriber: WebContents) => void) => void
  /** 当前总订阅数（含尚在 Map 中但可能已销毁的句柄） */
  size: () => number
  /** 当前未销毁的有效订阅数 */
  aliveCount: () => number
  /** 清理定时器、待发队列并摘除全部 destroyed 监听（幂等） */
  dispose: () => void
}

const DEFAULT_BATCH_INTERVAL_MS = 150
const DEFAULT_MAX_PENDING = 200

/**
 * 主进程 WebContents 订阅与攒批下发中心：
 * 供 B 站弹幕会话与口袋48聊天室弹幕会话共用，统一处理 destroyed 兜底监听的
 * 绑定/摘除、待发队列溢出裁剪与 150ms 定时合批 IPC 下发。
 */
export function createSubscriberBatchHub<TItem>(
  options: SubscriberBatchHubOptions<TItem>,
): SubscriberBatchHub<TItem> {
  const batchIntervalMs = options.batchIntervalMs ?? DEFAULT_BATCH_INTERVAL_MS
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING
  const subscribers = new Map<WebContents, () => void>()
  let pending: TItem[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  function flush(): void {
    flushTimer = null
    if (disposed || pending.length === 0)
      return
    const items = pending.splice(0, pending.length)
    for (const subscriber of subscribers.keys()) {
      if (!subscriber.isDestroyed())
        options.sendBatch(subscriber, items)
    }
  }

  function clearPending(): void {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    pending = []
  }

  function subscribe(sender: WebContents, onDestroyed: () => void): void {
    if (disposed || subscribers.has(sender))
      return
    subscribers.set(sender, onDestroyed)
    // 播放窗关闭走 destroy()，不触发渲染层 unload：必须在主进程随 webContents 兜底退订
    sender.once('destroyed', onDestroyed)
  }

  function unsubscribe(sender: WebContents): boolean {
    const hook = subscribers.get(sender)
    if (!hook)
      return false
    subscribers.delete(sender)
    if (!sender.isDestroyed())
      sender.removeListener('destroyed', hook)
    return true
  }

  function enqueue(input: TItem | TItem[]): void {
    if (disposed)
      return
    if (Array.isArray(input)) {
      if (input.length === 0)
        return
      pending.push(...input)
    }
    else {
      pending.push(input)
    }
    if (pending.length > maxPending) {
      const dropped = pending.length - maxPending
      pending.splice(0, dropped)
      options.onOverflow?.(dropped)
    }
    if (!flushTimer)
      flushTimer = setTimeout(flush, batchIntervalMs)
  }

  function forEachSubscriber(callback: (subscriber: WebContents) => void): void {
    for (const subscriber of subscribers.keys()) {
      if (!subscriber.isDestroyed())
        callback(subscriber)
    }
  }

  function aliveCount(): number {
    let count = 0
    for (const subscriber of subscribers.keys()) {
      if (!subscriber.isDestroyed())
        count += 1
    }
    return count
  }

  function dispose(): void {
    disposed = true
    clearPending()
    for (const [subscriber, hook] of subscribers) {
      if (!subscriber.isDestroyed())
        subscriber.removeListener('destroyed', hook)
    }
    subscribers.clear()
  }

  return {
    subscribe,
    unsubscribe,
    enqueue,
    flush,
    clearPending,
    forEachSubscriber,
    size: () => subscribers.size,
    aliveCount,
    dispose,
  }
}
