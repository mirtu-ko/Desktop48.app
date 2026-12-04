import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { normalizePa } from '../src/main/pocket48/pa-sign'

vi.mock('electron', () => ({
  app: { getAppPath: () => '' },
}))

vi.mock('../src/main/logger', () => ({
  log: vi.fn(),
  debug: vi.fn(),
}))

describe('pa-sign / normalizePa', () => {
  it('将 2.wasm 输出的无逗号 4 段拼接串补齐为逗号分隔格式', () => {
    const ts = '1796386415332'
    const uuid = '8b95dc3911c8467399036f5cc73c9ebf'
    const md5 = '8025c823ac5e93492ff0f5dde843ed4d'
    const ver = '2021060901'
    const raw = Buffer.from(`${ts}${uuid}${md5}${ver}`, 'utf8').toString('base64')

    const normalized = normalizePa(raw)
    expect(Buffer.from(normalized, 'base64').toString('utf8')).toBe(`${ts},${uuid},${md5},${ver}`)
  })

  it('已包含逗号的静态 pa 原样返回', () => {
    const valid = Buffer.from('1636017315000,769275d59bee42d48ec9b2a30cad9d39,771acd0cbbd8dd53d7cdf7a714f36ee8,2021060901', 'utf8').toString('base64')
    expect(normalizePa(valid)).toBe(valid)
  })
})
