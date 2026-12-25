import type { RoomAlbumDownloadSource } from '../src/preload/ipc-contract'
import { Buffer } from 'node:buffer'
import { EventEmitter as Emitter } from 'node:events'
import { readdirSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTempDir } from './helpers/temp-dir'

const { dialogMock, sendMock, traceMock } = vi.hoisted(() => ({
  dialogMock: { directory: '', showOpenDialog: vi.fn() },
  sendMock: { sendIpc: vi.fn() },
  traceMock: { handlers: new Map<string, (...args: unknown[]) => unknown>() },
}))

/** 假 ClientRequest：记录请求、支持重定向与响应事件 */
class FakeRequest extends Emitter {
  headers: Record<string, string> = {}
  aborted = false
  followed = false
  onEnd: (() => void) | null = null
  url: string

  constructor(options: { url: string }) {
    super()
    this.url = options.url
  }

  setHeader(key: string, value: string): void {
    this.headers[key] = value
  }

  abort(): void {
    if (this.aborted)
      return
    this.aborted = true
    this.emit('abort')
  }

  followRedirect(): void {
    this.followed = true
  }

  end(): void {
    this.onEnd?.()
  }
}

const netMock = {
  scenario: null as null | ((request: FakeRequest) => void),
  requests: [] as FakeRequest[],
  request: vi.fn((options: { url: string }) => {
    const request = new FakeRequest(options)
    netMock.requests.push(request)
    request.onEnd = () => netMock.scenario?.(request)
    return request
  }),
}

vi.mock('electron', () => ({
  app: { getPath: () => dialogMock.directory },
  dialog: { showOpenDialog: dialogMock.showOpenDialog },
  nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 300, height: 300 }) }) },
  net: { request: netMock.request },
}))

vi.mock('../src/main/ipc/send', () => sendMock)
vi.mock('../src/main/ipc/trace', () => ({
  handleTraced: (channel: string, handler: (...args: unknown[]) => unknown) => {
    traceMock.handlers.set(channel, handler)
  },
}))

const { registerRoomAlbumDownloadIPC } = await import('../src/main/pocket48/room-album-download')

type DownloadHandler = (event: unknown, sources: RoomAlbumDownloadSource[], filterSmall: boolean) => Promise<{
  downloaded: number
  failed: number
  skipped: number
}>

function handler(): DownloadHandler {
  const found = traceMock.handlers.get('roomAlbumDownload')
  if (!found)
    throw new Error('roomAlbumDownload 通道未注册')
  return found as unknown as DownloadHandler
}

function source(url = 'https://pocketapi.48.cn/image/a.png'): RoomAlbumDownloadSource {
  return {
    url,
    nickname: '成员',
    msgTime: 1728000000000,
    width: 300,
    height: 300,
  }
}

beforeEach(() => {
  netMock.scenario = null
  netMock.requests = []
  netMock.request.mockClear()
  sendMock.sendIpc.mockClear()
  dialogMock.directory = createTempDir('desktop48-album-')
  dialogMock.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [dialogMock.directory] })
  traceMock.handlers.clear()
  registerRoomAlbumDownloadIPC()
})

describe('room-album-download 白名单与重定向', () => {
  it('重定向到非白名单目标：中止请求并计失败', async () => {
    netMock.scenario = (request) => {
      request.emit('redirect', 302, 'GET', 'http://127.0.0.1/secret')
    }

    const result = await handler()({ sender: {} }, [source()], false)

    expect(result.downloaded).toBe(0)
    expect(result.failed).toBe(1)
    expect(netMock.requests).toHaveLength(1)
    expect(netMock.requests[0].aborted).toBe(true)
    expect(netMock.requests[0].followed).toBe(false)
    expect(readdirSync(dialogMock.directory)).toEqual([])
  })

  it('content-length 超上限：拒绝响应且不落盘', async () => {
    netMock.scenario = (request) => {
      const response = Object.assign(new Emitter(), {
        statusCode: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(41 * 1024 * 1024),
        },
      })
      request.emit('response', response)
    }

    const result = await handler()({ sender: {} }, [source()], false)

    expect(result.downloaded).toBe(0)
    expect(result.failed).toBe(1)
    expect(netMock.requests[0].aborted).toBe(true)
    expect(readdirSync(dialogMock.directory)).toEqual([])
  })

  it('白名单内图片正常下载落盘', async () => {
    netMock.scenario = (request) => {
      const response = Object.assign(new Emitter(), {
        statusCode: 200,
        headers: { 'content-type': 'image/png' },
      })
      request.emit('response', response)
      response.emit('data', Buffer.from([137, 80, 78, 71]))
      response.emit('end')
    }

    const result = await handler()({ sender: {} }, [source()], false)

    expect(result).toEqual({ canceled: false, directory: dialogMock.directory, downloaded: 1, skipped: 0, failed: 0 })
    expect(readdirSync(dialogMock.directory)).toHaveLength(1)
  })
})
