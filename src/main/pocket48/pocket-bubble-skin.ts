import type { PocketBubbleSkin, PocketRoomBubbleCorner, PocketRoomBubbleSide, PocketRoomBubbleSkin } from '@preload/ipc-contract'
import type { PocketZipEntry } from './pocket-zip'
import { Buffer } from 'node:buffer'
import { SITE_USER_AGENT } from '@common/android-device'
import { isAllowedUrl } from '../net/allowed-hosts'
import { withNetSlot } from '../net/net-rate-limit'
import { readPocketZipEntries } from './pocket-zip'

/**
 * 直播弹幕聊天气泡皮肤（liveBubbleIosUrl / liveBubbleAndroidUrl）。
 *
 * 皮肤包是 zip（实测 iOS 包：config.json + @2x/@3x 背景底板 PNG；Android 包是 config.json + .9.png）。
 * 桌面端（Chromium 渲染）只消费 iOS 包：config.json 的 leftImagName 选底板图、leftInsets 当九宫格
 * 内容区（按 UIEdgeInsets 顺序解析：上/左/下/右）、leftTextColor/leftNickNameColor 定文字色；
 * @3x 优先、@2x 兜底。纯 Android 包（只有 .9.png）返回 null，由渲染层回落默认气泡。
 *
 * 缓存键 = zip URL：实测同一 liveBubbleId 可能对应两套资源（id 不可作缓存键），且大整数 id 有舍入漂移。
 * 成功结果常驻 LRU；失败不缓存（渲染层对同一 URL 一个会话只请求一次）。
 */

const ZIP_MAX_BYTES = 4 * 1024 * 1024
const ZIP_FETCH_TIMEOUT_MS = 15_000
const SKIN_CACHE_MAX = 64

function safeStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 图片格式嗅探：zip 内扩展名不可全信（实测 .png 内容可能是 WebP），data URL 的 MIME 以字节为准 */
function sniffImageMime(data: Buffer): string | null {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47)
    return 'image/png'
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'image/webp'
  if (data.length >= 3 && data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF)
    return 'image/jpeg'
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('latin1')))
    return 'image/gif'
  return null
}

/** 轻量读取位图原始像素宽高（PNG/WebP/GIF/JPEG），供渲染层校验九宫格切片不越界 */
function sniffImageSize(data: Buffer, mime: string): { width: number, height: number } | undefined {
  let width = 0
  let height = 0
  if (mime === 'image/png') {
    if (data.length >= 24 && data.subarray(12, 16).toString('latin1') === 'IHDR') {
      width = data.readUInt32BE(16)
      height = data.readUInt32BE(20)
    }
  }
  else if (mime === 'image/gif') {
    if (data.length >= 10) {
      width = data.readUInt16LE(6)
      height = data.readUInt16LE(8)
    }
  }
  else if (mime === 'image/webp') {
    if (data.length >= 16) {
      const chunk = data.subarray(12, 16).toString('latin1')
      if (chunk === 'VP8X' && data.length >= 30) {
        width = 1 + (data[24] | (data[25] << 8) | (data[26] << 16))
        height = 1 + (data[27] | (data[28] << 8) | (data[29] << 16))
      }
      else if (chunk === 'VP8L' && data.length >= 25 && data[20] === 0x2F) {
        const bits = data.readUInt32LE(21)
        width = (bits & 0x3FFF) + 1
        height = ((bits >> 14) & 0x3FFF) + 1
      }
      else if (chunk === 'VP8 ' && data.length >= 30 && data[23] === 0x9D && data[24] === 0x01 && data[25] === 0x2A) {
        width = data.readUInt16LE(26) & 0x3FFF
        height = data.readUInt16LE(28) & 0x3FFF
      }
    }
  }
  else if (mime === 'image/jpeg') {
    let offset = 2
    while (offset + 4 <= data.length) {
      if (data[offset] !== 0xFF)
        break
      while (offset < data.length && data[offset] === 0xFF)
        offset++
      if (offset >= data.length)
        break
      const marker = data[offset++]
      if (marker === 0xD9 || marker === 0xDA)
        break
      if (offset + 2 > data.length)
        break
      const segLen = data.readUInt16BE(offset)
      if (segLen < 2 || offset + segLen > data.length)
        break
      const isSof = (marker >= 0xC0 && marker <= 0xC3)
        || (marker >= 0xC5 && marker <= 0xC7)
        || (marker >= 0xC9 && marker <= 0xCB)
        || (marker >= 0xCD && marker <= 0xCF)
      if (isSof && offset + 7 < data.length) {
        height = data.readUInt16BE(offset + 3)
        width = data.readUInt16BE(offset + 5)
        break
      }
      offset += segLen
    }
  }
  if (width > 0 && height > 0 && width <= 16384 && height <= 16384)
    return { width, height }
  return undefined
}

/** 解析数值串："{12,22,15,20}" → number[]；非法/超界返回 null */
function parseNumberTuple(raw: unknown): number[] | null {
  if (typeof raw !== 'string')
    return null
  const nums = raw.replace(/[{}]/g, '').split(',').map(part => Number.parseFloat(part.trim()))
  if (!nums.length || nums.some(num => !Number.isFinite(num) || num < 0 || num > 400))
    return null
  return nums
}

function findEntry(entries: PocketZipEntry[], fileName: string): PocketZipEntry | undefined {
  return entries.find(entry => entry.name === fileName)
    ?? entries.find(entry => entry.name.endsWith(`/${fileName}`))
}

/** 选底板图：leftImagName@3x.png 优先，其次 @2x / 无倍率；取不到按包内位图兜底 */
function pickSkinImage(entries: PocketZipEntry[], baseName: string): { data: Buffer, scale: number } | null {
  const base = baseName.replace(/\.(png|webp|jpe?g)$/i, '')
  const candidates: Array<{ name: string, scale: number }> = base
    ? [
        { name: `${base}@3x.png`, scale: 3 },
        { name: `${base}@2x.png`, scale: 2 },
        { name: `${base}.png`, scale: 1 },
      ]
    : []
  for (const candidate of candidates) {
    const entry = findEntry(entries, candidate.name)
    if (entry)
      return { data: entry.data, scale: candidate.scale }
  }
  const isRaster = (entry: PocketZipEntry) => !entry.name.endsWith('.9.png') && /\.(?:png|webp|jpe?g)$/i.test(entry.name)
  const fallback = entries.find(entry => isRaster(entry) && (entry.name.includes('@3x') || entry.name.includes('@2x')))
    ?? entries.find(isRaster)
  if (!fallback)
    return null
  return {
    data: fallback.data,
    scale: fallback.name.includes('@3x') ? 3 : fallback.name.includes('@2x') ? 2 : 1,
  }
}

/** 过滤 macOS 打包杂质（__MACOSX 目录与 ._ AppleDouble 文件），避免误匹配 config.json 或底图 */
function isMacResourceJunk(name: string): boolean {
  return name.startsWith('__MACOSX/') || name.split('/').some(part => part.startsWith('._'))
}

/** 解析 Android config.json 的 [left, top, right, bottom] 数值数组 */
function parseAndroidPadding(raw: unknown): { top: number, left: number, bottom: number, right: number } | null {
  if (!Array.isArray(raw) || raw.length !== 4)
    return null
  const nums = raw.map(item => typeof item === 'number' ? item : Number.parseFloat(String(item)))
  if (nums.some(num => !Number.isFinite(num) || num < 0 || num > 400))
    return null
  return { left: nums[0], top: nums[1], right: nums[2], bottom: nums[3] }
}

interface AndroidNinePatch {
  slice: { top: number, right: number, bottom: number, left: number }
  pad: { top: number, right: number, bottom: number, left: number }
}

/**
 * 解析 AAPT 编译后的 Android `.9.png` 中的 `npTc` 块（Res_png_9patch）：
 * 提取官方九宫格拉伸区间（xDivs/yDivs → slice）与内容内边距（pad）。
 * 未编译的原始 .9.png（无 npTc，像素外圈含 1px 黑线）返回 null，避免把黑线画到界面上。
 */
function parsePngNinePatchChunk(data: Buffer, width: number, height: number): AndroidNinePatch | null {
  if (data.length < 33 || data.readUInt32BE(0) !== 0x89504E47)
    return null
  let offset = 8
  while (offset + 12 <= data.length) {
    const len = data.readUInt32BE(offset)
    const type = data.subarray(offset + 4, offset + 8).toString('latin1')
    const chunkEnd = offset + 8 + len
    if (chunkEnd + 4 > data.length)
      break
    if (type === 'npTc' && len >= 32) {
      const d = data.subarray(offset + 8, chunkEnd)
      const numX = d[1]
      const numY = d[2]
      if (numX < 2 || numY < 2 || 32 + (numX + numY) * 4 > len)
        return null
      const padLeft = Math.max(0, d.readInt32BE(12))
      const padRight = Math.max(0, d.readInt32BE(16))
      const padTop = Math.max(0, d.readInt32BE(20))
      const padBottom = Math.max(0, d.readInt32BE(24))
      const xStart = d.readInt32BE(32)
      const xEnd = d.readInt32BE(32 + (numX - 1) * 4)
      const yBase = 32 + numX * 4
      const yStart = d.readInt32BE(yBase)
      const yEnd = d.readInt32BE(yBase + (numY - 1) * 4)
      if (xStart < 0 || xEnd > width || xStart >= xEnd || yStart < 0 || yEnd > height || yStart >= yEnd)
        return null
      return {
        slice: {
          top: yStart,
          right: width - xEnd,
          bottom: height - yEnd,
          left: xStart,
        },
        pad: {
          top: padTop,
          right: padRight,
          bottom: padBottom,
          left: padLeft,
        },
      }
    }
    offset = chunkEnd + 4
    if (type === 'IEND')
      break
  }
  return null
}

/** 选 Android .9.png 底板图：优先 config.leftBubble，其次包内任意 .9.png */
function pickAndroidNinePatchImage(entries: PocketZipEntry[], leftBubbleName: string): Buffer | null {
  if (leftBubbleName) {
    const exact = findEntry(entries, leftBubbleName)
    if (exact)
      return exact.data
  }
  const fallback = entries.find(entry => entry.name.endsWith('.9.png'))
  return fallback ? fallback.data : null
}

/**
 * 解析气泡皮肤包（纯函数，可单测），同时支持 Android（已编译 .9.png，含 npTc 官方九宫格）与 iOS 包。
 * - Android 包：从 `.9.png` 的 `npTc` 块直接取官方九宫格切片 `slice`（xxhdpi 3x 密度），内容内边距取
 *   `config.left`（缺失或为 0 的边回退 `npTc.pad / 3`），与移动端圆角/边角装饰 1:1 对齐。
 * - iOS 包：`senheLeftInsets`/`leftInsets` 为文本内容内边距（UIEdgeInsets）；已知图片尺寸时九宫格切片
 *   按底板中心点（留 2px 拉伸带）推导，避免切片切穿角落装饰图案。
 */
export function parseBubbleSkinZip(zip: Buffer): PocketBubbleSkin | null {
  if (!zip.length || zip.length > ZIP_MAX_BYTES)
    return null
  let rawEntries: PocketZipEntry[]
  try {
    rawEntries = readPocketZipEntries(zip)
  }
  catch {
    return null
  }
  const entries = rawEntries.filter(entry => !isMacResourceJunk(entry.name))
  const configEntry = findEntry(entries, 'config.json')
  if (!configEntry)
    return null
  let config: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(configEntry.data.toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null
    config = parsed as Record<string, unknown>
  }
  catch {
    return null
  }

  // 1) Android .9.png 皮肤包：存在 leftBubble 或包内仅含 .9.png 时走 npTc 解析
  const leftBubbleName = safeStr(config.leftBubble)
  // 官方默认灰底皮肤（default.9.png，常见于 liveBubbleId=338785331586000000 / bubbleId=0）：
  // 标记 isDefault 交给渲染层回落本地默认气泡背景与用户名色，同时阻断回退到同款 iOS 默认包
  if (/^default\.9\.png$/i.test(leftBubbleName)) {
    return {
      image: '',
      scale: 1,
      textColor: '',
      nickColor: '',
      insets: { top: 0, left: 0, bottom: 0, right: 0 },
      minSize: { width: 0, height: 0 },
      isDefault: true,
    }
  }
  const hasNinePatch = Boolean(leftBubbleName) || entries.some(entry => entry.name.endsWith('.9.png'))
  if (hasNinePatch) {
    const ninePatchData = pickAndroidNinePatchImage(entries, leftBubbleName)
    if (!ninePatchData)
      return null
    const mime = sniffImageMime(ninePatchData)
    if (mime !== 'image/png')
      return null
    const imageSize = sniffImageSize(ninePatchData, mime)
    if (!imageSize)
      return null
    const np = parsePngNinePatchChunk(ninePatchData, imageSize.width, imageSize.height)
    if (!np)
      return null
    const scale = 3
    const cfgPad = parseAndroidPadding(config.left)
    const resolveSide = (cfgVal: number | undefined, npPx: number) => {
      if (cfgVal !== undefined && cfgVal > 0)
        return cfgVal
      return Math.min(24, Math.round((npPx / scale) * 10) / 10)
    }
    return {
      image: `data:${mime};base64,${ninePatchData.toString('base64')}`,
      scale,
      textColor: safeStr(config.leftTextColor),
      nickColor: safeStr(config.leftNickNameColor),
      insets: {
        top: resolveSide(cfgPad?.top, np.pad.top),
        left: resolveSide(cfgPad?.left, np.pad.left),
        bottom: resolveSide(cfgPad?.bottom, np.pad.bottom),
        right: resolveSide(cfgPad?.right, np.pad.right),
      },
      slice: np.slice,
      imageSize,
      minSize: { width: 0, height: 0 },
    }
  }

  // 2) iOS 皮肤包：@3x 优先，insets 仅作内容内边距，已知底图尺寸时用中心 2px 拉伸带做九宫格切片
  const image = pickSkinImage(entries, safeStr(config.leftImagName))
  if (!image)
    return null
  const mime = sniffImageMime(image.data)
  if (!mime)
    return null
  const imageSize = sniffImageSize(image.data, mime)

  const insetsRaw = parseNumberTuple(config.senheLeftInsets) ?? parseNumberTuple(config.leftInsets)
  const insets = insetsRaw && insetsRaw.length === 4
    ? { top: insetsRaw[0], left: insetsRaw[1], bottom: insetsRaw[2], right: insetsRaw[3] }
    : { top: 0, left: 0, bottom: 0, right: 0 }
  const minRaw = parseNumberTuple(config.bubbleMinSize)
  const minSize = minRaw && minRaw.length === 2
    ? { width: minRaw[0], height: minRaw[1] }
    : { width: 0, height: 0 }

  let slice: PocketBubbleSkin['slice']
  if (imageSize && imageSize.width > 4 && imageSize.height > 4) {
    const sliceLeft = Math.floor((imageSize.width - 2) / 2)
    const sliceTop = Math.floor((imageSize.height - 2) / 2)
    slice = {
      top: sliceTop,
      right: imageSize.width - 2 - sliceLeft,
      bottom: imageSize.height - 2 - sliceTop,
      left: sliceLeft,
    }
  }

  return {
    image: `data:${mime};base64,${image.data.toString('base64')}`,
    scale: image.scale,
    textColor: safeStr(config.leftTextColor),
    nickColor: safeStr(config.leftNickNameColor),
    insets,
    ...(slice ? { slice } : {}),
    ...(imageSize ? { imageSize } : {}),
    minSize,
  }
}

const skinCache = new Map<string, PocketBubbleSkin>()
const pendingLoads = new Map<string, Promise<PocketBubbleSkin | null>>()

function rememberSkin(url: string, skin: PocketBubbleSkin): void {
  if (skinCache.has(url))
    skinCache.delete(url)
  skinCache.set(url, skin)
  while (skinCache.size > SKIN_CACHE_MAX) {
    const oldest = skinCache.keys().next().value
    if (oldest === undefined)
      break
    skinCache.delete(oldest)
  }
}

export async function downloadPocketSkinZip(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(ZIP_FETCH_TIMEOUT_MS),
    headers: {
      'User-Agent': SITE_USER_AGENT,
      'Accept': 'application/zip,application/octet-stream,*/*;q=0.8',
    },
  })
  if (!response.ok)
    throw new Error(`气泡皮肤下载失败（HTTP ${response.status}）`)
  if (response.url && !isAllowedUrl(response.url))
    throw new Error('气泡皮肤重定向到非白名单域名')
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > ZIP_MAX_BYTES)
    throw new Error('气泡皮肤包超过大小上限')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > ZIP_MAX_BYTES)
    throw new Error('气泡皮肤包超过大小上限')
  return buffer
}

/**
 * 取气泡皮肤：渲染层传皮肤包 zip 的完整 URL，主进程负责白名单校验、下载、解包并缓存。
 * 不支持的包型（纯 Android 9-patch / 坏包）返回 null；下载失败 reject（渲染层静默回落默认气泡）。
 */
export async function getPocketBubbleSkin(url: string): Promise<PocketBubbleSkin | null> {
  const target = String(url ?? '').trim()
  if (!target || !isAllowedUrl(target))
    throw new Error(`气泡皮肤地址不在白名单中（${target}）`)
  const cached = skinCache.get(target)
  if (cached) {
    rememberSkin(target, cached)
    return cached
  }
  const inflight = pendingLoads.get(target)
  if (inflight)
    return inflight
  const load = (async () => {
    try {
      const zip = await withNetSlot(target, () => downloadPocketSkinZip(target))
      const skin = parseBubbleSkinZip(zip)
      if (skin)
        rememberSkin(target, skin)
      return skin
    }
    finally {
      pendingLoads.delete(target)
    }
  })()
  pendingLoads.set(target, load)
  return load
}

// ===== 房间 QChat 气泡皮肤（BubbleInfo 资源包） =====

function findRoomAsset(entries: PocketZipEntry[], rawName: string): PocketZipEntry | undefined {
  const name = rawName.replace(/^\.\//, '')
  if (!name)
    return undefined
  return findEntry(entries, name)
    ?? findEntry(entries, name.replace(/ /g, ''))
    ?? entries.find(entry => entry.name.split('/').pop() === name)
}

function imageToDataUrl(entry: PocketZipEntry | undefined): { image: string, mime: string } | null {
  if (!entry)
    return null
  const mime = sniffImageMime(entry.data)
  if (!mime)
    return null
  return { image: `data:${mime};base64,${entry.data.toString('base64')}`, mime }
}

function parseRoomCorners(
  raw: unknown,
  entries: PocketZipEntry[],
): PocketRoomBubbleCorner[] | undefined {
  if (!Array.isArray(raw))
    return undefined
  const corners: PocketRoomBubbleCorner[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      continue
    const obj = item as Record<string, unknown>
    const image = imageToDataUrl(findRoomAsset(entries, safeStr(obj.image)))
    if (!image)
      continue
    const num = (value: unknown) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : 0
    }
    corners.push({
      type: num(obj.type),
      image: image.image,
      width: num(obj.width),
      height: num(obj.height),
      marginTop: num(obj.marginTop),
      marginBottom: num(obj.marginBottom),
      marginStart: num(obj.marginStart),
      marginEnd: num(obj.marginEnd),
    })
  }
  return corners.length ? corners : undefined
}

function parseRoomGifCorners(
  config: Record<string, unknown>,
  entries: PocketZipEntry[],
  side: 'left' | 'right',
): PocketRoomBubbleSide['gifCorners'] {
  const corners: NonNullable<PocketRoomBubbleSide['gifCorners']> = {}
  const keys = [
    ['topLeft', ['topLeft', `${side}TopLeft`]],
    ['topRight', ['topRight', `${side}TopRight`]],
    ['bottomLeft', ['bottomLeft', `${side}BottomLeft`]],
    ['bottomRight', ['bottomRight', `${side}BottomRight`]],
  ] as const
  for (const [outKey, candidates] of keys) {
    for (const candidate of candidates) {
      const image = imageToDataUrl(findRoomAsset(entries, safeStr(config[candidate])))
      if (image) {
        corners[outKey] = image.image
        break
      }
    }
  }
  return Object.keys(corners).length ? corners : undefined
}

function parseRoomGifMargins(
  config: Record<string, unknown>,
  side: 'left' | 'right',
): PocketRoomBubbleSide['gifMargins'] {
  const margins: NonNullable<PocketRoomBubbleSide['gifMargins']> = {}
  const keys = [
    ['topLeft', ['gifTopLeftMargin', `${side}GifTopLeftMargin`]],
    ['topRight', ['gifTopRightMargin', `${side}GifTopRightMargin`]],
    ['bottomLeft', ['gifBottomLeftMargin', `${side}GifBottomLeftMargin`]],
    ['bottomRight', ['gifBottomRightMargin', `${side}GifBottomRightMargin`]],
  ] as const
  for (const [outKey, candidates] of keys) {
    for (const candidate of candidates) {
      const raw = config[candidate]
      if (!Array.isArray(raw) || raw.length < 4)
        continue
      const values = raw.slice(0, 4).map((value) => {
        const num = Number(value)
        return Number.isFinite(num) ? num : 0
      })
      if (values.length === 4) {
        const width = raw.length >= 6 ? Number(raw[4]) : 0
        const height = raw.length >= 6 ? Number(raw[5]) : 0
        margins[outKey] = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
          ? [values[0], values[1], values[2], values[3], width, height]
          : [values[0], values[1], values[2], values[3]]
        break
      }
    }
  }
  return Object.keys(margins).length ? margins : undefined
}

function isTruthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === 'true'
}

function parseRoomBubbleSide(
  side: 'left' | 'right',
  config: Record<string, unknown>,
  entries: PocketZipEntry[],
): PocketRoomBubbleSide | null {
  const imageName = safeStr(config[`${side}Bubble`])
  let entry = findRoomAsset(entries, imageName)
  if (!entry && side === 'left') {
    entry = entries.find(item => /(?:^|\/)default\.9\.png$/i.test(item.name))
      ?? entries.find(item => item.name.endsWith('.9.png'))
  }
  const image = imageToDataUrl(entry)
  if (!entry || !image)
    return null
  const imageSize = sniffImageSize(entry.data, image.mime)
  const np = imageSize ? parsePngNinePatchChunk(entry.data, imageSize.width, imageSize.height) : null
  // 未编译的原始 .9.png（无 npTc 块）四边含 1px 黑色引导线，直接拒绝避免画到界面上
  if (entry.name.toLowerCase().endsWith('.9.png') && !np)
    return null
  const scale = 3
  const cfgPad = parseAndroidPadding(config[side])
  const resolvePad = (cfgVal: number | undefined, npPx: number) => {
    // 对齐 APK BubbleInfo 的 setPaddingRelative：config.left/right 的值为 dp2px(x) / 2，即设计值的一半
    if (cfgVal !== undefined && cfgVal > 0)
      return Math.round((cfgVal / 2) * 10) / 10
    return Math.min(24, Math.round((npPx / scale) * 10) / 10)
  }
  let slice = np?.slice
  if (!slice && imageSize && imageSize.width > 4 && imageSize.height > 4) {
    const sliceLeft = Math.floor((imageSize.width - 2) / 2)
    const sliceTop = Math.floor((imageSize.height - 2) / 2)
    slice = {
      top: sliceTop,
      right: imageSize.width - 2 - sliceLeft,
      bottom: imageSize.height - 2 - sliceTop,
      left: sliceLeft,
    }
  }
  // 对齐 APK MessageHolders：isGif 优先且与 isSplite/isCorner 互斥；缺省未声明开关时兼容解析
  const explicitGif = config.isGif !== undefined
  const useGif = explicitGif ? isTruthyFlag(config.isGif) : true
  const explicitCorner = config.isSplite !== undefined || config.isCorner !== undefined
  const useCorner = explicitGif && useGif
    ? false
    : explicitCorner
      ? isTruthyFlag(config.isSplite) || isTruthyFlag(config.isCorner)
      : true
  const corners = useCorner ? parseRoomCorners(config[`${side}Corner`], entries) : undefined
  const gifCorners = useGif ? parseRoomGifCorners(config, entries, side) : undefined
  const gifMargins = useGif ? parseRoomGifMargins(config, side) : undefined
  return {
    image: image.image,
    scale,
    textColor: safeStr(config[`${side}TextColor`]),
    nickColor: safeStr(config[`${side}NickNameColor`]),
    insets: {
      top: resolvePad(cfgPad?.top, np?.pad.top ?? 0),
      left: resolvePad(cfgPad?.left, np?.pad.left ?? 0),
      bottom: resolvePad(cfgPad?.bottom, np?.pad.bottom ?? 0),
      right: resolvePad(cfgPad?.right, np?.pad.right ?? 0),
    },
    ...(slice ? { slice } : {}),
    ...(imageSize ? { imageSize } : {}),
    minSize: { width: 0, height: 0 },
    ...(corners ? { corners } : {}),
    ...(gifCorners ? { gifCorners } : {}),
    ...(gifMargins ? { gifMargins } : {}),
  }
}

/**
 * 解析房间 QChat 气泡资源包：config.json（BubbleInfo）+ 左右底板 .9.png + 角标/GIF 四角。
 * 左右两侧独立解析；资源包缺失或坏包返回 null，由渲染层回落默认气泡。
 */
export function parseRoomBubbleSkinZip(zip: Buffer, bubbleId: string): PocketRoomBubbleSkin | null {
  if (!zip.length || zip.length > ZIP_MAX_BYTES)
    return null
  let rawEntries: PocketZipEntry[]
  try {
    rawEntries = readPocketZipEntries(zip)
  }
  catch {
    return null
  }
  const entries = rawEntries.filter(entry => !isMacResourceJunk(entry.name))
  const configEntry = findEntry(entries, 'config.json')
  if (!configEntry)
    return null
  let config: Record<string, unknown>
  try {
    const parsed = JSON.parse(configEntry.data.toString('utf8').replace(/\/t\/r/g, ''))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null
    config = parsed as Record<string, unknown>
  }
  catch {
    return null
  }
  const leftName = safeStr(config.leftBubble)
  const rightName = safeStr(config.rightBubble)
  if (/^default\.9\.png$/i.test(leftName) && !rightName) {
    return {
      bubbleId: String(bubbleId ?? ''),
      isDefault: true,
    }
  }
  const left = parseRoomBubbleSide('left', config, entries)
  const right = parseRoomBubbleSide('right', config, entries)
  if (!left && !right)
    return null
  return {
    bubbleId: String(bubbleId ?? ''),
    ...(left ? { left } : {}),
    ...(right ? { right } : {}),
  }
}
