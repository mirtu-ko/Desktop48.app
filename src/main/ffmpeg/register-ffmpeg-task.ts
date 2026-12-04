import type { TaskChannelPrefix } from '@preload/ipc-contract'
import type { TaskSnapshot } from './task-registry'
import fs from 'node:fs'
import path from 'node:path'
import { ipcMain } from 'electron'
import { ConfigStore } from '../config-store'
import { broadcastIpc } from '../ipc/send'
import { handleTraced } from '../ipc/trace'
import { log, warn } from '../logger'
import { isAllowedStreamUrl } from '../net/allowed-hosts'
import { FfmpegProcess, hasFfmpegSlot, MAX_CONCURRENT_FFMPEG_TASKS, resolveFfmpegBinary } from './ffmpeg-process'
import { nextAvailablePath } from './output-path'
import { TaskRegistry } from './task-registry'

interface FfmpegTaskConfig {
  /** IPC 通道名前缀，如 'downloadTask' / 'recordTask' */
  channelPrefix: TaskChannelPrefix
  logTag: string
  /** ffmpeg 输出参数（位于 '-c copy' 之后、输出文件之前） */
  ffmpegArgs: string[]
}

/**
 * 注册一组由 ffmpeg 承担的任务 IPC 通道：
 * `${prefix}Start`(invoke) / `${prefix}Progress|End|Error`(send) / `${prefix}Stop:${liveId}`(once) / `${prefix}List|Remove`(invoke)
 *
 * 目录/二进制校验、并发熔断、文件冲突与进程生命周期在这里串起来；细节分别在 ffmpeg-process.ts、
 * task-registry.ts、output-path.ts。
 */
export function registerFfmpegTask(config: FfmpegTaskConfig): void {
  const { channelPrefix, logTag, ffmpegArgs } = config
  const registry = new TaskRegistry()

  // 查询当前所有任务快照，供渲染端刷新后恢复列表
  handleTraced(`${channelPrefix}List`, () => registry.list())
  // 从快照表删除任务（对应渲染端移除卡片）
  handleTraced(`${channelPrefix}Remove`, (_event, liveId: string) => {
    registry.remove(liveId)
  })

  handleTraced(`${channelPrefix}Start`, async (_event, url: string, filename: string, liveId: string) => {
    // 输入地址白名单：url 直接交给 ffmpeg（-i），不经校验会形成 netRequest 之外的安全旁路
    if (!isAllowedStreamUrl(url))
      throw new Error(`任务源地址不在允许范围内: ${url}`)
    // 文件名校验：filename 由渲染进程直传，必须是纯文件名；含路径分隔符或 '..' 时 path.basename
    // 的归一化结果与它不一致，据此拒绝，防路径穿越
    if (path.basename(filename) !== filename || !filename || filename === '.' || filename === '..')
      throw new Error(`任务文件名不合法: ${filename}`)
    // 保存目录与 ffmpeg 二进制校验
    const saveDir = ConfigStore.instance().getConfig('downloadDirectory')
    if (!fs.existsSync(saveDir))
      throw new Error('保存目录不存在')
    const ffmpegDir = ConfigStore.instance().getConfig('ffmpegDirectory')
    // 含 linux 系统 ffmpeg 回落，原因与文案由 resolveFfmpegBinary 给出
    const ffmpegPath = resolveFfmpegBinary(ffmpegDir)
    // 全局并发熔断：达上限直接拒绝（错误经 IPC 抛回，use-tasks 用 ElMessage 展示）
    if (!hasFfmpegSlot()) {
      throw new Error(`下载/录制任务已达并发上限（${MAX_CONCURRENT_FFMPEG_TASKS}），请先停止或等待部分任务完成`)
    }
    // 文件冲突：仅「同一任务重启」允许覆盖自己上次的文件；其余任何冲突（如同分钟内对同一成员重复
    // 发起下载）一律追加序号，杜绝静默覆盖已下载内容
    const intendedPath = path.join(saveDir, filename)
    const isRestartOfSameTask = registry.get(liveId)?.filePath === intendedPath
    const filePath = isRestartOfSameTask
      ? intendedPath
      : nextAvailablePath(intendedPath, p => fs.existsSync(p))
    if (filePath !== intendedPath)
      log(`[${logTag}]目标文件已存在，自动改用新文件名`, filePath)
    // 同一 liveId 上一进程可能仍在优雅退出（写文件尾），等待其完全退出后再启动
    await registry.waitForClose(liveId)

    // 任务状态事件一律**广播**给全部窗口：列表镜像在各窗口各一份（见 stores/tasks.ts），Progress
    // 若只回发起方，主窗口时长会永远为空。不节流：并发上限 5、报文几十字节。
    // stop：向 stdin 写 'q' 优雅退出；once 监听器在 close 时移除，避免同 liveId 重启累积；
    // 先于 proc 声明，onClose 回调需要引用它们。
    const stopChannel = `${channelPrefix}Stop:${liveId}`
    let activeProcess: FfmpegProcess | null = null
    const stopListener = () => {
      const proc = activeProcess
      if (!proc?.running)
        return
      if (proc.gracefulStop())
        log(`[${logTag}]task stopped by user (graceful)`, liveId)
      else
        warn(`[${logTag}]graceful stop failed, fallback to kill`, liveId)
    }
    const proc = new FfmpegProcess({
      ffmpegPath,
      url,
      ffmpegArgs,
      filePath,
      handlers: {
        onProgress: time => broadcastIpc(`${channelPrefix}Progress`, liveId, time),
        onStderr: message => log(`[${logTag}]ffmpeg stderr(no match):`, message.trim()),
        onError: (err) => {
          const errMsg = `[${logTag}]ffmpeg error: ${err.message}`
          registry.clearClose(liveId)
          registry.markError(liveId, errMsg)
          broadcastIpc(`${channelPrefix}Error`, liveId, errMsg)
        },
        onClose: (code, signal) => {
          ipcMain.removeListener(stopChannel, stopListener)
          registry.clearClose(liveId)
          // 正常结束（含用户 stop，SIGINT）记为 finish，异常退出记为 error
          if (code === 0 || signal === 'SIGINT') {
            log(`[${logTag}]spawn ffmpeg end`, liveId, filePath)
            registry.markFinish(liveId)
            broadcastIpc(`${channelPrefix}End`, liveId, filePath)
          }
          else {
            const errMsg = `[${logTag}]ffmpeg exited with code ${code}`
            registry.markError(liveId, errMsg)
            broadcastIpc(`${channelPrefix}Error`, liveId, errMsg)
          }
        },
      },
    })
    log(`[${logTag}]spawn ffmpeg start`, filePath)
    registry.registerClose(liveId, proc.closePromise)
    activeProcess = proc
    // 记录任务快照（running），冲突保护可能已改用带序号的新文件名，快照以实际路径为准
    const snapshot: TaskSnapshot = {
      liveId,
      url,
      filename: path.basename(filePath),
      filePath,
      saveDirectory: saveDir,
      status: 'running',
      startedAt: Date.now(),
    }
    registry.put(snapshot)

    ipcMain.once(stopChannel, stopListener)

    // IPC 调用只表示 ffmpeg 已成功启动；任务结束由 End/Error 通道通知。
    // 「任务已登记」在 spawn 成功后才广播：spawn 失败时发起窗口会撤销占位卡片，
    // 若提前广播，其它窗口就会留下一张永不结束的幻影卡片。
    return new Promise<string>((resolve, reject) => {
      proc.child.once('spawn', () => {
        broadcastIpc(`${channelPrefix}Started`, snapshot)
        resolve(filePath)
      })
      proc.child.once('error', (err) => {
        reject(new Error(`[${logTag}]ffmpeg error: ${err.message}`))
      })
    })
  })
}

// downloadTask / recordTask 的具体配置与注册在 ipc/register-task-ipc.ts。
// 本模块只提供通用工厂，注册由 registerTaskIPC() 显式调用。
