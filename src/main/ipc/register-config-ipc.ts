/**
 * 应用配置相关 IPC 通道的集中注册。配置独立存放在 userData/app-config.json（见 main/config-store.ts），
 * 与成员库 database.json 分离：改一次设置只写 200 B 级的配置文件，不动 1 MB+ 成员库。
 */
import type { ConfigKey, DanmakuDisplayToggle, RoomMessageDisplayToggle, ThemeMode } from '@common/app-config'
import { isDanmakuDisplayKey, isRoomMessageDisplayKey, parseConfigValue } from '@common/app-config'
import { ConfigStore } from '../config-store'
import { applyNativeThemeMode } from '../window/native-theme'
import { broadcastIpc } from './send'
import { handleTraced } from './trace'

export function registerConfigIPC(): void {
  const store = () => ConfigStore.instance()

  handleTraced('getConfig', async (_event, key: ConfigKey) => store().getConfig(key))
  // IPC 线格式仍是 string：入口处收窄一次，非法键/取值在此抛错，不落库
  handleTraced('setConfig', async (_event, key: ConfigKey, value: string) => {
    const parsed = parseConfigValue(key, value)
    store().setConfig(key, parsed)
    if (key === 'danmakuRetainedCount') {
      broadcastIpc('danmakuRetainedCountChanged', Number(parsed))
    }
    else if (isDanmakuDisplayKey(key)) {
      broadcastIpc('danmakuDisplayChanged', { key, value: parsed as DanmakuDisplayToggle })
    }
    else if (isRoomMessageDisplayKey(key)) {
      broadcastIpc('roomMessageDisplayChanged', { key, value: parsed as RoomMessageDisplayToggle })
    }
    else if (key === 'themeMode') {
      applyNativeThemeMode(parsed as ThemeMode)
      broadcastIpc('themeModeChanged', parsed as ThemeMode)
    }
  })
}
