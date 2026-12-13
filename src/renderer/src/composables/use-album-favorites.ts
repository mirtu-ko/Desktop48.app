/**
 * 曲目收藏的交互胶水层：提示文案、埋点、面板开合（全局共享）、收藏列表的播放动作。
 *
 * 组件只管渲染，所有「收藏 / 取消 / 播放收藏」的副作用收敛在这里，
 * 四个入口（详情卡、搜索、面板行、面板正在播放）不会各弹一套 toast、各报一次埋点。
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

/** 收藏动作来源：只用于埋点区分入口 */
type FavoriteSource = 'detail' | 'search' | 'panel' | 'queue'

/**
 * 收藏面板开合：模块级共享——左下角胶囊与播放条里的入口是同一个面板，
 * 从胶囊点开、面板里起播后胶囊换成播放条，面板保持打开、只换锚点。
 */
const panelOpen = ref(false)

function shuffleInPlace<T>(list: T[]): void {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[list[i], list[j]] = [list[j], list[i]]
  }
}

export function useAlbumFavorites() {
  const { items, count, ready, isFavorited, toggleFavorite, removeFavorite, clearFavorites, refreshSnapshots } = useAlbumFavoritesStore()
  const { playlist, playAt, addTrack, playAlbum, isBroken } = useAudioPlayerStore()

  function trackFavorite(action: 'add' | 'remove', from: FavoriteSource): void {
    trackEvent('album:favorite', { action, from })
  }

  /** 详情卡 / 搜索结果：按专辑 + 曲目切换 */
  async function toggleFromSong(album: MusicAlbum, song: AlbumSong, from: FavoriteSource): Promise<void> {
    const on = await toggleFavorite(toFavoriteTrack(album, song))
    trackFavorite(on ? 'add' : 'remove', from)
    ElMessage.success(on ? `已收藏《${song.songs_name}》` : `已取消收藏《${song.songs_name}》`)
  }

  /** 播放队列 / 面板「正在播放」：队列条目没有时长，time 先落 null，进专辑页后由快照刷新补齐 */
  async function toggleFromAudio(track: AudioTrack, from: FavoriteSource): Promise<void> {
    const on = await toggleFavorite(favoriteFromTrack(track))
    trackFavorite(on ? 'add' : 'remove', from)
    ElMessage.success(on ? `已收藏《${track.name}》` : `已取消收藏《${track.name}》`)
  }

  /** 收藏列表行：点星即取消 */
  async function unfavorite(favorite: FavoriteTrack): Promise<void> {
    await removeFavorite(favorite.key)
    trackFavorite('remove', 'panel')
    ElMessage.success(`已取消收藏《${favorite.name}》`)
  }

  /** 面板行点击：已在队列则跳播，否则用快照入队（专辑下架也能播） */
  function playFavorite(favorite: FavoriteTrack): void {
    const existing = playlist.value.findIndex(track => track.key === favorite.key)
    if (existing >= 0) {
      playAt(existing)
      return
    }
    playAt(addTrack(favoriteToAudioTrack(favorite)))
  }

  /** 播放全部 / 随机：过滤无音源与已标记失效的条目 */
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
    await clearFavorites()
    ElMessage.success('已清空收藏')
  }

  function openPanel(): void {
    panelOpen.value = true
  }

  function closePanel(): void {
    panelOpen.value = false
  }

  function togglePanel(): void {
    panelOpen.value = !panelOpen.value
  }

  return {
    items,
    count,
    ready,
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
  }
}
