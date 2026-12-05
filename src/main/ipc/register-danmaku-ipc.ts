/**
 * B 站弹幕 IPC 通道注册：只接线，连接与订阅状态归 main/bilibili/danmaku-session.ts。
 */
import { handleDanmakuStart, handleDanmakuStop } from '../bilibili/danmaku-session'
import { getBilibiliRoomInfos } from '../bilibili/room-info'
import { handleTraced } from './trace'

export function registerDanmakuIPC(): void {
  handleTraced('danmakuStart', (event, roomId: number) =>
    handleDanmakuStart(roomId, event.sender))
  handleTraced('danmakuStop', (event, roomId: number) =>
    handleDanmakuStop(roomId, event.sender))
  // 房间信息：渲染层以实时标题 + 开播态裁决该不该接这间房的弹幕；force 供重试路径绕过缓存
  handleTraced('bilibiliRoomInfos', (_event, force?: boolean) => getBilibiliRoomInfos(force))
}
