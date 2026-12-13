import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AlbumFavoritesStore } from '../src/main/album-favorites-store'

/**
 * 曲目收藏落盘（album-favorites.json）：
 * - 读盘时清洗脏数据、按 key 去重、按收藏时间倒序；
 * - 改动先进内存（读立刻可见），300 ms 内合并成一次写盘；
 * - 内容没变不写盘，退出流程由 flush() 强制落盘。
 */
function tempFavoritesFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'desktop48-favorites-')), 'album-favorites.json')
}

function readItems(filePath: string): unknown[] {
  return (JSON.parse(readFileSync(filePath, 'utf8')) as { items: unknown[] }).items
}

afterEach(() => {
  vi.useRealTimers()
})

describe('albumFavoritesStore.init', () => {
  it('文件不存在时按空名单起步，并落一个空信封', () => {
    const filePath = tempFavoritesFile()
    const store = new AlbumFavoritesStore(filePath)
    store.init()

    expect(store.getFavorites()).toEqual([])
    expect(existsSync(filePath)).toBe(true)
    expect(readItems(filePath)).toEqual([])
  })

  it('脏文件：丢残缺条目、按 key 去重保留较晚的一条、倒序后回写清洗结果', () => {
    const filePath = tempFavoritesFile()
    writeFileSync(filePath, JSON.stringify({
      items: [
        { sid: 'a', songsId: '1', name: '旧名', favoritedAt: 100 },
        { sid: 'a', songsId: '1', name: '新名', favoritedAt: 200 },
        { songsId: '2' },
        { sid: 'b', songsId: '3', favoritedAt: 300, time: 12 },
      ],
    }))

    const store = new AlbumFavoritesStore(filePath)
    store.init()

    const favorites = store.getFavorites()
    expect(favorites.map(item => item.key)).toEqual(['b:3', 'a:1'])
    expect(favorites[1].name).toBe('新名')
    expect(favorites[0].time).toBeNull()

    // 回写后的文件同样只剩清洗过的两条
    expect(readItems(filePath)).toHaveLength(2)
    expect((readItems(filePath)[0] as { key: string }).key).toBe('b:3')
  })

  it('文件内容已是干净数据时启动不重写（不生成 .bak）', () => {
    const filePath = tempFavoritesFile()
    // 键序与 normalizeFavorite 的输出一致，保证「清洗后内容」与文件逐字节相同
    writeFileSync(filePath, JSON.stringify({
      items: [{
        key: 'a:1',
        sid: 'a',
        songsId: '1',
        name: '夜风',
        albumTitle: '',
        singer: '',
        cover: '',
        time: null,
        url: '',
        favoritedAt: 100,
      }],
    }))
    const before = readFileSync(filePath, 'utf8')

    const store = new AlbumFavoritesStore(filePath)
    store.init()

    expect(store.getFavorites()).toHaveLength(1)
    expect(readFileSync(filePath, 'utf8')).toBe(before)
    expect(existsSync(`${filePath}.bak`)).toBe(false)
  })
})

describe('albumFavoritesStore.setFavorites', () => {
  it('内存立刻可见，但防抖窗口内不落盘', () => {
    vi.useFakeTimers()
    const filePath = tempFavoritesFile()
    const store = new AlbumFavoritesStore(filePath)
    store.init()
    const before = readFileSync(filePath, 'utf8')

    store.setFavorites([{ sid: 'a', songsId: '1', name: '夜风', favoritedAt: 100 }])
    expect(store.getFavorites()).toHaveLength(1)
    expect(readFileSync(filePath, 'utf8')).toBe(before)

    vi.advanceTimersByTime(299)
    expect(readFileSync(filePath, 'utf8')).toBe(before)

    vi.advanceTimersByTime(1)
    expect(readItems(filePath)).toHaveLength(1)
    expect((readItems(filePath)[0] as { key: string }).key).toBe('a:1')
  })

  it('flush() 立即落盘，且只写一次', () => {
    const filePath = tempFavoritesFile()
    const store = new AlbumFavoritesStore(filePath)
    store.init()

    store.setFavorites([
      { sid: 'a', songsId: '1', favoritedAt: 100 },
      { sid: 'b', songsId: '2', favoritedAt: 200 },
    ])
    store.flush()

    expect(readItems(filePath).map(item => (item as { key: string }).key)).toEqual(['b:2', 'a:1'])
  })

  it('内容与当前一致时跳过写盘', () => {
    const filePath = tempFavoritesFile()
    const store = new AlbumFavoritesStore(filePath)
    store.init()
    store.setFavorites([{ sid: 'a', songsId: '1', favoritedAt: 100 }])
    store.flush()

    const before = readFileSync(filePath, 'utf8')
    store.setFavorites([{ sid: 'a', songsId: '1', favoritedAt: 100 }])
    store.flush()
    expect(readFileSync(filePath, 'utf8')).toBe(before)
  })

  it('超上限时淘汰最旧的一条', () => {
    const filePath = tempFavoritesFile()
    const store = new AlbumFavoritesStore(filePath)
    store.init()
    store.setFavorites(Array.from({ length: 1005 }, (_, index) => ({
      sid: 'a',
      songsId: String(index),
      favoritedAt: index + 1,
    })))
    store.flush()

    const favorites = store.getFavorites()
    expect(favorites).toHaveLength(1000)
    expect(favorites[0].songsId).toBe('1004')
    expect(favorites.some(item => item.songsId === '0')).toBe(false)
  })

  it('非法载荷直接抛错，不污染内存', () => {
    const filePath = tempFavoritesFile()
    const store = new AlbumFavoritesStore(filePath)
    store.init()
    store.setFavorites([{ sid: 'a', songsId: '1', favoritedAt: 100 }])

    expect(() => store.setFavorites('nope')).toThrow()
    expect(() => store.setFavorites(null)).toThrow()
    expect(store.getFavorites()).toHaveLength(1)
  })
})
