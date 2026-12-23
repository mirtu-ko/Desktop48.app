import { Buffer } from 'node:buffer'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.fn()
const resolveMock = vi.fn()

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}))

vi.mock('../src/main/config-store', () => ({
  ConfigStore: { instance: () => ({ getConfig: () => '' }) },
}))

vi.mock('../src/main/ffmpeg/ffmpeg-process', () => ({
  resolveFfmpegBinary: () => '/fake/ffmpeg',
}))

vi.mock('../src/main/http-server', () => ({
  getLocalStreamReady: async () => 39300,
}))

vi.mock('../src/main/bilibili/live-playurl', () => ({
  resolveBilibiliLiveStream: (...args: unknown[]) => resolveMock(...args),
}))

vi.mock('../src/main/net/allowed-hosts', () => ({
  isAllowedBilibiliMediaUrl: () => true,
  isAllowedStreamUrl: () => true,
}))

vi.mock('../src/main/logger', () => ({
  debug: vi.fn(),
  error: vi.fn(),
  log: vi.fn(),
}))

const {
  cleanupStreamSessions,
  createFlvStreamProcess,
  handleCreateBilibiliLiveStream,
  handleCreateLiveStream,
  handleStopLiveStream,
} = await import('../src/main/stream')

function createFakeProcess() {
  const process = new EventEmitter() as EventEmitter & {
    stdin: { destroyed: boolean, write: ReturnType<typeof vi.fn>, end: ReturnType<typeof vi.fn> }
    stderr: EventEmitter
    stdout: PassThrough
    exitCode: number | null
    killed: boolean
    kill: ReturnType<typeof vi.fn>
  }
  process.stdin = { destroyed: false, write: vi.fn(), end: vi.fn() }
  process.stderr = new EventEmitter()
  process.stdout = new PassThrough()
  process.exitCode = null
  process.killed = false
  process.kill = vi.fn()
  return process
}

function resolvedStream(overrides: Record<string, unknown> = {}) {
  return {
    url: 'https://fast.bilivideo.com/live/stream.flv?qn=250',
    candidates: [
      'https://fast.bilivideo.com/live/stream.flv?qn=250',
      'https://backup.bilivideo.com/live/stream.flv?qn=250',
    ],
    roomId: 5050,
    title: '测试直播',
    qn: 250,
    qualities: [
      { qn: 10000, label: '原画' },
      { qn: 250, label: '超清' },
    ],
    referer: 'https://live.bilibili.com/5050',
    ...overrides,
  }
}

describe('bilibili 直播流 FFmpeg 输入头与候选切换', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    resolveMock.mockReset()
    resolveMock.mockResolvedValue(resolvedStream())
    cleanupStreamSessions()
  })

  it('只向 CDN 传 UA/Referer（房间页），不把登录 Cookie 交给 FFmpeg', async () => {
    spawnMock.mockReturnValue(createFakeProcess())
    const session = await handleCreateBilibiliLiveStream(5050, 'bili-5050')
    expect(session.qn).toBe(250)
    expect(session.qualities).toEqual([
      { qn: 10000, label: '原画' },
      { qn: 250, label: '超清' },
    ])
    createFlvStreamProcess('bili-5050')

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const args = spawnMock.mock.calls[0][1] as string[]
    expect(args).toContain('-user_agent')
    expect(args).toContain('-referer')
    expect(args).toContain('https://live.bilibili.com/5050')
    expect(args).not.toContain('-headers')
    expect(args.some(arg => arg.toLowerCase().includes('cookie'))).toBe(false)
    expect(args[args.indexOf('-i') + 1]).toContain('fast.bilivideo.com')
    expect(args.slice(args.indexOf('-c:a'), args.indexOf('-c:a') + 2)).toEqual(['-c:a', 'copy'])
    handleStopLiveStream('bili-5050')
  })

  it('转流重编码 AAC 音频以补齐缺失的 AudioSpecificConfig（避免 mpegts Invalid AAC packet）', async () => {
    spawnMock.mockReturnValue(createFakeProcess())
    await handleCreateLiveStream('rtmp://idol.tv.48.cn/asia-snh48-4/snh48-1?wsSecret=x', 'pocket-audio')
    createFlvStreamProcess('pocket-audio')

    const args = spawnMock.mock.calls[0][1] as string[]
    expect(args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + 2)).toEqual(['-c:v', 'copy'])
    expect(args.slice(args.indexOf('-c:a'), args.indexOf('-c:a') + 2)).toEqual(['-c:a', 'aac'])
    expect(args[args.indexOf('-b:a') + 1]).toBe('64k')
    expect(args).not.toContain('-analyzeduration')
    handleStopLiveStream('pocket-audio')
  })

  it('房间语音在输入前限制探测时长和字节数', async () => {
    spawnMock.mockReturnValue(createFakeProcess())
    await handleCreateLiveStream('rtmp://idol.tv.48.cn/test', 'voice-test', 'voice')
    createFlvStreamProcess('voice-test')
    const args = spawnMock.mock.calls[0][1] as string[]
    expect(args.slice(args.indexOf('-i') - 4, args.indexOf('-i'))).toEqual(['-analyzeduration', '500000', '-probesize', '32768'])
    handleStopLiveStream('voice-test')
  })

  it('兼容旧解析结果：无 candidates/qualities/referer 时兜底单地址与默认 Referer', async () => {
    resolveMock.mockResolvedValue({
      url: 'https://cn-hbwh-cm-01-01.bilivideo.com/live/stream.flv?expires=1&qn=250',
      roomId: 5050,
      title: '测试直播',
      qn: 250,
    })
    spawnMock.mockReturnValue(createFakeProcess())
    const session = await handleCreateBilibiliLiveStream(5050, 'bili-fallback')
    expect(session.qualities).toEqual([{ qn: 250, label: '超清' }])
    createFlvStreamProcess('bili-fallback')
    const args = spawnMock.mock.calls[0][1] as string[]
    expect(args).toContain('https://live.bilibili.com/')
    handleStopLiveStream('bili-fallback')
  })

  it('透传 qn 参数，并把返回的 qualities 交给前端', async () => {
    spawnMock.mockReturnValue(createFakeProcess())
    const session = await handleCreateBilibiliLiveStream(5050, 'bili-qn', false, 400)
    expect(resolveMock).toHaveBeenCalledWith(5050, { qn: 400 })
    expect(session.qn).toBe(250)
    expect(session.qualities.map(item => item.qn)).toEqual([10000, 250])
    handleStopLiveStream('bili-qn')
  })

  it('下游暂停读取时限制缓冲，恢复后继续传输并在停止时断开管道', async () => {
    const child = createFakeProcess()
    spawnMock.mockReturnValue(child)
    await handleCreateBilibiliLiveStream(5050, 'bili-backpressure')
    const process = createFlvStreamProcess('bili-backpressure')
    const chunks = Array.from({ length: 32 }, (_, index) => Buffer.alloc(16 * 1024, index))

    for (const chunk of chunks)
      child.stdout.write(chunk)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(child.stdout.isPaused()).toBe(true)
    expect((process.stdout as PassThrough).writableLength).toBeLessThanOrEqual(4 * chunks[0].length)

    const received: Buffer[] = []
    process.stdout.on('data', data => received.push(Buffer.from(data)))
    await once(child.stdout, 'drain')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(Buffer.concat(received)).toEqual(Buffer.concat(chunks))
    expect(child.stdout.isPaused()).toBe(false)

    handleStopLiveStream('bili-backpressure')
    child.emit('close', 0, null)
    expect(child.stdout.listenerCount('data')).toBe(0)
  })

  it('候选 FFmpeg 未输出就异常退出时自动切换下一个 CDN', async () => {
    const first = createFakeProcess()
    const second = createFakeProcess()
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second)

    await handleCreateBilibiliLiveStream(5050, 'bili-failover')
    const streamProcess = createFlvStreamProcess('bili-failover')
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const firstArgs = spawnMock.mock.calls[0][1] as string[]
    expect(firstArgs[firstArgs.indexOf('-i') + 1]).toContain('fast.bilivideo.com')

    // 第一个候选没输出任何数据就以非零码退出 → 自动试下一个
    first.emit('close', 1, null)
    expect(spawnMock).toHaveBeenCalledTimes(2)
    const secondArgs = spawnMock.mock.calls[1][1] as string[]
    expect(secondArgs[secondArgs.indexOf('-i') + 1]).toContain('backup.bilivideo.com')

    // 第二个候选出数据后，关闭包装流
    const got: Buffer[] = []
    streamProcess.stdout.on('data', chunk => got.push(Buffer.from(chunk)))
    second.stdout.write(Buffer.from('flv-data'))
    expect(got).toHaveLength(1)
    expect(got[0].toString()).toBe('flv-data')
    handleStopLiveStream('bili-failover')
  })
})
