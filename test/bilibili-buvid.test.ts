import { afterEach, describe, expect, it, vi } from 'vitest'
import { appendBuvidToCookie, clearBilibiliBuvidCache, ensureBuvidCookie, getBilibiliBuvid, pickBuvid } from '../src/main/bilibili/buvid'

describe('buvid cookie 辅助', () => {
  it('缺少 buvid3 时追加，已有 buvid3 时不重复', () => {
    expect(appendBuvidToCookie('SESSDATA=abc', 'BUV123')).toBe('SESSDATA=abc; buvid3=BUV123')
    expect(appendBuvidToCookie('SESSDATA=abc; buvid3=old', 'BUV123')).toBe('SESSDATA=abc; buvid3=old')
    expect(appendBuvidToCookie('', 'BUV123')).toBe('buvid3=BUV123')
    expect(appendBuvidToCookie('SESSDATA=abc; buvid3=old; DedeUserID=1', 'BUV123')).toContain('buvid3=old')
  })

  it('已有 buvid3 的 Cookie 直接返回，不触发指纹接口', async () => {
    await expect(ensureBuvidCookie('SESSDATA=abc; buvid3=existing')).resolves.toBe('SESSDATA=abc; buvid3=existing')
  })

  it('从指纹接口 payload 提取 b_3', () => {
    expect(pickBuvid({ data: { b_3: 'BUV-3' } })).toBe('BUV-3')
    expect(pickBuvid({ data: {} })).toBeNull()
    expect(pickBuvid(null)).toBeNull()
  })
})

describe('共享 buvid', () => {
  afterEach(() => {
    clearBilibiliBuvidCache()
    vi.unstubAllGlobals()
  })

  it('并发获取设备标识与补全 Cookie 时共享请求和结果', async () => {
    clearBilibiliBuvidCache()
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ data: { b_3: 'shared-buvid' } }) }))
    vi.stubGlobal('fetch', fetchMock)
    const [buvid, cookie] = await Promise.all([getBilibiliBuvid(), ensureBuvidCookie('SESSDATA=abc')])
    expect(buvid).toBe('shared-buvid')
    expect(cookie).toBe('SESSDATA=abc; buvid3=shared-buvid')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
