import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 多账号会话代际守卫：在途请求跨账号切换后，旧回包不能写 postKey/imKey、不能改写资料、
 * 不能触发 token 失效，也不能污染新激活账号。
 */

interface PendingRequest {
  url: string
  body: Record<string, unknown>
  headers: Record<string, string>
  responseHandlers: Array<(response: unknown) => void>
  errorHandlers: Array<(error: Error) => void>
}

const env = vi.hoisted(() => ({
  userData: '',
  requests: [] as PendingRequest[],
}))

vi.mock('electron', () => {
  const request = (options: { url: string }) => {
    const pending: PendingRequest = {
      url: options.url,
      body: {},
      headers: {},
      responseHandlers: [],
      errorHandlers: [],
    }
    let raw = ''
    return {
      setHeader: (key: string, value: string) => { pending.headers[key] = value },
      write: (chunk: string) => { raw += chunk },
      abort: vi.fn(),
      on: (event: string, callback: (argument: unknown) => void) => {
        if (event === 'response')
          pending.responseHandlers.push(callback)
        else if (event === 'error')
          pending.errorHandlers.push(callback)
      },
      end: () => {
        pending.body = JSON.parse(raw || '{}')
        env.requests.push(pending)
      },
    }
  }
  return {
    app: { getPath: () => env.userData },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
      decryptStringAsync: async (value: Buffer) => ({ result: value.toString('utf8'), shouldReEncrypt: false }),
    },
    net: { request },
  }
})

const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('./stubs/logger', () => ({ ...loggerMock, isVerboseEnabled: () => true }))

function respond(
  pending: PendingRequest,
  options: { status?: number, body?: unknown, headers?: Record<string, string> },
): void {
  const dataHandlers: Array<(chunk: Buffer) => void> = []
  const endHandlers: Array<() => void> = []
  const response = {
    statusCode: options.status ?? 200,
    headers: options.headers ?? {},
    on: (event: string, callback: (argument?: unknown) => void) => {
      if (event === 'data')
        dataHandlers.push(callback as (chunk: Buffer) => void)
      else if (event === 'end')
        endHandlers.push(callback as () => void)
    },
  }
  for (const callback of pending.responseHandlers)
    callback(response)
  if (options.body !== undefined) {
    const payload = Buffer.from(JSON.stringify(options.body), 'utf8')
    for (const callback of dataHandlers)
      callback(payload)
  }
  for (const callback of endHandlers)
    callback()
}

async function load() {
  vi.resetModules()
  const core = await import('../src/main/pocket48/pocket-auth-core')
  const auth = await import('../src/main/pocket48/pocket-auth')
  await core.ensureAuthLoaded()
  return { core, auth }
}

function accountsFile() {
  return path.join(env.userData, 'pocket48-accounts.json')
}

function readAccounts(): {
  activeId: string | null
  accounts: Array<Record<string, unknown>>
} {
  return JSON.parse(fs.readFileSync(accountsFile(), 'utf8'))
}

async function seedTwoAccounts() {
  const { core, auth } = await load()
  await core.saveAuth('13800138000', 'token-a', { nickname: '甲', avatar: '', userId: '10001' }, '86')
  const accountA = auth.getAuthState().accountId
  await core.saveAuth('13900139000', 'token-b', { nickname: '乙', avatar: '', userId: '10002' }, '86')
  const accountB = auth.getAuthState().accountId
  await core.switchAccount(accountA)
  return { core, auth, accountA, accountB }
}

beforeEach(() => {
  env.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-auth-gen-'))
  env.requests = []
})

afterEach(() => {
  fs.rmSync(env.userData, { recursive: true, force: true })
})

describe('pocket-auth 会话代际守卫', () => {
  it('在途请求切换账号后旧回包被拒绝，且不写新账号的 postKey / imKey', async () => {
    const { core, auth, accountB } = await seedTwoAccounts()
    expect(auth.getToken()).toBe('token-a')

    const pendingCheckIn = auth.checkIn()
    const request = env.requests.at(-1)!
    expect(request.headers.token).toBe('token-a')

    // 请求在途时切到账号 B
    await core.switchAccount(accountB)
    expect(auth.getToken()).toBe('token-b')

    respond(request, {
      status: 200,
      body: { success: true, content: { addExp: 1, addMoney: 2, addSupport: 3, days: 4 } },
      headers: { klbrsk: 'bad-post-key|99', klbrmk: 'bad|im-key|99' },
    })
    await expect(pendingCheckIn).rejects.toThrow('登录状态已变更，请重试')

    // 新账号的签名密钥不被旧回包污染
    expect(core.getPocketImKey()).not.toBe('im-key')
    const stored = readAccounts()
    expect(stored.activeId).toBe(accountB)
    const account = stored.accounts.find(item => item.id === accountB)!
    expect(account.postKey).toBeUndefined()
    expect(account.postKeyVersion).toBeUndefined()
    expect(account.tokenPlain).toBe('token-b')
    expect(auth.getAuthState()).toMatchObject({ accountId: accountB, nickname: '乙', userId: '10002' })
  })

  it('旧账号回包携带失效状态时不会让新账号失效', async () => {
    const { core, auth, accountB } = await seedTwoAccounts()

    const pending = auth.checkIn()
    const request = env.requests.at(-1)!
    await core.switchAccount(accountB)

    respond(request, { status: 200, body: { status: 401003, success: false, message: 'token 失效' } })
    await expect(pending).rejects.toThrow('登录状态已变更，请重试')

    expect(auth.getAuthState()).toMatchObject({ loggedIn: true, accountId: accountB, userId: '10002' })
    expect(auth.getToken()).toBe('token-b')
    const stored = readAccounts()
    expect(stored.activeId).toBe(accountB)
    const all = stored.accounts
    expect(all).toHaveLength(2)
    for (const account of all)
      expect(account.expired).toBeFalsy()
  })

  it('旧账号 verifyLogin 回包不会把资料写回新账号', async () => {
    const { core, auth, accountB } = await seedTwoAccounts()

    const pending = auth.verifyLogin()
    const request = env.requests.at(-1)!
    await core.switchAccount(accountB)

    respond(request, {
      status: 200,
      body: {
        success: true,
        content: { userInfo: { userId: '10001', nickname: '甲-旧回包', avatar: 'https://example.com/a.png' } },
      },
    })
    await expect(pending).resolves.toMatchObject({ valid: false, message: '登录状态已变更，请重试' })

    expect(auth.getAuthState()).toMatchObject({ accountId: accountB, nickname: '乙', avatar: '', userId: '10002' })
    const stored = readAccounts()
    const account = stored.accounts.find(item => item.id === accountB)!
    expect(account).toMatchObject({ nickname: '乙', avatar: '', userId: '10002' })
  })

  it('切到游客身份后旧账号在途回包被拒绝，已保存账号与 token 完整保留', async () => {
    const { core, auth, accountA, accountB } = await seedTwoAccounts()
    expect(auth.getAuthState()).toMatchObject({ loggedIn: true, accountId: accountA })

    const pending = auth.checkIn()
    const request = env.requests.at(-1)!
    const guest = core.switchToGuest()
    expect(guest).toMatchObject({ loggedIn: false, accountId: '' })
    expect(auth.getToken()).toBe('')

    respond(request, { status: 200, body: { success: true }, headers: { klbrsk: 'bad|9' } })
    await expect(pending).rejects.toThrow('登录状态已变更，请重试')

    const stored = readAccounts()
    expect(stored.activeId).toBeNull()
    expect(stored.accounts).toHaveLength(2)
    expect(stored.accounts.find(item => item.id === accountA)?.tokenPlain).toBe('token-a')
    expect(stored.accounts.find(item => item.id === accountB)?.tokenPlain).toBe('token-b')
  })

  it('切换账号后旧账号的超时/网络错误不会清除新账号登录态', async () => {
    const { core, auth, accountB } = await seedTwoAccounts()

    const pending = auth.checkIn()
    const request = env.requests.at(-1)!
    await core.switchAccount(accountB)

    for (const callback of request.errorHandlers)
      callback(new Error('network down'))
    await expect(pending).rejects.toThrow('network down')
    expect(auth.getAuthState()).toMatchObject({ loggedIn: true, accountId: accountB })
  })

  it('新登录不继承旧账号 postKey / imKey，候选 token 的试探请求也不写当前账号', async () => {
    const { core, accountA } = await seedTwoAccounts()
    core.credentials.updatePostKey('pk-a', '2')

    // 当前会话请求可以写回自己的 postKey / imKey
    const active = core.postPocket('https://example.com/active', {}, 'token-a')
    const activeRequest = env.requests.at(-1)!
    respond(activeRequest, {
      status: 200,
      body: { success: true },
      headers: { klbrsk: 'pk-a|2', klbrmk: 'x|active-im|9' },
    })
    await active
    expect(core.getPocketImKey()).toBe('active-im')

    // 用另一个候选 token（尚未成为激活账号）发请求：不能污染当前账号的 postKey / imKey
    const candidate = core.postPocket('https://example.com/candidate', {}, 'candidate-token')
    const candidateRequest = env.requests.at(-1)!
    respond(candidateRequest, {
      status: 200,
      body: { success: true },
      headers: { klbrsk: 'candidate|9', klbrmk: 'x|candidate-im|9' },
    })
    await candidate
    expect(core.getPocketImKey()).toBe('active-im')
    let stored = readAccounts()
    expect(stored.accounts.find(item => item.id === accountA)).toMatchObject({ postKey: 'pk-a', postKeyVersion: '2' })

    // 已登录 A 时再登录 B：旧账号的签名密钥与弹幕盐不能被带进 B
    await core.saveAuth('13700137000', 'token-c', { nickname: '丙', avatar: '', userId: '10003' }, '86')
    stored = readAccounts()
    expect(stored.accounts.find(item => item.id === accountA)).toMatchObject({ postKey: 'pk-a', postKeyVersion: '2' })
    const accountC = stored.accounts.find(item => item.userId === '10003')!
    expect(accountC.postKey).toBeUndefined()
    expect(accountC.postKeyVersion).toBeUndefined()
    expect(core.getPocketImKey()).toBe('')
  })

  it('verifyLogin 钱包请求期间切换账号，不把旧账号的验证结果当成当前登录有效', async () => {
    const { core, auth, accountB } = await seedTwoAccounts()
    const requestCount = env.requests.length
    const pending = auth.verifyLogin()
    const infoRequest = env.requests.at(-1)!
    respond(infoRequest, {
      status: 200,
      body: {
        success: true,
        content: { userInfo: { userId: '10001', nickname: '甲', avatar: '' } },
      },
    })
    await vi.waitFor(() => expect(env.requests.length).toBe(requestCount + 2))
    const moneyRequest = env.requests.at(-1)!
    expect(moneyRequest.url).toContain('user/money')

    await core.switchAccount(accountB)
    respond(moneyRequest, {
      status: 200,
      body: { success: true, content: { moneyTotal: 100 } },
    })
    await expect(pending).resolves.toMatchObject({ valid: false, message: '登录状态已变更，请重试' })
    expect(auth.getAuthState()).toMatchObject({ loggedIn: true, accountId: accountB, userId: '10002' })
  })

  it('无 token 的公开请求在账号切换后不被拒绝', async () => {
    const { core, accountB } = await seedTwoAccounts()
    const pending = core.postPocket('https://example.com/public', {})
    const request = env.requests.at(-1)!
    expect(request.headers.token).toBeUndefined()

    await core.switchAccount(accountB)
    respond(request, {
      status: 200,
      body: { success: true, content: { ok: true } },
      headers: { klbrsk: 'public|9' },
    })
    await expect(pending).resolves.toMatchObject({ success: true })
    // 不回写响应头密钥已被覆盖到上面的“候选 token”用例；这里确认新账号没有被这次公开请求写入
    const stored = readAccounts()
    expect(stored.accounts.find(item => item.id === accountB)).not.toHaveProperty('postKey')
  })
})
