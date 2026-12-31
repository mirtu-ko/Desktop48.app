import type { PocketRoomBubbleSkin } from '../src/preload/ipc-contract'
import { Buffer } from 'node:buffer'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRoomBubbleSkin, resetRoomBubbleSkinCache } from '../src/main/pocket48/pocket-room-bubble-skin'

const mocks = vi.hoisted(() => ({
  getPocket: vi.fn(),
  getToken: vi.fn(() => 'token'),
  downloadPocketSkinZip: vi.fn(),
  parseRoomBubbleSkinZip: vi.fn(),
}))

vi.mock('../src/main/pocket48/pocket-auth-core', () => ({
  getPocket: mocks.getPocket,
  getToken: mocks.getToken,
  onSessionReset: vi.fn(),
  throwAuthExpired: vi.fn(),
  TOKEN_INVALID_STATUSES: new Set([401]),
}))

vi.mock('../src/main/pocket48/pocket-bubble-skin', () => ({
  downloadPocketSkinZip: mocks.downloadPocketSkinZip,
  parseRoomBubbleSkinZip: mocks.parseRoomBubbleSkinZip,
}))

vi.mock('../src/main/net/net-rate-limit', () => ({
  withNetSlot: (_key: string, task: () => Promise<unknown>) => task(),
}))

const SKIN: PocketRoomBubbleSkin = {
  bubbleId: '338785331586015244',
  left: {
    image: 'data:image/png;base64,AA==',
    scale: 3,
    textColor: '#ffffff',
    nickColor: '#ffffff',
    insets: { top: 20, left: 30, bottom: 25, right: 32 },
    slice: { top: 20, left: 30, bottom: 25, right: 32 },
    imageSize: { width: 120, height: 90 },
    minSize: { width: 0, height: 0 },
  },
}

describe('pocket-room-bubble-skin', () => {
  beforeEach(() => {
    resetRoomBubbleSkinCache()
    vi.clearAllMocks()
    mocks.getToken.mockReturnValue('token')
    mocks.getPocket.mockResolvedValue({
      status: 200,
      content: [{ bubbleId: '338785331586015244', qchatAndroidUrl: '/backstage/2022/1117/abc.zip', status: 1 }],
    })
    mocks.downloadPocketSkinZip.mockResolvedValue(Buffer.from('zip'))
    mocks.parseRoomBubbleSkinZip.mockReturnValue(SKIN)
  })

  it('相对资源路径拼 CDN 域名而不是 pocketapi 域名', async () => {
    const skin = await getRoomBubbleSkin('338785331586015244')
    expect(skin).toEqual(SKIN)
    expect(mocks.downloadPocketSkinZip).toHaveBeenCalledWith('https://source1.48.cn/backstage/2022/1117/abc.zip')
    // 第四个参数 reviver 必须保留雪花 ID 原文
    const reviver = mocks.getPocket.mock.calls[0]?.[3] as (key: string, value: unknown, context?: { source?: string }) => unknown
    const unsafe = Number.MAX_SAFE_INTEGER + 1
    expect(reviver('bubbleId', unsafe, { source: '9007199254740992' })).toBe('9007199254740992')
  })

  it('已是绝对地址时不改写', async () => {
    mocks.getPocket.mockResolvedValue({
      status: 200,
      content: [{ bubbleId: 1, qchatAndroidUrl: 'https://source.48.cn/backstage/x.zip', status: 1 }],
    })
    mocks.parseRoomBubbleSkinZip.mockReturnValue({ ...SKIN, bubbleId: '1' })
    await getRoomBubbleSkin('1')
    expect(mocks.downloadPocketSkinZip).toHaveBeenCalledWith('https://source.48.cn/backstage/x.zip')
  })

  it('忽略 status=0 的不可用资源', async () => {
    mocks.getPocket.mockResolvedValue({
      status: 200,
      content: [{ bubbleId: 1, qchatAndroidUrl: '/backstage/x.zip', status: 0 }],
    })
    const skin = await getRoomBubbleSkin('1')
    expect(skin).toBeNull()
    expect(mocks.downloadPocketSkinZip).not.toHaveBeenCalled()
  })

  it('官方默认气泡包不下载，沿用应用默认气泡样式', async () => {
    mocks.getPocket.mockResolvedValue({
      status: 200,
      content: [{ bubbleId: '283923487508824000', bubbleName: 'default', qchatAndroidUrl: '/backstage/default.zip', status: 1 }],
    })
    const skin = await getRoomBubbleSkin('283923487508824000')
    expect(skin).toBeNull()
    expect(mocks.downloadPocketSkinZip).not.toHaveBeenCalled()
  })

  it('缺失 bubbleId 在强制刷新冷却期内不反复拉取全量 DB，过冷却期后再刷新', async () => {
    const start = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      await expect(getRoomBubbleSkin('9991')).resolves.toBeNull()
      await expect(getRoomBubbleSkin('9992')).resolves.toBeNull()
      expect(mocks.getPocket).toHaveBeenCalledTimes(1)

      nowSpy.mockReturnValue(start + 60_000)
      await expect(getRoomBubbleSkin('9993')).resolves.toBeNull()
      expect(mocks.getPocket).toHaveBeenCalledTimes(2)
    }
    finally {
      nowSpy.mockRestore()
    }
  })
})
