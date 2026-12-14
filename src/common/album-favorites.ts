/**
 * 曲目收藏的跨进程形状：主进程落盘与渲染层内存共用同一份类型与清洗规则。
 * 纯数据、无 Electron / Vue 依赖，主进程、渲染层与测试都可直接引用。
 */

/** 单条收藏：快照式，曲库下架后仍可展示、能播就播 */
export interface FavoriteTrack {
  /** 与播放队列同口径：`${sid}:${songsId}` */
  key: string
  sid: string
  songsId: string
  name: string
  albumTitle: string
  singer: string
  cover: string
  /** 'm:ss' 快照，拿不到时为 null */
  time: string | null
  /** 音源快照，实时曲库取不到时兜底 */
  url: string
  /** 收藏时间（毫秒），用于倒序与上限淘汰 */
  favoritedAt: number
}

/** 收藏上限，超出淘汰最早的一条 */
export const ALBUM_FAVORITES_MAX = 1000

/** album-favorites.json 的落盘结构 */
export interface AlbumFavoritesFile {
  items: FavoriteTrack[]
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 单条清洗：缺 sid / songsId 直接丢弃；key 重拼，其余字段逐项兜底 */
export function normalizeFavorite(value: unknown): FavoriteTrack | null {
  if (!value || typeof value !== 'object')
    return null
  const raw = value as Partial<FavoriteTrack>
  const sid = toText(raw.sid).trim()
  const songsId = toText(raw.songsId).trim()
  if (!sid || !songsId)
    return null
  const rawTime = raw.time
  const rawFavoritedAt = raw.favoritedAt
  return {
    key: `${sid}:${songsId}`,
    sid,
    songsId,
    name: toText(raw.name),
    albumTitle: toText(raw.albumTitle),
    singer: toText(raw.singer),
    cover: toText(raw.cover),
    time: typeof rawTime === 'string' && rawTime ? rawTime : null,
    url: toText(raw.url),
    favoritedAt: typeof rawFavoritedAt === 'number' && Number.isFinite(rawFavoritedAt) && rawFavoritedAt > 0
      ? Math.floor(rawFavoritedAt)
      : 0,
  }
}

/** 兼容 `{ items }` 信封与裸数组；按 key 去重（留较晚）、倒序、超限截断 */
export function normalizeAlbumFavorites(value: unknown): FavoriteTrack[] {
  const rawItems: unknown[] = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)
      ? (value as { items: unknown[] }).items
      : []

  const byKey = new Map<string, FavoriteTrack>()
  for (const item of rawItems) {
    const favorite = normalizeFavorite(item)
    if (!favorite)
      continue
    const existing = byKey.get(favorite.key)
    if (!existing || favorite.favoritedAt > existing.favoritedAt)
      byKey.set(favorite.key, favorite)
  }

  return [...byKey.values()]
    .sort((a, b) => b.favoritedAt - a.favoritedAt)
    .slice(0, ALBUM_FAVORITES_MAX)
}
