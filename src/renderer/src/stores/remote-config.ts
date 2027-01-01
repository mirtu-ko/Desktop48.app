/**
 * 远程配置（紧急开关）渲染层镜像：启动读取主进程快照并订阅变化。
 *
 * 初始状态为默认全部展示，配置未到 / 读取失败 / 过期都由 resolveMediaConfig 回退默认，
 * 因此任何页面层读取都无需处理加载态或空值。
 */
import type { EffectiveMediaConfig, RemoteConfigSnapshot } from '@common/remote-config'
import { EMPTY_REMOTE_CONFIG_SNAPSHOT, resolveMediaConfig } from '@common/remote-config'
import { debugLog } from '@renderer/utils/debug'
import { computed, ref } from 'vue'

const snapshot = ref<RemoteConfigSnapshot>(EMPTY_REMOTE_CONFIG_SNAPSHOT)
let installed = false

/** 当前生效的影音开关（入口 + tab 级）；过期/无配置时回退全部展示 */
export const mediaConfig = computed<EffectiveMediaConfig>(() => resolveMediaConfig(snapshot.value))

function applySnapshot(next: RemoteConfigSnapshot): void {
  snapshot.value = next
}

/** 主窗口入口调用：先订阅再取首帧，避免启动期间错过一次变更广播 */
export function installRemoteConfig(): void {
  if (installed || typeof window === 'undefined')
    return
  installed = true
  const api = window.mainAPI
  if (!api?.getRemoteConfig)
    return

  let receivedEvent = false
  api.remoteConfigChanged((next) => {
    receivedEvent = true
    applySnapshot(next)
  })
  void api.getRemoteConfig().then((next) => {
    if (!receivedEvent)
      applySnapshot(next)
  }).catch((error) => {
    debugLog('remote-config', '读取远程配置失败，按默认全部展示处理', error)
  })
}
