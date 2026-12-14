import type { FavoriteTrack } from '../src/common/album-favorites'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 渲染层收藏 store：读盘失败时不能拿空名单去覆盖磁盘。
 * 这里只 mock 主进程 IPC（window.mainAPI），store 的真实内存状态与清洗逻辑照常执行。
 */

function makeFavorite(sid: string, songsId: string): FavoriteTrack {
  return {
    key: `${sid}:${songsId}`,
    sid,
    songsId,
    name: `歌曲 ${songsId}`,
    albumTitle: '测试专辑',
    singer: '测试成员',
    cover: '',
    time: null,
    url: `https://example.com/${songsId}.mp3`,
    favoritedAt: 1,
  }
}

describe('renderer album-favorites store', () => {
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.resetModules()
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    consoleError.mockRestore()
  })

  it('读盘失败后写操作抛错且不动磁盘，重试成功后恢复', async () => {
    const stored = makeFavorite('stored', '1')
    const mainAPI = {
      getAlbumFavorites: vi.fn()
        .mockRejectedValueOnce(new Error('read failed'))
        .mockResolvedValueOnce([stored]),
      setAlbumFavorites: vi.fn().mockResolvedValue(undefined),
    }
    vi.stubGlobal('window', { mainAPI })
    const store = await import('../src/renderer/src/stores/album-favorites')

    await store.ensureAlbumFavoritesLoaded()
    const view = store.useAlbumFavoritesStore()
    expect(view.loadFailed.value).toBe(true)
    expect(view.items.value).toEqual([])

    await expect(store.toggleFavorite(makeFavorite('new', '2'))).rejects.toThrow('收藏列表读取失败')
    expect(view.items.value).toEqual([])
    expect(mainAPI.setAlbumFavorites).not.toHaveBeenCalled()

    await store.reloadAlbumFavorites()
    expect(view.loadFailed.value).toBe(false)
    expect(view.items.value.map(item => item.key)).toEqual(['stored:1'])

    await store.toggleFavorite(makeFavorite('new', '2'))
    expect(view.items.value.map(item => item.key)).toEqual(['new:2', 'stored:1'])
    expect(mainAPI.setAlbumFavorites).toHaveBeenCalledTimes(1)
    const persisted = mainAPI.setAlbumFavorites.mock.calls[0][0] as FavoriteTrack[]
    expect(persisted.map(item => item.key)).toEqual(['new:2', 'stored:1'])
  })

  it('读盘失败时 remove/clear 也不改内存、不写磁盘', async () => {
    const mainAPI = {
      getAlbumFavorites: vi.fn().mockRejectedValue(new Error('read failed')),
      setAlbumFavorites: vi.fn().mockResolvedValue(undefined),
    }
    vi.stubGlobal('window', { mainAPI })
    const store = await import('../src/renderer/src/stores/album-favorites')

    await store.ensureAlbumFavoritesLoaded()
    await expect(store.removeFavorite('stored:1')).rejects.toThrow('收藏列表读取失败')
    await expect(store.clearFavorites()).rejects.toThrow('收藏列表读取失败')
    expect(store.useAlbumFavoritesStore().items.value).toEqual([])
    expect(mainAPI.setAlbumFavorites).not.toHaveBeenCalled()
  })
})
