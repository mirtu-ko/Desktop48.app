import type { OpenLive } from '../src/renderer/src/services/api-types'
import dayjs from 'dayjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import {
  LIVE_SHOWS_THRESHOLD,
  pickOngoingShows,
  shouldShowOngoingShowsInList,
} from '../src/renderer/src/composables/use-show-actions'
import Constants from '../src/renderer/src/utils/constants'

/**
 * useLiveIdle 空态时钟：每 30 秒推进「已等待 N 分钟」，并同步共享 store 的 lastFetchedAt。
 */

const { lifecycleHooks, storeMock, apisMock, blockedIds, bilibiliAccess, bilibiliApi } = vi.hoisted(() => ({
  lifecycleHooks: {
    mounted: [] as Array<() => void>,
    unmounted: [] as Array<() => void>,
  },
  storeMock: {
    liveItems: null as any,
    lastFetchedAt: null as any,
    refreshLiveStatus: vi.fn(async () => [] as any[]),
    releasePolling: vi.fn(),
  },
  apisMock: {
    openLives: vi.fn(async () => ({ liveList: [] as any[] })),
    playbackList: vi.fn(async () => ({ liveList: [] as any[], next: '0' })),
  },
  blockedIds: new Set<string>(),
  bilibiliAccess: {
    enabled: { value: false },
    refresh: vi.fn(async () => {}),
  },
  bilibiliApi: {
    getBilibiliFollowedLiveRooms: vi.fn(async () => [] as any[]),
  },
}))

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue')>()
  return {
    ...actual,
    onMounted: (fn: () => void) => lifecycleHooks.mounted.push(fn),
    onActivated: () => {},
    onDeactivated: () => {},
    onUnmounted: (fn: () => void) => lifecycleHooks.unmounted.push(fn),
  }
})

vi.mock('@renderer/stores/live-status', () => ({
  LIVE_STATUS_POLL_MS: 120_000,
  useLiveStatusStore: () => ({
    liveItems: storeMock.liveItems,
    lastFetchedAt: storeMock.lastFetchedAt,
    refreshLiveStatus: storeMock.refreshLiveStatus,
    acquireLiveStatusPolling: () => storeMock.releasePolling,
  }),
}))

vi.mock('@renderer/composables/use-pocket-follow', () => ({
  useActiveFollows: () => ({
    followedMembers: ref([]),
    ensureFollowedLoaded: async () => {},
    isFollowed: () => false,
  }),
}))

vi.mock('@renderer/stores/member-flags', () => ({
  useBlockedMembersStore: () => ({
    ensureBlockedLoaded: async () => {},
    isBlocked: (userId?: string | number) => blockedIds.has(String(userId ?? '')),
  }),
}))

vi.mock('@renderer/services/apis', () => ({
  default: {
    openLives: apisMock.openLives,
    playbackList: apisMock.playbackList,
  },
}))

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

vi.mock('@renderer/composables/use-bilibili-access', () => ({
  useBilibiliAccess: () => ({
    bilibiliEnabled: bilibiliAccess.enabled,
    refreshBilibiliAccess: bilibiliAccess.refresh,
  }),
}))

async function setupIdle(initialEmpty = true, wantBilibiliRooms?: () => boolean) {
  const { useLiveIdle } = await import('../src/renderer/src/composables/use-live-idle')
  const isEmpty = ref(initialEmpty)
  const onLiveFound = vi.fn()
  const scope = effectScope()
  const idle = scope.run(() => useLiveIdle({
    isEmpty: () => isEmpty.value,
    onLiveFound,
    wantBilibiliRooms,
  }))!

  for (const fn of lifecycleHooks.mounted.splice(0))
    fn()
  await nextTick()

  return {
    idle,
    isEmpty,
    onLiveFound,
    dispose: () => {
      for (const fn of lifecycleHooks.unmounted.splice(0))
        fn()
      scope.stop()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(new Date(2026, 10, 27, 20, 0, 0))
  lifecycleHooks.mounted = []
  lifecycleHooks.unmounted = []
  storeMock.liveItems = ref([])
  storeMock.lastFetchedAt = ref(0)
  storeMock.refreshLiveStatus.mockClear()
  storeMock.releasePolling.mockClear()
  apisMock.openLives.mockClear()
  apisMock.openLives.mockImplementation(async () => ({ liveList: [] }))
  apisMock.playbackList.mockClear()
  blockedIds.clear()
  bilibiliAccess.enabled.value = false
  bilibiliAccess.refresh.mockClear()
  bilibiliApi.getBilibiliFollowedLiveRooms.mockReset()
  bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([])
  ;(globalThis as { window?: unknown }).window = {
    mainAPI: { getBilibiliFollowedLiveRooms: bilibiliApi.getBilibiliFollowedLiveRooms },
  }
})

afterEach(() => {
  vi.useRealTimers()
  delete (globalThis as { window?: unknown }).window
})

describe('useLiveIdle（空态时钟与上次检查同步）', () => {
  it('空态期间每 30 秒推进 clock，避免无人开播时等待时长冻结', async () => {
    const { idle, dispose } = await setupIdle(true)

    expect(idle.waitedText.value).toBe('刚刚开始等待')

    await vi.advanceTimersByTimeAsync(30_000)
    expect(idle.waitedText.value).toBe('刚刚开始等待')

    await vi.advanceTimersByTimeAsync(30_000)
    expect(idle.waitedText.value).toBe('已等待 1 分钟')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(idle.waitedText.value).toBe('已等待 2 分钟')

    dispose()
  })

  it('共享 store 的 lastFetchedAt 更新时同步刷新「上次检查」时间', async () => {
    const { idle, dispose } = await setupIdle(true)

    expect(idle.lastCheckText.value).toBe('20:00')

    const nextFetched = new Date(2026, 10, 27, 20, 2, 0).getTime()
    vi.setSystemTime(nextFetched)
    storeMock.lastFetchedAt.value = nextFetched
    await nextTick()

    expect(idle.lastCheckText.value).toBe(dayjs(nextFetched).format('HH:mm'))
    expect(idle.waitedText.value).toBe('已等待 2 分钟')

    dispose()
  })

  it('离开空态后暂停 30 秒时钟并释放共享轮询', async () => {
    const { idle, isEmpty, dispose } = await setupIdle(true)

    isEmpty.value = false
    await nextTick()
    expect(storeMock.releasePolling).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(120_000)
    expect(idle.waitedText.value).toBe('刚刚开始等待')

    dispose()
  })

  it('全站仅有被屏蔽成员在播时，不误触发 onLiveFound', async () => {
    blockedIds.add('999')
    const blockedLive = { liveId: 'L-blocked', userInfo: { userId: '999', nickname: '已屏蔽' } }
    storeMock.refreshLiveStatus.mockResolvedValueOnce([blockedLive])

    const { onLiveFound, dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(onLiveFound).not.toHaveBeenCalled()

    // store 推送只有被屏蔽主播 → 不唤醒
    storeMock.liveItems.value = [blockedLive]
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
    expect(onLiveFound).not.toHaveBeenCalled()

    // 出现未屏蔽成员开播 → 立即唤醒
    storeMock.liveItems.value = [blockedLive, { liveId: 'L-ok', userInfo: { userId: '100', nickname: '正常成员' } }]
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
    expect(onLiveFound).toHaveBeenCalledTimes(1)

    dispose()
  })

  it('showsLoaded 在公演排期回包前为 false，完成后置 true 防兜底文案闪现', async () => {
    let releaseShows!: () => void
    apisMock.openLives.mockImplementationOnce(() => new Promise((resolve) => {
      releaseShows = () => resolve({ liveList: [] })
    }))

    const { idle, dispose } = await setupIdle(true)
    expect(idle.showsLoaded.value).toBe(false)

    releaseShows()
    await vi.advanceTimersByTimeAsync(0)
    expect(idle.showsLoaded.value).toBe(true)
    expect(idle.hasShows.value).toBe(false)

    dispose()
  })

  it('refreshShows 在 120 秒新鲜期内复用缓存，过期或 force=true 重新拉取；removeShow 同步摘除', async () => {
    const makeShow = (liveId: string, status: number, stime: string): OpenLive => ({
      liveId,
      title: `公演 ${liveId}`,
      subTitle: '',
      coverPath: '/c.jpg',
      status,
      stime,
      teamList: [],
    })
    apisMock.openLives.mockResolvedValue({
      liveList: [
        makeShow('s-live', Constants.ShowStatus.Live, '2000'),
        makeShow('s-plan', Constants.ShowStatus.Scheduled, '3000'),
      ],
    })

    const { idle, dispose } = await setupIdle(false)
    await idle.refreshShows(false)
    expect(apisMock.openLives).toHaveBeenCalledTimes(1)
    expect(idle.ongoingShows.value.map(s => s.liveId)).toEqual(['s-live'])

    // 新鲜期内不重复打接口
    await vi.advanceTimersByTimeAsync(119_999)
    await idle.refreshShows(false)
    expect(apisMock.openLives).toHaveBeenCalledTimes(1)

    // 过期后重新拉取
    await vi.advanceTimersByTimeAsync(1)
    await idle.refreshShows(false)
    expect(apisMock.openLives).toHaveBeenCalledTimes(2)

    // force=true 绕过缓存立即刷新
    await idle.refreshShows(true)
    expect(apisMock.openLives).toHaveBeenCalledTimes(3)

    // removeShow 即时同步摘除
    idle.removeShow('s-live')
    expect(idle.ongoingShows.value).toEqual([])
    expect(idle.shows.value.map(s => s.liveId)).toEqual(['s-plan'])

    dispose()
  })

  it('refreshShows 乱序回包被请求序号丢弃，不覆盖新结果', async () => {
    let resolveOld!: (val: { liveList: OpenLive[] }) => void
    let resolveNew!: (val: { liveList: OpenLive[] }) => void
    const makeLiveShow = (liveId: string): OpenLive => ({
      liveId,
      title: liveId,
      subTitle: '',
      coverPath: '',
      status: Constants.ShowStatus.Live,
      stime: '1000',
      teamList: [],
    })
    apisMock.openLives
      .mockImplementationOnce(() => new Promise((r) => { resolveOld = r }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNew = r }))

    const { idle, dispose } = await setupIdle(false)
    const first = idle.refreshShows(true)
    const second = idle.refreshShows(true)

    resolveNew({ liveList: [makeLiveShow('new-show')] })
    await second
    expect(idle.ongoingShows.value.map(s => s.liveId)).toEqual(['new-show'])

    resolveOld({ liveList: [makeLiveShow('old-show')] })
    await first
    expect(idle.ongoingShows.value.map(s => s.liveId)).toEqual(['new-show'])

    dispose()
  })
})

describe('useLiveIdle（空态附加 B 站关注直播）', () => {
  const makeRoom = (roomId: number) => ({
    roomId,
    title: `B 站直播 ${roomId}`,
    uname: `主播 ${roomId}`,
    face: '',
    cover: '',
    liveStatus: 1,
    online: roomId * 10,
    areaName: '',
  })

  it('cookie 无效：不请求关注列表，不展示房间', async () => {
    const { idle, dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(bilibiliAccess.refresh).toHaveBeenCalled()
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).not.toHaveBeenCalled()
    expect(idle.hasBilibiliRooms.value).toBe(false)
    expect(idle.previewBilibiliRooms.value).toEqual([])
    expect(idle.bilibiliRoomCount.value).toBe(0)

    dispose()
  })

  it('cookie 有效：拉取关注列表，标题计数用全量、预览最多 5 条', async () => {
    bilibiliAccess.enabled.value = true
    bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([1, 2, 3, 4, 5, 6].map(makeRoom))
    const { idle, dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledWith(false)
    expect(idle.hasBilibiliRooms.value).toBe(true)
    expect(idle.bilibiliRoomCount.value).toBe(6)
    expect(idle.previewBilibiliRooms.value.map(room => room.roomId)).toEqual([1, 2, 3, 4, 5])

    dispose()
  })

  it('非空态不拉取 B 站关注直播', async () => {
    bilibiliAccess.enabled.value = true
    const { idle, dispose } = await setupIdle(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(bilibiliAccess.refresh).not.toHaveBeenCalled()
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).not.toHaveBeenCalled()
    expect(idle.hasBilibiliRooms.value).toBe(false)

    dispose()
  })

  it('离开空态：清空已展示的 B 站房间', async () => {
    bilibiliAccess.enabled.value = true
    bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([makeRoom(1)])
    const { idle, isEmpty, dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(idle.previewBilibiliRooms.value.map(room => room.roomId)).toEqual([1])

    isEmpty.value = false
    await nextTick()
    expect(idle.hasBilibiliRooms.value).toBe(false)

    dispose()
  })

  it('在途回包在离开空态后不写回，重新进入空态再校验并拉取', async () => {
    bilibiliAccess.enabled.value = true
    let resolveRooms!: (rooms: any[]) => void
    bilibiliApi.getBilibiliFollowedLiveRooms.mockImplementationOnce(() => new Promise((resolve) => {
      resolveRooms = resolve
    }))
    const { idle, isEmpty, dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(1)

    isEmpty.value = false
    await nextTick()
    resolveRooms([makeRoom(1)])
    await vi.advanceTimersByTimeAsync(0)
    expect(idle.hasBilibiliRooms.value).toBe(false)

    // 重新进入空态：重新校验 Cookie 后再拉一次
    bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([makeRoom(2)])
    isEmpty.value = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
    expect(bilibiliAccess.refresh).toHaveBeenCalledTimes(2)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(2)
    expect(idle.previewBilibiliRooms.value.map(room => room.roomId)).toEqual([2])

    dispose()
  })

  it('拉取失败静默：清空房间、不抛错', async () => {
    bilibiliAccess.enabled.value = true
    bilibiliApi.getBilibiliFollowedLiveRooms.mockRejectedValueOnce(new Error('network down'))
    const { idle, dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(idle.hasBilibiliRooms.value).toBe(false)
    expect(idle.previewBilibiliRooms.value).toEqual([])

    dispose()
  })

  it('空态停留期间每 120 秒顺带刷新一次（30 秒节拍判断）', async () => {
    bilibiliAccess.enabled.value = true
    bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([makeRoom(1)])
    const { dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(90_000)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(2)

    dispose()
  })

  it('列表态在播较少时按 wantBilibiliRooms 拉取，条件关闭后清空', async () => {
    bilibiliAccess.enabled.value = true
    bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([1, 2, 3, 4, 5, 6].map(makeRoom))
    const want = ref(false)
    const { idle, dispose } = await setupIdle(false, () => want.value)
    await vi.advanceTimersByTimeAsync(0)

    expect(bilibiliAccess.refresh).not.toHaveBeenCalled()
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).not.toHaveBeenCalled()
    expect(idle.hasBilibiliRooms.value).toBe(false)

    want.value = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
    expect(bilibiliAccess.refresh).toHaveBeenCalledTimes(1)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledWith(false)
    expect(idle.hasBilibiliRooms.value).toBe(true)
    expect(idle.bilibiliRoomCount.value).toBe(6)
    expect(idle.previewBilibiliRooms.value.map(room => room.roomId)).toEqual([1, 2, 3, 4, 5])

    want.value = false
    await nextTick()
    expect(idle.hasBilibiliRooms.value).toBe(false)
    expect(idle.bilibiliRoomCount.value).toBe(0)
    expect(idle.previewBilibiliRooms.value).toEqual([])

    dispose()
  })

  it('列表态 cookie 无效时不请求关注列表', async () => {
    const want = ref(true)
    const { idle, dispose } = await setupIdle(false, () => want.value)
    await vi.advanceTimersByTimeAsync(0)

    expect(bilibiliAccess.refresh).toHaveBeenCalled()
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).not.toHaveBeenCalled()
    expect(idle.hasBilibiliRooms.value).toBe(false)

    dispose()
  })

  it('列表态停留期间同样每 120 秒刷新一次', async () => {
    bilibiliAccess.enabled.value = true
    bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([makeRoom(1)])
    const want = ref(true)
    const { dispose } = await setupIdle(false, () => want.value)
    await vi.advanceTimersByTimeAsync(0)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(90_000)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenCalledTimes(2)

    dispose()
  })

  it('refreshBilibiliRooms(true) 走强制刷新参数', async () => {
    bilibiliAccess.enabled.value = true
    bilibiliApi.getBilibiliFollowedLiveRooms.mockResolvedValue([makeRoom(1)])
    const { idle, dispose } = await setupIdle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenLastCalledWith(false)

    await idle.refreshBilibiliRooms(true)
    expect(bilibiliApi.getBilibiliFollowedLiveRooms).toHaveBeenLastCalledWith(true)

    dispose()
  })
})

describe('pickOngoingShows / shouldShowOngoingShowsInList（直播页伴随公演）', () => {
  function makeShow(liveId: string, status: number, stime: string, coverPath = '/cover.jpg'): OpenLive {
    return { liveId, title: `公演 ${liveId}`, subTitle: '', coverPath, status, stime, teamList: [] }
  }

  it('只保留进行中公演，按开演时间升序、归一化封面且默认不截断总数', () => {
    const shows = [
      makeShow('ended', Constants.ShowStatus.Ended, '1000'),
      makeShow('live-late', Constants.ShowStatus.Live, '3000', '/b.jpg'),
      makeShow('scheduled', Constants.ShowStatus.Scheduled, '1500'),
      makeShow('live-early', Constants.ShowStatus.Live, '2000', 'https://example.com/a.jpg'),
    ]
    const result = pickOngoingShows(shows)
    expect(result.map(s => s.liveId)).toEqual(['live-early', 'live-late'])
    expect(result[0].coverPath).toBe('https://example.com/a.jpg')
    expect(result[1].coverPath.endsWith('/b.jpg')).toBe(true)
    expect(result[1].coverPath.startsWith('https://')).toBe(true)
    expect(pickOngoingShows(shows, 1).map(s => s.liveId)).toEqual(['live-early'])
  })

  it('在播数 1~9 且未开启只看关注时展示，其余情况不展示', () => {
    expect(shouldShowOngoingShowsInList(1, false)).toBe(true)
    expect(shouldShowOngoingShowsInList(LIVE_SHOWS_THRESHOLD - 1, false)).toBe(true)
    expect(shouldShowOngoingShowsInList(0, false)).toBe(false)
    expect(shouldShowOngoingShowsInList(LIVE_SHOWS_THRESHOLD, false)).toBe(false)
    expect(shouldShowOngoingShowsInList(LIVE_SHOWS_THRESHOLD + 1, false)).toBe(false)
    expect(shouldShowOngoingShowsInList(3, true)).toBe(false)
  })
})
