import type { Ref } from 'vue'
import { debugLog } from '@renderer/utils/debug'
import Hls from 'hls.js'
import { nextTick, ref, watch } from 'vue'

interface PlaybackEngineOptions {
  /** 当前播放源地址；变化时自动重新挂载 */
  sourcePath: Ref<string>
  /** 应挂载播放源的媒体元素（音视频由组件决定）；无元素则 attach 直接忽略 */
  getMediaElement: () => HTMLMediaElement | null
  /** 组件管理的全部媒体元素：destroy 统一复位（电台切换时 video/audio 引用可能同时存在） */
  getManagedElements: () => Array<HTMLMediaElement | null>
  /** 进度更新：组件据此推进弹幕游标 */
  onTimeUpdate: (_time: number) => void
  /** 原生 seeking：小幅拖动也能识别，组件重建弹幕游标 */
  onSeeking: (_time: number) => void
  /** 元数据就绪：组件记录时长/尺寸、加载弹幕；引擎随后自动播放 */
  onMetadataLoaded: (_media: HTMLMediaElement) => void | Promise<void>
  /** 开始播放（如获取防休眠） */
  onPlaying?: () => void
  /** 暂停或播完（如释放防休眠） */
  onIdle?: () => void
}

/**
 * 录播 HLS 的 buffer 上限。hls.js 默认 `backBufferLength: Infinity`：已经播过的分片永不从 SourceBuffer
 * 驱逐，长录播（公演回放常 2~3 小时）内存随观看时长只增不减；且残留的回看数据计入 `maxBufferSize`
 * （默认 60MB），还会让 hls.js 误判缓冲已满而停止预取。回看 90s 足够拖动复核，超出即回收。
 * `maxMaxBufferLength` 默认 600s 过于激进，收到 60s 防止弱网时一次预取过多分片。
 */
const HLS_CONFIG = {
  backBufferLength: 90,
  maxBufferLength: 30,
  maxMaxBufferLength: 60,
}

/** 判定是否为 HLS 地址（兼容防盗链 query / hash 参数的 .m3u8） */
export function isHlsSourceUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.m3u8')
  }
  catch {
    return url.split(/[?#]/, 1)[0].toLowerCase().endsWith('.m3u8')
  }
}

/**
 * 录播（VOD）播放引擎：按地址选 HLS 或原生 MP4，维护「加载中 / 缓冲中 / 出错」三态，
 * 媒体事件全部经 onXxx 回调交还组件；直播走 mpegts 链路，不经过这里。
 */
export function usePlaybackEngine(options: PlaybackEngineOptions) {
  const {
    sourcePath,
    getMediaElement,
    getManagedElements,
    onTimeUpdate,
    onSeeking,
    onMetadataLoaded,
    onPlaying,
    onIdle,
  } = options

  const loading = ref(true)
  const buffering = ref(false)
  const error = ref('')
  /** 源时长：MiniControls 进度条的分母 */
  const mediaDuration = ref(0)

  let hlsInstance: Hls | null = null

  function resetMediaElement(mediaElement: HTMLMediaElement | null) {
    if (!mediaElement)
      return

    mediaElement.pause()
    mediaElement.removeAttribute('src')
    mediaElement.load()
    mediaElement.ontimeupdate = null
    mediaElement.onseeking = null
    mediaElement.onloadedmetadata = null
    mediaElement.onerror = null
    mediaElement.onwaiting = null
    mediaElement.onplaying = null
    mediaElement.onpause = null
    mediaElement.onended = null
  }

  function destroy() {
    if (hlsInstance) {
      debugLog('playback', '销毁 hls.js 实例')
      hlsInstance.destroy()
      hlsInstance = null
    }

    for (const mediaElement of getManagedElements())
      resetMediaElement(mediaElement)
  }

  /** 同一错误只上报一次，避免重复错误事件刷屏 */
  function notifyError(message: string) {
    if (error.value === message)
      return

    error.value = message
    loading.value = false
    buffering.value = false
  }

  function attemptAutoplay(mediaElement: HTMLMediaElement) {
    void Promise.resolve(mediaElement.play()).catch((err) => {
      console.error('[use-playback-engine] 自动播放失败:', err)
    })
  }

  function bindMediaEvents(mediaElement: HTMLMediaElement) {
    mediaElement.ontimeupdate = () => {
      onTimeUpdate(mediaElement.currentTime)
    }

    mediaElement.onseeking = () => {
      onSeeking(mediaElement.currentTime)
    }

    mediaElement.onloadedmetadata = async () => {
      debugLog('playback', '元数据就绪（loadedmetadata），退出加载态并自动播放')
      error.value = ''
      loading.value = false
      mediaDuration.value = mediaElement.duration || 0
      await onMetadataLoaded(mediaElement)
      attemptAutoplay(mediaElement)
    }

    mediaElement.onwaiting = () => {
      buffering.value = true
    }

    mediaElement.onplaying = () => {
      buffering.value = false
      loading.value = false
      onPlaying?.()
    }

    mediaElement.onpause = () => onIdle?.()
    mediaElement.onended = () => onIdle?.()

    mediaElement.onerror = () => {
      console.error('[use-playback-engine] 录播播放失败:', mediaElement.currentSrc)
      notifyError('录播播放失败，请稍后重试或检查播放地址是否有效')
    }
  }

  function attach(sourcePath: string) {
    const mediaElement = getMediaElement()
    if (!mediaElement)
      return

    destroy()
    error.value = ''
    loading.value = true

    if (isHlsSourceUrl(sourcePath)) {
      debugLog('playback', `引擎选择: ${sourcePath} 是 HLS → 优先 hls.js 引擎（原生 video 不支持直播切片级控制）`)
      if (Hls.isSupported()) {
        const hls = new Hls(HLS_CONFIG)
        hlsInstance = hls
        hls.loadSource(sourcePath)
        hls.attachMedia(mediaElement)
        hls.on(Hls.Events.ERROR, (_event, data) => {
          console.error('[use-playback-engine] HLS 录播播放失败:', data)

          if (!data.fatal)
            return

          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            notifyError('录播加载失败，播放地址可能已失效或网络不可用')
          }
          else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            notifyError('录播播放失败，媒体内容可能已损坏或编码不受支持')
          }
          else {
            notifyError('录播播放失败，请稍后重试')
          }
        })
      }
      else if (mediaElement.canPlayType('application/vnd.apple.mpegurl')) {
        debugLog('playback', '引擎选择: hls.js 不受支持，回落到 Safari 原生 HLS（canPlayType 命中）')
        mediaElement.src = sourcePath
      }
      else {
        debugLog('playback', '引擎选择: hls.js 与原生 HLS 均不可用，无法播放')
        notifyError('当前环境不支持录播 HLS 播放')
        return
      }
    }
    else {
      debugLog('playback', `引擎选择: ${sourcePath} 非 m3u8 → 原生 video 直接播放（MP4 无需 hls.js）`)
      mediaElement.src = sourcePath
      mediaElement.load()
    }

    bindMediaEvents(mediaElement)
    attemptAutoplay(mediaElement)
  }

  // 播放地址变化即挂载；电台录播在 isRadio 切换后把 <video> 换成 <audio>，
  // 故先等一轮 DOM 更新（nextTick）确保拿到正确节点。
  watch(
    () => sourcePath.value,
    async (newPath) => {
      if (!newPath)
        return
      await nextTick()
      attach(newPath)
    },
    { flush: 'post' },
  )

  function retryPlayback() {
    if (!sourcePath.value)
      return
    attach(sourcePath.value)
  }

  return { loading, buffering, error, mediaDuration, attach, destroy, retryPlayback }
}
