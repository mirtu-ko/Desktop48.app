import { sendingLiveTest, sendTestLiveNotification } from '@renderer/utils/room-alert-test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { playbackList, send, info, error } = vi.hoisted(() => ({
  playbackList: vi.fn(),
  send: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock('@renderer/services/apis', () => ({ default: { playbackList } }))
vi.mock('element-plus', () => ({ ElMessage: { info, error } }))

const room = { userId: 42, nickname: '成员甲', live: null }
const item = {
  liveId: '1234567890123456789',
  ctime: '1700000000000',
  userInfo: { userId: '42', nickname: '成员甲' },
  liveType: 2,
  title: '  晚安  ',
  coverPath: '',
}

describe('房间提醒面板试发开播通知', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { __desktop48Dev: { pocketLiveAlertTest: send } })
    send.mockResolvedValue(true)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('在播时只发送房主当前场次，不请求历史，不提前打开播放器', async () => {
    await sendTestLiveNotification({ ...room, live: item })
    expect(playbackList).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledExactlyOnceWith({
      userId: 42,
      nickname: '成员甲',
      liveId: item.liveId,
      liveType: 2,
      startTime: Number(item.ctime),
      title: '晚安',
    })
    expect(error).not.toHaveBeenCalled()
  })

  it('未开播时使用同一房主的最近历史场次，连点只发一次', async () => {
    playbackList.mockResolvedValue({ liveList: [
      { ...item, userInfo: { userId: '21' }, liveId: '222' },
      { ...item, liveId: '0' },
      item,
      { ...item, liveId: '111', ctime: '1600000000000' },
    ] })
    await Promise.all([sendTestLiveNotification(room), sendTestLiveNotification(room)])
    expect(playbackList).toHaveBeenCalledExactlyOnceWith(
      { userId: '42', next: '0', groupId: '0', teamId: '0' },
      { silent: true, retries: 0 },
    )
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: 42, liveId: item.liveId }))
    expect(sendingLiveTest.value).toBe(false)
  })

  it('没有历史时提示，不发送空通知', async () => {
    playbackList.mockResolvedValueOnce({ liveList: [] })
    await sendTestLiveNotification(room)
    expect(info).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    expect(sendingLiveTest.value).toBe(false)
  })
})
