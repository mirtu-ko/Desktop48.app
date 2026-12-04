/**
 * 下载 / 录制任务通道组注册。
 *
 * 通用任务机制（并发熔断、文件冲突保护、进程生命周期编排）在 ffmpeg/register-ffmpeg-task.ts，
 * 这里只声明存在哪两组任务通道及其 ffmpeg 输出参数差异；新增任务类型在此追加一组配置即可。
 */
import { registerFfmpegTask } from '../ffmpeg/register-ffmpeg-task'

export function registerTaskIPC(): void {
  // 下载任务：HLS TS → MP4
  // -bsf:a aac_adtstoasc: HLS 的 AAC 是 ADTS，MP4 需要 ASC，必须转封装
  // -movflags +faststart: 结束时把 moov atom 挪到文件头，播放器可立即打开
  registerFfmpegTask({
    channelPrefix: 'downloadTask',
    logTag: 'downloadTask',
    ffmpegArgs: ['-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart'],
  })

  // 录制任务：RTMP/HTTP 流 → FLV 文件，断线重连可追加
  // -reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 2
  registerFfmpegTask({
    channelPrefix: 'recordTask',
    logTag: 'record.ts',
    ffmpegArgs: ['-f', 'flv'],
  })
}
