import type { PocketRoomBubbleSkin } from '@preload/ipc-contract'
import { ROOM_BUBBLE_DB_CLIENT_URL } from '@common/pocket-api-urls'
import { revivePocketId } from '@common/pocket-ids'
import { isRecord } from '@common/type-guards'
import { debug } from '../logger'
import { isAllowedUrl } from '../net/allowed-hosts'
import { withNetSlot } from '../net/net-rate-limit'
import { getPocket, getToken, onSessionReset, throwAuthExpired, TOKEN_INVALID_STATUSES } from './pocket-auth-core'
import { downloadPocketSkinZip, parseRoomBubbleSkinZip } from './pocket-bubble-skin'

/**
 * 房间 QChat 消息气泡皮肤（bubbleId → BubbleInfo 资源包）。
 *
 * 数据链路（与 APK 对齐）：
 * 1. `GET im/api/v1/bubble/db/client?clientTime=0` 拿 BubbleDBInfo 资源表
 *    （bubbleId / qchatAndroidUrl / status / updateTime），status != 0 且 qchatAndroidUrl 非空才可用；
 * 2. 按消息气泡 ID（来自消息 extInfo.bubbleId 或当前用户 room/info 的 userChatConfig.bubbleId）
 *    查表拿到 qchatAndroidUrl；
 * 3. 下载 zip，解析 `<dir>/config.json`（BubbleInfo）+ `.9.png` 底板，转成 data URL 与切片/内边距/文字色。
 *
 * 缓存：DB 资源表 5 分钟；解析后的皮肤按 bubbleId LRU 64；失败不缓存（渲染层本会话不再重试）。
 * 换号 / 登出由 onSessionReset 清空。
 */

const DB_TTL = 5 * 60 * 1000
/** 缺失 bubbleId 触发强制刷新 DB 的最小冷却，避免多个已下架/默认 ID 反复全量拉表 */
const DB_FORCE_COOLDOWN = 60 * 1000
const SKIN_CACHE_MAX = 64
// 接口返回的 qchatAndroidUrl 是 CDN 相对路径（/backstage/...），需拼资源域名而非 pocketapi 接口域名
const CDN_ORIGIN = 'https://source1.48.cn'

interface BubbleDbRow {
  bubbleId: string
  url: string
  bubbleName: string
}

let dbCache = new Map<string, string>()
let dbCachedAt = 0
let dbGeneration = 0
let dbInflight: Promise<Map<string, string>> | null = null

const skinCache = new Map<string, PocketRoomBubbleSkin>()
const skinInflight = new Map<string, Promise<PocketRoomBubbleSkin | null>>()

onSessionReset(() => {
  dbGeneration++
  dbCache = new Map()
  dbCachedAt = 0
  dbInflight = null
  skinCache.clear()
  skinInflight.clear()
})

function parseDbRows(content: unknown): BubbleDbRow[] {
  const list = Array.isArray(content)
    ? content
    : isRecord(content) && Array.isArray(content.list)
      ? content.list
      : []
  const rows: BubbleDbRow[] = []
  for (const item of list) {
    if (!isRecord(item))
      continue
    const rawId = item.bubbleId
    const bubbleId = typeof rawId === 'number' ? String(rawId) : typeof rawId === 'string' ? rawId.trim() : ''
    const url = typeof item.qchatAndroidUrl === 'string' ? item.qchatAndroidUrl.trim() : ''
    const bubbleName = typeof item.bubbleName === 'string' ? item.bubbleName.trim() : ''
    const status = Number(item.status ?? 0)
    if (!bubbleId || !url || !Number.isFinite(status) || status === 0)
      continue
    // 官方默认气泡包（bubbleName=default）不渲染：沿用应用原本的默认消息气泡样式
    if (bubbleName.toLowerCase() === 'default')
      continue
    rows.push({ bubbleId, url, bubbleName })
  }
  return rows
}

async function fetchBubbleDb(token: string): Promise<Map<string, string>> {
  const url = `${ROOM_BUBBLE_DB_CLIENT_URL}?clientTime=0`
  // bubbleId 是 18~19 位雪花数字：保留 JSON 原文，避免 Number 舍入后查不到资源
  const envelope = await getPocket<unknown>(url, token, undefined, revivePocketId)
  if (envelope.status !== undefined && TOKEN_INVALID_STATUSES.has(envelope.status))
    throwAuthExpired()
  if (envelope.status !== undefined && envelope.status !== 0 && envelope.status !== 200)
    throw new Error(envelope.message || `气泡资源表接口异常（${envelope.status}）`)
  const map = new Map<string, string>()
  for (const row of parseDbRows(envelope.content))
    map.set(row.bubbleId, row.url)
  return map
}

async function ensureBubbleDb(force = false): Promise<Map<string, string>> {
  const age = dbCachedAt ? Date.now() - dbCachedAt : Infinity
  if (age < (force ? DB_FORCE_COOLDOWN : DB_TTL))
    return dbCache
  if (dbInflight)
    return dbInflight
  const token = getToken()
  if (!token)
    throw new Error('未登录口袋48账号')
  const generation = dbGeneration
  const task = fetchBubbleDb(token).then((map) => {
    if (dbGeneration === generation) {
      dbCache = map
      dbCachedAt = Date.now()
    }
    return map
  }).finally(() => {
    if (dbInflight === task)
      dbInflight = null
  })
  dbInflight = task
  return task
}

function rememberSkin(bubbleId: string, skin: PocketRoomBubbleSkin): void {
  if (skinCache.has(bubbleId))
    skinCache.delete(bubbleId)
  skinCache.set(bubbleId, skin)
  while (skinCache.size > SKIN_CACHE_MAX) {
    const oldest = skinCache.keys().next().value
    if (oldest === undefined)
      break
    skinCache.delete(oldest)
  }
}

/** 资源 URL 归一：接口偶尔给相对路径或协议相对地址 */
function normalizeBubbleUrl(raw: string): string {
  const value = raw.trim()
  if (!value)
    return ''
  if (value.startsWith('//'))
    return `https:${value}`
  if (value.startsWith('/'))
    return `${CDN_ORIGIN}${value}`
  return value
}

/**
 * 按气泡 ID 取房间气泡皮肤：
 * - bubbleId 为空 / '0' → null（默认气泡）；
 * - DB 无记录、资源 URL 不在白名单、下载或解包失败 → 抛出/返回 null，由渲染层回落默认气泡。
 */
export async function getRoomBubbleSkin(bubbleId: string): Promise<PocketRoomBubbleSkin | null> {
  const id = String(bubbleId ?? '').trim()
  if (!id || id === '0')
    return null
  const cached = skinCache.get(id)
  if (cached) {
    rememberSkin(id, cached)
    return cached
  }
  const inflight = skinInflight.get(id)
  if (inflight)
    return inflight
  const generation = dbGeneration
  const load = (async (): Promise<PocketRoomBubbleSkin | null> => {
    let map = await ensureBubbleDb()
    let url = map.get(id)
    if (!url) {
      map = await ensureBubbleDb(true)
      url = map.get(id)
    }
    if (!url)
      return null
    const target = normalizeBubbleUrl(url)
    if (!isAllowedUrl(target)) {
      debug('[pocket-room-bubble] 资源地址不在白名单：', target)
      return null
    }
    let zip: Awaited<ReturnType<typeof downloadPocketSkinZip>>
    try {
      zip = await withNetSlot(target, () => downloadPocketSkinZip(target))
    }
    catch (err) {
      debug('[pocket-room-bubble] 下载失败：', id, err instanceof Error ? err.message : err)
      return null
    }
    const skin = parseRoomBubbleSkinZip(zip, id)
    if (!skin || skin.isDefault)
      return null
    if (dbGeneration === generation)
      rememberSkin(id, skin)
    return skin
  })().finally(() => {
    if (skinInflight.get(id) === load)
      skinInflight.delete(id)
  })
  skinInflight.set(id, load)
  return load
}

/** 仅测试用：清空内存缓存 */
export function resetRoomBubbleSkinCache(): void {
  dbGeneration++
  dbCache = new Map()
  dbCachedAt = 0
  dbInflight = null
  skinCache.clear()
  skinInflight.clear()
}
