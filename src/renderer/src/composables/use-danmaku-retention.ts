import { CONFIG_DEFAULTS } from '@common/app-config'
import { debugLog } from '@renderer/utils/debug'
import { onScopeDispose, ref } from 'vue'

/** 设置页和独立播放窗共用，保存后的广播优先于尚未返回的初始读取。 */
export function useDanmakuRetention() {
  const count = ref(Number(CONFIG_DEFAULTS.danmakuRetainedCount))
  let receivedChange = false
  onScopeDispose(window.mainAPI.danmakuRetainedCountChanged((value) => {
    receivedChange = true
    count.value = value
  }))
  window.mainAPI.getConfig('danmakuRetainedCount')
    .then((value) => {
      if (!receivedChange)
        count.value = Number(value)
    })
    .catch(error => debugLog('live', '读取弹幕驻留条数失败', error))
  return count
}
