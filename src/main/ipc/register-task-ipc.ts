/**
 * 下载 / 录制任务通道组注册。
 *
 * 通用任务机制（并发熔断、文件冲突保护、进程生命周期编排、断流续录）在 ffmpeg/register-ffmpeg-task.ts，
 * 这里只声明存在哪两组任务通道及其 ffmpeg 输出参数差异；新增任务类型在此追加一组配置即可。
 */
import { registerFfmpegTask } from '../ffmpeg/register-ffmpeg-task'
import { registerTaskUrlSupply } from '../ffmpeg/task-url-refresh'

export function registerTaskIPC(): void {
  // 下载任务：HLS TS → MP4
  // -bsf:a aac_adtstoasc: HLS 的 AAC 是 ADTS，MP4 需要 ASC，必须转封装
  // -movflags +faststart: 结束时把 moov atom 挪到文件头，播放器可立即打开
  registerFfmpegTask({
    channelPrefix: 'downloadTask',
    logTag: 'downloadTask',
    ffmpegArgs: ['-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart'],
  })

  // 录制任务：RTMP/HTTP 流 → FLV 文件
  // 断流续录只能在主进程做：ffmpeg 的 -reconnect 只属于 http/https 协议，RTMP 会被静默忽略；
  // HTTP 源重连后时间戳回退、ffmpeg 持续丢包，产出坏文件。续录 = 重开 ffmpeg 写新分段文件，
  // 每次重试前向渲染端要最新 RTMP 地址（地址随推流轮换，旧地址多半拉不到流）。
  // 音频重编码同播放链路：48 官方 RTMP 的 AAC 缺 AudioSpecificConfig，-c copy 会录出
  // 只有 `af 00` 空序列头的无声 FLV；写在通用 -c copy 之后覆盖音频流即可。
  registerFfmpegTask({
    channelPrefix: 'recordTask',
    logTag: 'record.ts',
    ffmpegArgs: ['-c:a', 'aac', '-b:a', '64k', '-f', 'flv'],
    resume: { maxAttempts: 3, delayMs: 2000 },
  })
  registerTaskUrlSupply('recordTask')
}
