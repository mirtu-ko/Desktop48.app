/**
 * B 站主进程 API 请求底座：统一执行域名白名单校验、UA/Referer/Cookie 请求头注入、
 * 超时控制、HTTP 412 风控识别与 JSON 解析，各业务模块按需将 BilibiliApiHttpError 映射为自身领域错误。
 *
 * 在 Electron 主进程就绪后优先走 `net.fetch`（Chromium 网络栈），自动遵循系统代理与系统钥匙串
 * CA 证书（兼容开启了 MITM / 系统代理的环境）；纯 Node 测试环境或启动早期回退到 `globalThis.fetch`。
 */
import { isAllowedBilibiliApiUrl } from '../net/allowed-hosts'
import { BILIBILI_REFERER, BILIBILI_USER_AGENT } from './browser-headers'

export const BILIBILI_API_TIMEOUT_MS = 10_000

interface ElectronNetModule {
  app?: { isReady?: () => boolean }
  net?: { fetch?: typeof fetch }
}

let electronNetPromise: Promise<ElectronNetModule | null> | null = null

async function getElectronNetModule(): Promise<ElectronNetModule | null> {
  if (!process.versions.electron)
    return null
  if (!electronNetPromise) {
    electronNetPromise = import('electron')
      .then(mod => mod as unknown as ElectronNetModule)
      .catch(() => null)
  }
  return electronNetPromise
}

/** B 站链路专用 fetch：优先 Electron `net.fetch`（隔离默认 Session Cookie，并放宽 referrerPolicy 避免带路径的跨域 Referer 触发 ERR_BLOCKED_BY_CLIENT） */
export async function bilibiliFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const electron = await getElectronNetModule()
  if (electron?.app?.isReady?.() && typeof electron.net?.fetch === 'function') {
    return electron.net.fetch(url, {
      ...init,
      credentials: init.credentials ?? 'omit',
      referrerPolicy: init.referrerPolicy ?? 'unsafe-url',
    })
  }
  return fetch(url, init)
}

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
    response = await bilibiliFetch(url, {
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
