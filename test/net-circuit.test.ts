import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acquireCircuit,
  CIRCUIT_BASE_COOLDOWN_MS,
  CIRCUIT_FAILURE_THRESHOLD,
  CircuitOpenError,
  reportCircuitFailure,
  reportCircuitSuccess,
  resetCircuitBreaker,
} from '../src/renderer/src/services/net-circuit'
import Request from '../src/renderer/src/services/request'

const URL_A = 'https://a.example/api/test'
const URL_B = 'https://b.example/api/test'

function failTimes(url: string, times: number) {
  for (let i = 0; i < times; i++)
    reportCircuitFailure(url)
}

beforeEach(() => {
  resetCircuitBreaker()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
})

afterEach(() => {
  resetCircuitBreaker()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('域名级熔断状态机', () => {
  it('连续失败达到阈值后才打开，打开期间直接抛 CircuitOpenError', () => {
    failTimes(URL_A, CIRCUIT_FAILURE_THRESHOLD - 1)
    expect(() => acquireCircuit(URL_A)).not.toThrow()

    reportCircuitFailure(URL_A)
    expect(() => acquireCircuit(URL_A)).toThrow(CircuitOpenError)
  })

  it('失败计数按域名隔离，不同域名互不影响', () => {
    failTimes(URL_A, CIRCUIT_FAILURE_THRESHOLD)
    expect(() => acquireCircuit(URL_A)).toThrow(CircuitOpenError)
    expect(() => acquireCircuit(URL_B)).not.toThrow()
  })

  it('成功请求会清零连续失败计数', () => {
    failTimes(URL_A, CIRCUIT_FAILURE_THRESHOLD - 1)
    reportCircuitSuccess(URL_A)
    failTimes(URL_A, CIRCUIT_FAILURE_THRESHOLD - 1)
    expect(() => acquireCircuit(URL_A)).not.toThrow()
  })

  it('冷却到期后只放一个半开探针，探针成功即恢复', () => {
    failTimes(URL_A, CIRCUIT_FAILURE_THRESHOLD)
    vi.advanceTimersByTime(CIRCUIT_BASE_COOLDOWN_MS)

    expect(() => acquireCircuit(URL_A)).not.toThrow()
    // 探针在途，并发请求继续短路
    expect(() => acquireCircuit(URL_A)).toThrow(CircuitOpenError)

    reportCircuitSuccess(URL_A)
    expect(() => acquireCircuit(URL_A)).not.toThrow()
  })

  it('半开探针失败后重新打开，冷却时间翻倍并有上限', () => {
    failTimes(URL_A, CIRCUIT_FAILURE_THRESHOLD)
    vi.advanceTimersByTime(CIRCUIT_BASE_COOLDOWN_MS)
    acquireCircuit(URL_A)
    reportCircuitFailure(URL_A)

    vi.advanceTimersByTime(CIRCUIT_BASE_COOLDOWN_MS)
    expect(() => acquireCircuit(URL_A)).toThrow(CircuitOpenError)

    vi.advanceTimersByTime(CIRCUIT_BASE_COOLDOWN_MS)
    expect(() => acquireCircuit(URL_A)).not.toThrow()
  })

  it('熔断打开前发出的并发旧请求失败不会重复延长冷却', () => {
    failTimes(URL_A, CIRCUIT_FAILURE_THRESHOLD)
    const firstOpenUntil = (() => {
      try {
        acquireCircuit(URL_A)
      }
      catch (e) {
        return Date.now() + (e as CircuitOpenError).retryAfterMs
      }
      return 0
    })()

    reportCircuitFailure(URL_A)

    try {
      acquireCircuit(URL_A)
    }
    catch (e) {
      expect(Date.now() + (e as CircuitOpenError).retryAfterMs).toBe(firstOpenUntil)
    }
  })
})

describe('request 层的熔断接线', () => {
  function stubNet(status = 200) {
    const netRequest = vi.fn(async () => ({ status, body: 'ok', headers: {} }))
    vi.stubGlobal('window', { mainAPI: { netRequest } })
    return netRequest
  }

  it('网络连续失败达到阈值后，后续请求不再发往主进程', async () => {
    const netRequest = vi.fn(async () => {
      throw new Error('offline')
    })
    vi.stubGlobal('window', { mainAPI: { netRequest } })

    for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD; i++)
      await expect(Request.get(URL_A)).rejects.toThrow('offline')
    await expect(Request.get(URL_A)).rejects.toBeInstanceOf(CircuitOpenError)
    expect(netRequest).toHaveBeenCalledTimes(CIRCUIT_FAILURE_THRESHOLD)
  })

  it('5xx/429 计入失败，4xx 视为域名可达并重置计数', async () => {
    stubNet(502)
    for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD - 1; i++)
      await expect(Request.get(URL_A)).rejects.toThrow('HTTP 502')
    expect(() => acquireCircuit(URL_A)).not.toThrow()

    // 400 表示域名本身可达：重置连续失败计数
    stubNet(400)
    await expect(Request.get(URL_A)).rejects.toThrow('HTTP 400')
    expect(() => acquireCircuit(URL_A)).not.toThrow()

    // 429 计入失败：连续达到阈值后打开
    stubNet(429)
    for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD; i++)
      await expect(Request.get(URL_A)).rejects.toThrow('HTTP 429')
    const netRequest = stubNet(200)
    await expect(Request.get(URL_A)).rejects.toBeInstanceOf(CircuitOpenError)
    expect(netRequest).not.toHaveBeenCalled()
  })
})
