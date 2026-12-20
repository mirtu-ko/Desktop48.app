import type { BilibiliRoomInfo } from '../src/common/bilibili-rooms'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { BILIBILI_ROOM_RETRY_DELAYS_MS, useBilibiliRoom } from '../src/renderer/src/composables/use-bilibili-room'
import { trackEvent } from '../src/renderer/src/utils/umami'

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))
vi.mock('@renderer/utils/umami', () => ({ trackEvent: vi.fn() }))

const LIVE_SNH: BilibiliRoomInfo[] = [{ roomId: 63727, title: 'SNH48《测试公演》', liveStatus: 1 }]
const HINT = () => ({ groupId: 10, texts: ['SNH48《测试公演》'] })

const fetchInfos = vi.fn<(force?: boolean) => Promise<BilibiliRoomInfo[]>>()
const trackMock = vi.mocked(trackEvent)

/** 造一个仍在运行的 effectScope，返回它的 stop（onScopeDispose 挂在它上面） */
function setupRoom(options: { enabled?: () => boolean } = {}) {
  const scope = effectScope()
  const room = scope.run(() => useBilibiliRoom({ hint: HINT, enabled: options.enabled ?? (() => true) }))!
  return { ...room, dispose: () => scope.stop() }
}

/** 让已 resolve 的 promise 链跑完（构造函数里是 void resolve()，不给我们 await） */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  fetchInfos.mockReset()
  trackMock.mockReset()
  ;(globalThis as { window?: unknown }).window = { mainAPI: { bilibiliRoomInfos: fetchInfos } }
})

afterEach(() => {
  vi.useRealTimers()
  delete (globalThis as { window?: unknown }).window
})

describe('useBilibiliRoom / 命中即停', () => {
  it('首次就命中：只请求一次、读缓存、不再定时重试', async () => {
    fetchInfos.mockResolvedValue(LIVE_SNH)
    const room = setupRoom()
    await flush()

    expect(room.roomId.value).toBe(63727)
    expect(room.exhausted.value).toBe(false)
    expect(fetchInfos).toHaveBeenCalledTimes(1)
    expect(fetchInfos).toHaveBeenCalledWith(false)
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'ok', attempt: 1 })

    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchInfos).toHaveBeenCalledTimes(1)
    room.dispose()
  })

  it('第一次标题还没改，第二次命中：重试必须 force 绕过缓存', async () => {
    // 第一轮房间还在播上一场（标题带书名号 → 团体兜底也不接），第二轮标题换成当场公演
    fetchInfos
      .mockResolvedValueOnce([{ roomId: 63727, title: 'SNH48《上一场公演》', liveStatus: 1 }])
      .mockResolvedValue(LIVE_SNH)

    const room = setupRoom()
    await flush()
    expect(room.roomId.value).toBeUndefined()
    expect(fetchInfos).toHaveBeenLastCalledWith(false)

    await vi.advanceTimersByTimeAsync(BILIBILI_ROOM_RETRY_DELAYS_MS[1])
    expect(room.roomId.value).toBe(63727)
    expect(fetchInfos).toHaveBeenCalledTimes(2)
    expect(fetchInfos).toHaveBeenLastCalledWith(true)
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'ok', attempt: 2 })

    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchInfos).toHaveBeenCalledTimes(2)
    room.dispose()
  })

  it('接口抖动按「无命中」处理：不抛错，下一轮继续', async () => {
    fetchInfos
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(LIVE_SNH)

    const room = setupRoom()
    await flush()
    expect(room.roomId.value).toBeUndefined()

    await vi.advanceTimersByTimeAsync(BILIBILI_ROOM_RETRY_DELAYS_MS[1])
    expect(room.roomId.value).toBe(63727)
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'ok', attempt: 2 })
    room.dispose()
  })
})

describe('useBilibiliRoom / 退避', () => {
  it('一次都没命中：按节奏重试，用尽后置 exhausted 并上报 none', async () => {
    // 房间在播另一场有名字的公演：标题对不上，团体兜底也被拦下 → 一直判无
    fetchInfos.mockResolvedValue([{ roomId: 63727, title: 'SNH48《别的场次》', liveStatus: 1 }])
    const room = setupRoom()
    await flush()
    expect(room.exhausted.value).toBe(false)

    // 逐段推进：每段只应触发一次请求
    for (let index = 1; index < BILIBILI_ROOM_RETRY_DELAYS_MS.length; index += 1) {
      const before = fetchInfos.mock.calls.length
      await vi.advanceTimersByTimeAsync(BILIBILI_ROOM_RETRY_DELAYS_MS[index] - 1)
      expect(fetchInfos).toHaveBeenCalledTimes(before)
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchInfos).toHaveBeenCalledTimes(before + 1)
    }

    expect(fetchInfos).toHaveBeenCalledTimes(BILIBILI_ROOM_RETRY_DELAYS_MS.length)
    expect(room.roomId.value).toBeUndefined()
    expect(room.exhausted.value).toBe(true)
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'none' })
    expect(trackMock).toHaveBeenCalledTimes(1)

    // 用尽之后彻底停下
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetchInfos).toHaveBeenCalledTimes(BILIBILI_ROOM_RETRY_DELAYS_MS.length)
    room.dispose()
  })

  it('每次重试都 force，首轮不 force', async () => {
    fetchInfos.mockResolvedValue([])
    const room = setupRoom()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetchInfos.mock.calls.map(([force]) => force)).toEqual([false, true, true, true, true])
    room.dispose()
  })

  it('接口一直报错：终态记 error 而不是 none，接口抖动不被算成匹配失败', async () => {
    fetchInfos.mockRejectedValue(new Error('timeout'))
    const room = setupRoom()
    await vi.advanceTimersByTimeAsync(300_000)

    expect(trackMock).toHaveBeenCalledTimes(1)
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'error' })
    room.dispose()
    // 已报过错，卸载不能再补一条
    expect(trackMock).toHaveBeenCalledTimes(1)
  })

  it('中途关窗也算一条 abort：只算命中与跑满会让命中率的分母偏高', async () => {
    fetchInfos.mockResolvedValue([])
    const room = setupRoom()
    await flush()
    await vi.advanceTimersByTimeAsync(BILIBILI_ROOM_RETRY_DELAYS_MS[1])
    expect(trackMock).not.toHaveBeenCalled()

    room.dispose()
    expect(trackMock).toHaveBeenCalledTimes(1)
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'abort', attempt: 2 })
  })

  it('命中后卸载不补 abort：一场只报一条终态', async () => {
    fetchInfos.mockResolvedValue(LIVE_SNH)
    const room = setupRoom()
    await flush()
    room.dispose()

    expect(trackMock).toHaveBeenCalledTimes(1)
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'ok', attempt: 1 })
  })
})

describe('useBilibiliRoom / 生命周期', () => {
  it('enabled 为假时不发请求（个人直播 / 已结束）', async () => {
    const room = setupRoom({ enabled: () => false })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetchInfos).not.toHaveBeenCalled()
    expect(room.exhausted.value).toBe(false)
    expect(room.roomId.value).toBeUndefined()
    room.dispose()
  })

  it('等待重试期间直播结束：不再请求，也不报空态', async () => {
    let enabled = true
    fetchInfos.mockResolvedValue([])
    const room = setupRoom({ enabled: () => enabled })
    await flush()
    expect(fetchInfos).toHaveBeenCalledTimes(1)
    expect(trackMock).not.toHaveBeenCalled()

    enabled = false
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetchInfos).toHaveBeenCalledTimes(1)
    expect(room.exhausted.value).toBe(false)
    // 直播都结束了当然不会再有命中：只算 abort，不能报成 none
    expect(trackMock).toHaveBeenCalledWith('danmaku:room', { result: 'abort', attempt: 1 })
    room.dispose()
  })

  it('组件卸载后清掉待执行的定时器', async () => {
    fetchInfos.mockResolvedValue([])
    const room = setupRoom()
    await flush()
    expect(fetchInfos).toHaveBeenCalledTimes(1)

    room.dispose()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetchInfos).toHaveBeenCalledTimes(1)
  })
})
