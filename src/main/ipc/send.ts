import type { IpcEventArgs, IpcEventChannel } from '@preload/ipc-contract'
import type { WebContents } from 'electron'
import { BrowserWindow } from 'electron'

/** 类型化事件发送；通道与参数由 IpcEventMap 约束，webContents 销毁后静默跳过。 */
export function sendIpc<Channel extends IpcEventChannel>(
  sender: WebContents,
  channel: Channel,
  ...args: IpcEventArgs<Channel>
): void {
  if (!sender.isDestroyed())
    sender.send(channel, ...args)
}

/**
 * 向所有窗口广播。用于「状态由主进程统一持有、每窗口各存一份镜像」的场景（任务注册表
 * ↔ 渲染端 stores/tasks.ts）：只回发起方的话，独立播放窗发起的任务，
 * 主窗口的下载页永远收不到状态变化。
 */
export function broadcastIpc<Channel extends IpcEventChannel>(
  channel: Channel,
  ...args: IpcEventArgs<Channel>
): void {
  for (const win of BrowserWindow.getAllWindows())
    sendIpc(win.webContents, channel, ...args)
}
