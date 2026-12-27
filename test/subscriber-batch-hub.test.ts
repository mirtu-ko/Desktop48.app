import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSubscriberBatchHub } from '../src/main/ipc/subscriber-batch-hub'

type FakeSender = WebContents & {
  listenerCount: () => number
  markDestroyed: () => void
}

function fakeSender(): FakeSender {
  let destroyed = false
  const listeners = new Set<() => void>()
  const sender = {
    isDestroyed: () => destroyed,
    once: (event: string, listener: () => void) => {
      if (event === 'destroyed')
        listeners.add(listener)
    },
    removeListener: (event: string, listener: () => void) => {
      if (event === 'destroyed')
        listeners.delete(listener)
    },
    listenerCount: () => listeners.size,
    markDestroyed: () => {
      destroyed = true
      for (const listener of [...listeners])
        listener()
      listeners.clear()
    },
  }
  return sender as unknown as FakeSender
}

afterEach(() => {
  vi.useRealTimers()
})

describe('subscriber-batch-hub', () => {
  it('订阅与退订同步绑定/摘除 destroyed 监听，销毁自动触发回调', () => {
    const sendBatch = vi.fn()
    const hub = createSubscriberBatchHub<number>({ sendBatch })
    const sender = fakeSender()
    const onDestroyed = vi.fn(() => hub.unsubscribe(sender))

    hub.subscribe(sender, onDestroyed)
    hub.subscribe(sender, onDestroyed)
    expect(hub.size()).toBe(1)
    expect(sender.listenerCount()).toBe(1)

    expect(hub.unsubscribe(sender)).toBe(true)
    expect(hub.unsubscribe(sender)).toBe(false)
    expect(hub.size()).toBe(0)
    expect(sender.listenerCount()).toBe(0)

    hub.subscribe(sender, onDestroyed)
    sender.markDestroyed()
    expect(onDestroyed).toHaveBeenCalledTimes(1)
    expect(hub.size()).toBe(0)
  })

  it('按 batchIntervalMs 合批下发给全部未销毁订阅者', () => {
    vi.useFakeTimers()
    const sendBatch = vi.fn()
    const hub = createSubscriberBatchHub<string>({ batchIntervalMs: 150, sendBatch })
    const winA = fakeSender()
    const winB = fakeSender()
    hub.subscribe(winA, () => hub.unsubscribe(winA))
    hub.subscribe(winB, () => hub.unsubscribe(winB))

    hub.enqueue('a')
    hub.enqueue(['b', 'c'])
    expect(sendBatch).not.toHaveBeenCalled()

    vi.advanceTimersByTime(149)
    expect(sendBatch).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(sendBatch).toHaveBeenCalledTimes(2)
    expect(sendBatch).toHaveBeenCalledWith(winA, ['a', 'b', 'c'])
    expect(sendBatch).toHaveBeenCalledWith(winB, ['a', 'b', 'c'])
  })

  it('队列超出上限时丢弃最旧条目并回调 onOverflow', () => {
    vi.useFakeTimers()
    const sendBatch = vi.fn()
    const onOverflow = vi.fn()
    const hub = createSubscriberBatchHub<number>({
      batchIntervalMs: 100,
      maxPending: 3,
      onOverflow,
      sendBatch,
    })
    const win = fakeSender()
    hub.subscribe(win, () => hub.unsubscribe(win))

    hub.enqueue([1, 2, 3, 4, 5])
    expect(onOverflow).toHaveBeenCalledWith(2)

    vi.advanceTimersByTime(100)
    expect(sendBatch).toHaveBeenCalledWith(win, [3, 4, 5])
  })

  it('dispose 幂等清理定时器、待发队列与监听器', () => {
    vi.useFakeTimers()
    const sendBatch = vi.fn()
    const hub = createSubscriberBatchHub<string>({ batchIntervalMs: 100, sendBatch })
    const win = fakeSender()
    hub.subscribe(win, () => hub.unsubscribe(win))

    hub.enqueue('pending')
    hub.dispose()
    hub.dispose()
    expect(hub.size()).toBe(0)
    expect(hub.aliveCount()).toBe(0)
    expect(win.listenerCount()).toBe(0)

    vi.advanceTimersByTime(200)
    expect(sendBatch).not.toHaveBeenCalled()
  })
})
