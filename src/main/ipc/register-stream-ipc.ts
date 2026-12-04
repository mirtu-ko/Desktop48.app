/**
 * 直播播放 IPC 通道注册：会话与 FFmpeg 转流进程的生命周期归 stream.ts，这里只接线。
 * 注意：createLiveStream 只登记会话并返回本地播放地址，真正的 FFmpeg 拉流由
 * http-server.ts 在播放器发起 HTTP 请求时才触发（拉流即占用端口与进程）。
 */
import { handleCreateLiveStream, handleStopLiveStream } from '../stream'
import { handleTraced } from './trace'

export function registerStreamIPC(): void {
  handleTraced('createLiveStream', (_event, rtmpUrl: string, liveId: string) =>
    handleCreateLiveStream(rtmpUrl, liveId))
  handleTraced('stopLiveStream', (_event, liveId: string) =>
    handleStopLiveStream(liveId))
}
