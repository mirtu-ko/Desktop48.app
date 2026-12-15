import { SEINE_SERVER_DETAIL_URL, SERVER_JUMP_URL, TEAM_STAR_SERVER_MAP_URL } from '@common/pocket-api-urls'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRoomChannel, getRoomServerIcons, getServerChannels, getServerDetail, getStarServerMap, invalidateStarServerMapCache, parseStarServerMap } from '../src/main/pocket48/pocket-room-api'

const core = vi.hoisted(() => {
  const state: { reset?: () => void } = {}
  return {
    state,
    getToken: vi.fn(),
    postPocket: vi.fn(),
    onSessionReset: vi.fn((callback: () => void) => {
      state.reset = callback
    }),
    throwAuthExpired: vi.fn(() => {
      throw new Error('登录已过期')
    }),
    TOKEN_INVALID_STATUSES: new Set([401003]),
  }
})

vi.mock('../src/main/pocket48/pocket-auth-core', () => core)
vi.mock('../src/main/pocket48/client-profile', () => ({
  seineClientHeaders: () => ({}),
}))

describe('parseStarServerMap', () => {
  it('保留非空 userId/serverId，数字值转字符串并裁剪空白', () => {
    expect(parseStarServerMap({
      userServerMap: {
        '1': 's1',
        ' 2 ': 2002,
        '3': '',
        '4': '  ',
        '': 's5',
        '5': null,
      },
    })).toEqual({ 1: 's1', 2: '2002' })
    expect(parseStarServerMap({})).toEqual({})
    expect(parseStarServerMap(null)).toEqual({})
  })
})

describe('getStarServerMap', () => {
  beforeEach(() => {
    core.state.reset?.()
    core.getToken.mockReset()
    core.postPocket.mockReset()
    core.throwAuthExpired.mockClear()
    core.getToken.mockReturnValue('test-token')
  })

  it('未登录不请求接口，返回空映射', async () => {
    core.getToken.mockReturnValue('')
    await expect(getStarServerMap()).resolves.toEqual({})
    expect(core.postPocket).not.toHaveBeenCalled()
  })

  it('走 star/server/map/get 并缓存命中结果', async () => {
    core.postPocket.mockResolvedValue({
      status: 200,
      success: true,
      content: { userServerMap: { 1: 's1', 2: 's2' } },
    })

    await expect(getStarServerMap()).resolves.toEqual({ 1: 's1', 2: 's2' })
    expect(core.postPocket).toHaveBeenCalledWith(TEAM_STAR_SERVER_MAP_URL, {}, 'test-token')
    await expect(getStarServerMap()).resolves.toEqual({ 1: 's1', 2: 's2' })
    expect(core.postPocket).toHaveBeenCalledTimes(1)
  })

  it('并发调用共用一次在途请求', async () => {
    let release!: (value: unknown) => void
    core.postPocket.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))

    const first = getStarServerMap()
    const second = getStarServerMap()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release({ status: 200, success: true, content: { userServerMap: { 1: 's1' } } })

    await expect(Promise.all([first, second])).resolves.toEqual([{ 1: 's1' }, { 1: 's1' }])
    expect(core.postPocket).toHaveBeenCalledTimes(1)
  })

  it('空映射不缓存：下次重新请求', async () => {
    core.postPocket
      .mockResolvedValueOnce({ status: 200, success: true, content: { userServerMap: {} } })
      .mockResolvedValueOnce({ status: 200, success: true, content: { userServerMap: { 1: 's1' } } })

    await expect(getStarServerMap()).resolves.toEqual({})
    await expect(getStarServerMap()).resolves.toEqual({ 1: 's1' })
    expect(core.postPocket).toHaveBeenCalledTimes(2)
  })

  it('登录态失效或业务失败时上抛，且不缓存', async () => {
    core.postPocket.mockResolvedValueOnce({ status: 401003, success: false })
    await expect(getStarServerMap()).rejects.toThrow('登录已过期')
    expect(core.throwAuthExpired).toHaveBeenCalled()

    core.postPocket.mockResolvedValueOnce({ status: 200, success: false, message: '服务暂不可用' })
    await expect(getStarServerMap()).rejects.toThrow('服务暂不可用')
  })

  it('主动失效后立即重拉映射', async () => {
    core.postPocket
      .mockResolvedValueOnce({ status: 200, success: true, content: { userServerMap: { 1: 's1' } } })
      .mockResolvedValueOnce({ status: 200, success: true, content: { userServerMap: { 1: 's1', 2: 's2' } } })

    await expect(getStarServerMap()).resolves.toEqual({ 1: 's1' })
    invalidateStarServerMapCache()
    await expect(getStarServerMap()).resolves.toEqual({ 1: 's1', 2: 's2' })
    expect(core.postPocket).toHaveBeenCalledTimes(2)
  })

  it('失效时仍在途的旧映射请求不会覆盖新缓存', async () => {
    let releaseOld!: (value: unknown) => void
    core.postPocket.mockImplementationOnce(() => new Promise((resolve) => {
      releaseOld = resolve
    }))
    const oldCall = getStarServerMap()
    await vi.waitFor(() => expect(releaseOld).toBeTypeOf('function'))
    invalidateStarServerMapCache()

    core.postPocket.mockResolvedValueOnce({ status: 200, success: true, content: { userServerMap: { 2: 's2' } } })
    await expect(getStarServerMap()).resolves.toEqual({ 2: 's2' })

    releaseOld({ status: 200, success: true, content: { userServerMap: { 1: 's1' } } })
    await expect(oldCall).resolves.toEqual({ 1: 's1' })
    await expect(getStarServerMap()).resolves.toEqual({ 2: 's2' })
    expect(core.postPocket).toHaveBeenCalledTimes(2)
  })
})

describe('getServerChannels 频道元数据', () => {
  beforeEach(() => {
    core.state.reset?.()
    core.getToken.mockReset()
    core.postPocket.mockReset()
    core.throwAuthExpired.mockClear()
    core.getToken.mockReturnValue('test-token')
  })

  it('保留 type / icon / channelCustom 字段，并缓存结果', async () => {
    core.postPocket.mockResolvedValue({
      status: 200,
      success: true,
      content: {
        channelInfoList: [
          {
            channelId: 101,
            channelName: '主频道',
            type: 1,
            icon: '/channel-icon.png',
            channelCustom: {
              channelPocketType: '1',
              channelFunctionType: 'CHAT_CHANNEL',
              channelIcon: '/custom.png',
              channelStatus: 2,
              jumpPath: '/room',
              minaId: 5,
              openType: 'h5',
            },
          },
          { channelId: '102', channelName: '系统频道', type: 0 },
        ],
      },
    })

    const expected = [
      {
        channelId: '101',
        channelName: '主频道',
        type: 1,
        icon: '/channel-icon.png',
        channelCustom: {
          channelPocketType: '1',
          channelFunctionType: 'CHAT_CHANNEL',
          channelIcon: '/custom.png',
          channelStatus: '2',
          jumpPath: '/room',
          minaId: '5',
          openType: 'h5',
        },
      },
      { channelId: '102', channelName: '系统频道', type: 0 },
    ]
    await expect(getServerChannels('s1')).resolves.toEqual(expected)
    expect(core.postPocket).toHaveBeenCalledWith(SEINE_SERVER_DETAIL_URL, { serverId: 's1' }, 'test-token', {})

    await expect(getServerChannels('s1')).resolves.toEqual(expected)
    expect(core.postPocket).toHaveBeenCalledTimes(1)

    core.postPocket.mockClear()
    await getServerChannels('s1', true)
    expect(core.postPocket).toHaveBeenCalledTimes(1)
  })

  it('type 只接受明确数字 / 数字字符串，null 与空串不能变成系统频道 0', async () => {
    core.postPocket.mockResolvedValue({
      status: 200,
      success: true,
      content: {
        channelInfoList: [
          { channelId: 'a', channelName: '空类型', type: null },
          { channelId: 'b', channelName: '空串类型', type: '' },
          { channelId: 'c', channelName: '字符串类型', type: '1' },
          { channelId: 'd', channelName: '非数字类型', type: 'abc' },
        ],
      },
    })

    await expect(getServerChannels('s-meta')).resolves.toEqual([
      { channelId: 'a', channelName: '空类型' },
      { channelId: 'b', channelName: '空串类型' },
      { channelId: 'c', channelName: '字符串类型', type: 1 },
      { channelId: 'd', channelName: '非数字类型' },
    ])
  })

  it('getServerDetail 解析 chatServerInfo 与频道 ownerId，并兼容只有频道列表的旧回包', async () => {
    core.postPocket.mockResolvedValue({
      status: 200,
      success: true,
      content: {
        chatServerInfo: {
          serverId: 1213763,
          serverName: ' Team SII ',
          serverIcon: '/server-icon.png',
          serverDefaultIcon: '/default.png',
          serverBgWallImg: '/bg.jpg',
          serverOwner: 63,
          serverOwnerName: ' 袋王 ',
          fansNum: 9867,
          guardNum: 4,
          guardIcon: '/guard.png',
          guardName: '守护',
        },
        visitorInfo: {
          visitorFollowDays: 61,
          visitorCardMonthDays: 0,
        },
        channelInfoList: [
          { channelId: 101, channelName: '主频道', type: 1, ownerId: 10001 },
          { channelId: '102', channelName: '系统频道', type: 0, ownerId: 0 },
        ],
      },
    })

    await expect(getServerDetail('s1')).resolves.toEqual({
      serverId: '1213763',
      serverName: 'Team SII',
      serverIcon: '/server-icon.png',
      serverDefaultIcon: '/default.png',
      serverBgWallImg: '/bg.jpg',
      serverOwner: '63',
      serverOwnerName: '袋王',
      fansNum: '9867',
      guardNum: '4',
      guardIcon: '/guard.png',
      guardName: '守护',
      visitorFollowDays: '61',
      visitorCardMonthDays: '0',
      channels: [
        { channelId: '101', channelName: '主频道', type: 1, ownerId: 10001 },
        { channelId: '102', channelName: '系统频道', type: 0 },
      ],
    })
    await expect(getServerChannels('s1')).resolves.toHaveLength(2)
    expect(core.postPocket).toHaveBeenCalledTimes(1)
  })

  it('getServerDetail 未登录或空 serverId 不发请求', async () => {
    core.getToken.mockReturnValue('')
    await expect(getServerDetail('s1')).resolves.toEqual({ serverId: 's1', channels: [] })
    core.getToken.mockReturnValue('test-token')
    await expect(getServerDetail('')).resolves.toEqual({ serverId: '', channels: [] })
    expect(core.postPocket).not.toHaveBeenCalled()
  })

  it('getServerDetail 并发调用共用一次在途请求', async () => {
    let release!: (value: unknown) => void
    core.postPocket.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))

    const first = getServerDetail('s9')
    const second = getServerDetail('s9')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release({ status: 200, success: true, content: { chatServerInfo: { serverName: '团队' }, channelInfoList: [] } })

    const [a, b] = await Promise.all([first, second])
    expect(a.serverName).toBe('团队')
    expect(b).toEqual(a)
    expect(core.postPocket).toHaveBeenCalledTimes(1)
  })
})

describe('getRoomChannel 并发合并', () => {
  beforeEach(() => {
    core.state.reset?.()
    core.getToken.mockReset()
    core.postPocket.mockReset()
    core.throwAuthExpired.mockClear()
    core.getToken.mockReturnValue('test-token')
  })

  it('同一成员并发共用一次 server/jump，失败后不缓存', async () => {
    let release!: (value: unknown) => void
    core.postPocket.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))
    const first = getRoomChannel(10001)
    const second = getRoomChannel(10001)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release({ status: 200, success: true, content: { serverId: 888, channelId: 999 } })

    await expect(Promise.all([first, second])).resolves.toEqual([
      { serverId: '888', channelId: '999' },
      { serverId: '888', channelId: '999' },
    ])
    expect(core.postPocket).toHaveBeenCalledTimes(1)
    expect(core.postPocket).toHaveBeenCalledWith(SERVER_JUMP_URL, { starId: 10001, targetType: 1 }, 'test-token')

    core.postPocket.mockRejectedValueOnce(new Error('server/jump 失败'))
    await expect(getRoomChannel(10001)).rejects.toThrow('server/jump 失败')
    core.postPocket.mockResolvedValueOnce({ status: 200, success: true, content: { serverId: 777, channelId: 666 } })
    await expect(getRoomChannel(10001)).resolves.toEqual({ serverId: '777', channelId: '666' })
    expect(core.postPocket).toHaveBeenCalledTimes(3)
  })
})

describe('serverIcon 两来源合并', () => {
  beforeEach(() => {
    core.state.reset?.()
    core.getToken.mockReset()
    core.postPocket.mockReset()
    core.throwAuthExpired.mockClear()
    core.getToken.mockReturnValue('test-token')
  })

  it('server/detail 带回的 serverIcon 直接供给房间图标，不再请求 tab/server 列表', async () => {
    core.postPocket.mockResolvedValueOnce({
      status: 200,
      success: true,
      content: {
        chatServerInfo: { serverId: 's-icon', serverIcon: '/detail-icon.jpg' },
        channelInfoList: [],
      },
    })

    await expect(getServerDetail('s-icon')).resolves.toMatchObject({ serverIcon: '/detail-icon.jpg' })
    core.postPocket.mockClear()

    await expect(getRoomServerIcons(['s-icon'])).resolves.toEqual([
      { serverId: 's-icon', avatar: '/detail-icon.jpg' },
    ])
    expect(core.postPocket).not.toHaveBeenCalled()
  })

  it('只有 serverDefaultIcon 时同样合并，缺失详情的 server 仍走 tab 兜底', async () => {
    core.postPocket
      .mockResolvedValueOnce({
        status: 200,
        success: true,
        content: {
          chatServerInfo: { serverId: 's-default', serverDefaultIcon: '/default-icon.jpg' },
          channelInfoList: [],
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        success: true,
        content: { serverTabList: [{ tabId: 1 }] },
      })
      .mockResolvedValueOnce({
        status: 200,
        success: true,
        content: { serverApiList: [{ serverId: 's-other', serverIcon: '/other.jpg' }] },
      })

    await getServerDetail('s-default')
    await expect(getRoomServerIcons(['s-default', 's-other'])).resolves.toEqual(expect.arrayContaining([
      { serverId: 's-default', avatar: '/default-icon.jpg' },
      { serverId: 's-other', avatar: '/other.jpg' },
    ]))
    expect(core.postPocket).toHaveBeenCalledTimes(3)
  })
})
