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

// 在 JSON 解析时保留原始金额，避免 49.999999999999999 静默变成 50。
function reviveAmount(key: string, value: unknown, context?: { source?: string }) {
  return typeof value === 'number' && ['moneyPay', 'moneyFree', 'moneyTotal'].includes(key)
    ? context?.source ?? value
    : value
}

export function walletAmount(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string')
    return undefined
  const raw = String(value).trim()
  if (!/^\d+(?:\.\d+)?$/.test(raw))
    return undefined
  const [units, fraction = ''] = raw.split('.')
  const digits = fraction.replace(/0+$/, '')
  const n = Number(raw)
  // 转换后必须能精确还原原始十进制；不允许用舍入后的数字作余额判断。
  const decimal = units.replace(/^0+(?=\d)/, '') + (digits ? `.${digits}` : '')
  if (n > Number.MAX_SAFE_INTEGER || String(n) !== decimal)
    return undefined
  return n
}

function sumAmounts(a: number, b: number): number | undefined {
  const places = (n: number) => String(n).split('.')[1]?.length ?? 0
  const precision = Math.max(places(a), places(b))
  const scaled = (n: number) => {
    const [units, fraction = ''] = String(n).split('.')
    return BigInt(units + fraction.padEnd(precision, '0'))
  }
  const sum = String(scaled(a) + scaled(b)).padStart(precision + 1, '0')
  return walletAmount(precision ? `${sum.slice(0, -precision)}.${sum.slice(-precision)}` : sum)
}

/** 翻牌和直播礼物共用鸡腿钱包。实际扣费由各自的业务接口完成。 */
export async function getMoneyTotal(token: string, options: { allowPartial?: boolean } = {}): Promise<number> {
  const result = await postPocket<Record<string, unknown>>(USER_MONEY_URL, { token }, token, undefined, reviveAmount)
  if (getToken() !== token)
    throw new Error('登录状态已变更，请重试')
  if (result.status !== undefined && TOKEN_INVALID_STATUSES.has(result.status))
    throwAuthExpired()
  const data = result.content
  if (!isEnvelopeOk(result) || (result.success !== undefined && result.success !== true) || !data || typeof data !== 'object' || Array.isArray(data))
    throw new Error(result.message || '暂时无法确认鸡腿余额')
  const total = walletAmount(data.moneyTotal)
  const pay = walletAmount(data.moneyPay)
  const free = walletAmount(data.moneyFree)
  // 翻牌沿用原有的宽松估算。送礼时 0 是有效余额，缺少总额则必须拿全两项。
  if (options.allowPartial && !total)
    return sumAmounts(pay ?? 0, free ?? 0) ?? 0
  if (total !== undefined)
    return total
  const sum = pay !== undefined && free !== undefined ? sumAmounts(pay, free) : undefined
  if (data.moneyTotal != null || sum === undefined)
    throw new Error('暂时无法确认鸡腿余额')
  return sum
}
