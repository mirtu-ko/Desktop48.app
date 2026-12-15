/**
 * 「serverId → serverIcon」的 renderer 侧持久化缓存（纯函数）。
 *
 * 服务器图标几乎不变，但每次房间页加载都会经过主进程拉 tab/list + server/list。
 * 缓存让旧图标先立即上屏，只有缺失 / 过期条目才回源；空头像也记一条短 TTL 负缓存，
 * 避免没有图标的官方号等条目每次加载都重复请求。
 */

import { isRecord } from '@common/type-guards'

export const ROOM_SERVER_ICON_CACHE_KEY = 'rooms:server-icons:v1'
/** 有图标：6 小时内直接用缓存，不请求 IPC */
export const ROOM_SERVER_ICON_CACHE_TTL = 6 * 60 * 60 * 1000
/** 无图标（负缓存）：30 分钟后允许重试，避免官方号等每次加载都请求 */
export const ROOM_SERVER_ICON_MISS_TTL = 30 * 60 * 1000

/** 缓存条目上限：server 数量有限，超出按时间淘汰最旧的 */
const MAX_SERVER_ICON_ENTRIES = 400

export interface RoomServerIconCacheEntry {
  avatar: string
  at: number
}

export type RoomServerIconCache = Record<string, RoomServerIconCacheEntry>

/** 解析存量缓存：脏 JSON / 结构不符整份丢弃；坏条目跳过，不抛错 */
export function parseRoomServerIconCache(raw: string | null | undefined): RoomServerIconCache {
  if (!raw)
    return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return {}
  }
  if (!isRecord(parsed) || !isRecord(parsed.icons))
    return {}
  const cache: RoomServerIconCache = {}
  let count = 0
  for (const [serverId, value] of Object.entries(parsed.icons)) {
    if (!serverId || !isRecord(value) || typeof value.avatar !== 'string')
      continue
    const at = Number(value.at)
    if (!Number.isFinite(at) || at <= 0)
      continue
    cache[serverId] = { avatar: value.avatar.trim(), at }
    if (++count >= MAX_SERVER_ICON_ENTRIES)
      break
  }
  return cache
}

/** 序列化：只保留有效条目，按 at 从新到旧截断到上限 */
export function serializeRoomServerIconCache(cache: RoomServerIconCache): string {
  const entries = Object.entries(cache)
    .filter(([serverId, entry]) => !!serverId && Number.isFinite(entry.at) && entry.at > 0)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_SERVER_ICON_ENTRIES)
  return JSON.stringify({ icons: Object.fromEntries(entries) })
}

/** 缓存是否仍然新鲜：有图标用长 TTL，空头像用短 TTL */
export function isRoomServerIconCacheFresh(entry: RoomServerIconCacheEntry, now: number): boolean {
  const ttl = entry.avatar ? ROOM_SERVER_ICON_CACHE_TTL : ROOM_SERVER_ICON_MISS_TTL
  return now - entry.at < ttl
}
