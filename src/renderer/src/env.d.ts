/// <reference types="vite/client" />
import type { PocketChatroomDevSession, PocketDanmakuCaptureDevState, PocketDanmakuDevInjectResult } from '@common/pocket-danmaku-dev'

declare global {
  interface Window {
    /** 仅开发模式由 preload 注入的调试桥（生产构建不存在） */
    __desktop48Dev?: {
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
    }
  }
}
