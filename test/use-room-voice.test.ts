import { useRoomVoice } from '@renderer/composables/use-room-voice'
import { expect, it, vi } from 'vitest'
import { ref } from 'vue'

vi.mock('element-plus', () => ({ ElMessage: { warning: vi.fn() } }))
vi.mock('vue', async load => ({
  ...await load<typeof import('vue')>(),
  onDeactivated: vi.fn(),
  onUnmounted: vi.fn(),
}))

it('切换房间后回来的旧会话立即关闭', async () => {
  const stopLiveStream = vi.fn().mockResolvedValue(undefined)
  const pocketStartRoomVoice = vi.fn().mockResolvedValue({ liveId: 'voice-old' })
  vi.stubGlobal('window', { mainAPI: { stopLiveStream, pocketStartRoomVoice } })
  try {
    const channel = ref('123')
    const { toggleVoice, voiceState } = useRoomVoice(channel, ref('user'), ref(false))
    const pending = toggleVoice()
    channel.value = '456'
    await pending
    expect(stopLiveStream).toHaveBeenCalledWith('voice-old')
    expect(voiceState.value).toBe('idle')
  }
  finally {
    vi.unstubAllGlobals()
  }
})

it('进房即查，开播显示、结束隐藏，页面不可见时暂停检查', async () => {
  vi.useFakeTimers()
  const pocketHasRoomVoice = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false)
  vi.stubGlobal('window', { mainAPI: { pocketHasRoomVoice } })
  const visible = ref(true)
  try {
    const { voiceAvailable } = useRoomVoice(ref('123'), ref('user'), visible)
    expect(pocketHasRoomVoice).toHaveBeenCalledWith('123')
    await vi.advanceTimersByTimeAsync(15000)
    expect(voiceAvailable.value).toBe(true)
    await vi.advanceTimersByTimeAsync(15000)
    expect(voiceAvailable.value).toBe(false)
    visible.value = false
    await vi.advanceTimersByTimeAsync(30000)
    expect(pocketHasRoomVoice).toHaveBeenCalledTimes(3)
  }
  finally {
    visible.value = false
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('切房后忽略上个房间迟到的开播状态', async () => {
  let resolveOld!: (value: boolean) => void
  const old = new Promise<boolean>((resolve) => {
    resolveOld = resolve
  })
  const pocketHasRoomVoice = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(false)
  vi.stubGlobal('window', { mainAPI: { pocketHasRoomVoice } })
  const channel = ref('123')
  try {
    const { voiceAvailable } = useRoomVoice(channel, ref('user'), ref(true))
    channel.value = '456'
    await Promise.resolve()
    resolveOld(true)
    await Promise.resolve()
    expect(voiceAvailable.value).toBe(false)
    expect(pocketHasRoomVoice).toHaveBeenLastCalledWith('456')
  }
  finally {
    channel.value = ''
    vi.unstubAllGlobals()
  }
})
