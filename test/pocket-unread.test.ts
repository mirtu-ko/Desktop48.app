/**
 * 房间未读检测（main/pocket48/pocket-unread.ts）核心规则单测：首见锚定、按列表数条数、
 * 预览键只作触发、名额轮转与一页封顶、markRead 推水位、未登录 / 取关 / 屏蔽清理、
 * 归属自愈与定期复核、快照持久化。依赖全部 mock；每个用例 resetModules 重载模块，
 * 模拟「同一份持久化、全新会话」。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let tmpUserData = ''
let broadcasts: Array<{ rooms: Record<string, unknown>, total: number, previews?: Array<Record<string, unknown>> }> = []
/** 本地屏蔽名单：被测模块每轮读它把成员从未读检测范围里剔除（见 tick） */
let blockedIds: number[] = []
/** 本地关注名单：与口袋关注取并集——只在本地关注的成员同样要参与轮询（见 mergeFollowedIds） */
let localFollowedIds: number[] = []
/** 官方账号名单：discoverSmallChannels 用它们区分官方 server 的副频道 */
let officialIds: number[] = []

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? tmpUserData : ''),
    setBadgeCount: vi.fn(),
  },
}))

const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('./stubs/logger', () => ({ ...loggerMock, isVerboseEnabled: () => false }))

vi.mock('../src/main/ipc/send', () => ({
  broadcastIpc: vi.fn((_channel: unknown, state: { rooms: Record<string, unknown>, total: number, previews?: Array<Record<string, unknown>> }) => {
    broadcasts.push(state)
  }),
}))

vi.mock('../src/main/pocket48/pocket-auth', () => ({
  cachedRoomChannelName: vi.fn(() => ''),
  detachPendingRoomPages: vi.fn(),
  getAuthState: vi.fn(() => ({ accountId: 'acc-test' })),
  getToken: vi.fn(),
  getFollowedIds: vi.fn(),
  getRoomChannel: vi.fn(),
  inspectRoomChannel: vi.fn(),
  getRoomLastMessages: vi.fn(),
  getRoomMessages: vi.fn(),
  hasSessionRoomAccess: vi.fn(() => true),
  hasUnlockedRoomGate: vi.fn(() => false),
  getServerChannels: vi.fn(),
  getStarServerMap: vi.fn(async () => ({})),
  readChannelNumber: (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value))
      return value
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value)
      return Number.isFinite(n) ? n : undefined
    }
    return undefined
  },
}))

vi.mock('../src/main/database', () => ({
  Database: {
    instance: () => ({
      getMemberFlagIds: (kind: string) => (kind === 'followed' ? localFollowedIds : blockedIds),
      getMemberInfo: () => undefined,
      getAllMembers: () => ({
        officials: officialIds.map(userId => ({ userId, realName: `官方${userId}`, avatar: '' })),
      }),
    }),
  },
}))

interface AuthMock {
  cachedRoomChannelName: ReturnType<typeof vi.fn>
  detachPendingRoomPages: ReturnType<typeof vi.fn>
  getAuthState: ReturnType<typeof vi.fn>
  getToken: ReturnType<typeof vi.fn>
  getFollowedIds: ReturnType<typeof vi.fn>
  getRoomChannel: ReturnType<typeof vi.fn>
  inspectRoomChannel: ReturnType<typeof vi.fn>
  getRoomLastMessages: ReturnType<typeof vi.fn>
  getRoomMessages: ReturnType<typeof vi.fn>
  hasSessionRoomAccess: ReturnType<typeof vi.fn>
  hasUnlockedRoomGate: ReturnType<typeof vi.fn>
  getServerChannels: ReturnType<typeof vi.fn>
  getStarServerMap: ReturnType<typeof vi.fn>
}

function okState(meta: { channelId: string, serverId: string, ownerId: number, [key: string]: unknown }) {
  return {
    status: 'ok' as const,
    meta,
    permission: { channelId: meta.channelId, sendText: true, roomRole: '0', followFlag: true, hasMsgBoard: meta.hasMsgBoard !== false },
    closed: meta.hasMsgBoard === false,
  }
}

function gatedState(message: string) {
  const kind = message.includes('"questionId"') ? 'question' as const : message.includes('鸡腿') ? 'chicken-leg' as const : 'unknown' as const
  return {
    status: 'gated' as const,
    gate: { kind, status: kind === 'unknown' ? 500 : 2001, message: kind === 'question' ? '' : message },
    question: null,
  }
}

function missingState(message = '频道不存在') {
  return { status: 'missing' as const, message }
}

/** 已跑过的检测轮数（对齐小房间降频轮次，见 alignToSmallRound） */
let tickCount = 0

/** 重新加载被测模块与 mock 依赖：resetModules 后 vi.fn 是新实例，须一并取回配置 */
async function freshModule() {
  vi.resetModules()
  tickCount = 0
  broadcasts = []
  const mod = await import('../src/main/pocket48/pocket-unread')
  const auth = (await import('../src/main/pocket48/pocket-auth')) as unknown as AuthMock
  auth.getAuthState.mockReturnValue({ accountId: 'acc-test', loggedIn: true })
  auth.cachedRoomChannelName.mockReturnValue('')
  auth.getStarServerMap.mockResolvedValue({})
  auth.hasSessionRoomAccess.mockReturnValue(true)
  auth.hasUnlockedRoomGate.mockReturnValue(false)
  auth.inspectRoomChannel.mockReset().mockImplementation(async (channelId: string) => okState({ channelId, serverId: 's1', ownerId: 1 }))
  return { mod, auth }
}

/** 多账号未读文件路径：userData/pocket48-unread/<accountId>.json */
function unreadFile(accountId = 'acc-test') {
  return path.join(tmpUserData, 'pocket48-unread', `${accountId}.json`)
}

/** 直接写盘播种未读状态 */
function writeUnread(data: unknown, accountId = 'acc-test') {
  fs.mkdirSync(path.dirname(unreadFile(accountId)), { recursive: true })
  fs.writeFileSync(unreadFile(accountId), JSON.stringify(data))
}

/** 预览接口单条回包：降级形状，只有身份键可供判断「有新消息」 */
function lastOf(msgKey: string, channelId = 'c1', serverId = 's1') {
  return [{
    channelId,
    serverId,
    starName: '成员',
    msgContent: '正文',
    msgKey,
    msgTime: 0,
    unreadCount: null,
  }]
}

/** 列表接口单条消息（主进程只用 msgIdServer / msgTime / userId） */
function msg(msgIdServer: string, index: number, userId = '9') {
  return {
    msgIdServer,
    msgIdClient: '',
    msgType: 'TEXT',
    // 最新在前：index 0 的 msgTime 最大
    msgTime: 1_000_000 - index * 1_000,
    bodys: '{"content":"m"}',
    extInfo: '{}',
    userId,
  }
}

/** 一页消息：按「最新在前」给 id */
function pageOf(...ids: string[]) {
  return { messages: ids.map((id, index) => msg(id, index)), nextTime: 0 }
}

/** 登录态 + 单成员单频道的最小环境 */
function stubOnline(auth: AuthMock, last: ReturnType<typeof lastOf>) {
  auth.getToken.mockReturnValue('tok')
  auth.getFollowedIds.mockResolvedValue([1])
  auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c1' })
  auth.getRoomLastMessages.mockResolvedValue(last)
  // 主动发现默认该 server 只有大房间：多数用例不关心小房间
  auth.getServerChannels.mockResolvedValue([{ channelId: 'c1', channelName: '大房间' }])
}

/** 跑一轮并等预览接口打完（轮询入口同步，用调用次数当栅栏） */
async function runTick(auth: AuthMock, mod: { startPocketUnread: () => void, stopPocketUnread: () => void }) {
  tickCount++
  const previewBefore = auth.getRoomLastMessages.mock.calls.length
  mod.startPocketUnread()
  await vi.waitFor(() => expect(auth.getRoomLastMessages.mock.calls.length).toBe(previewBefore + 1))
  mod.stopPocketUnread()
}

/**
 * 小房间每 SMALL_PROBE_EVERY_ROUNDS（5）轮才探测一次：空转到下一个小房间轮次再改回包；
 * 空转轮沿用上一轮回包（seenKey 已推进，不会重复探测）。
 */
async function alignToSmallRound(auth: AuthMock, mod: { startPocketUnread: () => void, stopPocketUnread: () => void }) {
  while (tickCount % 5 !== 0)
    await runTick(auth, mod)
}

/** 等异步轮次彻底收尾（mock 的 promise 立即 settle，一个宏任务足够） */
function settle() {
  return new Promise(resolve => setTimeout(resolve, 10))
}

beforeEach(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-unread-test-'))
  blockedIds = []
  localFollowedIds = []
  officialIds = []
  loggerMock.debug.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tmpUserData, { recursive: true, force: true })
})

describe('pocket-unread（房间未读检测）', () => {
  it('未读过期批量校对', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    const ids = Array.from({ length: 36 }, (_, i) => i + 1)
    const map = (key: string, fn: (i: number) => unknown) => Object.fromEntries(ids.map(i => [key + i, fn(i)]))
    writeUnread({
      channels: map('', i => ({
        channelId: `c${i}`,
        serverId: `s${i}`,
        resolvedAt: Date.now(),
      })),
      smallDiscoverAt: map('s', () => Date.now()),
      unreadChannels: map('c', () => ({ count: 1, latestTime: 1000 })),
      readMarks: map('c', () => ({ msgTime: 100, msgIdServer: 'm1' })),
    })
    auth.getFollowedIds.mockResolvedValue(ids)
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    let flying = 0
    let peak = 0
    auth.getRoomChannel.mockImplementation(async (i) => {
      peak = Math.max(peak, ++flying)
      await Promise.resolve()
      --flying
      return { channelId: `c${i}`, serverId: `s${i}` }
    })
    mod.installRoomAlerts(
      {
        watch: () => new Promise<() => void>(() => {}),
        show: vi.fn(),
        hint: vi.fn(),
        clear: vi.fn(),
      },
      () => false,
    )
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(100)
      peak = 0
      auth.getRoomMessages.mockClear()
      auth.getRoomChannel.mockClear()
      await vi.advanceTimersByTimeAsync(1_800_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(12)
      expect(auth.getRoomChannel).toHaveBeenCalledTimes(12)
      expect(peak).toBeLessThanOrEqual(4)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })
  it.each(['无权限记录', '已确认可读', '排队期间来消息', '首次超时', '首次拒绝'])('冷启动 60 个大房间并发现 8 个新小房间，顺延后仍初始化水位（%s）', async (scenario) => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    const ids = Array.from({ length: 60 }, (_, i) => i + 1)
    auth.getFollowedIds.mockResolvedValue(ids)
    auth.getRoomChannel.mockImplementation(async i => ({
      channelId: `c${i}`,
      serverId: `s${i}`,
    }))
    auth.getServerChannels.mockImplementation(async s => [
      { channelId: `c${s.slice(1)}` },
      { channelId: `x${s.slice(1)}` },
    ])
    auth.inspectRoomChannel.mockImplementation(async c =>
      okState({
        channelId: c,
        ownerId: Number(c.slice(1)),
        serverId: `s${c.slice(1)}`,
        functionType: 'CHAT_CHANNEL',
        channelPocketType: 1,
        serverType: 1,
      }))
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    const pages = new Set(scenario === '无权限记录' ? [] : ['x1'])
    auth.hasSessionRoomAccess.mockImplementation((_s, c) => pages.has(c))
    let firstAt = 0
    let attempts = 0
    auth.getRoomMessages.mockImplementation(async (c) => {
      pages.add(c)
      if (c !== 'x1')
        return pageOf('m1')
      attempts++
      if (attempts === 1 && scenario === '首次拒绝')
        throw new Error('暂无权限访问该频道')
      if (attempts === 1 && scenario === '首次超时')
        throw new Error('请求超时')
      if (!firstAt)
        return pageOf()
      const first = { ...msg('new', 0, '1'), msgTime: firstAt }
      return { messages: scenario === '排队期间来消息' ? [first, msg('old', 1, '1')] : [first], nextTime: 0 }
    })
    mod.installRoomAlerts(
      {
        watch: () => new Promise<() => void>(() => {}),
        show: vi.fn(),
        hint: vi.fn(),
        clear: vi.fn(),
      },
      () => false,
    )
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(100)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(60)
      expect(attempts).toBe(0)
      if (scenario === '排队期间来消息')
        firstAt = Date.now()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(attempts).toBe(1)
      if (scenario === '首次超时')
        await vi.advanceTimersByTimeAsync(5 * 60_000)
      const { store } = await import('../src/main/pocket48/pocket-unread-store')
      if (scenario === '首次拒绝') {
        firstAt = Date.now()
        await vi.advanceTimersByTimeAsync(29 * 60_000)
        expect(attempts).toBe(1)
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        expect(attempts).toBe(2)
        expect(store().readMarks.x1).toEqual({ msgTime: firstAt, msgIdServer: 'new' })
        expect(mod.getState().total).toBe(0)
        return
      }
      if (!firstAt) {
        expect(store().readMarks.x1).toEqual({ msgTime: 0, msgIdServer: '' })
        firstAt = Date.now()
        auth.getRoomLastMessages.mockResolvedValue(lastOf('new', 'x1', 's1'))
        await vi.advanceTimersByTimeAsync(5 * 60_000)
      }
      expect(mod.getState().rooms['1']?.smallCount).toBe(1)
      expect(attempts).toBe(scenario === '排队期间来消息' ? 1 : scenario === '首次超时' ? 3 : 2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })
  it('大房间已读且小房间有未读，重复确认大房间不应引起全量刷新', async () => {
    const { mod } = await freshModule()
    writeUnread({
      channels: {
        1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() },
      },
      smallChannels: {
        1: { serverId: 's1', channelId: 'x1', resolvedAt: Date.now() },
      },
      unreadChannels: { x1: { count: 2, latestTime: 100 } },
      unread: { 1: { count: 2, smallCount: 2, bigCount: 0, latestTime: 100 } },
    })
    mod.getState()
    const { SafeJSONFileSync } = await import('../src/main/safe-json-file-sync')
    const writes = vi.spyOn(SafeJSONFileSync.prototype, 'write')
    const before = broadcasts.length
    for (let i = 0; i < 10; i++)
      await mod.markRead(1, 'room')
    expect([writes.mock.calls.length, broadcasts.length - before]).toEqual([0, 0])
  })

  it('首见频道：拉一页列表锚定已读水位，历史不算未读', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('有新消息：按列表数出「比水位新」的条数（不是每轮 +1）', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)

    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m4', 'm3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().rooms['1']).toMatchObject({ count: 3, bigCount: 3, smallCount: 0 })
  })

  it('预览身份键没变就不重复探测：未读保留，不因轮询自己归零', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m4', 'm3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(3)

    // 身份键未变：两轮都不拉列表，未读原样保留
    const probeCalls = auth.getRoomMessages.mock.calls.length
    await runTick(auth, mod)
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages.mock.calls.length).toBe(probeCalls)
    expect(mod.getState().total).toBe(3)
  })

  it('一页全是新消息（水位那条已沉出本页）→ 计到一页封顶 50', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('w1'))
    await runTick(auth, mod)

    const fresh = Array.from({ length: 50 }, (_, index) => `n${index}`)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf(...fresh))
    await runTick(auth, mod)
    expect(mod.getState().rooms['1'].count).toBe(50)
  })

  it('官方系统账号的发言不计入（与渲染层成员视图同口径）', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('mA'))
    await runTick(auth, mod)

    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue({
      messages: [msg('off', 0, '121569667'), msg('mB', 1), msg('mA', 2)],
      nextTime: 0,
    })
    await runTick(auth, mod)
    expect(mod.getState().rooms['1'].count).toBe(1)
  })

  it('关注房间过多：首轮一次拉够，之后的轮次照旧每轮 12 个轮转', async () => {
    const { mod, auth } = await freshModule()
    const userIds = Array.from({ length: 13 }, (_, index) => index + 1)
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue(userIds)
    auth.getRoomChannel.mockImplementation(async (userId: number) => ({
      serverId: 's1',
      channelId: `c${userId}`,
    }))
    auth.getRoomLastMessages.mockResolvedValue(
      userIds.map(userId => lastOf('k1', `c${userId}`)[0]),
    )
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))

    // 首轮：lastProbeAt 全空、13 个频道都是首见 → 名额放宽，一轮全部探测（不再排队等 60s）
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(13)

    // 之后的轮次回到常态名额：13 个频道同时更新 → 只探 12 个，剩下 1 个下一轮补上
    auth.getRoomMessages.mockClear()
    auth.getRoomLastMessages.mockResolvedValue(
      userIds.map(userId => lastOf('k2', `c${userId}`)[0]),
    )
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(12)

    // 被挤掉的那个没推进触发锚，下一轮仍是「有更新」
    await runTick(auth, mod)
    await vi.waitFor(() => expect(auth.getRoomMessages).toHaveBeenCalledTimes(13))
    mod.stopPocketUnread()
  })

  it('markRead：目标频道清零、水位推到当下，同一条消息不复活；再来新消息照常计', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)

    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m4', 'm3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(3)

    // 清零 + 广播 + 拉一页把水位推到 m4
    // 返回值是清零前的水位（渲染层分割线锚点），此刻停在 m1
    await expect(mod.markRead(1)).resolves.toEqual({ msgTime: 1_000_000, msgIdServer: 'm1' })
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
    expect(broadcasts.at(-1)).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 同一页不复活：水位已到 m4，键变化触发探测也数出 0
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k3'))
    await runTick(auth, mod)
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    auth.getRoomLastMessages.mockResolvedValue(lastOf('k4'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m5', 'm4', 'm3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().rooms['1']).toMatchObject({ count: 1, latestTime: 1_000_000 })
  })

  it.each(['进房', '小房间', '普通已读', '其他窗口', '全部消息', '过期', '落后', '新一轮未读'])('进房已读只复用当前窗口刚读到的成员首页：%s', async (scenario) => {
    const small = scenario === '小房间'
    const channelId = small ? 'c2' : 'c1'
    const target = small ? 'small' : 'room'
    const sender = { id: 1 }
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
      smallChannels: small ? { 1: { serverId: 's1', channelId, resolvedAt: Date.now() } } : {},
      readMarks: { [channelId]: { msgTime: 100, msgIdServer: 'old' } },
      unreadChannels: { [channelId]: { count: 1, latestTime: 1_000_000 } },
      unread: { 1: { count: 1, bigCount: small ? 0 : 1, smallCount: small ? 1 : 0, latestTime: 1_000_000 } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    auth.hasUnlockedRoomGate.mockReturnValue(small)
    const first = msg('shown', scenario === '落后' ? 1 : 0)
    auth.getRoomMessages.mockResolvedValueOnce({ messages: [msg('system', 0, '121569667'), first], nextTime: 0 })
      .mockResolvedValue(pageOf('updated'))
    await mod.getWindowRoomPage(sender, channelId, 's1', scenario === '全部消息' ? 'all' : 'member')
    if (scenario === '过期')
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3000)
    if (scenario === '新一轮未读') {
      const data = (await import('../src/main/pocket48/pocket-unread-store')).store()
      data.unreadChannels[channelId] = { count: 2, latestTime: 1_000_001 }
    }
    const win = scenario === '普通已读' ? undefined : scenario === '其他窗口' ? { id: 2 } : sender
    await expect(mod.markRead(1, target, win)).resolves.toMatchObject({ msgIdServer: 'old' })
    const reused = scenario === '进房' || small
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(reused ? 1 : 2)
    expect(mod.getState().total).toBe(0)
    expect(JSON.parse(fs.readFileSync(unreadFile(), 'utf8')).readMarks[channelId].msgIdServer).toBe(reused ? 'shown' : 'updated')
  })

  it('markRead 对齐后失效触发锚：同预览键再来新消息仍能重探计数', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('seed'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().total).toBe(0))

    auth.getRoomLastMessages.mockResolvedValue(lastOf('same'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().total).toBe(1))

    // 读完后水位推到 m2，同时删除 seenKeys.c1
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await mod.markRead(1)
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8'))
    expect(persisted.seenKeys.c1).toBeUndefined()
    expect(persisted.readMarks.c1).toEqual({ msgTime: 1_000_000, msgIdServer: 'm2' })

    // 预览键仍是 same，同文新消息 m3 仍应触发探测并计数
    auth.getRoomLastMessages.mockResolvedValue(lastOf('same'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().total).toBe(1))
  })

  it('markRead 按频道拆分：读大房间保留小房间未读；getSmallChannel 暴露小房间频道', async () => {
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1])
    auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c1' })
    // c1 大房间 + cX 小房间（同 server，room/info 被暗号拦下）
    const both = (bigKey: string, smallKey: string) => [
      lastOf(bigKey, 'c1')[0],
      lastOf(smallKey, 'cX')[0],
    ]
    auth.getRoomLastMessages.mockResolvedValue(both('k1a', 'k1b'))
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"596","question":"暗号"}'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    // 列表含大 / 小房间：主动发现据此确认 cX 仍在，不当它已被删
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])

    // 第 1 轮：c1 首见锚定；cX 刚归属，不探测
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getSmallChannel(1)).toMatchObject({ serverId: 's1', channelId: 'cX' }))
    mod.stopPocketUnread()

    // 第 2 轮（小房间轮次）：cX 已归属 → 首见锚定
    await alignToSmallRound(auth, mod)
    await runTick(auth, mod)
    expect(mod.getSmallChannel(1)).toMatchObject({ serverId: 's1', channelId: 'cX' })
    expect(mod.getSmallChannel(2)).toBeNull()

    // 两个频道各来 1 条新消息（小房间轮次才探测）
    await alignToSmallRound(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(both('k2a', 'k2b'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().total).toBe(2))
    mod.stopPocketUnread()
    expect(mod.getState().rooms['1']).toMatchObject({ count: 2, bigCount: 1, smallCount: 1 })

    // 读大房间：只清大房间；带回的是它自己的水位（m1）
    broadcasts = []
    await expect(mod.markRead(1, 'room')).resolves.toEqual({ msgTime: 1_000_000, msgIdServer: 'm1' })
    expect(mod.getState().rooms['1']).toMatchObject({ count: 1, bigCount: 0, smallCount: 1 })
    // 清零广播当即按频道拆分，不是整块清零后再补回 → 角标不闪
    expect(broadcasts[0]).toMatchObject({ rooms: { 1: { count: 1, bigCount: 0, smallCount: 1 } } })

    // 读小房间：同样只清它，水位各自锚定（也在 m1）
    await expect(mod.markRead(1, 'small')).resolves.toEqual({ msgTime: 1_000_000, msgIdServer: 'm1' })
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('小房间降频：非小房间轮次不探测小房间（大房间每轮照常），小房间轮次补上新消息', async () => {
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1])
    auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c1' })
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"596","question":"暗号"}'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k1a', 'c1')[0], lastOf('k1b', 'cX')[0]])
    await runTick(auth, mod)
    await settle()
    expect(mod.getSmallChannel(1)).toMatchObject({ channelId: 'cX' })
    // 首轮：cX 本轮才被发现（首轮没有归属），由首轮收尾当轮锚定，不用等第二轮
    expect(auth.getRoomMessages.mock.calls.map(call => call[0])).toContain('cX')

    // 第 2 轮（非小房间轮次）：cX 已锚定过 → 降频跳过，大房间照常
    auth.getRoomMessages.mockClear()
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k2a', 'c1')[0], lastOf('k2b', 'cX')[0]])
    await runTick(auth, mod)
    await settle()
    const throttled = auth.getRoomMessages.mock.calls.map(call => call[0])
    expect(throttled).toContain('c1')
    expect(throttled).not.toContain('cX')

    // 小房间轮次：cX 补上新消息（期间预览键一直变，被降频的那几轮不推进触发锚）
    await alignToSmallRound(auth, mod)
    auth.getRoomMessages.mockClear()
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k3a', 'c1')[0], lastOf('k3b', 'cX')[0]])
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages.mock.calls.map(call => call[0])).toContain('cX')
  })

  it('已读对齐挂起的小房间：非小房间轮次也不降频（欠着的水位要尽快补）', async () => {
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1])
    auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c1' })
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"596","question":"暗号"}'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    // 第 1 轮发现 cX；第 2 轮 cX 首见锚定并写入 lastProbeAt
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k1a', 'c1')[0], lastOf('k1b', 'cX')[0]])
    await runTick(auth, mod)
    await settle()
    expect(mod.getSmallChannel(1)).toMatchObject({ channelId: 'cX' })

    // 对齐到小房间轮次，让 cX 真的产生未读
    await alignToSmallRound(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k2a', 'c1')[0], lastOf('k2b', 'cX')[0]])
    auth.getRoomMessages.mockImplementation(async (channelId: string) =>
      channelId === 'cX' ? pageOf('m2', 'm1') : pageOf('m1'))
    await runTick(auth, mod)
    await settle()
    expect(mod.getState().rooms['1']).toMatchObject({ count: 1, smallCount: 1 })

    // 读小房间时对齐失败 → 该频道进入 alignPending
    auth.getRoomMessages.mockImplementation(async (channelId: string) => {
      if (channelId === 'cX')
        throw new Error('网络异常')
      return pageOf('m1')
    })
    await mod.markRead(1, 'small')
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })

    // 下一轮（非小房间轮次）：挂起的频道不能被降频门摘掉，必须重新对齐
    auth.getRoomMessages.mockClear()
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages.mock.calls.map(call => call[0])).toEqual(['cX'])
    // 对齐后计数归零，不会把刚读过的消息复活
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })
  })

  it('小房间被房主更新（旧频道回「频道不存在」）：作废归属、清未读，下一轮重新发现新频道', async () => {
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1])
    auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c1' })
    // 同 server 的暗号频道：room/info 被 questionId 信封拦下，拿不到 ownerId（只能按唯一关注成员归属）
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"596","question":"暗号"}'))
    // 列表含旧小房间 cX：主动发现据列表判断它是否已被删
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '旧小房间' },
    ])
    // cX = 旧小房间，cY = 房主更新后的小房间
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k1a', 'c1')[0], lastOf('k1b', 'cX')[0]])

    let smallGone = false
    let smallPage = pageOf('m1')
    auth.getRoomMessages.mockImplementation(async (channelId: string) => {
      if (channelId === 'c1')
        return pageOf('m1')
      if (smallGone)
        throw new Error('频道不存在')
      return smallPage
    })

    // 第 1 轮：cX 还不在归属表，本轮不探测；末尾按唯一关注成员归为小房间
    await runTick(auth, mod)
    await settle()
    expect(mod.getSmallChannel(1)).toMatchObject({ serverId: 's1', channelId: 'cX' })

    // 第 2 轮：cX 首见锚定（历史不算未读）
    await alignToSmallRound(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k2a', 'c1')[0], lastOf('k2b', 'cX')[0]])
    await runTick(auth, mod)
    await settle()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 第 3 轮：小房间来新消息 → 计未读（供后面验证被清掉）
    await alignToSmallRound(auth, mod)
    smallPage = pageOf('m2', 'm1')
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k3a', 'c1')[0], lastOf('k3b', 'cX')[0]])
    await runTick(auth, mod)
    await settle()
    expect(mod.getState().rooms['1']).toMatchObject({ count: 1, bigCount: 0, smallCount: 1 })

    // 第 4 轮：列表已无 cX（还没建新的）→ 探测回频道不存在 → 作废归属并清未读
    await alignToSmallRound(auth, mod)
    smallGone = true
    auth.getServerChannels.mockResolvedValue([{ channelId: 'c1', channelName: '大房间' }])
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k4a', 'c1')[0], lastOf('k4b', 'cX')[0]])
    await runTick(auth, mod)
    await settle()
    expect(mod.getSmallChannel(1)).toBeNull()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 第 5 轮：新小房间出现在列表与 lastMsgList → 自愈挂回同一成员
    await alignToSmallRound(auth, mod)
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cY', channelName: '新小房间' },
    ])
    auth.getRoomLastMessages.mockResolvedValue([lastOf('k5a', 'c1')[0], lastOf('k5b', 'cY')[0]])
    await runTick(auth, mod)
    await settle()
    expect(mod.getSmallChannel(1)).toMatchObject({ serverId: 's1', channelId: 'cY' })
  })

  it('房主删掉小房间且没建新的：频道列表里已无该频道 → 作废旧记录', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    // 首轮收尾会探测新发现的小房间：默认回一页正常消息，否则会撞上别的用例留下的失败回包
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    mod.startPocketUnread()
    await vi.waitFor(() => expect(mod.getSmallChannel(1)).toMatchObject({ channelId: 'cX' }))
    mod.stopPocketUnread()

    // 房主只删不建：列表只剩大房间；旧频道不在 lastMsgList，等不到 404
    auth.getServerChannels.mockResolvedValue([{ channelId: 'c1', channelName: '大房间' }])
    await mod.refreshSmallChannel(1, true)
    expect(mod.getSmallChannel(1)).toBeNull()
  })

  it('小房间候选探测遇瞬态 500：缩短重试间隔，不锁死 30 分钟', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: clock } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间候选' },
    ])
    auth.inspectRoomChannel.mockRejectedValue(new Error('服务器异常，请重试'))

    await runTick(auth, mod)
    await settle()
    const serverCalls = auth.getServerChannels.mock.calls.length
    expect(serverCalls).toBeGreaterThan(0)

    // 5 分钟缩短间隔内不重复枚举
    clock += 2 * 60 * 1000
    await runTick(auth, mod)
    await settle()
    expect(auth.getServerChannels.mock.calls.length).toBe(serverCalls)

    // 超过 5 分钟重新枚举（而不是等满 30 分钟）
    clock += 4 * 60 * 1000
    await runTick(auth, mod)
    await settle()
    expect(auth.getServerChannels.mock.calls.length).toBeGreaterThan(serverCalls)
  })

  it('瞬态失败后用户点选成员：refreshSmallChannel 立即重试并发现小房间', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.inspectRoomChannel
      .mockRejectedValueOnce(new Error('服务器异常，请重试'))
      .mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    await runTick(auth, mod)
    await settle()
    expect(mod.getSmallChannel(1)).toBeNull()
    expect(auth.getServerChannels).toHaveBeenCalledTimes(1)

    // 不等到 5 分钟缩短间隔：用户选中成员触发的刷新立即重试并拿到小房间
    await expect(mod.refreshSmallChannel(1, false)).resolves.toEqual({ serverId: 's1', channelId: 'cX', channelName: '小房间' })
    expect(auth.getServerChannels).toHaveBeenCalledTimes(2)
  })

  it('小房间消息探测遇瞬态 500：短冷却后重试，不按大房间作废', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: clock } },
      smallChannels: { 1: { serverId: 's1', channelId: 'cX', resolvedAt: clock, gate: 'question' } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([{ channelId: 'c1' }, { channelId: 'cX' }])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))
    auth.getRoomMessages.mockImplementation(async (channelId: string) => {
      if (channelId === 'cX')
        throw new Error('系统处理异常')
      return pageOf('m1')
    })
    let preview = 0
    auth.getRoomLastMessages.mockImplementation(async () => {
      preview++
      return [lastOf(`k${preview}`, 'c1')[0], lastOf(`kx${preview}`, 'cX')[0]]
    })
    const cxCalls = () => auth.getRoomMessages.mock.calls.filter(([cid]) => cid === 'cX').length

    await runTick(auth, mod)
    await settle()
    expect(cxCalls()).toBe(1)

    // 2 分钟短冷却内到下一个 5 轮小房间轮次也不重试
    clock += 30 * 1000
    for (let i = 0; i < 5; i += 1)
      await runTick(auth, mod)
    await settle()
    expect(cxCalls()).toBe(1)

    // 冷却到期后的下一个小房间轮次自动恢复探测
    clock += 3 * 60 * 1000
    for (let i = 0; i < 5; i += 1)
      await runTick(auth, mod)
    await settle()
    expect(cxCalls()).toBe(2)
    expect(mod.getSmallChannel(1)).toMatchObject({ channelId: 'cX' })
  })

  it('小房间发现时间戳落盘：重启后 30 分钟内不重复全量枚举', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([{ channelId: 'c1' }])

    await runTick(auth, mod)
    await settle()
    expect(auth.getServerChannels).toHaveBeenCalledTimes(1)
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      smallDiscoverAt: Record<string, number>
    }
    expect(typeof persisted.smallDiscoverAt.s1).toBe('number')

    // 模拟重启：同一份落盘文件、全新模块实例
    const next = await freshModule()
    stubOnline(next.auth, lastOf('k1'))
    next.auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    next.auth.getServerChannels.mockClear()
    await runTick(next.auth, next.mod)
    await settle()
    expect(next.auth.getServerChannels).not.toHaveBeenCalled()
  })

  it('同轮 heal 已反查过的频道，主动发现不重复打 room/info', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, [lastOf('k1', 'c1')[0], lastOf('kx', 'cX')[0]])
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '普通频道' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'cX', serverId: 's1', ownerId: 1 }))

    mod.startPocketUnread()
    await vi.waitFor(() => expect(auth.getServerChannels).toHaveBeenCalled())
    await settle()
    mod.stopPocketUnread()
    expect(auth.inspectRoomChannel.mock.calls.filter(([cid]) => cid === 'cX')).toHaveLength(1)
  })

  it('频道列表只有 ID 和名称时，从 room/info 的 functionType 识别已解锁的聊天频道', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'c2', channelName: '已解锁' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({
      channelId: 'c2',
      serverId: 's1',
      ownerId: 1,
      functionType: 'CHAT_CHANNEL',
    }))
    await runTick(auth, mod)
    expect(mod.getSmallChannel(1)).toEqual({ channelId: 'c2', serverId: 's1', channelName: '已解锁' })
  })

  it('已解锁的小房间正常回包：只认同房主的额外聊天频道，多个候选时优先门禁', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    const channelCustom = { channelFunctionType: 'CHAT_CHANNEL' }
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间', channelCustom },
      { channelId: 'c2', channelName: '已解锁', channelCustom },
      { channelId: 'c3', channelName: '其他', channelCustom },
    ])
    auth.inspectRoomChannel.mockImplementation(async (channelId: string) => okState({
      channelId,
      serverId: 's1',
      ownerId: channelId === 'c3' ? 2 : 1,
    }))
    await runTick(auth, mod)
    expect(mod.getSmallChannel(1)).toEqual({ channelId: 'c2', serverId: 's1', channelName: '已解锁' })

    auth.inspectRoomChannel.mockImplementation(async (channelId: string) => {
      if (channelId === 'c3')
        return gatedState('{"questionId":"9","question":"暗号"}')
      return okState({ channelId, serverId: 's1', ownerId: 1 })
    })
    expect(await mod.refreshSmallChannel(1, true)).toMatchObject({ channelId: 'c3' })
  })

  it('已解锁小房间不再被当成门禁解除而删除：保留为可访问小房间并清掉旧 gate', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
      smallChannels: { 1: { serverId: 's1', channelId: 'cX', resolvedAt: Date.now(), gate: 'question' } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '已解锁小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({
      channelId: 'cX',
      serverId: 's1',
      ownerId: 1,
      functionType: 'CHAT_CHANNEL',
    }))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toEqual({ serverId: 's1', channelId: 'cX', channelName: '已解锁小房间' })
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      smallChannels: Record<string, { channelId: string, gate?: string }>
    }
    expect(persisted.smallChannels['1']?.channelId).toBe('cX')
    expect(persisted.smallChannels['1']?.gate).toBeUndefined()
  })

  it('syncSmallChannelGate：主进程门禁真相源清除 / 写入门禁并持久化', async () => {
    writeUnread({
      smallChannels: { 1: { serverId: 's1', channelId: 'cX', resolvedAt: Date.now(), gate: 'question' } },
    })
    const { mod } = await freshModule()

    mod.syncSmallChannelGate('cX', null)
    let persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      smallChannels: Record<string, { channelId: string, gate?: string }>
    }
    expect(persisted.smallChannels['1']?.channelId).toBe('cX')
    expect(persisted.smallChannels['1']?.gate).toBeUndefined()

    mod.syncSmallChannelGate('cX', 'chicken-leg')
    persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8'))
    expect(persisted.smallChannels['1']?.gate).toBe('chicken-leg')

    // 不存在的频道不新增条目
    mod.syncSmallChannelGate('cMissing', 'question')
    persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8'))
    expect(Object.keys(persisted.smallChannels)).toEqual(['1'])
  })

  it('旧小房间门禁解除（room/info 正常回包）：作废旧归属，不再当小房间', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
      smallChannels: { 1: { serverId: 's1', channelId: 'cX', resolvedAt: Date.now(), gate: 'question' } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '原小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'cX', serverId: 's1', ownerId: 1 }))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toBeNull()
    expect(mod.getSmallChannel(1)).toBeNull()
  })

  it('channelPocketType=1 但 serverType=2 的官方公告频道不会被当成成员小房间', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cOfficial', channelName: '都进来看公告🔥' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({
      channelId: 'cOfficial',
      serverId: 's1',
      ownerId: 1,
      functionType: 'CHAT_CHANNEL',
      channelPocketType: 1,
      pocketAccessMode: 0,
      hasMsgBoard: false,
      serverType: 2,
    }))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toBeNull()
  })

  it('官方账号 serverType=2 的副频道（channelPocketType=1、hasMsgBoard=0）可被发现且不标关闭', async () => {
    officialIds = [63]
    writeUnread({
      channels: { 63: { serverId: 's1213763', channelId: 'c1361347', resolvedAt: Date.now() } },
      // 模拟旧逻辑刚枚举过该 server 但没记录副频道：点选官方账号应绕过 30 分钟间隔
      smallDiscoverAt: { s1213763: Date.now() },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1361347', 's1213763'))
    auth.getFollowedIds.mockResolvedValue([63])
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1361347', channelName: '圣诞节快乐🎄' },
      { channelId: 'c1590786', channelName: '都进来看公告🔥' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({
      channelId: 'c1590786',
      serverId: 's1213763',
      ownerId: 63,
      functionType: 'CHAT_CHANNEL',
      channelPocketType: 1,
      pocketAccessMode: 0,
      hasMsgBoard: false,
      serverType: 2,
    }))

    await expect(mod.refreshSmallChannel(63, false)).resolves.toEqual({
      serverId: 's1213763',
      channelId: 'c1590786',
      channelName: '都进来看公告🔥',
      channelPocketType: 1,
      pocketAccessMode: 0,
      closed: false,
    })
  })

  it.each(['稳定后变化', '主动进入', '主频道掉线', '预览丢失', '预览失败', '普通频道', '持续稳定'])('只读公告按需降频，保留主频道补漏与未读（%s）', async (scenario) => {
    const { mod, auth } = await freshModule()
    const now = Date.now()
    officialIds = [1]
    const main = { serverId: 's1', channelId: 'c1', resolvedAt: now }
    const announcement = {
      ...main,
      channelId: 'c2',
      serverType: scenario === '普通频道' ? 1 : 2,
      channelPocketType: 1,
      hasMsgBoard: false,
      closed: false,
    }
    writeUnread({
      channels: { 1: main },
      smallChannels: { 1: announcement },
      smallDiscoverAt: { s1: now },
      seenKeys: { c1: 'main', c2: 'old' },
      readMarks: { c2: { msgTime: 999_000, msgIdServer: 'old' } },
    })
    const preview = (key: string) => [...lastOf('main'), ...lastOf(key, 'c2')]
    stubOnline(auth, preview('old'))
    auth.getRoomMessages.mockResolvedValue(pageOf('new', 'old'))
    const watch = vi.fn<import('../src/main/pocket48/room-alerts').AlertPorts['watch']>(async () => vi.fn<() => void>())
    mod.installRoomAlerts({ watch, show: vi.fn(), hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(2000)
      expect(watch).toHaveBeenCalledExactlyOnceWith('s1', 'c1', false, expect.any(Object))
      auth.getRoomLastMessages.mockClear()
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      if (scenario === '普通频道') {
        expect(auth.getRoomLastMessages).toHaveBeenCalledTimes(4)
        return
      }
      expect(auth.getRoomLastMessages.mock.calls.length).toBeLessThan(4)
      expect(auth.getRoomMessages).not.toHaveBeenCalled()
      expect(mod.getState().previews?.map(p => p.channelId)).toEqual(['c1'])
      auth.getRoomLastMessages.mockClear()
      if (scenario === '持续稳定') {
        await vi.advanceTimersByTimeAsync(15 * 60_000)
        expect(auth.getRoomLastMessages).toHaveBeenCalledTimes(3)
        expect(auth.getRoomMessages).not.toHaveBeenCalled()
        return
      }
      if (scenario === '主动进入') {
        await mod.getWindowRoomPage({ id: 1 }, 'c2', 's1', 'all')
        expect(auth.getRoomMessages).toHaveBeenCalledExactlyOnceWith('c2', 's1', 0, 'all')
      }
      else if (scenario === '主频道掉线') {
        watch.mock.calls[0][3].connectionChanged?.(false)
      }
      else {
        if (scenario === '预览失败')
          auth.getRoomLastMessages.mockRejectedValueOnce(new Error('请求超时'))
        else if (scenario === '预览丢失')
          auth.getRoomLastMessages.mockResolvedValueOnce(lastOf('main'))
        else
          auth.getRoomLastMessages.mockResolvedValue(preview('new'))
        await vi.advanceTimersByTimeAsync(60_000)
        expect(auth.getRoomLastMessages).toHaveBeenCalledTimes(1)
        if (scenario === '稳定后变化')
          expect(mod.getState().rooms['1']?.smallCount).toBe(1)
        auth.getRoomLastMessages.mockClear()
      }
      await vi.advanceTimersByTimeAsync(60_000)
      expect(auth.getRoomLastMessages).toHaveBeenCalledTimes(1)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('已解锁小房间 hasMsgBoard=0：缓存关闭态，探测轮跳过消息拉取', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [lastOf('k1', 'c1')[0], lastOf('kx', 'cX')[0]])
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '已关闭小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({
      channelId: 'cX',
      serverId: 's1',
      ownerId: 1,
      functionType: 'CHAT_CHANNEL',
      channelPocketType: 1,
      pocketAccessMode: 2,
      hasMsgBoard: false,
      serverType: 1,
    }))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toEqual({
      serverId: 's1',
      channelId: 'cX',
      channelName: '已关闭小房间',
      channelPocketType: 1,
      pocketAccessMode: 2,
      closed: true,
    })
    auth.getRoomMessages.mockClear()
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages.mock.calls.map(([cid]) => cid)).not.toContain('cX')
  })

  it('已关闭小房间重新被门禁拦下：清除旧 closed 状态并记录 gate', async () => {
    const now = Date.now()
    writeUnread({
      channels: {
        1: { serverId: 's1', channelId: 'c1', resolvedAt: now },
      },
      smallChannels: {
        1: { serverId: 's1', channelId: 'cX', resolvedAt: now, closed: true, hasMsgBoard: false },
      },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toMatchObject({
      serverId: 's1',
      channelId: 'cX',
    })

    const small = mod.getSmallChannel(1)
    expect(small?.closed).toBeUndefined()
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      smallChannels: Record<string, { closed?: boolean, gate?: string }>
    }
    expect(persisted.smallChannels['1']?.closed).toBeUndefined()
    expect(persisted.smallChannels['1']?.gate).toBe('question')
  })

  it('未关注成员（临时房间）也能发现小房间：临时解析大房间频道，不写入关注缓存', async () => {
    writeUnread({})
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getRoomChannel.mockResolvedValue({ serverId: 's9', channelId: 'c9' })
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c9', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    await expect(mod.refreshSmallChannel(99, true)).resolves.toEqual({ serverId: 's9', channelId: 'cX', channelName: '小房间' })
    expect(auth.getRoomChannel).toHaveBeenCalledWith(99)
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      channels: Record<string, unknown>
      smallChannels: Record<string, { channelId: string }>
    }
    expect(persisted.channels['99']).toBeUndefined()
    expect(persisted.smallChannels['99']?.channelId).toBe('cX')
  })

  it('server 频道列表为空时，用预览回包兜底发现小房间', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
      roomOwners: { cX: { ownerId: 1, resolvedAt: Date.now() - 60_000 } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [lastOf('k1', 'c1')[0], lastOf('kx', 'cX')[0]])
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    mod.startPocketUnread()
    await vi.waitFor(() => expect(mod.getSmallChannel(1)).toMatchObject({ serverId: 's1', channelId: 'cX' }))
    mod.stopPocketUnread()
  })

  it('新建的小房间还没有消息（不在 lastMsgList）：靠 server 频道列表主动发现', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    // 列表多出一个频道，lastMsgList 没有它的条目——被动链路永远看不到
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cNew', channelName: '新小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    mod.startPocketUnread()
    await vi.waitFor(() => expect(mod.getSmallChannel(1)).toMatchObject({ serverId: 's1', channelId: 'cNew' }))
    mod.stopPocketUnread()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('首轮收尾：本轮才发现的频道当轮就锚定，不用等下一轮', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cNew', channelName: '新小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    mod.startPocketUnread()
    await vi.waitFor(() => expect(mod.getSmallChannel(1)).toMatchObject({ channelId: 'cNew' }))
    await vi.waitFor(() => expect(auth.getRoomMessages).toHaveBeenCalledWith('cNew', 's1', 0, 'member'))
    mod.stopPocketUnread()
  })

  it('同 server 的普通频道（room/info 正常回包）不会被当成小房间', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cNotice', channelName: '公告' },
    ])
    // 公告频道：room/info 正常回包（ownerId 命中成员也不能当暗号频道）
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'cNotice', serverId: 's1', ownerId: 1 }))

    mod.startPocketUnread()
    await vi.waitFor(() => expect(auth.getServerChannels).toHaveBeenCalled())
    await settle()
    mod.stopPocketUnread()
    expect(mod.getSmallChannel(1)).toBeNull()
  })

  it('旧小房间失效后，新频道即使不在 lastMsgList 也能重新枚举到', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cOld', channelName: '旧小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    mod.startPocketUnread()
    await vi.waitFor(() => expect(mod.getSmallChannel(1)).toMatchObject({ channelId: 'cOld' }))
    mod.stopPocketUnread()

    // 渲染层打开旧频道失败 → 通知作废（并放开该 server 发现间隔）
    mod.invalidateSmallChannel(1)
    expect(mod.getSmallChannel(1)).toBeNull()

    // 房主换的新频道只出现在频道列表里，lastMsgList 仍只有大房间
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cNew', channelName: '新小房间' },
    ])
    mod.startPocketUnread()
    await vi.waitFor(() => expect(mod.getSmallChannel(1)).toMatchObject({ channelId: 'cNew' }))
    mod.stopPocketUnread()
  })

  it('发现间隔内不重复拉频道列表；force 刷新才重查', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))

    await runTick(auth, mod)
    await settle()
    expect(auth.getServerChannels).toHaveBeenCalledTimes(1)

    await runTick(auth, mod)
    await settle()
    expect(auth.getServerChannels).toHaveBeenCalledTimes(1)

    // 渲染层强制刷新（旧频道刚失效）：绕过间隔
    await mod.refreshSmallChannel(1, true)
    expect(auth.getServerChannels).toHaveBeenCalledTimes(2)
  })

  it('预览回包缺条（该频道没回）：未读保留，不清零', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    auth.getRoomLastMessages.mockResolvedValue([])
    await runTick(auth, mod)
    await settle()
    expect(mod.getState().total).toBe(2)
  })

  it('频道停更导致触发锚冻结：久未探测的未读补探一次，空页即归零', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 预览键不变：普通轮次不拉列表，未读不增长
    const probeCalls = auth.getRoomMessages.mock.calls.length
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages.mock.calls.length).toBe(probeCalls)
    expect(mod.getState().total).toBe(2)

    // 超过补探间隔：强拉一次列表；频道已无内容 → 空页让冻结的计数自然归零
    clock += 31 * 60 * 1000
    auth.getRoomMessages.mockResolvedValue({ messages: [], nextTime: 0 })
    await runTick(auth, mod)
    await vi.waitFor(() => expect(auth.getRoomMessages).toHaveBeenCalledTimes(probeCalls + 1))
    mod.stopPocketUnread()
    await settle()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('限流、服务端错误和断网不计入频道失效次数，不清除已有未读', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k3'))
    auth.getRoomMessages
      .mockRejectedValueOnce(new Error('接口异常（HTTP 429）'))
      .mockRejectedValueOnce(new Error('接口异常（HTTP 503）'))
      .mockRejectedValueOnce(Object.assign(new Error('断网'), { networkError: true }))
    for (let i = 0; i < 3; i++)
      await runTick(auth, mod)
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(5)
    expect(mod.getState().total).toBe(1)
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
  })

  it('大房间频道连续探测失败：达上限即作废重解析，未读不再冻结在死频道上', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 频道失效：每轮预览键都变（保证每轮都探测），列表一直失败
    auth.getRoomMessages.mockRejectedValue(new Error('频道不存在'))
    for (let round = 0; round < 3; round += 1) {
      auth.getRoomLastMessages.mockResolvedValue(lastOf(`k${round + 3}`))
      await runTick(auth, mod)
      await settle()
    }
    // 第 3 次失败：作废频道归属，旧频道的未读一并清掉
    expect(mod.getState().total).toBe(0)

    // 空占位 resolvedAt=0：下一轮立即重新解析，不必等占位 TTL
    await runTick(auth, mod)
    await vi.waitFor(() => expect(auth.getRoomChannel).toHaveBeenCalledTimes(2))
    mod.stopPocketUnread()
  })

  it('暂无权限访问频道：进入 30 分钟冷却、不计入连续失败作废，到期后自动恢复探测', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockRejectedValue(new Error('暂无权限访问该频道'))

    // 第 1 轮触发探测并进入 30 分钟冷却
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)

    // 冷却期内即使预览键变化也不重复探测
    clock += 10 * 60 * 1000
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    await runTick(auth, mod)
    await settle()
    clock += 19 * 60 * 1000
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k3'))
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)

    // 冷却到期自动重试；连续 4 次暂无权限也不作废大房间
    for (let round = 0; round < 3; round += 1) {
      clock += 31 * 60 * 1000
      auth.getRoomLastMessages.mockResolvedValue(lastOf(`k${round + 4}`))
      await runTick(auth, mod)
      await settle()
    }
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(4)
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf-8')) as {
      channels: Record<string, { channelId: string, failCount?: number }>
    }
    expect(persisted.channels['1']).toMatchObject({ channelId: 'c1' })
    expect(persisted.channels['1'].failCount).toBeUndefined()

    clock += 31 * 60 * 1000
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k7'))
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(5)
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })
  })

  it('暂无权限冷却日志只输出单行消息，不带 Error 堆栈', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockRejectedValue(new Error('暂无权限访问该频道'))

    await runTick(auth, mod)
    await settle()
    const call = loggerMock.debug.mock.calls.find(([message]) => String(message).includes('暂无权限访问频道，进入冷却'))
    expect(call).toBeTruthy()
    expect(call?.[2]).toBe('暂无权限访问该频道')
    expect(call?.[2]).not.toBeInstanceOf(Error)
  })

  it('门禁拒绝探测：同样进入 30 分钟冷却、不计入连续失败，切号清空冷却', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    // 真实消息接口只回业务文案（不再挂 Error.cause），门禁拒绝按文案识别
    auth.getRoomMessages.mockRejectedValue(new Error('赠送鸡腿后可查看'))

    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)

    // 冷却期内跳过探测，不作废大房间频道
    clock += 10 * 60 * 1000
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)

    // 切号清空账号状态时一并清除冷却，新账号可立即探测
    mod.clearAccountUnread()
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
  })

  it('带 ROOM_ACCESS_DENIED 错误码的 403 即使文案不含关键字也进入冷却', async () => {
    const { ROOM_ACCESS_DENIED_CODE } = await import('@common/pocket-room-access')
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    const denied = Object.assign(new Error('获取房间消息失败'), { code: ROOM_ACCESS_DENIED_CODE, status: 403 })
    auth.getRoomMessages.mockRejectedValue(denied)

    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)

    clock += 10 * 60 * 1000
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
  })

  it('实时解析出不同频道（成员换房 / 房间重建）：旧频道未读清掉，改挂新频道', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 同一频道：无副作用、不广播
    const before = broadcasts.length
    mod.reconcileRoomChannel(1, { serverId: 's1', channelId: 'c1' })
    expect(broadcasts.length).toBe(before)
    expect(mod.getState().total).toBe(2)

    // 换房：旧频道还能读历史消息（探测不失败），未读不能一直算在它头上
    mod.reconcileRoomChannel(1, { serverId: 's1', channelId: 'c2' })
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
    expect(broadcasts.at(-1)).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 未登记成员（未关注 / 临时房间）：没有可校正缓存，不写盘也不广播
    const quiet = broadcasts.length
    mod.reconcileRoomChannel(999, { serverId: 's9', channelId: 'c9' })
    expect(broadcasts.length).toBe(quiet)
  })

  it('有效频道按 TTL 复核归属：零未读换房也能自愈，未读从此改挂新频道', async () => {
    // 持久化 store：成员 1 的 c1 已过复核间隔（不复核则零未读房间永远轮不到校正）
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() - 61 * 60 * 1000 } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    // 该 server 下没有暗号频道：room/info 正常回包
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'c1', serverId: 's1', ownerId: 0 }))
    // server/jump 才是权威：成员已换到 c2
    auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c2' })

    await runTick(auth, mod)
    await settle()

    // 缓存已校正到 c2；复核成功后 resolvedAt 顺延，不每轮重打 jump
    await expect(mod.getRoomChannelsBatch([1])).resolves.toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c2' } },
    ])
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)

    // 新频道来新消息：首见锚定（换房前的历史不算未读）
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2', 'c2'))
    await runTick(auth, mod)
    await settle()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })

    // 再来的消息计入未读：已挂在新频道下并按成员聚合下发
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k3', 'c2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    await settle()
    expect(mod.getState().rooms['1']).toMatchObject({ count: 2, bigCount: 2 })
    expect(broadcasts.at(-1)).toMatchObject({ rooms: { 1: { count: 2, bigCount: 2 } } })
  })

  it('归属复核失败：旧有效频道与未读保留，且不会每轮重试', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() - 61 * 60 * 1000 } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'c1', serverId: 's1', ownerId: 0 }))
    // 接口抖动：复核失败保留旧缓存，进入独立退避
    auth.getRoomChannel.mockRejectedValue(new Error('接口异常（HTTP 500）'))

    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
    // 旧的有效频道原样保留（不因复核失败被置空占位）
    await expect(mod.getRoomChannelsBatch([1])).resolves.toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c1' } },
    ])

    // 下一轮有新消息：未读照常累积在旧频道上，且复核不会每轮重试
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2', 'c1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    await settle()
    expect(mod.getState().rooms['1']).toMatchObject({ count: 2 })
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
  })

  it.each([
    { minutes: 10, retryAfterMs: 0, wait: 5 },
    { minutes: 61, retryAfterMs: 0, wait: 5 },
    { minutes: 61, retryAfterMs: 12 * 60_000, wait: 12 },
    { minutes: 61, retryAfterMs: Number.MAX_SAFE_INTEGER, wait: 60 },
  ])('补探归属临时故障独立退避，避免同轮重复 jump（已解析 $minutes 分钟，等待 $wait 分钟）', async ({ minutes, retryAfterMs, wait }) => {
    const { mod, auth } = await freshModule()
    const resolvedAt = Date.now() - minutes * 60_000
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt } },
      seenKeys: { c1: 'k1' },
      readMarks: { c1: { msgTime: 999_000, msgIdServer: 'm1' } },
      unreadChannels: { c1: { count: 1, latestTime: 1_000_000 } },
    })
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    auth.getRoomChannel.mockRejectedValueOnce(Object.assign(new Error('接口异常（HTTP 429）'), { retryAfterMs }))
      .mockRejectedValueOnce(new Error('网络错误'))
    const { store } = await import('../src/main/pocket48/pocket-unread-store')
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(wait * 60_000 - 1)
      expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
      expect(store().channels['1'].resolvedAt).toBe(resolvedAt)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(auth.getRoomChannel).toHaveBeenCalledTimes(2)
      expect(store().channels['1'].resolvedAt).toBe(resolvedAt)
      await vi.advanceTimersByTimeAsync(1)
      expect(auth.getRoomChannel).toHaveBeenCalledTimes(3)
      expect(store().channels['1'].resolvedAt).toBe(Date.now())
      expect(mod.getState().total).toBe(1)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('补探已校验的频道不在同轮复核重复 jump：未变化时顺延 resolvedAt', async () => {
    // 两条通道同时命中：有未读且久未探测（stale 30min）+ resolvedAt 早于 1h
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() - 61 * 60 * 1000 } },
      seenKeys: { c1: 'k1' },
      unreadChannels: { c1: { count: 2, latestTime: 999_000 } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1', 'c1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1', 'm2', 'm3'))
    // 权威解析与缓存一致：补探走「无变化」提前返回，不推进 resolvedAt
    auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c1' })

    await runTick(auth, mod)
    await settle()
    // 补探只跑一次；复核因 resolvedAt 已顺延不再 jump
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)

    // 再跑一轮：补探闸门（30min）与复核闸门（1h）均不再命中
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
  })

  it('房间已关闭（解析回空频道）：频道缓存与未读一并清掉，不留点不掉的红点', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    mod.reconcileRoomChannel(1, { serverId: '', channelId: '' })
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
    expect(broadcasts.at(-1)).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('未登录清空未读并广播；重新登录按首见重新锚定', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 彻底未登录（凭证不存在）：清空并广播
    auth.getToken.mockReturnValue('')
    mod.startPocketUnread()
    await vi.waitFor(() => expect(broadcasts.at(-1)).toMatchObject({ rooms: {}, total: 0, closedChannels: [] }))
    await settle()
    mod.stopPocketUnread()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 重新登录：账号相关状态已随登出清空，重新走首见锚定，不补回登出前未读
    auth.getToken.mockReturnValue('tok')
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    await settle()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('clearAccountUnread 即刻清空并广播归零，不等下一轮检测；无变化时静默', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 登出 / token 失效由 IPC 层直接调用：不跑 tick 也立即清空 + 广播
    // （凭证失效后 tick 会因 token 无效整轮冻结，永远走不到未登录分支）
    broadcasts = []
    mod.clearAccountUnread()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
    expect(broadcasts.at(-1)).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 已空再调不广播（并发失效报错时幂等）
    broadcasts = []
    mod.clearAccountUnread()
    expect(broadcasts).toEqual([])
  })

  it('切号时丢弃旧轮询的预览，新一轮正常发布当前账号预览', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('old'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    const discovery = Promise.withResolvers<unknown>()
    auth.getServerChannels.mockReturnValueOnce(discovery.promise)

    mod.startPocketUnread()
    try {
      await vi.waitFor(() => expect(auth.getServerChannels).toHaveBeenCalledTimes(1))
      auth.getToken.mockReturnValue('new-account')
      mod.clearAccountUnread()
      // HTTP 层已经拒绝旧请求，轮询仍须丢弃此前收到的预览。
      discovery.reject(new Error('登录状态已变更，请重试'))
      await settle()
      expect(mod.getState().previews).toEqual([])
      expect(broadcasts.flatMap(state => state.previews ?? [])).toEqual([])
    }
    finally {
      mod.stopPocketUnread()
    }

    auth.getRoomLastMessages.mockResolvedValue(lastOf('new').map(preview => ({ ...preview, msgContent: '新账号预览' })))
    await runTick(auth, mod)
    expect(mod.getState().previews).toMatchObject([{ msgContent: '新账号预览' }])
  })

  it('切号后到达的旧轮询消息不会重新建立已读水位', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('old'))
    const probe = Promise.withResolvers<ReturnType<typeof pageOf>>()
    auth.getRoomMessages.mockReturnValueOnce(probe.promise)

    mod.startPocketUnread()
    try {
      await vi.waitFor(() => expect(auth.getRoomMessages).toHaveBeenCalledTimes(1))
      auth.getToken.mockReturnValue('new-account')
      mod.clearAccountUnread()
      probe.resolve(pageOf('old-message'))
      await settle()
      expect(await mod.markRead(1)).toBeNull()
    }
    finally {
      mod.stopPocketUnread()
    }
  })

  it('取关成员：未读与水位一并清理并广播；重新关注后首见重新锚定', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 取关：房间已不在列表，markRead 无从触发——未读必须随缓存一并清理并广播
    auth.getFollowedIds.mockResolvedValue([])
    mod.startPocketUnread()
    await vi.waitFor(() => expect(broadcasts.at(-1)).toMatchObject({ rooms: {}, total: 0, closedChannels: [] }))
    await settle()
    mod.stopPocketUnread()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 重新关注：频道缓存与水位已清，首轮重新解析 + 重新锚定，历史不算未读
    auth.getFollowedIds.mockResolvedValue([1])
    auth.getRoomMessages.mockResolvedValue(pageOf('m4', 'm3', 'm2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(auth.getRoomChannel).toHaveBeenCalledTimes(2))
    await settle()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('屏蔽成员：剔除出检测范围，未读与频道缓存按取关同一条路径清理', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 屏蔽：账号关注仍在（关注与屏蔽正交），检测范围剔除该成员并清零未读
    blockedIds = [1]
    mod.startPocketUnread()
    await vi.waitFor(() => expect(broadcasts.at(-1)).toMatchObject({ rooms: {}, total: 0, closedChannels: [] }))
    await settle()
    mod.stopPocketUnread()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 解除屏蔽：频道缓存已清，重新解析 + 重新锚定，历史不算未读
    blockedIds = []
    auth.getRoomMessages.mockResolvedValue(pageOf('m4', 'm3', 'm2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(auth.getRoomChannel).toHaveBeenCalledTimes(2))
    await settle()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
  })

  it('仅本地关注的成员同样参与轮询：解析大房间、发现小房间、消息计入未读', async () => {
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    // 口袋关注只有 1；2 只在本地关注（房间页照样显示他）
    auth.getFollowedIds.mockResolvedValue([1])
    localFollowedIds = [1, 2]
    auth.getRoomChannel.mockImplementation(async (userId: number) => (userId === 2
      ? { serverId: 's2', channelId: 'c2' }
      : { serverId: 's1', channelId: 'c1' }))
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k1', 'c2', 's2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.getServerChannels.mockImplementation(async (serverId: string) => (serverId === 's2'
      ? [{ channelId: 'c2', channelName: '大房间' }, { channelId: 'c2s', channelName: '暗号房' }]
      : [{ channelId: 'c1', channelName: '大房间' }]))
    // 该 server 下多余频道被暗号拦下 = 小房间
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号是什么"}'))

    await runTick(auth, mod)
    await settle()

    // 并集去重：两人各解析一次
    expect(auth.getRoomChannel.mock.calls.map(call => call[0]).sort()).toEqual([1, 2])
    expect(mod.getSmallChannel(2)).toMatchObject({ serverId: 's2', channelId: 'c2s' })

    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2', 'c2', 's2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    await settle()
    expect(mod.getState().rooms['2']).toMatchObject({ count: 2 })
  })

  it('本地关注同样受屏蔽约束：被屏蔽的成员不解析、不计未读', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    // 1 是口袋关注（被屏蔽），2 只在本地关注 → 名单里只剩 2
    localFollowedIds = [1, 2]
    blockedIds = [1]
    await runTick(auth, mod)
    await settle()
    expect(auth.getRoomChannel.mock.calls.map(call => call[0])).toEqual([2])
  })

  it('未读快照与已读水位随持久化文件跨会话保留（重启不丢、也不误判未读）', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    expect(mod.getState().total).toBe(2)

    // 同一 userData 目录、全新模块实例 = 模拟重启：未读与水位都从盘上恢复
    const { mod: restarted, auth: restartedAuth } = await freshModule()
    expect(restarted.getState().rooms['1']).toMatchObject({ count: 2 })
    restartedAuth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    // 同一页不因重启被重计（水位已落盘）
    await runTick(restartedAuth, restarted)
    expect(restarted.getState().rooms['1'].count).toBe(2)
  })

  it('未归属频道自愈：room/info 反查房主补全归属表，下一轮开始计数', async () => {
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1, 2])
    // 成员 2 频道解析失败（空占位），其房间 c2 只出现在 lastMsgList 回包里
    auth.getRoomChannel.mockImplementation(async (userId: number) =>
      userId === 1 ? { serverId: 's1', channelId: 'c1' } : { serverId: 's1', channelId: '' })
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k1', 'c2'))
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'c2', serverId: 's1', ownerId: 2 }))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))

    // 第 1 轮：c2 无法归属 → 自愈反查补进归属表（不探测）
    await runTick(auth, mod)
    await vi.waitFor(() => expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(1))
    mod.stopPocketUnread()
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    // 第 2 轮：c2 已归属 → 首见锚定，不再反查
    await runTick(auth, mod)
    expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(1)
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })

    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2', 'c2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().total).toBe(2))
    mod.stopPocketUnread()
    expect(mod.getState().rooms['2']).toMatchObject({ count: 2 })
  })

  it('heal 不会把小房间/非聊天频道补成大房间归属', async () => {
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1, 2])
    auth.getRoomChannel.mockImplementation(async (userId: number) =>
      userId === 1 ? { serverId: 's1', channelId: 'c1' } : { serverId: 's1', channelId: '' })
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k1', 'c2'))
    auth.inspectRoomChannel.mockResolvedValue(okState({
      channelId: 'c2',
      serverId: 's1',
      ownerId: 2,
      channelName: '小房间',
      functionType: 'CHAT_CHANNEL',
      channelPocketType: 1,
      serverType: 1,
    }))

    await runTick(auth, mod)
    await settle()
    mod.stopPocketUnread()

    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      channels: Record<string, { channelId: string }>
      roomOwners: Record<string, { ownerId: number, channelPocketType?: number, channelName?: string }>
    }
    expect(persisted.channels['2']?.channelId).toBe('')
    expect(persisted.roomOwners.c2).toMatchObject({
      ownerId: 2,
      channelPocketType: 1,
      channelName: '小房间',
    })
  })
})

/** 预览回包：当前频道 + 一个未归属的旧频道（关房前的留言频道） */
function lastWithArchive(serverId = 's1') {
  return [
    ...lastOf('k1', 'c1', serverId),
    { channelId: 'c-old', serverId, starName: '成员', msgContent: '告别', msgKey: 'k2', msgTime: 0, unreadCount: null },
  ]
}

describe('pocket-unread（关闭频道分类）', () => {
  /** 未归属频道的反查：默认正常回包，指定频道抛错 */
  function stubOwner(auth: AuthMock, failures: Record<string, string>) {
    auth.inspectRoomChannel.mockImplementation(async (channelId: string) => {
      const reason = failures[channelId]
      if (reason) {
        if (reason.includes('频道不存在'))
          return missingState(reason)
        return gatedState(reason)
      }
      return okState({ channelId, serverId: 's1', ownerId: 0 })
    })
  }

  it('room/info 报「房间关闭中」：登记历史频道并随快照广播', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastWithArchive())
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    stubOwner(auth, { 'c-old': '房间关闭中' })

    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().closedChannels).toHaveLength(1))

    expect(mod.getState().closedChannels).toEqual([{ channelId: 'c-old', serverId: 's1' }])
    expect(broadcasts.at(-1)).toMatchObject({ closedChannels: [{ channelId: 'c-old', serverId: 's1' }] })
  })

  it('「频道不存在」与回包没给 serverId 的关闭频道都不登记', async () => {
    const { mod, auth } = await freshModule()
    const last = [
      ...lastWithArchive(),
      { channelId: 'c-no-server', serverId: '', starName: '成员', msgContent: '告别', msgKey: 'k3', msgTime: 0, unreadCount: null },
    ]
    stubOnline(auth, last)
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    stubOwner(auth, { 'c-old': '频道不存在', 'c-no-server': '房间关闭中' })

    await runTick(auth, mod)
    await settle()

    expect(mod.getState().closedChannels).toEqual([])
  })

  it('关闭频道在 TTL 内不重复反查', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastWithArchive())
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    stubOwner(auth, { 'c-old': '房间关闭中' })

    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().closedChannels).toHaveLength(1))
    const ownerCalls = () => auth.inspectRoomChannel.mock.calls.filter(([cid]) => cid === 'c-old').length
    expect(ownerCalls()).toBe(1)

    await runTick(auth, mod)
    await settle()
    expect(ownerCalls()).toBe(1)
  })

  it('房间重开：TTL 后复核反查成功，关闭记录从快照消失', async () => {
    const realNow = Date.now
    let offset = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastWithArchive())
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.inspectRoomChannel.mockImplementation(async (channelId: string) => {
      if (channelId === 'c-old' && offset === 0)
        return gatedState('房间关闭中')
      return okState({ channelId, serverId: 's1', ownerId: 1 })
    })

    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().closedChannels).toHaveLength(1))

    offset = 31 * 60 * 1000
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().closedChannels).toHaveLength(0))
  })

  it('旧频道已不在 lastMsgList：到期仍复核，仍在关闭则保留、已被删除则清掉', async () => {
    const realNow = Date.now
    let offset = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastWithArchive())
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    stubOwner(auth, { 'c-old': '房间关闭中' })

    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().closedChannels).toHaveLength(1))
    const ownerCalls = () => auth.inspectRoomChannel.mock.calls.filter(([cid]) => cid === 'c-old').length
    expect(ownerCalls()).toBe(1)

    // 房间重开换了新频道：c-old 不再出现在回包里，只能靠到期复核发现，否则标记永久残留
    stubOnline(auth, lastOf('k1', 'c1', 's1'))
    offset = 31 * 60 * 1000
    await runTick(auth, mod)
    await vi.waitFor(() => expect(ownerCalls()).toBe(2))
    expect(mod.getState().closedChannels).toHaveLength(1)

    // 复核报「频道不存在」= 旧频道已随重开删除，记录作废
    offset = 62 * 60 * 1000
    stubOwner(auth, { 'c-old': '频道不存在' })
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().closedChannels).toHaveLength(0))
  })

  it('同一 server 多个已关闭频道：快照按回包顺序排，不随探测完成顺序变', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, [
      ...lastOf('k1', 'c1', 's1'),
      { channelId: 'c-new', serverId: 's1', starName: '成员', msgContent: '我好啦！', msgKey: 'k2', msgTime: 0, unreadCount: null },
      { channelId: 'c-old', serverId: 's1', starName: '成员', msgContent: '[图片消息]', msgKey: 'k3', msgTime: 0, unreadCount: null },
    ])
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    // 靠前的频道故意慢返回：完成顺序与回包顺序相反，排序仍须按回包顺序
    auth.inspectRoomChannel.mockImplementation(async (channelId: string) => {
      if (channelId === 'c-new' || channelId === 'c-old') {
        if (channelId === 'c-new')
          await new Promise(resolve => setTimeout(resolve, 20))
        return gatedState('房间关闭中')
      }
      return okState({ channelId, serverId: 's1', ownerId: 0 })
    })

    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().closedChannels).toHaveLength(2))

    expect(mod.getState().closedChannels).toEqual([
      { channelId: 'c-new', serverId: 's1' },
      { channelId: 'c-old', serverId: 's1' },
    ])
  })
})

describe('pocket-unread / 预览随快照广播（渲染层左列镜像）', () => {
  it('检测轮把 lastMsgList 映射进快照；getState 与广播同源', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await settle()

    const expected = [{ channelId: 'c1', starName: '成员', msgContent: '正文', msgTime: 0, unreadCount: null }]
    expect(mod.getState().previews).toEqual(expected)
    expect(broadcasts.at(-1)?.previews).toEqual(expected)
  })

  it('身份键变化：预览更新并随下一次广播带出', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)

    auth.getRoomLastMessages.mockResolvedValue([{ ...lastOf('k2')[0], msgContent: '新正文' }])
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    await settle()

    expect(mod.getState().previews?.[0].msgContent).toBe('新正文')
    expect(broadcasts.at(-1)?.previews?.[0].msgContent).toBe('新正文')
  })

  it('登出：预览随账号状态清空（不能用 runTick——未登录轮不打预览接口）', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    expect(mod.getState().previews).toHaveLength(1)

    auth.getToken.mockReturnValue('')
    mod.startPocketUnread()
    await settle()
    mod.stopPocketUnread()
    expect(mod.getState().previews).toEqual([])
  })

  it('登出：只有预览、无任何未读水位时也广播清空（预览门控不依赖 hadAccountState）', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    // 探测全失败：channelId 不可归属 → 不写 seenKeys / readMarks / unreadChannels，
    // 只记下批量预览，构造「有预览、无账号状态」分支
    auth.getRoomLastMessages.mockResolvedValue([{
      channelId: 'orphan',
      serverId: 's1',
      starName: '成员',
      msgContent: '正文',
      msgKey: 'k1',
      msgTime: 0,
      unreadCount: null,
    }])
    await runTick(auth, mod)
    expect(mod.getState().previews).toHaveLength(1)

    broadcasts = []
    mod.clearAccountUnread()
    expect(mod.getState().previews).toEqual([])
    // 关键回归断言：hadAccountState 为假也要广播，让渲染层镜像归零
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts.at(-1)?.previews).toEqual([])
  })
})

describe('pocket-unread / 批量频道解析（getRoomChannelsBatch）', () => {
  it('缺失成员并发补解析并落盘：第二次调用不再打 jump', async () => {
    const { mod, auth } = await freshModule()
    auth.getRoomChannel.mockImplementation(async (userId: number) => ({ serverId: 's1', channelId: `c${userId}` }))

    const first = await mod.getRoomChannelsBatch([1, 2])
    expect(first).toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c1' } },
      { userId: 2, channel: { serverId: 's1', channelId: 'c2' } },
    ])
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(2)

    await mod.getRoomChannelsBatch([1, 2])
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(2)
  })

  it('子集调用不清理名单外成员的缓存（取关清理只归检测轮）', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod) // 成员 1 的频道 c1 已入缓存
    auth.getRoomChannel.mockImplementation(async (userId: number) => ({ serverId: 's1', channelId: `c${userId}` }))

    await mod.getRoomChannelsBatch([2]) // 只解析成员 2：成员 1 的缓存必须原样保留
    const callsBefore = auth.getRoomChannel.mock.calls.length
    const hit = await mod.getRoomChannelsBatch([1])
    expect(hit).toEqual([{ userId: 1, channel: { serverId: 's1', channelId: 'c1' } }])
    expect(auth.getRoomChannel.mock.calls.length).toBe(callsBefore)
  })

  it('部分失败：失败成员回空频道（调用方按无房间过滤），成功成员照常返回', async () => {
    const { mod, auth } = await freshModule()
    auth.getRoomChannel.mockImplementation(async (userId: number) => {
      if (userId === 2)
        throw new Error('频道解析失败')
      return { serverId: 's1', channelId: 'c1' }
    })

    await expect(mod.getRoomChannelsBatch([1, 2])).resolves.toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c1' } },
      { userId: 2, channel: { serverId: '', channelId: '' } },
    ])
  })

  it('全部失败才上抛（接口故障 ≠ 真的都没房间）', async () => {
    const { mod, auth } = await freshModule()
    auth.getRoomChannel.mockRejectedValue(new Error('频道解析失败'))
    await expect(mod.getRoomChannelsBatch([1, 2])).rejects.toThrow('频道解析失败')
  })

  it('名单里还有有效频道就不上抛：过期空占位解析失败只回空频道，整页不报错', async () => {
    // 成员 1 有效缓存；成员 2 是过期空占位（按 TTL 重试）——待解析全部失败
    writeUnread({
      channels: {
        1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() },
        2: { serverId: '', channelId: '', resolvedAt: Date.now() - 31 * 60 * 1000 },
      },
    })
    const { mod, auth } = await freshModule()
    auth.getRoomChannel.mockRejectedValue(new Error('接口异常（HTTP 500）'))

    await expect(mod.getRoomChannelsBatch([1, 2])).resolves.toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c1' } },
      { userId: 2, channel: { serverId: '', channelId: '' } },
    ])
    // 已缓存的有效频道不会被重解析
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
  })

  it('token 失效原样上抛（整页报「登录已过期」引导重登）', async () => {
    const { mod, auth } = await freshModule()
    auth.getRoomChannel.mockRejectedValue(new Error('登录已过期，请重新登录口袋48账号'))
    await expect(mod.getRoomChannelsBatch([1])).rejects.toThrow('登录已过期')
  })

  it('star-server 映射过滤无 server 的关注成员并写短 TTL 空占位，只对命中成员 jump', async () => {
    const { mod, auth } = await freshModule()
    auth.getStarServerMap.mockResolvedValue({ 1: 's1' })
    auth.getRoomChannel.mockResolvedValue({ serverId: 's1', channelId: 'c1' })

    await expect(mod.getRoomChannelsBatch([1, 2])).resolves.toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c1' } },
      { userId: 2, channel: { serverId: '', channelId: '' } },
    ])
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
    expect(auth.getRoomChannel).toHaveBeenCalledWith(1)
    expect(auth.getStarServerMap).toHaveBeenCalledTimes(1)

    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      channels: Record<string, { negativeSource?: string }>
    }
    expect(persisted.channels['2']?.negativeSource).toBe('star-map')

    await mod.getRoomChannelsBatch([1, 2])
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
    expect(auth.getStarServerMap).toHaveBeenCalledTimes(1)
  })

  it('star-map 空占位按短 TTL 重试：映射更新后能解析到新开的房间', async () => {
    writeUnread({
      channels: {
        2: { serverId: '', channelId: '', resolvedAt: Date.now() - 6 * 60 * 1000, negativeSource: 'star-map' },
      },
    })
    const { mod, auth } = await freshModule()
    auth.getStarServerMap.mockResolvedValue({ 2: 's2' })
    auth.getRoomChannel.mockResolvedValue({ serverId: 's2', channelId: 'c2' })

    await expect(mod.getRoomChannelsBatch([2])).resolves.toEqual([
      { userId: 2, channel: { serverId: 's2', channelId: 'c2' } },
    ])
    expect(auth.getRoomChannel).toHaveBeenCalledWith(2)
  })

  it('star-map 空占位到期续期不重复落盘，续期后短 TTL 内不再重查映射', async () => {
    const old = Date.now() - 6 * 60 * 1000
    writeUnread({
      channels: {
        2: { serverId: '', channelId: '', resolvedAt: old, negativeSource: 'star-map' },
      },
    })
    const { mod, auth } = await freshModule()
    auth.getStarServerMap.mockResolvedValue({ 1: 's1' })

    await expect(mod.getRoomChannelsBatch([2])).resolves.toEqual([
      { userId: 2, channel: { serverId: '', channelId: '' } },
    ])
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      channels: Record<string, { resolvedAt: number }>
    }
    expect(persisted.channels['2']?.resolvedAt).toBe(old)
    await mod.getRoomChannelsBatch([2])
    expect(auth.getStarServerMap).toHaveBeenCalledTimes(1)
  })

  it('映射过滤后候选全部失败且名单内无有效频道时仍上抛', async () => {
    const { mod, auth } = await freshModule()
    auth.getStarServerMap.mockResolvedValue({ 1: 's1' })
    auth.getRoomChannel.mockRejectedValue(new Error('jump 失败'))

    await expect(mod.getRoomChannelsBatch([1, 2])).rejects.toThrow('jump 失败')
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(1)
  })

  it('star-server 映射为空或失败时回退逐个 jump', async () => {
    const { mod, auth } = await freshModule()
    auth.getStarServerMap.mockImplementation(async () => {
      throw new Error('映射接口异常')
    })
    auth.getRoomChannel.mockImplementation(async (userId: number) => ({ serverId: 's1', channelId: `c${userId}` }))

    await expect(mod.getRoomChannelsBatch([1, 2])).resolves.toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c1' } },
      { userId: 2, channel: { serverId: 's1', channelId: 'c2' } },
    ])
    expect(auth.getRoomChannel).toHaveBeenCalledTimes(2)
  })

  it('star-server 映射登录过期原样上抛', async () => {
    const { mod, auth } = await freshModule()
    auth.getStarServerMap.mockImplementation(async () => {
      throw new Error('登录已过期，请重新登录口袋48账号')
    })
    await expect(mod.getRoomChannelsBatch([1])).rejects.toThrow('登录已过期')
    expect(auth.getRoomChannel).not.toHaveBeenCalled()
  })
})

describe('pocket-unread / 小房间候选过滤', () => {
  it('系统频道与已知非聊天频道跳过 room/info 探测，元数据缺失时保持探测', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'sys', channelName: '公告', type: 0 },
      { channelId: 'h5', channelName: '活动', type: 1, channelCustom: { channelFunctionType: 'H5_INFO' } },
      { channelId: 'ans', channelName: '问答', type: 1, channelCustom: { channelFunctionType: 'ANSWER_INFO' } },
      { channelId: 'cX', channelName: '小房间', type: 1, channelCustom: { channelFunctionType: 'CHAT_CHANNEL' } },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"596","question":"暗号"}'))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toEqual({ serverId: 's1', channelId: 'cX', channelName: '小房间' })
    expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(1)
    expect(auth.inspectRoomChannel).toHaveBeenCalledWith('cX')
  })

  it('频道元数据缺失时仍按原逻辑探测 room/info', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"596","question":"暗号"}'))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toEqual({ serverId: 's1', channelId: 'cX', channelName: '小房间' })
    expect(auth.inspectRoomChannel).toHaveBeenCalledWith('cX')
  })

  it('未知 channelFunctionType 不当作非聊天频道，仍探测 room/info', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'cUnknown', channelName: '新类型频道', type: 1, channelCustom: { channelFunctionType: 'SOME_NEW_TYPE' } },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"596","question":"暗号"}'))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toEqual({ serverId: 's1', channelId: 'cUnknown', channelName: '新类型频道' })
    expect(auth.inspectRoomChannel).toHaveBeenCalledWith('cUnknown')
  })

  it('多关注成员共用 server 且频道带 ownerId 时，各自发现自己的小房间', async () => {
    writeUnread({
      channels: {
        1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() },
        2: { serverId: 's1', channelId: 'c2', resolvedAt: Date.now() },
      },
    })
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间1' },
      { channelId: 'c2', channelName: '大房间2' },
      { channelId: 'cX', channelName: '小房间1', ownerId: 1 },
      { channelId: 'cY', channelName: '小房间2', ownerId: 2 },
      { channelId: 'cOther', channelName: '未关注', ownerId: 3 },
    ])
    auth.inspectRoomChannel.mockImplementation(async (channelId: string) => {
      if (channelId === 'cX' || channelId === 'cY')
        return gatedState('{"questionId":"9","question":"暗号"}')
      return okState({ channelId, serverId: 's1', ownerId: 3 })
    })

    await expect(mod.refreshSmallChannel(1, true)).resolves.toEqual({ serverId: 's1', channelId: 'cX', channelName: '小房间1' })
    expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(1)
    expect(auth.inspectRoomChannel).toHaveBeenCalledWith('cX')

    await expect(mod.refreshSmallChannel(2, true)).resolves.toEqual({ serverId: 's1', channelId: 'cY', channelName: '小房间2' })
    expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(2)
    expect(auth.inspectRoomChannel).toHaveBeenLastCalledWith('cY')
  })

  it('多关注成员共用 server 且频道缺 ownerId 时不猜测归属、不探测', async () => {
    writeUnread({
      channels: {
        1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() },
        2: { serverId: 's1', channelId: 'c2', resolvedAt: Date.now() },
      },
    })
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间1' },
      { channelId: 'c2', channelName: '大房间2' },
      { channelId: 'cX', channelName: '小房间' },
    ])
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"9","question":"暗号"}'))

    await expect(mod.refreshSmallChannel(1, true)).resolves.toBeNull()
    expect(auth.inspectRoomChannel).not.toHaveBeenCalled()
  })
})

describe('pocket-unread / 未归属频道自愈元数据过滤', () => {
  it('明确的「频道不存在」负缓存拉长到 6 小时：30 分钟后不再重查', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: clock } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [lastOf('k1', 'c1')[0], lastOf('kx', 'cGone')[0]])
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    auth.inspectRoomChannel.mockResolvedValue(missingState('频道不存在'))

    await runTick(auth, mod)
    await settle()
    expect(auth.inspectRoomChannel.mock.calls.filter(([cid]) => cid === 'cGone')).toHaveLength(1)
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8')) as {
      roomOwners: Record<string, { resolvedAt: number, expiresAt?: number }>
    }
    expect(persisted.roomOwners.cGone.expiresAt).toBeGreaterThan(persisted.roomOwners.cGone.resolvedAt + 5 * 60 * 60 * 1000)

    // 30 分钟后（旧默认 TTL）：明确负缓存仍有效，不重查
    clock += 31 * 60 * 1000
    await runTick(auth, mod)
    await settle()
    expect(auth.inspectRoomChannel.mock.calls.filter(([cid]) => cid === 'cGone')).toHaveLength(1)
  })

  it('未归属频道反查每轮最多 12 个，前一批全部失败仍会轮到后面的频道', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, Array.from({ length: 24 }, (_, i) => lastOf('k', `unknown-${i}`)[0]))
    auth.inspectRoomChannel.mockRejectedValue(new Error('网络错误'))
    await runTick(auth, mod)
    expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(12)
    await runTick(auth, mod)
    expect(new Set(auth.inspectRoomChannel.mock.calls.map(call => call[0])).size).toBe(24)
  })

  it('未归属频道的 server 元数据标明非聊天频道时，跳过 room/info 反查并记负缓存', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1])
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k1', 'sys', 's1'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c1', channelName: '大房间' },
      { channelId: 'sys', channelName: '公告', type: 0 },
    ])
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'sys', serverId: 's1', ownerId: 1 }))

    await runTick(auth, mod)
    await settle()
    expect(auth.inspectRoomChannel).not.toHaveBeenCalled()
    const serverChannelsCalls = auth.getServerChannels.mock.calls.length

    // 第二轮：负缓存生效，不再为 sys 拉元数据 / 反查
    await runTick(auth, mod)
    await settle()
    expect(auth.inspectRoomChannel).not.toHaveBeenCalled()
    expect(auth.getServerChannels).toHaveBeenCalledTimes(serverChannelsCalls)
  })

  it('未归属频道的元数据拉取失败时回退逐个 room/info 反查', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([1])
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k1', 'cUnknown', 's1'))
    auth.getServerChannels.mockRejectedValue(new Error('服务端频道列表失败'))
    auth.inspectRoomChannel.mockResolvedValue(okState({ channelId: 'cUnknown', serverId: 's1', ownerId: 1 }))

    await runTick(auth, mod)
    await vi.waitFor(() => expect(auth.inspectRoomChannel).toHaveBeenCalledWith('cUnknown'))
  })
})

describe('pocket-unread / 并发竞态与快照比对', () => {
  it('探测在途期间调用 markRead 时，过期回包不会让已读角标复活', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await settle()

    // 下一轮探测返回 1 条新未读，先挂起 getRoomMessages 模拟网络在途
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    let resolveProbe!: (value: ReturnType<typeof pageOf>) => void
    auth.getRoomMessages.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProbe = resolve
    }))

    // 先写入 1 条已有未读，随后启动一轮探测并在探测在途期间 markRead
    const tickPromise = runTick(auth, mod)
    await vi.waitFor(() => expect(resolveProbe).toBeTypeOf('function'))

    // 用户此刻进房标已读：markEpoch 递增
    await mod.markRead(1, 'room')
    // 随后过期探测回包到达，带着基于旧水位算出的新消息
    resolveProbe(pageOf('m2', 'm1'))
    await tickPromise
    await settle()

    expect(mod.getState().rooms['1']).toBeUndefined()
    expect(mod.getState().total).toBe(0)
  })
})

describe('pocket-unread / 多账号未读隔离', () => {
  it('切换账号：各自未读文件独立，切回后恢复原账号未读', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    // 等首轮锚定完成再切下一轮，避免首轮在途时吃掉第二轮的 mock
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(unreadFile('acc-test'), 'utf8')).seenKeys.c1).toBe('k1'))

    // 产生 1 条未读并落盘到当前账号
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().rooms['1']).toMatchObject({ count: 1 }))
    expect(fs.existsSync(unreadFile('acc-test'))).toBe(true)

    // 切到另一账号：内存快照为空，上一账号的未读不可见
    auth.getAuthState.mockReturnValue({ accountId: 'acc-other', loggedIn: true })
    mod.setActiveAccount('acc-other')
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(fs.existsSync(unreadFile('acc-other'))).toBe(true))
    // 新账号首见频道锚定，不继承旧账号未读
    expect(mod.getState().rooms['1']).toBeUndefined()
    expect(fs.existsSync(unreadFile('acc-other'))).toBe(true)

    // 切回原账号：未读从各自文件恢复
    auth.getAuthState.mockReturnValue({ accountId: 'acc-test', loggedIn: true })
    mod.setActiveAccount('acc-test')
    expect(mod.getState().rooms['1']).toMatchObject({ count: 1 })
  })

  it('未登录（accountId 为空）：不读写磁盘，快照为空且广播归零', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await settle()
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    await settle()
    const before = fs.existsSync(unreadFile('acc-test'))

    auth.getAuthState.mockReturnValue({ accountId: '', loggedIn: false })
    mod.setActiveAccount(null)
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })
    auth.getToken.mockReturnValue('')
    const quiet = broadcasts.length
    mod.clearAccountUnread()
    // 未登录清空不改磁盘：原账号文件仍在
    expect(fs.existsSync(unreadFile('acc-test'))).toBe(before)
    expect(broadcasts.length).toBeGreaterThanOrEqual(quiet)
  })

  it('旧版单文件 pocket48-unread.json 迁移到首个激活账号文件并删除旧文件', async () => {
    const legacyPath = path.join(tmpUserData, 'pocket48-unread.json')
    fs.writeFileSync(legacyPath, JSON.stringify({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
    }))
    const { mod, auth } = await freshModule()
    mod.setActiveAccount('acc-test')
    await expect(mod.getRoomChannelsBatch([1])).resolves.toEqual([
      { userId: 1, channel: { serverId: 's1', channelId: 'c1' } },
    ])
    expect(fs.existsSync(legacyPath)).toBe(false)
    expect(fs.existsSync(unreadFile('acc-test'))).toBe(true)
    expect(auth.getAuthState).toBeDefined()
  })

  it('同一 accountId 强制重置（同账号换 token）：重新加载文件并广播', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(fs.existsSync(unreadFile('acc-test'))).toBe(true))

    const broadcastsBefore = broadcasts.length
    mod.setActiveAccount('acc-test')
    expect(broadcasts.length).toBe(broadcastsBefore)

    mod.setActiveAccount('acc-test', true)
    expect(broadcasts.length).toBeGreaterThan(broadcastsBefore)
    // 文件仍按账号保留，只是运行时状态作废后重新挂载
    expect(fs.existsSync(unreadFile('acc-test'))).toBe(true)
  })

  it('同一 accountId 换身份（大/小号原地切换）：清未读 / 水位 / 触发锚，保留频道缓存', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: 1 } },
      smallChannels: {},
      roomOwners: { 1: { channelId: 'c1', serverId: 's1', ownerId: 1, resolvedAt: 1 } },
      unread: { 1: { userId: 1, count: 2, latestTime: 10 } },
      unreadChannels: { c1: { count: 2, latestTime: 10 } },
      readMarks: { c1: { msgTime: 5, msgIdServer: 'm1' } },
      seenKeys: { c1: 'k1' },
    }, 'acc-test')
    const { mod } = await freshModule()

    mod.setActiveAccount('acc-test', true, true)
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })
    const persisted = JSON.parse(fs.readFileSync(unreadFile('acc-test'), 'utf8'))
    expect(persisted.channels).toMatchObject({ 1: { serverId: 's1', channelId: 'c1' } })
    expect(persisted.unread).toEqual({})
    expect(persisted.unreadChannels).toEqual({})
    expect(persisted.readMarks).toEqual({})
    expect(persisted.seenKeys).toEqual({})
  })

  it('移除账号后删除对应未读文件，且不影响当前账号', async () => {
    const { mod, auth } = await freshModule()
    writeUnread({ channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: 1 } } }, 'acc-test')
    writeUnread({ channels: { 2: { serverId: 's2', channelId: 'c2', resolvedAt: 1 } } }, 'acc-other')
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(fs.existsSync(unreadFile('acc-test'))).toBe(true))

    mod.removeAccountUnread('acc-other')
    expect(fs.existsSync(unreadFile('acc-other'))).toBe(false)
    expect(fs.existsSync(unreadFile('acc-test'))).toBe(true)
    expect(mod.getState().total).toBeTypeOf('number')
  })

  it('未登录但凭证残留 accountId 时不挂载账号未读文件', async () => {
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } },
      unread: { 1: { userId: 1, count: 3, latestTime: 10 } },
    }, 'acc-test')
    const { mod, auth } = await freshModule()
    auth.getAuthState.mockReturnValue({ accountId: 'acc-test', loggedIn: false })
    auth.getToken.mockReturnValue('')
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })
    expect(fs.existsSync(unreadFile('acc-test'))).toBe(true)
  })
})

describe('pocket-unread / 绑定大小号的提醒隔离', () => {
  const main = '9007199254740992'
  const alt = '9007199254740993'
  const original = { 1: { room: true, live: true, small: true } }

  async function session(initial = main) {
    const { mod, auth } = await freshModule()
    let current = initial
    let savedAt = 100
    const identify = () => auth.getAuthState.mockReturnValue({ accountId: 'acc-test', loggedIn: true, userId: current, savedAt })
    identify()
    function switchTo(userId: string, sameSession = false) {
      const previousUserId = current
      current = userId
      if (!sameSession)
        savedAt++
      identify()
      mod.setActiveAccount('acc-test', true, true, { previousUserId, sameSession })
    }
    return { mod, auth, switchTo }
  }

  it('首次读取前直接切号也能迁移旧开关，重启、切回和关闭最后一项都互不影响', async () => {
    writeUnread({ alerts: original })
    const first = await session()
    first.switchTo(alt)
    expect(first.mod.getState().alerts).toBeUndefined()
    expect(first.mod.getRoomAlertMembers()).toEqual([])
    const liveOnly = { room: false, live: true }
    await first.mod.setRoomAlerts(1, liveOnly)
    const { mod, switchTo } = await session(alt)
    expect(mod.getState().alerts).toEqual({ 1: liveOnly })
    switchTo(main)
    expect(mod.getState().alerts).toEqual(original)
    expect(mod.getState()).not.toHaveProperty('alertsByUserId')
    await mod.setRoomAlerts(1, { room: false, live: false })
    switchTo(alt)
    expect(mod.getState().alerts).toEqual({ 1: liveOnly })
    switchTo(main)
    expect(mod.getState().alerts).toBeUndefined()
  })

  it('小号取关清掉共享频道缓存后，大号仍可独立保留和清理提醒', async () => {
    writeUnread({ alerts: original, channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } } })
    const { mod, auth, switchTo } = await session()
    expect(mod.getState().alerts).toEqual(original)
    switchTo(alt)
    await mod.setRoomAlerts(1, { room: true, live: false })
    auth.getToken.mockReturnValue('tok')
    auth.getFollowedIds.mockResolvedValue([])
    async function syncUnfollow() {
      mod.startPocketUnread()
      try {
        await vi.waitFor(() => expect(mod.getState().alerts).toBeUndefined())
      }
      finally {
        mod.stopPocketUnread()
      }
    }
    await syncUnfollow()
    switchTo(main)
    expect(mod.getState().alerts).toEqual(original)
    await syncUnfollow()
    switchTo(alt)
    expect(mod.getState().alerts).toBeUndefined()
  })

  it.each([true, false])('首次登录缺少用户 ID，只有原会话补齐身份才能继承开关（同会话：%s）', async (sameSession) => {
    const { mod, switchTo } = await session('')
    await mod.setRoomAlerts(1, { room: true, live: false })
    switchTo(main, sameSession)
    expect(mod.getState().alerts).toEqual(sameSession ? { 1: { room: true, live: false } } : undefined)
  })

  it('切换身份后旧的小房间权限回包不能写入任何一方的设置', async () => {
    writeUnread({ alerts: original, smallChannels: { 2: { serverId: 's1', channelId: 'c2', resolvedAt: Date.now() } } })
    const { mod, auth, switchTo } = await session()
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    auth.hasSessionRoomAccess.mockReturnValue(false)
    const page = Promise.withResolvers<ReturnType<typeof pageOf>>()
    auth.getRoomMessages.mockReturnValueOnce(page.promise)
    const enabling = mod.setRoomAlerts(2, { room: false, live: false, small: true })
    switchTo(alt)
    page.resolve(pageOf('old'))
    await expect(enabling).rejects.toThrow('已变化')
    expect(mod.getState().alerts).toBeUndefined()
    switchTo(main)
    expect(mod.getState().alerts).toEqual(original)
  })

  it('游客和重登保留设置，移除账号清理主文件与备份', async () => {
    writeUnread({ alerts: original })
    const { mod, auth } = await session()
    expect(mod.getState().alerts).toEqual(original)
    auth.getAuthState.mockReturnValue({ accountId: '', loggedIn: false, userId: '' })
    mod.setActiveAccount(null, true)
    expect(mod.getState().alerts).toBeUndefined()
    auth.getAuthState.mockReturnValue({ accountId: 'acc-test', loggedIn: true, userId: main })
    mod.setActiveAccount('acc-test', true)
    expect(mod.getState().alerts).toEqual(original)
    expect(fs.existsSync(`${unreadFile()}.bak`)).toBe(true)
    auth.getAuthState.mockReturnValue({ accountId: '', loggedIn: false, userId: '' })
    mod.setActiveAccount(null, true)
    mod.removeAccountUnread('acc-test')
    expect(fs.existsSync(unreadFile())).toBe(false)
    expect(fs.existsSync(`${unreadFile()}.bak`)).toBe(false)
  })
})

describe('pocket-unread / 一键已读', () => {
  it('一次清掉所有房间的大小频道，只广播一次，并按频道把水位推到当下', async () => {
    writeUnread({
      channels: {
        1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() },
        2: { serverId: 's2', channelId: 'c2', resolvedAt: Date.now() },
      },
      smallChannels: { 1: { serverId: 's1', channelId: 'cX', resolvedAt: Date.now() } },
      unreadChannels: {
        c1: { count: 2, latestTime: 1_000_000 },
        cX: { count: 1, latestTime: 1_000_000 },
        c2: { count: 2, latestTime: 1_000_000 },
      },
      readMarks: {
        c1: { msgTime: 998_000, msgIdServer: 'm1' },
        cX: { msgTime: 999_000, msgIdServer: 'm2' },
        c2: { msgTime: 998_000, msgIdServer: 'm1' },
      },
      unread: {
        1: { count: 3, bigCount: 2, smallCount: 1, latestTime: 1_000_000 },
        2: { count: 2, bigCount: 2, smallCount: 0, latestTime: 1_000_000 },
      },
    })
    const { mod, auth } = await freshModule()
    expect(mod.getState()).toMatchObject({
      total: 5,
      rooms: {
        1: { count: 3, bigCount: 2, smallCount: 1 },
        2: { count: 2, bigCount: 2, smallCount: 0 },
      },
    })
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))

    broadcasts = []
    await expect(mod.markAllRead()).resolves.toEqual({ rooms: 2, channels: 3 })

    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0, closedChannels: [] })
    // 清零即时只广播一次（不是每个频道各广播一次）
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]).toMatchObject({ rooms: {}, total: 0 })
    // 三个频道的已读水位都推到最新一条 → 同页不会再被数成未读
    expect(auth.getRoomMessages).toHaveBeenCalledWith('c1', 's1', 0, 'member')
    expect(auth.getRoomMessages).toHaveBeenCalledWith('cX', 's1', 0, 'member')
    expect(auth.getRoomMessages).toHaveBeenCalledWith('c2', 's2', 0, 'member')
    const persisted = JSON.parse(fs.readFileSync(unreadFile(), 'utf8'))
    expect(persisted.readMarks.c1).toEqual({ msgTime: 1_000_000, msgIdServer: 'm3' })
    expect(persisted.readMarks.cX).toEqual({ msgTime: 1_000_000, msgIdServer: 'm3' })
    expect(persisted.readMarks.c2).toEqual({ msgTime: 1_000_000, msgIdServer: 'm3' })

    // 没未读时是幂等空操作，不广播
    broadcasts = []
    await expect(mod.markAllRead()).resolves.toEqual({ rooms: 0, channels: 0 })
    expect(broadcasts).toHaveLength(0)
  })

  it('探测在途期间一键已读：过期的探测回包不会让已读复活', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m1'))
    await runTick(auth, mod)
    await settle()

    // 先有一条未读，才能让按钮处于可点态
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
    auth.getRoomMessages.mockResolvedValue(pageOf('m2', 'm1'))
    await runTick(auth, mod)
    await vi.waitFor(() => expect(mod.getState().total).toBe(1))

    // 下一轮探测挂起 getRoomMessages；回包尚未写入
    auth.getRoomLastMessages.mockResolvedValue(lastOf('k3'))
    let resolveProbe!: (value: ReturnType<typeof pageOf>) => void
    auth.getRoomMessages.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProbe = resolve
    }))
    const tickPromise = runTick(auth, mod)
    await vi.waitFor(() => expect(resolveProbe).toBeTypeOf('function'))

    // 探测在途时一键已读：清零后 alignReadMark 用新的回包（m3）推水位
    auth.getRoomMessages.mockResolvedValue(pageOf('m3', 'm2', 'm1'))
    await expect(mod.markAllRead()).resolves.toEqual({ rooms: 1, channels: 1 })
    // 旧轮次带着基于旧水位的回包到达：markEpoch 已变，不得写回
    resolveProbe(pageOf('m3', 'm2', 'm1'))
    await tickPromise
    await settle()

    expect(mod.getState().total).toBe(0)
  })

  it('对齐水位遇到登录已过期：立即清零并短路后续频道请求', async () => {
    const channels: Record<string, { serverId: string, channelId: string, resolvedAt: number }> = {}
    const unreadChannels: Record<string, { count: number, latestTime: number }> = {}
    const unread: Record<string, { count: number, bigCount: number, smallCount: number, latestTime: number }> = {}
    for (let i = 1; i <= 5; i += 1) {
      channels[String(i)] = { serverId: 's1', channelId: `c${i}`, resolvedAt: Date.now() }
      unreadChannels[`c${i}`] = { count: 1, latestTime: 1_000_000 }
      unread[String(i)] = { count: 1, bigCount: 1, smallCount: 0, latestTime: 1_000_000 }
    }
    writeUnread({ channels, unreadChannels, unread })
    const { mod, auth } = await freshModule()
    auth.getRoomMessages.mockRejectedValue(new Error('登录已过期，请重新登录'))

    await expect(mod.markAllRead()).resolves.toEqual({ rooms: 5, channels: 5 })
    expect(mod.getState()).toMatchObject({ rooms: {}, total: 0 })
    // 并发上限 3：首轮失败后 authExpired 短路，不会再打剩余 2 个频道
    expect(auth.getRoomMessages.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('对齐中途切换账号：旧频道请求不得把水位写进新账号', async () => {
    writeUnread({
      channels: {
        1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() },
        2: { serverId: 's2', channelId: 'c2', resolvedAt: Date.now() },
      },
      unreadChannels: {
        c1: { count: 1, latestTime: 1_000_000 },
        c2: { count: 1, latestTime: 1_000_000 },
      },
      unread: {
        1: { count: 1, bigCount: 1, smallCount: 0, latestTime: 1_000_000 },
        2: { count: 1, bigCount: 1, smallCount: 0, latestTime: 1_000_000 },
      },
    })
    const { mod, auth } = await freshModule()
    let resolveFirst!: (value: ReturnType<typeof pageOf>) => void
    auth.getRoomMessages.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFirst = resolve
    }))

    const markPromise = mod.markAllRead()
    await vi.waitFor(() => expect(resolveFirst).toBeTypeOf('function'))

    auth.getAuthState.mockReturnValue({ accountId: 'acc-other', loggedIn: true })
    mod.setActiveAccount('acc-other')
    resolveFirst(pageOf('m-old'))
    await expect(markPromise).resolves.toEqual({ rooms: 2, channels: 2 })
    await settle()

    expect(fs.existsSync(unreadFile('acc-other'))).toBe(false)
  })
})

describe('房间提醒与未读校对', () => {
  it.each(['登录', '同账号重新登录'])('%s后立即恢复订阅，重复激活和登出不触发同步', async (scenario) => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('old'))
    writeUnread({ alerts: { 1: { room: true, live: true } } })
    if (scenario === '登录') {
      auth.getAuthState.mockReturnValue({ accountId: '', loggedIn: false })
      auth.getToken.mockReturnValue('')
    }
    const watch = vi.fn(async () => vi.fn())
    mod.installRoomAlerts({ watch, show: vi.fn(), hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(1000)
      auth.getFollowedIds.mockClear()
      watch.mockClear()
      auth.getAuthState.mockReturnValue({ accountId: 'acc-test', loggedIn: true })
      auth.getToken.mockReturnValue('new-token')
      mod.setActiveAccount('acc-test', true)
      await vi.advanceTimersByTimeAsync(10)
      expect(watch).toHaveBeenCalledExactlyOnceWith('s1', 'c1', false, expect.any(Object))
      mod.setActiveAccount('acc-test')
      auth.getAuthState.mockReturnValue({ accountId: '', loggedIn: false })
      auth.getToken.mockReturnValue('')
      mod.setActiveAccount(null, true)
      await vi.advanceTimersByTimeAsync(2000)
      expect(auth.getFollowedIds).toHaveBeenCalledTimes(1)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('切号立即同步，旧账号迟到的响应不能打断新账号的同步或提前放开轮询', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('old'))
    const previous = Promise.withResolvers<number[]>()
    const current = Promise.withResolvers<number[]>()
    auth.getFollowedIds.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
    const watch = vi.fn(async () => vi.fn())
    mod.installRoomAlerts({ watch, show: vi.fn(), hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      auth.getAuthState.mockReturnValue({ accountId: 'acc-next', loggedIn: true })
      mod.setActiveAccount('acc-next', true)
      expect(auth.getFollowedIds).toHaveBeenCalledTimes(2)
      previous.resolve([2])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(auth.getFollowedIds).toHaveBeenCalledTimes(2)
      expect(auth.getRoomChannel).not.toHaveBeenCalled()
      current.resolve([1])
      await vi.advanceTimersByTimeAsync(10)
      expect(watch).toHaveBeenCalledExactlyOnceWith('s1', 'c1', false, expect.any(Object))
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('管理名单只读当前账号已设置的成员和解锁状态，不额外请求频道或消息', async () => {
    writeUnread({
      alerts: {
        1: { room: true, live: false },
        2: { room: false, live: true },
        3: { room: false, live: false, small: true },
        4: { room: false, live: false },
      },
      smallChannels: { 1: { serverId: 's1', channelId: 'small1', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    expect(mod.getRoomAlertMembers()).toEqual([
      { userId: 1, name: '口袋用户 1', smallUnlocked: true },
      { userId: 2, name: '口袋用户 2', smallUnlocked: false },
      { userId: 3, name: '口袋用户 3', smallUnlocked: false },
    ])
    mod.markSmallChannelAccessDenied('small1')
    expect(mod.getRoomAlertMembers()[0].smallUnlocked).toBe(false)
    await mod.setRoomAlerts(3, { room: false, live: false, small: false })
    expect(mod.getRoomAlertMembers().map(item => item.userId)).toEqual([1, 2])
    expect(auth.getRoomMessages).not.toHaveBeenCalled()
    expect(auth.getServerChannels).not.toHaveBeenCalled()
    expect(auth.inspectRoomChannel).not.toHaveBeenCalled()
    mod.setActiveAccount('other')
    expect(mod.getRoomAlertMembers()).toEqual([])
  })

  it('标题用成员名和对应大房间的频道名，重启后保留，换房时不沿用旧名', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('old'))
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'other', channelName: '其他频道' },
      { channelId: 'c1', channelName: '小熊的树屋' },
    ])
    const db = (await import('../src/main/database')).Database
    const instance = db.instance()
    vi.spyOn(db, 'instance').mockReturnValue(instance)
    vi.spyOn(instance, 'getMemberInfo').mockReturnValue({ realName: '成员甲' } as NonNullable<ReturnType<typeof instance.getMemberInfo>>)
    await runTick(auth, mod)
    expect(mod.roomAlertTitle(1)).toBe('成员甲 · 小熊的树屋')
    mod.setActiveAccount('acc-test', true)
    expect(mod.roomAlertTitle(1)).toBe('成员甲 · 小熊的树屋')
    mod.reconcileRoomChannel(1, { serverId: 's1', channelId: 'new' })
    expect(mod.roomAlertTitle(1)).toBe('成员甲 · 大房间')
    expect(auth.getServerChannels).toHaveBeenCalledTimes(1)
  })

  it('通知首次缺名时按频道补查，连续发言共用请求，重启后直接取本地名字', async () => {
    writeUnread({ channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } } })
    const { mod, auth } = await freshModule()
    auth.getServerChannels.mockResolvedValue([
      { channelId: 'c2', channelName: '邻居' },
      { channelId: 'c1', channelName: ' 星光屋 ' },
    ])
    await Promise.all([mod.prepareBigRoomAlert(1), mod.prepareBigRoomAlert(1)])
    expect(auth.getServerChannels).toHaveBeenCalledExactlyOnceWith('s1')
    expect(auth.inspectRoomChannel).not.toHaveBeenCalled()
    mod.setActiveAccount('acc-test', true)
    expect(mod.prepareBigRoomAlert(1)).toBe(true)
    expect(mod.roomAlertTitle(1)).toBe('口袋用户 1 · 星光屋')
    expect(auth.getServerChannels).toHaveBeenCalledTimes(1)
  })

  it('普通频道列表无名时用 room/info 补齐，进房拿到新名后也会落盘，空值不覆盖', async () => {
    writeUnread({ channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } } })
    const { mod, auth } = await freshModule()
    auth.getServerChannels.mockResolvedValue([])
    auth.inspectRoomChannel.mockResolvedValue(okState({ serverId: 's1', channelId: 'c1', ownerId: 1, channelName: '晴天' }))
    await mod.prepareBigRoomAlert(1)
    expect(mod.roomAlertTitle(1)).toBe('口袋用户 1 · 晴天')
    auth.cachedRoomChannelName.mockReturnValue('夏天')
    mod.rememberBigRoomNames({ channelId: 'c1' })
    auth.cachedRoomChannelName.mockReturnValue('')
    mod.rememberBigRoomNames({ serverId: 's1' })
    mod.setActiveAccount('acc-test', true)
    expect(mod.roomAlertTitle(1)).toBe('口袋用户 1 · 夏天')
  })

  it('房名补查慢时先发通用标题，之后复用迟到的房名，换房时丢弃旧结果', async () => {
    writeUnread({ channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: Date.now() } } })
    const { mod, auth } = await freshModule()
    vi.useFakeTimers()
    try {
      let resolve!: (value: unknown) => void
      auth.getServerChannels.mockImplementation(() => new Promise((done) => {
        resolve = done
      }))
      const ready = mod.prepareBigRoomAlert(1)
      await vi.advanceTimersByTimeAsync(1200)
      expect(await ready).toBe(true)
      expect(mod.roomAlertTitle(1)).toBe('口袋用户 1 · 大房间')
      await mod.prepareBigRoomAlert(1)
      expect(auth.getServerChannels).toHaveBeenCalledTimes(1)
      resolve([{ channelId: 'c1', channelName: '晚到' }])
      await vi.advanceTimersByTimeAsync(0)
      expect(mod.roomAlertTitle(1)).toBe('口袋用户 1 · 晚到')
      mod.reconcileRoomChannel(1, { serverId: 's1', channelId: 'c2' })
      const changed = mod.prepareBigRoomAlert(1)
      mod.reconcileRoomChannel(1, { serverId: 's2', channelId: 'c3' })
      resolve([{ channelId: 'c2', channelName: '上一间' }])
      expect(await changed).toBe(false)
      expect(mod.roomAlertTitle(1)).toBe('口袋用户 1 · 大房间')
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('小房间只发给通过门禁且消息可读的账号，重锁时撤销提醒且不泄露正文', async () => {
    const now = Date.now()
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: now } },
      smallChannels: { 1: { serverId: 's1', channelId: 'c2', channelName: '秘密花园', resolvedAt: now, gate: 'question' } },
      smallDiscoverAt: { s1: now },
      readMarks: { c2: { msgTime: now - 10_000, msgIdServer: 'old' } },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    const stop = vi.fn()
    const watch = vi.fn<import('../src/main/pocket48/room-alerts').AlertPorts['watch']>(async () => stop)
    const show = vi.fn()
    const clear = vi.fn()
    mod.installRoomAlerts({ watch, show, hint: vi.fn(), clear }, () => false)
    const enable = () => mod.setRoomAlerts(1, { room: false, live: false, small: true })
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(10)
      await expect(enable()).rejects.toThrow('解锁')
      mod.syncSmallChannelGate('c2', null)
      await expect(enable()).rejects.toThrow('解锁')
      auth.hasUnlockedRoomGate.mockReturnValue(true)
      expect(auth.getRoomMessages).not.toHaveBeenCalled()
      await enable()
      expect(auth.getRoomMessages).not.toHaveBeenCalled()
      expect(mod.roomAlertTitle(1, 'small')).toBe('口袋用户 1 · 秘密花园')
      await vi.advanceTimersByTimeAsync(510)
      expect(watch.mock.calls.map(c => c[1])).toEqual(['c1', 'c2'])
      const interest = watch.mock.calls[1][3]
      const send = (id: string) => interest.receive({
        time: Date.now(),
        serverId: 's1',
        channelId: 'c2',
        fromAccount: '1',
        fromClientType: 0,
        fromNick: '成员',
        type: 0,
        body: '私密文字',
        attachment: '',
        ext: '{}',
        msgIdServer: id,
        msgIdClient: id,
      })
      const sentAt = Date.now()
      send('1')
      await vi.advanceTimersByTimeAsync(310)
      expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: 1, kind: 'small' }), '私密文字', sentAt)
      expect(mod.getState().previews).toEqual([])
      expect(mod.getState().rooms[1]).toMatchObject({ bigCount: 0, smallCount: 1 })
      auth.inspectRoomChannel.mockImplementationOnce(async (channelId: string) => {
        const state = gatedState('鸡腿门禁')
        mod.syncSmallChannelGate(channelId, state.gate.kind)
        return state
      })
      send('2')
      await vi.advanceTimersByTimeAsync(10)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(clear).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channelId: 'c2' }))
      expect(interest.wanted()).toBe(false)
      send('3')
      await vi.advanceTimersByTimeAsync(510)
      expect(show).toHaveBeenCalledTimes(1)
      mod.syncSmallChannelGate('c2', null)
      await vi.advanceTimersByTimeAsync(510)
      expect(watch).toHaveBeenCalledTimes(3)
      mod.markSmallChannelAccessDenied('c2')
      expect(stop).toHaveBeenCalledTimes(2)
      expect(mod.smallAlertReady(1)).toBe(false)
      await mod.setRoomAlerts(1, { room: false, live: false, small: false })
      expect(mod.getState().alerts).toBeUndefined()
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('从大房间开启已解锁小房间提醒，按需确认读权限，保留小房间未读和大房间设置', async () => {
    const mark = { msgTime: 100, msgIdServer: 'old' }
    writeUnread({
      alerts: { 1: { room: true, live: true } },
      smallChannels: { 1: { serverId: 's1', channelId: 'c2', resolvedAt: Date.now() } },
      readMarks: { c2: mark },
      unread: { 1: { count: 2, bigCount: 0, smallCount: 2, latestTime: 300 } },
    })
    const { mod, auth } = await freshModule()
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    auth.hasSessionRoomAccess.mockReturnValue(false)
    auth.getRoomMessages.mockImplementationOnce(async () => {
      auth.hasSessionRoomAccess.mockReturnValue(true)
      return pageOf('latest')
    })
    const prefs = { room: true, live: true, small: true }
    await mod.setRoomAlerts(1, prefs)
    expect(auth.getRoomMessages).toHaveBeenCalledExactlyOnceWith('c2', 's1', 0, 'member')
    expect(mod.getState().alerts?.[1]).toEqual(prefs)
    expect(mod.getState().rooms[1].smallCount).toBe(2)
    expect(JSON.parse(fs.readFileSync(unreadFile(), 'utf8')).readMarks.c2).toEqual(mark)
    await mod.setRoomAlerts(1, { ...prefs, small: false })
    await mod.setRoomAlerts(1, prefs)
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
  })

  it('等待小房间权限期间关闭开播，稍后成功的请求只开启小房间', async () => {
    writeUnread({
      alerts: { 1: { room: false, live: true } },
      smallChannels: { 1: { serverId: 's1', channelId: 'c2', resolvedAt: Date.now() } },
    })
    const { mod, auth } = await freshModule()
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    auth.hasSessionRoomAccess.mockReturnValue(false)
    const page = Promise.withResolvers<ReturnType<typeof pageOf>>()
    auth.getRoomMessages.mockReturnValueOnce(page.promise)
    const enabled = mod.setRoomAlerts(1, { room: false, live: true, small: true })
    await mod.setRoomAlerts(1, { room: false, live: false })
    auth.hasSessionRoomAccess.mockReturnValue(true)
    page.resolve(pageOf('ok'))
    await enabled
    expect(mod.getState().alerts?.[1]).toEqual({ room: false, live: false, small: true })
  })

  it('从大房间开启时权限被拒或中途换房，不能保存小房间提醒', async () => {
    writeUnread({ smallChannels: { 1: { serverId: 's1', channelId: 'c2', resolvedAt: Date.now() } } })
    const { mod, auth } = await freshModule()
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    auth.hasSessionRoomAccess.mockReturnValue(false)
    const enable = () => mod.setRoomAlerts(1, { room: false, live: false, small: true })
    auth.getRoomMessages.mockRejectedValueOnce(new Error('暂无权限访问该频道'))
    await expect(enable()).rejects.toThrow('暂无权限')
    expect(mod.getState().alerts).toBeUndefined()
    await expect(enable()).rejects.toThrow('解锁')
    expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
    mod.syncSmallChannelGate('c2', null)
    auth.getRoomMessages.mockImplementationOnce(async () => {
      mod.invalidateSmallChannel(1)
      return pageOf('latest')
    })
    await expect(enable()).rejects.toThrow('已变化')
    expect(mod.getState().alerts).toBeUndefined()
  })

  it.each(['网络超时', '门禁服务异常', '消息拉取失败'])('重启后小房间遇到%s，在后续检测轮内恢复且不反复查权限', async (failure) => {
    const now = Date.now()
    writeUnread({
      alerts: { 1: { room: false, live: false, small: true } },
      seenKeys: { c1: 'stable' },
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: now } },
      smallChannels: { 1: { serverId: 's1', channelId: 'c2', resolvedAt: now } },
      smallDiscoverAt: { s1: now },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [...lastOf('stable'), ...lastOf('small', 'c2')])
    auth.hasSessionRoomAccess.mockImplementation((_server, channel) => channel === 'c1')
    auth.inspectRoomChannel.mockImplementation(async () => {
      auth.hasUnlockedRoomGate.mockReturnValue(true)
      return okState({ serverId: 's1', channelId: 'c2', ownerId: 1 })
    })
    auth.getRoomMessages.mockImplementation(async () => {
      auth.hasSessionRoomAccess.mockReturnValue(true)
      return pageOf('old')
    })
    if (failure === '网络超时')
      auth.inspectRoomChannel.mockRejectedValueOnce(new Error('timeout'))
    else if (failure === '门禁服务异常')
      auth.inspectRoomChannel.mockResolvedValueOnce(gatedState('服务异常'))
    else
      auth.getRoomMessages.mockRejectedValueOnce(new Error('timeout'))
    const watch = vi.fn(async () => vi.fn())
    mod.installRoomAlerts({ watch, show: vi.fn(), hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(299_000)
      expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(1)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(failure === '消息拉取失败' ? 1 : 0)
      expect(watch.mock.calls).toEqual([['s1', 'c1', false, expect.any(Object)]])
      await vi.advanceTimersByTimeAsync(2000)
      expect(mod.smallAlertReady(1)).toBe(true)
      expect(watch).toHaveBeenCalledTimes(2)
      expect(watch.mock.calls[1]).toEqual(['s1', 'c2', false, expect.any(Object)])
      await vi.advanceTimersByTimeAsync(600_000)
      expect(auth.inspectRoomChannel).toHaveBeenCalledTimes(failure === '消息拉取失败' ? 1 : 2)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(failure === '消息拉取失败' ? 2 : 1)
      expect(watch).toHaveBeenCalledTimes(2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('小房间过期探测回包不能缩短刚设定的拒绝冷却', async () => {
    const now = Date.now()
    writeUnread({
      alerts: { 1: { room: false, live: false, small: true } },
      seenKeys: { c1: 'stable' },
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: now } },
      smallChannels: { 1: { serverId: 's1', channelId: 'c2', resolvedAt: now } },
      smallDiscoverAt: { s1: now },
    })
    const { mod, auth } = await freshModule()
    const { RoomAccessChangedError } = await import('@common/pocket-room-access')
    stubOnline(auth, lastOf('stable'))
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    auth.hasSessionRoomAccess.mockImplementation((_server, channel) => channel === 'c1')
    mod.installRoomAlerts({ watch: vi.fn(async () => vi.fn()), show: vi.fn(), hint: vi.fn(), clear: vi.fn() }, () => false)
    auth.getRoomMessages.mockResolvedValue(pageOf('new')).mockImplementationOnce(async () => {
      mod.markSmallChannelAccessDenied('c2')
      throw new RoomAccessChangedError()
    })
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(29 * 60_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('大房间被拒后即使预览没有变化也会在冷却结束后复核，成功再恢复提醒', async () => {
    const now = Date.now()
    writeUnread({
      alerts: { 1: { room: true, live: true } },
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: now } },
      smallDiscoverAt: { s1: now },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    // QChat 历史返回 403，此前的普通消息读取记录仍在。
    auth.getRoomMessages.mockResolvedValue(pageOf('old'))
    const stop = vi.fn()
    const watch = vi.fn(async () => stop)
    mod.installRoomAlerts({ watch, show: vi.fn(), hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(100)
      expect(watch).toHaveBeenCalledTimes(1)
      mod.markSmallChannelAccessDenied('c1')
      expect(stop).toHaveBeenCalledTimes(1)
      // 只拿到 room/info 不能取代消息页的权限确认。
      mod.syncSmallChannelGate('c1', null)
      expect(mod.isKnownBigRoom('s1', 'c1')).toBe(false)
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(auth.getRoomMessages).not.toHaveBeenCalled()
      expect(watch).toHaveBeenCalledTimes(1)
      auth.getRoomMessages.mockRejectedValueOnce(new Error('网络超时'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
      expect(watch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_010)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
      expect(watch).toHaveBeenCalledTimes(2)
      // 用户主动进入房间，普通消息页成功则不必再等冷却时间。
      mod.markSmallChannelAccessDenied('c1')
      mod.confirmRoomPage('s1', 'c1')
      await vi.advanceTimersByTimeAsync(1000)
      expect(watch).toHaveBeenCalledTimes(3)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('重启后先复核门禁，缓存的开关和旧解锁状态不能启动无权限订阅', async () => {
    const now = Date.now()
    writeUnread({
      alerts: { 1: { room: false, live: false, small: true } },
      seenKeys: { c1: 'stable' },
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: now } },
      smallChannels: { 1: { serverId: 's1', channelId: 'c2', resolvedAt: now } },
      smallDiscoverAt: { s1: now },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('stable'))
    auth.inspectRoomChannel.mockResolvedValue(gatedState('{"questionId":"1","question":"暗号"}'))
    const watch = vi.fn(async () => vi.fn())
    mod.installRoomAlerts({ watch, show: vi.fn(), hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(125_000)
      expect(auth.inspectRoomChannel).toHaveBeenCalledExactlyOnceWith('c2')
      expect(auth.getRoomMessages).not.toHaveBeenCalled()
      expect(watch).toHaveBeenCalledExactlyOnceWith('s1', 'c1', false, expect.any(Object))
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it.each(['正常', '空房间', '窗口先补', '补查失败'])('首次订阅只耗时 2 秒也会补齐交接期间的未读和提醒（%s）', async (scenario) => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    const baseline = scenario === '空房间' ? pageOf() : pageOf('old')
    auth.getRoomMessages.mockResolvedValue(baseline)
    auth.cachedRoomChannelName.mockReturnValue('大房间')
    const subscription = Promise.withResolvers<() => void>()
    const show = vi.fn()
    mod.installRoomAlerts({ watch: () => subscription.promise, show, hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(10)
      await mod.setRoomAlerts(1, { room: true, live: false })
      await vi.advanceTimersByTimeAsync(1000)
      const gap = { ...msg('gap', 0, '1'), msgTime: Date.now(), bodys: '交接消息' }
      auth.getRoomLastMessages.mockResolvedValue([{ ...lastOf('k2')[0], msgTime: gap.msgTime }])
      auth.getRoomMessages.mockResolvedValue({ messages: [gap, ...baseline.messages], nextTime: 0 })
      await vi.advanceTimersByTimeAsync(990)
      subscription.resolve(vi.fn<() => void>())
      await vi.advanceTimersByTimeAsync(0)
      expect(auth.detachPendingRoomPages).toHaveBeenCalledWith('s1', 'c1')
      if (scenario === '窗口先补')
        await mod.getWindowRoomPage({ id: 1 }, 'c1', 's1')
      if (scenario === '补查失败')
        auth.getRoomMessages.mockRejectedValueOnce(new Error('timeout'))
      await vi.advanceTimersByTimeAsync(1200)
      if (scenario === '补查失败') {
        expect(mod.getState().total).toBe(0)
        await vi.advanceTimersByTimeAsync(60_000)
      }
      expect(mod.getState().total).toBe(1)
      expect(show).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(scenario === '补查失败' ? 3 : 2)
      expect(show).toHaveBeenCalledTimes(1)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  async function setupFocusedRoom() {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('old'))
    const stop = vi.fn()
    const watch = vi.fn<import('../src/main/pocket48/room-alerts').AlertPorts['watch']>(async () => stop)
    const show = vi.fn()
    mod.installRoomAlerts({ watch, show, hint: vi.fn(), clear: vi.fn() }, () => true)
    const start = async () => {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(10)
      await mod.setRoomAlerts(1, { room: true, live: false })
      await vi.advanceTimersByTimeAsync(1010) // 首订预览校对完成后再模拟前台新消息
      const push = (id: string) => watch.mock.calls[0][3].receive({
        time: Date.now(),
        serverId: 's1',
        channelId: 'c1',
        fromAccount: '1',
        fromClientType: 0,
        fromNick: '成员',
        type: 0,
        body: '前台新消息',
        attachment: '',
        ext: '{}',
        msgIdServer: id,
        msgIdClient: `client-${id}`,
      })
      return push
    }
    return { mod, auth, show, start, watch }
  }

  it.each([false, true])('启动时进房早于批量预览返回，首轮按已确认的首页对齐，更新的预览仍会触发补拉（有更新：%s）', async (newer) => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    const preview = Promise.withResolvers<ReturnType<typeof lastOf>>()
    auth.getRoomLastMessages.mockReturnValueOnce(preview.promise)
    auth.getRoomMessages.mockResolvedValueOnce(pageOf('shown')).mockResolvedValue({
      messages: [msg('later', -1), msg('shown', 0)],
      nextTime: 0,
    })
    const sender = { id: 1 }
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(1)
      expect(auth.getRoomLastMessages).toHaveBeenCalledTimes(1)
      await mod.getWindowRoomPage(sender, 'c1', 's1')
      await mod.markRead(1, 'room', sender)
      preview.resolve([{ ...lastOf('k1')[0], msgTime: newer ? 1_001_000 : 0 }])
      await vi.advanceTimersByTimeAsync(1)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(newer ? 2 : 1)
      expect(mod.getState().total).toBe(newer ? 1 : 0)
      expect(JSON.parse(fs.readFileSync(unreadFile(), 'utf8')).readMarks.c1.msgIdServer).toBe('shown')
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('换号后不接受原窗口迟到的进房结果', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    const pending = Promise.withResolvers<ReturnType<typeof pageOf>>()
    auth.getRoomMessages.mockReturnValueOnce(pending.promise)
    const page = mod.getWindowRoomPage({ id: 1 }, 'c1', 's1')
    mod.setActiveAccount('acc-next')
    pending.resolve(pageOf('old-user'))
    await expect(page).rejects.toThrow('房间访问状态已变更')
    expect(mod.getState().total).toBe(0)
  })

  it('重连首页与后台检查之间有更新推送，旧页不能覆盖推送计数', async () => {
    const { mod, auth, start, watch } = await setupFocusedRoom()
    vi.useFakeTimers()
    try {
      const push = await start()
      const interest = watch.mock.calls[0][3]
      interest.connectionChanged?.(false)
      interest.connectionChanged?.(true)
      auth.getRoomMessages.mockClear().mockResolvedValue(pageOf('gap', 'old'))
      await mod.getWindowRoomPage({ id: 1 }, 'c1', 's1')
      push('fresh')
      auth.getRoomMessages.mockResolvedValue({
        messages: [{ ...msg('fresh', 0, '1'), msgTime: Date.now() }, msg('gap', 1), msg('old', 2)],
        nextTime: 0,
      })
      await vi.advanceTimersByTimeAsync(1500)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
      expect(mod.getState().total).toBe(2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('重连后的检测轮中断时保留补拉任务，下一轮不使用上轮暂存的正文', async () => {
    const { mod, auth, start, watch } = await setupFocusedRoom()
    vi.useFakeTimers()
    try {
      await start()
      const interest = watch.mock.calls[0][3]
      interest.connectionChanged?.(false)
      interest.connectionChanged?.(true)
      auth.getRoomMessages.mockClear().mockResolvedValue(pageOf('gap', 'old'))
      await mod.getWindowRoomPage({ id: 1 }, 'c1', 's1')
      auth.getFollowedIds.mockRejectedValueOnce(new Error('timeout'))
      await vi.advanceTimersByTimeAsync(1500)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
      auth.getRoomMessages.mockResolvedValue(pageOf('fresh', 'gap', 'old'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
      expect(mod.getState().total).toBe(2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it.each(['同次重连', '全部消息', '再次重连', '权限中断', '前台失败', '旧请求迟到'])('前后台补拉仅复用同次重连后的成功成员首页：%s', async (scenario) => {
    const { mod, auth, start, watch } = await setupFocusedRoom()
    vi.useFakeTimers()
    try {
      await start()
      const interest = watch.mock.calls[0][3]
      const reconnect = () => {
        interest.connectionChanged?.(false)
        interest.connectionChanged?.(true)
      }
      auth.getRoomMessages.mockClear().mockResolvedValue(pageOf('new', 'old'))
      const pending = Promise.withResolvers<ReturnType<typeof pageOf>>()
      if (scenario === '旧请求迟到')
        auth.getRoomMessages.mockReturnValueOnce(pending.promise)
      if (scenario === '前台失败')
        auth.getRoomMessages.mockRejectedValueOnce(new Error('timeout'))
      reconnect()
      const page = mod.getWindowRoomPage({ id: 1 }, 'c1', 's1', scenario === '全部消息' ? 'all' : 'member')
      if (scenario === '旧请求迟到') {
        reconnect()
        pending.resolve(pageOf('new', 'old'))
      }
      if (scenario === '前台失败')
        await expect(page).rejects.toThrow('timeout')
      else
        await page
      if (scenario === '再次重连')
        reconnect()
      if (scenario === '权限中断')
        interest.syncNeeded?.()
      expect(auth.detachPendingRoomPages).toHaveBeenCalledWith('s1', 'c1')
      auth.getRoomMessages.mockResolvedValue(pageOf('later', 'new', 'old'))
      await vi.advanceTimersByTimeAsync(1500)
      const expected = scenario === '同次重连' ? 1 : 2
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(expected)
      expect(mod.getState().total).toBe(expected)
      // 这次结果不能供下一次重连使用，正常推送恢复后也不继续轮询。
      reconnect()
      await vi.advanceTimersByTimeAsync(65_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(expected + 1)
      expect(mod.getState().total).toBe(2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it.each([true, false])('前台房主发言只在页面确认已读后推进水位（已确认：%s），离开后下一轮正确计数', async (read) => {
    const { mod, auth, show, start, watch } = await setupFocusedRoom()
    vi.useFakeTimers()
    try {
      const push = await start()
      mod.setAlertView(1, 'room')
      const time = Date.now()
      push('fresh')
      expect(mod.getState().previews?.[0].msgContent).toBe('前台新消息')
      expect(mod.getState().total).toBe(0)
      // 列表接口可能仍只返回旧页。另一频道的已读不能影响大房间。
      await mod.markRead(1, 'small')
      if (read)
        await expect(mod.markRead(1)).resolves.toMatchObject({ msgIdServer: 'old' })
      mod.setAlertView(null)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
      auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mod.getState().total).toBe(read ? 0 : 1)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)

      const fresh = { ...msg('fresh', 0, '1'), msgTime: time }
      watch.mock.calls[0][3].connectionChanged?.(false)
      auth.getRoomLastMessages.mockResolvedValue(lastOf('k3'))
      auth.getRoomMessages.mockResolvedValue({ messages: [fresh, msg('old', 1)] })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mod.getState().total).toBe(read ? 0 : 1)
      expect(show).not.toHaveBeenCalled()

      // 之后的新消息仍要计数，包括同毫秒的另一条。
      auth.getRoomLastMessages.mockResolvedValue(lastOf('k4'))
      auth.getRoomMessages.mockResolvedValue({ messages: [{ ...fresh, msgIdServer: 'next' }, fresh, msg('old', 1)] })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mod.getState().total).toBe(read ? 1 : 2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('聚焦看房时 300ms 预览防抖不提前把在看推送转成未读，贴底延迟确认不闪角标，超时未确认再转未读', async () => {
    const { mod, start } = await setupFocusedRoom()
    vi.useFakeTimers()
    try {
      const push = await start()
      mod.setAlertView(1, 'room')
      push('m1')
      // 超过 300ms 预览落盘防抖但仍在 2000ms 贴底确认窗口内：角标不闪。
      await vi.advanceTimersByTimeAsync(500)
      expect(mod.getState().total).toBe(0)
      await expect(mod.markRead(1)).resolves.toMatchObject({ msgIdServer: 'old' })
      expect(mod.getState().total).toBe(0)
      expect(JSON.parse(fs.readFileSync(unreadFile(), 'utf8')).readMarks.c1.msgIdServer).toBe('m1')

      // 翻历史未贴底确认：超过 2000ms 宽限窗口后自动转入未读并广播。
      push('m2')
      await vi.advanceTimersByTimeAsync(500)
      expect(mod.getState().total).toBe(0)
      await vi.advanceTimersByTimeAsync(1600)
      expect(mod.getState().total).toBe(1)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('已读对齐请求晚于前台新推送的已读确认返回，不能回退水位', async () => {
    const { mod, auth, start, watch } = await setupFocusedRoom()
    vi.useFakeTimers()
    try {
      const push = await start()
      // HTTP 补回的未读没有本地推送水位，仍须异步对齐。
      watch.mock.calls[0][3].connectionChanged?.(false)
      auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
      auth.getRoomMessages.mockResolvedValue(pageOf('earlier', 'old'))
      await vi.advanceTimersByTimeAsync(60_000)
      watch.mock.calls[0][3].connectionChanged?.(true)
      expect(mod.getState().total).toBe(1)
      let resolvePage!: (page: ReturnType<typeof pageOf>) => void
      auth.getRoomMessages.mockReturnValueOnce(new Promise((resolve) => {
        resolvePage = resolve
      }))
      mod.setAlertView(1, 'room')
      const aligning = mod.markRead(1)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(3)

      await vi.advanceTimersByTimeAsync(1)
      push('fresh')
      await mod.markRead(1)
      resolvePage(pageOf('earlier', 'old'))
      await aligning
      expect(JSON.parse(fs.readFileSync(unreadFile(), 'utf8')).readMarks.c1.msgIdServer).toBe('fresh')
      await expect(mod.markRead(1)).resolves.toMatchObject({ msgIdServer: 'fresh' })
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(3)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('本轮登录先确认可读再监听，预览接口失败不阻塞初始化，权限中断后验证成功才补拉', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, [])
    auth.getRoomLastMessages.mockRejectedValueOnce(new Error('预览超时'))
    auth.hasSessionRoomAccess.mockReturnValue(false)
    const watch = vi.fn<import('../src/main/pocket48/room-alerts').AlertPorts['watch']>(async () => vi.fn<() => void>())
    auth.getRoomMessages.mockImplementationOnce(async () => {
      expect(watch).not.toHaveBeenCalled()
      auth.hasSessionRoomAccess.mockReturnValue(true)
      return pageOf('old')
    })
    const show = vi.fn()
    mod.installRoomAlerts({ watch, show, hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(30)
      expect(watch).toHaveBeenCalledTimes(1)
      expect(auth.getRoomMessages).toHaveBeenCalledExactlyOnceWith('c1', 's1', 0, 'member')
      auth.inspectRoomChannel.mockRejectedValueOnce(new Error('权限超时'))
      auth.getRoomMessages.mockResolvedValue(pageOf('new', 'old'))
      const interest = watch.mock.calls[0][3]
      interest.syncNeeded?.()
      interest.syncNeeded?.()
      await vi.advanceTimersByTimeAsync(1500)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
      expect(mod.getState().total).toBe(0)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
      expect(mod.getState().total).toBe(1)
      expect(show).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('空房间的第一条也计未读，提醒开关只影响通知，已读和取关不重复拉消息', async () => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf())
    auth.cachedRoomChannelName.mockReturnValue('大房间')
    const stop = vi.fn()
    const watch = vi.fn<import('../src/main/pocket48/room-alerts').AlertPorts['watch']>(async () => stop)
    const show = vi.fn()
    mod.installRoomAlerts({ watch, show, hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(20)
      const interest = watch.mock.calls[0][3]
      const push = (id: string) => interest.receive({
        time: Date.now(),
        serverId: 's1',
        channelId: 'c1',
        fromAccount: '1',
        fromClientType: 0,
        fromNick: '成员',
        type: 0,
        body: id,
        attachment: '',
        ext: '{}',
        msgIdServer: id,
        msgIdClient: `client-${id}`,
      })
      push('第一条')
      await vi.advanceTimersByTimeAsync(310)
      expect(mod.getState().total).toBe(1)
      expect(show).not.toHaveBeenCalled()
      await mod.setRoomAlerts(1, { room: true, live: false })
      push('第一条')
      push('第二条')
      await vi.advanceTimersByTimeAsync(310)
      await mod.setRoomAlerts(1, { room: false, live: false })
      push('第三条')
      await vi.advanceTimersByTimeAsync(125_000)
      expect(mod.getState().total).toBe(3)
      expect(mod.getState().previews?.[0].msgContent).toBe('第三条')
      expect(show.mock.calls.map(call => call[1])).toEqual(['第二条'])
      expect(auth.getRoomLastMessages).toHaveBeenCalledTimes(2) // 启动一次，首订成功后批量校对一次
      expect(watch).toHaveBeenCalledTimes(1)
      expect(stop).not.toHaveBeenCalled()
      await mod.markRead(1)
      expect(mod.getState().total).toBe(0)
      push('第四条')
      expect(await mod.markAllRead()).toEqual({ rooms: 1, channels: 1 })
      expect(JSON.parse(fs.readFileSync(unreadFile(), 'utf8')).readMarks.c1.msgIdServer).toBe('第四条')
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
      auth.getFollowedIds.mockResolvedValue([])
      mod.removeAlertFollow(1)
      expect(stop).toHaveBeenCalledTimes(1)
      push('移除后')
      await vi.advanceTimersByTimeAsync(1100)
      expect(mod.getState().total).toBe(0)
      expect(interest.wanted()).toBe(false)
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it('本地关注的大小房间均在无提醒时自动订阅，重连只补受影响的频道', async () => {
    const now = Date.now()
    writeUnread({
      channels: { 1: { serverId: 's1', channelId: 'c1', resolvedAt: now } },
      smallChannels: { 1: { serverId: 's1', channelId: 'c2', resolvedAt: now } },
      smallDiscoverAt: { s1: now },
    })
    const { mod, auth } = await freshModule()
    stubOnline(auth, [...lastOf('a'), ...lastOf('b', 'c2')])
    auth.getFollowedIds.mockResolvedValue([])
    localFollowedIds = [1]
    auth.hasUnlockedRoomGate.mockReturnValue(true)
    auth.getRoomMessages.mockResolvedValue(pageOf('old'))
    const watch = vi.fn<import('../src/main/pocket48/room-alerts').AlertPorts['watch']>(async () => vi.fn<() => void>())
    const show = vi.fn()
    mod.installRoomAlerts({ watch, show, hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(1550)
      expect(auth.getRoomLastMessages).toHaveBeenCalledTimes(2)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2) // 两个频道预览都未变，不逐个重拉
      expect(watch.mock.calls.map(call => call.slice(0, 3))).toEqual([['s1', 'c1', true], ['s1', 'c2', true]])
      const small = watch.mock.calls[1][3]
      small.lost()
      auth.getRoomMessages.mockClear().mockResolvedValue(pageOf('new', 'old'))
      auth.getRoomLastMessages.mockResolvedValue(lastOf('changed', 'c1'))
      await vi.advanceTimersByTimeAsync(3000)
      expect(watch.mock.calls.map(call => call[1])).toEqual(['c1', 'c2', 'c2'])
      expect(auth.getRoomMessages).toHaveBeenCalledExactlyOnceWith('c2', 's1', 0, 'member')
      expect(mod.getState().rooms[1]).toMatchObject({ bigCount: 0, smallCount: 1 })
      expect(mod.getState().previews?.map(item => item.channelId)).toEqual(['c1'])
      await vi.advanceTimersByTimeAsync(120_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(1)
      expect(show).not.toHaveBeenCalled()
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })

  it.each(['TEXT', 'SHARE_WEB', 'VOTE'])('开关按账号保存，实时消息与 HTTP 不双计，屏蔽后立即停止投递（%s）', async (msgType) => {
    const { mod, auth } = await freshModule()
    stubOnline(auth, lastOf('k1'))
    auth.getRoomMessages.mockResolvedValue(pageOf('old'))
    const stop = vi.fn()
    const watch = vi.fn<import('../src/main/pocket48/room-alerts').AlertPorts['watch']>(async () => stop)
    const show = vi.fn()
    mod.installRoomAlerts({ watch, show, hint: vi.fn(), clear: vi.fn() }, () => false)
    vi.useFakeTimers()
    try {
      mod.startPocketUnread()
      await vi.advanceTimersByTimeAsync(10)
      expect(watch).toHaveBeenCalledTimes(1)
      await mod.setRoomAlerts(1, { room: true, live: false })
      await vi.advanceTimersByTimeAsync(10)
      expect(watch).toHaveBeenCalledTimes(1)
      const interest = watch.mock.calls[0][3]
      const time = Date.now()
      const isText = msgType === 'TEXT'
      const bodys = isText ? '实时消息' : JSON.stringify({ messageType: msgType })
      interest.receive({
        time,
        serverId: 's1',
        channelId: 'c1',
        fromAccount: '1',
        fromClientType: 0,
        fromNick: '成员',
        type: isText ? 0 : 100,
        body: isText ? bodys : '',
        attachment: isText ? '' : bodys,
        ext: '{}',
        msgIdServer: 'fresh',
        msgIdClient: 'client1',
      })
      expect(mod.getState().previews?.[0].msgContent).toBe(bodys)
      expect(mod.getState().total).toBe(1)
      if (isText)
        expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: 1, kind: 'room' }), '实时消息', time)
      else
        expect(show).not.toHaveBeenCalled()
      auth.getRoomLastMessages.mockResolvedValue(lastOf('k2'))
      auth.getRoomMessages.mockResolvedValue({ messages: [{ ...msg('fresh', 0, '1'), msgTime: time, msgType, bodys }, msg('old', 1)] })
      interest.syncNeeded?.()
      await vi.advanceTimersByTimeAsync(65_000)
      expect(auth.getRoomMessages).toHaveBeenCalledTimes(2)
      expect(mod.getState().total).toBe(1)
      expect(show).toHaveBeenCalledTimes(isText ? 1 : 0)
      expect(watch).toHaveBeenCalledTimes(1)
      blockedIds = [1]
      expect(interest.wanted()).toBe(false)
      mod.refreshAlertTargets()
      expect(stop).toHaveBeenCalledTimes(1)
      mod.setActiveAccount('acc-2')
      expect(mod.getState().alerts).toBeUndefined()
      mod.setActiveAccount('acc-test')
      expect(mod.getState().alerts?.[1]).toEqual({ room: true, live: false })
    }
    finally {
      mod.stopPocketUnread()
      vi.useRealTimers()
    }
  })
})
