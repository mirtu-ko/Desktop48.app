/**
 * 更新链路错误分类：Node fetch 的网络异常包在 cause 里，重试与中文文案都必须穿透 cause 识别。
 */
import { describe, expect, it } from 'vitest'

const { humanizeError, isRetryableError, withRetry } = await import('../src/main/updater/errors')

function fetchError(cause: unknown): Error {
  const error = new TypeError('fetch failed') as TypeError & { cause?: unknown }
  error.cause = cause
  return error
}

describe('isRetryableError', () => {
  it('识别 Node fetch 包裹在 cause 里的瞬时网络错误', () => {
    expect(isRetryableError(fetchError(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })))).toBe(true)
    expect(isRetryableError(fetchError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })))).toBe(true)
    expect(isRetryableError(fetchError(new Error('read ECONNRESET')))).toBe(true)
  })

  it('确定性错误不重试，即使外层是 fetch failed', () => {
    expect(isRetryableError(Object.assign(new Error('missing channel'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }))).toBe(false)
    expect(isRetryableError(fetchError(Object.assign(new Error('bad version'), { code: 'ERR_UPDATER_INVALID_VERSION' })))).toBe(false)
    expect(isRetryableError(fetchError(Object.assign(new Error('not found'), { statusCode: 404 })))).toBe(false)
  })

  it('cause 里的 5xx / 429 仍按服务端错误重试', () => {
    expect(isRetryableError(fetchError(Object.assign(new Error('server error'), { statusCode: 503 })))).toBe(true)
    expect(isRetryableError(fetchError(Object.assign(new Error('rate limited'), { statusCode: 429 })))).toBe(true)
  })
})

describe('humanizeError', () => {
  it('从 cause 生成中文网络错误，而不是把 fetch failed 直接抛给用户', () => {
    const error = fetchError(Object.assign(new Error('getaddrinfo ENOTFOUND dl.v2ing.com'), { code: 'ENOTFOUND' }))
    expect(humanizeError(error)).toBe('无法连接到更新服务器，请检查网络后重试')
  })

  it('超时与状态码文案保持原样（含 cause 穿透）', () => {
    expect(humanizeError(new Error('The operation was aborted due to timeout'))).toBe('网络连接超时，请检查网络后重试')
    expect(humanizeError(fetchError(Object.assign(new Error('forbidden'), { statusCode: 403 }))))
      .toBe('更新源访问受限或请求过于频繁；如仍失败可前往官网手动下载')
  })
})

describe('withRetry', () => {
  it('对 cause 里的瞬时网络错误真正执行重试', async () => {
    let attempts = 0
    const result = await withRetry(async () => {
      attempts++
      if (attempts === 1)
        throw fetchError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
      return 'ok'
    }, { attempts: 2 })

    expect(result).toBe('ok')
    expect(attempts).toBe(2)
  })
})
