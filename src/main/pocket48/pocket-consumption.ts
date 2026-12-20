import { USER_MONEY_URL } from '@common/pocket-api-urls'
import { getToken, isEnvelopeOk, postPocket, throwAuthExpired, TOKEN_INVALID_STATUSES } from './pocket-auth-core'

export const REALNAME_REQUIRED = '该功能仅对实名用户开放，请在口袋48 App 内完成实名认证'

/** 实名状态独立于禁言状态。资料缺失时，区分「无法确认」和「未实名」。 */
export function readVerification(value: unknown): boolean | undefined {
  if (value === true || value === 1 || value === '1')
    return true
  if (value === false || value === 0 || value === '0')
    return false
  return undefined
}

function amount(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

/** 翻牌和直播礼物共用鸡腿钱包。实际扣费由各自的业务接口完成。 */
export async function getMoneyTotal(token: string, options: { allowPartial?: boolean } = {}): Promise<number> {
  const result = await postPocket<Record<string, unknown>>(USER_MONEY_URL, { token }, token)
  if (getToken() !== token)
    throw new Error('登录状态已变更，请重试')
  if (result.status !== undefined && TOKEN_INVALID_STATUSES.has(result.status))
    throwAuthExpired()
  const data = result.content
  if (!isEnvelopeOk(result) || !data || typeof data !== 'object' || Array.isArray(data))
    throw new Error(result.message || '暂时无法确认鸡腿余额')
  const total = amount(data.moneyTotal)
  const pay = amount(data.moneyPay)
  const free = amount(data.moneyFree)
  // 翻牌沿用原有的宽松估算。送礼时 0 是有效余额，缺少总额则必须拿全两项。
  if (options.allowPartial)
    return total || (pay ?? 0) + (free ?? 0)
  if (total !== undefined)
    return total
  if (pay === undefined || free === undefined || !Number.isSafeInteger(pay + free))
    throw new Error('暂时无法确认鸡腿余额')
  return pay + free
}
