import type { AccountsFile, StoredAccount } from '../src/main/pocket48/account-vault'
import { describe, expect, it, vi } from 'vitest'
import { AccountVault } from '../src/main/pocket48/account-vault'
import { TokenTemporarilyUnavailableError } from '../src/main/pocket48/auth-credentials'

/** 内存文件适配器：模拟磁盘上的 accounts 文件与旧版单账号文件 */
function makeHarness(initial?: { accounts?: AccountsFile | null, legacy?: Record<string, unknown> | null, decryptError?: Error | number }) {
  let accounts: AccountsFile | null = initial?.accounts ? structuredClone(initial.accounts) : null
  let legacy: Record<string, unknown> | null = initial?.legacy ? { ...initial.legacy } : null
  let writes = 0
  let legacyRemoved = false
  const reports: Array<{ message: string, error?: unknown }> = []
  const decryptedEncodings: string[] = []
  let decryptFailuresLeft = typeof initial?.decryptError === 'number' ? initial.decryptError : (initial?.decryptError ? 1 : 0)

  const cipher = {
    isEncryptionAvailable: vi.fn(async () => true),
    encrypt: vi.fn(async (token: string) => `enc:${token}`),
    decrypt: vi.fn(async (encoded: string) => {
      decryptedEncodings.push(encoded)
      if (decryptFailuresLeft > 0 && initial?.decryptError instanceof Error) {
        decryptFailuresLeft--
        throw initial.decryptError
      }
      if (decryptFailuresLeft > 0 && typeof initial?.decryptError === 'number') {
        decryptFailuresLeft--
        throw new TokenTemporarilyUnavailableError('keychain busy')
      }
      if (!encoded.startsWith('enc:') || encoded === 'enc:bad')
        throw new Error('bad ciphertext')
      return { token: encoded.slice(4), shouldReEncrypt: false }
    }),
  }

  const file = {
    // 模拟真实 SafeJSONFileSync：read 拿到的是新解析对象，调用方改字段不会直接改到磁盘快照
    read: () => accounts ? structuredClone(accounts) : null,
    write: (data: AccountsFile) => {
      writes++
      accounts = structuredClone(data)
    },
    remove: () => {
      accounts = null
    },
  }

  const legacyAdapter = {
    read: () => legacy as any,
    remove: () => {
      legacyRemoved = true
      legacy = null
    },
  }

  const tokens: string[] = []
  const vault = new AccountVault(
    cipher,
    file,
    (message, error) => reports.push({ message, error }),
    token => tokens.push(token),
    legacyAdapter,
    async () => {},
  )

  return {
    vault,
    cipher,
    file,
    tokens,
    reports,
    decryptedEncodings,
    get accounts() { return accounts },
    get legacy() { return legacy },
    get writes() { return writes },
    get legacyRemoved() { return legacyRemoved },
  }
}

function account(overrides: Partial<StoredAccount> = {}): StoredAccount {
  return {
    id: 'a1',
    mobile: '13800138000',
    area: '86',
    tokenEnc: '',
    tokenPlain: 'token-a',
    nickname: '甲',
    avatar: '',
    userId: '10001',
    savedAt: 1000,
    lastUsedAt: 1000,
    ...overrides,
  }
}

function fileWith(accounts: StoredAccount[], activeId: string | null): AccountsFile {
  return { version: 1, activeId, accounts }
}

describe('account-vault 多账号仓库', () => {
  it('旧版单账号文件在首次加载时迁移为账号条目并删除旧文件', async () => {
    const h = makeHarness({
      legacy: {
        mobile: '13800138000',
        area: '86',
        tokenEnc: '',
        tokenPlain: 'legacy-token',
        nickname: '老用户',
        avatar: '',
        userId: '10001',
        savedAt: 500,
      },
    })
    await h.vault.load()

    expect(h.vault.getToken()).toBe('legacy-token')
    expect(h.legacyRemoved).toBe(true)
    expect(h.accounts?.accounts).toHaveLength(1)
    expect(h.accounts?.accounts[0]).toMatchObject({ nickname: '老用户', userId: '10001', lastUsedAt: 500 })
    expect(h.accounts?.activeId).toBe(h.accounts?.accounts[0].id)
    expect(h.vault.listAccounts()[0]).toMatchObject({ nickname: '老用户', active: true })
  })

  it('迁移写盘失败时保留旧文件并报告', async () => {
    const h = makeHarness({
      legacy: { mobile: '13800138000', tokenEnc: '', tokenPlain: 'legacy', nickname: '甲', avatar: '', userId: '1', savedAt: 1 },
    })
    const originalWrite = h.file.write
    h.file.write = () => {
      throw new Error('disk full')
    }
    await h.vault.load()
    expect(h.reports.some(r => r.message.includes('迁移失败'))).toBe(true)
    expect(h.legacyRemoved).toBe(false)
    expect(h.legacy).not.toBeNull()
    expect(h.vault.getToken()).toBe('')
    h.file.write = originalWrite
  })

  it('登录同 userId 去重更新原条目，不同 userId 新建条目并激活', async () => {
    const h = makeHarness({ accounts: fileWith([account({ id: 'a1', userId: '10001', tokenPlain: 'old' })], 'a1') })
    await h.vault.load()

    const first = await h.vault.save({ mobile: '13800138000', area: '86', nickname: '甲改', avatar: '', userId: '10001', savedAt: 2000 }, 'new-token')
    expect(first.accountId).toBe('a1')
    expect(h.accounts?.accounts).toHaveLength(1)
    expect(h.vault.getToken()).toBe('new-token')

    const second = await h.vault.save({ mobile: '13900139000', area: '86', nickname: '乙', avatar: 'b.png', userId: '20002', savedAt: 3000 }, 'token-b')
    expect(second.accountId).not.toBe('a1')
    expect(h.accounts?.accounts).toHaveLength(2)
    expect(h.accounts?.activeId).toBe(second.accountId)
    expect(h.vault.getToken()).toBe('token-b')
    expect(h.tokens.at(-1)).toBe('token-b')
  })

  it('大小号切换撞到已有 userId 条目时激活目标条目并保留当前条目', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', nickname: '大号', tokenPlain: 'token-big' }),
        account({ id: 'a2', userId: '20002', nickname: '小号', tokenPlain: 'token-small' }),
      ], 'a1'),
    })
    await h.vault.load()

    const result = await h.vault.save(
      { mobile: '13800138000', area: '86', nickname: '小号', avatar: '', userId: '20002', savedAt: 4000 },
      'token-small-new',
      'token-big',
    )
    expect(result.accountId).toBe('a2')
    // 两个独立保存的账号都必须保留：只切换激活态，不能删掉当前账号的凭证
    expect(h.accounts?.accounts.map(a => a.id)).toEqual(['a1', 'a2'])
    expect(h.accounts?.accounts.find(a => a.id === 'a1')?.tokenPlain).toBe('token-big')
    expect(h.accounts?.activeId).toBe('a2')
    expect(h.vault.getToken()).toBe('token-small-new')
  })

  it('大小号切换目标 userId 未建独立条目时原地更新当前条目（id 不变）', async () => {
    const h = makeHarness({ accounts: fileWith([account({ id: 'a1', userId: '10001', tokenPlain: 'token-big' })], 'a1') })
    await h.vault.load()

    const result = await h.vault.save(
      { mobile: '13800138000', area: '86', nickname: '小号', avatar: '', userId: '20002', savedAt: 5000 },
      'token-small',
      'token-big',
    )
    expect(result.accountId).toBe('a1')
    expect(h.accounts?.accounts).toHaveLength(1)
    expect(h.accounts?.accounts[0]).toMatchObject({ id: 'a1', userId: '20002', tokenEnc: 'enc:token-small', tokenPlain: '' })
  })

  it('加载与切换只解密当前激活 / 目标账号的 token', async () => {
    const encAccount = (id: string, userId: string, token: string) => account({
      id,
      userId,
      tokenEnc: `enc:${token}`,
      tokenPlain: '',
    })
    const h = makeHarness({
      accounts: fileWith([
        encAccount('a1', '10001', 'token-a'),
        encAccount('a2', '20002', 'token-b'),
        encAccount('a3', '30003', 'token-c'),
      ], 'a1'),
    })
    await h.vault.load()
    expect(h.decryptedEncodings).toEqual(['enc:token-a'])
    expect(h.vault.getToken()).toBe('token-a')

    await h.vault.switchTo('a2')
    expect(h.decryptedEncodings).toEqual(['enc:token-a', 'enc:token-b'])
    expect(h.vault.getToken()).toBe('token-b')
    expect(h.vault.getActiveAccountId()).toBe('a2')
    expect(h.accounts?.activeId).toBe('a2')
  })

  it('切换到失效 / 不存在 / 解密失败的账号时报错并保留当前激活', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenEnc: 'enc:token-a', tokenPlain: '' }),
        account({ id: 'a2', userId: '20002', tokenEnc: '', tokenPlain: '', expired: true }),
        account({ id: 'a3', userId: '30003', tokenEnc: 'enc:bad', tokenPlain: '' }),
      ], 'a1'),
    })
    await h.vault.load()

    await expect(h.vault.switchTo('a2')).rejects.toThrow('该账号登录已失效，请重新登录')
    await expect(h.vault.switchTo('missing')).rejects.toThrow('该账号不存在或已被移除')
    await expect(h.vault.switchTo('a3')).rejects.toThrow('bad ciphertext')
    expect(h.vault.getActiveAccountId()).toBe('a1')
    expect(h.vault.getToken()).toBe('token-a')
  })

  it('update 无变化不写盘；updatePostKey 按账号保存并在切换后分别生效', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', nickname: '甲' }),
        account({ id: 'a2', userId: '20002', nickname: '乙' }),
      ], 'a1'),
    })
    await h.vault.load()
    const before = h.writes

    h.vault.update({ nickname: '甲' })
    expect(h.writes).toBe(before)
    h.vault.update({ nickname: '甲2' })
    expect(h.writes).toBe(before + 1)
    expect(h.accounts?.accounts[0].nickname).toBe('甲2')

    h.vault.updatePostKey('pk-a', '2')
    expect(h.accounts?.accounts[0]).toMatchObject({ postKey: 'pk-a', postKeyVersion: '2' })
    expect(h.accounts?.accounts[1].postKey).toBeUndefined()
    const writesAfterPostKey = h.writes
    h.vault.updatePostKey('pk-a', '2')
    expect(h.writes).toBe(writesAfterPostKey)

    await h.vault.switchTo('a2')
    h.vault.updatePostKey('pk-b', '3')
    expect(h.accounts?.accounts[1]).toMatchObject({ postKey: 'pk-b', postKeyVersion: '3' })
    expect(h.accounts?.accounts[0]).toMatchObject({ postKey: 'pk-a', postKeyVersion: '2' })
  })

  it('expireActive 清 token 保留资料并取消激活；generation 递增', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenEnc: 'enc:token-a', tokenPlain: '', nickname: '甲' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b' }),
      ], 'a1'),
    })
    await h.vault.load()
    const gen = h.vault.sessionGeneration()

    h.vault.expireActive()
    expect(h.vault.getToken()).toBe('')
    expect(h.vault.getActiveAccountId()).toBe('')
    expect(h.vault.sessionGeneration()).toBeGreaterThan(gen)
    expect(h.accounts?.activeId).toBeNull()
    expect(h.accounts?.accounts[0]).toMatchObject({
      id: 'a1',
      userId: '10001',
      nickname: '甲',
      tokenEnc: '',
      tokenPlain: '',
      expired: true,
    })
    expect(h.vault.listAccounts()[0]).toMatchObject({ expired: true, active: false, nickname: '甲' })
    // 失效账号仍可按 userId 重新登录恢复
    await h.vault.save({ mobile: '13800138000', area: '86', nickname: '甲重登', avatar: '', userId: '10001', savedAt: 6000 }, 'token-new')
    expect(h.accounts?.accounts).toHaveLength(2)
    expect(h.accounts?.activeId).toBe('a1')
    expect(h.accounts?.accounts[0]).toMatchObject({ expired: false, tokenEnc: 'enc:token-new', nickname: '甲重登' })
  })

  it('logout 只删当前条目且不自动切换；移除非激活账号不影响激活；删空后删除文件', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b' }),
      ], 'a1'),
    })
    await h.vault.load()

    h.vault.clear()
    expect(h.accounts?.accounts.map(a => a.id)).toEqual(['a2'])
    expect(h.accounts?.activeId).toBeNull()
    expect(h.vault.getToken()).toBe('')

    h.vault.removeAccount('a2')
    expect(h.accounts).toBeNull()

    h.vault.removeAccount('missing')
    expect(h.accounts).toBeNull()
  })

  it('移除非激活账号只删条目，激活状态与 token 保持', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b' }),
      ], 'a1'),
    })
    await h.vault.load()
    const gen = h.vault.sessionGeneration()

    h.vault.removeAccount('a2')
    expect(h.accounts?.accounts.map(a => a.id)).toEqual(['a1'])
    expect(h.vault.getToken()).toBe('token-a')
    expect(h.vault.sessionGeneration()).toBe(gen)
  })

  it('token 密文解密遇到临时不可用会重试，成功后仍可登录', async () => {
    const h = makeHarness({
      accounts: fileWith([account({ id: 'a1', userId: '10001', tokenEnc: 'enc:token-a', tokenPlain: '' })], 'a1'),
      decryptError: 2,
    })
    await h.vault.load()
    expect(h.vault.getToken()).toBe('token-a')
    expect(h.vault.listAccounts()).toHaveLength(1)
  })

  it('切换游客身份：取消激活保留所有账号，generation 递增，重复调用不写盘', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b' }),
      ], 'a1'),
    })
    await h.vault.load()
    const gen = h.vault.sessionGeneration()
    const writes = h.writes

    h.vault.enterGuest()
    expect(h.vault.getActiveAccountId()).toBe('')
    expect(h.vault.getToken()).toBe('')
    expect(h.accounts?.activeId).toBeNull()
    expect(h.accounts?.accounts).toHaveLength(2)
    expect(h.vault.sessionGeneration()).toBe(gen + 1)
    expect(h.writes).toBe(writes + 1)
    expect(h.vault.listAccounts().every(item => !item.active)).toBe(true)

    h.vault.enterGuest()
    expect(h.writes).toBe(writes + 1)
    expect(h.vault.sessionGeneration()).toBe(gen + 1)
  })

  it('切游客后重启：仍有已保存账号，可重新切回原账号', async () => {
    const first = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenEnc: 'enc:token-a', tokenPlain: '', nickname: '甲' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b', nickname: '乙' }),
      ], 'a1'),
    })
    await first.vault.load()
    first.vault.enterGuest()
    expect(first.vault.getToken()).toBe('')
    expect(first.accounts?.activeId).toBeNull()

    // 模拟关闭应用后重新加载同一份磁盘文件
    const restarted = makeHarness({ accounts: first.accounts!, decryptError: 0 })
    await restarted.vault.load()
    expect(restarted.vault.getToken()).toBe('')
    expect(restarted.vault.getActiveAccountId()).toBe('')
    expect(restarted.vault.listAccounts().map(item => ({ id: item.id, active: item.active, expired: item.expired }))).toEqual([
      { id: 'a1', active: false, expired: false },
      { id: 'a2', active: false, expired: false },
    ])

    await restarted.vault.switchTo('a1')
    expect(restarted.vault.getToken()).toBe('token-a')
    expect(restarted.vault.getActiveAccountId()).toBe('a1')
    expect(restarted.accounts?.activeId).toBe('a1')
  })

  it('无系统加密能力时降级明文保存，listAccounts 标记 plainFallback', async () => {
    const h = makeHarness()
    h.cipher.isEncryptionAvailable.mockResolvedValue(false)
    await h.vault.load()
    await h.vault.save({ mobile: '13800138000', area: '86', nickname: '甲', avatar: '', userId: '10001', savedAt: 1000 }, 'plain-token')
    expect(h.accounts?.accounts[0]).toMatchObject({ tokenEnc: '', tokenPlain: 'plain-token' })
    expect(h.vault.listAccounts()[0]).toMatchObject({ plainFallback: true })
  })

  it('加载时激活条目没有可用 token（缺失或解密失败）会取消激活并回写 activeId=null', async () => {
    const missing = makeHarness({
      accounts: fileWith([account({ id: 'a1', userId: '10001', tokenEnc: '', tokenPlain: '' })], 'a1'),
    })
    await missing.vault.load()
    expect(missing.vault.getActiveAccountId()).toBe('')
    expect(missing.vault.getToken()).toBe('')
    expect(missing.accounts?.activeId).toBeNull()
    expect(missing.accounts?.accounts).toHaveLength(1)

    const broken = makeHarness({
      accounts: fileWith([account({ id: 'a1', userId: '10001', tokenEnc: 'enc:bad', tokenPlain: '' })], 'a1'),
    })
    await broken.vault.load()
    expect(broken.vault.getActiveAccountId()).toBe('')
    expect(broken.vault.getToken()).toBe('')
    expect(broken.accounts?.activeId).toBeNull()
    expect(broken.accounts?.accounts[0]).toMatchObject({ id: 'a1', tokenEnc: 'enc:bad' })
  })

  it('账号文件读取异常时按未登录处理，不进入旧版迁移、也不覆盖原文件', async () => {
    const h = makeHarness({
      accounts: fileWith([account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' })], 'a1'),
      legacy: { mobile: '', tokenEnc: '', tokenPlain: 'legacy-token', nickname: '旧', avatar: '', userId: '9', savedAt: 1 },
    })
    h.file.read = () => {
      throw new Error('io failed')
    }
    await h.vault.load()
    expect(h.legacyRemoved).toBe(false)
    expect(h.vault.getToken()).toBe('')
    expect(h.vault.getActiveAccountId()).toBe('')
    expect(h.accounts?.activeId).toBe('a1')
  })

  it('保存同身份时保留原条目 postKey；切到另一身份时清掉旧身份的 postKey', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenPlain: 'token-a', postKey: 'pk-a', postKeyVersion: '2' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b', postKey: 'pk-b', postKeyVersion: '3' }),
      ], 'a1'),
    })
    await h.vault.load()

    // 同 userId 重新登录：保留该账号自己的 postKey
    await h.vault.save({ mobile: '13800138000', area: '86', nickname: '甲', avatar: '', userId: '10001', savedAt: 2000 }, 'token-a-new')
    expect(h.accounts?.accounts.find(a => a.id === 'a1')).toMatchObject({ postKey: 'pk-a', postKeyVersion: '2' })

    // 大小号切换到已保存的 a2：a2 保留自己的 postKey，a1 也保留
    await h.vault.save({ mobile: '13800138000', area: '86', nickname: '小号', avatar: '', userId: '20002', savedAt: 3000 }, 'token-b-new', 'token-a-new')
    expect(h.accounts?.accounts.find(a => a.id === 'a1')).toMatchObject({ postKey: 'pk-a', postKeyVersion: '2' })
    expect(h.accounts?.accounts.find(a => a.id === 'a2')).toMatchObject({ postKey: 'pk-b', postKeyVersion: '3' })

    // 同一记录原地换成另一个 userId：不能再带着旧身份的 postKey
    const inPlace = makeHarness({
      accounts: fileWith([account({ id: 'a1', userId: '10001', tokenPlain: 'token-a', postKey: 'pk-a', postKeyVersion: '2' })], 'a1'),
    })
    await inPlace.vault.load()
    await inPlace.vault.save({ mobile: '13800138000', area: '86', nickname: '小号', avatar: '', userId: '20002', savedAt: 4000 }, 'token-small', 'token-a')
    expect(inPlace.accounts?.accounts[0]).toMatchObject({ id: 'a1', userId: '20002' })
    expect(inPlace.accounts?.accounts[0].postKey).toBeUndefined()
    expect(inPlace.accounts?.accounts[0].postKeyVersion).toBeUndefined()
  })

  it('等待加密期间切换账号会让 expectedToken 保存失败且不写盘', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b' }),
      ], 'a1'),
    })
    await h.vault.load()
    const writes = h.writes

    h.cipher.encrypt.mockImplementationOnce(async (token: string) => {
      await h.vault.switchTo('a2')
      return `enc:${token}`
    })
    await expect(h.vault.save(
      { mobile: '13800138000', area: '86', nickname: '甲', avatar: '', userId: '10001', savedAt: 3000 },
      'token-a-new',
      'token-a',
    )).rejects.toThrow('登录状态已变更，请重试')

    expect(h.vault.getActiveAccountId()).toBe('a2')
    expect(h.vault.getToken()).toBe('token-b')
    // switchTo 本身写了一次（activeId/lastUsedAt），保存失败的写入不应发生
    expect(h.writes).toBe(writes + 1)
    expect(h.accounts?.accounts.find(a => a.id === 'a1')?.tokenPlain).toBe('token-a')
  })

  it('写盘失败时退出 / 移除不提前改内存状态，也不自增 generation', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' }),
        account({ id: 'a2', userId: '20002', tokenPlain: 'token-b' }),
      ], 'a1'),
    })
    await h.vault.load()
    const generation = h.vault.sessionGeneration()
    h.file.write = () => {
      throw new Error('disk full')
    }

    expect(() => h.vault.clear()).toThrow('disk full')
    expect(h.vault.getToken()).toBe('token-a')
    expect(h.vault.getActiveAccountId()).toBe('a1')
    expect(h.vault.sessionGeneration()).toBe(generation)
    expect(h.accounts?.accounts).toHaveLength(2)

    expect(() => h.vault.removeAccount('a1')).toThrow('disk full')
    expect(h.vault.getToken()).toBe('token-a')
    expect(h.vault.getActiveAccountId()).toBe('a1')
    expect(h.vault.sessionGeneration()).toBe(generation)

    const last = makeHarness({ accounts: fileWith([account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' })], 'a1') })
    await last.vault.load()
    last.file.remove = () => {
      throw new Error('remove failed')
    }
    expect(() => last.vault.removeAccount('a1')).toThrow('remove failed')
    expect(last.vault.getToken()).toBe('token-a')
    expect(last.vault.getActiveAccountId()).toBe('a1')
    expect(last.accounts?.accounts).toHaveLength(1)
  })

  it('新登录缺少 userId 时新建条目，不会覆盖当前激活账号', async () => {
    const h = makeHarness({ accounts: fileWith([account({ id: 'a1', userId: '10001', tokenPlain: 'token-a' })], 'a1') })
    await h.vault.load()

    const result = await h.vault.save(
      { mobile: '13900139000', area: '86', nickname: '未知', avatar: '', userId: '', savedAt: 5000 },
      'token-unknown',
    )
    expect(result.accountId).not.toBe('a1')
    expect(h.accounts?.accounts).toHaveLength(2)
    expect(h.accounts?.accounts.find(a => a.id === 'a1')).toMatchObject({ userId: '10001', tokenPlain: 'token-a' })
  })

  it('等待解密期间目标账号 token 被改动时切换失败，不写回旧密文', async () => {
    const h = makeHarness({
      accounts: fileWith([
        account({ id: 'a1', userId: '10001', tokenEnc: 'enc:token-a', tokenPlain: '' }),
        account({ id: 'a2', userId: '20002', tokenEnc: 'enc:token-b', tokenPlain: '' }),
      ], 'a1'),
    })
    await h.vault.load()
    h.cipher.decrypt.mockImplementationOnce(async (encoded: string) => {
      // 模拟解密期间另一操作重登了目标账号
      const data = h.accounts!
      const target = data.accounts.find(a => a.id === 'a2')!
      target.tokenEnc = 'enc:token-b-new'
      h.file.write(data)
      return { token: encoded.slice(4), shouldReEncrypt: false }
    })

    await expect(h.vault.switchTo('a2')).rejects.toThrow('该账号状态已变更，请重试')
    expect(h.vault.getActiveAccountId()).toBe('a1')
    expect(h.vault.getToken()).toBe('token-a')
    expect(h.accounts?.accounts.find(a => a.id === 'a2')?.tokenEnc).toBe('enc:token-b-new')
  })
})
