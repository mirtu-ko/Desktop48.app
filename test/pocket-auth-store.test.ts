import type { PocketAuthState } from '@preload/ipc-contract'
/**
 * 测 stores/pocket-auth 的登录态写入门户 applyAuthState：账号身份一变就作废小房间暗号的解锁态
 * （utils/small-room-unlock.ts，channelId 跨账号稳定，留着等于把门禁交给下一个账号）。
 * 指纹 pocketAccountKey = 登录态 + userId（旧凭证缺 userId 时回退脱敏手机号 + 昵称）+ 凭证保存时刻
 * （src/common/pocket-accounts.ts:15）：同账号重复刷新指纹不变，绝不能误清，
 * 否则用户每次轮询都会被踢出小房间。
 */
import type { PocketAccountEntry } from '../src/common/pocket-accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ACCOUNT_A: PocketAuthState = {
  accountId: 'acc-a',
  loggedIn: true,
  nickname: '甲',
  avatar: '',
  userId: '10001',
  mobileMasked: '139****0001',
  plainFallback: false,
  savedAt: 1000,
}
const ACCOUNT_B: PocketAuthState = { ...ACCOUNT_A, accountId: 'acc-b', nickname: '乙', mobileMasked: '139****0002', savedAt: 2000 }

function entry(overrides: Partial<PocketAccountEntry> = {}): PocketAccountEntry {
  return {
    id: 'acc-a',
    nickname: '甲',
    avatar: '',
    userId: '10001',
    mobileMasked: '139****0001',
    plainFallback: false,
    expired: false,
    lastUsedAt: 1000,
    active: true,
    ...overrides,
  }
}

async function setup(initial: PocketAuthState, initialAccounts: PocketAccountEntry[] = [entry()]) {
  vi.resetModules()
  let current = initial
  let accountList = initialAccounts
  /** 捕获 pocketAuthExpired 订阅回调，模拟主进程失效广播 */
  let authExpiredNotify: (() => void) | undefined
  /** 捕获 pocketAccountsChanged 订阅回调，模拟主进程账号列表广播 */
  let accountsChangedNotify: ((accounts: PocketAccountEntry[]) => void) | undefined
  const pocketListAccounts = vi.fn(async () => accountList.map(item => ({ ...item })))
  const pocketSwitchAccount = vi.fn(async (accountId: string) => {
    if (accountId === ACCOUNT_B.accountId)
      current = ACCOUNT_B
    return { ...current }
  })
  const pocketSwitchToGuest = vi.fn(async () => {
    current = { ...ACCOUNT_A, loggedIn: false, accountId: '', nickname: '', avatar: '', userId: '', mobileMasked: '', savedAt: 0 }
    accountList = accountList.map(item => ({ ...item, active: false }))
    return { ...current }
  })
  const pocketRemoveAccount = vi.fn(async (accountId: string) => {
    accountList = accountList.filter(item => item.id !== accountId)
    if (accountId === current.accountId)
      current = { ...ACCOUNT_A, loggedIn: false, accountId: '', nickname: '', userId: '', mobileMasked: '', savedAt: 0 }
    return { ...current }
  })
  vi.stubGlobal('window', {
    mainAPI: {
      // IPC 回包每次都是新对象，桩照此返回副本，逼出「按值比指纹」而不是「按引用比对象」
      pocketGetAuthState: vi.fn(async () => ({ ...current })),
      pocketLogout: vi.fn(async () => {}),
      pocketListAccounts,
      pocketSwitchAccount,
      pocketSwitchToGuest,
      pocketRemoveAccount,
      pocketAuthExpired: vi.fn((callback: () => void) => {
        authExpiredNotify = callback
        return () => {}
      }),
      pocketAccountsChanged: vi.fn((callback: (accounts: PocketAccountEntry[]) => void) => {
        accountsChangedNotify = callback
        return () => {}
      }),
    },
  })
  const store = await import('../src/renderer/src/stores/pocket-auth')
  const unlock = await import('../src/renderer/src/utils/small-room-unlock')
  return {
    store,
    unlock,
    pocketListAccounts,
    pocketSwitchAccount,
    pocketSwitchToGuest,
    pocketRemoveAccount,
    /** 换到另一个账号并走一次正常刷新（模拟在设置页重新登录 / 主进程凭证文件变化） */
    switchTo: async (next: PocketAuthState) => {
      current = next
      await store.refreshPocketAuthState()
    },
    setAccountList: (accounts: PocketAccountEntry[]) => {
      accountList = accounts
    },
    broadcastAuthExpired: () => authExpiredNotify?.(),
    broadcastAccounts: (accounts: PocketAccountEntry[]) => accountsChangedNotify?.(accounts),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('pocket-auth store / 账号变化作废小房间解锁', () => {
  it('同账号重复刷新不误作废：指纹没变就留着解锁态', async () => {
    const { store, unlock } = await setup(ACCOUNT_A)
    await store.refreshPocketAuthState()
    unlock.markSmallRoomUnlocked('ch-1-small')
    await store.refreshPocketAuthState()
    await store.refreshPocketAuthState()
    expect(unlock.isSmallRoomUnlocked('ch-1-small')).toBe(true)
  })

  it('换账号即作废：新账号不得继承上一个账号解锁过的小房间', async () => {
    const { store, unlock, switchTo } = await setup(ACCOUNT_A)
    await store.refreshPocketAuthState()
    unlock.markSmallRoomUnlocked('ch-1-small')
    await switchTo(ACCOUNT_B)
    expect(unlock.isSmallRoomUnlocked('ch-1-small')).toBe(false)
  })

  it('退出登录即作废：重新登录同一账号也要重新输暗号', async () => {
    const { store, unlock, switchTo } = await setup(ACCOUNT_A)
    // 先真正登进 A（登录态镜像初值是「未登录」，不同步这一步的话测不出「身份变化」）
    await store.refreshPocketAuthState()
    unlock.markSmallRoomUnlocked('ch-1-small')
    await store.logoutPocket()
    expect(unlock.isSmallRoomUnlocked('ch-1-small')).toBe(false)
    await switchTo(ACCOUNT_A)
    expect(unlock.isSmallRoomUnlocked('ch-1-small')).toBe(false)
  })
})

describe('pocket-auth store / 主进程失效广播复位镜像', () => {
  it('收到失效广播即复位：登录态归零，小房间解锁一并作废', async () => {
    const { store, unlock, broadcastAuthExpired } = await setup(ACCOUNT_A)
    await store.refreshPocketAuthState()
    expect(store.pocketAuthState.value.loggedIn).toBe(true)
    unlock.markSmallRoomUnlocked('ch-1-small')

    broadcastAuthExpired()

    expect(store.pocketAuthState.value.loggedIn).toBe(false)
    // 失效复位等价于退出登录：身份指纹变化，小房间解锁态一并作废
    expect(unlock.isSmallRoomUnlocked('ch-1-small')).toBe(false)
  })

  it('重复广播幂等：已复位时不再误作废', async () => {
    const { store, broadcastAuthExpired } = await setup(ACCOUNT_A)
    await store.refreshPocketAuthState()
    broadcastAuthExpired()
    broadcastAuthExpired()
    expect(store.pocketAuthState.value.loggedIn).toBe(false)
  })
})

describe('pocket-auth store / 多账号列表与切换', () => {
  it('同一 userId 重新登录但 accountId 变化也视为新账号，作废小房间解锁', async () => {
    const { store, unlock, switchTo } = await setup(ACCOUNT_A)
    await store.refreshPocketAuthState()
    unlock.markSmallRoomUnlocked('ch-1-small')
    await switchTo({ ...ACCOUNT_A, accountId: 'acc-a-reborn', savedAt: 3000 })
    expect(unlock.isSmallRoomUnlocked('ch-1-small')).toBe(false)
  })

  it('refreshPocketAccounts 拉取账号列表；主进程广播 pocketAccountsChanged 时更新列表', async () => {
    const { store, broadcastAccounts } = await setup(ACCOUNT_A)
    await store.refreshPocketAccounts()
    expect(store.pocketAccounts.value).toEqual([entry()])

    broadcastAccounts([entry(), entry({ id: 'acc-b', nickname: '乙', active: false, mobileMasked: '139****0002' })])
    expect(store.pocketAccounts.value.map(item => item.id)).toEqual(['acc-a', 'acc-b'])
  })

  it('登录态已初始化后，ensurePocketAuthState 仍会补拉已保存账号列表', async () => {
    const { store, pocketListAccounts } = await setup(ACCOUNT_A)
    await store.refreshPocketAuthState()
    expect(pocketListAccounts).not.toHaveBeenCalled()

    store.ensurePocketAuthState()
    await vi.waitFor(() => expect(pocketListAccounts).toHaveBeenCalledTimes(1))
    expect(store.pocketAccounts.value).toHaveLength(1)
  })

  it('switchPocketAccount 调用新 IPC、应用新状态并刷新列表', async () => {
    const { store, pocketSwitchAccount, setAccountList } = await setup(ACCOUNT_A, [
      entry(),
      entry({ id: ACCOUNT_B.accountId, nickname: '乙', mobileMasked: '139****0002', active: false }),
    ])
    await store.refreshPocketAuthState()
    setAccountList([
      entry({ active: false }),
      entry({ id: ACCOUNT_B.accountId, nickname: '乙', mobileMasked: '139****0002', active: true }),
    ])
    const state = await store.switchPocketAccount(ACCOUNT_B.accountId)
    expect(pocketSwitchAccount).toHaveBeenCalledWith(ACCOUNT_B.accountId)
    expect(state.accountId).toBe(ACCOUNT_B.accountId)
    expect(store.pocketAuthState.value.nickname).toBe('乙')
    expect(store.pocketAccounts.value.find(item => item.id === ACCOUNT_B.accountId)?.active).toBe(true)
  })

  it('logoutPocket 退出当前账号后刷新账号列表', async () => {
    const { store, pocketListAccounts, setAccountList } = await setup(ACCOUNT_A)
    await store.refreshPocketAuthState()
    setAccountList([entry({ active: false })])
    await store.logoutPocket()
    expect(store.pocketAuthState.value.loggedIn).toBe(false)
    expect(pocketListAccounts).toHaveBeenCalled()
    expect(store.pocketAccounts.value.every(item => !item.active)).toBe(true)
  })

  it('switchToGuest 切到游客身份：清空登录态并刷新账号列表', async () => {
    const { store, unlock, pocketSwitchToGuest } = await setup(ACCOUNT_A, [entry()])
    await store.refreshPocketAuthState()
    unlock.markSmallRoomUnlocked('ch-1-small')

    const state = await store.switchToGuest()
    expect(pocketSwitchToGuest).toHaveBeenCalled()
    expect(state).toMatchObject({ loggedIn: false, accountId: '' })
    expect(store.pocketAuthState.value).toMatchObject({ loggedIn: false, accountId: '' })
    expect(store.pocketAccounts.value.every(item => !item.active)).toBe(true)
    expect(unlock.isSmallRoomUnlocked('ch-1-small')).toBe(false)
  })

  it('removePocketAccount 调 IPC 并同步状态与列表', async () => {
    const { store, pocketRemoveAccount } = await setup(ACCOUNT_A, [entry()])
    await store.refreshPocketAuthState()
    const state = await store.removePocketAccount('acc-a')
    expect(pocketRemoveAccount).toHaveBeenCalledWith('acc-a')
    expect(state.loggedIn).toBe(false)
    expect(store.pocketAccounts.value).toEqual([])
  })
})

describe('pocket-auth store / 错误提示', () => {
  it('剥离 IPC 包装并把重复签到转换成自然提示', async () => {
    const { store } = await setup(ACCOUNT_A)
    const error = new Error(`Error invoking remote method 'pocketCheckIn': Error: 今日已领取，明天再来`)
    expect(store.pocketAuthErrorMessage(error)).toBe('今日已领取，明天再来')
  })

  it('其他服务端原因只剥离 IPC 包装', async () => {
    const { store } = await setup(ACCOUNT_A)
    const error = new Error(`Error invoking remote method 'pocketCheckIn': Error: 网络请求超时`)
    expect(store.pocketAuthErrorMessage(error)).toBe('网络请求超时')
  })

  it('消息回包格式异常时只显示易读的错误提示', async () => {
    const { store } = await setup(ACCOUNT_A)
    const error = new Error(`Error invoking remote method 'pocketGetConversations': TypeError: 消息列表数据格式异常`)
    expect(store.pocketAuthErrorMessage(error)).toBe('消息列表数据格式异常')
  })
})
