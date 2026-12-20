/**
 * 送礼前的「理性消费」门槛，行为对齐口袋48 7.1.44 APK
 * `d7.j.requestTodayConsumeLimitPermission` + 直播 / 房间两处送礼入口：
 *
 * 1. 消费总开关关闭，或场景 `scenesConfig.sendGift` 未开启 → 不提醒；
 * 2. 今天已勾选过「今日不再提醒」→ 不提醒；
 * 3. 请求今日额度：`todayRemainder > 0` → 不提醒；否则要求用户确认提醒文案，
 *    取消则本次不送；确认后（可选今日免提醒）才继续赠送。
 * 4. 配置或今日额度请求普通失败时按 APK 兜底：配置失败沿用默认开启并继续查今日额度，
 *    今日额度失败放行（不因辅助接口故障阻断送礼）；登录态变化 / 过期仍正常上抛。
 */
import type { PocketEnvelope } from './pocket-auth-core'
import { pocketAccountKey } from '@common/pocket-accounts'
import { CONSUMPTION_CONFIG_URL, CONSUMPTION_TODAY_URL } from '@common/pocket-api-urls'
import { warn } from '../logger'
import { giftConsumeStore } from './gift-consume-store'
import { getAuthState, getToken, isEnvelopeOk, postPocket, throwAuthExpired, TOKEN_INVALID_STATUSES } from './pocket-auth-core'

export const GIFT_CONSUME_REMINDER = '理性消费助手提醒：今日鸡腿消耗已达阈值'

interface ConsumeConfig {
  enabled: boolean
  sendGift: boolean
}

/** APK 配置请求失败时的本地默认值：总开关与送礼场景均开启 */
const DEFAULT_CONFIG: ConsumeConfig = { enabled: true, sendGift: true }

/** 本地日期 yyyy-MM-dd：每日免提醒按设备本地自然日失效（对齐 APK DailyStatsManager） */
export function consumeDayKey(timestamp: number = Date.now()): string {
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function requireAccount(account: string): { token: string, owner: string } {
  const token = getToken()
  if (!token)
    throw new Error('登录状态已变化，请重新打开礼物面板')
  const state = getAuthState()
  if (account !== pocketAccountKey(state))
    throw new Error('账号已变化，请重新打开礼物面板')
  const owner = state.userId || state.accountId
  if (!owner)
    throw new Error('无法识别当前账号，请重新登录口袋48账号')
  return { token, owner }
}

function requireUnchanged(token: string): void {
  if (getToken() !== token)
    throw new Error('登录状态已变化，请重试')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function configFrom(data: unknown): ConsumeConfig {
  if (!isRecord(data))
    return DEFAULT_CONFIG
  const scenes = data.scenesConfig
  return {
    enabled: data.consumptionGlobalEnabled === true,
    sendGift: isRecord(scenes) && scenes.sendGift === true,
  }
}

function remainderFrom(data: unknown): number | undefined {
  if (!isRecord(data))
    return undefined
  const raw = data.todayRemainder
  if (raw === undefined || raw === null)
    return 0
  const n = typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : raw
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

function checkEnvelope<T>(result: PocketEnvelope<T>, token: string): T | undefined {
  requireUnchanged(token)
  if (result.status !== undefined && TOKEN_INVALID_STATUSES.has(result.status))
    throwAuthExpired()
  if (!isEnvelopeOk(result))
    return undefined
  return result.content
}

async function loadConfig(token: string): Promise<ConsumeConfig> {
  let result: PocketEnvelope<unknown>
  try {
    result = await postPocket<unknown>(CONSUMPTION_CONFIG_URL, {}, token)
  }
  catch {
    requireUnchanged(token)
    return DEFAULT_CONFIG
  }
  const data = checkEnvelope(result, token)
  return data === undefined ? DEFAULT_CONFIG : configFrom(data)
}

/** 今日额度请求失败返回 undefined（调用方放行）；请求成功但字段异常则按 0 处理（触发提醒，对齐 APK 默认值） */
async function loadTodayRemainder(token: string): Promise<number | undefined> {
  let result: PocketEnvelope<unknown>
  try {
    result = await postPocket<unknown>(CONSUMPTION_TODAY_URL, {}, token)
  }
  catch {
    requireUnchanged(token)
    return undefined
  }
  const data = checkEnvelope(result, token)
  return data === undefined ? undefined : remainderFrom(data)
}

/**
 * 送礼前查询是否需要弹出理性消费提醒。
 * 返回提醒文案表示需要用户确认；返回 null 表示可以直接赠送。
 */
export async function getGiftConsumeReminder(account: string): Promise<string | null> {
  const { token, owner } = requireAccount(account)
  const config = await loadConfig(token)
  requireUnchanged(token)
  if (!config.enabled || !config.sendGift)
    return null
  if (giftConsumeStore().isSuppressedToday(owner, consumeDayKey()))
    return null
  const remainder = await loadTodayRemainder(token)
  requireUnchanged(token)
  if (remainder === undefined || remainder > 0)
    return null
  return GIFT_CONSUME_REMINDER
}

/** 用户确认提醒并勾选「今日不再提醒」时记录；写盘失败只记日志，不阻断本次赠送 */
export function rememberGiftConsumeReminder(account: string): void {
  const { owner } = requireAccount(account)
  try {
    giftConsumeStore().suppressToday(owner, consumeDayKey())
  }
  catch (error) {
    warn('[gift-consume] 保存今日免提醒失败:', error)
  }
}
