import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerDevRoomTraceIPC } from '../src/main/dev/room-trace'
import { countRoomEvent, countRoomRead, roomTraceEnabled, startRoomStats, stopRoomStats } from '../src/main/pocket48/room-stats'

const log = vi.hoisted(() => ({ isVerboseEnabled: vi.fn(), perfLog: vi.fn() }))
vi.mock('@common/log', () => log)
const ipc = vi.hoisted(() => ({ handle: vi.fn(), isDev: true }))
vi.mock('electron', () => ({ ipcMain: ipc }))
vi.mock('../src/main/electron-platform', () => ipc)

describe('房间每分钟统计', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    log.perfLog.mockClear()
    log.isVerboseEnabled.mockReturnValue(true)
  })

  afterEach(() => {
    stopRoomStats()
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it('按分钟汇总，换号清空上轮，停止后不再输出', () => {
    startRoomStats(() => 95)
    countRoomEvent('pushFrames', 100)
    startRoomStats(() => 2)
    countRoomEvent('pushFrames')
    countRoomEvent('pushBodyBytes', 20)
    countRoomEvent('qchatReceivedBytes', 80)
    countRoomEvent('cooldownSkips')
    countRoomRead('messages')
    vi.advanceTimersByTime(59_999)
    expect(log.perfLog).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(log.perfLog).toHaveBeenCalledExactlyOnceWith('room-minute', {
      elapsedMs: 60_000,
      backgroundOnline: 2,
      pushFrames: 1,
      pushBodyBytes: 20,
      qchatReceivedBytes: 80,
      cooldownSkips: 1,
      backgroundFiltered: 0,
      ownerPreviews: 0,
      rateLimited: 0,
      unreadWrites: 0,
      unreadBroadcasts: 0,
      reads: { messages: 1, info: 0, previews: 0, essence: 0, jump: 0, directory: 0 },
    })
    vi.advanceTimersByTime(60_000)
    expect(log.perfLog.mock.lastCall?.[1]).toMatchObject({ pushFrames: 0, reads: { messages: 0 } })
    stopRoomStats()
    vi.advanceTimersByTime(60_000)
    expect(log.perfLog).toHaveBeenCalledTimes(2)
  })

  it('详细日志只在开发模式显式开启', () => {
    vi.stubEnv('DESKTOP48_ROOM_TRACE', undefined)
    expect(roomTraceEnabled()).toBe(false)
    vi.stubEnv('DESKTOP48_ROOM_TRACE', '1')
    expect(roomTraceEnabled()).toBe(true)
    log.isVerboseEnabled.mockReturnValue(false)
    expect(roomTraceEnabled()).toBe(false)
  })

  it('仅开发版注册日志通道，允许关闭环境变量开启的详细日志', () => {
    ipc.isDev = false
    registerDevRoomTraceIPC()
    expect(ipc.handle).not.toHaveBeenCalled()
    ipc.isDev = true
    registerDevRoomTraceIPC()
    expect(ipc.handle).toHaveBeenCalledExactlyOnceWith('dev:room-trace', expect.any(Function))
    const trace = ipc.handle.mock.calls[0][1] as (event: unknown, value?: unknown) => boolean
    vi.stubEnv('DESKTOP48_ROOM_TRACE', '1')
    expect(trace(null)).toBe(true)
    expect(trace(null, false)).toBe(false)
    expect(trace(null, 'true')).toBe(false)
    expect(trace(null, true)).toBe(true)
    log.isVerboseEnabled.mockReturnValue(false)
    expect(trace(null)).toBe(false)
  })

  it('统计定时器不会阻止 Node 退出', () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    try {
      startRoomStats(() => 0)
      const timer = interval.mock.results[0].value as NodeJS.Timeout
      expect(timer.hasRef()).toBe(false)
    }
    finally {
      interval.mockRestore()
    }
  })

  it('关闭开发日志时不创建计时器', () => {
    log.isVerboseEnabled.mockReturnValue(false)
    startRoomStats(() => 0)
    countRoomEvent('pushFrames')
    expect(vi.getTimerCount()).toBe(0)
  })
})
