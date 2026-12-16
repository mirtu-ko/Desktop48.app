import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BilibiliLiveError } from '../src/main/bilibili/live-playurl'
import { registerStreamIPC } from '../src/main/ipc/register-stream-ipc'
import { handleTraced } from '../src/main/ipc/trace'
import { handleCreateBilibiliLiveStream } from '../src/main/stream'

vi.mock('../src/main/ipc/trace', () => ({ handleTraced: vi.fn() }))
vi.mock('../src/main/stream', () => ({
  handleCreateBilibiliLiveStream: vi.fn(),
  handleCreateLiveStream: vi.fn(),
  handleStopLiveStream: vi.fn(),
}))
vi.mock('../src/main/bilibili/cookie-login', () => ({ openBilibiliCookieLogin: vi.fn() }))
vi.mock('../src/main/bilibili/cookie-store', () => ({ clearBilibiliCookie: vi.fn(), getBilibiliCookieStatus: vi.fn(), saveBilibiliCookie: vi.fn() }))
vi.mock('../src/main/bilibili/cookie-validate', () => ({ clearBilibiliCookieValidationCache: vi.fn(), validateBilibiliCookie: vi.fn() }))
vi.mock('../src/main/bilibili/danmaku-session', () => ({ resetBilibiliDanmakuAuth: vi.fn() }))
vi.mock('../src/main/bilibili/follow-list', () => ({ clearBilibiliFollowCache: vi.fn(), getBilibiliFollowedLiveRooms: vi.fn() }))

function streamHandler() {
  const call = vi.mocked(handleTraced).mock.calls.find(([channel]) => channel === 'createBilibiliLiveStream')
  if (!call)
    throw new Error('通道未注册')
  return call[1] as unknown as (event: unknown, roomId: number, liveId: string) => Promise<unknown>
}

describe('b 站直播 IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registerStreamIPC()
  })

  it('返回可序列化的会话和业务错误', async () => {
    const session = { url: 'http://localhost/stream', liveId: 'live', qn: 400, qualities: [] }
    vi.mocked(handleCreateBilibiliLiveStream).mockResolvedValueOnce(session)
    await expect(streamHandler()({}, 123, 'live')).resolves.toEqual({ ok: true, session })

    vi.mocked(handleCreateBilibiliLiveStream).mockRejectedValueOnce(new BilibiliLiveError('api_risk', 'limited', 123456))
    const result = await streamHandler()({}, 123, 'live')
    expect(structuredClone(result)).toEqual({ ok: false, error: { code: 'api_risk', message: 'limited', retryAt: 123456 } })
  })

  it('继续抛出非业务错误', async () => {
    vi.mocked(handleCreateBilibiliLiveStream).mockRejectedValueOnce(new Error('unexpected'))
    await expect(streamHandler()({}, 123, 'live')).rejects.toThrow('unexpected')
  })
})
