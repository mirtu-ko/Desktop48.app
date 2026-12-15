/**
 * 口袋48多账号凭证仓库：同一时间只激活一个账号，非激活账号只保留密文不解密。
 * 账号激活态每次变化都会自增 sessionGeneration，供请求层判定是否串号；
 * 旧版单账号文件在首次加载时迁移，成功后删除。
 */
import type { PocketAccountEntry } from '@common/pocket-accounts'
import type { StoredAuth, TokenCipher } from './auth-credentials'
import { randomUUID } from 'node:crypto'
import { TokenTemporarilyUnavailableError } from './auth-credentials'

export interface StoredAccount extends StoredAuth {
  /** 稳定账号条目 id，创建后不随登录/换 token 变化 */
  id: string
  lastUsedAt: number
  /** token 已失效，仅保留资料 */
  expired?: boolean
}

export interface AccountsFile {
  version: 1
  activeId: string | null
  accounts: StoredAccount[]
}

export interface AccountsFileAdapter {
  read: () => AccountsFile | null
  write: (data: AccountsFile) => void
  remove: () => void
}

export interface LegacyAuthFileAdapter {
  read: () => StoredAuth | null
  remove: () => void
}

export interface SaveProfile {
  mobile: string
  area?: string
  nickname: string
  avatar: string
  userId: string
  savedAt: number
}

type Reporter = (message: string, error?: unknown) => void
type ProfilePatch = Partial<Pick<StoredAuth, 'nickname' | 'avatar' | 'userId'>>

const DECRYPT_ATTEMPTS = 3
const DECRYPT_RETRY_MS = 250

function emptyFile(): AccountsFile {
  return { version: 1, activeId: null, accounts: [] }
}

/** 与 pocket-auth-core.maskMobile 同口径的脱敏（本模块不反向依赖 core，避免循环引用） */
function maskMobile(mobile: string, area?: string): string {
  const normalized = (area || '86').replace(/^\+/, '') || '86'
  if (normalized !== '86') {
    if (mobile.length < 5)
      return ''
    return `+${normalized} ${mobile.slice(0, 2)}****${mobile.slice(-2)}`
  }
  if (mobile.length < 7)
    return ''
  return `${mobile.slice(0, 3)}****${mobile.slice(-4)}`
}

function hasToken(account: StoredAuth | undefined): boolean {
  return !!account && (!!account.tokenEnc || !!account.tokenPlain)
}

export class AccountVault {
  private activeToken = ''
  private activeId: string | null = null
  private generation = 0
  private loaded = false

  constructor(
    private readonly cipher: TokenCipher,
    private readonly file: AccountsFileAdapter,
    private readonly report: Reporter,
    private readonly onToken: (token: string) => void,
    private readonly legacy?: LegacyAuthFileAdapter,
    private readonly wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  ) {}

  /** 当前会话代际：账号切换 / token 变化 / 失效 / 退出都会改变 */
  sessionGeneration(): number {
    return this.generation
  }

  /** 加载账号文件以激活当前账号；首次加载时迁移旧版单账号文件 */
  async load(): Promise<void> {
    let data: AccountsFile | null = null
    let readFailed = false
    try {
      const raw = this.file.read()
      if (raw && Array.isArray(raw.accounts))
        data = raw
    }
    catch (error) {
      readFailed = true
      this.report('[pocket-auth] 账号文件读取失败，按未登录处理', error)
    }
    // 读取异常时不能用旧版文件覆盖现有账号文件，只有「文件确实不存在」才迁移
    if (!data && !this.loaded && !readFailed)
      data = this.migrateLegacy()
    this.loaded = true
    const previous = this.activeId
    let nextActiveId = data?.activeId ?? null
    let nextToken = ''
    const active = data?.accounts.find(account => account.id === nextActiveId)
    if (!active) {
      nextActiveId = null
    }
    else if (!hasToken(active)) {
      nextActiveId = null
    }
    else if (!active.tokenEnc) {
      nextToken = active.tokenPlain || ''
      if (!nextToken)
        nextActiveId = null
    }
    else {
      try {
        const { token, shouldReEncrypt } = await this.decryptWithRetry(active.tokenEnc)
        nextToken = token
        if (!token)
          nextActiveId = null
        if (shouldReEncrypt && token) {
          try {
            active.tokenEnc = await this.cipher.encrypt(token)
            active.tokenPlain = ''
            this.persist(data!)
          }
          catch (error) {
            this.report('[pocket-auth] 密钥轮换后重新加密失败，保留原密文', error)
          }
        }
      }
      catch (error) {
        // 保留资料与密文，但取消激活：未登录态不能留下非空 accountId
        this.report('[pocket-auth] token 解密失败，保留账号资料但取消激活', error)
        nextToken = ''
        nextActiveId = null
      }
    }
    if (data && data.activeId !== null && nextActiveId === null) {
      data.activeId = null
      this.persist(data)
    }
    this.activeId = nextActiveId
    this.activeToken = nextActiveId ? nextToken : ''
    if (previous !== this.activeId)
      this.generation++
    if (this.activeToken)
      this.onToken(this.activeToken)
  }

  /** 账号列表（不含 token） */
  listAccounts(): PocketAccountEntry[] {
    const data = this.readFile()
    return data.accounts.map(account => ({
      id: account.id,
      nickname: account.nickname || '',
      avatar: account.avatar || '',
      userId: account.userId || '',
      mobileMasked: maskMobile(account.mobile || '', account.area),
      plainFallback: !!account.tokenPlain,
      expired: !!account.expired || !hasToken(account),
      lastUsedAt: account.lastUsedAt || account.savedAt || 0,
      active: account.id === data.activeId,
    }))
  }

  /** 当前激活账号条目（含密文字段，调用方只读资料字段） */
  getStored(): StoredAccount | null {
    const data = this.readFile()
    if (!data.activeId)
      return null
    return data.accounts.find(account => account.id === data.activeId) ?? null
  }

  getActiveAccountId(): string {
    return this.activeId || ''
  }

  getToken(): string {
    const stored = this.getStored()
    return stored ? this.activeToken : ''
  }

  /**
   * 保存登录凭证并激活对应账号。
   * - 同 userId 已存在条目时去重复用；
   * - expectedToken 存在 = 同一会话的大小号绑定切换：目标 userId 已是另一个条目时激活它，当前条目保留。
   * - 不接收调用方内存里的动态 postKey：它可能属于切换前的账号，应以目标条目原有值为准。
   * 返回是否加密落盘（false = 明文降级）与操作后的账号 id。
   */
  async save(profile: SaveProfile, token: string, expectedToken?: string): Promise<{ available: boolean, accountId: string }> {
    if (expectedToken !== undefined && this.getToken() !== expectedToken)
      throw new Error('登录状态已变更，请重试')
    let available = false
    try {
      available = await this.cipher.isEncryptionAvailable()
    }
    catch (error) {
      this.report('[pocket-auth] 加密能力探测失败，本次按明文降级保存', error)
    }
    const tokenEnc = available ? await this.cipher.encrypt(token) : ''
    const tokenPlain = available ? '' : token
    // 等待加密期间账号可能已切换，写盘前再校验一次
    if (expectedToken !== undefined && this.getToken() !== expectedToken)
      throw new Error('登录状态已变更，请重试')

    const data = this.readFile(true)
    const active = data.accounts.find(account => account.id === data.activeId)
    const matching = profile.userId
      ? data.accounts.find(account => account.userId === profile.userId)
      : undefined

    let target: StoredAccount | undefined
    if (expectedToken !== undefined) {
      // 大小号切换：目标 userId 已是独立账号条目时直接激活它，绝不删除当前已保存账号
      target = matching && matching.id !== active?.id ? matching : (active ?? matching)
    }
    else if (matching) {
      target = matching
    }

    const previousUserId = target?.userId
    if (!target) {
      target = {
        id: randomUUID(),
        lastUsedAt: Date.now(),
        ...profile,
        tokenEnc: '',
        tokenPlain: '',
      }
      data.accounts.push(target)
    }

    Object.assign(target, {
      ...profile,
      tokenEnc,
      tokenPlain,
      lastUsedAt: Date.now(),
      expired: false,
    })
    // userId 变了说明这条记录承接了另一个身份，旧身份的 postKey 不能继续沿用
    if (previousUserId !== undefined && previousUserId !== profile.userId) {
      delete target.postKey
      delete target.postKeyVersion
    }

    data.activeId = target.id
    data.version = 1
    this.commit(data)
    this.activeId = target.id
    this.activeToken = token
    this.generation++
    this.onToken(token)
    return { available, accountId: target.id }
  }

  /** 资料回写（昵称 / 头像 / userId）；无变化不写盘 */
  update(patch: ProfilePatch): void {
    const data = this.readFile()
    const active = data.accounts.find(account => account.id === data.activeId)
    if (!active)
      return
    const keys = Object.keys(patch) as (keyof ProfilePatch)[]
    if (!keys.some(key => active[key] !== patch[key]))
      return
    Object.assign(active, patch)
    this.commit(data)
  }

  /** 动态 postKey 回写当前激活账号；无激活账号时不做任何事 */
  updatePostKey(postKey: string, version: string): void {
    const data = this.readFile()
    const active = data.accounts.find(account => account.id === data.activeId)
    if (!active)
      return
    if (active.postKey === postKey && active.postKeyVersion === version)
      return
    active.postKey = postKey
    active.postKeyVersion = version
    this.commit(data)
  }

  /** 退出登录：只删除当前激活账号条目；不自动切到其它账号 */
  clear(): void {
    const data = this.readFile(true)
    if (!data.activeId) {
      this.activeToken = ''
      return
    }
    data.accounts = data.accounts.filter(account => account.id !== data.activeId)
    data.activeId = null
    this.commit(data)
    this.activeId = null
    this.activeToken = ''
    this.generation++
  }

  /** 切换为游客身份：取消激活当前账号，但保留所有已保存账号（不删除凭证） */
  enterGuest(): void {
    const data = this.readFile(true)
    if (!data.activeId) {
      this.activeToken = ''
      return
    }
    data.activeId = null
    this.commit(data)
    this.activeId = null
    this.activeToken = ''
    this.generation++
  }

  /** token 失效：清当前条目的 token、标记 expired、保留资料并取消激活 */
  expireActive(): void {
    const data = this.readFile(true)
    const active = data.accounts.find(account => account.id === data.activeId)
    if (!active) {
      this.activeToken = ''
      return
    }
    active.tokenEnc = ''
    active.tokenPlain = ''
    active.expired = true
    data.activeId = null
    this.commit(data)
    this.activeId = null
    this.activeToken = ''
    this.generation++
  }

  /** 移除任意账号条目；移除激活账号等同退出 */
  removeAccount(accountId: string): void {
    const data = this.readFile(true)
    const exists = data.accounts.some(account => account.id === accountId)
    if (!exists)
      return
    const wasActive = data.activeId === accountId
    data.accounts = data.accounts.filter(account => account.id !== accountId)
    if (wasActive)
      data.activeId = null
    this.commit(data)
    if (wasActive) {
      this.activeToken = ''
      this.generation++
    }
    this.activeId = data.activeId
  }

  /** 切换到已保存账号：只解密目标账号 token；失效账号拒绝切换 */
  async switchTo(accountId: string): Promise<void> {
    const initial = this.readFile(true)
    const initialTarget = initial.accounts.find(account => account.id === accountId)
    if (!initialTarget)
      throw new Error('该账号不存在或已被移除')
    if (initialTarget.expired || !hasToken(initialTarget))
      throw new Error('该账号登录已失效，请重新登录')
    const initialEnc = initialTarget.tokenEnc
    const initialPlain = initialTarget.tokenPlain || ''
    let token = ''
    let reEncrypted: string | null = null
    if (!initialEnc) {
      token = initialPlain
    }
    else {
      const decoded = await this.decryptWithRetry(initialEnc)
      token = decoded.token
      if (decoded.shouldReEncrypt && token) {
        try {
          reEncrypted = await this.cipher.encrypt(token)
        }
        catch (error) {
          this.report('[pocket-auth] 密钥轮换后重新加密失败，保留原密文', error)
        }
      }
    }
    if (!token)
      throw new Error('该账号登录已失效，请重新登录')
    // 解密期间账号可能被切换 / 移除 / 重登，基于最新文件校验目标条目未被改动
    const data = this.readFile(true)
    const target = data.accounts.find(account => account.id === accountId)
    if (!target || target.expired || !hasToken(target)
      || target.tokenEnc !== initialEnc || (target.tokenPlain || '') !== initialPlain) {
      throw new Error('该账号状态已变更，请重试')
    }
    if (reEncrypted !== null) {
      target.tokenEnc = reEncrypted
      target.tokenPlain = ''
    }
    data.activeId = accountId
    target.lastUsedAt = Date.now()
    this.commit(data)
    this.activeId = accountId
    this.activeToken = token
    this.generation++
    this.onToken(token)
  }

  private readFile(strict = false): AccountsFile {
    try {
      const data = this.file.read()
      if (data && Array.isArray(data.accounts))
        return { version: 1, activeId: data.activeId ?? null, accounts: data.accounts }
      if (strict && data !== null)
        throw new Error('账号文件格式异常')
    }
    catch (error) {
      this.report('[pocket-auth] 账号文件读取失败，按空列表处理', error)
      if (strict)
        throw error
    }
    return emptyFile()
  }

  private writeOrRemove(data: AccountsFile): void {
    if (data.accounts.length === 0)
      this.file.remove()
    else
      this.file.write(data)
  }

  /** 写盘成功才算提交；失败上抛，调用方不得先改内存状态 */
  private commit(data: AccountsFile): void {
    try {
      this.writeOrRemove(data)
    }
    catch (error) {
      this.report('[pocket-auth] 保存账号文件失败', error)
      throw error
    }
  }

  /** 旧版 pocket48-auth.json 迁移：只在新账号文件不存在时执行一次 */
  private migrateLegacy(): AccountsFile | null {
    if (!this.legacy)
      return null
    let legacy: StoredAuth | null = null
    try {
      legacy = this.legacy.read()
    }
    catch (error) {
      this.report('[pocket-auth] 旧版凭证读取失败，跳过迁移', error)
    }
    if (!legacy || (!legacy.userId && !legacy.mobile && !legacy.tokenEnc && !legacy.tokenPlain))
      return null
    const account: StoredAccount = {
      ...legacy,
      id: randomUUID(),
      lastUsedAt: legacy.savedAt || Date.now(),
    }
    const data: AccountsFile = { version: 1, activeId: account.id, accounts: [account] }
    try {
      this.file.write(data)
    }
    catch (error) {
      this.report('[pocket-auth] 旧版凭证迁移失败，保留旧文件', error)
      return null
    }
    try {
      this.legacy.remove()
    }
    catch (error) {
      this.report('[pocket-auth] 旧版凭证删除失败', error)
    }
    this.report('[pocket-auth] 旧版单账号凭证已迁移为多账号文件')
    return data
  }

  private async decryptWithRetry(encoded: string): Promise<{ token: string, shouldReEncrypt: boolean }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.cipher.decrypt(encoded)
      }
      catch (error) {
        if (!(error instanceof TokenTemporarilyUnavailableError) || attempt >= DECRYPT_ATTEMPTS - 1)
          throw error
        await this.wait(DECRYPT_RETRY_MS * (attempt + 1))
      }
    }
  }

  private persist(data: AccountsFile): void {
    try {
      this.file.write(data)
    }
    catch (error) {
      this.report('[pocket-auth] 保存账号文件失败', error)
    }
  }
}
