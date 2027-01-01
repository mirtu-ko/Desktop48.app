/// <reference types="vite/client" />
import type { PocketChatroomDevSession, PocketDanmakuCaptureDevState, PocketDanmakuDevInjectResult } from '@common/pocket-danmaku-dev'
import type { RoomQChatHistoryPage, RoomQChatHistoryQuery } from '@common/room-qchat-history-dev'
import type { PocketLiveAlert } from '@preload/ipc-contract'

declare global {
  interface Window {
    /** 仅开发模式由 preload 注入的调试桥（生产构建不存在） */
    __desktop48Dev?: {
      pocketAlertTest: (userId?: number, kind?: 'room' | 'small') => Promise<boolean>
      pocketLiveAlertTest: (live: PocketLiveAlert) => Promise<boolean>
      pocketTokenShortcut: string
      copyPocketToken: () => Promise<{ ok: boolean, reason?: string }>
      /** 主进程在册的口袋聊天室会话快照（含独立播放窗里建立的会话） */
      pocketDanmakuSessions: () => Promise<PocketChatroomDevSession[]>
      /** 向在册会话注入伪造原始报文（只走本地归一与下发，不向服务端发送） */
      injectPocketDanmakuRaw: (raw: Record<string, unknown>, chatroomId?: string) => Promise<PocketDanmakuDevInjectResult>
      /** 读取主进程当前的口袋聊天室原始报文抓包状态 */
      pocketDanmakuCapture: () => Promise<PocketDanmakuCaptureDevState>
      /** 运行时开关口袋聊天室原始报文落盘抓包 */
      setPocketDanmakuCapture: (enabled: boolean) => Promise<PocketDanmakuCaptureDevState>
      /** 获取或切换主进程的房间详细日志 */
      roomTrace: (enabled?: boolean) => Promise<boolean>
      /** 开发调试：小房间 QChat 24/16 历史只读预览（不解除门禁、不允许写入） */
      roomQChatHistory: (query: RoomQChatHistoryQuery) => Promise<RoomQChatHistoryPage>
    }
  }
}
