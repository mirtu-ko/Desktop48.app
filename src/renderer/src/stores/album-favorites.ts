/**
 * 曲目收藏（模块级单例）：内存即真相，落盘交给主进程 album-favorites.json。
 * 变更前必须等 ensureAlbumFavoritesLoaded()，否则会用空名单覆盖磁盘。
 */
import type { FavoriteTrack } from '@common/album-favorites'
import type { MusicAlbum } from '@renderer/services/api-types'
import { ALBUM_FAVORITES_MAX, normalizeAlbumFavorites } from '@common/album-favorites'
import { buildFavoriteLookup, refreshFavoriteSnapshots } from '@renderer/utils/album-favorites'
import { computed, ref } from 'vue'

const items = ref<FavoriteTrack[]>([])
/** 空名单也是有效状态，不能反复重拉 */
const ready = ref(false)
/** 读盘失败时禁止回写，避免覆盖磁盘 */
const loadFailed = ref(false)
let inflight: Promise<void> | null = null

const keySet = computed(() => new Set(items.value.map(item => item.key)))
const count = computed(() => items.value.length)

/** 整份回传主进程；写失败只丢持久化，内存态照常生效 */
function persist(): void {
  if (typeof window === 'undefined' || !window.mainAPI?.setAlbumFavorites)
    return
  if (loadFailed.value)
    return
  // 发纯对象：reactive 的 Proxy 过不了 IPC 结构化克隆
  const snapshot = items.value.map(item => ({ ...item }))
  try {
    void window.mainAPI.setAlbumFavorites(snapshot).catch((error: unknown) => {
      console.error('[album-favorites] 收藏落盘失败:', error)
    })
  }
  catch (error) {
    console.error('[album-favorites] 收藏落盘失败:', error)
  }
}

/** 首次使用前读盘；并发调用共用同一个请求 */
export function ensureAlbumFavoritesLoaded(): Promise<void> {
  if (ready.value)
    return Promise.resolve()
  return loadAlbumFavorites()
}

/** 读失败后重试：清掉失败态重新拉一份，成功后写操作才重新放行 */
export function reloadAlbumFavorites(): Promise<void> {
  if (inflight)
    return inflight
  ready.value = false
  loadFailed.value = false
  return loadAlbumFavorites()
}

function loadAlbumFavorites(): Promise<void> {
  if (inflight)
    return inflight

  inflight = (async () => {
    try {
      if (typeof window === 'undefined' || !window.mainAPI?.getAlbumFavorites)
        throw new Error('收藏接口不可用')
      const stored = await window.mainAPI.getAlbumFavorites()
      items.value = normalizeAlbumFavorites(stored)
      loadFailed.value = false
    }
    catch (error) {
      // 读失败按空名单起步，不阻塞界面
      console.error('[album-favorites] 读取收藏失败:', error)
      loadFailed.value = true
      items.value = []
    }
    finally {
      ready.value = true
      inflight = null
    }
  })()
  return inflight
}

/** 读盘失败时内存名单不可信：禁止用空/半截数据覆盖磁盘，必须等用户重试成功 */
function assertWritable(): void {
  if (loadFailed.value)
    throw new Error('收藏列表读取失败，请重试')
}

/** 在 computed / 模板里调用可建立依赖 */
export function isFavorited(key: string): boolean {
  return keySet.value.has(key)
}

/** 切换收藏，返回切换后的状态 */
export async function toggleFavorite(favorite: FavoriteTrack): Promise<boolean> {
  await ensureAlbumFavoritesLoaded()
  assertWritable()
  const exists = keySet.value.has(favorite.key)
  if (exists) {
    items.value = items.value.filter(item => item.key !== favorite.key)
  }
  else {
    // 新收藏置顶，超上限淘汰最旧
    items.value = [favorite, ...items.value].slice(0, ALBUM_FAVORITES_MAX)
  }
  persist()
  return !exists
}

export async function removeFavorite(key: string): Promise<void> {
  await ensureAlbumFavoritesLoaded()
  assertWritable()
  if (!keySet.value.has(key))
    return
  items.value = items.value.filter(item => item.key !== key)
  persist()
}

export async function clearFavorites(): Promise<void> {
  await ensureAlbumFavoritesLoaded()
  assertWritable()
  if (!items.value.length)
    return
  items.value = []
  persist()
}

/** 用实时曲库对齐快照（改名 / 换封面 / 换音源 / 补时长），有变化才写盘 */
export function refreshSnapshots(albums: readonly MusicAlbum[]): void {
  // 专辑页拉取与读盘并发，未就绪时等名单落定再补这次对齐
  if (!ready.value) {
    void ensureAlbumFavoritesLoaded().then(() => refreshSnapshots(albums))
    return
  }
  if (loadFailed.value || !items.value.length)
    return
  const { items: next, changed } = refreshFavoriteSnapshots(items.value, buildFavoriteLookup(albums))
  if (!changed)
    return
  items.value = next
  persist()
}

export function useAlbumFavoritesStore() {
  return {
    items,
    count,
    ready,
    loadFailed,
    isFavorited,
    toggleFavorite,
    removeFavorite,
    clearFavorites,
    refreshSnapshots,
    reloadAlbumFavorites,
  }
}

export default useAlbumFavoritesStore
