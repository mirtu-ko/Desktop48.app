import type { LiveSource } from '@common/float-window'
import type { LiveDetailView } from '@renderer/services/live-detail'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useLiveRecovery } from '../src/renderer/src/composables/live/use-live-recovery'

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))
vi.mock('@renderer/utils/umami', () => ({ trackEvent: vi.fn() }))
vi.mock('element-plus', () => ({
  ElMessage: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}))

const scopes: ReturnType<typeof effectScope>[] = []
const riskError = new Error('B 站接口触发风控，约 60 秒后重试')

function detailOf(overrides: Partial<LiveDetailView> = {}): LiveDetailView {
  return {
    liveId: 'live-1',
    playStreamPath: '',
    coverUrl: '',
    realName: '测试主播',
    userAvatar: '',
    carouselImages: [],
    carouselTime: 5000,
    barrageUrl: '',
    review: false,
    ...overrides,
  }
}

function setup(options: {
  source?: LiveSource
  bilibiliRoomId?: number
  activeRtmpUrl?: string
  probeBilibiliRoom?: (roomId: number, liveId: string, qn?: number) => Promise<{ ok: true, session: { liveId: string } } | { ok: false, error: { code: string } }>
} = {}) {
  const scope = effectScope()
  scopes.push(scope)
  const mediaLoading = ref(true)
  const liveEnded = ref(false)
  const isDisposed = ref(false)
  const isOnline = ref(true)
  const realName = ref('测试主播')
  const chatroomId = ref('')
  const activeRtmpUrl = ref(options.activeRtmpUrl ?? '')
  const preferredBilibiliQn = ref<number | null>(null)
  const activeStreamSource = ref<'pocket' | 'bilibili'>(options.source === 'bilibili' ? 'bilibili' : 'pocket')
  const localPlaybackUrl = ref('')
  const fetchLiveDetail = vi.fn(async () => detailOf())
  const resolveStream = vi.fn(async () => {})
  const onEnded = vi.fn(() => {
    liveEnded.value = true
  })
  const onUnavailable = vi.fn(() => {
    isDisposed.value = true
  })
  const stopBilibiliProbeSession = vi.fn()
  const probeBilibiliRoom = options.probeBilibiliRoom ?? vi.fn(async () => ({ ok: true as const, session: { liveId: 'live-1' } }))
  const player = {
    setupPlayer: vi.fn(() => true),
    destroyPlayer: vi.fn(),
    resetMediaElement: vi.fn(),
  }
  let recovery!: ReturnType<typeof useLiveRecovery>
  const session = {
    fetchLiveDetail,
    applyLiveDetail: vi.fn(),
    refreshLiveRoom: vi.fn(async () => {}),
    stopStreamNow: vi.fn(),
    restartLiveStream: vi.fn(async () => {
      recovery.rebuildMedia()
      await resolveStream()
      localPlaybackUrl.value += '/next'
      recovery.mountPlayer(localPlaybackUrl.value)
      return true
    }),
  }

  recovery = scope.run(() => useLiveRecovery({
    liveId: () => 'live-1',
    source: () => options.source ?? 'bilibili',
    bilibiliRoomId: () => options.bilibiliRoomId,
    realName,
    chatroomId,
    activeRtmpUrl,
    preferredBilibiliQn,
    activeStreamSource,
    mediaLoading,
    liveEnded,
    isDisposed,
    isOnline,
    session,
    player,
    refreshLiveStatus: vi.fn(async () => []),
    probeBilibiliRoom,
    stopBilibiliProbeSession,
    onEnded,
    onUnavailable,
    releaseSleepBlocker: vi.fn(),
  }))!

  return {
    ...recovery,
    scope,
    mediaLoading,
    liveEnded,
    isDisposed,
    isOnline,
    fetchLiveDetail,
    resolveStream,
    session,
    player,
    onEnded,
    onUnavailable,
    probeBilibiliRoom,
    stopBilibiliProbeSession,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useLiveRecovery 起播看门狗与风控恢复', () => {
  it('旧起播计时器不会中断冷却，冷却完成后恢复并为新播放器重新计时', async () => {
    const state = setup()
    state.resolveStream.mockRejectedValueOnce(riskError)
    state.armStallWatchdog()
    state.retry.schedule()
    await vi.advanceTimersByTimeAsync(2000)
    expect(state.riskRetrySeconds.value).toBe(60)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.riskRetrySeconds.value).toBe(45)
    expect(state.loadFailureKind.value).toBeNull()
    expect(state.resolveStream).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(45_000)
    expect(state.riskRetrySeconds.value).toBeNull()
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    expect(state.player.setupPlayer).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.resolveStream).toHaveBeenCalledTimes(3)
  })

  it('进入冷却会暂停旧看门狗，等待期间重复武装也不会触发恢复', async () => {
    const state = setup()
    state.armStallWatchdog()
    state.retry.schedule(riskError)
    await nextTick()
    state.armStallWatchdog()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(state.resolveStream).not.toHaveBeenCalled()
    expect(state.loadFailureKind.value).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
  })

  it('起播看门狗主动恢复遇到风控时进入冷却重试', async () => {
    const state = setup()
    state.resolveStream.mockRejectedValueOnce(riskError)
    state.armStallWatchdog()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.riskRetrySeconds.value).toBe(60)
    expect(state.loadFailureKind.value).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    expect(state.player.setupPlayer).toHaveBeenCalledTimes(1)
  })

  it('手动重试遇到风控时等待冷却，挂载新播放器后只有一个起播计时器', async () => {
    const state = setup()
    state.resolveStream.mockRejectedValueOnce(riskError)
    await state.retryAfterStall()
    await nextTick()
    expect(state.riskRetrySeconds.value).toBe(60)
    expect(state.loadFailureKind.value).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('详情请求尚未完成时旧起播计时器已停止', async () => {
    const state = setup()
    let finishDetail!: (detail: LiveDetailView) => void
    state.fetchLiveDetail.mockImplementationOnce(() => new Promise((resolve) => {
      finishDetail = resolve
    }))
    state.armStallWatchdog()
    const recovering = state.recoverStream()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.fetchLiveDetail).toHaveBeenCalledTimes(1)
    expect(state.loadFailureKind.value).toBeNull()
    finishDetail(detailOf())
    await recovering
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
  })

  it('普通静默起播卡顿仍只自动恢复一次，再次超时进入失败卡', async () => {
    const state = setup()
    state.armStallWatchdog()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
    expect(state.loadFailureKind.value).toBe('stream')
  })

  it('播放器销毁时撤销起播看门狗，组件作用域结束时清理倒计时', async () => {
    const state = setup()
    state.armStallWatchdog()
    state.rebuildMedia()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.fetchLiveDetail).not.toHaveBeenCalled()
    state.retry.schedule(riskError)
    await nextTick()
    expect(vi.getTimerCount()).toBe(2)
    state.stopStallTimer()
    state.retry.clearTimer()
    state.scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('handleLiveRestream 地址未变时跳过重建', async () => {
    const state = setup({ source: 'user', activeRtmpUrl: 'rtmp://example.com/live/1' })
    state.fetchLiveDetail.mockResolvedValueOnce(detailOf({ playStreamPath: 'rtmp://example.com/live/1' }))
    await state.handleLiveRestream()
    expect(state.session.restartLiveStream).not.toHaveBeenCalled()
    expect(state.mediaLoading.value).toBe(false)
  })

  it('b 站源重试耗尽探测到 not_live 时判定下播', async () => {
    const state = setup({
      source: 'bilibili',
      bilibiliRoomId: 63727,
      probeBilibiliRoom: vi.fn(async () => ({ ok: false as const, error: { code: 'not_live' } })),
    })
    // 耗尽重试预算
    state.retry.retryCount.value = 3
    state.retry.schedule()
    await Promise.resolve()
    await Promise.resolve()
    expect(state.probeBilibiliRoom).toHaveBeenCalledWith(63727, 'live-1', undefined)
    expect(state.onEnded).toHaveBeenCalledWith('list')
  })

  it('b 站源重试耗尽探测到仍在开播时回收临时会话并进失败卡', async () => {
    const state = setup({
      source: 'bilibili',
      bilibiliRoomId: 63727,
      probeBilibiliRoom: vi.fn(async () => ({ ok: true as const, session: { liveId: 'probe-1' } })),
    })
    state.retry.retryCount.value = 3
    state.retry.schedule()
    await Promise.resolve()
    await Promise.resolve()
    expect(state.stopBilibiliProbeSession).toHaveBeenCalledWith('probe-1')
    expect(state.loadFailureKind.value).toBe('stream')
  })
})
