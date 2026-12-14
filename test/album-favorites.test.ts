import type { FavoriteTrack } from '../src/common/album-favorites'
import type { AlbumSong, MusicAlbum } from '../src/renderer/src/services/api-types'
import { describe, expect, it } from 'vitest'
import { ALBUM_FAVORITES_MAX, normalizeAlbumFavorites, normalizeFavorite } from '../src/common/album-favorites'
import {
  buildFavoriteLookup,
  favoriteFromTrack,
  favoriteTimeSeconds,
  favoriteToAudioTrack,
  favoriteTotalSeconds,
  refreshFavoriteSnapshots,
  toFavoriteTrack,
} from '../src/renderer/src/utils/album-favorites'

function makeSong(extra: Partial<AlbumSong> = {}): AlbumSong {
  return { songs_id: '1001', songs_name: '夜风', songs_time: '3:45', url: 'https://cdn/night.mp3', ...extra }
}

function makeAlbum(extra: Partial<MusicAlbum> = {}): MusicAlbum {
  return {
    sid: 'alb-1',
    title: '第一章',
    singer: 'SNH48',
    tag: 'zj',
    image: 'https://cdn/cover.jpg',
    year: '2024',
    start_time: '',
    link: '',
    href: '',
    song: [makeSong()],
    ...extra,
  }
}

function makeFavorite(extra: Partial<FavoriteTrack> = {}): FavoriteTrack {
  return {
    key: 'alb-1:1001',
    sid: 'alb-1',
    songsId: '1001',
    name: '夜风',
    albumTitle: '第一章',
    singer: 'SNH48',
    cover: 'https://cdn/cover.jpg',
    time: '3:45',
    url: 'https://cdn/night.mp3',
    favoritedAt: 1_700_000_000_000,
    ...extra,
  }
}

describe('normalizeFavorite', () => {
  it('保留完整条目并原样返回可识别字段', () => {
    expect(normalizeFavorite(makeFavorite())).toEqual(makeFavorite())
  })

  it('key 一律由 sid/songsId 重拼，不信任存量值', () => {
    const favorite = normalizeFavorite(makeFavorite({ key: '乱写的键' }))
    expect(favorite?.key).toBe('alb-1:1001')
  })

  it('缺 sid 或 songsId 的条目直接丢弃', () => {
    expect(normalizeFavorite(makeFavorite({ sid: '' }))).toBeNull()
    expect(normalizeFavorite(makeFavorite({ songsId: '' }))).toBeNull()
    expect(normalizeFavorite(null)).toBeNull()
    expect(normalizeFavorite('alb-1:1001')).toBeNull()
  })

  it('非字符串字段逐个兜底：文本归空串、time 归 null、时间戳归 0', () => {
    const favorite = normalizeFavorite({
      sid: 'alb-1',
      songsId: '1001',
      name: 42,
      albumTitle: null,
      singer: {},
      cover: [],
      time: 345,
      url: undefined,
      favoritedAt: 'yesterday',
    })
    expect(favorite).toEqual({
      key: 'alb-1:1001',
      sid: 'alb-1',
      songsId: '1001',
      name: '',
      albumTitle: '',
      singer: '',
      cover: '',
      time: null,
      url: '',
      favoritedAt: 0,
    })
  })

  it('收藏时间取整，负值按未知处理', () => {
    expect(normalizeFavorite(makeFavorite({ favoritedAt: 1234.9 }))?.favoritedAt).toBe(1234)
    expect(normalizeFavorite(makeFavorite({ favoritedAt: -1 }))?.favoritedAt).toBe(0)
  })
})

describe('normalizeAlbumFavorites', () => {
  it('兼容 { items } 信封与裸数组，其余形态一律空名单', () => {
    const items = [makeFavorite()]
    expect(normalizeAlbumFavorites({ items })).toHaveLength(1)
    expect(normalizeAlbumFavorites(items)).toHaveLength(1)
    expect(normalizeAlbumFavorites(null)).toEqual([])
    expect(normalizeAlbumFavorites({ items: 'nope' })).toEqual([])
    expect(normalizeAlbumFavorites([null, 1, 'x'])).toEqual([])
  })

  it('按 key 去重，保留更晚收藏的一条', () => {
    const older = makeFavorite({ favoritedAt: 100, name: '旧名' })
    const newer = makeFavorite({ favoritedAt: 200, name: '新名' })
    const list = normalizeAlbumFavorites([older, newer])
    expect(list).toHaveLength(1)
    expect(list[0].name).toBe('新名')
  })

  it('按收藏时间倒序', () => {
    const list = normalizeAlbumFavorites([
      makeFavorite({ sid: 'a', songsId: '1', favoritedAt: 100 }),
      makeFavorite({ sid: 'b', songsId: '2', favoritedAt: 300 }),
      makeFavorite({ sid: 'c', songsId: '3', favoritedAt: 200 }),
    ])
    expect(list.map(item => item.key)).toEqual(['b:2', 'c:3', 'a:1'])
  })

  it('超上限截断，保留最新的那些', () => {
    const many = Array.from({ length: ALBUM_FAVORITES_MAX + 5 }, (_, index) =>
      makeFavorite({ sid: 'alb', songsId: String(index), favoritedAt: index + 1 }))
    const list = normalizeAlbumFavorites(many)
    expect(list).toHaveLength(ALBUM_FAVORITES_MAX)
    expect(list[0].songsId).toBe(String(ALBUM_FAVORITES_MAX + 4))
  })
})

describe('toFavoriteTrack / favoriteFromTrack / favoriteToAudioTrack', () => {
  it('专辑与曲目字段落到收藏项对应位置', () => {
    expect(toFavoriteTrack(makeAlbum(), makeSong(), 999)).toEqual({
      key: 'alb-1:1001',
      sid: 'alb-1',
      songsId: '1001',
      name: '夜风',
      albumTitle: '第一章',
      singer: 'SNH48',
      cover: 'https://cdn/cover.jpg',
      time: '3:45',
      url: 'https://cdn/night.mp3',
      favoritedAt: 999,
    })
  })

  it('无音源 / 无时长的曲目落空串与 null', () => {
    const favorite = toFavoriteTrack(makeAlbum(), makeSong({ url: null, songs_time: null }), 1)
    expect(favorite.url).toBe('')
    expect(favorite.time).toBeNull()
  })

  it('从播放队列收藏时时长未知，落 null', () => {
    const favorite = favoriteFromTrack({
      key: 'alb-1:1001',
      songsId: '1001',
      sid: 'alb-1',
      name: '夜风',
      url: 'https://cdn/night.mp3',
      cover: 'https://cdn/cover.jpg',
      albumTitle: '第一章',
      singer: 'SNH48',
    }, 7)
    expect(favorite.time).toBeNull()
    expect(favorite.favoritedAt).toBe(7)
    expect(favorite.key).toBe('alb-1:1001')
  })

  it('收藏项转播放条目时字段一一对应', () => {
    expect(favoriteToAudioTrack(makeFavorite())).toEqual({
      key: 'alb-1:1001',
      songsId: '1001',
      sid: 'alb-1',
      name: '夜风',
      url: 'https://cdn/night.mp3',
      cover: 'https://cdn/cover.jpg',
      albumTitle: '第一章',
      singer: 'SNH48',
    })
  })
})

describe('refreshFavoriteSnapshots', () => {
  it('命中实时曲库时更新改名 / 封面 / 音源，保留收藏时间', () => {
    const favorite = makeFavorite({ name: '旧名', cover: '', url: '', favoritedAt: 5 })
    const album = makeAlbum({ image: 'https://cdn/new.jpg' })
    const lookup = buildFavoriteLookup([album])
    const { items, changed } = refreshFavoriteSnapshots([favorite], lookup)

    expect(changed).toBe(true)
    expect(items[0].name).toBe('夜风')
    expect(items[0].cover).toBe('https://cdn/new.jpg')
    expect(items[0].url).toBe('https://cdn/night.mp3')
    expect(items[0].favoritedAt).toBe(5)
  })

  it('未命中（下架 / 曲库未加载）原样保留', () => {
    const favorite = makeFavorite({ sid: 'gone', songsId: '404' })
    const { items, changed } = refreshFavoriteSnapshots([favorite], buildFavoriteLookup([makeAlbum()]))
    expect(changed).toBe(false)
    expect(items[0]).toBe(favorite)
  })

  it('内容一致时 changed=false 且对象引用不变（跳过写盘与重渲染）', () => {
    const favorite = makeFavorite()
    const { items, changed } = refreshFavoriteSnapshots([favorite], buildFavoriteLookup([makeAlbum()]))
    expect(changed).toBe(false)
    expect(items[0]).toBe(favorite)
  })

  it('从播放条收藏来的空时长会被补齐', () => {
    const favorite = makeFavorite({ time: null })
    const { items, changed } = refreshFavoriteSnapshots([favorite], buildFavoriteLookup([makeAlbum()]))
    expect(changed).toBe(true)
    expect(items[0].time).toBe('3:45')
  })

  it('实时曲库缺音源（url 为 null）时保留旧快照地址，只在拿到新地址时覆盖', () => {
    const favorite = makeFavorite({ url: 'https://cdn/old.mp3' })
    const album = makeAlbum({ song: [makeSong({ url: null })] })
    const { items, changed } = refreshFavoriteSnapshots([favorite], buildFavoriteLookup([album]))

    expect(changed).toBe(false)
    expect(items[0].url).toBe('https://cdn/old.mp3')

    // 拿到新地址时照常覆盖
    const updated = makeAlbum({ song: [makeSong({ url: 'https://cdn/new.mp3' })] })
    const again = refreshFavoriteSnapshots([favorite], buildFavoriteLookup([updated]))
    expect(again.changed).toBe(true)
    expect(again.items[0].url).toBe('https://cdn/new.mp3')
  })
})

describe('收藏时长', () => {
  it('m:ss 与 h:mm:ss 都按秒解析', () => {
    expect(favoriteTimeSeconds('3:45')).toBe(225)
    expect(favoriteTimeSeconds('1:02:03')).toBe(3723)
  })

  it('缺失或不可解析按 0', () => {
    expect(favoriteTimeSeconds(null)).toBe(0)
    expect(favoriteTimeSeconds('')).toBe(0)
    expect(favoriteTimeSeconds('--:--')).toBe(0)
    expect(favoriteTimeSeconds('-1:30')).toBe(0)
  })

  it('总时长只累计能解析的条目', () => {
    expect(favoriteTotalSeconds([
      makeFavorite({ time: '3:00' }),
      makeFavorite({ time: '4:30' }),
      makeFavorite({ time: null }),
    ])).toBe(450)
  })
})
