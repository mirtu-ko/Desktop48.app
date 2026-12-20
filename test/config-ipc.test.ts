import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerConfigIPC } from '../src/main/ipc/register-config-ipc'
import { broadcastIpc } from '../src/main/ipc/send'
import { handleTraced } from '../src/main/ipc/trace'

const { storeMock } = vi.hoisted(() => ({
  storeMock: {
    getConfig: vi.fn((key: string) => key === 'trayOnClose' ? 'on' : 'left'),
    setConfig: vi.fn(),
  },
}))

vi.mock('../src/main/ipc/trace', () => ({
  handleTraced: vi.fn(),
}))

vi.mock('../src/main/ipc/send', () => ({
  broadcastIpc: vi.fn(),
}))

vi.mock('../src/main/config-store', () => ({
  ConfigStore: {
    instance: vi.fn(() => storeMock),
  },
}))

type InvokeHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>

function handlerOf(channel: string): InvokeHandler {
  const call = vi.mocked(handleTraced).mock.calls.find(([name]) => name === channel)
  if (!call)
    throw new Error(`通道未注册: ${channel}`)
  return call[1] as unknown as InvokeHandler
}

describe('registerConfigIPC 通道注册', () => {
  beforeEach(() => {
    vi.mocked(handleTraced).mockClear()
    vi.mocked(broadcastIpc).mockClear()
    storeMock.setConfig.mockClear()
  })

  it('注册 preload 配置 API 所需的全部 invoke 通道', () => {
    registerConfigIPC()

    const channels = vi.mocked(handleTraced).mock.calls.map(([channel]) => channel)
    expect(channels.sort()).toEqual(['getConfig', 'setConfig'])
  })

  it('setConfig 在入口校验取值：非法枚举不落库', async () => {
    registerConfigIPC()

    await expect(handlerOf('setConfig')({}, 'floatTopmost', 'sometimes')).rejects.toThrow('Invalid config value')
    expect(storeMock.setConfig).not.toHaveBeenCalled()
  })

  it('setConfig 校验通过后才写存储', async () => {
    registerConfigIPC()

    await handlerOf('setConfig')({}, 'danmakuPlacement', 'left')
    expect(storeMock.setConfig).toHaveBeenCalledWith('danmakuPlacement', 'left')
    expect(broadcastIpc).not.toHaveBeenCalled()
  })

  it('弹幕驻留条数仅在保存成功后同步到播放窗', async () => {
    registerConfigIPC()
    const save = (value: string) => handlerOf('setConfig')({}, 'danmakuRetainedCount', value)
    await expect(save('31')).rejects.toThrow('Invalid config value')
    storeMock.setConfig.mockImplementationOnce(() => {
      throw new Error('写入失败')
    })
    await expect(save('1')).rejects.toThrow('写入失败')
    expect(broadcastIpc).not.toHaveBeenCalled()

    await save('4')
    expect(broadcastIpc).toHaveBeenCalledWith('danmakuRetainedCountChanged', 4)
    await save('0')
    expect(broadcastIpc).toHaveBeenLastCalledWith('danmakuRetainedCountChanged', 0)
  })

  it('getConfig 透传到存储', async () => {
    registerConfigIPC()

    await expect(handlerOf('getConfig')({}, 'trayOnClose')).resolves.toBe('on')
    expect(storeMock.getConfig).toHaveBeenCalledWith('trayOnClose')
  })
})
