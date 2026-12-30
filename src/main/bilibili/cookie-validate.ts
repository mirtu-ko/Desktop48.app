/**
 * B 站 Cookie 有效性校验：用已保存的 Cookie 请求 nav 接口，isLogin=true 才算有效。
 * 只返回脱敏状态与用户名，不回传 Cookie 本身。
 */
import { debug } from '../logger'
import { BilibiliApiHttpError, fetchBilibiliApiJson, isBilibiliRiskCode } from './api-client'
import { ensureBuvidCookie } from './buvid'
import { getBilibiliCookie } from './cookie-store'

const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const REQUEST_TIMEOUT_MS = 10_000
const AUTHENTICATED_CACHE_TTL_MS = 60_000
const ERROR_CACHE_TTL_MS = 10_000

export interface BilibiliCookieValidation {
  state: 'valid' | 'invalid' | 'missing' | 'error'
  userId?: number
  userName?: string
  message: string
}

const validationCache = new Map<string, { result: BilibiliCookieValidation, expiresAt: number }>()

/** Cookie 保存/清除/登录成功后清空校验缓存 */
export function clearBilibiliCookieValidationCache(): void {
  validationCache.clear()
}

function cacheValidation(cookie: string, result: BilibiliCookieValidation): BilibiliCookieValidation {
  const ttl = result.state === 'error' ? ERROR_CACHE_TTL_MS : AUTHENTICATED_CACHE_TTL_MS
  validationCache.set(cookie, { result, expiresAt: Date.now() + ttl })
  return result
}

export async function validateBilibiliCookie(): Promise<BilibiliCookieValidation> {
  const cookie = await getBilibiliCookie()
  if (!cookie)
    return { state: 'missing', message: '尚未保存 B 站 Cookie' }

  const cached = validationCache.get(cookie)
  if (cached && cached.expiresAt > Date.now())
    return cached.result

  try {
    const cookieHeader = await ensureBuvidCookie(cookie)
    const body = await fetchBilibiliApiJson<{
      code?: number
      message?: string
      data?: { isLogin?: boolean, mid?: number | string, uname?: string }
    }>(NAV_URL, {
      cookie: cookieHeader,
      accept: 'application/json, text/plain, */*',
      timeoutMs: REQUEST_TIMEOUT_MS,
    })
    if (body?.code === 0 && body?.data?.isLogin === true) {
      const userName = typeof body.data.uname === 'string' && body.data.uname ? body.data.uname : undefined
      const rawMid = body.data.mid
      const userId = typeof rawMid === 'number'
        ? rawMid
        : typeof rawMid === 'string' && /^\d+$/.test(rawMid) ? Number(rawMid) : undefined
      return cacheValidation(cookie, {
        state: 'valid',
        ...(userId !== undefined && Number.isFinite(userId) && userId > 0 ? { userId } : {}),
        userName,
        message: 'Cookie 有效',
      })
    }
    if (body?.code === -101 || body?.data?.isLogin === false)
      return cacheValidation(cookie, { state: 'invalid', message: 'Cookie 已失效或登录信息不完整，请重新登录' })
    if (isBilibiliRiskCode(body?.code))
      return cacheValidation(cookie, { state: 'error', message: 'B 站接口触发风控，请稍后重试' })
    // 非 -101 的未知业务码（含风控码）不能断言 Cookie 失效：按临时错误处理，
    // 避免一次风控就隐藏 Bilibili tab 或提示用户重新登录（error 只缓存 10 秒）
    if (body?.code !== 0)
      return cacheValidation(cookie, { state: 'error', message: body?.message ? `Cookie 校验失败（临时错误）：${body.message}` : `Cookie 校验失败（临时错误，code=${String(body?.code)}）` })
    return cacheValidation(cookie, { state: 'invalid', message: 'Cookie 校验失败' })
  }
  catch (err) {
    debug('[bilibili-cookie] 校验接口失败:', err)
    if (err instanceof BilibiliApiHttpError) {
      if (err.kind === 'risk')
        return cacheValidation(cookie, { state: 'error', message: 'B 站接口触发风控，请稍后重试' })
      if (err.kind === 'http')
        return cacheValidation(cookie, { state: 'error', message: `B 站接口异常（HTTP ${err.status}）` })
      if (err.kind === 'invalid_json')
        return cacheValidation(cookie, { state: 'error', message: 'B 站校验接口返回内容异常，请稍后重试' })
      if (err.kind === 'disallowed')
        return cacheValidation(cookie, { state: 'error', message: 'B 站校验接口不在允许范围内' })
    }
    return cacheValidation(cookie, { state: 'error', message: '无法连接 B 站校验接口，请检查网络后重试' })
  }
}
