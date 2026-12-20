import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GiftConsumeStore } from '../src/main/pocket48/gift-consume-store'
import { createTempDir } from './helpers/temp-dir'

describe('giftConsumeStore', () => {
  it('只对当天记录生效，重建实例后仍可读取，跨天自动失效', () => {
    const dir = join(createTempDir('desktop48-gift-consume-'), 'consume')
    const store = new GiftConsumeStore(dir)
    expect(store.isSuppressedToday('77', '2026-12-20')).toBe(false)

    store.suppressToday('77', '2026-12-20')
    expect(existsSync(join(dir, '77.json'))).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, '77.json'), 'utf8'))).toEqual({ date: '2026-12-20', consumeChecked: true })
    expect(new GiftConsumeStore(dir).isSuppressedToday('77', '2026-12-20')).toBe(true)
    expect(store.isSuppressedToday('77', '2026-12-21')).toBe(false)
    expect(store.isSuppressedToday('88', '2026-12-20')).toBe(false)
  })

  it('记录损坏时按未设置处理，仍会重新提醒', () => {
    const dir = createTempDir('desktop48-gift-consume-')
    writeFileSync(join(dir, '77.json'), JSON.stringify({ date: 123, consumeChecked: 'yes' }))
    expect(new GiftConsumeStore(dir).isSuppressedToday('77', '2026-12-20')).toBe(false)

    writeFileSync(join(dir, '77.json'), '{broken')
    expect(new GiftConsumeStore(dir).isSuppressedToday('77', '2026-12-20')).toBe(false)
  })
})
