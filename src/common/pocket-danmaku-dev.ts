/**
 * 口袋聊天室调试（设置 → 开发「模拟口袋聊天室推送」）共用类型。
 *
 * 会话表在主进程（`src/main/pocket48/pocket-danmaku.ts`）持有：真实会话建在独立播放窗的
 * WebContents 下，设置页所在主窗口的渲染层看不到它。因此会话枚举与报文注入必须经
 * dev-only IPC 走主进程，请求 / 响应类型放这里供主进程、preload、渲染层共同引用。
 */
import type { PocketDanmakuStatus } from '@preload/ipc-contract'

/** 主进程在册聊天室会话快照 */
export interface PocketChatroomDevSession {
  chatroomId: string
  liveId: string
  status: PocketDanmakuStatus
  subscribers: number
}

export interface PocketDanmakuDevInjectResult {
  ok: boolean
  message: string
}

/** 口袋聊天室原始报文抓包状态（主进程写入系统临时目录的 ndjson） */
export interface PocketDanmakuCaptureDevState {
  enabled: boolean
  file: string
}
