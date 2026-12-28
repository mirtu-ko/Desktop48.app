import type { DanmakuOverlayEntry } from '@renderer/composables/use-danmaku-overlay'
import { useDanmakuOverlay } from '@renderer/composables/use-danmaku-overlay'
import Apis from '@renderer/services/apis'
import Tools from '@renderer/utils/tools'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { computed, ref, shallowRef } from 'vue'

/** Tools.lyricsParse 的输出形态：[hh:mm:ss]用户名\t内容 */
interface RawLyricLine {
  time: string
  username?: string
  content?: string
}

/** 录播弹幕编排：数据源 + 正序常驻叠加层引擎的唯一入口；推进只走 onTimeUpdate，seek/重播只走 seekBarragesTo */
export function usePlaybackDanmaku(options: {
  getMedia: () => HTMLMediaElement | null
}) {
  // 播放进度（秒）：进度条与弹幕游标的共同基准
  const currentTime = ref(0)
  const barrageUrl = ref('')
  const hasBarrage = computed(() => !!barrageUrl.value)

  // 弹幕数据源（按 seconds 升序）
  const barrageEntries = shallowRef<DanmakuOverlayEntry[]>([])
  const barrageLoaded = shallowRef(false)
  let loadedUrl = ''

  /** 加载请求序号：重置或切源后作废在途回包 */
  let loadSeq = 0

  /** 加载并解析 url 的弹幕；未变化时跳过 */
  async function loadBarrages(url: string) {
    if (!url || loadedUrl === url)
      return
    const seq = ++loadSeq
    try {
      const response = await Apis.barrage(url)
      if (seq !== loadSeq || barrageUrl.value !== url)
        return
      const lines: RawLyricLine[] = Tools.lyricsParse(response)
      barrageEntries.value = lines
        .map(item => ({
          seconds: Tools.timeToSecond(item.time),
          content: item.content ?? '',
          username: item.username ?? '',
        }))
        // 空内容渲染为空白行，时间解析失败（NaN）会让二分游标卡死，两者都在此丢弃
        .filter(item => item.content && Number.isFinite(item.seconds))
        .sort((a, b) => a.seconds - b.seconds)
      // 成功才标记已加载，否则一次解析异常会被当成「已加载」而不再重试
      loadedUrl = url
      barrageLoaded.value = true
      trackEvent('danmaku:connect', { source: 'vod', result: 'ok' })
    }
    catch (error) {
      if (seq !== loadSeq || barrageUrl.value !== url)
        return
      console.error('[use-playback-danmaku] 弹幕加载失败:', error)
      trackEvent('danmaku:connect', { source: 'vod', result: 'fail' })
      ElMessage({ message: '弹幕加载失败', type: 'error' })
    }
  }

  let trimAllowed = true
  const danmakuSeekSeq = ref(0)

  const {
    items: danmakuOverlayItems,
    advanceTo: advanceOverlayTo,
    seekTo: seekOverlayTo,
    trim: trimOverlay,
  } = useDanmakuOverlay({
    getEntries: () => barrageEntries.value,
    canTrim: () => trimAllowed,
  })

  function setTrimAllowed(allowed: boolean) {
    trimAllowed = allowed
    if (allowed)
      trimOverlay()
  }

  /** seek / 重播：游标二分定位并递增重置序号，通知滚动层立即贴底且不计未读 */
  function seekBarragesTo(time: number) {
    seekOverlayTo(time)
    currentTime.value = time
    danmakuSeekSeq.value += 1
  }

  function onTimeUpdate(newTime: number) {
    currentTime.value = newTime
    advanceOverlayTo(newTime)
  }

  /** 弹幕晚于播放到达时按当前进度补齐 */
  async function ensureBarragesLoaded() {
    await loadBarrages(barrageUrl.value)
    seekBarragesTo(options.getMedia()?.currentTime ?? 0)
  }

  /** 换回放：清空叠加层与加载态，进度归零 */
  function resetBarrageSource() {
    loadSeq++
    barrageEntries.value = []
    barrageLoaded.value = false
    loadedUrl = ''
    seekBarragesTo(0)
  }

  return {
    currentTime,
    barrageUrl,
    hasBarrage,
    barrageLoaded,
    barrageEntries,
    danmakuOverlayItems,
    danmakuSeekSeq,
    setTrimAllowed,
    seekBarragesTo,
    onTimeUpdate,
    ensureBarragesLoaded,
    resetBarrageSource,
  }
}
