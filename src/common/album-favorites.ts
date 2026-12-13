/**
 * 曲目收藏的跨进程形状：主进程 album-favorites.json 落盘与渲染层内存共用同一份类型与清洗规则。
 *
 * 为什么放 common：主进程要在写盘前把 IPC 传来的数据洗干净（不信任渲染层），
 * 渲染层读回时也要再洗一次（文件可能被手改）；两边必须用同一套规则，否则会出现
 * 「主进程存进去 1000 条、渲染层读出来 1001 条」这类难查的偏差。
 * 本文件只做纯数据，不依赖 Electron / Vue，可被主进程、渲染层与测试直接引用。
 */

/** 单条收藏：存的是快照，曲库改版 / 专辑下架后仍可展示，能播就播 */
export interface FavoriteTrack {
  /** 唯一键，与播放队列同口径：`${sid}:${songsId}` */
  key: string
  sid: string
  songsId: string
  name: string
  albumTitle: string
  singer: string
  cover: string
  /** 'm:ss' 快照；从播放条收藏时拿不到，null，展示时用实时曲库补 */
  time: string | null
  /** 音源快照：CDN 换链接 / 专辑下架后仍可尝试播放 */
  url: string
  /** 收藏时间（毫秒）：倒序展示 + 上限淘汰的依据 */
  favoritedAt: number
}

/** 收藏上限：防止长期累积把文件写大，超出时淘汰最早收藏的一条 */
export const ALBUM_FAVORITES_MAX = 1000

/** album-favorites.json 的落盘结构（留信封，后续加 updatedAt 等字段不必改读取逻辑） */
export interface AlbumFavoritesFile {
  items: FavoriteTrack[]
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 单条收藏清洗：只认能定位到「专辑 + 曲目」的条目，其余字段逐项兜底。
 * key 一律由 sid/songsId 重新拼，不信任存量里的 key——口径漂移会让收藏和队列对不上。
 */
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
    // 0 = 时间不明：排到最后，但不会被当成脏条目丢掉
    favoritedAt: typeof rawFavoritedAt === 'number' && Number.isFinite(rawFavoritedAt) && rawFavoritedAt > 0
      ? Math.floor(rawFavoritedAt)
      : 0,
  }
}

/**
 * 整份名单清洗：兼容 `{ items: [...] }` 信封与裸数组（手改文件 / 早期版本），
 * 按 key 去重（保留更晚收藏的一条）、按收藏时间倒序、超限截断。
 */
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

  // sort 是稳定排序：同一毫秒收藏的条目保持文件里的原始顺序
  return [...byKey.values()]
    .sort((a, b) => b.favoritedAt - a.favoritedAt)
    .slice(0, ALBUM_FAVORITES_MAX)
}
