import { ipcMain } from 'electron'
import { isDev } from '../electron-platform'
import { roomTraceEnabled, setRoomTraceEnabled } from '../pocket48/room-stats'

/** 主窗口启动时读取初始状态或同步本机偏好。只接受布尔值切换。 */
export function registerDevRoomTraceIPC(): void {
  if (!isDev)
    return
  ipcMain.handle('dev:room-trace', (_event, enabled?: unknown) =>
    typeof enabled === 'boolean' ? setRoomTraceEnabled(enabled) : roomTraceEnabled())
}
