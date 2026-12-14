import type { TaskSnapshot } from '../src/main/ffmpeg/task-registry'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 任务启动临界区的并发契约（register-ffmpeg-task.ts）：
 * 主窗口与独立播放窗是两个渲染进程，去重只覆盖本窗口——并发 Start 必须由主进程串行化。
 */

interface FakeProcess {
  child: EventEmitter
  closePromise: Promise<void>
  running: boolean
  options: { url: string, filePath: string, handlers: { onClose?: (code: number | null, signal: string | null) => void } }
  gracefulStop: () => boolean
}

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  stopListeners: new Map<string, () => void>(),
  config: { downloadDirectory: '', ffmpegDirectory: '/ffmpeg' },
  processes: [] as FakeProcess[],
  maxTasks: 5,
  shuttingDown: false,
  broadcasts: [] as Array<[string, ...unknown[]]>,
}))

vi.mock('electron', () => ({
  ipcMain: {
    once: (channel: string, listener: () => void) => h.stopListeners.set(channel, listener),
    removeListener: (channel: string) => h.stopListeners.delete(channel),
  },
}))
vi.mock('../src/main/ipc/trace', () => ({
  handleTraced: (channel: string, handler: (...args: any[]) => any) => h.handlers.set(channel, handler),
}))
vi.mock('../src/main/ipc/send', () => ({
  broadcastIpc: (channel: string, ...args: unknown[]) => h.broadcasts.push([channel, ...args]),
}))
vi.mock('../src/main/logger', () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('../src/main/config-store', () => ({
  ConfigStore: { instance: () => ({ getConfig: (key: string) => (h.config as Record<string, string>)[key] }) },
}))
vi.mock('../src/main/ffmpeg/ffmpeg-process', () => {
  class FakeFfmpegProcess {
    child = new EventEmitter()
    closePromise: Promise<void>
    running = true
    constructor(public options: any) {
      h.processes.push(this)
      // 与真实实现同序：closePromise 的 resolve 先于 handlers.onClose
      this.closePromise = new Promise<void>((resolve) => {
        this.child.once('close', () => {
          this.running = false
          resolve()
        })
      })
      this.child.on('close', (code: number | null, signal: string | null) => {
        this.options.handlers?.onClose?.(code, signal)
      })
      // 与真实实现同序：spawn 失败也要走 onError（释放占用），且不再占并发槽
      this.child.once('error', (err: Error) => {
        this.running = false
        this.options.handlers?.onError?.(err)
      })
    }

    gracefulStop() {
      return true
    }
  }
  return {
    FfmpegProcess: FakeFfmpegProcess,
    MAX_CONCURRENT_FFMPEG_TASKS: 5,
    hasFfmpegSlot: () => h.processes.filter(proc => proc.running).length < h.maxTasks,
    isFfmpegShuttingDown: () => h.shuttingDown,
    resolveFfmpegBinary: () => '/ffmpeg/ffmpeg',
  }
})

const { registerFfmpegTask } = await import('../src/main/ffmpeg/register-ffmpeg-task')
const { registerTaskUrlSupply } = await import('../src/main/ffmpeg/task-url-refresh')

let saveDir = ''

function start(liveId: string, filename: string, url = 'rtmp://live.48.cn/live/x') {
  return h.handlers.get('recordTaskStart')!(null, url, filename, liveId) as Promise<string>
}

/** 预期启动被拒绝：立即挂上处理器（避免未处理拒绝），成功则抛错让用例失败 */
function startFailure(promise: Promise<string>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error('预期启动被拒绝，实际成功了')
    },
    (error: unknown) => error as Error,
  )
}

/** 把已登记的进程推进到 spawn 成功，让 Start 的 invoke 返回 */
function emitSpawn(index: number) {
  h.processes[index].child.emit('spawn')
}

beforeEach(() => {
  h.handlers.clear()
  h.stopListeners.clear()
  h.processes.length = 0
  h.broadcasts.length = 0
  h.maxTasks = 5
  h.shuttingDown = false
  saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-task-'))
  h.config.downloadDirectory = saveDir
  registerFfmpegTask({ channelPrefix: 'recordTask', logTag: 'record', ffmpegArgs: ['-f', 'flv'] })
  registerTaskUrlSupply('recordTask')
})

afterEach(() => {
  fs.rmSync(saveDir, { recursive: true, force: true })
})

describe('任务启动临界区', () => {
  it('同一 liveId 并发发起（跨窗口）：只起一个进程，后到的被拒绝', async () => {
    const first = start('live-1', '甲.flv')
    const second = startFailure(start('live-1', '甲.flv'))
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)

    await expect(first).resolves.toBe(path.join(saveDir, '甲.flv'))
    expect(await second).toBeInstanceOf(Error)
    expect((await second).message).toContain('该任务已在运行')
    expect(h.processes).toHaveLength(1)
  })

  it('不同 liveId 并发且同名文件：各拿各的路径，不会两个 ffmpeg 写同一个文件', async () => {
    const first = start('live-1', '甲.flv')
    const second = start('live-2', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(0)
    emitSpawn(1)

    const paths = await Promise.all([first, second])
    expect(new Set(paths).size).toBe(2)
    expect(paths).toContain(path.join(saveDir, '甲.flv'))
    expect(paths).toContain(path.join(saveDir, '甲 (2).flv'))
    // 落盘前磁盘上还没有文件，占用表必须拦住第二次
    expect(fs.existsSync(path.join(saveDir, '甲.flv'))).toBe(false)
  })

  it('并发不会绕过并发上限：只剩一个余量时恰好成功一个', async () => {
    h.maxTasks = 1
    const first = start('live-1', '甲.flv')
    const second = startFailure(start('live-2', '乙.flv'))
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)

    await expect(first).resolves.toBe(path.join(saveDir, '甲.flv'))
    expect((await second).message).toContain('并发上限')
    expect(h.processes).toHaveLength(1)
  })

  it('应用退出收尾中拒绝新的 Start', async () => {
    h.shuttingDown = true

    const failure = await startFailure(start('live-1', '甲.flv'))

    expect(failure.message).toContain('应用正在退出')
    expect(h.processes).toHaveLength(0)
  })

  it('用户停止后立刻重启：等上一进程写完文件尾，再覆盖同一文件', async () => {
    const first = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)
    await first

    // 停止指令已下达，但进程还在收尾
    h.stopListeners.get('recordTaskStop:live-1')!()
    const restarted = start('live-1', '甲.flv')
    await Promise.resolve()
    expect(h.processes).toHaveLength(1)

    h.processes[0].child.emit('close', 0, 'SIGINT')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)
    await expect(restarted).resolves.toBe(path.join(saveDir, '甲.flv'))
  })

  it('等上一进程收尾时不占全局锁：其它任务照常启动', async () => {
    const first = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)
    await first

    // 停止已下达、旧进程还在写文件尾：live-1 的重启在锁外等
    h.stopListeners.get('recordTaskStop:live-1')!()
    const restarted = start('live-1', '甲.flv')
    await Promise.resolve()
    expect(h.processes).toHaveLength(1)

    // 另一个窗口发起的无关任务不能被这条等待拖住
    const other = start('live-2', '乙.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)
    await expect(other).resolves.toBe(path.join(saveDir, '乙.flv'))

    h.processes[0].child.emit('close', 0, 'SIGINT')
    await vi.waitFor(() => expect(h.processes).toHaveLength(3))
    emitSpawn(2)
    await expect(restarted).resolves.toBe(path.join(saveDir, '甲.flv'))
  })

  it('退出发生在等待旧进程收尾期间：不再启动接任任务', async () => {
    const first = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)
    await first

    h.stopListeners.get('recordTaskStop:live-1')!()
    const restarted = startFailure(start('live-1', '甲.flv'))
    h.shuttingDown = true
    h.processes[0].child.emit('close', 0, 'SIGINT')

    expect((await restarted).message).toContain('应用正在退出')
    expect(h.processes).toHaveLength(1)
  })

  it('用户停止后并发重启两次：只起一个进程，后到的被拒绝', async () => {
    const first = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)
    await first

    // 停止已下达、旧进程还在收尾：两次重启都会卡在「等上一进程退出」上
    h.stopListeners.get('recordTaskStop:live-1')!()
    const restartA = start('live-1', '甲.flv')
    const restartB = startFailure(start('live-1', '甲.flv'))

    h.processes[0].child.emit('close', 0, 'SIGINT')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)

    await expect(restartA).resolves.toBe(path.join(saveDir, '甲.flv'))
    expect((await restartB).message).toContain('该任务已在运行')
    expect(h.processes).toHaveLength(2)
  })

  it('自己上次的路径已被别的任务占用时，重启也必须改名', async () => {
    const first = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)
    await first
    h.processes[0].child.emit('close', 0, null)

    // live-1 已结束、文件被删；live-2 抢到同名路径
    const other = start('live-2', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)
    await expect(other).resolves.toBe(path.join(saveDir, '甲.flv'))

    const restart = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(3))
    emitSpawn(2)
    await expect(restart).resolves.toBe(path.join(saveDir, '甲 (2).flv'))
  })

  it('进程自行结束后同一 liveId 可再次发起', async () => {
    const first = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)
    await first
    h.processes[0].child.emit('close', 0, null)

    const again = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)
    await expect(again).resolves.toBe(path.join(saveDir, '甲.flv'))
  })

  it('spawn 失败会释放占用，不会把该 liveId 永久锁死', async () => {
    const first = startFailure(start('live-1', '甲.flv'))
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    h.processes[0].child.emit('error', new Error('spawn ENOENT'))
    expect((await first).message).toContain('spawn ENOENT')

    const again = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)
    await expect(again).resolves.toBe(path.join(saveDir, '甲.flv'))
  })

  it('spawn 失败后迟到的 close 不会误伤接任的新任务', async () => {
    const first = startFailure(start('live-1', '甲.flv'))
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    h.processes[0].child.emit('error', new Error('spawn ENOENT'))
    expect((await first).message).toContain('spawn ENOENT')

    const again = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)
    await expect(again).resolves.toBe(path.join(saveDir, '甲.flv'))

    // 旧进程的 close 迟到：不能把新任务标成 error，也不能放走它的占用
    h.processes[0].child.emit('close', 1, null)
    const snapshots = h.handlers.get('recordTaskList')!() as TaskSnapshot[]
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0].status).toBe('running')
    expect((await startFailure(start('live-1', '甲.flv'))).message).toContain('该任务已在运行')
  })

  it('快照登记的是实际落盘路径（冲突改名的任务）', async () => {
    const first = start('live-1', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(1))
    emitSpawn(0)
    await first
    const second = start('live-2', '甲.flv')
    await vi.waitFor(() => expect(h.processes).toHaveLength(2))
    emitSpawn(1)
    await second

    const snapshots = h.handlers.get('recordTaskList')!() as TaskSnapshot[]
    expect(snapshots.map(s => s.filePath).sort()).toEqual([
      path.join(saveDir, '甲 (2).flv'),
      path.join(saveDir, '甲.flv'),
    ].sort())
  })
})

describe('断流自动续录', () => {
  const RESUME = { maxAttempts: 2, delayMs: 100 }
  const ORIGINAL_URL = 'rtmp://live.48.cn/live/x'

  beforeEach(() => {
    vi.useFakeTimers()
    registerFfmpegTask({ channelPrefix: 'recordTask', logTag: 'record', ffmpegArgs: ['-f', 'flv'], resume: RESUME })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function startFirst() {
    const first = start('live-1', '甲.flv', ORIGINAL_URL)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.processes).toHaveLength(1)
    emitSpawn(0)
    await first
  }

  function supplyUrl(url: string) {
    h.handlers.get('recordTaskSupplyUrl')!(null, 'live-1', url)
  }

  function channels(): string[] {
    return h.broadcasts.map(([channel]) => channel)
  }

  it('异常退出后续录：用渲染端回填的最新地址，写新分段文件，且期间不广播失败', async () => {
    await startFirst()
    h.processes[0].child.emit('close', 1, null)
    expect(channels()).not.toContain('recordTaskError')

    await vi.advanceTimersByTimeAsync(RESUME.delayMs)
    expect(channels()).toContain('recordTaskNeedUrl')
    supplyUrl('rtmp://live.48.cn/live/new')
    await vi.advanceTimersByTimeAsync(0)

    expect(h.processes).toHaveLength(2)
    expect(h.processes[1].options.url).toBe('rtmp://live.48.cn/live/new')
    expect(h.processes[1].options.filePath).toBe(path.join(saveDir, '甲 (2).flv'))
  })

  it('无人回填地址：超时后退回原地址续录', async () => {
    await startFirst()
    h.processes[0].child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(RESUME.delayMs + 3000 + 10)

    expect(h.processes).toHaveLength(2)
    expect(h.processes[1].options.url).toBe(ORIGINAL_URL)
  })

  it('续录次数用尽：广播失败并释放占用，可再次发起', async () => {
    await startFirst()
    for (const [index, delay] of [[0, RESUME.delayMs], [1, RESUME.delayMs * 2]] as const) {
      h.processes[index].child.emit('close', 1, null)
      await vi.advanceTimersByTimeAsync(delay)
      supplyUrl(`rtmp://live.48.cn/live/new${index}`)
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(h.processes).toHaveLength(3)

    // 第 3 次断流：已达上限，不再续录
    h.processes[2].child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(1000)
    expect(h.processes).toHaveLength(3)
    expect(channels()).toContain('recordTaskError')

    const again = start('live-1', '甲.flv')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.processes).toHaveLength(4)
    emitSpawn(3)
    await again
  })

  it('用户停止后不续录：即便异常退出也按正常结束收尾', async () => {
    await startFirst()
    h.stopListeners.get('recordTaskStop:live-1')!()
    h.processes[0].child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(1000)

    expect(h.processes).toHaveLength(1)
    expect(channels()).toContain('recordTaskEnd')
    expect(channels()).not.toContain('recordTaskError')
  })

  it('续录间隙收到停止：没有进程在跑，就地收尾', async () => {
    await startFirst()
    h.processes[0].child.emit('close', 1, null)
    h.stopListeners.get('recordTaskStop:live-1')!()
    await vi.advanceTimersByTimeAsync(1000)

    expect(h.processes).toHaveLength(1)
    expect(channels()).toContain('recordTaskEnd')
  })

  it('续录间隙的重复发起仍被拒绝（占位没放）', async () => {
    await startFirst()
    h.processes[0].child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(0)

    expect((await startFailure(start('live-1', '甲.flv'))).message).toContain('该任务已在运行')
  })

  it('应用退出收尾中不再拉起新进程', async () => {
    await startFirst()
    h.shuttingDown = true
    h.processes[0].child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(1000)

    expect(h.processes).toHaveLength(1)
    expect(channels()).toContain('recordTaskError')
  })

  it('退出发生在等待最新地址期间：不再拉起续录进程', async () => {
    await startFirst()
    h.processes[0].child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(RESUME.delayMs)
    expect(channels()).toContain('recordTaskNeedUrl')

    h.shuttingDown = true
    supplyUrl('rtmp://live.48.cn/live/new')
    await vi.advanceTimersByTimeAsync(0)

    expect(h.processes).toHaveLength(1)
    expect(channels()).toContain('recordTaskEnd')
    expect(channels()).not.toContain('recordTaskError')
  })

  it('渲染端回填空地址表示直播已结束：按正常结束收尾，不再续录', async () => {
    await startFirst()
    h.processes[0].child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(RESUME.delayMs)
    expect(channels()).toContain('recordTaskNeedUrl')

    supplyUrl('')
    await vi.advanceTimersByTimeAsync(0)

    expect(h.processes).toHaveLength(1)
    expect(channels()).toContain('recordTaskEnd')
    expect(channels()).not.toContain('recordTaskError')
  })
})
