import type { TaskChannelPrefix } from '@preload/ipc-contract'
import type { TaskClaim, TaskSnapshot } from './task-registry'
import fs from 'node:fs'
import path from 'node:path'
import { ipcMain } from 'electron'
import { createMutex } from '../../common/concurrency'
import { ConfigStore } from '../config-store'
import { broadcastIpc } from '../ipc/send'
import { handleTraced } from '../ipc/trace'
import { log, warn } from '../logger'
import { isAllowedStreamUrl } from '../net/allowed-hosts'
import { FfmpegProcess, hasFfmpegSlot, isFfmpegShuttingDown, MAX_CONCURRENT_FFMPEG_TASKS, resolveFfmpegBinary } from './ffmpeg-process'
import { nextAvailablePath } from './output-path'
import { TaskRegistry } from './task-registry'
import { requestFreshTaskUrl } from './task-url-refresh'

/**
 * 启动临界区全局串行（下载 / 录制共用）：占用判定、槽位、文件名与进程登记必须原子完成。
 * 主窗口与独立播放窗是两个渲染进程，各自的去重只覆盖本窗口，并发 Start 会拿到同一 filePath、
 * 两个 ffmpeg 写同一个文件，并绕过 MAX_CONCURRENT_FFMPEG_TASKS。
 */
const startMutex = createMutex()

/** 临界区内的重试信号：停止指令刚在判定之后才到，交回外层在锁外等上一进程收尾 */
const RETRY = Symbol('retry')

interface FfmpegTaskConfig {
  /** IPC 通道名前缀，如 'downloadTask' / 'recordTask' */
  channelPrefix: TaskChannelPrefix
  logTag: string
  /** ffmpeg 输出参数（位于 '-c copy' 之后、输出文件之前） */
  ffmpegArgs: string[]
  /**
   * 断流自动续录：进程异常退出且用户未停止时，重开 ffmpeg 写新分段文件（延迟按次数翻倍）。
   * ffmpeg 自带的 -reconnect 只属于 http/https 协议，RTMP 会被静默忽略；HTTP 源重连后时间戳回退、
   * ffmpeg 持续丢包，产出坏文件——所以只能在主进程做分段续录。
   */
  resume?: { maxAttempts: number, delayMs: number }
}

/** 一个 liveId 从启动到终态的运行态：分段续录沿用同一份，进程事件与 stop 监听都挂在它上面 */
interface TaskRuntime {
  liveId: string
  /** 当前分段的源地址（续录时可能被最新地址替换） */
  url: string
  /** 用户期望的输出路径：分段序号从它派生 */
  intendedPath: string
  saveDir: string
  ffmpegPath: string
  startedAt: number
  /** 本任任务的占用凭据；进程构造后才登记，事件回调里判空即可（事件都在后续 tick 才来） */
  claim: TaskClaim | null
  /** 当前分段的进程；null 表示处在续录间隙 */
  activeProcess: FfmpegProcess | null
  resumeTimer: NodeJS.Timeout | null
  stopChannel: string
  stopListener: () => void
}

/**
 * 注册一组由 ffmpeg 承担的任务 IPC 通道：
 * `${prefix}Start`(invoke) / `${prefix}Progress|End|Error`(send) / `${prefix}Stop:${liveId}`(once) / `${prefix}List|Remove`(invoke)
 *
 * 目录/二进制校验、并发熔断、文件冲突与进程生命周期在这里串起来；细节分别在 ffmpeg-process.ts、
 * task-registry.ts、output-path.ts、task-url-refresh.ts。
 */
export function registerFfmpegTask(config: FfmpegTaskConfig): void {
  const { channelPrefix, logTag, ffmpegArgs, resume } = config
  const registry = new TaskRegistry()

  // 查询当前所有任务快照，供渲染端刷新后恢复列表
  handleTraced(`${channelPrefix}List`, () => registry.list())
  // 从快照表删除任务（对应渲染端移除卡片）
  handleTraced(`${channelPrefix}Remove`, (_event, liveId: string) => {
    registry.remove(liveId)
  })

  /** 终态：摘掉 stop 监听与续录定时器，按凭据释放占用并广播结果（凭据失效说明已被新任务接管，整条作废） */
  function finalize(runtime: TaskRuntime, outcome: { kind: 'finish' } | { kind: 'error', message: string }): void {
    const { liveId, claim } = runtime
    if (!claim || !registry.isCurrentClaim(liveId, claim))
      return
    ipcMain.removeListener(runtime.stopChannel, runtime.stopListener)
    if (runtime.resumeTimer) {
      clearTimeout(runtime.resumeTimer)
      runtime.resumeTimer = null
    }
    runtime.activeProcess = null
    if (outcome.kind === 'finish') {
      // 分段不在界面上展示，只在日志里留痕：一次任务可能对应多个文件
      log(`[${logTag}]spawn ffmpeg end`, liveId, claim.filePath)
      if (claim.attempts > 0)
        log(`[${logTag}]任务共 ${claim.attempts + 1} 段（续录 ${claim.attempts} 次），以上为末段`, liveId)
      registry.markFinish(liveId, claim)
      broadcastIpc(`${channelPrefix}End`, liveId, claim.filePath)
    }
    else {
      registry.markError(liveId, claim, outcome.message)
      broadcastIpc(`${channelPrefix}Error`, liveId, outcome.message)
    }
    registry.release(liveId, claim)
  }

  /** 起一段 ffmpeg（首段与续录共用）：登记占用、更新快照，返回 spawn 结果（成功才广播 Started） */
  function spawnSegment(runtime: TaskRuntime, url: string, filePath: string, isResume: boolean): Promise<string> {
    const { liveId } = runtime
    const proc = new FfmpegProcess({
      ffmpegPath: runtime.ffmpegPath,
      url,
      ffmpegArgs,
      filePath,
      handlers: {
        onProgress: time => broadcastIpc(`${channelPrefix}Progress`, liveId, time),
        onStderr: message => log(`[${logTag}]ffmpeg stderr(no match):`, message.trim()),
        onError: (err) => {
          // 旧分段的迟到回调、以及已被新任务接管的回调整条作废
          if (runtime.activeProcess !== proc)
            return
          runtime.activeProcess = null
          // spawn 失败是环境问题（ffmpeg 不可用 / 参数错误），续录救不回来，直接终态
          finalize(runtime, { kind: 'error', message: `[${logTag}]ffmpeg error: ${err.message}` })
        },
        onClose: (code, signal) => {
          if (runtime.activeProcess !== proc)
            return
          runtime.activeProcess = null
          const claim = runtime.claim
          if (!claim || !registry.isCurrentClaim(liveId, claim))
            return
          // 正常结束、用户停止后收尾都算 finish；异常退出在允许续录时先不广播失败
          if (code === 0 || signal === 'SIGINT' || claim.stopping) {
            finalize(runtime, { kind: 'finish' })
            return
          }
          if (canResume(runtime)) {
            scheduleResume(runtime, code, signal)
            return
          }
          // 走到这里说明续录救不回来（次数用尽 / 退出收尾中 / 未配置续录），退出码留痕便于区分断流与环境问题
          if (resume)
            warn(`[${logTag}]异常退出且不再续录`, liveId, `code=${code}`, `signal=${signal}`, `已续录 ${claim.attempts} 次`)
          finalize(runtime, { kind: 'error', message: `[${logTag}]ffmpeg exited with code ${code}` })
        },
      },
    })
    log(`[${logTag}]spawn ffmpeg start`, filePath)
    runtime.activeProcess = proc
    runtime.url = url
    if (isResume)
      registry.resumeClaim(runtime.claim!, filePath, proc.closePromise)
    else
      runtime.claim = registry.claim(liveId, filePath, proc.closePromise)
    // 记录任务快照（running），冲突保护可能已改用带序号的新文件名，快照以实际路径为准
    const snapshot: TaskSnapshot = {
      liveId,
      url,
      filename: path.basename(filePath),
      filePath,
      saveDirectory: runtime.saveDir,
      status: 'running',
      startedAt: runtime.startedAt,
    }
    registry.put(snapshot)

    // IPC 调用只表示 ffmpeg 已成功启动；任务结束由 End/Error 通道通知。
    // 「任务已登记」在 spawn 成功后才广播：spawn 失败时发起窗口会撤销占位卡片，
    // 若提前广播，其它窗口就会留下一张永不结束的幻影卡片。
    // 监听必须在这里同步挂好（error 下一 tick 就可能触发），但等它 settle 不能占着临界区，
    // 否则一个慢启动会拖住其它任务的启动。
    return new Promise<string>((resolve, reject) => {
      proc.child.once('spawn', () => {
        broadcastIpc(`${channelPrefix}Started`, snapshot)
        resolve(filePath)
      })
      proc.child.once('error', (err) => {
        reject(new Error(`[${logTag}]ffmpeg error: ${err.message}`))
      })
    })
  }

  function canResume(runtime: TaskRuntime): boolean {
    return !!resume
      && !isFfmpegShuttingDown()
      && !!runtime.claim
      && runtime.claim.attempts < resume.maxAttempts
  }

  /** 断流后延迟续录：占位保持（claim 不释放），期间同 liveId 的重复发起仍被拒绝、停止指令仍有效 */
  function scheduleResume(runtime: TaskRuntime, code: number | null, signal: string | null): void {
    const attempt = runtime.claim!.attempts + 1
    const delay = resume!.delayMs * 2 ** (attempt - 1)
    log(
      `[${logTag}]断流（code=${code} signal=${signal}），${delay}ms 后续录（第 ${attempt}/${resume!.maxAttempts} 次）`,
      runtime.liveId,
      runtime.claim!.filePath,
    )
    runtime.resumeTimer = setTimeout(() => {
      runtime.resumeTimer = null
      void resumeTask(runtime).catch((error) => {
        // 续录链异常也要把任务收尾，不能把 claim 留成永远 running 的僵尸
        warn(`[${logTag}]续录异常，任务收尾`, runtime.liveId, error)
        finalize(runtime, { kind: 'error', message: `[${logTag}]续录异常: ${error instanceof Error ? error.message : error}` })
      })
    }, delay)
    runtime.resumeTimer.unref?.()
  }

  async function resumeTask(runtime: TaskRuntime): Promise<void> {
    const { liveId, claim } = runtime
    if (!claim || !registry.isCurrentClaim(liveId, claim))
      return
    if (claim.stopping || isFfmpegShuttingDown()) {
      log(`[${logTag}]续录取消：${claim.stopping ? '用户已停止' : '应用退出收尾中'}`, liveId)
      finalize(runtime, { kind: 'finish' })
      return
    }
    // 锁外取最新地址：直播 RTMP 地址会随推流轮换，旧地址多半拉不到流；无人应答则退回原地址
    const fresh = await requestFreshTaskUrl(channelPrefix, liveId)
    if (!registry.isCurrentClaim(liveId, claim))
      return
    if (claim.stopping || isFfmpegShuttingDown()) {
      log(`[${logTag}]续录取消：${claim.stopping ? '等待地址期间用户已停止' : '应用退出收尾中'}`, liveId)
      finalize(runtime, { kind: 'finish' })
      return
    }
    // 渲染端回报直播已下播/已删除：不要把旧地址再拉起来，也不要把回放 VOD 当直播续录
    if (fresh === '') {
      log(`[${logTag}]续录取消：直播已结束`, liveId)
      finalize(runtime, { kind: 'finish' })
      return
    }
    await startMutex(async () => {
      if (!registry.isCurrentClaim(liveId, claim) || claim.stopping || runtime.activeProcess)
        return
      if (isFfmpegShuttingDown()) {
        log(`[${logTag}]续录取消：应用退出收尾中`, liveId)
        finalize(runtime, { kind: 'finish' })
        return
      }
      if (!hasFfmpegSlot()) {
        warn(`[${logTag}]续录失败：并发任务已达上限（${MAX_CONCURRENT_FFMPEG_TASKS}）`, liveId)
        finalize(runtime, { kind: 'error', message: `[${logTag}]续录失败：并发任务已达上限（${MAX_CONCURRENT_FFMPEG_TASKS}）` })
        return
      }
      // 新分段一律另起文件名：上一段可能已落盘，也可能还在写文件尾
      const filePath = nextAvailablePath(runtime.intendedPath, p => fs.existsSync(p) || registry.isPathClaimed(p))
      log(
        `[${logTag}]续录第 ${claim.attempts + 1} 段`,
        liveId,
        filePath,
        fresh ? '使用最新地址' : '无人应答，沿用原地址',
      )
      // 续录段的 spawn 结果没人等（invoke 早已返回），失败由 onError 收尾
      void spawnSegment(runtime, fresh ?? runtime.url, filePath, true).catch(err => warn(`[${logTag}]续录启动失败`, liveId, err))
    })
  }

  handleTraced(`${channelPrefix}Start`, async (_event, url: string, filename: string, liveId: string) => {
    if (isFfmpegShuttingDown())
      throw new Error('应用正在退出，无法启动新任务')
    // 输入地址白名单：url 直接交给 ffmpeg（-i），不经校验会形成 netRequest 之外的安全旁路
    if (!isAllowedStreamUrl(url))
      throw new Error(`任务源地址不在允许范围内: ${url}`)
    // 文件名校验：filename 由渲染进程直传，必须是纯文件名；含路径分隔符或 '..' 时 path.basename
    // 的归一化结果与它不一致，据此拒绝，防路径穿越
    if (path.basename(filename) !== filename || !filename || filename === '.' || filename === '..')
      throw new Error(`任务文件名不合法: ${filename}`)
    // 保存目录与 ffmpeg 二进制校验（无副作用，留在临界区外）
    const saveDir = ConfigStore.instance().getConfig('downloadDirectory')
    if (!fs.existsSync(saveDir))
      throw new Error('保存目录不存在')
    const ffmpegDir = ConfigStore.instance().getConfig('ffmpegDirectory')
    // 含 linux 系统 ffmpeg 回落，原因与文案由 resolveFfmpegBinary 给出
    const ffmpegPath = resolveFfmpegBinary(ffmpegDir)

    // 收尾等待必须留在临界区外：优雅停止到 SIGKILL 兜底最长 GRACEFUL_STOP_TIMEOUT_MS，进程卡死时
    // 更久；占着全局锁等会把其它任务、其它窗口的启动一起冻住。而 stop 监听不经锁，进锁后判定仍可能
    // 变成 stopping——那时松锁重来（RETRY），同样不在锁内等。
    for (;;) {
      if (isFfmpegShuttingDown())
        throw new Error('应用正在退出，无法启动新任务')
      const pending = registry.getClaim(liveId)
      if (pending?.stopping) {
        // 用户已停止、上一进程还在写文件尾：等它完全退出再覆盖同一文件
        await pending.close
        if (isFfmpegShuttingDown())
          throw new Error('应用正在退出，无法启动新任务')
        // 正常路径 onClose 已按凭据释放；仍挂在表上说明这次 close 不经过 onClose，
        // 就地处释放（凭据校验，不会误伤接任的新占用），否则下面的循环会原地空转
        registry.release(liveId, pending)
        continue
      }

      // 临界区：以下判定与登记一旦被 await 打断就会与并发的 Start 交错，故整体串行
      const attempt = await startMutex(async () => {
        if (isFfmpegShuttingDown())
          throw new Error('应用正在退出，无法启动新任务')
        const claim = registry.getClaim(liveId)
        if (claim) {
          // 进程还在跑、续录间隙占位未放、且无人请求停止 = 另一个窗口已发起同一任务；
          // 排队等它结束只会再起一个写同一文件的 ffmpeg
          if (!claim.stopping)
            throw new Error('该任务已在运行，请勿重复发起')
          return RETRY
        }
        // 全局并发熔断：达上限直接拒绝（错误经 IPC 抛回，use-tasks 用 ElMessage 展示）
        if (!hasFfmpegSlot()) {
          throw new Error(`下载/录制任务已达并发上限（${MAX_CONCURRENT_FFMPEG_TASKS}），请先停止或等待部分任务完成`)
        }
        // 文件冲突：仅「同一任务重启」允许覆盖自己上次的文件；其余任何冲突（如同分钟内对同一成员重复
        // 发起下载）一律追加序号，杜绝静默覆盖已下载内容。在跑的进程落盘前磁盘上查不到，必须并入占用表；
        // 自己上次的路径若已被别的任务占用（文件被删后被别人抢到同名），同样不能覆盖
        const intendedPath = path.join(saveDir, filename)
        const canReuseOwnFile = registry.get(liveId)?.filePath === intendedPath && !registry.isPathClaimed(intendedPath)
        const filePath = canReuseOwnFile
          ? intendedPath
          : nextAvailablePath(intendedPath, p => fs.existsSync(p) || registry.isPathClaimed(p))
        if (filePath !== intendedPath)
          log(`[${logTag}]目标文件已存在，自动改用新文件名`, filePath)

        // 任务状态事件一律**广播**给全部窗口：列表镜像在各窗口各一份（见 stores/tasks.ts），Progress
        // 若只回发起方，主窗口时长会永远为空。不节流：并发上限 5、报文几十字节。
        // stop：向 stdin 写 'q' 优雅退出；监听在终态才摘除（续录会跨分段），once 保证一条停止即结束。
        const runtime: TaskRuntime = {
          liveId,
          url,
          intendedPath,
          saveDir,
          ffmpegPath,
          startedAt: Date.now(),
          claim: null,
          activeProcess: null,
          resumeTimer: null,
          stopChannel: `${channelPrefix}Stop:${liveId}`,
          stopListener: () => {},
        }
        runtime.stopListener = () => {
          const own = runtime.claim
          // 凭据已失效（同 liveId 已被新任务接管）：这条迟到的停止指令不属于当前任务
          if (!own || !registry.isCurrentClaim(liveId, own))
            return
          // 先记停止再判进程：进程已在退出（running 为 false）时也要放行后续重启的等待
          registry.markStopping(liveId, own)
          if (runtime.resumeTimer) {
            clearTimeout(runtime.resumeTimer)
            runtime.resumeTimer = null
          }
          const proc = runtime.activeProcess
          if (!proc) {
            // 续录间隙没有进程在跑：就地收尾，否则任务会一直挂着
            finalize(runtime, { kind: 'finish' })
            return
          }
          if (!proc.running)
            return
          if (proc.gracefulStop())
            log(`[${logTag}]task stopped by user (graceful)`, liveId)
          else
            warn(`[${logTag}]graceful stop failed, fallback to kill`, liveId)
        }
        const started = spawnSegment(runtime, url, filePath, false)
        ipcMain.once(runtime.stopChannel, runtime.stopListener)
        return { started }
      })
      if (attempt === RETRY)
        continue
      return attempt.started
    }
  })
}

// downloadTask / recordTask 的具体配置与注册在 ipc/register-task-ipc.ts。
// 本模块只提供通用工厂，注册由 registerTaskIPC() 显式调用。
