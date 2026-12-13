/**
 * 曲目收藏 IPC：读 / 整份写两个通道。
 *
 * 收藏归主进程持有（album-favorites.json），渲染层只镜像并回传完整列表；
 * 校验与清洗在 AlbumFavoritesStore.setFavorites 内完成（不信任 IPC 入参）。
 */
import { AlbumFavoritesStore } from '../album-favorites-store'
import { handleTraced } from './trace'

export function registerAlbumFavoritesIPC(): void {
  const store = () => AlbumFavoritesStore.instance()
  handleTraced('getAlbumFavorites', async () => store().getFavorites())
  handleTraced('setAlbumFavorites', async (_event, items) => store().setFavorites(items))
}
