import type { Ref } from 'vue'
import { debugLog } from '@renderer/utils/debug'
import mpegts from 'mpegts.js'

/** mpegts 实例管理：创建/销毁/复位媒体元素，错误经回调上抛；直播走本地 HTTP-FLV + 追帧，低延迟优先 */
export function useLivePlayer(options: {
  /** 电台返回 audio 元素，普通直播返回 video */
  getMedia: () => HTMLVideoElement | HTMLAudioElement | null
  isRadio: () => boolean
  isDisposed: () => boolean
  mediaLoading: Ref<boolean>
  /** canplay：加载完成（组件在此复位恢复态、刷新尺寸） */
  onCanPlay: () => void
  /** loadedmetadata：仅非电台挂载，刷新视频尺寸 */
  onLoadedMetadata: () => void
  /**
   * 错误上抛。isNetwork=true 为 mpegts 网络错误（调用方保持 loading 并重试）；
   * false 为致命错误（调用方销毁播放器后再重试）。
   */
  onError: (reason: string, isNetwork: boolean) => void
}) {
  let player: ReturnType<typeof mpegts.createPlayer> | null = null

  function destroyPlayer() {
    if (player) {
      player.destroy()
      player = null
    }
  }

  function hasPlayer() {
    return player !== null
  }

  function play() {
    if (!player)
      return
    void Promise.resolve(player.play()).catch((error) => {
      console.error('[use-live-player] 播放失败:', error)
    })
  }

  /** 清空媒体元素并解除事件绑定，供重建/卸载时复位 */
  function resetMediaElement() {
    const mediaElement = options.getMedia()
    if (!mediaElement)
      return
    mediaElement.pause()
    mediaElement.removeAttribute('src')
    mediaElement.load()
    mediaElement.onerror = null
    mediaElement.oncanplay = null
    mediaElement.onloadedmetadata = null
    mediaElement.onended = null
  }

  /** 按本地 FLV 地址创建并挂载播放器；返回 false 表示环境不支持 HTTP-FLV（调用方提示） */
  function setupPlayer(path: string): boolean {
    const mediaElement = options.getMedia()
    if (!mediaElement || !path)
      return true

    destroyPlayer()

    if (!mpegts.isSupported() || !mpegts.getFeatureList().mseLivePlayback) {
      options.mediaLoading.value = false
      return false
    }

    const created = mpegts.createPlayer({
      type: 'flv',
      isLive: true,
      cors: true,
      withCredentials: false,
      url: path,
    }, {
      enableWorker: true,
      enableStashBuffer: false,
      isLive: true,
      lazyLoad: false,
      /**
       * SourceBuffer 回收：mpegts.js 默认关闭（config.js 注释 “default as false”）。
       * 本链路又开了 `enableStashBuffer: false`（不攒 stash，收到即 append），两者叠加的结果是
       * MSE 里已播过的片段没人驱逐，直播开得越久内存越高（公演一场常有 1~3 小时）。
       * 回看缓冲超过 60s 时触发回收，清理后保留最近 30s 足够追帧与短回退。
       */
      autoCleanupSourceBuffer: true,
      autoCleanupMaxBackwardDuration: 60,
      autoCleanupMinBackwardDuration: 30,
      liveBufferLatencyChasing: true,
      // 追帧阈值放宽：太激进会在抖动时频繁跳帧/变速（小窗卡顿或断流），约 1.5s 缓冲换连续性
      liveBufferLatencyMaxLatency: 3,
      liveBufferLatencyMinRemain: 1.5,
      liveSync: true,
      liveSyncMaxLatency: 3.5,
      liveSyncTargetLatency: 1.5,
      // 追帧速率保守化：高负载机器上 1.2x 抢跑本身可感知（卡一下后突然快放）
      liveSyncPlaybackRate: 1.1,
    })

    player = created
    created.attachMediaElement(mediaElement)
    created.load()
    play()
    debugLog('live', `mpegts 播放器已挂载: ${path}`)

    mediaElement.oncanplay = () => {
      debugLog('live', '媒体可播放（canplay）')
      options.mediaLoading.value = false
      options.onCanPlay()
    }

    if (!options.isRadio())
      mediaElement.onloadedmetadata = () => options.onLoadedMetadata()

    mediaElement.onerror = () => {
      options.onError('native media error', false)
    }

    // 上游推流中断（如连麦导致 RTMP 签名失效）→ 主进程 FFmpeg 退出 → 本地 FLV 响应结束。
    // 响应无 Content-Length，mpegts 判为「下载完成」而不发 ERROR，随后 endOfStream、
    // 时长校正到最后一段，浏览器播完缓冲即 ended（转暂停，再 play() 也无效）。
    // 直播正常播放永远不会 ended，故一律按网络错误上抛，交重试重建。
    // ⚠️ 不要改用 mpegts 的 LOADING_COMPLETE：enableWorker 下 worker 包只有 { msg, event }、
    // 不带 extraData，主线程按 `'extraData' in packet` 判断后直接丢弃。
    mediaElement.onended = () => {
      if (player !== created)
        return

      debugLog('live', '媒体流已结束（上游推流中断），按网络错误处理并重建')
      options.onError('media ended', true)
    }

    created.on(mpegts.Events.ERROR, (errorType, errorDetail, errorInfo) => {
      if (options.isDisposed()) {
        created.destroy()
        if (player === created)
          player = null
        return
      }

      console.error('[use-live-player] HTTP-FLV 错误:', errorType, errorDetail, errorInfo)
      if (errorType === mpegts.ErrorTypes.NETWORK_ERROR) {
        options.mediaLoading.value = true
        options.onError(`${errorType}:${errorDetail}`, true)
        return
      }

      options.onError(`${errorType}:${errorDetail}`, false)
    })

    return true
  }

  return { setupPlayer, destroyPlayer, resetMediaElement, hasPlayer, play }
}
