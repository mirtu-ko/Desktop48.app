import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { apisMock } = vi.hoisted(() => ({
  apisMock: {
    lives: vi.fn(async (_next: string, _options?: unknown) => ({ next: '0', liveList: [] as any[] })),
  },
}))

vi.mock('@renderer/services/apis', () => ({
  default: {
    lives: (next: string, options?: unknown) => apisMock.lives(next, options),
  },
}))

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

function live(liveId: string, userId: number) {
  return {
    liveId,
    userInfo: { userId, nickname: `成员${userId}` },
  }
}

function broadcast(liveId: string, userId: number) {
  return { ...live(liveId, userId), ctime: String(Date.now()) }
}

function holdNextRequest() {
  let finish!: (items: ReturnType<typeof broadcast>[]) => void
  apisMock.lives.mockImplementationOnce(() => new Promise((resolve) => {
    finish = liveList => resolve({ next: '0', liveList })
  }))
  return (...items: ReturnType<typeof broadcast>[]) => finish(items)
}

async function setupAlerts() {
  const { effectScope, ref } = await import('vue')
  const scope = effectScope()
  const account = ref('account')
  const roomAlerts = ref({ 1: { live: true }, 2: { live: true }, 3: { live: true } })
  const openLive = vi.fn()
  const confirm = vi.fn(async (_account: string, _live: { liveId: string }) => {})
  const hint = vi.fn()
  const open = vi.fn()
  vi.stubGlobal('window', { mainAPI: { pocketConfirmLive: confirm, pocketLiveHint: hint, openAlertLive: open } })
  vi.doMock('@renderer/stores/float-players', () => ({ useFloatPlayersStore: () => ({ openLive }) }))
  vi.doMock('@renderer/stores/pocket-auth', () => ({
    pocketAuthState: account,
    pocketAccountKey: (value: string) => value,
    ensurePocketAuthState: vi.fn(),
  }))
  vi.doMock('@renderer/stores/pocket-unread', () => ({ usePocketUnreadStore: () => ({ roomAlerts }) }))
  const { installRoomAlerts } = await import('@renderer/stores/room-alerts')
  scope.run(installRoomAlerts)
  return {
    account,
    roomAlerts,
    confirm,
    open: open.mock.calls[0][0],
    openLive,
    hint: (userId: number, liveId: string) => hint.mock.calls[0][0](account.value, userId, liveId),
    confirmed: () => confirm.mock.calls.map(([, item]) => item.liveId),
    stop: () => scope.stop(),
  }
}

describe('live-status 共享 store', () => {
  let store: typeof import('@renderer/stores/live-status')
  let alerts: Awaited<ReturnType<typeof setupAlerts>> | undefined

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    apisMock.lives.mockReset()
    apisMock.lives.mockImplementation(async () => ({ next: '0', liveList: [] as any[] }))
    store = await import('@renderer/stores/live-status')
  })

  afterEach(() => {
    alerts?.stop()
    alerts = undefined
    vi.unstubAllGlobals()
    vi.doUnmock('@renderer/stores/float-players')
    vi.doUnmock('@renderer/stores/pocket-auth')
    vi.doUnmock('@renderer/stores/pocket-unread')
    vi.useRealTimers()
  })

  it('开播确认传递最新直播标题，点击后沿用直播原题', async () => {
    alerts = await setupAlerts()
    const startTime = Date.now()
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [{ ...broadcast('123', 1), title: '  晚上聊聊天  ' }] })
    await store.useLiveStatusStore().refreshLiveStatus(true)
    const expected = { userId: 1, liveId: '123', liveType: 1, startTime, title: '晚上聊聊天', nickname: '成员1' }
    expect(alerts.confirm).toHaveBeenCalledExactlyOnceWith('account', expected)
    await alerts.open(expected, '成员甲')
    expect(alerts.openLive).toHaveBeenCalledExactlyOnceWith({ ...expected, nickname: '成员甲' })
  })

  it('切换到未订阅的账号后点击已发出的通知，仍可打开原场次', async () => {
    alerts = await setupAlerts()
    alerts.account.value = 'other'
    alerts.roomAlerts.value[1].live = false
    const original = { userId: 1, liveId: '101', liveType: 1, startTime: Date.now() - 3600_000, title: '上一场' }
    await alerts.open(original, '成员甲')
    expect(alerts.openLive).toHaveBeenCalledExactlyOnceWith({ ...original, nickname: '成员甲' })
    expect(alerts.roomAlerts.value[1].live).toBe(false)
    expect(alerts.confirm).not.toHaveBeenCalled()
  })

  it('点击后查询期间切换账号，仍打开对应场次', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    const opening = alerts.open({ userId: 1, liveId: '101', liveType: 1, startTime: Date.now() }, '成员甲')
    alerts.account.value = 'other'
    finish(broadcast('101', 1))
    await opening
    expect(alerts.openLive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ liveId: '101', userId: 1 }))
  })

  it('查询期间主窗口卸载，迟到的结果不再打开播放器', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    const opening = alerts.open({ userId: 1, liveId: '101', liveType: 1, startTime: Date.now() }, '成员甲')
    alerts.stop()
    finish(broadcast('101', 1))
    await opening
    expect(alerts.openLive).not.toHaveBeenCalled()
  })

  it('重启后用完整场次 ID 找回仍在播的电台标题，不采用其他成员的数据', async () => {
    alerts = await setupAlerts()
    const original = { userId: 1, liveId: '1999000111222333444', liveType: 2, startTime: Date.now() }
    apisMock.lives.mockResolvedValueOnce({ next: '0', liveList: [
      { ...broadcast('1999000111222333445', 2), title: '其他成员' },
      { ...broadcast(original.liveId, 1), title: '  晚间电台  ', liveType: 2 },
    ] })
    await alerts.open(original, '成员甲')
    expect(alerts.openLive).toHaveBeenCalledExactlyOnceWith({ ...original, nickname: '成员甲', title: '晚间电台' })
  })

  it('点击历史通知时绕过旧缓存，打开同一成员最新的在播场次，不额外发通知', async () => {
    alerts = await setupAlerts()
    const original = { userId: 1, liveId: '101', liveType: 1, startTime: Date.now(), title: '第一场' }
    apisMock.lives.mockResolvedValueOnce({ next: '0', liveList: [broadcast('101', 1)] })
    const api = store.useLiveStatusStore()
    await api.refreshLiveStatus(true)
    await vi.advanceTimersByTimeAsync(30_000)
    const newer = { ...broadcast('202', 1), liveType: 2, title: '  第二场电台  ' }
    await vi.advanceTimersByTimeAsync(1000)
    api.removeLive('404')
    apisMock.lives
      .mockResolvedValueOnce({ next: 'page2', liveList: [
        { ...broadcast('303', 1), liveMode: 1 },
        broadcast('404', 1),
        broadcast('505', 2),
      ] })
      .mockResolvedValueOnce({ next: '0', liveList: [newer, { ...broadcast('201', 1), ctime: String(original.startTime + 1000) }] })
    await alerts.open(original, '成员甲')
    expect(alerts.openLive).toHaveBeenCalledExactlyOnceWith({
      userId: 1,
      liveId: '202',
      liveType: 2,
      startTime: Number(newer.ctime),
      title: '第二场电台',
      nickname: '成员甲',
    })
    expect(alerts.confirmed()).toEqual(['101'])
  })

  it.each(['无新场次', '请求失败', '超时'])('历史通知查询%s时只打开原场次，迟到的结果不再开窗', async (reason) => {
    alerts = await setupAlerts()
    const original = { userId: 1, liveId: '101', liveType: 1, startTime: Date.now(), title: '第一场' }
    let finish: ReturnType<typeof holdNextRequest> | undefined
    if (reason === '超时')
      finish = holdNextRequest()
    else if (reason === '请求失败')
      apisMock.lives.mockRejectedValueOnce(new Error('offline'))
    else
      apisMock.lives.mockResolvedValueOnce({ next: '0', liveList: [{ ...broadcast('99', 1), ctime: String(Date.now() - 1000) }] })
    const opening = alerts.open(original, '成员甲')
    await vi.advanceTimersByTimeAsync(2000)
    await opening
    finish?.(broadcast('202', 1))
    await vi.advanceTimersByTimeAsync(1)
    expect(alerts.openLive).toHaveBeenCalledExactlyOnceWith({ ...original, nickname: '成员甲' })
  })

  it.each(['切号再切回', '关闭开播提醒'])('点击通知复用正在刷新的列表，查询期间%s不影响打开新场次', async (action) => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    const refresh = store.useLiveStatusStore().refreshLiveStatus(true)
    const opening = alerts.open({ userId: 1, liveId: '101', startTime: Date.now() - 1000, liveType: 1 }, '成员甲')
    if (action === '切号再切回') {
      alerts.account.value = 'other'
      alerts.account.value = 'account'
    }
    else {
      alerts.roomAlerts.value[1].live = false
    }
    finish(broadcast('202', 1))
    await Promise.all([refresh, opening])
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    expect(alerts.openLive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ liveId: '202', userId: 1 }))
    expect(alerts.confirm).not.toHaveBeenCalled()
  })

  it('不轮询时，间隔 20 秒的开播线索等到下个名额合并确认，不重复通知', async () => {
    alerts = await setupAlerts()
    const first = broadcast('101', 1)
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [first] })
    alerts.hint(1, '101')
    await vi.advanceTimersByTimeAsync(20_000)
    const second = broadcast('202', 2)
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(20_000)
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [first, second, broadcast('303', 3)] })
    alerts.hint(2, '202')
    alerts.hint(3, '303')
    await vi.advanceTimersByTimeAsync(22_999)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    expect(alerts.confirmed()).toEqual(['101'])
    await vi.advanceTimersByTimeAsync(7_001)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
    expect(alerts.confirmed()).toEqual(['101', '202', '303'])
    expect(store.useLiveStatusStore().loaded.value).toBe(false)
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('页面刷新先于开播卡片，只补查在途快照没有确认的场次', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    const page = store.useLiveStatusStore().refreshLiveStatus(true)
    const first = broadcast('101', 1)
    await vi.advanceTimersByTimeAsync(1000)
    alerts.hint(1, '101')
    alerts.hint(2, '202')
    const second = broadcast('202', 2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [second] })
    finish(first)
    await page
    await vi.advanceTimersByTimeAsync(10_000)
    expect(alerts.confirmed()).toEqual(['101', '202'])
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
    expect(store.useLiveStatusStore().liveItems.value).toEqual([first])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('后台首页在途又收到卡片，复用已命中的场次，遗漏的场次等到限流解除', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    const first = broadcast('101', 1)
    alerts.hint(1, '101')
    await vi.advanceTimersByTimeAsync(10_000)
    const second = broadcast('202', 2)
    alerts.hint(2, '202')
    alerts.hint(3, '303')
    await vi.advanceTimersByTimeAsync(10_000)
    finish(first, second)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(alerts.confirmed()).toEqual(['101', '202'])
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [broadcast('303', 3)] })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(alerts.confirmed()).toEqual(['101', '202', '303'])
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('等待限流解除时页面已经确认，取消延迟请求，重复卡片和刷新均不重复上报', async () => {
    alerts = await setupAlerts()
    await store.confirmLiveHints(new Map([['101', 1]]))
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(10_000)
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [broadcast('202', 2)] })
    const api = store.useLiveStatusStore()
    await api.refreshLiveStatus(true)
    await api.refreshLiveStatus(true)
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(alerts.confirmed()).toEqual(['202'])
    expect(apisMock.lives).toHaveBeenCalledTimes(3)
  })

  it('待查期间取消订阅或切换账号，即使立刻恢复也不会重放旧线索', async () => {
    alerts = await setupAlerts()
    await store.confirmLiveHints(new Map([['101', 1]]))
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(10_000)
    alerts.roomAlerts.value[2].live = false
    alerts.roomAlerts.value[2].live = true
    await vi.advanceTimersByTimeAsync(50_000)
    alerts.hint(3, '303')
    alerts.account.value = 'other'
    alerts.account.value = 'account'
    await vi.advanceTimersByTimeAsync(120_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    expect(alerts.confirm).not.toHaveBeenCalled()
  })

  it('在途时切号或取消订阅会作废原线索，旧回包不通知', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    alerts.hint(1, '101')
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(10_000)
    alerts.roomAlerts.value[2].live = false
    alerts.roomAlerts.value[2].live = true
    finish(broadcast('101', 1), broadcast('202', 2))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(alerts.confirmed()).toEqual(['101'])
    const finishSecond = holdNextRequest()
    alerts.hint(3, '303')
    await vi.advanceTimersByTimeAsync(10_000)
    alerts.account.value = 'other'
    alerts.account.value = 'account'
    finishSecond(broadcast('303', 3))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(alerts.confirmed()).toEqual(['101'])
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('切换账号后不把旧账号的在途列表当成新账号的开播，下一次刷新照常确认', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    const api = store.useLiveStatusStore()
    const page = api.refreshLiveStatus(true)
    alerts.hint(1, '101')
    await vi.advanceTimersByTimeAsync(10_000)
    alerts.account.value = 'other'
    finish(broadcast('101', 1))
    await page
    expect(alerts.confirm).not.toHaveBeenCalled()
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [broadcast('202', 2)] })
    await api.refreshLiveStatus(true)
    expect(alerts.confirm).toHaveBeenCalledExactlyOnceWith('other', expect.objectContaining({ liveId: '202' }))
  })

  it('切号后新账号刷新列表不能复用旧账号在途的后台首页', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    alerts.hint(1, '101')
    await vi.advanceTimersByTimeAsync(10_000)
    alerts.account.value = 'other'
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [broadcast('303', 3)] })
    const page = store.useLiveStatusStore().refreshLiveStatus(true)
    finish(broadcast('202', 2))
    await page
    expect(alerts.confirmed()).toEqual(['303'])
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('切号后新线索不接收旧首页，保留限额，旧请求落定不清除新账号的在途首页', async () => {
    alerts = await setupAlerts()
    const finishOld = holdNextRequest()
    alerts.hint(1, '101')
    await vi.advanceTimersByTimeAsync(10_000)
    alerts.account.value = 'other'
    const finishNew = holdNextRequest()
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(50_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
    finishOld(broadcast('202', 2))
    await vi.advanceTimersByTimeAsync(1)
    expect(alerts.confirm).not.toHaveBeenCalled()
    const page = store.useLiveStatusStore().refreshLiveStatus(true)
    finishNew(broadcast('202', 2))
    await page
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
    expect(alerts.confirm).toHaveBeenCalledExactlyOnceWith('other', expect.objectContaining({ liveId: '202' }))
  })

  it.each(['在途', '缓存'])('切号后新线索不会用旧账号的%s列表确认，展示仍可复用', async (source) => {
    alerts = await setupAlerts()
    alerts.roomAlerts.value[2].live = false
    const finish = holdNextRequest()
    const api = store.useLiveStatusStore()
    const page = api.refreshLiveStatus(true)
    const item = broadcast('202', 2)
    if (source === '缓存') {
      finish(item)
      await page
    }
    alerts.account.value = 'other'
    alerts.roomAlerts.value[2].live = true
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(10_000)
    if (source === '在途')
      finish(item)
    await page
    await vi.advanceTimersByTimeAsync(10_000)
    expect(alerts.confirm).not.toHaveBeenCalled()
    expect(await api.ensureLiveStatusFresh()).toEqual([item])
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('超过两分钟的线索和开播时间都不通知，已发起的后台查询未命中不再重试', async () => {
    alerts = await setupAlerts()
    const finish = holdNextRequest()
    const first = broadcast('101', 1)
    alerts.hint(1, '101')
    await vi.advanceTimersByTimeAsync(120_001)
    finish(broadcast('101', 1))
    await vi.advanceTimersByTimeAsync(1)
    alerts.hint(1, '101')
    alerts.hint(2, '202')
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [first] })
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(alerts.confirm).not.toHaveBeenCalled()
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('小时限额只保留能在两分钟内获得名额的线索', async () => {
    alerts = await setupAlerts()
    for (let i = 0; i < 6; i++) {
      await store.confirmLiveHints(new Map([['101', 1]]))
      await vi.advanceTimersByTimeAsync(60_000)
    }
    alerts.hint(2, '202')
    await vi.advanceTimersByTimeAsync(3180_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(6)
    alerts.hint(3, '303')
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [broadcast('202', 2), broadcast('303', 3)] })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(apisMock.lives).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(1)
    expect(apisMock.lives).toHaveBeenCalledTimes(7)
    expect(alerts.confirmed()).toEqual(['303'])
  })

  it('后台只确认匹配成员和场次的首页，60 秒内及每小时第七次不新增请求', async () => {
    apisMock.lives.mockResolvedValue({ next: 'page2', liveList: [live('10', 1), live('20', 2), { ...live('30', 3), liveMode: 1 }] })
    const hints = new Map([['10', 1], ['20', 1], ['30', 3]])
    expect(await store.confirmLiveHints(hints)).toEqual([live('10', 1)])
    await store.confirmLiveHints(hints)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    expect(apisMock.lives).toHaveBeenCalledWith('0', { silent: true, retries: 0 })
    expect(store.useLiveStatusStore().loaded.value).toBe(false)
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(60_000)
      await store.confirmLiveHints(hints)
    }
    expect(apisMock.lives).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(6)
    await store.confirmLiveHints(hints)
    expect(apisMock.lives).toHaveBeenCalledTimes(7)
  })

  it('开播确认和页面共用在途请求及新鲜缓存', async () => {
    apisMock.lives.mockResolvedValue({ next: '0', liveList: [live('10', 1)] })
    const hints = new Map([['10', 1]])
    await Promise.all([store.confirmLiveHints(hints), store.useLiveStatusStore().refreshLiveStatus(true)])
    expect(await store.confirmLiveHints(hints)).toEqual([live('10', 1)])
    expect(apisMock.lives).toHaveBeenCalledTimes(1)
  })

  it('非强刷在 180 秒新鲜期内复用缓存，过期后重拉', async () => {
    await store.useLiveStatusStore().ensureLiveStatusFresh()
    expect(apisMock.lives).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(179_999)
    await store.useLiveStatusStore().ensureLiveStatusFresh()
    expect(apisMock.lives).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    await store.useLiveStatusStore().ensureLiveStatusFresh()
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('force=true 绕过新鲜缓存立即刷新', async () => {
    const api = store.useLiveStatusStore()
    await api.ensureLiveStatusFresh()
    expect(apisMock.lives).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    await api.refreshLiveStatus(true)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('并发刷新共用同一个 in-flight 请求', async () => {
    let resolveLives!: (value: { next: string, liveList: any[] }) => void
    apisMock.lives.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLives = resolve
    }))

    const api = store.useLiveStatusStore()
    const first = api.refreshLiveStatus()
    const second = api.ensureLiveStatusFresh()
    const forced = api.refreshLiveStatus(true)

    resolveLives({ next: '0', liveList: [live('L1', 1)] })
    const items = await Promise.all([first, second, forced])

    expect(apisMock.lives).toHaveBeenCalledTimes(1)
    expect(items.every(value => value[0]?.liveId === 'L1')).toBe(true)
  })

  it('分页拉取直到没有下一页，并按 liveId 去重', async () => {
    apisMock.lives
      .mockImplementationOnce(async () => ({ next: '2', liveList: [live('L1', 1)] }))
      .mockImplementationOnce(async () => ({ next: '0', liveList: [live('L1', 1), live('L2', 2)] }))

    const items = await store.useLiveStatusStore().refreshLiveStatus(true)

    expect(apisMock.lives.mock.calls.map(call => call[0])).toEqual(['0', '2'])
    expect(items.map(item => item.liveId)).toEqual(['L1', 'L2'])
    expect(store.useLiveStatusStore().liveIdSet.value).toEqual(new Set(['L1', 'L2']))
  })

  it('removeLive 同步摘掉缓存条目，派生集合随之更新，新鲜期内也不会复活', async () => {
    apisMock.lives.mockImplementationOnce(async () => ({ next: '0', liveList: [live('L1', 1), live('L2', 2)] }))
    const api = store.useLiveStatusStore()
    await api.refreshLiveStatus(true)

    api.removeLive('L1')

    expect(api.liveItems.value.map(item => item.liveId)).toEqual(['L2'])
    expect(api.liveByUserId.value.has(1)).toBe(false)
    expect(api.liveIdSet.value).toEqual(new Set(['L2']))
    expect((await api.ensureLiveStatusFresh()).map(item => item.liveId)).toEqual(['L2'])

    // 即使服务端列表仍短暂带着已下架直播，强刷结果也要继续过滤
    apisMock.lives.mockImplementationOnce(async () => ({ next: '0', liveList: [live('L1', 1), live('L2', 2)] }))
    expect((await api.refreshLiveStatus(true)).map(item => item.liveId)).toEqual(['L2'])
  })

  it('removeLive 发生在刷新在途时，回包不会把已下架直播带回来', async () => {
    let resolveLives!: (value: { next: string, liveList: any[] }) => void
    apisMock.lives.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLives = resolve
    }))

    const api = store.useLiveStatusStore()
    const pending = api.refreshLiveStatus(true)
    // 广播在请求飞行途中到达：回包落地时要按最新的 removedLiveIds 过滤
    api.removeLive('L1')

    resolveLives({ next: '0', liveList: [live('L1', 1), live('L2', 2)] })
    expect((await pending).map(item => item.liveId)).toEqual(['L2'])
    expect(api.liveItems.value.map(item => item.liveId)).toEqual(['L2'])
  })

  it('轮询按消费者引用计数启动和停止', async () => {
    const api = store.useLiveStatusStore()
    const release1 = api.acquireLiveStatusPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)

    const release2 = api.acquireLiveStatusPolling()
    release1()

    await vi.advanceTimersByTimeAsync(180_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)

    release2()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
  })

  it('任何原因触发刷新后，自动刷新从完成时刻顺延 180 秒', async () => {
    const api = store.useLiveStatusStore()
    const release = api.acquireLiveStatusPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)

    // 自动轮询尚未到点（100s），此时手动强刷：下一次自动刷新应延后到 100s + 180s
    await vi.advanceTimersByTimeAsync(100_000)
    await api.refreshLiveStatus(true)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(179_999)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(apisMock.lives).toHaveBeenCalledTimes(3)

    release()
  })

  it('自动刷新失败后同样顺延 180 秒再重试', async () => {
    const api = store.useLiveStatusStore()
    const release = api.acquireLiveStatusPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(apisMock.lives).toHaveBeenCalledTimes(1)

    apisMock.lives.mockRejectedValueOnce(new Error('network error'))
    await vi.advanceTimersByTimeAsync(180_000)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(179_999)
    expect(apisMock.lives).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(apisMock.lives).toHaveBeenCalledTimes(3)

    release()
  })

  it('后台静默刷新在途失败时，前台非静默手动刷新自动补拉一次以给出错误提示', async () => {
    let rejectSilent!: (err: Error) => void
    apisMock.lives
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectSilent = reject
      }))
      .mockImplementationOnce(async () => ({ next: '0', liveList: [live('L1', 1)] }))

    const api = store.useLiveStatusStore()
    const silentReq = api.refreshLiveStatus(true, { silent: true })
    const foregroundReq = api.refreshLiveStatus(true, { silent: false })

    rejectSilent(new Error('network error'))
    await expect(silentReq).rejects.toThrow('network error')
    await expect(foregroundReq).resolves.toMatchObject([{ liveId: 'L1' }])
    expect(apisMock.lives).toHaveBeenCalledTimes(2)
    expect(apisMock.lives.mock.calls[0][1]).toEqual({ silent: true })
    expect(apisMock.lives.mock.calls[1][1]).toEqual({ silent: false })
  })
})
