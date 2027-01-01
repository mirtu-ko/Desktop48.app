/**
 * 全部 IPC 通道的唯一注册入口：新域在此追加一行，不在业务模块里散落 ipcMain.handle。
 * 通道清单三处同步：ipc-contract.d.ts、preload/index.ts、register-*-ipc.ts，漏一处即 typecheck 报错。
 */
import { registerDevPocketDanmakuIPC } from '../dev/pocket-danmaku-debug'
import { registerDevRoomQChatHistoryIPC } from '../dev/room-qchat-history'
import { registerDevRoomTraceIPC } from '../dev/room-trace'
import { registerDevTokenDebugIPC } from '../dev/token-debug'
import { registerFfmpegDownloadIPC } from '../ffmpeg/ffmpeg-download'
import { roomFollowsChanged } from '../pocket48/pocket-unread'
import { registerRoomAlbumDownloadIPC } from '../pocket48/room-album-download'
import { registerAlbumFavoritesIPC } from './register-album-favorites-ipc'
import { registerConfigIPC } from './register-config-ipc'
import { registerDanmakuIPC } from './register-danmaku-ipc'
import { registerDatabaseIPC } from './register-database-ipc'
import { registerFloatWindowIPC } from './register-float-window-ipc'
import { registerPocketIPC } from './register-pocket-ipc'
import { registerStreamIPC } from './register-stream-ipc'
import { registerSystemIPC } from './register-system-ipc'
import { registerTaskIPC } from './register-task-ipc'
import { registerUpdaterIPC } from './register-updater-ipc'
import { registerWindowIPC } from './register-window-ipc'

export function registerAllIPC(testAlert: Parameters<typeof registerPocketIPC>[0]): void {
  registerConfigIPC()
  registerDatabaseIPC(roomFollowsChanged)
  registerAlbumFavoritesIPC()
  registerWindowIPC()
  registerSystemIPC()
  registerStreamIPC()
  registerDanmakuIPC()
  registerPocketIPC(testAlert)
  registerRoomAlbumDownloadIPC()
  registerFloatWindowIPC()
  registerTaskIPC()
  registerFfmpegDownloadIPC()
  registerUpdaterIPC()
  registerDevTokenDebugIPC()
  registerDevPocketDanmakuIPC()
  registerDevRoomQChatHistoryIPC()
  registerDevRoomTraceIPC()
}
