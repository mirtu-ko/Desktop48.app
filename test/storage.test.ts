import { afterEach, describe, expect, it, vi } from 'vitest'
import { readStoredJson, readStoredRaw, writeStoredJson, writeStoredRaw } from '../src/renderer/src/utils/storage'

/** 内存版 localStorage；拿掉时模拟 Node 测试环境（无全局 localStorage） */
function stubStorage(initial: Record<string, string> = {}) {
  const backing = new Map(Object.entries(initial))
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      backing.set(key, value)
    },
  })
  return backing
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readStoredRaw / writeStoredRaw', () => {
  it('往返读写原始字符串', () => {
    const backing = stubStorage()
    writeStoredRaw('key', '2')
    expect(readStoredRaw('key')).toBe('2')
    expect(backing.get('key')).toBe('2')
  })

  it('未写入的键返回 null', () => {
    stubStorage()
    expect(readStoredRaw('missing')).toBeNull()
  })

  it('存储抛异常（隐私模式 / 配额满）时读回 null、写入静默失败', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('quota')
      },
    })
    expect(readStoredRaw('key')).toBeNull()
    expect(() => writeStoredRaw('key', 'v')).not.toThrow()
  })

  it('没有全局 localStorage（纯 Node 测试）时也不抛', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(readStoredRaw('key')).toBeNull()
    expect(() => writeStoredRaw('key', 'v')).not.toThrow()
  })
})

describe('readStoredJson / writeStoredJson', () => {
  it('读取存量为对象', () => {
    stubStorage({ key: JSON.stringify({ volume: 0.5, muted: true }) })
    expect(readStoredJson<{ volume: number, muted: boolean }>('key')).toEqual({ volume: 0.5, muted: true })
  })

  it('脏数据一律回 null：非法 JSON、空串、以及非对象（含数组）', () => {
    for (const raw of ['{not json', '', 'null', '42', '"str"', '[1,2]']) {
      stubStorage({ key: raw })
      expect(readStoredJson('key')).toBeNull()
    }
  })

  it('写读往返', () => {
    stubStorage()
    writeStoredJson('key', { volume: 0.46, muted: false })
    expect(readStoredJson('key')).toEqual({ volume: 0.46, muted: false })
  })

  it('不可序列化的值（BigInt / 循环引用）不抛', () => {
    stubStorage()
    expect(() => writeStoredJson('bigint', 1n)).not.toThrow()
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => writeStoredJson('cyclic', cyclic)).not.toThrow()
  })
})
