import type { FavoriteTrack } from '@common/album-favorites'
import type { AlbumSong, MusicAlbum } from '@renderer/services/api-types'
import type { AudioTrack } from '@renderer/stores/audio-player'
import { trackKey } from '@renderer/utils/album'

/** 收藏的纯函数层（可脱离 Electron 单测）：曲目 ↔ 收藏项 ↔ 播放条目、快照对齐、时长合计 */

/** 曲库里的曲目 → 收藏项（快照） */
export function toFavoriteTrack(album: MusicAlbum, song: AlbumSong, now: number = Date.now()): FavoriteTrack {
  return {
    key: trackKey(album, song),
    sid: String(album.sid),
    songsId: String(song.songs_id),
    name: song.songs_name || '',
    albumTitle: album.title || '',
    singer: album.singer || '',
    cover: album.image || '',
    time: song.songs_time || null,
    url: song.url || '',
    favoritedAt: now,
  }
}

/**
 * 播放队列条目 → 收藏项：队列里只有 AudioTrack，没有时长快照，
 * time 落 null，等下次进专辑页由 refreshFavoriteSnapshots 补齐。
 */
export function favoriteFromTrack(track: AudioTrack, now: number = Date.now()): FavoriteTrack {
  return {
    key: track.key,
    sid: track.sid,
    songsId: track.songsId,
    name: track.name,
    albumTitle: track.albumTitle,
    singer: track.singer,
    cover: track.cover,
    time: null,
    url: track.url,
    favoritedAt: now,
  }
}

/** 收藏项 → 播放条目（专辑已下架 / 曲库未加载时的兜底播放入口） */
export function favoriteToAudioTrack(favorite: FavoriteTrack): AudioTrack {
  return {
    key: favorite.key,
    songsId: favorite.songsId,
    sid: favorite.sid,
    name: favorite.name,
    url: favorite.url,
    cover: favorite.cover,
    albumTitle: favorite.albumTitle,
    singer: favorite.singer,
  }
}

export interface FavoriteLookupEntry {
  album: MusicAlbum
  song: AlbumSong
}

/** 全曲库索引：key 与收藏项同口径，一次建表后刷新快照是 O(收藏数) */
export function buildFavoriteLookup(albums: readonly MusicAlbum[]): Map<string, FavoriteLookupEntry> {
  const lookup = new Map<string, FavoriteLookupEntry>()
  for (const album of albums) {
    for (const song of album.song)
      lookup.set(trackKey(album, song), { album, song })
  }
  return lookup
}

/**
 * 用实时曲库对齐收藏快照：命中才更新，未命中（下架 / 未加载）保持原样。
 * 无变化返回 changed=false，调用方据此跳过写盘，进页面不产生无谓 IO。
 */
export function refreshFavoriteSnapshots(
  items: readonly FavoriteTrack[],
  lookup: ReadonlyMap<string, FavoriteLookupEntry>,
): { items: FavoriteTrack[], changed: boolean } {
  let changed = false
  const next = items.map((item) => {
    const hit = lookup.get(item.key)
    if (!hit)
      return item
    const fresh = toFavoriteTrack(hit.album, hit.song, item.favoritedAt)
    // 音源只在拿到新地址时覆盖：实时曲库缺源（伴奏 url 为 null）多为占位，
    // 抹掉旧快照会让本可播放的收藏直接失效；旧地址真死了由 brokenUrls 置灰兜底
    if (!fresh.url)
      fresh.url = item.url
    const same = fresh.name === item.name
      && fresh.albumTitle === item.albumTitle
      && fresh.singer === item.singer
      && fresh.cover === item.cover
      && fresh.time === item.time
      && fresh.url === item.url
    if (same)
      return item
    changed = true
    return fresh
  })
  return { items: next, changed }
}

/** 'm:ss' / 'h:mm:ss' → 秒；缺失或不可解析按 0 */
export function favoriteTimeSeconds(time: string | null): number {
  if (!time)
    return 0
  const parts = time.split(':').map(Number)
  if (parts.some(part => !Number.isFinite(part) || part < 0))
    return 0
  return parts.reduce((sum, part) => sum * 60 + part, 0)
}

/** 收藏列表总时长（秒）：只累计能解析出时长的条目 */
export function favoriteTotalSeconds(items: readonly FavoriteTrack[]): number {
  return items.reduce((sum, item) => sum + favoriteTimeSeconds(item.time), 0)
}
