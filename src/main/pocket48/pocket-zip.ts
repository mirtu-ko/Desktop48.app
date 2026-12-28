import { Buffer } from 'node:buffer'
import { crc32, inflateRawSync } from 'node:zlib'

/**
 * 口袋资产包（聊天气泡皮肤 / 全屏礼物特效）共用最小 ZIP 读取器。
 *
 * 只支持 stored(0) 与 deflate(8) 条目（实测两类资产包都覆盖）；逐条校验解压长度与 CRC32，
 * 忽略 `__MACOSX/`、`._*`、点开头的 mac 杂项；解压与原始大小的上限由调用方传入。
 * 不信任 zip 头里的长度字段：任何越界/不符直接抛错，由调用方兜底为「资产不可用」。
 */

export interface PocketZipEntry {
  name: string
  data: Buffer
}

export interface PocketZipLimits {
  /** 单条解压后的上限；缺省 8MB */
  maxEntryBytes?: number
  /** 全部有效条目解压后的总量上限；缺省 16MB */
  maxTotalBytes?: number
  /** 中央目录条目数上限（含杂项）；缺省 512 */
  maxEntries?: number
}

const EOCD_SIGNATURE = 0x06054B50
const CENTRAL_DIR_SIGNATURE = 0x02014B50
const LOCAL_HEADER_SIGNATURE = 0x04034B50
/** EOCD 末尾 comment 最长 65535 字节 + 固定 22 字节 */
const EOCD_MAX_SCAN = 22 + 0xFFFF
const DEFAULT_ENTRY_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_TOTAL_MAX_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 512

function isJunkEntry(name: string): boolean {
  const base = name.slice(name.lastIndexOf('/') + 1)
  return name.startsWith('__MACOSX/') || name.includes('/__MACOSX/') || base.startsWith('.')
}

export function readPocketZipEntries(zip: Buffer, limits: PocketZipLimits = {}): PocketZipEntry[] {
  const maxEntry = limits.maxEntryBytes ?? DEFAULT_ENTRY_MAX_BYTES
  const maxTotal = limits.maxTotalBytes ?? DEFAULT_TOTAL_MAX_BYTES
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES
  if (zip.length < 22)
    throw new Error('zip 缺少目录结尾')

  let eocd = -1
  const minPos = Math.max(0, zip.length - EOCD_MAX_SCAN)
  for (let i = zip.length - 22; i >= minPos; i--) {
    if (zip.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i
      break
    }
  }
  if (eocd < 0)
    throw new Error('zip 缺少目录结尾')
  const entryCount = zip.readUInt16LE(eocd + 10)
  const centralSize = zip.readUInt32LE(eocd + 12)
  const centralOffset = zip.readUInt32LE(eocd + 16)
  if (entryCount === 0 || entryCount > maxEntries || centralOffset + centralSize > zip.length)
    throw new Error('zip 中央目录异常')

  const entries: PocketZipEntry[] = []
  let total = 0
  let p = centralOffset
  for (let n = 0; n < entryCount; n++) {
    if (p + 46 > zip.length || zip.readUInt32LE(p) !== CENTRAL_DIR_SIGNATURE)
      throw new Error('zip 中央目录条目损坏')
    const method = zip.readUInt16LE(p + 10)
    const expectedCrc = zip.readUInt32LE(p + 16)
    const compressedSize = zip.readUInt32LE(p + 20)
    const uncompressedSize = zip.readUInt32LE(p + 24)
    const nameLen = zip.readUInt16LE(p + 28)
    const extraLen = zip.readUInt16LE(p + 30)
    const commentLen = zip.readUInt16LE(p + 32)
    const localOffset = zip.readUInt32LE(p + 42)
    if (p + 46 + nameLen > zip.length)
      throw new Error('zip 文件名越界')
    const name = zip.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/') || isJunkEntry(name))
      continue
    if (uncompressedSize > maxEntry || total + uncompressedSize > maxTotal)
      throw new Error('zip 内容超过大小上限')
    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== LOCAL_HEADER_SIGNATURE)
      throw new Error('zip 本地条目头损坏')
    const localNameLen = zip.readUInt16LE(localOffset + 26)
    const localExtraLen = zip.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    if (dataStart + compressedSize > zip.length)
      throw new Error('zip 条目数据越界')

    const raw = zip.subarray(dataStart, dataStart + compressedSize)
    let data: Buffer
    if (method === 0)
      data = Buffer.from(raw)
    else if (method === 8)
      data = inflateRawSync(raw, { maxOutputLength: maxEntry })
    else
      continue
    if (data.length !== uncompressedSize || crc32(data) !== expectedCrc)
      throw new Error('zip 条目校验失败')
    total += data.length
    entries.push({ name, data })
  }
  return entries
}
