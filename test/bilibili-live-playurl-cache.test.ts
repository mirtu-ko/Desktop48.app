import { beforeEach, describe, expect, it, vi } from 'vitest'

const getBilibiliCookieMock = vi.fn<() => Promise<string>>()

vi.mock('../src/main/bilibili/cookie-store', () => ({
  getBilibiliCookie: () => getBilibiliCookieMock(),
}))

const {
  BilibiliLiveError,
  clearBilibiliLiveCache,
  resolveBilibiliLiveStream,
} = await import('../src/main/bilibili/live-playurl')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function roomResponse() {
  return jsonResponse({ code: 0, data: { room_id: 5050, title: '测试直播', live_status: 1 } })
}

function navResponse() {
  return jsonResponse({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/a.png', sub_url: 'https://i0.hdslb.com/b.png' } } })
}

function playResponse() {
  return jsonResponse({
    code: 0,
    data: {
      live_status: 1,
      playurl_info: {
        playurl: {
          stream: [{
            protocol_name: 'http_stream',
            format: [{
              format_name: 'flv',
              codec: [{
                codec_name: 'avc',
                current_qn: 250,
                base_url: '/live/stream.flv?',
                url_info: [{ host: 'https://cn-hbwh-cm-01-01.bilivideo.com', extra: 'expires=1&qn=250' }],
              }],
            }],
          }],
        },
      },
    },
  })
}

describe('resolveBilibiliLiveStream（缓存/强制刷新/风控冷却）', () => {
  beforeEach(() => {
    clearBilibiliLiveCache()
    getBilibiliCookieMock.mockReset()
    getBilibiliCookieMock.mockResolvedValue('SESSDATA=test; buvid3=test')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('成功结果缓存 3 分钟，forceRefresh 在 30 秒内复用缓存、30 秒后重新解析', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('get_info'))
        return roomResponse()
      if (url.includes('/nav'))
        return navResponse()
      return playResponse()
    })
    vi.stubGlobal('fetch', fetchMock)

    await resolveBilibiliLiveStream(5050)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 普通调用命中缓存
    await resolveBilibiliLiveStream(5050)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 30 秒内即使 forceRefresh 也复用缓存（播放器重试/看门狗恢复不放大请求）
    now += 10_000
    await resolveBilibiliLiveStream(5050, { forceRefresh: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 超过 30 秒后 forceRefresh 重新解析（nav WBI 仍走 2 小时缓存）
    now += 21_000
    await resolveBilibiliLiveStream(5050, { forceRefresh: true })
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('触发风控后进入 60 秒冷却，冷却期内不再请求接口，且重试不延长冷却', async () => {
    let now = 3_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let risk = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('get_info')) {
        if (risk)
          return jsonResponse({}, 412)
        return roomResponse()
      }
      if (url.includes('/nav'))
        return navResponse()
      return playResponse()
    })
    vi.stubGlobal('fetch', fetchMock)

    const riskError = await resolveBilibiliLiveStream(5050).catch((error: unknown) => error)
    expect(riskError).toBeInstanceOf(BilibiliLiveError)
    expect(riskError).toMatchObject({ code: 'api_risk', retryAt: now + 60_000 })
    // 错误信息带剩余冷却秒数，供渲染层等待并显示倒计时提示
    expect((riskError as Error).message).toContain('约 60 秒后重试')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 冷却期内多次重试直接抛错，不再打接口，也不续期冷却
    const retryError = await resolveBilibiliLiveStream(5050).catch((error: unknown) => error)
    expect(retryError).toMatchObject({ code: 'api_risk' })
    expect((retryError as Error).message).toContain('约 60 秒后重试')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    now += 50_000
    await expect(resolveBilibiliLiveStream(5050)).rejects.toMatchObject({
      code: 'api_risk',
      retryAt: 3_060_000,
      message: expect.stringContaining('约 10 秒后重试'),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 冷却结束后恢复请求
    now += 11_000
    risk = false
    const stream = await resolveBilibiliLiveStream(5050)
    expect(stream.roomId).toBe(5050)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
  })

  it('不同 qn 使用独立缓存键，clear(roomId) 清除该房间全部画质缓存', async () => {
    let now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const playUrls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('get_info'))
        return roomResponse()
      if (url.includes('/nav'))
        return navResponse()
      playUrls.push(url)
      return playResponse()
    })
    vi.stubGlobal('fetch', fetchMock)

    // 首次解析（qn=10000）：get_info + nav + getRoomPlayInfo
    await resolveBilibiliLiveStream(5050)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 请求另一画质不能命中 qn=10000 的缓存：只多一次 get_info + getRoomPlayInfo（WBI 仍缓存）
    now += 1_000
    await resolveBilibiliLiveStream(5050, { qn: 400 })
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(playUrls[1]).toContain('qn=400')

    // 两个画质各自命中自己的缓存
    await resolveBilibiliLiveStream(5050, { qn: 400 })
    await resolveBilibiliLiveStream(5050)
    expect(fetchMock).toHaveBeenCalledTimes(5)

    // 按房间清理后，两种画质都需重新解析
    clearBilibiliLiveCache(5050)
    await resolveBilibiliLiveStream(5050, { qn: 400 })
    expect(fetchMock).toHaveBeenCalledTimes(7)
    await resolveBilibiliLiveStream(5050)
    expect(fetchMock).toHaveBeenCalledTimes(9)
  })

  it('短号解析按真实房间号缓存，按真实号或短号都能清理', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('get_info'))
        return jsonResponse({ code: 0, data: { room_id: 5050, title: '测试直播', live_status: 1 } })
      if (url.includes('/nav'))
        return navResponse()
      return playResponse()
    })
    vi.stubGlobal('fetch', fetchMock)

    // 短号 6 → 真实号 5050：首轮 get_info + nav + playInfo
    const stream = await resolveBilibiliLiveStream(6)
    expect(stream.roomId).toBe(5050)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 无论用真实号还是短号再次解析，都命中同一份真实号缓存
    await resolveBilibiliLiveStream(5050)
    await resolveBilibiliLiveStream(6)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 按真实号清理（stream.ts 失败路径传的是 stream.roomId）能清掉短号写入的缓存
    clearBilibiliLiveCache(5050)
    await resolveBilibiliLiveStream(6)
    expect(fetchMock).toHaveBeenCalledTimes(5)

    // 按短号清理也能清掉真实号下的缓存
    clearBilibiliLiveCache(6)
    await resolveBilibiliLiveStream(5050)
    expect(fetchMock).toHaveBeenCalledTimes(7)
  })

  it('并发解析同一房间时合并 in-flight 请求', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('get_info'))
        return roomResponse()
      if (url.includes('/nav'))
        return navResponse()
      return playResponse()
    })
    vi.stubGlobal('fetch', fetchMock)
    const [first, second] = await Promise.all([
      resolveBilibiliLiveStream(5050),
      resolveBilibiliLiveStream(5050),
    ])
    expect(first.url).toBe(second.url)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})
