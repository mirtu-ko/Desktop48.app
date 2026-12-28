import type { PocketGiftEffectAsset, PocketGiftEffectRequest } from '@preload/ipc-contract'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { SITE_USER_AGENT } from '@common/android-device'
import { isAllowedUrl } from '../net/allowed-hosts'
import { withNetSlot } from '../net/net-rate-limit'
import { readPocketZipEntries } from './pocket-zip'

/**
 * 直播全屏礼物特效（PRESENT_FULLSCREEN_TWO / giftInfo.zipPath）。
 *
 * 实测三款特效包（心锁 2.06MB、高级马卡龙 1.84MB、皇冠 0.26MB）zip 内都是单个 `giftpag.pag`：
 * 腾讯 PAG 动画（libpag Web SDK 渲染，见 renderer/utils/pag-player.ts）。主进程负责下载、zipMd5 校验、
 * 解出 .pag 字节并经 IPC 交给渲染层；缓存键 = zip URL（同一礼物包），LRU 16、并发去重，失败不缓存。
 */

const ZIP_MAX_BYTES = 12 * 1024 * 1024
const ENTRY_MAX_BYTES = 16 * 1024 * 1024
const CONTENT_MAX_BYTES = 24 * 1024 * 1024
const FETCH_TIMEOUT_MS = 20_000
const CACHE_MAX = 16
const DEFAULT_PLAY_TIME = 5
const MAX_PLAY_TIME = 30

function normalizePlayTime(raw: number | undefined): number {
  const requested = Number(raw ?? 0)
  return Number.isFinite(requested) && requested > 0
    ? Math.min(MAX_PLAY_TIME, Math.max(1, Math.round(requested)))
    : DEFAULT_PLAY_TIME
}

interface CachedGiftEffect {
  pag: Uint8Array
  md5: string
}

/**
 * 解析全屏礼物特效包（纯函数，可单测）：取 `giftpag.pag`（或首个 .pag），
 * 提供 expectedMd5 时先校验整包 MD5（抓包 zipMd5 即 zip 文件 md5，实测一致）。
 * 坏包 / 校验失败 / 无 .pag 返回 null。
 */
export function parseGiftEffectZip(
  zip: Buffer,
  options: { expectedMd5?: string, playTime?: number, giftName?: string } = {},
): PocketGiftEffectAsset | null {
  if (!zip.length || zip.length > ZIP_MAX_BYTES)
    return null
  const expected = (options.expectedMd5 ?? '').trim().toLowerCase()
  if (expected && createHash('md5').update(zip).digest('hex') !== expected)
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
  return {
    // 新开一份独立 Uint8Array：脱离 Buffer 对象池，也便于 IPC 结构化克隆
    pag: new Uint8Array(pagEntry.data),
    playTime: normalizePlayTime(options.playTime),
    giftName: (options.giftName ?? '').trim(),
  }
}

const effectCache = new Map<string, CachedGiftEffect>()
const pendingLoads = new Map<string, Promise<CachedGiftEffect | null>>()

function rememberEffect(url: string, entry: CachedGiftEffect): void {
  if (effectCache.has(url))
    effectCache.delete(url)
  effectCache.set(url, entry)
  while (effectCache.size > CACHE_MAX) {
    const oldest = effectCache.keys().next().value
    if (oldest === undefined)
      break
    effectCache.delete(oldest)
  }
}

function buildGiftEffectAsset(
  cached: CachedGiftEffect,
  request: PocketGiftEffectRequest,
): PocketGiftEffectAsset | null {
  const expected = (request.zipMd5 ?? '').trim().toLowerCase()
  if (expected && cached.md5 !== expected)
    return null
  return {
    pag: cached.pag,
    playTime: normalizePlayTime(request.playTime),
    giftName: (request.giftName ?? '').trim(),
  }
}

async function downloadEffectZip(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      'User-Agent': SITE_USER_AGENT,
      'Accept': 'application/zip,application/octet-stream,*/*;q=0.8',
    },
  })
  if (!response.ok)
    throw new Error(`礼物特效下载失败（HTTP ${response.status}）`)
  if (response.url && !isAllowedUrl(response.url))
    throw new Error('礼物特效重定向到非白名单域名')
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > ZIP_MAX_BYTES)
    throw new Error('礼物特效包超过大小上限')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > ZIP_MAX_BYTES)
    throw new Error('礼物特效包超过大小上限')
  return buffer
}

/**
 * 取全屏礼物特效：渲染层传 zipPath 归一后的完整 URL + zipMd5/playTime/giftName。
 * URL 必须命中主进程白名单；校验失败/坏包/不支持包型返回 null；下载失败 reject（渲染层静默跳过）。
 */
export async function getPocketGiftEffect(request: PocketGiftEffectRequest): Promise<PocketGiftEffectAsset | null> {
  const url = String(request?.zipPath ?? '').trim()
  if (!url || !isAllowedUrl(url))
    throw new Error(`礼物特效地址不在白名单中（${url}）`)
  const cached = effectCache.get(url)
  if (cached) {
    rememberEffect(url, cached)
    return buildGiftEffectAsset(cached, request)
  }
  let inflight = pendingLoads.get(url)
  if (!inflight) {
    inflight = (async () => {
      try {
        const zip = await withNetSlot(url, () => downloadEffectZip(url))
        const asset = parseGiftEffectZip(zip)
        if (!asset)
          return null
        const entry: CachedGiftEffect = {
          pag: asset.pag,
          md5: createHash('md5').update(zip).digest('hex'),
        }
        rememberEffect(url, entry)
        return entry
      }
      finally {
        pendingLoads.delete(url)
      }
    })()
    pendingLoads.set(url, inflight)
  }
  const entry = await inflight
  return entry ? buildGiftEffectAsset(entry, request) : null
}
