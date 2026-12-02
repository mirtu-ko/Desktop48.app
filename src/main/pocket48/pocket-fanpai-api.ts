/**
 * 翻牌（问答）接口：价格表读取 + 粉丝提问提交。
 *
 * 端点与字段来自口袋48 7.1.44 反编译（类名被混淆成汉字，这里按角色称呼）：
 * - 翻牌接口包装类的「拉价格表」方法（参数 memberId）→ `idolanswer/v2/custom/index`
 * - 同一个包装类的「提交提问」方法（type / answerType / content / cost / memberId）
 *   → `idolanswer/v1/user/question`
 *
 * 校验顺序复刻 Android 提问页 Fragment 的提交校验回调
 * （见 docs/android-fanpai-submit-rules.md）：
 * 空内容 → 鸡腿为 0 → 低于最低价 → 余额不足。原版用 `cost.containsKey(getType())`
 * 取最低价（键混用，等于半个 bug），这里按意图用 answerType 取，不复刻。
 *
 * 对外入口统一是 `./pocket-auth`（barrel），消费方不要直接引用本文件。
 */
import type { PocketFanpaiCost, PocketFanpaiQuestionInput, PocketFanpaiQuestionResult, PocketSpeakPermission } from '@preload/ipc-contract'
import { FANPAI_COST_URL, FANPAI_QUESTION_URL, TOKEN_CHECK_URL, USER_MONEY_URL } from '@common/pocket-api-urls'
import { toApiId } from '@common/pocket-ids'
import { debug } from '../logger'
import { getToken, isEnvelopeOk, postPocket, throwAuthExpired, TOKEN_INVALID_STATUSES } from './pocket-auth-core'

/** 回答形式：1 文字 / 2 语音 / 3 视频（与 Android answerType 一致） */
const ANSWER_TYPES = new Set([1, 2, 3])
/** 公开范围：1 公开 / 2 私密 / 3 匿名（与 Android type 一致） */
const QUESTION_TYPES = new Set([1, 2, 3])
/** Android 输入框硬上限：提问卡 Adapter（smali :43 `const/16 0xc8`）的 TextWatcher 直接截断 */
const MAX_CONTENT_LENGTH = 200
/** 同成员同内容的防重窗口（Android 用 xh 的单例去重表，桌面端只挡连点） */
const DUPLICATE_WINDOW_MS = 10_000
/** 发言闸门缓存时长：同一次提交流程会问两遍（弹窗前 + 主进程兜底），只该打一次接口 */
const SPEAK_CACHE_MS = 30_000

/**
 * commentStatus 语义（Android 发言闸门与 j0.canComment 的判据）：
 * 99 正常可发言 / 44 未实名或已禁言 / 1 未实名 / 0 未绑手机或未实名 / -1 资料待刷新
 */
const SPEAK_OK = 99
const SPEAK_REALNAME_OR_MUTED = 44
const SPEAK_REALNAME = 1
const SPEAK_NEED_PROFILE = 0

const recentSubmissions = new Map<string, number>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 读取非负整数字段；服务端可能以 number 或数字字符串返回 */
function natural(value: unknown): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : 0
}

/** 读取整数字段；缺失/非整数返回 undefined（与 natural 的「缺失当 0」区分开，风控里 0 有含义） */
function optionalInt(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) ? number : undefined
}

function requireToken(): string {
  const token = getToken()
  if (!token)
    throw new Error('请先登录口袋48账号')
  return token
}

function assertEnvelope(result: { status?: number, success?: boolean, message?: string }, fallback: string): void {
  if (result.status !== undefined && TOKEN_INVALID_STATUSES.has(result.status))
    throwAuthExpired()
  if (!isEnvelopeOk(result))
    throw new Error(result.message || fallback)
}

function assertMemberId(memberId: string): string {
  const id = typeof memberId === 'string' ? memberId.trim() : ''
  if (!/^[1-9]\d*$/.test(id))
    throw new Error('成员无效')
  return id
}

/** 公开范围 → 价格表字段：公开 normalCost / 私密 privateCost / 匿名 anonymityCost */
export function minCostFor(cost: PocketFanpaiCost, type: number): number {
  if (type === 1)
    return cost.normalCost
  if (type === 3)
    return cost.anonymityCost
  return cost.privateCost
}

/**
 * 拉取成员的翻牌价格表。
 * 回包 `content.customs[]`（Android bean 字段名 `customs`，getter 叫 getList），
 * 空数组 = 该成员未开翻牌或全部关闭。
 */
export async function getFanpaiCosts(memberId: string): Promise<PocketFanpaiCost[]> {
  const id = assertMemberId(memberId)
  const token = requireToken()
  const result = await postPocket<Record<string, unknown>>(FANPAI_COST_URL, { memberId: toApiId(id) }, token)
  assertEnvelope(result, '获取翻牌价格失败')
  if (getToken() !== token)
    throw new Error('登录状态已变更，请重试')

  const content = isRecord(result.content) ? result.content : {}
  const rows = Array.isArray(content.customs) ? content.customs : Array.isArray(content.list) ? content.list : []
  const costs: PocketFanpaiCost[] = []
  for (const row of rows) {
    if (!isRecord(row))
      continue
    const answerType = natural(row.answerType)
    if (!ANSWER_TYPES.has(answerType))
      continue
    costs.push({
      answerType,
      baseCost: natural(row.baseCost),
      normalCost: natural(row.normalCost),
      privateCost: natural(row.privateCost),
      anonymityCost: natural(row.anonymityCost),
      status: natural(row.status),
    })
  }
  debug('[pocket-auth] 翻牌价格表：', JSON.stringify({ memberId: id, answerTypes: costs.map(cost => cost.answerType) }))
  return costs
}

/** 钱包余额（鸡腿）：接口失败按 0 处理并跳过余额校验，不因为查不到钱挡住提问 */
async function getMoneyTotal(token: string): Promise<number | undefined> {
  try {
    const result = await postPocket<Record<string, unknown>>(USER_MONEY_URL, { token }, token)
    if (!isEnvelopeOk(result) || !isRecord(result.content))
      return undefined
    const content = result.content
    const pay = natural(content.moneyPay)
    const free = natural(content.moneyFree)
    return natural(content.moneyTotal) || pay + free
  }
  catch {
    // 余额查不到就不校验，钱包接口失败不能挡住提问
    return undefined
  }
}

/**
 * 把服务端的 commentStatus / verification 换算成「能否发言」。
 * 分派表见 docs/android-fanpai-submit-rules.md §4.2。拿不到状态时放行，
 * 由服务端自己兜底——不能因为一次资料接口抖动把正常用户挡在门外。
 */
export function speakPermission(commentStatus: number | undefined, verified: boolean): PocketSpeakPermission {
  if (commentStatus === undefined)
    return { allowed: true, reason: 'unknown', message: '', commentStatus: -1 }
  if (commentStatus === SPEAK_OK)
    return { allowed: true, reason: '', message: '', commentStatus }
  if (commentStatus === SPEAK_REALNAME_OR_MUTED) {
    return verified
      ? { allowed: false, reason: 'muted', message: '您已被禁言，暂时无法提问', commentStatus }
      : { allowed: false, reason: 'realname', message: '该功能仅对实名用户开放，请在口袋48 App 内完成实名认证', commentStatus }
  }
  if (commentStatus === SPEAK_REALNAME)
    return { allowed: false, reason: 'realname', message: '该功能仅对实名用户开放，请在口袋48 App 内完成实名认证', commentStatus }
  if (commentStatus === SPEAK_NEED_PROFILE)
    return { allowed: false, reason: 'profile', message: '请先在口袋48 App 内绑定手机并完成实名认证', commentStatus }
  // -1 及其它未知状态：Android 侧是静默拒绝 + 刷新资料，这里放行交给服务端判定
  return { allowed: true, reason: 'unknown', message: '', commentStatus }
}

/**
 * 发翻牌的完整闸门：**入口先过实名**，提交时再过 commentStatus。
 *
 * Android 的翻牌入口走 ARouter，`/memberflipcard/ask` 挂了三个拦截器（登录 → 青少年 → 实名），
 * 实名那个直接看 `UserInfo.verification`：未实名就弹「该功能仅对实名用户开放 / 请实名认证后使用完整功能」
 * 并中止跳转，压根进不了提问页——这条和 commentStatus 无关。
 * 进了页面之后，提交前还有一道 commentStatus 闸门（SNHInnerPermissionRequestor）。
 */
export function fanpaiPermission(commentStatus: number | undefined, verified: boolean): PocketSpeakPermission {
  if (!verified)
    return { allowed: false, reason: 'realname', message: '该功能仅对实名用户开放，请实名认证后使用完整功能', commentStatus: commentStatus ?? -1 }
  return speakPermission(commentStatus, verified)
}

let speakCache: { token: string, at: number, value: PocketSpeakPermission } | null = null

/** 测试用：清掉发言闸门缓存（同一 token 的结果缓存 30 秒） */
export function clearSpeakCache(): void {
  speakCache = null
}

/**
 * 当前账号的发言闸门结论。数据源是 `user/info/reload` 的 commentStatus / verification，
 * 同一 token 缓存 30 秒：一次提交流程里弹窗前和主进程兜底会各问一次，只该打一次接口。
 */
export async function getSpeakPermission(options: { fresh?: boolean } = {}): Promise<PocketSpeakPermission> {
  const token = requireToken()
  const cached = speakCache
  if (!options.fresh && cached && cached.token === token && Date.now() - cached.at < SPEAK_CACHE_MS)
    return cached.value

  try {
    const result = await postPocket<Record<string, unknown>>(TOKEN_CHECK_URL, { from: 'appstart' }, token)
    if (result.status !== undefined && TOKEN_INVALID_STATUSES.has(result.status))
      throwAuthExpired()
    if (getToken() !== token)
      throw new Error('登录状态已变更，请重试')
    if (!isEnvelopeOk(result))
      return speakPermission(undefined, false)

    const content = isRecord(result.content) ? result.content : {}
    const user = isRecord(content.userInfo) ? content.userInfo : isRecord(content.user) ? content.user : content
    const commentStatus = optionalInt(user.commentStatus)
    const verified = user.verification === true || optionalInt(user.verification) === 1
    const value = fanpaiPermission(commentStatus, verified)
    speakCache = { token, at: Date.now(), value }
    debug('[pocket-auth] 发言闸门：', JSON.stringify({
      commentStatus: value.commentStatus,
      verified,
      allowed: value.allowed,
      reason: value.reason,
      // 诊断用：服务端到底下发了哪些字段，排查「未实名却显示正常」时先看这行
      rawCommentStatus: user.commentStatus,
      rawVerification: user.verification,
      userKeys: Object.keys(user).join(','),
    }))
    return value
  }
  catch (error) {
    if (error instanceof Error && (error.message.includes('登录已过期') || error.message.includes('登录状态已变更')))
      throw error
    // 资料接口抖动（超时 / 5xx）不缓存、不挡人，交给服务端兜底；
    // 注意这里走 speakPermission 而不是 fanpaiPermission：拿不到资料 ≠ 未实名，不能凭失败拦人
    return speakPermission(undefined, false)
  }
}

function acquireDuplicateGuard(token: string, memberId: string, content: string): string {
  const key = `${token}\n${memberId}\n${content}`
  const now = Date.now()
  for (const [entry, at] of recentSubmissions) {
    if (now - at > DUPLICATE_WINDOW_MS)
      recentSubmissions.delete(entry)
  }
  const last = recentSubmissions.get(key)
  if (last !== undefined && now - last <= DUPLICATE_WINDOW_MS)
    throw new Error('请勿重复提交')
  recentSubmissions.set(key, now)
  return key
}

/**
 * 提交翻牌提问。
 * 校验顺序与 Android 一致：空内容 → 鸡腿为 0 → 该形式未开放 → 低于最低价 → 余额不足 → 发言闸门 → 防重。
 * 唯一偏离：Android 把防重放在闸门之前，这里反过来，避免一次风控拦截把 10 秒窗口占住。
 * `costs` 可由调用方传入（页面已拉过价格表），省一次往返。
 */
export async function submitFanpaiQuestion(
  input: PocketFanpaiQuestionInput,
  costs?: PocketFanpaiCost[],
): Promise<PocketFanpaiQuestionResult> {
  const memberId = assertMemberId(input.memberId)
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  const answerType = natural(input.answerType)
  const type = natural(input.type)
  const cost = natural(input.cost)

  if (!content)
    throw new Error('内容不能为空')
  if (content.length > MAX_CONTENT_LENGTH)
    throw new Error('不能超过200字')
  if (!ANSWER_TYPES.has(answerType))
    throw new Error('请选择回答形式')
  if (!QUESTION_TYPES.has(type))
    throw new Error('请选择公开范围')
  if (!cost)
    throw new Error('请输入鸡腿')

  const priceList = costs?.length ? costs : await getFanpaiCosts(memberId)
  const price = priceList.find(item => item.answerType === answerType)
  if (!price)
    throw new Error('该成员暂不支持这种回答形式')

  const minimum = minCostFor(price, type)
  if (minimum > cost)
    throw new Error(`低于设定鸡腿数（最低 ${minimum}）`)

  const token = requireToken()
  const balance = await getMoneyTotal(token)
  if (balance !== undefined && balance < cost)
    throw new Error('鸡腿不足请充值')

  // 共用发言闸门（评论/弹幕/翻牌同一条）：实名、禁言、青少年模式都卡在这里
  const permission = await getSpeakPermission()
  if (!permission.allowed)
    throw new Error(permission.message)

  const guardKey = acquireDuplicateGuard(token, memberId, content)
  let result: Awaited<ReturnType<typeof postPocket<Record<string, unknown>>>>
  try {
    result = await postPocket<Record<string, unknown>>(
      FANPAI_QUESTION_URL,
      { type, answerType, content, cost, memberId: toApiId(memberId) },
      token,
    )
    if (result.status !== undefined && TOKEN_INVALID_STATUSES.has(result.status))
      throwAuthExpired()
    if (getToken() !== token)
      throw new Error('登录状态已变更，请重试')
    assertEnvelope(result, '提问失败')
  }
  catch (error) {
    // 仅在途与成功后防重：请求失败立即释放，避免网络波动或临时报错锁死重试
    recentSubmissions.delete(guardKey)
    throw error
  }

  const totalMoney = isRecord(result.content) ? natural(result.content.totalMoney) : 0
  debug('[pocket-auth] 翻牌提问成功：', JSON.stringify({ memberId, answerType, type, cost, totalMoney }))
  return { totalMoney, cost }
}
