import { beforeEach, describe, expect, it, vi } from 'vitest'

const getBilibiliCookieMock = vi.fn<() => Promise<string>>()

vi.mock('../src/main/bilibili/cookie-store', () => ({
  getBilibiliCookie: () => getBilibiliCookieMock(),
}))

const {
  clearBilibiliCookieValidationCache,
  validateBilibiliCookie,
} = await import('../src/main/bilibili/cookie-validate')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('validateBilibiliCookie（缓存与风控保护）', () => {
  beforeEach(() => {
    clearBilibiliCookieValidationCache()
    getBilibiliCookieMock.mockReset()
    getBilibiliCookieMock.mockResolvedValue('SESSDATA=test; buvid3=test')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('有效 Cookie 60 秒内复用缓存，不重复请求 nav', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, data: { isLogin: true, uname: '测试用户' } }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await validateBilibiliCookie()
    expect(first).toMatchObject({ state: 'valid', userName: '测试用户' })
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    now += 61_000
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('cookie 变化后不命中旧缓存', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, data: { isLogin: true, uname: 'U' } }))
    vi.stubGlobal('fetch', fetchMock)
    await validateBilibiliCookie()
    getBilibiliCookieMock.mockResolvedValue('SESSDATA=another; buvid3=test')
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('网络错误仅缓存 10 秒，避免频繁重试接口', async () => {
    let now = 2_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchMock)
    const first = await validateBilibiliCookie()
    expect(first.state).toBe('error')
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    now += 11_000
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('http 200 返回 -352/-412 风控码时归为 error（仅缓存 10 秒），不误判 Cookie 失效', async () => {
    let now = 3_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = vi.fn(async () => jsonResponse({ code: -352, message: '风控校验' }))
    vi.stubGlobal('fetch', fetchMock)

    const risk = await validateBilibiliCookie()
    expect(risk.state).toBe('error')
    expect(risk.message).toContain('风控')
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    now += 11_000
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: -412, message: '请求被拦截' })))
    clearBilibiliCookieValidationCache()
    await expect(validateBilibiliCookie()).resolves.toMatchObject({ state: 'error' })
  })

  it('其他非 0 未知业务码归为 error（10 秒缓存），仅 -101/isLogin=false 才是 invalid', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: -999, message: '未知业务错误' })))
    await expect(validateBilibiliCookie()).resolves.toMatchObject({ state: 'error' })

    clearBilibiliCookieValidationCache()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: -101, message: '账号未登录' })))
    await expect(validateBilibiliCookie()).resolves.toMatchObject({ state: 'invalid' })

    clearBilibiliCookieValidationCache()
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, data: { isLogin: false } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(validateBilibiliCookie()).resolves.toMatchObject({ state: 'invalid' })
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('清空缓存后重新校验', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, data: { isLogin: true } }))
    vi.stubGlobal('fetch', fetchMock)
    await validateBilibiliCookie()
    clearBilibiliCookieValidationCache()
    await validateBilibiliCookie()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
