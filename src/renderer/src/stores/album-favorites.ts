/**
 * 曲目收藏（模块级单例）：内存即真相，落盘交给主进程 album-favorites.json。
 *
 * 与 stores/room-pins.ts 同一套单例写法，区别在存储：收藏是用户资产，不能随清缓存消失，
 * 因此走 IPC 落到 userData（主进程 300 ms 防抖写盘，见 main/album-favorites-store.ts）。
 *
 * 变更一律先等 ensureAlbumFavoritesLoaded()：启动瞬间就点收藏时，若直接拿空名单回写，
 * 会把磁盘上已有的收藏整份覆盖掉。
 */
import type { FavoriteTrack } from '@common/album-favorites'
import type { MusicAlbum } from '@renderer/services/api-types'
import { ALBUM_FAVORITES_MAX, normalizeAlbumFavorites } from '@common/album-favorites'
import { buildFavoriteLookup, refreshFavoriteSnapshots } from '@renderer/utils/album-favorites'
import { computed, ref } from 'vue'

const items = ref<FavoriteTrack[]>([])
/** 是否已从主进程读过：空名单也是有效状态，不能反复重拉 */
const ready = ref(false)
/** 读盘失败：内存里是空名单，但绝不能回写——否则会把磁盘上已有的收藏整份覆盖掉 */
const loadFailed = ref(false)
let inflight: Promise<void> | null = null

const keySet = computed(() => new Set(items.value.map(item => item.key)))
const count = computed(() => items.value.length)

/** 整份回传主进程：写入失败只丢持久化，本次会话的内存态照常生效 */
function persist(): void {
  if (typeof window === 'undefined' || !window.mainAPI?.setAlbumFavorites)
    return
  if (loadFailed.value)
    return
  // 必须发纯对象：reactive 数组里的元素是 Proxy，过不了 IPC 的结构化克隆（会抛 DataCloneError）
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
  if (inflight)
    return inflight

  inflight = (async () => {
    try {
      if (typeof window === 'undefined' || !window.mainAPI?.getAlbumFavorites)
        return
      const stored = await window.mainAPI.getAlbumFavorites()
      items.value = normalizeAlbumFavorites(stored)
    }
    catch (error) {
      // 读失败按空名单起步，不阻塞界面；下次启动再试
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

/** 该曲目是否已收藏（在 computed / 模板里调用可建立依赖） */
export function isFavorited(key: string): boolean {
  return keySet.value.has(key)
}

/** 切换收藏，返回切换后的状态 */
export async function toggleFavorite(favorite: FavoriteTrack): Promise<boolean> {
  await ensureAlbumFavoritesLoaded()
  const exists = keySet.value.has(favorite.key)
  if (exists) {
    items.value = items.value.filter(item => item.key !== favorite.key)
  }
  else {
    // 新收藏置顶（列表按收藏时间倒序展示）；超上限淘汰最旧的一条
    items.value = [favorite, ...items.value].slice(0, ALBUM_FAVORITES_MAX)
  }
  persist()
  return !exists
}

export async function removeFavorite(key: string): Promise<void> {
  await ensureAlbumFavoritesLoaded()
  if (!keySet.value.has(key))
    return
  items.value = items.value.filter(item => item.key !== key)
  persist()
}

export async function clearFavorites(): Promise<void> {
  await ensureAlbumFavoritesLoaded()
  if (!items.value.length)
    return
  items.value = []
  persist()
}

/**
 * 用实时曲库对齐快照（改名 / 换封面 / 换音源 / 补时长）：有变化才写盘。
 * 由专辑页拉完曲库后调用；曲库没加载时收藏列表用旧快照渲染，不受影响。
 */
export function refreshSnapshots(albums: readonly MusicAlbum[]): void {
  // 读盘还没完成时先挂起：专辑页拉取与收藏读盘是并发的，直接 return 会让
  // 首次进页的这次对齐被静默跳过且不再补。失败态下 ready 也会置真，随后按空名单返回
  if (!ready.value) {
    void ensureAlbumFavoritesLoaded().then(() => refreshSnapshots(albums))
    return
  }
  if (!items.value.length)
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
  }
}

export default useAlbumFavoritesStore
