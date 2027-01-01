/**
 * 渲染层域名级熔断器。
 *
 * 目标：某个第三方域整体不可用时，避免用户每次进入页面都重复打已经挂掉的接口。
 * - 同一域名连续失败（网络异常 / 408 / 429 / 5xx）达到阈值后打开，冷却期内直接失败，让调用方走缓存；
 * - 冷却到期只放一个半开探针，成功即关闭恢复；探针失败则重新打开并把冷却时间翻倍（有上限）；
 * - 4xx（除 408/429）说明域名可达，按成功处理重置失败计数。
 */

// 需大于 apis.ts 的 DEFAULT_RETRIES + 1（4），避免单次带重试请求遇到短暂抖动就触发整域熔断
export const CIRCUIT_FAILURE_THRESHOLD = 5
export const CIRCUIT_BASE_COOLDOWN_MS = 30_000
export const CIRCUIT_MAX_COOLDOWN_MS = 5 * 60_000
/** 半开探针在途时，其余并发请求提示的剩余时长 */
const PROBE_BUSY_RETRY_MS = 1_000

export class CircuitOpenError extends Error {
  readonly host: string
  readonly retryAfterMs: number

  constructor(host: string, retryAfterMs: number) {
    super('服务暂时不可用，请稍后再试')
    this.name = 'CircuitOpenError'
    this.host = host
    this.retryAfterMs = retryAfterMs
  }
}

interface CircuitState {
  /** closed 状态下的连续失败次数 */
  failures: number
  /** 打开截止时间：> 0 表示熔断已打开，到期后下一次请求成为半开探针 */
  openUntil: number
  cooldownMs: number
  probeInFlight: boolean
}

const circuits = new Map<string, CircuitState>()

function hostOf(url: string): string {
  try {
    return new URL(url).host
  }
  catch {
    return url
  }
}

function stateOf(host: string): CircuitState {
  let state = circuits.get(host)
  if (!state) {
    state = { failures: 0, openUntil: 0, cooldownMs: CIRCUIT_BASE_COOLDOWN_MS, probeInFlight: false }
    circuits.set(host, state)
  }
  return state
}

/** 请求发出前调用：熔断打开时直接抛 CircuitOpenError，不占用主进程网络槽位 */
export function acquireCircuit(url: string): void {
  const host = hostOf(url)
  const state = circuits.get(host)
  if (!state || state.openUntil === 0)
    return
  const now = Date.now()
  if (now < state.openUntil)
    throw new CircuitOpenError(host, state.openUntil - now)
  // 冷却到期进入半开：只放一个探针，避免恢复瞬间并发请求再次冲击刚恢复的域名
  if (state.probeInFlight)
    throw new CircuitOpenError(host, PROBE_BUSY_RETRY_MS)
  state.probeInFlight = true
}

export function reportCircuitSuccess(url: string): void {
  const state = circuits.get(hostOf(url))
  if (!state)
    return
  state.failures = 0
  state.openUntil = 0
  state.cooldownMs = CIRCUIT_BASE_COOLDOWN_MS
  state.probeInFlight = false
}

export function reportCircuitFailure(url: string): void {
  const state = stateOf(hostOf(url))
  if (state.openUntil > 0) {
    // 熔断打开前发出的并发旧请求失败：不重复累计，也不延长当前冷却
    if (!state.probeInFlight)
      return
    state.probeInFlight = false
    state.cooldownMs = Math.min(state.cooldownMs * 2, CIRCUIT_MAX_COOLDOWN_MS)
    state.openUntil = Date.now() + state.cooldownMs
    return
  }
  state.failures += 1
  if (state.failures >= CIRCUIT_FAILURE_THRESHOLD) {
    state.failures = 0
    state.cooldownMs = CIRCUIT_BASE_COOLDOWN_MS
    state.openUntil = Date.now() + state.cooldownMs
  }
}

/** 测试用：清空全部域名的熔断状态 */
export function resetCircuitBreaker(): void {
  circuits.clear()
}
