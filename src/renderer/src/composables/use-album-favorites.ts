/**
 * 收藏交互胶水：toast、埋点、面板开合（全局共享）、收藏列表的播放动作。
 * 组件只管渲染，四类入口共用这里的副作用。
 */
import type { FavoriteTrack } from '@common/album-favorites'
import type { AlbumSong, MusicAlbum } from '@renderer/services/api-types'
import type { AudioTrack } from '@renderer/stores/audio-player'
import useAlbumFavoritesStore from '@renderer/stores/album-favorites'
import useAudioPlayerStore from '@renderer/stores/audio-player'
import { favoriteFromTrack, favoriteToAudioTrack, toFavoriteTrack } from '@renderer/utils/album-favorites'
import { confirmDanger } from '@renderer/utils/confirm'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { ref } from 'vue'

/** 只用于埋点区分入口 */
type FavoriteSource = 'detail' | 'search' | 'panel' | 'queue'

/** 模块级共享：左下角胶囊与播放条入口是同一个面板 */
const panelOpen = ref(false)

/** 收起面板：路由切换等无 setup 上下文处也可调用 */
export function closeFavoritesPanel(): void {
  panelOpen.value = false
}

function shuffleInPlace<T>(list: T[]): void {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[list[i], list[j]] = [list[j], list[i]]
  }
}

export function useAlbumFavorites() {
  const {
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
  } = useAlbumFavoritesStore()
  const { playlist, playAt, addTrack, playAlbum, isBroken } = useAudioPlayerStore()

  function trackFavorite(action: 'add' | 'remove', from: FavoriteSource): void {
    trackEvent('album:favorite', { action, from })
  }

  function favoriteErrorText(error: unknown): string {
    return error instanceof Error && error.message ? error.message : '收藏操作失败，请稍后重试'
  }

  /** 详情卡 / 搜索结果 */
  async function toggleFromSong(album: MusicAlbum, song: AlbumSong, from: FavoriteSource): Promise<void> {
    try {
      const on = await toggleFavorite(toFavoriteTrack(album, song))
      trackFavorite(on ? 'add' : 'remove', from)
      ElMessage.success(on ? `已收藏《${song.songs_name}》` : `已取消收藏《${song.songs_name}》`)
    }
    catch (error) {
      ElMessage.error(favoriteErrorText(error))
    }
  }

  /** 队列 / 面板正在播放 */
  async function toggleFromAudio(track: AudioTrack, from: FavoriteSource): Promise<void> {
    try {
      const on = await toggleFavorite(favoriteFromTrack(track))
      trackFavorite(on ? 'add' : 'remove', from)
      ElMessage.success(on ? `已收藏《${track.name}》` : `已取消收藏《${track.name}》`)
    }
    catch (error) {
      ElMessage.error(favoriteErrorText(error))
    }
  }

  /** 收藏列表行 */
  async function unfavorite(favorite: FavoriteTrack): Promise<void> {
    try {
      await removeFavorite(favorite.key)
      trackFavorite('remove', 'panel')
      ElMessage.success(`已取消收藏《${favorite.name}》`)
    }
    catch (error) {
      ElMessage.error(favoriteErrorText(error))
    }
  }

  /** 已在队列则跳播，否则用快照入队 */
  function playFavorite(favorite: FavoriteTrack): void {
    const existing = playlist.value.findIndex(track => track.key === favorite.key)
    if (existing >= 0) {
      // 收藏快照会在曲库刷新后拿到新音源，而队列条目不会自动跟随；旧 URL 可能已失效，
      // 点收藏行时要用最新快照同步队列，否则 playAt 会播放/静默跳过旧地址。
      const queueTrack = playlist.value[existing]
      if (queueTrack.url !== favorite.url)
        playlist.value[existing] = favoriteToAudioTrack(favorite)
      playAt(existing)
      return
    }
    playAt(addTrack(favoriteToAudioTrack(favorite)))
  }

  /** 过滤无音源与已失效 */
  function playAllFavorites(shuffle: boolean): boolean {
    const tracks = items.value
      .filter(favorite => favorite.url && !isBroken(favorite.url))
      .map(favoriteToAudioTrack)
    if (!tracks.length) {
      ElMessage.info('收藏里暂无可播放的曲目')
      return false
    }
    if (shuffle)
      shuffleInPlace(tracks)
    playAlbum(tracks)
    trackEvent('album:favorites_play', { from: shuffle ? 'shuffle' : 'all', count: tracks.length })
    ElMessage.success(shuffle ? `已随机播放 ${tracks.length} 首收藏` : `已播放 ${tracks.length} 首收藏`)
    return true
  }

  async function clearAllFavorites(): Promise<void> {
    if (!count.value)
      return
    const ok = await confirmDanger(`将清空 ${count.value} 首收藏曲目，此操作不可撤销。`, '清空收藏')
    if (!ok)
      return
    try {
      await clearFavorites()
      ElMessage.success('已清空收藏')
    }
    catch (error) {
      ElMessage.error(favoriteErrorText(error))
    }
  }

  async function retryLoad(): Promise<void> {
    await reloadAlbumFavorites()
  }

  function openPanel(): void {
    panelOpen.value = true
  }

  function closePanel(): void {
    closeFavoritesPanel()
  }

  function togglePanel(): void {
    panelOpen.value = !panelOpen.value
  }

  return {
    items,
    count,
    ready,
    loadFailed,
    isFavorited,
    panelOpen,
    openPanel,
    closePanel,
    togglePanel,
    toggleFromSong,
    toggleFromAudio,
    unfavorite,
    playFavorite,
    playAllFavorites,
    clearAllFavorites,
    refreshSnapshots,
    retryLoad,
  }
}
