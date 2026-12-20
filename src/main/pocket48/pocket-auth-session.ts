/**
 * 口袋48登录会话：短信验证码 / 密码 / 丝瓜账号 / Token 粘贴四条登录链路、登录有效性校验与签到。
 *
 * 登录链路（均为主进程直连 pocketapi.48.cn）：
 * 1. 短信验证码：v2 sms/send_sms 发送 → v2 login/app/app_login 换 token（实测成功）。
 *    服务端偶发返回 status 2001 反爬问答题（message 内嵌 JSON），需把题目透传给用户作答。
 * 2. 密码：官方客户端 AES-128-ECB 加密后走 app_login（MOBILE_PWD）。
 * 3. 丝瓜账号：OAuth 网页拿一次性 code → app_login（SG / loginSG.sgCode）。
 * 4. Token 粘贴：user/info/reload 校验 token 并取回用户资料。
 *
 * 凭证读写与请求收窄全部在 pocket-auth-core.ts；本模块只负责登录流程编排。
 * 对外入口统一是 `./pocket-auth`（barrel），消费方不要直接引用本文件。
 */
import type { PocketAccountList, PocketLinkedAccount } from '@common/pocket-accounts'
import type { PocketSpeakPermission } from '@preload/ipc-contract'
import type { PocketAuthState, PocketSmsResult, PocketUserInfo } from './pocket-auth-core'
import { Buffer } from 'node:buffer'
import { createCipheriv } from 'node:crypto'
import {
  CHECKIN_URL,
  SMS_LOGIN_URL,
  SMS_SEND_URL,
  SWITCH_LINKED_ACCOUNT_URL,
  TOKEN_CHECK_URL,
  USER_MONEY_URL,
} from '@common/pocket-api-urls'
import { revivePocketId, toApiId } from '@common/pocket-ids'
import { debug, log } from '../logger'
import {
  credentials,
  expireStoredAuth,
  getAuthState,
  getToken,
  isEnvelopeOk,
  maskMobile,
  normalizeArea,
  postPocket,
  saveAuth,
  summarizeEnvelope,
  throwAuthExpired,
  TOKEN_INVALID_STATUSES,
} from './pocket-auth-core'
import { readVerification } from './pocket-consumption'
import { speakPermission } from './pocket-fanpai-api'

// ===== 登录 =====

/** 反爬问答题状态码：message 字段为内嵌 JSON（{question, answer:[...]}) */
const CAPTCHA_STATUS = 2001

/** 手机号校验：大陆固定 11 位，其他区号 4-15 位数字 */
function isValidMobile(mobile: string, area: string): boolean {
  return area === '86' ? /^\d{11}$/.test(mobile) : /^\d{4,15}$/.test(mobile)
}

/**
 * 密码加密：官方客户端（APK 7.1.44）用 AES/ECB/PKCS5Padding + Base64(NO_WRAP)，
 * 密钥是硬编码的 16 字节串，不是哈希。桌面端照抄协议，别改成 MD5/bcrypt。
 * Node 的 aes-128-ecb 默认 PKCS#7 填充，对 16 字节分组与 PKCS5Padding 等价。
 */
const PASSWORD_ENC_KEY = Buffer.from('7yy4tjcw12aipo2c', 'utf8')

function encryptPassword(password: string): string {
  const cipher = createCipheriv('aes-128-ecb', PASSWORD_ENC_KEY, null)
  return Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]).toString('base64')
}

/** commentStatus 可能是 number 或数字字符串；缺失返回 undefined（风控里与 0 含义不同） */
function optionalCommentStatus(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) ? number : undefined
}

/**
 * 发送登录验证码；命中反爬问答题（2001）时返回题目与选项，
 * 用户作答后把 answer 随下一次发送一并提交。
 */
export async function sendSms(
  mobile: string,
  area?: string,
  answer?: string,
): Promise<PocketSmsResult> {
  const normalizedArea = normalizeArea(area)
  const trimmed = mobile.trim()
  if (!isValidMobile(trimmed, normalizedArea))
    throw new Error(normalizedArea === '86' ? '请输入 11 位手机号' : '请输入有效的手机号')
  // 无答题时带业务码（登录注册=1）与空风控 token；有答题时只带 answer
  const payload: Record<string, unknown> = answer
    ? { mobile: trimmed, area: normalizedArea, answer }
    : {
        mobile: trimmed,
        area: normalizedArea,
        businessCode: 1,
        intelligenceToken: '',
      }
  debug('[pocket-auth] → 发送验证码：', JSON.stringify({
    mobile: maskMobile(trimmed, normalizedArea) || '***',
    hasCaptchaAnswer: !!answer,
  }))
  const envelope = await postPocket(SMS_SEND_URL, payload)
  debug('[pocket-auth] ← 发送验证码：', summarizeEnvelope(envelope))
  if (envelope.status === CAPTCHA_STATUS) {
    // message 内嵌 JSON：{question: string, answer: string[]}
    let question = ''
    let options: string[] = []
    try {
      const parsed = JSON.parse(envelope.message || '{}') as { question?: string, answer?: string[] }
      question = parsed.question || ''
      options = Array.isArray(parsed.answer) ? parsed.answer : []
    }
    catch {
      question = envelope.message || ''
    }
    debug('[pocket-auth] 发送验证码命中反爬问答题：', JSON.stringify({
      question,
      optionCount: options.length,
    }))
    return { needCaptcha: true, question, options, message: '需要完成验证' }
  }
  if (isEnvelopeOk(envelope))
    return { needCaptcha: false, question: '', options: [], message: '验证码已发送' }
  throw new Error(envelope.message || '验证码发送失败')
}

/** 从登录响应 / 资料接口提取展示信息（各接口字段名不统一，逐个兜底） */
function userRecord(content: Record<string, unknown> | undefined | null): Record<string, unknown> {
  const record = content ?? {}
  return (record.userInfo || record.user || record) as Record<string, unknown>
}

function pickUserInfo(content: Record<string, unknown> | undefined | null): PocketUserInfo {
  const user = userRecord(content)
  return {
    nickname: String(user.nickname || user.nickName || user.userName || ''),
    avatar: String(user.avatar || user.userAvatar || ''),
    userId: String(user.userId || user.id || ''),
  }
}

/** 登录成功后的共用收尾：拉资料（失败不阻断）→ 落盘 → 回读登录态 */
async function finalizeLogin(mobile: string, token: string, area: string): Promise<PocketAuthState> {
  // 登录响应的 content 未必带资料，再校验一次顺手取昵称头像（失败不阻断）
  let info: PocketUserInfo = { nickname: '', avatar: '', userId: '' }
  try {
    const check = await postPocket<Record<string, unknown>>(TOKEN_CHECK_URL, { from: 'appstart' }, token, undefined, revivePocketId)
    if (check.success)
      info = pickUserInfo(check.content)
  }
  catch (error) {
    log('[pocket-auth] 登录后拉取资料失败（不阻断登录）', error)
  }
  await saveAuth(mobile, token, info, area)
  return getAuthState()
}

/** 验证码登录：成功后落盘凭证并返回登录态 */
export async function loginByCode(
  mobile: string,
  code: string,
  area?: string,
): Promise<PocketAuthState> {
  const normalizedArea = normalizeArea(area)
  const trimmedMobile = mobile.trim()
  const trimmedCode = code.trim()
  if (!isValidMobile(trimmedMobile, normalizedArea))
    throw new Error(normalizedArea === '86' ? '请输入 11 位手机号' : '请输入有效的手机号')
  if (!trimmedCode)
    throw new Error('请输入验证码')
  debug('[pocket-auth] → 验证码登录：', JSON.stringify({
    mobile: maskMobile(trimmedMobile, normalizedArea) || '***',
    codeLength: trimmedCode.length,
  }))
  // loginType=MOBILE_SMS_CODE 与空 deviceToken 都要带上（官方客户端原样转发的入参）
  const envelope = await postPocket<{ token?: string }>(SMS_LOGIN_URL, {
    mobileCodeLogin: {
      mobile: trimmedMobile,
      code: trimmedCode,
      area: normalizedArea,
    },
    loginType: 'MOBILE_SMS_CODE',
    deviceToken: '',
  })
  const token = envelope.content?.token
  if (!isEnvelopeOk(envelope) || !token) {
    debug('[pocket-auth] ✕ 验证码登录失败：', JSON.stringify({
      status: envelope.status,
      success: envelope.success,
      message: envelope.message || null,
      hasToken: !!token,
      shownToUser: envelope.message || '验证码错误或已过期',
    }))
    throw new Error(envelope.message || '验证码错误或已过期')
  }
  return finalizeLogin(trimmedMobile, token, normalizedArea)
}

/**
 * 密码登录：官方密码页没有区号选择，仅支持大陆 11 位手机号。
 * 密码按官方实现加密后提交；intelligenceToken / deviceToken 对应顶象风控与设备指纹，
 * 桌面端无法复现，留空（实测可到账号密码校验阶段）。
 */
export async function loginByPassword(
  mobile: string,
  password: string,
): Promise<PocketAuthState> {
  const trimmedMobile = mobile.trim()
  const trimmedPassword = password.trim()
  if (!isValidMobile(trimmedMobile, '86'))
    throw new Error('请输入 11 位手机号')
  if (!trimmedPassword)
    throw new Error('请输入密码')
  debug('[pocket-auth] → 密码登录：', JSON.stringify({
    mobile: maskMobile(trimmedMobile, '86') || '***',
    passwordLength: trimmedPassword.length,
  }))
  const envelope = await postPocket<{ token?: string }>(SMS_LOGIN_URL, {
    loginType: 'MOBILE_PWD',
    loginMobile: {
      mobile: trimmedMobile,
      pwd: encryptPassword(trimmedPassword),
    },
    intelligenceToken: '',
    deviceToken: '',
  })
  const token = envelope.content?.token
  if (!isEnvelopeOk(envelope) || !token) {
    debug('[pocket-auth] ✕ 密码登录失败：', JSON.stringify({
      status: envelope.status,
      success: envelope.success,
      message: envelope.message || null,
      hasToken: !!token,
      shownToUser: envelope.message || '手机号不存在或密码不正确',
    }))
    throw new Error(envelope.message || '手机号不存在或密码不正确')
  }
  return finalizeLogin(trimmedMobile, token, '86')
}

/**
 * 丝瓜账号登录：code 由 OAuth 登录窗（sigua-login-window）捕获。
 * 官方 App 用同一个 app_login 端点，loginType=SG，code 放在 loginSG.sgCode；
 * 丝瓜账号本身没有手机号，落盘时 mobile 留空、area 仍记 '86'。
 */
export async function loginBySiguaCode(code: string): Promise<PocketAuthState> {
  const trimmedCode = code.trim()
  if (!trimmedCode)
    throw new Error('丝瓜授权 code 为空，请重试')
  debug('[pocket-auth] → 丝瓜账号登录：', JSON.stringify({ codeLength: trimmedCode.length }))
  const envelope = await postPocket<{ token?: string }>(SMS_LOGIN_URL, {
    loginType: 'SG',
    loginSG: { sgCode: trimmedCode },
    intelligenceToken: '',
    deviceToken: '',
  })
  const token = envelope.content?.token
  if (!isEnvelopeOk(envelope) || !token) {
    debug('[pocket-auth] ✕ 丝瓜账号登录失败：', JSON.stringify({
      status: envelope.status,
      success: envelope.success,
      message: envelope.message || null,
      hasToken: !!token,
      shownToUser: envelope.message || '丝瓜账号登录失败',
    }))
    throw new Error(envelope.message || '丝瓜账号登录失败')
  }
  return finalizeLogin('', token, '86')
}

/** Token 粘贴登录：user/info/reload 校验有效后落盘 */
export async function loginByToken(
  token: string,
  mobile = '',
): Promise<PocketAuthState> {
  const trimmed = token.trim()
  if (!trimmed)
    throw new Error('请输入 token')
  debug('[pocket-auth] → token 登录：', JSON.stringify({
    mobile: maskMobile(mobile.trim()) || '***',
    tokenLength: trimmed.length,
  }))
  const envelope = await postPocket<Record<string, unknown>>(TOKEN_CHECK_URL, { from: 'appstart' }, trimmed, undefined, revivePocketId)
  if (!envelope.success) {
    const invalid = envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status)
    debug('[pocket-auth] ✕ token 登录失败：', JSON.stringify({
      status: envelope.status,
      success: envelope.success,
      message: envelope.message || null,
      invalid,
    }))
    throw new Error(invalid ? 'token 无效或已过期' : envelope.message || 'token 校验失败')
  }
  const info = pickUserInfo(envelope.content)
  // token 登录的手机号由用户手填、无区号语义（该链路不校验手机号），按 86 存档只为展示不带前缀
  await saveAuth(mobile.trim(), trimmed, info, '86')
  return getAuthState()
}

async function loadLinkedAccounts(token: string): Promise<PocketAccountList> {
  const envelope = await postPocket<Record<string, unknown>>(TOKEN_CHECK_URL, { from: 'appstart' }, token, undefined, revivePocketId)
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!envelope.success)
    throw new Error(envelope.message || '无法读取口袋48账号列表')

  const current = pickUserInfo(envelope.content)
  const links = userRecord(envelope.content).bigSmallInfo as {
    bigUserInfo?: Record<string, unknown>
    smallUserInfo?: Record<string, unknown>[]
  } | undefined
  const accounts = new Map<string, PocketLinkedAccount>()
  const primary = pickUserInfo(links?.bigUserInfo)
  if (primary.userId)
    accounts.set(primary.userId, { ...primary, isPrimary: true })
  for (const entry of Array.isArray(links?.smallUserInfo) ? links.smallUserInfo : []) {
    const account = pickUserInfo(entry)
    if (account.userId && !accounts.has(account.userId))
      accounts.set(account.userId, { ...account, isPrimary: false })
  }
  const activeUserId = current.userId || getAuthState().userId
  if (activeUserId && !accounts.has(activeUserId))
    accounts.set(activeUserId, { ...current, userId: activeUserId, isPrimary: !primary.userId })
  return { activeUserId, accounts: [...accounts.values()] }
}

export function getLinkedAccounts(): Promise<PocketAccountList> {
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  return loadLinkedAccounts(token)
}

let switchingAccount = false

/** 只切换当前口袋账号已绑定的主号 / 小号；凭证始终留在主进程。 */
export async function switchLinkedAccount(userId: string): Promise<PocketAuthState> {
  if (switchingAccount)
    throw new Error('正在切换账号')
  const token = getToken()
  const stored = credentials.getStored()
  if (!token || !stored)
    throw new Error('未登录口袋48账号')
  switchingAccount = true
  try {
    const { activeUserId, accounts } = await loadLinkedAccounts(token)
    const target = accounts.find(account => account.userId === userId)
    if (!target)
      throw new Error('该账号未绑定到当前口袋48账号')
    if (target.userId === activeUserId)
      return getAuthState()
    if (getToken() !== token)
      throw new Error('登录状态已变更，请重试')

    const envelope = await postPocket<Record<string, unknown>>(
      SWITCH_LINKED_ACCOUNT_URL,
      { toUserId: toApiId(target.userId), token },
      token,
      undefined,
      revivePocketId,
    )
    if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
      throwAuthExpired()
    if (!isEnvelopeOk(envelope))
      throw new Error(envelope.message || '切换账号失败')
    const info = pickUserInfo(envelope.content)
    const nextToken = userRecord(envelope.content).token
    if (typeof nextToken !== 'string' || !nextToken.trim() || info.userId !== target.userId)
      throw new Error('口袋48返回的切换结果不完整，请重试')

    await saveAuth(stored.mobile, nextToken, {
      ...info,
      nickname: info.nickname || target.nickname,
      avatar: info.avatar || target.avatar,
    }, normalizeArea(stored.area), token)
    return getAuthState()
  }
  finally {
    switchingAccount = false
  }
}

// ===== 登录有效性 =====

/** 登录有效性结果（只有展示用资料；IM 凭据由弹幕 / 房间各自取） */
export interface PocketVerifyResult {
  valid: boolean
  nickname: string
  userId: string
  level: string
  /** 鸡腿余额；moneyOk=false 时三个余额无意义（接口失败不影响登录态判定） */
  moneyOk: boolean
  moneyPay: number
  moneyFree: number
  moneyTotal: number
  /** 鸡翅数量（成长值）；user/info/reload 的 support 字段 */
  support: string
  /** 社交资料：服务端不返回的字段为空串，UI 据此隐藏对应条目 */
  fans: string
  likes: string
  signature: string
  /** 是否已实名（user/info/reload 的 verification；翻牌 / 评论 / 弹幕的发言闸门依赖它） */
  verified: boolean
  /** 当前账号能否发言（commentStatus + verification 换算，见 docs/android-fanpai-submit-rules.md §4） */
  speak: PocketSpeakPermission
  message: string
}

/** 每日签到奖励；字段缺失或非法按 0 */
export interface PocketCheckInResult {
  addExp: number
  addMoney: number
  addSupport: number
  days: number
}

/** 社交资料：字段名各接口不统一，逐个兜底；缺失返回空串 */
function pickSocialStats(user: Record<string, unknown>): { fans: string, likes: string, signature: string } {
  const num = (...keys: string[]): string => {
    for (const key of keys) {
      const value = user[key]
      if (typeof value === 'number' && Number.isFinite(value))
        return String(value)
      if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value)))
        return value.trim()
    }
    return ''
  }
  const text = (...keys: string[]): string => {
    for (const key of keys) {
      const value = user[key]
      if (typeof value === 'string' && value.trim())
        return value.trim()
    }
    return ''
  }
  return {
    fans: num('fansNum', 'fansTimes', 'fans', 'follower'),
    likes: num('likeCount', 'bePraisedTimes', 'praisedTimes', 'likesNum'),
    signature: text('signature', 'autograph', 'introduce', 'description'),
  }
}

/** 钱包余额（元）：字段缺失按 0 计；moneyTotal 缺失时用付费 + 免费兜底 */
function pickMoney(content: Record<string, unknown> | undefined | null): { moneyPay: number, moneyFree: number, moneyTotal: number } {
  const c = (content || {}) as Record<string, unknown>
  const num = (key: string): number => {
    const value = c[key]
    const parsed = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  }
  const moneyPay = num('moneyPay')
  const moneyFree = num('moneyFree')
  return { moneyPay, moneyFree, moneyTotal: num('moneyTotal') || moneyPay + moneyFree }
}

/** 读取非负数字段；可能是 number 或数字字符串 */
function pickNonNegativeNumber(content: Record<string, unknown>, key: string): number {
  const value = content[key]
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * 验证登录是否有效：先真实请求 user/info/reload（token 校验 + 资料 + 社交数据），
 * 再取 user/money（失败只影响余额展示）。
 */
export async function verifyLogin(): Promise<PocketVerifyResult> {
  const empty: PocketVerifyResult = {
    valid: false,
    nickname: '',
    userId: '',
    level: '',
    moneyOk: false,
    moneyPay: 0,
    moneyFree: 0,
    moneyTotal: 0,
    support: '',
    fans: '',
    likes: '',
    signature: '',
    verified: false,
    speak: speakPermission(undefined, false),
    message: '',
  }
  const token = getToken()
  if (!token)
    return { ...empty, message: '未登录口袋48账号' }
  const generation = credentials.sessionGeneration()
  let envelope: Awaited<ReturnType<typeof postPocket<Record<string, unknown>>>>
  try {
    envelope = await postPocket<Record<string, unknown>>(TOKEN_CHECK_URL, { from: 'appstart' }, token, undefined, revivePocketId)
  }
  catch (error) {
    // 与钱包段保持同一表现：切换期间在途校验被判会话已变，返回无效结果而不是把异常抛给渲染层
    if (error instanceof Error && error.message.includes('登录状态已变更'))
      return { ...empty, message: '登录状态已变更，请重试' }
    throw error
  }
  if (credentials.sessionGeneration() !== generation || getToken() !== token)
    return { ...empty, message: '登录状态已变更，请重试' }
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status)) {
    expireStoredAuth()
    return { ...empty, message: '登录已过期，请重新登录' }
  }
  if (!envelope.success)
    return { ...empty, message: envelope.message || 'token 校验失败' }
  const info = pickUserInfo(envelope.content)
  const user = userRecord(envelope.content)
  const verified = readVerification(user.verification) === true
  // 发言闸门结论：commentStatus 决定能不能发言，verification 只用来区分 44 分支的文案
  const speak = speakPermission(optionalCommentStatus(user.commentStatus), verified)
  // 诊断：服务端下发了哪些字段（排查「未实名却显示正常」看这行）
  debug('[pocket-auth] 验证回包字段：', JSON.stringify({
    commentStatus: speak.commentStatus,
    verified,
    allowed: speak.allowed,
    reason: speak.reason,
    rawCommentStatus: user.commentStatus,
    rawVerification: user.verification,
    userKeys: Object.keys(user).join(','),
  }))
  const social = pickSocialStats(user)
  const support = pickNonNegativeNumber(user, 'support')
  refreshStoredProfile(info, generation)
  let moneyOk = false
  let money: ReturnType<typeof pickMoney> = { moneyPay: 0, moneyFree: 0, moneyTotal: 0 }
  try {
    const moneyEnvelope = await postPocket<Record<string, unknown>>(USER_MONEY_URL, { token }, token)
    if (moneyEnvelope.success) {
      money = pickMoney(moneyEnvelope.content)
      moneyOk = true
    }
  }
  catch {
    // 钱包失败只影响余额展示与 moneyOk，不动登录态
  }
  // 钱包请求期间若已切换账号，不能再把旧账号的验证结果返回给新会话
  if (credentials.sessionGeneration() !== generation || getToken() !== token)
    return { ...empty, message: '登录状态已变更，请重试' }
  return {
    valid: true,
    nickname: info.nickname,
    userId: info.userId,
    level: String(user.level ?? ''),
    moneyOk,
    ...money,
    support: String(support),
    fans: social.fans,
    likes: social.likes,
    signature: social.signature,
    verified,
    speak,
    message: '登录有效',
  }
}

/** 每日签到：奖励字段与「今日已签」的判定都在服务端 */
export async function checkIn(): Promise<PocketCheckInResult> {
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const envelope = await postPocket<Record<string, unknown>>(CHECKIN_URL, {}, token)
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (!isEnvelopeOk(envelope))
    throw new Error(envelope.message || '签到失败')
  const content = (envelope.content || {}) as Record<string, unknown>
  return {
    addExp: pickNonNegativeNumber(content, 'addExp'),
    addMoney: pickNonNegativeNumber(content, 'addMoney'),
    addSupport: pickNonNegativeNumber(content, 'addSupport'),
    days: pickNonNegativeNumber(content, 'days'),
  }
}

/** 验证通过后回写服务端最新资料（token 不动；无变化不写盘）；账号已切换则丢弃回写 */
function refreshStoredProfile(info: PocketUserInfo, generation: number): void {
  if (credentials.sessionGeneration() !== generation)
    return
  credentials.update({ nickname: info.nickname, avatar: info.avatar, userId: info.userId })
}
