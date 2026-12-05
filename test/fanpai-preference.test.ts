import { describe, expect, it, vi } from 'vitest'
import { FANPAI_PREF_STORAGE_KEY, loadFanpaiPreference, parseFanpaiPreference, saveFanpaiPreference } from '../src/renderer/src/utils/fanpai-preference'

describe('parseFanpaiPreference', () => {
  it('没存过 / 空串一律回空对象', () => {
    expect(parseFanpaiPreference(null)).toEqual({})
    expect(parseFanpaiPreference(undefined)).toEqual({})
    expect(parseFanpaiPreference('')).toEqual({})
  })

  it('两个合法字段都留下', () => {
    expect(parseFanpaiPreference('{"answerType":2,"type":3}')).toEqual({ answerType: 2, type: 3 })
  })

  it('字符串数字按数字认（存量可能是接口回填的字符串）', () => {
    expect(parseFanpaiPreference('{"answerType":"3","type":"2"}')).toEqual({ answerType: 3, type: 2 })
  })

  it('表外值 / 非整数 / null 各自丢弃', () => {
    expect(parseFanpaiPreference('{"answerType":9,"type":0}')).toEqual({})
    expect(parseFanpaiPreference('{"answerType":1.5,"type":null}')).toEqual({})
    expect(parseFanpaiPreference('{"answerType":"文字","type":{}}')).toEqual({})
  })

  it('一个字段脏了不连带清掉另一个', () => {
    expect(parseFanpaiPreference('{"answerType":9,"type":3}')).toEqual({ type: 3 })
    expect(parseFanpaiPreference('{"answerType":2}')).toEqual({ answerType: 2 })
    expect(parseFanpaiPreference('{"type":1}')).toEqual({ type: 1 })
  })

  it('坏 JSON / 非对象一律回空对象，不抛', () => {
    expect(parseFanpaiPreference('{oops')).toEqual({})
    expect(parseFanpaiPreference('[1,2]')).toEqual({})
    expect(parseFanpaiPreference('"3"')).toEqual({})
    expect(parseFanpaiPreference('null')).toEqual({})
  })
})

describe('load / save', () => {
  it('往返：写进去的能读回来', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    })
    saveFanpaiPreference({ answerType: 3, type: 2 })
    expect(store.get(FANPAI_PREF_STORAGE_KEY)).toBe('{"answerType":3,"type":2}')
    expect(loadFanpaiPreference()).toEqual({ answerType: 3, type: 2 })
    vi.unstubAllGlobals()
  })

  it('localStorage 抛错时读回空对象、写入不抛', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('security')
      },
      setItem: () => {
        throw new Error('quota')
      },
    })
    expect(loadFanpaiPreference()).toEqual({})
    expect(() => saveFanpaiPreference({ answerType: 1, type: 1 })).not.toThrow()
    vi.unstubAllGlobals()
  })
})
