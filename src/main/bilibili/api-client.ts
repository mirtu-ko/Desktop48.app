/**
 * B 站主进程 API 请求底座：统一执行域名白名单校验、UA/Referer/Cookie 请求头注入、
 * 超时控制、HTTP 412 风控识别与 JSON 解析，各业务模块按需将 BilibiliApiHttpError 映射为自身领域错误。
 */
import { isAllowedBilibiliApiUrl } from '../net/allowed-hosts'
import { BILIBILI_REFERER, BILIBILI_USER_AGENT } from './browser-headers'

export const BILIBILI_API_TIMEOUT_MS = 10_000

export type BilibiliApiHttpErrorKind
  = | 'disallowed'
    | 'risk'
    | 'http'
    | 'network'
    | 'invalid_json'

export class BilibiliApiHttpError extends Error {
  constructor(
    readonly kind: BilibiliApiHttpErrorKind,
    message: string,
    readonly status?: number,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'BilibiliApiHttpError'
  }
}

export function isBilibiliRiskCode(code: unknown): boolean {
  return code === -352 || code === -412
}

export interface FetchBilibiliApiOptions {
  cookie?: string
  referer?: string
  accept?: string
  timeoutMs?: number
}

export async function fetchBilibiliApiJson<T = any>(
  url: string,
  options: FetchBilibiliApiOptions = {},
): Promise<T> {
  if (!isAllowedBilibiliApiUrl(url))
    throw new BilibiliApiHttpError('disallowed', `B 站接口不在允许范围内: ${url}`)

  const headers: Record<string, string> = {
    'User-Agent': BILIBILI_USER_AGENT,
    'Referer': options.referer ?? BILIBILI_REFERER,
  }
  if (options.accept)
    headers.Accept = options.accept
  if (options.cookie)
    headers.Cookie = options.cookie

  let response: Response
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? BILIBILI_API_TIMEOUT_MS),
    })
  }
  catch (err) {
    throw new BilibiliApiHttpError('network', 'B 站接口请求失败', undefined, err)
  }

  if (response.status === 412)
    throw new BilibiliApiHttpError('risk', 'B 站接口触发风控', 412)
  if (!response.ok)
    throw new BilibiliApiHttpError('http', `B 站接口 HTTP ${response.status}: ${url}`, response.status)

  try {
    return await response.json() as T
  }
  catch (err) {
    throw new BilibiliApiHttpError('invalid_json', 'B 站接口返回内容异常', response.status, err)
  }
}
