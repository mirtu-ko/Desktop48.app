import { TEAM_SERVER_LIST_URL, TEAM_TAB_LIST_URL } from '@common/pocket-api-urls'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRoomServerIcons, parseServerIcons, parseServerTabIds } from '../src/main/pocket48/pocket-room-api'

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

describe('parseServerIcons', () => {
  it('serverIcon 优先，缺失时退 serverDefaultIcon，并兼容 userTeamServerList', () => {
    expect(parseServerIcons({
      serverApiList: [
        { serverId: 1001, serverIcon: '/icon.jpg', serverDefaultIcon: '/default.jpg' },
        { serverId: '1002', serverIcon: '  ', serverDefaultIcon: '/default2.jpg' },
        { serverId: '1003' },
        { serverId: '' },
        null,
      ],
    })).toEqual({
      1001: '/icon.jpg',
      1002: '/default2.jpg',
    })
    expect(parseServerIcons({
      userTeamServerList: [{ serverId: '2001', serverIcon: '/user.jpg' }],
    })).toEqual({ 2001: '/user.jpg' })
    expect(parseServerIcons(null)).toEqual({})
  })
})

describe('parseServerTabIds', () => {
  it('只保留合法正整数 tabId 并去重', () => {
    expect(parseServerTabIds({
      serverTabList: [
        { tabId: 1001 },
        { tabId: '1002' },
        { tabId: 1001 },
        { tabId: 0 },
        { tabId: -1 },
        { tabId: 'abc' },
        { tabId: 1.5 },
        null,
        {},
      ],
    })).toEqual([1001, 1002])
    expect(parseServerTabIds({})).toEqual([])
  })
})

describe('getRoomServerIcons', () => {
  beforeEach(() => {
    core.state.reset?.()
    core.getToken.mockReset()
    core.postPocket.mockReset()
    core.throwAuthExpired.mockClear()
    core.getToken.mockReturnValue('test-token')
  })

  it('只查涉及的 tab，命中后提前结束；后续命中缓存', async () => {
    core.postPocket.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url === TEAM_TAB_LIST_URL) {
        return {
          status: 200,
          success: true,
          content: {
            serverTabList: [{ tabId: 1 }, { tabId: 2 }, { tabId: 3 }, { tabId: 4 }],
          },
        }
      }
      if (url === TEAM_SERVER_LIST_URL) {
        if (body.tabId === 1)
          return { status: 200, success: true, content: { serverApiList: [{ serverId: 's100', serverIcon: '/icon.jpg' }] } }
        return { status: 200, success: true, content: { serverApiList: [] } }
      }
      throw new Error(`unexpected url ${url}`)
    })

    await expect(getRoomServerIcons(['s100'])).resolves.toEqual([{ serverId: 's100', avatar: '/icon.jpg' }])
    expect(core.postPocket.mock.calls.map(call => [call[0], call[1]])).toEqual([
      [TEAM_TAB_LIST_URL, {}],
      [TEAM_SERVER_LIST_URL, { tabId: 1 }],
      [TEAM_SERVER_LIST_URL, { tabId: 2 }],
      [TEAM_SERVER_LIST_URL, { tabId: 3 }],
    ])

    core.postPocket.mockClear()
    await expect(getRoomServerIcons(['s100'])).resolves.toEqual([{ serverId: 's100', avatar: '/icon.jpg' }])
    expect(core.postPocket).not.toHaveBeenCalled()
  })

  it('未登录或没有 serverId 时不请求接口', async () => {
    core.getToken.mockReturnValue('')
    await expect(getRoomServerIcons(['s100'])).resolves.toEqual([])
    expect(core.postPocket).not.toHaveBeenCalled()

    core.getToken.mockReturnValue('test-token')
    await expect(getRoomServerIcons(['', '  '])).resolves.toEqual([])
    expect(core.postPocket).not.toHaveBeenCalled()
  })

  it('单个 tab 请求失败不影响其他 tab', async () => {
    core.postPocket.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url === TEAM_TAB_LIST_URL)
        return { status: 200, success: true, content: { serverTabList: [{ tabId: 1 }, { tabId: 2 }] } }
      if (body.tabId === 1)
        throw new Error('网络失败')
      return { status: 200, success: true, content: { serverApiList: [{ serverId: 's200', serverIcon: '/icon2.jpg' }] } }
    })

    await expect(getRoomServerIcons(['s200'])).resolves.toEqual([{ serverId: 's200', avatar: '/icon2.jpg' }])
  })

  it('登录态失效时上抛登录过期', async () => {
    core.postPocket.mockResolvedValueOnce({ status: 401003, success: false })

    await expect(getRoomServerIcons(['s100'])).rejects.toThrow('登录已过期')
    expect(core.throwAuthExpired).toHaveBeenCalled()
  })
})
