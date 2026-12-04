/** 应用更新 IPC：只接线，状态机在 main/updater/engine.ts */
import { checkForUpdates, dismissUpdateNotice, downloadUpdate, getAppVersion, getUpdaterState, installUpdate } from '../updater'
import { handleTraced } from './trace'

export function registerUpdaterIPC(): void {
  handleTraced('getAppVersion', () => getAppVersion())

  handleTraced('updaterGetState', () => getUpdaterState())

  // 渲染端只发起用户主动检查；启动检查由 main/updater/index.ts 调度
  handleTraced('updaterCheck', () => checkForUpdates())

  handleTraced('updaterDownload', () => downloadUpdate())

  handleTraced('updaterInstall', () => installUpdate())

  handleTraced('updaterDismiss', () => dismissUpdateNotice())
}
