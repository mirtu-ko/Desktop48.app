/**
 * 弹幕鉴权用的设备标识：留空会被降级到稀疏通道（与 blivechat 对比，空值时弹幕少一半以上），
 * 故必须有值：优先指纹接口签发的 b_3，取不到再回落。
 */
import { randomUUID } from 'node:crypto'
import { isAllowedBilibiliApiUrl } from '../net/allowed-hosts'
import { bilibiliFetch } from './api-client'
import { BILIBILI_REFERER, BILIBILI_USER_AGENT } from './browser-headers'

/** 指纹接口（api.bilibili.com 已在白名单内）：data.b_3 / b_4 即 buvid3 / buvid4 */
export const BUVID_SPI_URL = 'https://api.bilibili.com/x/frontend/finger/spi'
const BUVID_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const BUVID_TIMEOUT_MS = 5_000

let cachedBuvid: { value: string, expiresAt: number } | null = null
let inflightBuvid: Promise<string> | null = null

export function pickBuvid(payload: unknown): string | null {
  const buvid = (payload as { data?: { b_3?: unknown } } | null | undefined)?.data?.b_3
  return typeof buvid === 'string' && buvid ? buvid : null
}

/** 本地随机值：格式对齐 buvid3，仅作兜底 */
export function createFallbackBuvid(): string {
  return randomUUID().toUpperCase()
}

export function clearBilibiliBuvidCache(): void {
  cachedBuvid = null
  inflightBuvid = null
}

function hasBuvid3(cookie: string): boolean {
  return /(?:^|;\s*)buvid3=[^;]+/i.test(cookie)
}

/** 从归一化 Cookie 串里读取指定键的值；找不到返回空串 */
export function readCookieValue(cookie: string, name: string): string {
  for (const part of cookie.split(';')) {
    const piece = part.trim()
    const index = piece.indexOf('=')
    if (index > 0 && piece.slice(0, index).trim() === name)
      return piece.slice(index + 1).trim()
  }
  return ''
}

/** 已带 buvid3 时沿用；否则向指纹接口取一次（失败回退本地随机），全局缓存 6 小时 */
export async function getBilibiliBuvid(): Promise<string> {
  if (cachedBuvid && cachedBuvid.expiresAt > Date.now())
    return cachedBuvid.value
  if (inflightBuvid)
    return inflightBuvid

  const task = (async () => {
    let value: string | null = null
    if (isAllowedBilibiliApiUrl(BUVID_SPI_URL)) {
      try {
        const response = await bilibiliFetch(BUVID_SPI_URL, {
          headers: {
            'User-Agent': BILIBILI_USER_AGENT,
            'Referer': BILIBILI_REFERER,
            'Accept': 'application/json, text/plain, */*',
          },
          signal: AbortSignal.timeout(BUVID_TIMEOUT_MS),
        })
        if (response.ok)
          value = pickBuvid(await response.json())
      }
      catch {}
    }
    return value || createFallbackBuvid()
  })().then((value) => {
    cachedBuvid = { value, expiresAt: Date.now() + BUVID_CACHE_TTL_MS }
    return value
  }).finally(() => {
    if (inflightBuvid === task)
      inflightBuvid = null
  })
  inflightBuvid = task
  return task
}

/** 把 buvid3 拼进 Cookie 请求头；已有则不重复追加 */
export function appendBuvidToCookie(cookie: string, buvid: string): string {
  const trimmed = cookie.trim().replace(/;+$/, '')
  if (!buvid || hasBuvid3(trimmed))
    return trimmed
  return trimmed ? `${trimmed}; buvid3=${buvid}` : `buvid3=${buvid}`
}

/** API 请求头用：缺 buvid3 时补齐（buvid 已在 Cookie 里则不会触发网络请求） */
export async function ensureBuvidCookie(cookie: string): Promise<string> {
  const trimmed = cookie.trim().replace(/;+$/, '')
  if (hasBuvid3(trimmed))
    return trimmed
  return appendBuvidToCookie(trimmed, await getBilibiliBuvid())
}
