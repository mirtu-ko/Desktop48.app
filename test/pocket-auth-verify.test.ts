import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cachedRoomChannelName,
  checkIn,
  checkRoomAnswer,
  detachPendingRoomPages,
  ensureAuthLoaded,
  followMember,
  getAuthState,
  getFollowedIds,
  getLinkedAccounts,
  getRoomChannel,
  getRoomEffectiveDressUp,
  getRoomLastMessages,
  getRoomMessages,
  getRoomSenderProfile,
  getServerChannels,
  getStarServerMap,
  hasRecentRoomAccess,
  hasSessionRoomAccess,
  hasUnlockedRoomGate,
  inspectRoomChannel,
  invalidateRoomAccess,
  invalidateRoomInfoCache,
  loginByCode,
  loginByPassword,
  loginBySiguaCode,
  loginByToken,
  logout,
  resetRoomSenderProfile,
  sendSms,
  setRoomChannelInspectListener,
  switchLinkedAccount,
  unfollowMember,
  verifyLogin,
} from '../src/main/pocket48/pocket-auth'

/**
 * pocket-auth 主进程接口契约：verifyLogin 的字段兜底与资料回写，以及登录退出 / 关注 / 房间频道与
 * 消息 / 小房间暗号 / 区号 / 客户端身份头。网络层用假 net 按 URL 分派响应，断言请求体与写盘。
 */

/** 假 net 测试环境：replies 按 URL 子串分派回包，networkError=true 时触发 request error */
interface Env {
  requests: Array<{ url: string, body: Record<string, unknown>, headers: Record<string, string> }>
  files: Map<string, Record<string, unknown>>
  stored: Record<string, unknown> | null
  written: Record<string, unknown> | null
  replies: Record<string, { status?: number, body?: unknown, networkError?: boolean, delay?: number, retryAfter?: string | string[], date?: string | string[] }>
}

const ACCOUNTS_PATH = join('/tmp/pocket-auth-verify-test', 'pocket48-accounts.json')

const env = vi.hoisted(() => ({
  requests: [] as Array<{ url: string, body: Record<string, unknown>, headers: Record<string, string> }>,
  files: new Map<string, Record<string, unknown>>(),
  stored: null as Record<string, unknown> | null,
  written: null as Record<string, unknown> | null,
  replies: {} as Record<string, { status?: number, body?: unknown, networkError?: boolean, delay?: number, retryAfter?: string | string[], date?: string | string[] }>,
}) satisfies Env)

// env.stored 兼容旧用例：映射到多账号文件槽；其它 JSON 文件（如设备 id）各走各的路径
Object.defineProperty(env, 'stored', {
  get: () => env.files.get(ACCOUNTS_PATH) ?? null,
  set: (value: Record<string, unknown> | null) => {
    if (value == null)
      env.files.delete(ACCOUNTS_PATH)
    else
      env.files.set(ACCOUNTS_PATH, value)
  },
  configurable: true,
})

vi.mock('electron', () => {
  /** 模拟 net.request：end() 后异步回响应，与真实时序一致（response 事件在 data/end 之前） */
  const request = (options: { url: string }) => {
    const responseHandlers: Array<(response: unknown) => void> = []
    const errorHandlers: Array<(error: Error) => void> = []
    const headers: Record<string, string> = {}
    let body = ''
    return {
      setHeader: (key: string, value: string) => { headers[key] = value },
      write: (chunk: string) => { body += chunk },
      abort: vi.fn(),
      on: (event: string, callback: (argument: unknown) => void) => {
        if (event === 'response')
          responseHandlers.push(callback)
        else if (event === 'error')
          errorHandlers.push(callback)
      },
      end: () => {
        env.requests.push({ url: options.url, body: JSON.parse(body || '{}'), headers: { ...headers } })
        const reply = Object.entries(env.replies).find(([key]) => options.url.includes(key))?.[1]
          ?? { status: 200, body: { success: true } }
        setTimeout(() => {
          if (reply.networkError) {
            for (const callback of errorHandlers)
              callback(new Error('network down'))
            return
          }
          const dataHandlers: Array<(chunk: Buffer) => void> = []
          const endHandlers: Array<() => void> = []
          const response = {
            statusCode: reply.status ?? 200,
            headers: { 'retry-after': reply.retryAfter, 'date': reply.date },
            on: (event: string, callback: (argument?: unknown) => void) => {
              if (event === 'data')
                dataHandlers.push(callback as (chunk: Buffer) => void)
              else if (event === 'end')
                endHandlers.push(callback as () => void)
            },
          }
          for (const callback of responseHandlers)
            callback(response)
          if (reply.body !== undefined) {
            const payload = Buffer.from(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), 'utf8')
            for (const callback of dataHandlers)
              callback(payload)
          }
          for (const callback of endHandlers)
            callback()
        }, reply.delay ?? 0)
      },
    }
  }
  return {
    app: { getPath: () => '/tmp/pocket-auth-verify-test' },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
      decryptStringAsync: async (value: Buffer) => ({ result: value.toString('utf8'), shouldReEncrypt: false }),
    },
    net: { request },
  }
})

vi.mock('../src/main/safe-json-file-sync', () => ({
  SafeJSONFileSync: class {
    constructor(private readonly filePath: string) {}
    read() { return env.files.get(this.filePath) ?? null }
    write(data: Record<string, unknown>) {
      env.files.set(this.filePath, data)
      if (this.filePath === ACCOUNTS_PATH)
        env.written = data
    }

    remove() { env.files.delete(this.filePath) }
  },
}))

// 被测模块的 '../logger' 被 vitest 别名指向 test/stubs/logger，日志断言必须 mock 这份替身
const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('./stubs/logger', () => ({ ...loggerMock, isVerboseEnabled: () => true }))

const STORED = {
  mobile: '13800138000',
  tokenEnc: '',
  tokenPlain: 'test-token',
  nickname: '旧昵称',
  avatar: 'https://example.com/old.png',
  userId: '10001',
  savedAt: 1_700_000_000_000,
}

const ACCOUNT_ID = 'acc-1'

/** 以多账号文件形态写入唯一激活账号（测试桩只有单槽，所有读写都落在这一份文件上） */
function seedAccount(account: Record<string, unknown>): void {
  env.stored = {
    version: 1,
    activeId: ACCOUNT_ID,
    accounts: [{ id: ACCOUNT_ID, lastUsedAt: 1, ...account }],
  }
}

function clearAccountFile(): void {
  env.stored = null
}

function writtenAccount(): Record<string, unknown> {
  const accounts = env.written?.accounts as Record<string, unknown>[] | undefined
  const activeId = env.written?.activeId
  return accounts?.find(account => account.id === activeId) ?? accounts?.[0] ?? {}
}

/** 默认回包：资料（扁平 content）+ 钱包 + 签到 */
function defaultReplies() {
  return {
    'user/info/reload': {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: {
          nickname: '新昵称',
          userId: 10002,
          avatar: 'https://example.com/new.png',
          level: 7,
          support: 456,
          fansNum: 12345,
          likeCount: 678,
          signature: '今天也要元气满满',
          verification: true,
        },
      },
    },
    'user/money': {
      status: 200,
      body: { status: 200, success: true, content: { moneyPay: 12.5, moneyFree: 3, moneyTotal: 15.5 } },
    },
    'user/api/v1/checkin': {
      status: 200,
      body: { status: 200, success: true, content: { addExp: 10, addMoney: 5, addSupport: 20, days: 3 } },
    },
  }
}

beforeEach(async () => {
  env.requests.length = 0
  env.written = null
  env.replies = defaultReplies()
  // 发言资料与明文 token 都是模块级缓存：先清掉，再按本例的 env.stored 重新载入
  resetRoomSenderProfile()
  logout()
  seedAccount(STORED)
  await ensureAuthLoaded()
  loggerMock.debug.mockClear()
})

describe('pocket-auth verifyLogin', () => {
  it('验证登录时保留数字形式的 19 位账号 ID', async () => {
    env.replies['user/info/reload'] = { status: 200, body: '{"status":200,"success":true,"content":{"userId":1234567890123456789,"nickname":"星月"}}' }
    expect((await verifyLogin()).userId).toBe('1234567890123456789')
  })

  it('验证通过时汇总服务端资料、社交数据与钱包余额', async () => {
    const result = await verifyLogin()
    expect(result.valid).toBe(true)
    expect(result.nickname).toBe('新昵称')
    expect(result.userId).toBe('10002')
    expect(result.level).toBe('7')
    expect(result.moneyOk).toBe(true)
    expect(result.moneyPay).toBe(12.5)
    expect(result.moneyFree).toBe(3)
    expect(result.moneyTotal).toBe(15.5)
    expect(result.support).toBe('456')
    expect(result.fans).toBe('12345')
    expect(result.likes).toBe('678')
    expect(result.signature).toBe('今天也要元气满满')
    expect(result.verified).toBe(true)
    expect(result.message).toBe('登录有效')
    // 钱包请求体额外带 token（请求头那份由 postPocket 统一补，48tools 同款）
    const moneyRequest = env.requests.find(r => r.url.includes('user/money'))
    expect(moneyRequest?.body).toEqual({ token: 'test-token' })
  })

  it('验证通过后用服务端最新资料回写本地凭证（token 不动）', async () => {
    await verifyLogin()
    expect(writtenAccount()).toMatchObject({
      nickname: '新昵称',
      avatar: 'https://example.com/new.png',
      userId: '10002',
      tokenPlain: 'test-token',
      savedAt: STORED.savedAt,
    })
  })

  it('资料无变化时不写盘', async () => {
    seedAccount({ ...STORED, nickname: '新昵称', avatar: 'https://example.com/new.png', userId: '10002' })
    await verifyLogin()
    expect(env.written).toBeNull()
  })

  it('token 失效时直接判定过期，不再请求后续接口', async () => {
    env.replies['user/info/reload'] = { status: 200, body: { status: 401005, success: false, message: 'token 失效' } }
    const result = await verifyLogin()
    expect(result.valid).toBe(false)
    expect(result.message).toBe('登录已过期，请重新登录')
    expect(env.requests).toHaveLength(1)
  })

  it('未登录时直接返回未登录，不发任何请求', async () => {
    clearAccountFile()
    const result = await verifyLogin()
    expect(result.valid).toBe(false)
    expect(result.message).toBe('未登录口袋48账号')
    expect(env.requests).toHaveLength(0)
  })

  it('钱包接口业务失败时静默降级，不影响登录态判定', async () => {
    env.replies['user/money'] = { status: 200, body: { status: 500, success: false, message: 'boom' } }
    const result = await verifyLogin()
    expect(result.valid).toBe(true)
    expect(result.moneyOk).toBe(false)
    expect(result.moneyTotal).toBe(0)
  })

  it('钱包接口网络异常时静默降级', async () => {
    env.replies['user/money'] = { networkError: true }
    const result = await verifyLogin()
    expect(result.valid).toBe(true)
    expect(result.moneyOk).toBe(false)
  })

  it('moneyTotal 缺失时用付费 + 免费兜底', async () => {
    env.replies['user/money'] = {
      status: 200,
      body: { status: 200, success: true, content: { moneyPay: 20, moneyFree: 5 } },
    }
    const result = await verifyLogin()
    expect(result.moneyOk).toBe(true)
    expect(result.moneyTotal).toBe(25)
  })

  it('社交字段缺失时返回空串，UI 据此隐藏对应条目', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: { status: 200, success: true, content: { nickname: '朴素用户', userId: 1, avatar: '' } },
    }
    const result = await verifyLogin()
    expect(result.fans).toBe('')
    expect(result.likes).toBe('')
    expect(result.signature).toBe('')
  })

  it('资料嵌在 userInfo 下时同样能提取（字段名逐个兜底）', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { userInfo: { nickname: '嵌套昵称', userId: 9, avatar: '', level: 3, fansTimes: '88' } },
      },
    }
    const result = await verifyLogin()
    expect(result.nickname).toBe('嵌套昵称')
    expect(result.userId).toBe('9')
    expect(result.level).toBe('3')
    expect(result.fans).toBe('88')
  })

  it('登录态暴露凭证保存时间与脱敏手机号', () => {
    const state = getAuthState()
    expect(state.loggedIn).toBe(true)
    expect(state.savedAt).toBe(STORED.savedAt)
    expect(state.mobileMasked).toBe('138****8000')
  })
})

describe('pocket-auth 主号和小号切换', () => {
  const links = {
    bigUserInfo: { userId: 10001, nickname: '主号' },
    smallUserInfo: [{ userId: 10002, nickname: '小号' }],
  }

  function profile(userId: number) {
    return { status: 200, success: true, content: { userId, token: 'profile-token', bigSmallInfo: links } }
  }

  it('列出已绑定账号，且只将展示信息交给渲染层', async () => {
    env.replies['user/info/reload'] = { body: profile(10001) }
    expect(await getLinkedAccounts()).toEqual({
      activeUserId: '10001',
      accounts: [
        { userId: '10001', nickname: '主号', avatar: '', isPrimary: true },
        { userId: '10002', nickname: '小号', avatar: '', isPrimary: false },
      ],
    })
  })

  it('保存目标账号的新会话，支持从小号切回主号', async () => {
    env.replies['user/info/reload'] = { body: profile(10001) }
    env.replies['bigsmall/switch/user'] = {
      body: { status: 200, success: true, content: { userId: 10002, token: 'small-token' } },
    }
    expect(await switchLinkedAccount('10002')).toMatchObject({ loggedIn: true, userId: '10002', nickname: '小号' })
    expect(env.requests.at(-1)?.body).toEqual({ toUserId: 10002, token: 'test-token' })
    expect(writtenAccount()).toMatchObject({ userId: '10002', tokenPlain: 'small-token' })

    env.replies['user/info/reload'] = { body: profile(10002) }
    env.replies['bigsmall/switch/user'] = {
      body: { status: 200, success: true, content: { userId: 10001, token: 'main-token' } },
    }
    expect(await switchLinkedAccount('10001')).toMatchObject({ userId: '10001', nickname: '主号' })
    expect(env.requests.at(-1)?.body).toEqual({ toUserId: 10001, token: 'small-token' })
  })

  it('拒绝未绑定账号和身份不匹配的回包，并保留当前会话', async () => {
    env.replies['user/info/reload'] = { body: profile(10001) }
    await expect(switchLinkedAccount('12345')).rejects.toThrow('未绑定')
    expect(env.requests).toHaveLength(1)

    env.replies['bigsmall/switch/user'] = {
      body: { status: 200, success: true, content: { userId: 12345, token: 'unexpected-token' } },
    }
    await expect(switchLinkedAccount('10002')).rejects.toThrow('切换结果不完整')
    expect(env.written).toBeNull()
    expect(getAuthState().userId).toBe('10001')

    env.replies['bigsmall/switch/user'] = {
      body: { status: 401005, success: false, message: 'token 失效' },
    }
    await expect(switchLinkedAccount('10002')).rejects.toThrow('登录已过期')
    expect(getAuthState().loggedIn).toBe(false)
  })
})

describe('pocket-auth checkIn', () => {
  it('返回签到奖励并携带登录 token', async () => {
    const result = await checkIn()
    expect(result).toEqual({ addExp: 10, addMoney: 5, addSupport: 20, days: 3 })
    const request = env.requests.find(item => item.url.includes('user/api/v1/checkin'))
    expect(request?.body).toEqual({})
    expect(request?.headers.token).toBe('test-token')
  })

  it('token 失效时清除本地凭证并拒绝', async () => {
    env.replies['user/api/v1/checkin'] = {
      status: 200,
      body: { status: 401005, success: false, message: 'token 失效' },
    }
    await expect(checkIn()).rejects.toThrow('登录已过期，请重新登录口袋48账号')
    expect(env.written).toMatchObject({ activeId: null })
    expect(writtenAccount()).toMatchObject({ expired: true, tokenPlain: '', id: ACCOUNT_ID })
  })
})

describe('pocket-auth 关注列表', () => {
  function replyIds(ids: number[], delay = 0) {
    env.replies['friendships/friends/id'] = {
      status: 200,
      body: { status: 200, success: true, content: { data: ids } },
      delay,
    }
  }

  function listRequests() {
    return env.requests.filter(r => r.url.includes('friendships/friends/id'))
  }

  it('前后台并发、启动后紧接的读取与分钟检查共享一份名单，5 分钟过期后重拉', async () => {
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      replyIds([10001])
      const [background, foreground] = await Promise.all([getFollowedIds(), getFollowedIds()])
      background.push(10002)
      expect(foreground).toEqual([10001])
      replyIds([10003])
      for (const elapsed of [284, 60_000, 299_999]) {
        clock.mockReturnValue(start + elapsed)
        await expect(getFollowedIds()).resolves.toEqual([10001])
      }
      expect(listRequests()).toHaveLength(1)
      clock.mockReturnValue(start + 300_000)
      await expect(getFollowedIds()).resolves.toEqual([10003])
      expect(listRequests()).toHaveLength(2)
    }
    finally {
      clock.mockRestore()
    }
  })

  it('手动刷新跳过空名单缓存，多个窗口与后台共用同一次刷新', async () => {
    replyIds([])
    await getFollowedIds()
    replyIds([10002])
    await expect(getFollowedIds()).resolves.toEqual([])
    const lists = await Promise.all([getFollowedIds(true), getFollowedIds(), getFollowedIds(true)])
    expect(lists).toEqual([[10002], [10002], [10002]])
    await expect(getFollowedIds()).resolves.toEqual([10002])
    expect(listRequests()).toHaveLength(2)
  })

  it('关注和取关成功后直接更新缓存，失败不改变名单', async () => {
    replyIds([10001])
    await getFollowedIds()
    env.replies['friendships/friends/add'] = { body: { success: true } }
    await followMember(10002)
    await expect(getFollowedIds()).resolves.toEqual([10001, 10002])
    env.replies['friendships/friends/remove'] = { body: { success: false, message: '失败' } }
    await expect(unfollowMember(10001)).rejects.toThrow('失败')
    await expect(getFollowedIds()).resolves.toEqual([10001, 10002])
    env.replies['friendships/friends/remove'] = { body: { success: true } }
    await unfollowMember(10001)
    await expect(getFollowedIds()).resolves.toEqual([10002])
    expect(listRequests()).toHaveLength(1)
  })

  it('迟到的关注列表回包不能覆盖期间已成功的关注和取关', async () => {
    replyIds([10001], 30)
    const pending = getFollowedIds()
    await Promise.all([followMember(10002), unfollowMember(10001)])
    await expect(pending).resolves.toEqual([10002])
    await expect(getFollowedIds()).resolves.toEqual([10002])
    expect(listRequests()).toHaveLength(1)
  })

  it('读失败后允许立即重试，不把失败当作空名单缓存', async () => {
    env.replies['friendships/friends/id'] = { networkError: true }
    await expect(getFollowedIds()).rejects.toThrow()
    replyIds([10001])
    await expect(getFollowedIds()).resolves.toEqual([10001])
    expect(listRequests()).toHaveLength(2)
  })

  it('切换账号隔离缓存和在途请求，旧回包不能覆盖新账号', async () => {
    replyIds([10001])
    await getFollowedIds()
    replyIds([10002], 30)
    const old = expect(getFollowedIds(true)).rejects.toThrow('登录状态已变更')
    logout()
    seedAccount({ ...STORED, userId: '10003', tokenPlain: 'another-token' })
    await ensureAuthLoaded()
    replyIds([10004])
    await expect(getFollowedIds()).resolves.toEqual([10004])
    await old
    await expect(getFollowedIds()).resolves.toEqual([10004])
    expect(listRequests()).toHaveLength(3)
  })

  it('getFollowedIds 解析 content.data 并过滤脏值', async () => {
    env.replies['friendships/friends/id'] = {
      status: 200,
      body: { status: 200, success: true, content: { data: ['10001', 10002, 0, -1, null, 'abc'] } },
    }
    await expect(getFollowedIds()).resolves.toEqual([10001, 10002])
  })

  it('data 缺失时返回空数组', async () => {
    env.replies['friendships/friends/id'] = { status: 200, body: { status: 200, success: true, content: {} } }
    await expect(getFollowedIds()).resolves.toEqual([])
  })

  it('未登录返回空数组且不发请求', async () => {
    clearAccountFile()
    await expect(getFollowedIds()).resolves.toEqual([])
    expect(env.requests).toHaveLength(0)
  })

  it('token 失效抛「登录已过期」', async () => {
    env.replies['friendships/friends/id'] = { status: 200, body: { status: 401005, success: false } }
    await expect(getFollowedIds()).rejects.toThrow('登录已过期')
  })

  it('接口业务失败抛原始 message', async () => {
    env.replies['friendships/friends/id'] = { status: 200, body: { status: 200, success: false, message: '炸了' } }
    await expect(getFollowedIds()).rejects.toThrow('炸了')
  })

  it('关注 / 取关带 toSourceId 与 toType=1（yaya 同款）', async () => {
    env.replies['friendships/friends/add'] = { status: 200, body: { status: 200, success: true } }
    env.replies['friendships/friends/remove'] = { status: 200, body: { status: 200, success: true } }
    await followMember(10001)
    await unfollowMember(10001)
    const add = env.requests.find(r => r.url.includes('friends/add'))
    const remove = env.requests.find(r => r.url.includes('friends/remove'))
    expect(add?.body).toEqual({ toSourceId: 10001, toType: 1 })
    expect(remove?.body).toEqual({ toSourceId: 10001, toType: 1 })
  })

  it('关注 / 取关成功后失效关注成员映射缓存', async () => {
    env.replies['star/server/map/get'] = {
      status: 200,
      body: { status: 200, success: true, content: { userServerMap: { 10001: 's1' } } },
    }
    env.replies['friendships/friends/add'] = { status: 200, body: { status: 200, success: true } }
    env.replies['friendships/friends/remove'] = { status: 200, body: { status: 200, success: true } }

    await getStarServerMap()
    await followMember(10002)
    await getStarServerMap()
    await unfollowMember(10002)
    await getStarServerMap()

    expect(env.requests.filter(r => r.url.includes('star/server/map/get'))).toHaveLength(3)
  })

  it('关注业务失败抛错（调用方静默降级）', async () => {
    env.replies['friendships/friends/add'] = { status: 200, body: { status: 200, success: false, message: '已关注' } }
    await expect(followMember(10001)).rejects.toThrow('已关注')
  })

  it('未登录时关注直接抛错，不发请求', async () => {
    clearAccountFile()
    await expect(followMember(10001)).rejects.toThrow('未登录')
    expect(env.requests).toHaveLength(0)
  })
})

describe('pocket-auth 成员房间', () => {
  it('getRoomChannel：starId + targetType=1 解析出 serverId 与 channelId', async () => {
    env.replies['im/server/jump'] = {
      status: 200,
      body: { status: 200, success: true, content: { serverId: 888, channelId: 999 } },
    }
    await expect(getRoomChannel(10001)).resolves.toEqual({ serverId: '888', channelId: '999' })
    const request = env.requests.find(r => r.url.includes('im/server/jump'))
    expect(request?.body).toEqual({ starId: 10001, targetType: 1 })
  })

  it('getRoomChannel 未登录返回空频道，不发请求', async () => {
    clearAccountFile()
    await expect(getRoomChannel(10001)).resolves.toEqual({ serverId: '', channelId: '' })
    expect(env.requests).toHaveLength(0)
  })

  it('getRoomChannel token 失效抛「登录已过期」', async () => {
    env.replies['im/server/jump'] = { status: 200, body: { status: 401005, success: false } }
    await expect(getRoomChannel(10001)).rejects.toThrow('登录已过期')
  })

  it('同范围首页并发复用，不同范围独立；403 撤销该频道历史与提醒权限', async () => {
    const response = { status: 200, body: { success: true, status: 200, content: { message: [] } } }
    env.replies['team/message/list/homeowner'] = response
    env.replies['team/message/list/all'] = response
    const first = getRoomMessages('999', '888')
    expect(getRoomMessages('999', '888')).toBe(first)
    await Promise.all([first, getRoomMessages('999', '888', 0, 'all')])
    expect(env.requests.filter(r => r.url.includes('team/message/list/'))).toHaveLength(2)
    expect(hasRecentRoomAccess('888', '999')).toBe(true)
    expect(hasRecentRoomAccess('888', '777')).toBe(false)
    env.replies['team/message/list/homeowner'] = { status: 200, body: { status: 403, success: false, message: '暂无权限' } }
    await expect(getRoomMessages('999', '888')).rejects.toThrow('暂无权限')
    expect(hasSessionRoomAccess('888', '999')).toBe(false)
  })

  it('重连将旧首页与新一轮请求分开，保留已确认的读取权限和其他频道的在途合并', async () => {
    env.replies['team/message/list/homeowner'] = { status: 200, body: { success: true, status: 200, content: { message: [] } } }
    await getRoomMessages('999', '888')
    const old = getRoomMessages('999', '888')
    const other = getRoomMessages('777', '888')
    detachPendingRoomPages('888', '999')
    expect(hasSessionRoomAccess('888', '999')).toBe(true)
    const current = getRoomMessages('999', '888')
    expect(current).not.toBe(old)
    expect(getRoomMessages('999', '888')).toBe(current)
    expect(getRoomMessages('777', '888')).toBe(other)
    await Promise.all([old, other, current])
  })

  it.each([200, 403])('读取 QChat 历史被拒后，旧 HTTP 首页的 %i 回包作废，下一次重新读取', async (status) => {
    env.replies['team/message/list/homeowner'] = { status: 200, body: { success: true, status: 200, content: { message: [] } } }
    await getRoomMessages('999', '888')
    const success = env.replies['team/message/list/homeowner']
    env.replies['team/message/list/homeowner'] = { ...success, status }
    const oldPage = getRoomMessages('999', '888')
    env.replies['team/message/list/homeowner'] = success
    invalidateRoomAccess('888', '999')
    expect(hasSessionRoomAccess('888', '999')).toBe(false)
    const newPage = getRoomMessages('999', '888')
    expect(newPage).not.toBe(oldPage)
    await expect(oldPage).rejects.toThrow('房间访问状态已变更')
    await expect(newPage).resolves.toMatchObject({ messages: [] })
    expect(hasRecentRoomAccess('888', '999')).toBe(true)
  })

  it('普通消息接口直接返回 HTTP 403 时撤销阅读权限，和业务拒绝一致', async () => {
    env.replies['team/message/list/homeowner'] = { status: 200, body: { success: true, status: 200, content: { message: [] } } }
    await getRoomMessages('999', '888')
    env.replies['team/message/list/homeowner'] = { status: 403, body: {} }
    await expect(getRoomMessages('999', '888')).rejects.toMatchObject({ code: 'ROOM_ACCESS_DENIED', status: 403 })
    expect(hasSessionRoomAccess('888', '999')).toBe(false)
  })

  it.each(['seconds', 'date', 'business'])('消息限流 %s 跨范围生效，冷却后允许读取', async (mode) => {
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const delay = mode === 'business' ? 30_000 : 90_000
      env.replies['team/message/list/homeowner'] = mode === 'business'
        ? { body: { success: false, status: 429 } }
        : { status: 429, retryAfter: mode === 'seconds' ? ['90'] : new Date(now + delay).toUTCString() }
      const before = env.requests.length
      await expect(getRoomMessages('999', '888')).rejects.toMatchObject({ httpStatus: 429, retryAfterMs: delay })
      clock.mockReturnValue(now + delay - 1)
      await expect(getRoomMessages('123', '888', 0, 'all')).rejects.toThrow('HTTP 429')
      expect(env.requests).toHaveLength(before + 1)
      clock.mockReturnValue(now + delay)
      env.replies['team/message/list/all'] = { body: { success: true, content: { message: [] } } }
      await expect(getRoomMessages('123', '888', 0, 'all')).resolves.toMatchObject({ messages: [] })
      expect(env.requests).toHaveLength(before + 2)
    }
    finally {
      clock.mockRestore()
    }
  })

  it.each([
    { retryAfter: '0', expected: 5000 },
    { retryAfter: '900', expected: 900_000 },
    { retryAfter: '99999999999', expected: 3_600_000 },
    { retryAfter: '9'.repeat(400), expected: 3_600_000 },
    { retryAfter: 'not a date', expected: 30_000 },
    { retryAfter: '-1', expected: 30_000 },
    { retryAfter: 'Sun, 06 Nov 2095 08:49:37 GMT', expected: 3_600_000 },
    { retryAfter: 'Sun, 06 Nov 1994 08:50:37 GMT', date: ['Sun, 06 Nov 1994 08:49:37 GMT'], expected: 60_000 },
    { retryAfter: 'Sun, 06 Nov 1994 08:49:36 GMT', date: 'Sun, 06 Nov 1994 08:49:37 GMT', expected: 5000 },
  ])('处理 Retry-After 边界与服务端时钟偏差 #%#', async ({ retryAfter, date, expected }) => {
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      env.replies['team/message/list/homeowner'] = { status: 429, retryAfter, date }
      await expect(getRoomMessages('999', '888')).rejects.toMatchObject({ httpStatus: 429, retryAfterMs: expected })
      clock.mockReturnValue(now + expected)
      env.replies['team/message/list/homeowner'] = { body: { success: true } }
      await expect(getRoomMessages('999', '888')).resolves.toMatchObject({ messages: [] })
    }
    finally {
      clock.mockRestore()
    }
  })

  it('并发 429 只升一档，旧请求迟到成功也不能清掉新冷却', async () => {
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      env.replies['team/message/list/homeowner'] = { body: { success: true }, delay: 15 }
      const old = getRoomMessages('old', '888')
      env.replies['team/message/list/homeowner'] = { status: 429 }
      const errors = await Promise.allSettled([getRoomMessages('a', '888'), getRoomMessages('b', '888')])
      expect(errors.every(r => r.status === 'rejected')).toBe(true)
      await old
      await expect(getRoomMessages('c', '888')).rejects.toMatchObject({ retryAfterMs: 30_000 })
      clock.mockReturnValue(now + 30_000)
      await expect(getRoomMessages('c', '888')).rejects.toMatchObject({ retryAfterMs: 60_000 })
      clock.mockReturnValue(now + 90_000)
      env.replies['team/message/list/homeowner'] = { body: { success: true } }
      await expect(getRoomMessages('a', '888')).resolves.toMatchObject({ messages: [] })
    }
    finally {
      clock.mockRestore()
    }
  })

  it('getRoomMessages：四参请求体，解析 message 数组与 nextTime 游标', async () => {
    env.replies['team/message/list/homeowner'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: {
          nextTime: 123,
          message: [
            { msgIdServer: '1', msgIdClient: 'c1', msgType: 'TEXT', msgTime: 100, bodys: '你好', extInfo: '{}' },
            { msgIdServer: '2', msgIdClient: 'c2', msgType: 'IMAGE', msgTime: 200, bodys: '', extInfo: '' },
          ],
        },
      },
    }
    const result = await getRoomMessages('999', '888', 0)
    expect(result.nextTime).toBe(123)
    expect(result.messages).toHaveLength(2)
    expect(result.messages[0]).toMatchObject({ msgIdClient: 'c1', msgType: 'TEXT', msgTime: 100, bodys: '你好' })
    const request = env.requests.find(r => r.url.includes('team/message/list/homeowner'))
    expect(request?.body).toEqual({ channelId: 999, serverId: 888, nextTime: 0, limit: 50 })
  })

  it('getRoomMessages：兼容 messageList 字段名并过滤脏条目', async () => {
    env.replies['team/message/list/homeowner'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { nextTime: 0, messageList: [{ msgIdClient: 'c1', msgType: 'TEXT', msgTime: 1, bodys: 'hi' }, null, 'x'] },
      },
    }
    const result = await getRoomMessages('999', '888')
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].msgIdClient).toBe('c1')
    // bodys/extInfo 非字符串时序列化兜底，渲染层 parseJson 仍可解析
    expect(result.messages[0].extInfo).toBe('{}')
  })

  it('getRoomMessages 未登录抛错，不发请求', async () => {
    clearAccountFile()
    await expect(getRoomMessages('999', '888')).rejects.toThrow('未登录')
    expect(env.requests).toHaveLength(0)
  })

  it('getRoomMessages 业务失败抛原始 message', async () => {
    env.replies['team/message/list/homeowner'] = { status: 200, body: { status: 200, success: false, message: '频道不存在' } }
    await expect(getRoomMessages('999', '888')).rejects.toThrow('频道不存在')
  })

  it('getRoomLastMessages：serverIdList 批量请求，解析 lastMsgList', async () => {
    env.replies['team/classic/last/message/get'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: {
          lastMsgList: [
            { channelId: '999', starName: '甲', msgContent: '{"messageType":"TEXT","text":"晚安"}', msgTime: 300, unreadCount: 2 },
            { channelId: '998', starName: '乙', msgContent: '在吗', msgTime: 200 },
            null,
          ],
        },
      },
    }
    const list = await getRoomLastMessages(['888', '887'])
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ channelId: '999', starName: '甲', msgTime: 300, unreadCount: 2 })
    expect(list[0].msgContent).toBe('{"messageType":"TEXT","text":"晚安"}')
    expect(JSON.stringify(loggerMock.debug.mock.calls)).not.toContain('晚安')
    const request = env.requests.find(r => r.url.includes('team/classic/last/message/get'))
    expect(request?.body).toEqual({ serverIdList: [888, 887] })
  })

  it('相同 server 集合的并发预览只发一次，子集与完成后的刷新各自查询', async () => {
    env.replies['team/classic/last/message/get'] = { status: 200, body: { status: 200, success: true, content: { lastMsgList: [] } } }
    await Promise.all([
      getRoomLastMessages(['888', '887']),
      getRoomLastMessages(['887', '888', '887']),
      getRoomLastMessages(['888']),
    ])
    expect(env.requests).toHaveLength(2)
    await getRoomLastMessages(['888', '887'])
    expect(env.requests).toHaveLength(3)
  })

  it('getRoomLastMessages：空 serverIds 不发请求，返回空数组', async () => {
    await expect(getRoomLastMessages([])).resolves.toEqual([])
    await expect(getRoomLastMessages(['0', 'x'])).resolves.toEqual([])
    expect(env.requests).toHaveLength(0)
  })

  it('getRoomLastMessages token 失效抛「登录已过期」', async () => {
    env.replies['team/classic/last/message/get'] = { status: 200, body: { status: 401003, success: false } }
    await expect(getRoomLastMessages(['888'])).rejects.toThrow('登录已过期')
  })

  it('getRoomLastMessages 业务失败抛原始 message（调用方静默降级无预览）', async () => {
    env.replies['team/classic/last/message/get'] = { status: 200, body: { status: 200, success: false, message: '服务不存在' } }
    await expect(getRoomLastMessages(['888'])).rejects.toThrow('服务不存在')
  })

  it('getRoomLastMessages：占位 id 0 不进 msgKey，退回 msgTime:msgContent 兜底', async () => {
    // 字符串 '0' 是真值，直接拼链会让 msgKey 恒为 '0'、连续占位消息漏判未读（数字 0 本就走兜底）
    env.replies['team/classic/last/message/get'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: {
          lastMsgList: [
            { channelId: '1', msgContent: 'a', msgTime: 1, msgidClient: '0', msgIdClient: 0, msgIdServer: '0' },
            { channelId: '2', msgContent: 'b', msgTime: 2, msgidClient: 'real-1' },
            { channelId: '3', msgContent: 'c', msgTime: 3 },
          ],
        },
      },
    }
    const list = await getRoomLastMessages(['888'])
    expect(list.map(item => item.msgKey)).toEqual(['1:a', 'real-1', '3:c'])
  })

  it('频道列表 60s 内复用同一次请求，force 才重拉（渲染层取名字与主进程枚举共用）', async () => {
    const detailRequests = () => env.requests.filter(item => item.url.includes('seine/server/detail')).length
    await getServerChannels('9990001')
    expect(detailRequests()).toBe(1)
    // 同一次选中里两边各要一次：第二次直接吃缓存
    await getServerChannels('9990001')
    expect(detailRequests()).toBe(1)
    // 旧频道刚失效要立刻看新列表：force 绕过缓存
    await getServerChannels('9990001', true)
    expect(detailRequests()).toBe(2)
  })
})

describe('pocket-auth checkRoomAnswer', () => {
  /** 真实校验端点，详见 pocket-room-api.ts 的 checkRoomAnswer 注释 */
  const VERIFY = 'team/channel/question/answer/verify'

  it('空输入 / 缺题面：不发请求，按未通过返回', async () => {
    await expect(checkRoomAnswer('40948216', '986', '   '))
      .resolves
      .toMatchObject({ ok: false, reason: 'wrong', message: '请输入暗号' })
    await expect(checkRoomAnswer('40948216', '', '芝麻开门'))
      .resolves
      .toMatchObject({ ok: false, reason: 'wrong' })
    expect(env.requests).toHaveLength(0)
  })

  it('旧万能暗号已无本地直通：照常发校验请求，按服务端结果返回', async () => {
    env.replies[VERIFY] = { status: 200, body: { status: 500, success: false, message: '回答错误' } }
    await expect(checkRoomAnswer('40948216', '986', '18951002'))
      .resolves
      .toMatchObject({ ok: false, reason: 'wrong', message: '回答错误' })
    expect(env.requests.find(r => r.url.includes(VERIFY))?.body).toEqual({ answer: '18951002', questionId: 986 })
  })

  it('服务端 success 才算通过；questionId 按 long 传数字、answer 去首尾空白', async () => {
    env.replies[VERIFY] = { status: 200, body: { status: 200, success: true } }
    await expect(checkRoomAnswer('40948216', '986', ' 1126170193 ')).resolves.toEqual({ ok: true, via: 'server' })
    const request = env.requests.find(r => r.url.includes(VERIFY))
    expect(request?.body).toEqual({ answer: '1126170193', questionId: 986 })
  })

  it('服务端判错：透传服务端文案、reason=wrong', async () => {
    env.replies[VERIFY] = { status: 200, body: { status: 500, success: false, message: '回答错误' } }
    await expect(checkRoomAnswer('40948216', '986', 'zzz9'))
      .resolves
      .toMatchObject({ ok: false, reason: 'wrong', message: '回答错误' })
  })

  it('问题不存在（questionId 服务端不认）同样按判错返回，不用本地文案覆盖', async () => {
    env.replies[VERIFY] = { status: 200, body: { status: 500, success: false, message: '问题不存在' } }
    await expect(checkRoomAnswer('40948216', '999999', 'zzz9'))
      .resolves
      .toMatchObject({ ok: false, reason: 'wrong', message: '问题不存在' })
  })

  it('校验接口不可达时不冒充「回答错误」，返回 unverified', async () => {
    env.replies[VERIFY] = { status: 404, body: {} }
    await expect(checkRoomAnswer('40948216', '986', 'zzz9'))
      .resolves
      .toMatchObject({ ok: false, reason: 'unverified' })
  })

  it('token 失效上抛，不吞成校验失败', async () => {
    env.replies[VERIFY] = { status: 200, body: { status: 401005, success: false } }
    await expect(checkRoomAnswer('40948216', '986', 'zzz9')).rejects.toThrow('登录已过期')
  })
})

describe('pocket-auth 客户端身份（主身份恒为口袋48 Android 档）', () => {
  /** 取某个已发出请求的请求头；找不到即抛（比非空断言给出更清楚的失败原因） */
  function headersOf(urlPart: string): Record<string, string> {
    const found = env.requests.find(item => item.url.includes(urlPart))
    if (!found)
      throw new Error(`未发出请求：${urlPart}`)
    return found.headers
  }

  it('主 App 报口袋48 特征，seine 接口单独报塞纳河48 特征（Android UA + 带空格 UTF-8 Content-Type）', async () => {
    await getRoomChannel(10001)
    // force：频道列表有 60s 进程内缓存，这里要的是真实请求头
    await getServerChannels('1213951', true)

    const main = headersOf('im/api/v1/im/server/jump')
    expect(main['User-Agent'])
      .toBe('PocketFans201807/7.1.44_26092001 (23013RK75C:Android 14;Xiaomi UKQ1.231003.002 release-keys)')
    expect(main['Content-Type']).toBe('application/json; charset=UTF-8')
    expect(main).not.toHaveProperty('X-Custom-Device-Type')
    const mainAppInfo = JSON.parse(main.appInfo)
    expect(mainAppInfo).toMatchObject({
      vendor: 'Xiaomi',
      appName: 'pocket48',
      appVersion: '7.1.44',
      appBuild: '26092001',
      osType: 'android',
      osVersion: '14',
      deviceName: '23013RK75C',
    })
    // Android 档设备 ID 持久化为 16 位小写 IMEI 形状
    expect(mainAppInfo.deviceId).toMatch(/^[0-9a-f]{16}$/)

    // seine 接口：该服务只认塞纳河48 客户端特征，另带 X-Custom-Device-Type 头
    const seine = headersOf('im/api/seine/server/detail')
    expect(seine['X-Custom-Device-Type']).toBe('ANDROID')
    expect(seine['User-Agent'])
      .toBe('PocketFans201807/1.3.4_26092001 (23013RK75C:Android 14;Xiaomi UKQ1.231003.002 release-keys)')
    expect(JSON.parse(seine.appInfo)).toMatchObject({ appName: 'seine48', appVersion: '1.3.4' })
  })

  it('身份特征不自带 pa / token，由 postPocket 统一补（避免签名被覆盖）', async () => {
    await getRoomChannel(10001)
    await getServerChannels('1213951', true)
    // 两个请求都带上了签名与 token（由调用方补）
    for (const urlPart of ['im/api/v1/im/server/jump', 'im/api/seine/server/detail']) {
      const headers = headersOf(urlPart)
      expect(headers.pa).toBeTruthy()
      expect(headers.token).toBe('test-token')
    }
  })
})

/**
 * 房间发言者资料（ext.user）：等级 / 身份组 / 徽章只有 reload 会给；失败不得写缓存，否则整个会话停在降级值。
 */
describe('pocket-auth 房间发言资料', () => {
  it('reload 失败时按登录态兜底，且不把降级值写进缓存', async () => {
    env.replies['user/info/reload'] = { networkError: true }
    await expect(getRoomSenderProfile()).resolves.toMatchObject({
      userId: '10001',
      nickname: '旧昵称',
      level: 0,
      vip: false,
      badge: [],
    })

    // 恢复后必须拿到真实资料；若失败时缓存了 base，这里仍是 level 0
    env.replies['user/info/reload'] = {
      status: 200,
      body: { status: 200, success: true, content: { level: 9, roleId: 2, vip: true, badge: ['勋章'] } },
    }
    await expect(getRoomSenderProfile()).resolves.toMatchObject({ level: 9, roleId: 2, vip: true, badge: ['勋章'] })
  })

  it('补全成功后缓存，后续发言不再重复请求', async () => {
    await getRoomSenderProfile()
    const requestsAfterFirst = env.requests.filter(item => item.url.includes('user/info/reload')).length
    await getRoomSenderProfile()
    expect(env.requests.filter(item => item.url.includes('user/info/reload'))).toHaveLength(requestsAfterFirst)
  })
})

/** 区号：发码 / 登录 / 凭证落盘三处的 area 归一化与展示。 */
describe('pocket-auth 区号处理', () => {
  it('发码缺省区号时按 86 提交', async () => {
    env.replies['sms/send_sms'] = { status: 200, body: { status: 200, success: true, message: 'OK' } }
    await sendSms('13800138000')
    const request = env.requests.find(r => r.url.includes('sms/send_sms'))
    expect(request?.body).toEqual({ mobile: '13800138000', area: '86', businessCode: 1, intelligenceToken: '' })
  })

  it('发码区号带 + 前缀时归一化为纯数字', async () => {
    env.replies['sms/send_sms'] = { status: 200, body: { status: 200, success: true, message: 'OK' } }
    await sendSms('23000000', '+852')
    const request = env.requests.find(r => r.url.includes('sms/send_sms'))
    expect(request?.body).toEqual({ mobile: '23000000', area: '852', businessCode: 1, intelligenceToken: '' })
  })

  it('发码对 86 坚持 11 位，其他区号放宽到 4-15 位', async () => {
    env.replies['sms/send_sms'] = { status: 200, body: { status: 200, success: true, message: 'OK' } }
    await expect(sendSms('1380013800', '86')).rejects.toThrow('请输入 11 位手机号')
    await expect(sendSms('138001380000', '86')).rejects.toThrow('请输入 11 位手机号')
    await expect(sendSms('230', '852')).rejects.toThrow('请输入有效的手机号')
    await expect(sendSms('2300000000000000', '852')).rejects.toThrow('请输入有效的手机号')
    // 4 位与 15 位边界值放行
    await sendSms('2300', '852')
    await sendSms('230000000000000', '852')
    expect(env.requests).toHaveLength(2)
  })

  it('登录请求体带区号，凭证落盘记录同一区号', async () => {
    env.replies['login/app/app_login'] = {
      status: 200,
      body: { status: 200, success: true, content: { token: 'tok-1' } },
    }
    await loginByCode('23000000', '432613', '+852')
    const request = env.requests.find(r => r.url.includes('login/app/app_login'))
    expect(request?.body).toEqual({
      mobileCodeLogin: { mobile: '23000000', code: '432613', area: '852' },
      loginType: 'MOBILE_SMS_CODE',
      deviceToken: '',
    })
    expect(writtenAccount()).toMatchObject({ mobile: '23000000', area: '852', tokenPlain: 'tok-1' })
    // 落盘内容回读即为登录态展示（mock 的 write 不同步 stored，手动回灌；头 2 尾 2 脱敏）
    env.stored = env.written
    expect(getAuthState().mobileMasked).toBe('+852 23****00')
  })

  it('token 登录的手机号无区号语义，按 86 存档', async () => {
    await loginByToken('pasted-token', '13800138000')
    expect(writtenAccount()).toMatchObject({ mobile: '13800138000', area: '86' })
  })

  it('旧版凭证无 area 字段时按 86 展示，不带前缀', async () => {
    seedAccount({ ...STORED })
    expect(getAuthState().mobileMasked).toBe('138****8000')
  })

  it('资料回写保留区号字段不丢', async () => {
    seedAccount({ ...STORED, area: '852' })
    await verifyLogin()
    expect(writtenAccount()).toMatchObject({ area: '852', nickname: '新昵称' })
    expect(getAuthState().mobileMasked).toBe('+852 13****00')
  })
})

/** 密码登录：请求体、官方 AES 加密结果与错误透传。 */
describe('pocket-auth 密码登录', () => {
  it('按官方协议提交 AES-ECB 密文，成功落盘 86 区号', async () => {
    env.replies['login/app/app_login'] = {
      status: 200,
      body: { status: 200, success: true, content: { token: 'tok-pwd' } },
    }
    await loginByPassword('13800138000', 'test1234')
    const request = env.requests.find(r => r.url.includes('login/app/app_login'))
    expect(request?.body).toEqual({
      loginType: 'MOBILE_PWD',
      loginMobile: {
        mobile: '13800138000',
        // AES-128-ECB("7yy4tjcw12aipo2c") + Base64；对端是官方 APK 的簾齇簾鼕鱅.鷙籲矡
        pwd: 'Ls5e3fuwHk/8M0VWhhS4Xg==',
      },
      intelligenceToken: '',
      deviceToken: '',
    })
    expect(writtenAccount()).toMatchObject({ mobile: '13800138000', area: '86', tokenPlain: 'tok-pwd' })
  })

  it('服务端密码错误原样透出提示', async () => {
    env.replies['login/app/app_login'] = {
      status: 200,
      body: { status: 500, success: false, message: '手机号不存在或密码不正确', content: null },
    }
    await expect(loginByPassword('13800138000', 'wrong')).rejects.toThrow('手机号不存在或密码不正确')
  })

  it('仅接受大陆 11 位手机号，密码只做非空校验', async () => {
    await expect(loginByPassword('1380013800', 'test1234')).rejects.toThrow('请输入 11 位手机号')
    await expect(loginByPassword('13800138000', '   ')).rejects.toThrow('请输入密码')
  })
})

/** 丝瓜账号登录：OAuth code 换 token 的请求体与错误透传。 */
describe('pocket-auth 丝瓜账号登录', () => {
  it('用 SG / loginSG.sgCode 提交，成功落盘但不伪造手机号', async () => {
    env.replies['login/app/app_login'] = {
      status: 200,
      body: { status: 200, success: true, content: { token: 'tok-sg' } },
    }
    await loginBySiguaCode('  oauth-code-123  ')
    const request = env.requests.find(r => r.url.includes('login/app/app_login'))
    expect(request?.body).toEqual({
      loginType: 'SG',
      loginSG: { sgCode: 'oauth-code-123' },
      intelligenceToken: '',
      deviceToken: '',
    })
    expect(writtenAccount()).toMatchObject({ mobile: '', area: '86', tokenPlain: 'tok-sg' })
    expect(getAuthState().mobileMasked).toBe('')
  })

  it('服务端拒绝时原样透出提示', async () => {
    env.replies['login/app/app_login'] = {
      status: 200,
      body: { status: 500, success: false, message: '系统处理异常', content: null },
    }
    await expect(loginBySiguaCode('bad-code')).rejects.toThrow('系统处理异常')
  })

  it('空 code 在本地拦截，不发请求', async () => {
    await expect(loginBySiguaCode('   ')).rejects.toThrow('丝瓜授权 code 为空，请重试')
    expect(env.requests).toHaveLength(0)
  })
})

/**
 * 身份是常量（无档位 / 回退）：登录前、登录后与带凭证三种时机都用同一套口袋48 特征头。
 */
describe('pocket-auth 客户端身份', () => {
  function profileOf(request?: { headers: Record<string, string> }) {
    const appInfo = JSON.parse(request?.headers.appInfo || '{}') as Record<string, unknown>
    return {
      appName: appInfo.appName,
      appVersion: appInfo.appVersion,
      userAgent: request?.headers['User-Agent'] || '',
      deviceType: request?.headers['X-Custom-Device-Type'],
    }
  }

  it('未登录时的发码请求即带口袋48 特征头', async () => {
    env.replies['sms/send_sms'] = { status: 200, body: { status: 200, success: true, message: 'OK' } }
    await sendSms('13800138000')
    const profile = profileOf(env.requests.find(r => r.url.includes('sms/send_sms')))
    expect(profile.appName).toBe('pocket48')
    expect(profile.appVersion).toBe('7.1.44')
    expect(profile.userAgent).toContain('PocketFans201807/7.1.44_26092001')
    expect(profile.deviceType).toBeUndefined()
  })

  it('验证码登录：登录与随后的资料请求都用同一身份', async () => {
    env.replies['login/app/app_login'] = {
      status: 200,
      body: { status: 200, success: true, content: { token: 'tok-seine' } },
    }
    await loginByCode('13800138000', '432613', '86')
    expect(env.requests.length).toBeGreaterThan(1)
    for (const request of env.requests) {
      const profile = profileOf(request)
      expect(profile.appName).toBe('pocket48')
      expect(profile.deviceType).toBeUndefined()
    }
    // 凭证里不再记录身份档位
    expect(writtenAccount()).toMatchObject({ tokenPlain: 'tok-seine' })
    expect(writtenAccount()).not.toHaveProperty('clientProfile')
  })

  it('带凭证的请求同样用口袋48 身份，登录态不再回显档位', async () => {
    seedAccount({ ...STORED })
    await verifyLogin()
    const profile = profileOf(env.requests.find(r => r.url.includes('user/info/reload')))
    expect(profile.appName).toBe('pocket48')
    expect(profile.userAgent).toContain('PocketFans201807/7.1.44_26092001')
    expect(profile.deviceType).toBeUndefined()
    expect(getAuthState()).not.toHaveProperty('clientProfile')
  })

  it('旧凭证里的 clientProfile 字段被忽略，不影响身份', async () => {
    seedAccount({ ...STORED, clientProfile: 'pocket48' })
    await loginByToken('pasted-token', '13800138000')
    for (const request of env.requests) {
      expect(profileOf(request).appName).toBe('pocket48')
    }
    expect(writtenAccount()).toMatchObject({ tokenPlain: 'pasted-token' })
  })
})

/**
 * 明文 token 只在载入 / 保存时产生，读取不解密也不打日志；磁盘快照仍按原口径每次读盘。
 */
describe('pocket-auth 凭证载入', () => {
  const tokenLogs = () => loggerMock.debug.mock.calls.filter(([message]) => String(message).includes('token'))

  it('载入后频繁读取不再解密也不再打 token 日志', () => {
    expect(getAuthState().loggedIn).toBe(true)
    getAuthState()
    getAuthState()
    expect(tokenLogs()).toHaveLength(0)
  })

  it('重新载入会同步磁盘上的新凭证，且日志不输出明文 token', async () => {
    seedAccount({ ...STORED, tokenPlain: 'another-token' })
    await ensureAuthLoaded()
    expect(getAuthState().loggedIn).toBe(true)
    expect(tokenLogs()).toHaveLength(0)
    expect(JSON.stringify(loggerMock.debug.mock.calls)).not.toContain('another-token')
  })

  it('退出登录立即清空明文，登录态同步复位', () => {
    expect(getAuthState().loggedIn).toBe(true)
    logout()
    expect(getAuthState().loggedIn).toBe(false)
    expect(tokenLogs()).toHaveLength(0)
  })
})

describe('pocket-auth verifyLogin 实名状态', () => {
  it('未实名账号返回 verified=false', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { nickname: '新昵称', userId: 10002, verification: false },
      },
    }
    const result = await verifyLogin()
    expect(result.valid).toBe(true)
    expect(result.verified).toBe(false)
  })

  it('服务端下发 1 时也算已实名', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { nickname: '新昵称', userId: 10002, verification: 1 },
      },
    }
    await expect(verifyLogin()).resolves.toMatchObject({ verified: true })
  })
})

describe('pocket-auth room/info 短缓存', () => {
  it('小房间仅接受当前账号、频道和房主匹配的门禁成功回包，重新上锁即失效', async () => {
    invalidateRoomInfoCache()
    const ready = () => hasUnlockedRoomGate('s1', 'c1', 1)
    expect(ready()).toBe(false)
    env.replies['room/info'] = {
      status: 200,
      body: { success: true, content: { channelInfo: { channelId: 'c1', serverId: 's1', ownerId: 1, hasMsgBoard: 1 } } },
    }
    await inspectRoomChannel('c1')
    expect(ready()).toBe(true)
    expect(hasUnlockedRoomGate('s2', 'c1', 1)).toBe(false)
    expect(hasUnlockedRoomGate('s1', 'c1', 2)).toBe(false)
    env.replies['room/info'] = { status: 200, body: { success: false, status: 2002, message: '门禁' } }
    await inspectRoomChannel('c1', { force: true })
    expect(ready()).toBe(false)
    invalidateRoomInfoCache()
  })

  it('bigRoomMaxAgeMs 仅对明确确认的公开大房间放宽至 60s，小房间、已关闭频道及字段缺失频道均保持 5s 短缓存', async () => {
    invalidateRoomInfoCache()
    let now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const before = env.requests.filter(r => r.url.includes('room/info')).length
      env.replies['room/info'] = {
        status: 200,
        body: {
          success: true,
          content: {
            channelInfo: {
              channelId: 'cBig',
              serverId: 's1',
              ownerId: 1,
              hasMsgBoard: 1,
              pocketAccessMode: 0,
              channelPocketType: 0,
            },
          },
        },
      }
      await inspectRoomChannel('cBig', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 1)

      // 超过 5s 默认短缓存但在 60s 内：明确确认的公开大房间命中缓存不重复请求。
      now += 10_000
      await inspectRoomChannel('cBig', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 1)

      // 超过 60s 后重新请求。
      now += 51_000
      await inspectRoomChannel('cBig', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 2)

      // 小房间（带 pocketAccessMode / channelPocketType）即使传入 bigRoomMaxAgeMs，超过 5s 仍必须重查。
      env.replies['room/info'] = {
        status: 200,
        body: { success: true, content: { channelInfo: { channelId: 'cSmall', serverId: 's1', ownerId: 1, hasMsgBoard: 1, pocketAccessMode: 2, channelPocketType: 1 } } },
      }
      await inspectRoomChannel('cSmall', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 3)
      now += 6_000
      await inspectRoomChannel('cSmall', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 4)

      // 已关闭频道（hasMsgBoard: 0）同样保持 5s 短缓存。
      env.replies['room/info'] = {
        status: 200,
        body: { success: true, content: { channelInfo: { channelId: 'cClosed', serverId: 's1', ownerId: 1, hasMsgBoard: 0, pocketAccessMode: 0, channelPocketType: 0 } } },
      }
      await inspectRoomChannel('cClosed', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 5)
      now += 6_000
      await inspectRoomChannel('cClosed', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 6)

      // 元数据字段缺失（未显式给出 hasMsgBoard / pocketAccessMode / channelPocketType）不得误判为大房间，必须保持 5s 短缓存。
      env.replies['room/info'] = {
        status: 200,
        body: { success: true, content: { channelInfo: { channelId: 'cMissing', serverId: 's1', ownerId: 1 } } },
      }
      await inspectRoomChannel('cMissing', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 7)
      now += 6_000
      await inspectRoomChannel('cMissing', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 8)

      env.replies['room/info'] = {
        status: 200,
        body: { success: true, content: { channelInfo: { channelId: 'cPartial', serverId: 's1', ownerId: 1, hasMsgBoard: 1 } } },
      }
      await inspectRoomChannel('cPartial', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 9)
      now += 6_000
      await inspectRoomChannel('cPartial', { bigRoomMaxAgeMs: 60_000 })
      expect(env.requests.filter(r => r.url.includes('room/info')).length).toBe(before + 10)
    }
    finally {
      nowSpy.mockRestore()
      invalidateRoomInfoCache()
    }
  })

  it('权限 / 门禁 / 题面 / 房主反查 5s 内共用一次 room/info 回包', async () => {
    invalidateRoomInfoCache()
    env.replies['room/info'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: {
          channelInfo: {
            channelId: '7079270',
            channelName: '汗蒸房🧖',
            serverId: 's1',
            ownerId: 1,
            ownerName: '成员甲',
            bgImg: '/channel-bg.png',
            functionType: 'CHAT_CHANNEL',
            channelPocketType: 1,
            pocketAccessMode: 2,
            hasMsgBoard: 0,
            serverType: 1,
          },
          userChatConfig: { bgImg: '/user-bg.png', bubbleId: '12' },
          roomSetting: { roomBg: '/room-bg.png' },
          userFunction: { sendText: true, sendGift: false, cdTime: 10 },
          roomRole: '0',
          followFlag: false,
        },
      },
    }
    const [first, second, third] = await Promise.all([
      inspectRoomChannel('7079270'),
      inspectRoomChannel('7079270'),
      inspectRoomChannel('7079270'),
    ])
    expect(cachedRoomChannelName('s1', '7079270')).toBe('汗蒸房🧖')
    expect(hasUnlockedRoomGate('s1', '7079270', 1)).toBe(false)
    expect(cachedRoomChannelName('s2', '7079270')).toBe('')
    expect(first).toEqual(second)
    expect(first).toEqual(third)
    expect(first).toMatchObject({
      status: 'ok',
      closed: true,
      meta: {
        channelId: '7079270',
        channelName: '汗蒸房🧖',
        serverId: 's1',
        ownerId: 1,
        ownerName: '成员甲',
        bgImg: '/channel-bg.png',
        userChatConfigBgImg: '/user-bg.png',
        roomBgImg: '/room-bg.png',
        bubbleId: '12',
        hasMsgBoard: false,
        channelPocketType: 1,
        pocketAccessMode: 2,
        functionType: 'CHAT_CHANNEL',
        serverType: 1,
      },
      permission: {
        channelId: '7079270',
        channelName: '汗蒸房🧖',
        serverId: 's1',
        ownerId: 1,
        ownerName: '成员甲',
        bgImg: '/channel-bg.png',
        userChatConfigBgImg: '/user-bg.png',
        roomBgImg: '/room-bg.png',
        bubbleId: '12',
        hasMsgBoard: false,
        channelPocketType: 1,
        pocketAccessMode: 2,
        functionType: 'CHAT_CHANNEL',
        serverType: 1,
        sendText: true,
        sendGift: false,
        cdTime: 10,
      },
    })
    expect(env.requests.filter(r => r.url.includes('room/info'))).toHaveLength(1)
  })

  it('force 绕过 5s 缓存：答题后立刻确认门禁是否真的解除', async () => {
    invalidateRoomInfoCache()
    env.replies['room/info'] = {
      status: 200,
      body: { status: 200, success: false, message: '最近30天内赠送过鸡腿礼物可访问频道' },
    }
    await expect(inspectRoomChannel('40948216')).resolves.toMatchObject({
      status: 'gated',
      gate: { kind: 'chicken-leg' },
      question: null,
    })

    env.replies['room/info'] = {
      status: 200,
      body: { status: 200, success: true, content: {} },
    }
    // 普通读取仍吃 5s 缓存；force 才重新打 room/info
    await expect(inspectRoomChannel('40948216')).resolves.toMatchObject({
      status: 'gated',
      gate: { kind: 'chicken-leg' },
    })
    await expect(inspectRoomChannel('40948216', { force: true })).resolves.toMatchObject({ status: 'ok' })
    expect(env.requests.filter(r => r.url.includes('room/info'))).toHaveLength(2)
    await expect(inspectRoomChannel('40948216', { force: true })).resolves.toMatchObject({ status: 'ok' })
    expect(env.requests.filter(r => r.url.includes('room/info'))).toHaveLength(3)
  })

  it('force 刷新 room/info 作废旧在途请求，旧结果不得回写 5s 缓存', async () => {
    invalidateRoomInfoCache()
    // 旧请求：延迟返回旧权限 sendText: true
    env.replies['room/info'] = {
      status: 200,
      delay: 30,
      body: {
        status: 200,
        success: true,
        content: {
          channelInfo: { channelId: '7079270', serverId: 's1', hasMsgBoard: 1 },
          userFunction: { sendText: true, sendGift: true, cdTime: 0 },
        },
      },
    }
    const listener = vi.fn()
    setRoomChannelInspectListener(listener)
    const stale = inspectRoomChannel('7079270')
    // force 请求先返回：新的 room/info 已收回发言权限
    env.replies['room/info'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: {
          channelInfo: { channelId: '7079270', serverId: 's1', hasMsgBoard: 1 },
          userFunction: { sendText: false, sendGift: false, cdTime: 0 },
        },
      },
    }
    await expect(inspectRoomChannel('7079270', { force: true })).resolves.toMatchObject({
      status: 'ok',
      permission: { sendText: false, sendGift: false },
    })
    await expect(stale).resolves.toMatchObject({
      status: 'ok',
      permission: { sendText: true },
    })
    // 旧在途回包不得再通知门禁真相源：只有新请求的回包允许触发同步
    const notifyCalls = [...listener.mock.calls]
    setRoomChannelInspectListener(null)
    expect(notifyCalls).toHaveLength(1)
    expect(notifyCalls[0]).toEqual(['7079270', expect.objectContaining({
      status: 'ok',
      permission: expect.objectContaining({ sendText: false, sendGift: false }),
    })])
    // 旧请求返回后不得覆盖缓存：重新读取必须命中新回包
    await expect(inspectRoomChannel('7079270')).resolves.toMatchObject({
      status: 'ok',
      permission: { sendText: false, sendGift: false },
    })
  })

  it('getRoomMessages 403 挂结构化 code，供渲染层重锁而非按普通错误重试', async () => {
    env.replies['team/message/list/homeowner'] = {
      status: 200,
      body: { status: 403, success: false, message: '暂无权限访问该频道' },
    }
    await expect(getRoomMessages('40948216', 's1'))
      .rejects
      .toMatchObject({ message: '暂无权限访问该频道', code: 'ROOM_ACCESS_DENIED', status: 403 })
  })
})

describe('pocket-auth verifyLogin 发言闸门', () => {
  it('commentStatus 99 → 可发言', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { nickname: '新昵称', userId: 10002, commentStatus: 99, verification: true },
      },
    }
    const result = await verifyLogin()
    expect(result.speak).toMatchObject({ allowed: true, reason: '', commentStatus: 99 })
  })

  it('commentStatus 44 + 已实名 → 已禁言', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { nickname: '新昵称', userId: 10002, commentStatus: 44, verification: true },
      },
    }
    await expect(verifyLogin()).resolves.toMatchObject({ verified: true, speak: { allowed: false, reason: 'muted' } })
  })

  it('commentStatus 44 + 未实名 → 未实名', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { nickname: '新昵称', userId: 10002, commentStatus: '44', verification: false },
      },
    }
    await expect(verifyLogin()).resolves.toMatchObject({ speak: { allowed: false, reason: 'realname', commentStatus: 44 } })
  })

  it('commentStatus 0 → 需先绑手机/完善资料', async () => {
    env.replies['user/info/reload'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: { nickname: '新昵称', userId: 10002, commentStatus: 0 },
      },
    }
    await expect(verifyLogin()).resolves.toMatchObject({ speak: { allowed: false, reason: 'profile' } })
  })
})

describe('pocket-auth 房间生效装扮', () => {
  it('传 starId 查询并解析 pictureFrame / roomBubble，结果按房间缓存', async () => {
    env.replies['dress_up/v1/use'] = {
      status: 200,
      body: {
        status: 200,
        success: true,
        content: {
          pictureFrame: { dressUpType: 1, pfId: 12, pfName: '房间头像框', pfUrl: '/frame.png' },
          roomBubble: { bubbleId: 654321, title: '房间气泡' },
        },
      },
    }
    await expect(getRoomEffectiveDressUp(10002)).resolves.toEqual({ avatarFrame: '/frame.png', bubbleId: '654321' })
    const request = env.requests.find(r => r.url.includes('dress_up/v1/use'))
    expect(request?.url).toBe('https://pocketapi.48.cn/home/api/dress_up/v1/use')
    expect(request?.body).toMatchObject({ sourceTypeList: [1, 2, 5], starId: 10002 })
    // 缓存命中：第二次不再发请求
    await expect(getRoomEffectiveDressUp(10002)).resolves.toEqual({ avatarFrame: '/frame.png', bubbleId: '654321' })
    expect(env.requests.filter(r => r.url.includes('dress_up/v1/use'))).toHaveLength(1)
  })

  it('bubbleId 为 0 归一为空串；64 位雪花 bubbleId 保留原精度', async () => {
    env.replies['dress_up/v1/use'] = {
      status: 200,
      body: { status: 200, success: true, content: { roomBubble: { bubbleId: 0 } } },
    }
    await expect(getRoomEffectiveDressUp(10002)).resolves.toEqual({ avatarFrame: '', bubbleId: '' })

    env.replies['dress_up/v1/use'] = {
      status: 200,
      body: '{"status":200,"success":true,"content":{"roomBubble":{"bubbleId":338785331586015244}}}',
    }
    await expect(getRoomEffectiveDressUp(10003)).resolves.toEqual({ avatarFrame: '', bubbleId: '338785331586015244' })
  })

  it('接口失败返回 null 且不缓存，后续可重试', async () => {
    env.replies['dress_up/v1/use'] = { status: 200, body: { status: 500, success: false, message: '系统繁忙' } }
    await expect(getRoomEffectiveDressUp(10002)).resolves.toBeNull()
    env.replies['dress_up/v1/use'] = {
      status: 200,
      body: { status: 200, success: true, content: { pictureFrame: { pfUrl: '/retry.png' } } },
    }
    await expect(getRoomEffectiveDressUp(10002)).resolves.toEqual({ avatarFrame: '/retry.png', bubbleId: '' })
    expect(env.requests.filter(r => r.url.includes('dress_up/v1/use'))).toHaveLength(2)
  })

  it('starId 缺失或非法时不发请求', async () => {
    await expect(getRoomEffectiveDressUp(undefined)).resolves.toBeNull()
    await expect(getRoomEffectiveDressUp(0)).resolves.toBeNull()
    expect(env.requests.filter(r => r.url.includes('dress_up/v1/use'))).toHaveLength(0)
  })
})
