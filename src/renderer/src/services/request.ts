import { SITE_USER_AGENT } from '@common/android-device'
import { debugLog } from '@renderer/utils/debug'
import { acquireCircuit, reportCircuitFailure, reportCircuitSuccess } from './net-circuit'

/**
 * 站点请求的 UA 统一取自 `common/android-device.ts`。
 *
 * 与口袋客户端伪装身份是两回事，不要合并：`main/pocket48/client-profile.ts` 那套模拟 App 客户端，
 * 这里打的是静态资源 / 媒体 CDN / cgt48 曲库等网页域。
 *
 * ⚠️ **打口袋业务接口（pocketapi.48.cn、h5.48.cn）的请求不以此 UA 发出**：
 * 主进程 netRequest 转发前会把 UA / appInfo / pa 整组换成 App 身份（清单见
 * `main/net/net-request-headers.ts`）——站点身份在业务接口上直接 403。固定为常量、不再可配置。
 */

/** 网络请求参数：从 preload 契约签名反推，避免渲染层反向依赖 preload 目录 */
type NetRequestPayload = Parameters<typeof window.mainAPI.netRequest>[0]

/**
 * 非 2xx 响应：状态码要一路带到调用方的重试判断——429 是「该停」而不是「该重试」，
 * 当成网络故障会在限流窗口里再连打 3 次。主进程已按 Retry-After 让整域冷却（main/net/net-rate-limit.ts）。
 */
export class HttpError extends Error {
  readonly status: number

  constructor(status: number, url: string) {
    super(`请求失败 HTTP ${status}: ${url}`)
    this.name = 'HttpError'
    this.status = status
  }
}

/** 计入熔断失败的 HTTP 状态：网络层错误之外，408/429/5xx 说明域名当前不可用或已限流 */
function isCircuitFailureStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/**
 * dev-only 网络追踪：每个跨进程请求的 url / 状态码 / 耗时 / 失败原因；
 * 排查「接口挂了还是解析挂了」先看这里。
 *
 * 域名级熔断在此统一收口：冷却期内直接抛 CircuitOpenError，不发 IPC；任何一次请求落地
 * 都上报成功/失败，由 net-circuit 维护域名状态。
 */
async function tracedNetRequest(payload: NetRequestPayload): Promise<string> {
  const startedAt = performance.now()
  const elapsed = () => `${(performance.now() - startedAt).toFixed(0)}ms`
  try {
    acquireCircuit(payload.url)
  }
  catch (e: any) {
    debugLog('net', payload.method, payload.url, `熔断跳过(${elapsed()}):`, e?.host || e?.message || e)
    throw e
  }
  let response: Awaited<ReturnType<typeof window.mainAPI.netRequest>>
  try {
    response = await window.mainAPI.netRequest(payload)
  }
  catch (e: any) {
    reportCircuitFailure(payload.url)
    debugLog('net', payload.method, payload.url, payload.body, `失败(${elapsed()}):`, e?.message || e)
    throw e
  }
  if (isCircuitFailureStatus(response.status))
    reportCircuitFailure(payload.url)
  else
    reportCircuitSuccess(payload.url)
  if (response.status < 200 || response.status >= 300) {
    debugLog('net', payload.method, payload.url, payload.body, `HTTP ${response.status}`, elapsed())
    throw new HttpError(response.status, payload.url)
  }
  debugLog('net', payload.method, payload.url, payload.body, response.status, elapsed())
  return response.body
}

/**
 * 发送 POST 请求。
 *
 * 所有网络请求绕道主进程（★ 跨进程：preload → main/ipc/register-system-ipc.ts 的 'netRequest'）：
 * 渲染层受同源策略限制，且主进程侧有域名白名单（main/net/allowed-hosts.ts）。
 * 主进程以 utf-8 字符串回包（可能不是合法 JSON，由 apis.request 统一解析），故返回 Promise<string>。
 */
function post(url: string, body: object, headers: Record<string, string> = {}): Promise<string> {
  headers['User-Agent'] = SITE_USER_AGENT
  headers['Content-Type'] = 'application/json'
  return tracedNetRequest({
    url,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

/** 发送 GET 请求，同样绕道主进程（说明见 post） */
function get(url: string, headers: Record<string, string> = {}): Promise<string> {
  headers['User-Agent'] = SITE_USER_AGENT
  return tracedNetRequest({
    url,
    method: 'GET',
    headers,
  })
}

/** 渲染层网络入口（无状态），模块级函数避免方法解构后丢失上下文 */
const Request = {
  post,
  get,
}

export default Request
