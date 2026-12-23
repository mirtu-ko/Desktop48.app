import type { WatchSource } from 'vue'
import { claimVoiceSlot, releaseVoiceSlot } from '@renderer/utils/voice-solo'
import { ElMessage } from 'element-plus'
import { onDeactivated, onUnmounted, ref, watch } from 'vue'

export function useRoomVoice(channel: Readonly<{ value: string }>, account: WatchSource, visible: WatchSource<boolean>) {
  const voiceState = ref<'idle' | 'loading' | 'playing'>('idle')
  let active: AbortController | undefined

  function stop() {
    active?.abort()
    active = undefined
    voiceState.value = 'idle'
    releaseVoiceSlot(stop)
  }

  async function toggleVoice() {
    if (active)
      return stop()
    active = new AbortController()
    const { signal } = active
    voiceState.value = 'loading'
    claimVoiceSlot(stop)
    function fail(message: string) {
      if (signal.aborted)
        return
      stop()
      ElMessage.warning(message)
    }
    const timer = setTimeout(fail, 20000, '房间语音连接超时')
    signal.addEventListener('abort', () => clearTimeout(timer))
    try {
      const session = await window.mainAPI.pocketStartRoomVoice(channel.value)
      const close = () => void window.mainAPI.stopLiveStream(session.liveId).catch(() => {})
      if (signal.aborted)
        return close()
      signal.addEventListener('abort', close)
      const { default: mpegts } = await import('mpegts.js')
      if (signal.aborted)
        return
      const audio = new Audio()
      const player = mpegts.createPlayer({
        type: 'flv',
        isLive: true,
        hasVideo: false,
        hasAudio: true,
        url: session.url,
      }, { enableStashBuffer: false, autoCleanupSourceBuffer: true })
      signal.addEventListener('abort', () => player.destroy())
      player.on(mpegts.Events.ERROR, () => fail('房间语音连接失败或已结束'))
      audio.addEventListener('ended', () => fail('房间语音已结束'), { signal })
      player.attachMediaElement(audio)
      player.load()
      await audio.play()
      clearTimeout(timer)
      if (!signal.aborted)
        voiceState.value = 'playing'
    }
    catch (error) {
      fail(error instanceof Error ? error.message : '房间语音播放失败')
    }
  }

  const voiceAvailable = ref(false)
  watch([() => channel.value, account], () => {
    voiceAvailable.value = false
    stop()
  }, { flush: 'sync' })

  // 查询只返回可用性，点击时才申请新的播放地址。切房或隐藏后忽略在途回包。
  watch([() => channel.value, account, visible], ([id, , shown], _, onCleanup) => {
    if (!id || !shown)
      return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    onCleanup(() => {
      cancelled = true
      clearTimeout(timer)
    })
    async function refresh() {
      try {
        const available = await window.mainAPI.pocketHasRoomVoice(id)
        if (cancelled)
          return
        voiceAvailable.value = available
        if (!available && active)
          stop()
      }
      catch {
        // 临时网络故障不打断已经在播的音频。
        if (!cancelled && !active)
          voiceAvailable.value = false
      }
      if (!cancelled)
        timer = setTimeout(refresh, 15000)
    }
    void refresh()
  }, { immediate: true, flush: 'sync' })
  onDeactivated(stop)
  onUnmounted(stop)
  return { voiceAvailable, voiceState, toggleVoice }
}
