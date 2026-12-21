import { ROOM_VOICE_URL } from '@common/pocket-api-urls'
import { expect, it, vi } from 'vitest'
import { getRoomVoiceUrl } from '../src/main/pocket48/pocket-room-api'

const postPocket = vi.hoisted(() => vi.fn())
vi.mock('../src/main/pocket48/pocket-auth-core', () => ({
  postPocket,
  getToken: () => 'token',
  onSessionReset: vi.fn(),
  TOKEN_INVALID_STATUSES: new Set([401003]),
}))

it('以听众身份查询，频道长 ID 保留原值', async () => {
  const channelId = '1234567890123456789'
  const streamUrl = 'rtmp://live.48.cn/test'
  postPocket.mockResolvedValueOnce({ success: true, content: { streamUrl } })
  await expect(getRoomVoiceUrl(channelId)).resolves.toBe(streamUrl)
  expect(postPocket).toHaveBeenCalledWith(ROOM_VOICE_URL, { channelId, operateCode: 2 }, 'token')
})

it('没有语音流时不给播放器空地址', async () => {
  postPocket.mockResolvedValueOnce({ success: true, content: {} })
  await expect(getRoomVoiceUrl('123')).resolves.toBeNull()
})
