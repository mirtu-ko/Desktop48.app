import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { currentPa, PA_SNAPSHOT_POST_KEY, PA_SNAPSHOT_VERSION, signPa } from '../src/main/pocket48/pa-sign'

function decode(pa: string): string {
  return Buffer.from(pa, 'base64').toString('utf8')
}

describe('pa-sign', () => {
  it('复现 wasm 固定样本', () => {
    const pa = signPa(
      1700000000123,
      '0f0e0d0c0b0a49088706050403020100',
      PA_SNAPSHOT_POST_KEY,
      PA_SNAPSHOT_VERSION,
    )
    expect(decode(pa)).toBe(
      '1700000000123,0f0e0d0c0b0a49088706050403020100,f60e6de46b900d0b9be1798b931266b6,2021060901',
    )
  })

  it('当前 pa 为 4 段逗号格式，uuid 去连字符且 md5 自洽', () => {
    const pa = currentPa()
    const [ts, uuid, digest, version] = decode(pa).split(',')

    expect(ts).toMatch(/^\d{13}$/)
    expect(uuid).toMatch(/^[0-9a-f]{32}$/)
    expect(digest).toBe(createHash('md5').update(`${ts}${uuid}${PA_SNAPSHOT_POST_KEY}`).digest('hex'))
    expect(version).toBe(PA_SNAPSHOT_VERSION)
  })

  it('每次调用时间戳 / UUID 都不复用', () => {
    expect(currentPa()).not.toBe(currentPa())
  })
})
