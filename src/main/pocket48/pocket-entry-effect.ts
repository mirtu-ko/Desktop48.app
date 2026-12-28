import { Buffer } from 'node:buffer'
import { SITE_USER_AGENT } from '@common/android-device'
import { isAllowedUrl } from '../net/allowed-hosts'
import { withNetSlot } from '../net/net-rate-limit'
import { readPocketZipEntries } from './pocket-zip'

/**
 * 直播进场特效资源（liveIntoPromptIosUrl / liveIntoPromptAndroidUrl）。
 *
 * 抓包实测 4 套 iOS 进场特效包（3.5KB~10KB）内均为单个 `giftpag.pag`（腾讯 PAG 横幅动画）。
 * 按文档 §5.2 约定与聊天气泡皮肤、全屏礼物特效分开缓存（id 空间与资源体积完全不同：
 * 进场包仅几 KB 且高频触发，独立 LRU 32 避免挤出 MB 级全屏礼物包）。
 * 缓存键 = zip URL，并发去重，失败不缓存。
 */

const ZIP_MAX_BYTES = 2 * 1024 * 1024
const ENTRY_MAX_BYTES = 4 * 1024 * 1024
const CONTENT_MAX_BYTES = 8 * 1024 * 1024
const FETCH_TIMEOUT_MS = 12_000
const CACHE_MAX = 32

/**
 * 解析进场特效包（纯函数，可单测）：取 `giftpag.pag`（或首个 `.pag`）。
 * 坏包 / 无 `.pag` / 非支持包型（如纯图片 Android 包）返回 null。
 */
export function parseEntryEffectZip(zip: Buffer): Uint8Array | null {
  if (!zip.length || zip.length > ZIP_MAX_BYTES)
    return null
  let entries
  try {
    entries = readPocketZipEntries(zip, { maxEntryBytes: ENTRY_MAX_BYTES, maxTotalBytes: CONTENT_MAX_BYTES })
  }
  catch {
    return null
  }
  const pagEntry = entries.find(entry => entry.name === 'giftpag.pag')
    ?? entries.find(entry => entry.name.endsWith('/giftpag.pag'))
    ?? entries.find(entry => /\.pag$/i.test(entry.name))
  if (!pagEntry || !pagEntry.data.length)
    return null
  return new Uint8Array(pagEntry.data)
}

const entryCache = new Map<string, Uint8Array>()
const pendingLoads = new Map<string, Promise<Uint8Array | null>>()

function rememberEntry(url: string, pag: Uint8Array): void {
  if (entryCache.has(url))
    entryCache.delete(url)
  entryCache.set(url, pag)
  while (entryCache.size > CACHE_MAX) {
    const oldest = entryCache.keys().next().value
    if (oldest === undefined)
      break
    entryCache.delete(oldest)
  }
}

async function downloadEntryZip(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      'User-Agent': SITE_USER_AGENT,
      'Accept': 'application/zip,application/octet-stream,*/*;q=0.8',
    },
  })
  if (!response.ok)
    throw new Error(`进场特效下载失败（HTTP ${response.status}）`)
  if (response.url && !isAllowedUrl(response.url))
    throw new Error('进场特效重定向到非白名单域名')
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > ZIP_MAX_BYTES)
    throw new Error('进场特效包超过大小上限')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > ZIP_MAX_BYTES)
    throw new Error('进场特效包超过大小上限')
  return buffer
}

/**
 * 取进场特效 PAG 字节：渲染层传归一后的完整 zip URL，主进程白名单校验、下载解包并独立缓存。
 * 不支持的包型 / 坏包返回 null；下载失败 reject（渲染层静默回落纯着色横幅）。
 */
export async function getPocketEntryEffect(url: string): Promise<Uint8Array | null> {
  const target = String(url ?? '').trim()
  if (!target || !isAllowedUrl(target))
    throw new Error(`进场特效地址不在白名单中（${target}）`)
  const cached = entryCache.get(target)
  if (cached) {
    rememberEntry(target, cached)
    return cached
  }
  const inflight = pendingLoads.get(target)
  if (inflight)
    return inflight
  const load = (async () => {
    try {
      const zip = await withNetSlot(target, () => downloadEntryZip(target))
      const pag = parseEntryEffectZip(zip)
      if (pag)
        rememberEntry(target, pag)
      return pag
    }
    finally {
      pendingLoads.delete(target)
    }
  })()
  pendingLoads.set(target, load)
  return load
}
