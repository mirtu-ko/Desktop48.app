import EventBus from '@renderer/services/event-bus'
import Constants from '@renderer/utils/constants'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'

/**
 * use-guest-rooms 编排层：游客左列只读本机关注 / 屏蔽 / 成员名录 / 直播状态。
 * 真实接入 member-flags / live-status / room-pins / room-pins；仅 mock 成员目录、直播接口、
 * 登录态与提示组件。重点覆盖：在团筛选、屏蔽过滤、名录失败不误报空列表、
 * members-updated 重建、登录态门禁与并发去重。
 */

const { directoryMock, apisMock, authMock, messageMock } = vi.hoisted(() => ({
  directoryMock: {
    /** true = 模拟成员名录接口失败 */
    fail: false,
    find: async (_userId: number) => null as any,
  },
  apisMock: {
    lives: async (_next: string, _options?: unknown) => ({ next: '0', liveList: [] as any[] }),
  },
  authMock: {
    state: null as any,
    onRefresh: async () => {},
    refreshCalls: 0,
  },
  messageMock: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}))

vi.mock('@renderer/stores/member-directory', () => ({
  useMemberDirectoryStore: () => ({
    findMemberByUserId: (userId: number) => directoryMock.find(userId),
    findOfficialAccount: async () => null,
  }),
}))

vi.mock('@renderer/services/apis', () => ({
  default: {
    lives: (next: string, options?: unknown) => apisMock.lives(next, options),
  },
}))

vi.mock('@renderer/stores/pocket-auth', async () => {
  const { ref } = await import('vue')
  const state = ref({
    loggedIn: false,
    accountId: '',
    nickname: '',
    avatar: '',
    userId: '',
    mobileMasked: '',
    plainFallback: false,
    savedAt: 0,
  })
  authMock.state = state
  return {
    pocketAuthState: state,
    refreshPocketAuthState: async () => {
      authMock.refreshCalls++
      await authMock.onRefresh()
      return state.value
    },
  }
})

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

vi.mock('element-plus', () => ({ ElMessage: messageMock }))

interface MemberStub {
  status?: number
  realName?: string
  nickname?: string
  avatar?: string
  teamName?: string
  teamColor?: string
}

interface SetupOptions {
  followed?: Array<{ userId: number, realName?: string, teamColor?: string }>
  blocked?: Array<{ userId: number, realName?: string, teamColor?: string }>
  members?: Record<number, MemberStub>
  directoryFails?: boolean
}

let activeScope: ReturnType<typeof effectScope> | null = null

const storage = new Map<string, string>()
const storageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value)
  },
  removeItem: (key: string) => {
    storage.delete(key)
  },
  clear: () => storage.clear(),
}

/** 等异步 watcher / 并发 rebuild 走完（真实定时器下的微任务 + 宏任务各一轮） */
async function flushAsync() {
  await nextTick()
  await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

async function setup(options: SetupOptions = {}) {
  activeScope?.stop()
  activeScope = null

  const directoryCalls: number[] = []
  const flagCalls: string[] = []
  const followedFlags = (options.followed ?? []).map(item => ({
    userId: item.userId,
    realName: item.realName ?? `成员${item.userId}`,
    teamColor: item.teamColor ?? '',
  }))
  const blockedFlags = (options.blocked ?? []).map(item => ({
    userId: item.userId,
    realName: item.realName ?? `成员${item.userId}`,
    teamColor: item.teamColor ?? '',
  }))

  vi.stubGlobal('window', {
    mainAPI: {
      getMemberFlags: vi.fn(async (kind: string) => {
        flagCalls.push(kind)
        return kind === 'blocked' ? blockedFlags : followedFlags
      }),
      removeMemberFlag: vi.fn(async () => {}),
    },
  })

  directoryMock.fail = options.directoryFails ?? false
  directoryMock.find = async (userId: number) => {
    directoryCalls.push(userId)
    if (directoryMock.fail)
      throw new Error('成员名录读取失败')
    const member = options.members?.[userId]
    if (!member)
      return null
    return {
      userId,
      status: Constants.MemberStatus.Active,
      realName: `成员${userId}`,
      nickname: '',
      avatar: '',
      teamName: '',
      teamColor: '',
      ...member,
    }
  }
  apisMock.lives = async () => ({ next: '0', liveList: [] as any[] })

  const { useGuestRooms } = await import('@renderer/composables/use-guest-rooms')
  // 直播状态是模块级单例：每个用例复位成「还没拉过」
  const liveStore = (await import('@renderer/stores/live-status')).useLiveStatusStore()
  liveStore.liveItems.value = []
  liveStore.loaded.value = false
  liveStore.lastFetchedAt.value = 0
  // 关注 / 屏蔽名单同为模块级单例：显式重灌成当前用例的配置
  const { useBlockedMembersStore, useFollowedMembersStore } = await import('@renderer/stores/member-flags')
  await useBlockedMembersStore().refreshBlockedMembers()
  await useFollowedMembersStore().refreshFollowedMembers()

  const scope = effectScope()
  const api = scope.run(() => useGuestRooms())!
  activeScope = scope

  return {
    api,
    directoryCalls,
    flagCalls,
    auth: authMock.state,
  }
}

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', storageStub)
  authMock.refreshCalls = 0
  authMock.onRefresh = async () => {}
  messageMock.success.mockReset()
  messageMock.error.mockReset()
  messageMock.info.mockReset()
})

afterEach(async () => {
  activeScope?.stop()
  activeScope = null
  // 登录态是模块级单例：先停掉本用例的实例，再还原，避免 watch(loggedIn) 被唤醒
  authMock.state.value = { ...authMock.state.value, loggedIn: false }
  authMock.onRefresh = async () => {}
  await Promise.resolve()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('use-guest-rooms / 左列口径', () => {
  it('首灌失败后结束等待，重试成功时清除错误', async () => {
    const { api } = await setup()
    authMock.onRefresh = async () => {
      throw new Error('读取失败')
    }
    await api.load()
    expect(api.loading.value).toBe(false)
    expect(api.loadFailed.value).toBe(true)
    expect(api.loaded.value).toBe(false)
    authMock.onRefresh = async () => {}
    await api.load()
    expect(api.loadFailed.value).toBe(false)
    expect(api.loaded.value).toBe(true)
  })

  it('本机名单刷新失败保留旧列表，允许再次刷新', async () => {
    const { api } = await setup({ followed: [{ userId: 1 }], members: { 1: {} } })
    await api.load()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      vi.mocked(window.mainAPI.getMemberFlags).mockRejectedValueOnce(new Error('读取失败'))
      await api.refresh(false)
      expect(api.loadFailed.value).toBe(true)
      expect(api.rooms.value.map(room => room.userId)).toEqual([1])
      await api.refresh(false)
      expect(api.loadFailed.value).toBe(false)
    }
    finally {
      error.mockRestore()
    }
  })

  it('只展示本机关注里在团且未毕业的成员，屏蔽与暂休/荣誉不显示，条目不携带房间字段', async () => {
    const { api, directoryCalls } = await setup({
      followed: [
        { userId: 1 },
        { userId: 2 },
        { userId: 3 },
        { userId: 4 },
        { userId: 5 },
      ],
      blocked: [{ userId: 4 }],
      members: {
        1: { status: Constants.MemberStatus.Active, realName: '在团成员', teamName: 'TEAM A', teamColor: 'red' },
        2: { status: Constants.MemberStatus.Hiatus },
        3: { status: Constants.MemberStatus.Active, teamName: '荣誉毕业生' },
        4: { status: Constants.MemberStatus.Active },
        // 5 未出现在名录里
      },
    })

    await api.load()
    await flushAsync()

    expect(api.rooms.value.map(room => room.userId)).toEqual([1])
    expect(api.rooms.value[0]).toMatchObject({
      nickname: '在团成员',
      teamName: 'TEAM A',
      teamColor: 'red',
      serverId: '',
      channelId: '',
      preview: '',
      followSource: 'local',
    })
    expect(api.directoryFailed.value).toBe(false)
    // 屏蔽名单在反查之前就过滤掉了，不该为被屏蔽成员查名录
    expect(directoryCalls).not.toContain(4)
  })

  it('名录失败保留已有列表并标记错误态；members-updated 后按新状态重建（含失败恢复）', async () => {
    const members: Record<number, MemberStub> = {
      10: { status: Constants.MemberStatus.Active, realName: '成员十' },
    }
    const { api } = await setup({
      followed: [{ userId: 10 }],
      members,
      directoryFails: true,
    })

    await api.load()
    await flushAsync()
    expect(api.loaded.value).toBe(true)
    expect(api.rooms.value).toEqual([])
    expect(api.directoryFailed.value).toBe(true)

    // 名录恢复后同步事件触发重建
    directoryMock.fail = false
    EventBus.emit('members-updated')
    await vi.waitFor(() => expect(api.rooms.value.map(room => room.userId)).toEqual([10]))
    expect(api.directoryFailed.value).toBe(false)

    // 名录再次失败：不能被误判成「成员不在团」，保留上一次成功的列表
    directoryMock.fail = true
    await api.refresh(false)
    expect(api.rooms.value.map(room => room.userId)).toEqual([10])
    expect(api.directoryFailed.value).toBe(true)

    // 成员状态变化后同步事件能刷新掉不符合「在团」口径的条目
    members[10].status = Constants.MemberStatus.Hiatus
    directoryMock.fail = false
    EventBus.emit('members-updated')
    await vi.waitFor(() => expect(api.rooms.value).toEqual([]))
    expect(api.directoryFailed.value).toBe(false)
  })
})

describe('use-guest-rooms / 登录态与并发', () => {
  it('load 先刷新登录态：若已是登录用户则不读取本机名单', async () => {
    const { api, flagCalls } = await setup({
      followed: [{ userId: 20 }],
      members: { 20: { status: Constants.MemberStatus.Active } },
    })
    const flagCallsBefore = flagCalls.length
    const refreshBefore = authMock.refreshCalls
    authMock.onRefresh = async () => {
      authMock.state.value = { ...authMock.state.value, loggedIn: true }
    }

    await api.load()

    expect(authMock.refreshCalls).toBe(refreshBefore + 1)
    expect(flagCalls.length).toBe(flagCallsBefore)
    expect(api.loaded.value).toBe(false)
  })

  it('并发 load 只执行一次：重复调用在当前加载结束前直接返回', async () => {
    const { api, directoryCalls } = await setup({
      followed: [{ userId: 30 }],
      members: { 30: { status: Constants.MemberStatus.Active } },
    })
    await api.load()
    await flushAsync()
    directoryCalls.length = 0
    const refreshBefore = authMock.refreshCalls

    await Promise.all([api.load(), api.load()])
    await flushAsync()

    expect(directoryCalls).toEqual([30])
    expect(authMock.refreshCalls).toBe(refreshBefore + 1)
    expect(api.loaded.value).toBe(true)
    expect(api.loading.value).toBe(false)
  })
})
