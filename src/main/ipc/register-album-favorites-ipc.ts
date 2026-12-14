/** 曲目收藏 IPC：读 / 整份写。收藏归主进程，渲染层只镜像；校验在 setFavorites 内完成 */
import { AlbumFavoritesStore } from '../album-favorites-store'
import { handleTraced } from './trace'

export function registerAlbumFavoritesIPC(): void {
  const store = () => AlbumFavoritesStore.instance()
  handleTraced('getAlbumFavorites', async () => store().getFavorites())
  handleTraced('setAlbumFavorites', async (_event, items) => store().setFavorites(items))
}
