/**
 * 口袋48请求底座：凭证状态、客户端身份头、HTTP 请求与登录态读接口。
 * 业务模块（登录会话 / 房间 / 关注 / IM 凭据）都建立在它之上，它不反向依赖任何业务模块。
 *
 * - 凭证：token 经 safeStorage 异步加密后落盘 userData/pocket48-auth.json；无加密能力（部分 Linux
 *   无钥匙环）时降级明文并打 plainFallback 标记，由 auth-credentials.ts 收敛为单一内存状态源。
 *   token 有效期由服务端掌控，本模块不自动重登。
 * - 请求：主进程直连 pocketapi.48.cn（不经渲染层 netRequest），按客户端身份补头、pa 每次现算；
 *   失效状态码统一经 throwAuthExpired 清凭证并广播。
 * - 客户端身份：恒定「口袋48」官方 Android 客户端（见 client-profile.ts），不随凭证变。
 * 对外入口统一是 `./pocket-auth`（barrel），消费方不要直接引用本文件。
 */
import type { StoredAuth } from './auth-credentials'
import { Buffer } from 'node:buffer'
import path from 'node:path'
import { app, net, safeStorage } from 'electron'
import { debug, log } from '../logger'
import { SafeJSONFileSync } from '../safe-json-file-sync'
import { AuthCredentialStore, TokenTemporarilyUnavailableError } from './auth-credentials'
import { clientHeaders } from './client-profile'
import { currentPa, parsePostKeyHeader } from './pa-sign'

// ===== 凭证状态：唯一状态源，业务侧只读内存快照 =====

function authFilePath(): string {
  return path.join(app.getPath('userData'), 'pocket48-auth.json')
}

let authFile: SafeJSONFileSync<StoredAuth> | null = null

function authStore(): SafeJSONFileSync<StoredAuth> {
  authFile ??= new SafeJSONFileSync<StoredAuth>(authFilePath())
  return authFile
}

/**
 * 凭证内存状态源：单例，全 pocket48 请求链共用（session / im 模块复用它，不要再 new 第二个）。
 *
 * safeStorage 只走异步 API（同步版 Electron 46 已移除）。旧同步 API 加密的 tokenEnc
 * 可由 decryptStringAsync 解开，升级无需重登；反向不保证兼容。
 */
export const credentials = new AuthCredentialStore(
  {
    async isEncryptionAvailable() {
      return safeStorage.isAsyncEncryptionAvailable()
    },
    async encrypt(token) {
      return (await safeStorage.encryptStringAsync(token)).toString('base64')
    },
    async decrypt(encoded) {
      try {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(encoded, 'base64'))
        return { token: result, shouldReEncrypt }
      }
      catch (error) {
        if (error instanceof Error && /temporarily unavailable/i.test(error.message))
          throw new TokenTemporarilyUnavailableError(error.message)
        throw error
      }
    },
  },
  {
    read: () => authStore().read(),
    write: auth => authStore().write(auth),
    remove: () => {
      try {
        authStore().remove()
      }
      catch (error) {
        log('[pocket-auth] 删除凭证失败', error)
      }
    },
  },
  (message, error) => {
    if (error === undefined)
      log(message)
    else
      log(message, error)
  },
  token => debug('[pocket-auth] 解密后的 token：', token),
)

/** app.whenReady 后预热：加密器就绪才能解密，此前的读取一律视为未登录 */
export async function ensureAuthLoaded(): Promise<void> {
  await credentials.load()
  restorePostKey()
}

// ===== 接口常量：统一在 common/pocket-api-urls.ts（与渲染层同源） =====

const REQUEST_TIMEOUT_MS = 20 * 1000

/** 服务端经 `klbrmk` 响应头（`key|version`）下发的消息防伪盐，供聊天室弹幕计算 `md5` */
let pocketImKey = ''

/**
 * 服务端经 `klbrsk` 响应头下发的 `pa` 签名密钥 / 版本。
 * 与上面的 imKey 是两套东西：imKey 只用于聊天室消息 md5，postKey 只用于 `pa`。
 */
let pocketPostKey = ''
let pocketPostKeyVersion = ''

/** 启动时从凭证快照恢复动态 postKey（旧数据没有这两项，保持空值走快照） */
function restorePostKey(): void {
  const stored = credentials.getStored()
  pocketPostKey = stored?.postKey || ''
  pocketPostKeyVersion = stored?.postKeyVersion || ''
}

/** 当前请求使用的 pa：拿到动态 postKey 就用动态值，否则回退 2021 快照 */
function requestPa(): string {
  return currentPa(pocketPostKey || undefined, pocketPostKeyVersion || undefined)
}

/** 动态 postKey 变化后回写凭证文件；未登录时什么都不做（登录流程随后会一并写入） */
function persistPostKey(): void {
  try {
    const stored = authStore().read()
    if (!stored)
      return
    if (stored.postKey === pocketPostKey && stored.postKeyVersion === pocketPostKeyVersion)
      return
    authStore().write({ ...stored, postKey: pocketPostKey, postKeyVersion: pocketPostKeyVersion })
  }
  catch (error) {
    log('[pocket-auth] 保存 pa 签名密钥失败', error)
  }
}

function updateImKeyFromHeaders(headers: Record<string, string | string[]> | undefined): void {
  if (!headers)
    return
  const raw = headers.klbrmk ?? headers.KLBRMK
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value)
    return
  const parts = value.split('|')
  if (parts.length >= 2)
    pocketImKey = parts[parts.length - 2] ?? ''
}

export function getPocketImKey(): string {
  return pocketImKey
}

function updatePostKeyFromHeaders(headers: Record<string, string | string[]> | undefined): void {
  if (!headers)
    return
  const raw = headers.klbrsk ?? headers.KLBRSK
  const value = Array.isArray(raw) ? raw[0] : raw
  const parsed = parsePostKeyHeader(value)
  if (!parsed)
    return
  if (parsed.postKey === pocketPostKey && parsed.version === pocketPostKeyVersion)
    return
  pocketPostKey = parsed.postKey
  pocketPostKeyVersion = parsed.version
  persistPostKey()
}

/** token 失效的服务端状态码 */
export const TOKEN_INVALID_STATUSES = new Set([401003, 401004, 401005])

/**
 * 登录态变更（登出 / 失效）时要清掉的模块级缓存登记表。
 *
 * 频道名 / 发言权限 / 发言者资料缓存都按登录会话存在，换号后必须失效；实现分属
 * pocket-room-api / pocket-im，core 不认识它们，故由各模块登记清理函数，避免反向依赖。
 */
const sessionResetHooks: Array<() => void> = []

/** 登记「登录态变更时清空本模块缓存」的回调（业务模块顶层调用一次） */
export function onSessionReset(reset: () => void): void {
  sessionResetHooks.push(reset)
}

/** 执行全部会话缓存清理：登出与 token 失效共用 */
function resetSessionCaches(): void {
  for (const reset of sessionResetHooks) {
    try {
      reset()
    }
    catch (error) {
      // 单个模块清理失败不能阻断其余清理与凭证作废
      log('[pocket-auth] 会话缓存清理失败', error)
    }
  }
}

/**
 * 凭证失效广播钩子：IPC 层注入（见 register-pocket-ipc.ts），默认空实现便于单测直跑；
 * 失效即广播，各窗口登录态镜像同步复位。
 */
let notifyAuthExpired: () => void = () => {}
export function setAuthExpiredNotifier(notify: () => void): void {
  notifyAuthExpired = notify
}

/**
 * v2 信封：v2 登录域的 HttpData 只有 status/message/content，不一定带 success。
 * status=200 即成功；保留 success 的旧接口也用同一判断（显式 false 才视为失败）。
 */
export function isEnvelopeOk(envelope: PocketEnvelope<unknown>): boolean {
  return envelope.status === 200 && envelope.success !== false
}

/** 对渲染层暴露的登录态（不含 token 本体） */
export interface PocketAuthState {
  loggedIn: boolean
  nickname: string
  avatar: string
  /** 口袋 userId（登录时落盘）；房间页据此判定「自己发的消息」 */
  userId: string
  /** 脱敏手机号（139****1234）；非中国大陆区号登录时带 `+区号 ` 前缀；空串表示未记住 */
  mobileMasked: string
  /** true = 平台无 safeStorage，token 以明文落盘（仅提示用） */
  plainFallback: boolean
  /** 凭证保存时间（ms 时间戳）；0 = 无记录，供设置页展示「已保存 N 天」 */
  savedAt: number
}

/** 发送验证码结果：needCaptcha=true 时携带问答题 */
export interface PocketSmsResult {
  needCaptcha: boolean
  question: string
  options: string[]
  message: string
}

export interface PocketUserInfo {
  nickname: string
  avatar: string
  userId: string
}

export interface PocketEnvelope<T = unknown> {
  status?: number
  success?: boolean
  message?: string
  content?: T
}

/** 日志用：接口地址只保留 pathname，避免把 query 里的参数带进日志 */
function logPath(url: string): string {
  try {
    return new URL(url).pathname
  }
  catch {
    return url
  }
}

/** 日志用：非 JSON 回包截断，防止日志被整页 HTML / 超长正文淹没 */
function clipForLog(text: string, max = 500): string {
  return text.length > max ? `${text.slice(0, max)}…（共 ${text.length} 字符）` : text
}

/** 日志用：信封摘要只留状态、message 与 content 字段名，避免敏感值落日志 */
export function summarizeEnvelope(envelope: PocketEnvelope<unknown> | null | undefined): string {
  const content = envelope?.content
  const contentSummary = content && typeof content === 'object' && !Array.isArray(content)
    ? Object.keys(content as Record<string, unknown>)
    : typeof content
  return JSON.stringify({
    status: envelope?.status,
    success: envelope?.success,
    message: typeof envelope?.message === 'string' ? clipForLog(envelope.message) : envelope?.message,
    content: contentSummary,
  })
}

// ===== 客户端身份 =====

/**
 * 组装请求头：固定「口袋48」客户端特征（见 client-profile.ts），只补 `pa` 与 `token`。
 * 身份是常量，登录链路与已登录链路用同一口径，没有可选项需要区分。
 */
function pocketHeaders(token?: string, pa = currentPa()): Record<string, string> {
  const headers = clientHeaders()
  headers.pa = pa
  if (token)
    headers.token = token
  return headers
}

/**
 * 生成 App 身份头（含 pa；withToken 时再带登录 token），与业务请求同一口径。
 *
 * 调用方：`register-system-ipc.ts` 的 `netRequest`（渲染层打 pocketapi 读接口由它补头；
 * 站点身份在境外线路直接 403，2026-10-17 实测，故必须换 App 身份）与 `net-diagnose.ts`
 * 的身份对照行。读接口不带 token 即可；这些头不回传渲染层。
 */
export async function pocketAppHeaders(withToken = false): Promise<Record<string, string>> {
  return pocketHeaders(withToken ? getToken() || undefined : undefined, requestPa())
}

/** 主进程直连 pocketapi：POST JSON 并解析信封。网络层异常抛 Error，业务错误原样返回信封 */
export async function postPocket<T>(
  url: string,
  data: object,
  token?: string,
  extraHeaders?: Record<string, string>,
  reviver?: Parameters<typeof JSON.parse>[1],
): Promise<PocketEnvelope<T>> {
  // 切换账号后旧回包不能再更新资料或清除新凭证
  const usesActiveSession = !!token && getToken() === token
  // pa 每次现算；查 key 期间登录态可能已变，故再校验一次
  if (usesActiveSession && getToken() !== token)
    throw new Error('登录状态已变更，请重试')
  const pa = requestPa()
  const startedAt = performance.now()
  const apiPath = logPath(url)
  return new Promise<PocketEnvelope<T>>((resolve, reject) => {
    const request = net.request({ url, method: 'POST' })
    const headers = { ...pocketHeaders(token, pa), ...extraHeaders }
    for (const [key, value] of Object.entries(headers))
      request.setHeader(key, value)

    let settled = false
    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      request.abort()
      debug(`[pocket-auth] ✕ POST ${apiPath} 超时 ${REQUEST_TIMEOUT_MS}ms`)
      reject(new Error('请求超时，请检查网络'))
    }, REQUEST_TIMEOUT_MS)

    const fail = (err: Error) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      debug(`[pocket-auth] ✕ POST ${apiPath} 网络错误 ${(performance.now() - startedAt).toFixed(1)}ms:`, err)
      reject(err)
    }

    request.on('response', (response) => {
      updateImKeyFromHeaders(response.headers)
      updatePostKeyFromHeaders(response.headers)
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        if (usesActiveSession && getToken() !== token) {
          reject(new Error('登录状态已变更，请重试'))
          return
        }
        const status = response.statusCode
        const body = Buffer.concat(chunks).toString('utf8')
        if (status < 200 || status >= 300) {
          debug(`[pocket-auth] ✕ POST ${apiPath} HTTP ${status} ${(performance.now() - startedAt).toFixed(1)}ms:`, clipForLog(body))
          reject(new Error(`接口异常（HTTP ${status}）`))
          return
        }
        try {
          const envelope = JSON.parse(body, reviver) as PocketEnvelope<T>
          // debug(`[pocket-auth] ← POST ${apiPath} HTTP ${status} ${(performance.now() - startedAt).toFixed(1)}ms`, summarizeEnvelope(envelope))
          resolve(envelope)
        }
        catch {
          debug(`[pocket-auth] ✕ POST ${apiPath} HTTP ${status} 返回非 JSON ${(performance.now() - startedAt).toFixed(1)}ms:`, clipForLog(body))
          reject(new Error('接口返回数据异常'))
        }
      })
      response.on('error', fail)
    })
    request.on('error', fail)
    request.write(JSON.stringify(data))
    request.end()
  })
}

/** 区号统一去掉可能的 + 前缀；缺省或空串（如误传单个 '+'）仍按中国大陆处理 */
export function normalizeArea(area?: string): string {
  return (area || '86').replace(/^\+/, '') || '86'
}

/**
 * 脱敏手机号（139****1234）。非 86 区号加 `+区号 ` 前缀（区号是归属地信息，无需脱敏）；
 * 海外号码长度不定，头尾各留 2 位（短于 5 位时头尾重叠，脱敏无意义）。
 */
export function maskMobile(mobile: string, area?: string): string {
  const normalized = normalizeArea(area)
  if (normalized !== '86') {
    if (mobile.length < 5)
      return ''
    return `+${normalized} ${mobile.slice(0, 2)}****${mobile.slice(-2)}`
  }
  if (mobile.length < 7)
    return ''
  return `${mobile.slice(0, 3)}****${mobile.slice(-4)}`
}

/** 凭证快照 → 对渲染层暴露的登录态（不含 token 本体） */
function toAuthState(stored: StoredAuth | null): PocketAuthState {
  return {
    loggedIn: !!credentials.getToken(),
    nickname: stored?.nickname || '',
    avatar: stored?.avatar || '',
    userId: stored?.userId || '',
    mobileMasked: maskMobile(stored?.mobile || '', stored?.area),
    // 只看凭证本体：明文 token 一旦落盘就是明文，与「此刻系统有没有加密能力」无关
    plainFallback: !!stored?.tokenPlain,
    savedAt: stored?.savedAt || 0,
  }
}

// ===== 对外：登录态 =====

/** 当前登录态（读内存凭证，不联网校验；token 真正有效性到用时才知） */
export function getAuthState(): PocketAuthState {
  return toAuthState(credentials.getStored())
}

/** 取 token 供 IM 凭据等已登录链路使用；未登录返回空串 */
export function getToken(): string {
  return credentials.getToken()
}

/** 落盘凭证：此后请求按固定的口袋48 身份发头 */
export async function saveAuth(
  mobile: string,
  token: string,
  info: PocketUserInfo,
  area: string,
  expectedToken?: string,
): Promise<void> {
  const encrypted = await credentials.save({
    mobile,
    area,
    nickname: info.nickname,
    avatar: info.avatar,
    userId: info.userId,
    savedAt: Date.now(),
    postKey: pocketPostKey || undefined,
    postKeyVersion: pocketPostKeyVersion || undefined,
  }, token, expectedToken)
  if (expectedToken !== undefined)
    resetSessionCaches()
  log(`[pocket-auth] 凭证已保存（${encrypted ? '加密' : '明文降级'}），用户: ${info.nickname || '未知'}`)
}

/** 退出登录：删除本地凭证文件 */
export function logout(): void {
  credentials.clear()
  pocketPostKey = ''
  pocketPostKeyVersion = ''
  resetSessionCaches()
  log('[pocket-auth] 已退出登录')
}

/** 「登录已过期」唯一出口：先清凭证再抛（各业务模块共用） */
export function throwAuthExpired(): never {
  expireStoredAuth()
  throw new Error('登录已过期，请重新登录口袋48账号')
}

/** token 判失效：删凭证文件（过期无恢复手段，重登必然覆盖）+ 广播各窗复位镜像 */
export function expireStoredAuth(): void {
  credentials.clear()
  pocketPostKey = ''
  pocketPostKeyVersion = ''
  resetSessionCaches()
  log('[pocket-auth] token 已失效，本地凭证已清除')
  notifyAuthExpired()
}
