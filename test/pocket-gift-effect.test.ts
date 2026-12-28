import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getPocketGiftEffect, parseGiftEffectZip } from '../src/main/pocket48/pocket-gift-effect'

interface ZipInput {
  name: string
  data: Buffer
  method?: 'store' | 'deflate'
}

function buildZip(files: ZipInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const raw = file.data
    const deflate = file.method !== 'store'
    const body = deflate ? deflateRawSync(raw) : raw
    const crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(deflate ? 8 : 0, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    localParts.push(local, name, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014B50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(deflate ? 8 : 0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += local.length + name.length + body.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054B50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

/** 假 PAG 负载：解析器只取字节不做格式解码 */
function pag(tag: string): Buffer {
  return Buffer.from(`PAG!${tag}`)
}

describe('pocket-gift-effect.parseGiftEffectZip', () => {
  it('解析 giftpag.pag（忽略 __MACOSX 杂质），输出独立 Uint8Array 与默认播放时长 5s', () => {
    const pageBytes = pag('heart')
    const zip = buildZip([
      { name: 'giftpag.pag', data: pageBytes },
      { name: '__MACOSX/._giftpag.pag', data: Buffer.from('junk') },
    ])
    const asset = parseGiftEffectZip(zip, { giftName: '心锁' })
    expect(asset).not.toBeNull()
    expect(asset?.pag).toBeInstanceOf(Uint8Array)
    expect(asset?.pag).toEqual(new Uint8Array(pageBytes))
    expect(asset?.playTime).toBe(5)
    expect(asset?.giftName).toBe('心锁')
  })

  it('zipMd5 校验：匹配通过、不匹配返回 null；缺省不校验', () => {
    const zip = buildZip([{ name: 'giftpag.pag', data: pag('crown') }])
    const md5 = createHash('md5').update(zip).digest('hex')
    expect(parseGiftEffectZip(zip, { expectedMd5: md5 })).not.toBeNull()
    expect(parseGiftEffectZip(zip, { expectedMd5: md5.toUpperCase() })).not.toBeNull()
    expect(parseGiftEffectZip(zip, { expectedMd5: '00000000000000000000000000000000' })).toBeNull()
    expect(parseGiftEffectZip(zip)).not.toBeNull()
  })

  it('playTime 归一 1~30：7→7、0/负数/非数→5、100→30、2.4→2', () => {
    const zip = buildZip([{ name: 'giftpag.pag', data: pag('x') }])
    expect(parseGiftEffectZip(zip, { playTime: 7 })?.playTime).toBe(7)
    expect(parseGiftEffectZip(zip, { playTime: 0 })?.playTime).toBe(5)
    expect(parseGiftEffectZip(zip, { playTime: -3 })?.playTime).toBe(5)
    expect(parseGiftEffectZip(zip, { playTime: Number.NaN })?.playTime).toBe(5)
    expect(parseGiftEffectZip(zip, { playTime: 100 })?.playTime).toBe(30)
    expect(parseGiftEffectZip(zip, { playTime: 2.4 })?.playTime).toBe(2)
  })

  it('子目录或非 giftpag 命名的 .pag 也能取到；没有 .pag / 坏包 / CRC 不符返回 null', () => {
    expect(parseGiftEffectZip(buildZip([{ name: 'sub/giftpag.pag', data: pag('nested') }]))).not.toBeNull()
    expect(parseGiftEffectZip(buildZip([{ name: 'effect.pag', data: pag('any') }]))).not.toBeNull()
    expect(parseGiftEffectZip(buildZip([{ name: 'giftpag.pag.txt', data: pag('x') }]))).toBeNull()
    expect(parseGiftEffectZip(buildZip([{ name: 'other.bin', data: pag('x') }]))).toBeNull()
    expect(parseGiftEffectZip(Buffer.from('not a zip at all'))).toBeNull()

    const good = buildZip([{ name: 'giftpag.pag', data: pag('crc'), method: 'store' }])
    const corrupted = Buffer.from(good)
    const payload = corrupted.indexOf(Buffer.from('PAG!crc'))
    corrupted[payload + 5] ^= 0xFF
    expect(parseGiftEffectZip(corrupted)).toBeNull()
  })

  it('空条目/空 zip 返回 null', () => {
    expect(parseGiftEffectZip(Buffer.alloc(0))).toBeNull()
    expect(parseGiftEffectZip(buildZip([{ name: 'giftpag.pag', data: Buffer.alloc(0) }]))).toBeNull()
  })
})

describe('pocket-gift-effect.getPocketGiftEffect', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('缓存命中时复用 pag 但按当次请求返回 playTime/giftName，并继续校验 zipMd5', async () => {
    const zip = buildZip([{ name: 'giftpag.pag', data: pag('cached') }])
    const md5 = createHash('md5').update(zip).digest('hex')
    const url = 'https://source.48.cn/backstage/x.zip'
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(zip), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await getPocketGiftEffect({ zipPath: url, zipMd5: md5, playTime: 5, giftName: '心锁' })
    expect(first?.playTime).toBe(5)
    expect(first?.giftName).toBe('心锁')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const second = await getPocketGiftEffect({ zipPath: url, zipMd5: md5, playTime: 9, giftName: '大心锁' })
    expect(second?.playTime).toBe(9)
    expect(second?.giftName).toBe('大心锁')
    expect(second?.pag).toEqual(first?.pag)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const mismatch = await getPocketGiftEffect({ zipPath: url, zipMd5: '00000000000000000000000000000000', playTime: 7 })
    expect(mismatch).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
