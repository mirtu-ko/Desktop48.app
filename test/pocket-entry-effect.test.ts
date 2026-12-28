import { Buffer } from 'node:buffer'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getPocketEntryEffect, parseEntryEffectZip } from '../src/main/pocket48/pocket-entry-effect'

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

function pag(tag: string): Buffer {
  return Buffer.from(`PAG!${tag}`)
}

describe('pocket-entry-effect.parseEntryEffectZip', () => {
  it('提取 giftpag.pag（忽略 __MACOSX 杂项），支持子目录与任意 .pag', () => {
    const bytes = pag('vip-enter')
    const zip = buildZip([
      { name: 'giftpag.pag', data: bytes },
      { name: '__MACOSX/._giftpag.pag', data: Buffer.from('junk') },
    ])
    const parsed = parseEntryEffectZip(zip)
    expect(parsed).toBeInstanceOf(Uint8Array)
    expect(parsed).toEqual(new Uint8Array(bytes))

    expect(parseEntryEffectZip(buildZip([{ name: 'sub/giftpag.pag', data: pag('sub') }]))).not.toBeNull()
    expect(parseEntryEffectZip(buildZip([{ name: 'banner.pag', data: pag('any') }]))).not.toBeNull()
  })

  it('无 .pag、空包、坏包返回 null', () => {
    expect(parseEntryEffectZip(Buffer.alloc(0))).toBeNull()
    expect(parseEntryEffectZip(Buffer.from('not a zip'))).toBeNull()
    expect(parseEntryEffectZip(buildZip([{ name: 'bg.9.png', data: Buffer.from('png') }]))).toBeNull()
    expect(parseEntryEffectZip(buildZip([{ name: 'giftpag.pag', data: Buffer.alloc(0) }]))).toBeNull()
  })
})

describe('pocket-entry-effect.getPocketEntryEffect', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('非白名单地址直接拒绝；白名单命中缓存后不重复下载', async () => {
    await expect(getPocketEntryEffect('')).rejects.toThrow('白名单')
    const zip = buildZip([{ name: 'giftpag.pag', data: pag('cached-entry') }])
    const url = 'https://source.48.cn/bubble/x.zip'
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(zip), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await getPocketEntryEffect(url)
    const second = await getPocketEntryEffect(url)
    expect(first).toEqual(new Uint8Array(pag('cached-entry')))
    expect(second).toEqual(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
