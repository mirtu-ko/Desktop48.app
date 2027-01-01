/**
 * 影音页各数据源的本地最后成功快照（stale-while-revalidate）。
 *
 * 接口失败时页面保留上次成功的数据继续展示，并在界面上提示「当前显示上次缓存的内容」，
 * 避免第三方域临时不可用时整块内容变空。解析时逐项校验，坏数据一律丢弃回退到网络加载。
 */
import type { MusicAlbum, OfficialVideo } from '@renderer/services/api-types'
import type { OfficialSiteVideo, OfficialSiteVideoGroupData } from '@renderer/utils/official-site-video'
import { OFFICIAL_SITE_VIDEO_GROUPS } from '@renderer/utils/official-site-video'
import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'

export const ALBUMS_CACHE_STORAGE_KEY = 'desktop48:media:albums-cache:v1'
export const OFFICIAL_VIDEOS_CACHE_STORAGE_KEY = 'desktop48:media:official-videos-cache:v1'
export const OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY = 'desktop48:media:official-site-videos-cache:v1'

export interface CachedMedia<T> {
  data: T
  savedAt: number
}

export interface CachedOfficialVideoPage {
  next: string
  items: OfficialVideo[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseEnvelope(raw: string | null): { savedAt: number, data: unknown } | null {
  if (!raw)
    return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed))
      return null
    const savedAt = Number(parsed.savedAt)
    if (!Number.isFinite(savedAt) || savedAt <= 0)
      return null
    return { savedAt, data: parsed.data }
  }
  catch {
    return null
  }
}

function isAlbumSong(value: unknown): boolean {
  return isRecord(value) && typeof value.songs_name === 'string'
}

function isMusicAlbum(value: unknown): value is MusicAlbum {
  if (!isRecord(value))
    return false
  if (String(value.sid ?? '') === '' || !Array.isArray(value.song) || !value.song.every(isAlbumSong))
    return false
  return typeof value.title === 'string' && typeof value.singer === 'string'
}

export function parseCachedAlbums(raw: string | null): CachedMedia<MusicAlbum[]> | null {
  const envelope = parseEnvelope(raw)
  if (!envelope || !Array.isArray(envelope.data))
    return null
  const albums = envelope.data.filter(isMusicAlbum)
  if (!albums.length)
    return null
  return { savedAt: envelope.savedAt, data: albums }
}

export function readCachedAlbums(): CachedMedia<MusicAlbum[]> | null {
  return parseCachedAlbums(readStoredRaw(ALBUMS_CACHE_STORAGE_KEY))
}

export function writeCachedAlbums(albums: MusicAlbum[]): void {
  writeStoredRaw(ALBUMS_CACHE_STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), data: albums }))
}

function isOfficialVideo(value: unknown): value is OfficialVideo {
  if (!isRecord(value))
    return false
  return typeof value.videoId === 'number'
    && Number.isFinite(value.videoId)
    && typeof value.ctime === 'number'
    && Number.isFinite(value.ctime)
    && typeof value.title === 'string'
}

export function parseCachedOfficialVideos(raw: string | null): CachedMedia<CachedOfficialVideoPage> | null {
  const envelope = parseEnvelope(raw)
  if (!envelope || !isRecord(envelope.data))
    return null
  const { next, items } = envelope.data
  if (typeof next !== 'string' || !Array.isArray(items))
    return null
  const validItems = items.filter(isOfficialVideo)
  if (!validItems.length)
    return null
  return { savedAt: envelope.savedAt, data: { next, items: validItems } }
}

export function readCachedOfficialVideos(): CachedMedia<CachedOfficialVideoPage> | null {
  return parseCachedOfficialVideos(readStoredRaw(OFFICIAL_VIDEOS_CACHE_STORAGE_KEY))
}

export function writeCachedOfficialVideos(page: CachedOfficialVideoPage): void {
  writeStoredRaw(OFFICIAL_VIDEOS_CACHE_STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), data: page }))
}

function isOfficialSiteVideo(value: unknown): value is OfficialSiteVideo {
  if (!isRecord(value))
    return false
  return typeof value.id === 'string' && value.id !== ''
    && typeof value.title === 'string'
    && typeof value.image === 'string'
    && typeof value.href === 'string' && /^https?:\/\//i.test(value.href)
    && typeof value.groupKey === 'string'
    && typeof value.gid === 'number' && Number.isFinite(value.gid)
    && typeof value.addTime === 'number' && Number.isFinite(value.addTime)
    && typeof value.catname === 'string'
    && typeof value.categoryKey === 'string'
}

export function parseCachedOfficialSiteVideos(
  raw: string | null,
): CachedMedia<Record<string, OfficialSiteVideoGroupData>> | null {
  const envelope = parseEnvelope(raw)
  if (!envelope || !isRecord(envelope.data))
    return null
  const groups: Record<string, OfficialSiteVideoGroupData> = {}
  for (const group of OFFICIAL_SITE_VIDEO_GROUPS) {
    const cachedGroup = envelope.data[group.key]
    if (!isRecord(cachedGroup) || !Array.isArray(cachedGroup.items))
      continue
    const items = cachedGroup.items.filter(isOfficialSiteVideo)
    groups[group.key] = { gid: group.gid, groupKey: group.key, items }
  }
  if (!Object.keys(groups).length)
    return null
  return { savedAt: envelope.savedAt, data: groups }
}

export function readCachedOfficialSiteVideos(): CachedMedia<Record<string, OfficialSiteVideoGroupData>> | null {
  return parseCachedOfficialSiteVideos(readStoredRaw(OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY))
}

export function writeCachedOfficialSiteVideos(groups: Record<string, OfficialSiteVideoGroupData>): void {
  writeStoredRaw(OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), data: groups }))
}
