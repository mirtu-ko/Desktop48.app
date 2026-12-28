import type { PocketGiftEffect } from '../src/renderer/src/utils/pocket-chat-message'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useGiftEffectQueue } from '../src/renderer/src/composables/use-gift-effect-queue'

function effect(name: string, playTime = 2): PocketGiftEffect {
  return { giftName: name, num: 1, icon: '', zipPath: `/x/${name}.zip`, playTime, acceptName: '' }
}

function asset(playTime: number) {
  return { pag: new Uint8Array([1, 2, 3]), playTime, giftName: 'gift' }
}

async function flush() {
  for (let i = 0; i < 8; i++)
    await Promise.resolve()
}

describe('useGiftEffectQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('串行播放：按 asset.playTime 计时，到点停当前并播下一条；状态回调成对切换', async () => {
    const started: string[] = []
    const stops: Array<ReturnType<typeof vi.fn>> = []
    const playing: boolean[] = []
    const queue = useGiftEffectQueue({
      requestAsset: async () => asset(2),
      startPlayback: async (item) => {
        started.push(item.giftName)
        const stop = vi.fn()
        stops.push(stop)
        return { stop }
      },
      onPlayingChange: value => playing.push(value),
    })
    queue.enqueue(effect('心锁'))
    queue.enqueue(effect('皇冠'))
    await flush()
    expect(started).toEqual(['心锁'])
    expect(playing).toEqual([true])

    vi.advanceTimersByTime(1999)
    await flush()
    expect(stops[0]).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await flush()
    expect(stops[0]).toHaveBeenCalledTimes(1)
    expect(started).toEqual(['心锁', '皇冠'])

    vi.advanceTimersByTime(2000)
    await flush()
    expect(stops[1]).toHaveBeenCalledTimes(1)
    expect(playing).toEqual([true, false, true, false])
  })

  it('playTime 下限 1 秒：asset.playTime=0 仍至少播放 1 秒', async () => {
    const stop = vi.fn()
    const queue = useGiftEffectQueue({
      requestAsset: async () => asset(0),
      startPlayback: async () => ({ stop }),
    })
    queue.enqueue(effect('短'))
    await flush()
    vi.advanceTimersByTime(999)
    await flush()
    expect(stop).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await flush()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('取包返回 null / reject、启动播放失败均跳过该条，不影响后续；debug 记录异常', async () => {
    const started: string[] = []
    const debug = vi.fn()
    let calls = 0
    const queue = useGiftEffectQueue({
      requestAsset: async () => {
        calls++
        if (calls === 1)
          return null
        if (calls === 2)
          throw new Error('boom')
        return asset(1)
      },
      startPlayback: async (item) => {
        if (item.giftName === '坏图')
          throw new Error('pag init failed')
        started.push(item.giftName)
        return { stop: vi.fn() }
      },
      debug,
    })
    queue.enqueue(effect('无包'))
    queue.enqueue(effect('取包异常'))
    queue.enqueue(effect('坏图'))
    queue.enqueue(effect('正常'))
    await flush()
    expect(started).toEqual(['正常'])
    expect(debug).toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    await flush()
  })

  it('队列上限 maxQueue：满时丢最旧、保住最新（在播的不计入队列）', async () => {
    const started: string[] = []
    const queue = useGiftEffectQueue({
      maxQueue: 2,
      requestAsset: async () => asset(1),
      startPlayback: async (item) => {
        started.push(item.giftName)
        return { stop: vi.fn() }
      },
    })
    queue.enqueue(effect('first'))
    await flush()
    queue.enqueue(effect('A'))
    queue.enqueue(effect('B'))
    queue.enqueue(effect('C'))
    expect(started).toEqual(['first'])

    vi.advanceTimersByTime(1000)
    await flush()
    expect(started).toEqual(['first', 'B'])
    vi.advanceTimersByTime(1000)
    await flush()
    expect(started).toEqual(['first', 'B', 'C'])
    vi.advanceTimersByTime(1000)
    await flush()
  })

  it('clear 立即收尾当前并丢弃待播；dispose 后入队无效', async () => {
    const stops: Array<ReturnType<typeof vi.fn>> = []
    const started: string[] = []
    const playing: boolean[] = []
    const queue = useGiftEffectQueue({
      requestAsset: async () => asset(5),
      startPlayback: async (item) => {
        started.push(item.giftName)
        const stop = vi.fn()
        stops.push(stop)
        return { stop }
      },
      onPlayingChange: value => playing.push(value),
    })
    queue.enqueue(effect('A'))
    queue.enqueue(effect('B'))
    await flush()
    expect(started).toEqual(['A'])

    queue.clear()
    await flush()
    expect(stops[0]).toHaveBeenCalledTimes(1)
    expect(playing).toEqual([true, false])
    expect(started).toEqual(['A'])

    queue.enqueue(effect('C'))
    await flush()
    expect(started).toEqual(['A', 'C'])

    queue.dispose()
    await flush()
    expect(stops[1]).toHaveBeenCalledTimes(1)
    queue.enqueue(effect('D'))
    await flush()
    expect(started).toEqual(['A', 'C'])
  })

  it('缺少 zipPath 的礼物不入队（只触发了「礼物」没有特效包）', async () => {
    const requestAsset = vi.fn(async () => asset(1))
    const queue = useGiftEffectQueue({ requestAsset, startPlayback: async () => ({ stop: vi.fn() }) })
    queue.enqueue({ giftName: '荧光棒', num: 1, icon: '', zipPath: '', playTime: 1, acceptName: '' })
    await flush()
    expect(requestAsset).not.toHaveBeenCalled()
  })

  it('clear 在异步取包期间调用：取包返回后不再启动播放', async () => {
    let resolveAsset!: (value: ReturnType<typeof asset> | null) => void
    const startPlayback = vi.fn(async () => ({ stop: vi.fn() }))
    const playing: boolean[] = []
    const queue = useGiftEffectQueue({
      requestAsset: () => new Promise((resolve) => {
        resolveAsset = resolve
      }),
      startPlayback,
      onPlayingChange: value => playing.push(value),
    })
    queue.enqueue(effect('旧房礼物'))
    await flush()
    queue.clear()
    resolveAsset(asset(5))
    await flush()
    expect(startPlayback).not.toHaveBeenCalled()
    expect(playing).toEqual([])
  })

  it('clear 在异步启动播放期间调用：返回句柄后立即 stop 且不切 playing', async () => {
    let resolveStart!: (value: { stop: () => void } | null) => void
    const stop = vi.fn()
    const playing: boolean[] = []
    const queue = useGiftEffectQueue({
      requestAsset: async () => asset(5),
      startPlayback: () => new Promise((resolve) => {
        resolveStart = resolve
      }),
      onPlayingChange: value => playing.push(value),
    })
    queue.enqueue(effect('加载中礼物'))
    await flush()
    queue.clear()
    resolveStart({ stop })
    await flush()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(playing).toEqual([])
  })
})
