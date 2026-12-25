import { beforeEach, describe, expect, it, vi } from 'vitest'

const STORAGE_KEY = 'desktop48:dev-flags:v1'

let store: Map<string, string>
let devFlags: typeof import('../src/renderer/src/utils/dev-flags')

beforeEach(async () => {
  vi.resetModules()
  store = new Map()
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    },
  })
  devFlags = await import('../src/renderer/src/utils/dev-flags')
})

describe('dev-flags', () => {
  it('默认开启性能采样、关闭完整消息 dump', () => {
    expect(devFlags.devFlags.perfSampler.value).toBe(true)
    expect(devFlags.devFlags.roomMessageDump.value).toBe(false)
    expect(devFlags.isDevPerfSamplerEnabled()).toBe(true)
    expect(devFlags.isDevRoomMessageDumpEnabled()).toBe(false)
  })

  it('切换开关会更新内存状态并写入 localStorage', () => {
    devFlags.setDevRoomMessageDump(true)
    devFlags.setDevPerfSampler(false)

    expect(devFlags.isDevRoomMessageDumpEnabled()).toBe(true)
    expect(devFlags.isDevPerfSamplerEnabled()).toBe(false)
    expect(JSON.parse(store.get(STORAGE_KEY) || '{}')).toEqual({
      roomMessageDump: true,
      perfSampler: false,
    })
  })

  it('重新加载后恢复已保存的开关值', async () => {
    store.set(STORAGE_KEY, JSON.stringify({ roomMessageDump: true, perfSampler: false }))
    vi.resetModules()
    const reloaded = await import('../src/renderer/src/utils/dev-flags')

    expect(reloaded.devFlags.roomMessageDump.value).toBe(true)
    expect(reloaded.devFlags.perfSampler.value).toBe(false)
  })

  it('损坏的存储值回退默认值', async () => {
    store.set(STORAGE_KEY, '{bad-json')
    vi.resetModules()
    const reloaded = await import('../src/renderer/src/utils/dev-flags')

    expect(reloaded.devFlags.roomMessageDump.value).toBe(false)
    expect(reloaded.devFlags.perfSampler.value).toBe(true)
  })

  it('开关变化通知订阅者，取消订阅后不再通知', () => {
    const seen: boolean[] = []
    const unsubscribe = devFlags.onDevFlagsChange(flags => seen.push(flags.perfSampler))

    devFlags.setDevPerfSampler(false)
    devFlags.setDevPerfSampler(true)
    unsubscribe()
    devFlags.setDevPerfSampler(false)

    expect(seen).toEqual([false, true])
  })
})
