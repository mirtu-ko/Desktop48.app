import { beforeEach, describe, expect, it, vi } from 'vitest'

const getBilibiliCookieMock = vi.fn<() => Promise<string>>()

vi.mock('../src/main/bilibili/cookie-store', () => ({
  getBilibiliCookie: () => getBilibiliCookieMock(),
}))

const {
  BilibiliFollowListError,
  clearBilibiliFollowCache,
  getBilibiliFollowedLiveRooms,
  parseBilibiliFollowListPayload,
} = await import('../src/main/bilibili/follow-list')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('parseBilibiliFollowListPayload（user/following 解析）', () => {
  it('只保留直播中房间、按 room_id 去重、封面字段回退并升级为 https', () => {
    const rooms = parseBilibiliFollowListPayload({
      data: {
        list: [
          {
            room_id: 100,
            title: 'A 直播',
            uname: '主播A',
            face: 'http://i0.hdslb.com/a.jpg',
            live_status: 1,
            online: 12,
            room_cover: 'http://i0.hdslb.com/cover.jpg',
            area_name_v2: '虚拟主播',
          },
          {
            room_id: 100,
            title: 'A 重复',
            uname: '主播A',
            live_status: 1,
          },
          {
            room_id: 200,
            title: 'B 轮播',
            uname: '主播B',
            live_status: 2,
          },
          { room_id: 300, title: 'C 未开播', live_status: 0 },
          {
            room_id: 400,
            title: 'D 只开播',
            uname: '主播D',
            live_status: 1,
            text_small: '1.2万',
            keyframe: '//i0.hdslb.com/key.jpg',
            area_name: '生活',
          },
        ],
      },
    })
    expect(rooms).toHaveLength(2)
    expect(rooms[0]).toEqual({
      roomId: 100,
      title: 'A 直播',
      uname: '主播A',
      face: 'https://i0.hdslb.com/a.jpg',
      cover: 'https://i0.hdslb.com/cover.jpg',
      liveStatus: 1,
      online: 12,
      areaName: '虚拟主播',
    })
    expect(rooms[1]).toMatchObject({
      roomId: 400,
      online: 12000,
      face: '',
      cover: 'https://i0.hdslb.com/key.jpg',
      areaName: '生活',
    })
  })

  it('兼容 roomid/nickname/roomname 别名并补空字段', () => {
    const rooms = parseBilibiliFollowListPayload({
      data: {
        list: [{ roomid: 400, roomname: '别名字段', nickname: '别名主播', live_status: 1 }],
      },
    })
    expect(rooms).toEqual([
      { roomId: 400, title: '别名字段', uname: '别名主播', face: '', cover: '', liveStatus: 1, online: 0, areaName: '' },
    ])
  })
})

describe('getBilibiliFollowedLiveRooms（主进程关注直播列表）', () => {
  beforeEach(() => {
    clearBilibiliFollowCache()
    getBilibiliCookieMock.mockReset()
    getBilibiliCookieMock.mockResolvedValue('SESSDATA=test; buvid3=test')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('请求 user/following 并带 Cookie，直接使用列表字段（不逐房间 get_info）', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/xlive/web-ucenter/user/following?')) {
        return jsonResponse({
          code: 0,
          data: {
            totalPage: 1,
            list: [
              {
                roomid: 5050,
                title: '测试直播',
                uname: '测试主播',
                face: 'http://i0.hdslb.com/face.jpg',
                live_status: 1,
                online: 0,
                text_small: '321',
                room_cover: 'http://i0.hdslb.com/cover.jpg',
                area_name_v2: '虚拟主播',
              },
              { roomid: 6060, title: '已下播', uname: '另一主播', live_status: 0 },
            ],
          },
        })
      }
      return jsonResponse({ code: -404 }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    const rooms = await getBilibiliFollowedLiveRooms()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getBilibiliCookieMock).toHaveBeenCalled()
    const listCall = fetchMock.mock.calls[0]
    const listUrl = String(listCall[0])
    expect(listUrl).toContain('https://api.live.bilibili.com/xlive/web-ucenter/user/following?')
    expect(listUrl).toContain('page=1')
    expect(listUrl).toContain('page_size=10')
    expect(listUrl).toContain('ignoreRecord=1')
    expect(listUrl).toContain('hit_ab=true')
    expect(listUrl).not.toContain('get_info')
    expect((listCall[1]?.headers as Record<string, string>).Cookie).toContain('SESSDATA=test')
    expect(rooms).toEqual([
      {
        roomId: 5050,
        title: '测试直播',
        uname: '测试主播',
        face: 'https://i0.hdslb.com/face.jpg',
        cover: 'https://i0.hdslb.com/cover.jpg',
        liveStatus: 1,
        online: 321,
        areaName: '虚拟主播',
      },
    ])
  })

  it('按 totalPage 分页拉取全部关注并合并结果', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const page = Number(new URL(url).searchParams.get('page'))
      if (page === 1) {
        return jsonResponse({
          code: 0,
          data: {
            totalPage: 2,
            list: Array.from({ length: 10 }, (_, index) => ({
              roomid: index + 1,
              title: `直播${index + 1}`,
              uname: `主播${index + 1}`,
              live_status: index === 0 ? 0 : 1,
              room_cover: `https://i0.hdslb.com/c${index + 1}.jpg`,
              area_name_v2: '分区',
            })),
          },
        })
      }
      return jsonResponse({
        code: 0,
        data: {
          totalPage: 2,
          list: [
            { roomid: 11, title: '第二页', uname: '主播11', live_status: 1, room_cover: 'https://i0.hdslb.com/c11.jpg' },
            { roomid: 12, title: '离线', uname: '主播12', live_status: 2 },
          ],
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const rooms = await getBilibiliFollowedLiveRooms()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(rooms).toHaveLength(10)
    expect(rooms[0].roomId).toBe(2)
    expect(rooms.at(-1)?.roomId).toBe(11)
  })

  it('拿到 totalPage 后并发拉取剩余页（并发上限 4）并保持页序', async () => {
    let active = 0
    let maxActive = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get('page'))
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 10))
      active--
      return jsonResponse({
        code: 0,
        data: {
          totalPage: 5,
          list: Array.from({ length: 10 }, (_, index) => ({
            roomid: (page - 1) * 10 + index + 1,
            title: `直播${page}-${index + 1}`,
            uname: '主播',
            live_status: 1,
          })),
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const rooms = await getBilibiliFollowedLiveRooms()
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(maxActive).toBeGreaterThan(1)
    expect(maxActive).toBeLessThanOrEqual(4)
    expect(rooms.map(room => room.roomId)).toEqual(Array.from({ length: 50 }, (_, index) => index + 1))
  })

  it('第 1 页已凑够 live_count 时提前停止翻页', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => jsonResponse({
      code: 0,
      data: {
        totalPage: 16,
        live_count: 1,
        list: [
          { roomid: 1, title: '正在直播', uname: '主播', live_status: 1 },
          ...Array.from({ length: 9 }, (_, index) => ({
            roomid: index + 2,
            title: '未开播',
            uname: '主播',
            live_status: 0,
          })),
        ],
      },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const rooms = await getBilibiliFollowedLiveRooms()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(rooms.map(room => room.roomId)).toEqual([1])
  })

  it('live_count 为 0 时第 1 页即可返回空列表', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      code: 0,
      data: {
        totalPage: 16,
        live_count: 0,
        list: Array.from({ length: 10 }, (_, index) => ({
          roomid: index + 1,
          title: '未开播',
          uname: '主播',
          live_status: 0,
        })),
      },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(getBilibiliFollowedLiveRooms()).resolves.toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('第 1 页未凑够 live_count 时按批并发拉取，凑够后停止', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get('page'))
      const live = page === 1 || page === 3
      return jsonResponse({
        code: 0,
        data: {
          totalPage: 16,
          live_count: 2,
          list: Array.from({ length: 10 }, (_, index) => ({
            roomid: (page - 1) * 10 + index + 1,
            title: '直播',
            uname: '主播',
            live_status: live && index === 0 ? 1 : 0,
          })),
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const rooms = await getBilibiliFollowedLiveRooms()
    // page 1 + 第 1 批（pages 2-5），第 3 页拿到第 2 个开播后不再请求后续批次
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(rooms.map(room => room.roomId)).toEqual([1, 21])
  })

  it('最多翻 20 页，防止异常关注数导致请求风暴', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get('page'))
      return jsonResponse({
        code: 0,
        data: {
          totalPage: 99,
          list: Array.from({ length: 10 }, (_, index) => ({
            roomid: (page - 1) * 10 + index + 1,
            title: '直播',
            uname: '主播',
            live_status: 1,
          })),
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const rooms = await getBilibiliFollowedLiveRooms()
    expect(fetchMock).toHaveBeenCalledTimes(20)
    expect(rooms).toHaveLength(200)
  })

  it('force 刷新有 15 秒冷却：短时间内再次 force 复用缓存', async () => {
    let now = 1_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const fetchMock = vi.fn(async () => jsonResponse({
        code: 0,
        data: { totalPage: 1, list: [{ room_id: 1, uname: 'u', live_status: 1 }] },
      }))
      vi.stubGlobal('fetch', fetchMock)
      await getBilibiliFollowedLiveRooms()
      const afterFirst = fetchMock.mock.calls.length
      await getBilibiliFollowedLiveRooms(true)
      const afterForce = fetchMock.mock.calls.length
      expect(afterForce).toBeGreaterThan(afterFirst)
      now += 5_000
      await getBilibiliFollowedLiveRooms(true)
      expect(fetchMock.mock.calls.length).toBe(afterForce)
      now += 16_000
      await getBilibiliFollowedLiveRooms(true)
      expect(fetchMock.mock.calls.length).toBeGreaterThan(afterForce)
    }
    finally {
      nowSpy.mockRestore()
    }
  })

  it('60 秒缓存：第二次命中缓存，force 时重新请求', async () => {
    let now = 1_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const fetchMock = vi.fn(async () => jsonResponse({
        code: 0,
        data: { totalPage: 1, list: [{ room_id: 1, uname: 'u', live_status: 1 }] },
      }))
      vi.stubGlobal('fetch', fetchMock)
      await getBilibiliFollowedLiveRooms()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      now += 30_000
      await getBilibiliFollowedLiveRooms()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await getBilibiliFollowedLiveRooms(true)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    }
    finally {
      nowSpy.mockRestore()
    }
  })

  it('未保存 Cookie 时给出 cookie_missing', async () => {
    getBilibiliCookieMock.mockResolvedValue('')
    await expect(getBilibiliFollowedLiveRooms()).rejects.toMatchObject({
      code: 'cookie_missing',
      message: expect.stringContaining('尚未保存 B 站 Cookie'),
    })
  })

  it('cookie 变更清缓存后，旧账号在途回包不覆盖新账号缓存', async () => {
    let resolveOld!: (response: Response) => void
    let markOldStarted!: () => void
    const oldStarted = new Promise<void>((resolve) => {
      markOldStarted = resolve
    })
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const cookie = String((init?.headers as Record<string, string> | undefined)?.Cookie ?? '')
      if (cookie.includes('old')) {
        markOldStarted()
        return new Promise<Response>((resolve) => {
          resolveOld = resolve
        })
      }
      return Promise.resolve(jsonResponse({
        code: 0,
        data: { totalPage: 1, list: [{ room_id: 2, uname: 'new', live_status: 1 }] },
      }))
    })
    vi.stubGlobal('fetch', fetchMock)

    getBilibiliCookieMock.mockResolvedValue('SESSDATA=old; buvid3=test')
    const oldRequest = getBilibiliFollowedLiveRooms()
    await oldStarted

    // 模拟 Cookie 被替换：清缓存后新账号请求完成并写入新缓存
    getBilibiliCookieMock.mockResolvedValue('SESSDATA=new; buvid3=test')
    clearBilibiliFollowCache()
    const newRooms = await getBilibiliFollowedLiveRooms()
    expect(newRooms.map(room => room.roomId)).toEqual([2])

    // 旧账号的慢响应此时才返回：不得覆盖新账号缓存
    resolveOld(jsonResponse({
      code: 0,
      data: { totalPage: 1, list: [{ room_id: 1, uname: 'old', live_status: 1 }] },
    }))
    expect((await oldRequest).map(room => room.roomId)).toEqual([1])

    const cached = await getBilibiliFollowedLiveRooms()
    expect(cached.map(room => room.roomId)).toEqual([2])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('接口返回 -400 标记 cookie_invalid，-352/412 标记 api_risk', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: -400, message: 'invalid' })))
    await expect(getBilibiliFollowedLiveRooms()).rejects.toMatchObject({ code: 'cookie_invalid' })

    clearBilibiliFollowCache()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: -352 }, 200)))
    await expect(getBilibiliFollowedLiveRooms()).rejects.toMatchObject({ code: 'api_risk' })

    clearBilibiliFollowCache()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({}, 412)))
    const riskError = await getBilibiliFollowedLiveRooms().catch((error: unknown) => error)
    expect(riskError).toBeInstanceOf(BilibiliFollowListError)
    expect(riskError).toMatchObject({ code: 'api_risk' })
  })
})
