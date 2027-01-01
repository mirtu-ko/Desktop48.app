import type { MusicAlbum, OfficialVideo } from '../src/renderer/src/services/api-types'
import type { OfficialSiteVideoGroupData } from '../src/renderer/src/utils/official-site-video'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALBUMS_CACHE_STORAGE_KEY,
  OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY,
  OFFICIAL_VIDEOS_CACHE_STORAGE_KEY,
  parseCachedAlbums,
  parseCachedOfficialSiteVideos,
  parseCachedOfficialVideos,
  readCachedAlbums,
  readCachedOfficialSiteVideos,
  readCachedOfficialVideos,
  writeCachedAlbums,
  writeCachedOfficialSiteVideos,
  writeCachedOfficialVideos,
} from '../src/renderer/src/utils/media-cache'

const storage = new Map<string, string>()

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
})

function makeAlbum(extra: Partial<MusicAlbum> = {}): MusicAlbum {
  return {
    sid: 'alb-1',
    title: '第一章',
    singer: 'SNH48',
    tag: 'zj',
    image: 'https://cdn/cover.jpg',
    year: '2024',
    start_time: '1700000000',
    link: '',
    href: '',
    song: [{ songs_id: '1', songs_name: '夜风', songs_time: '3:45', url: 'https://cdn/1.mp3' }],
    ...extra,
  }
}

function makeVideo(extra: Partial<OfficialVideo> = {}): OfficialVideo {
  return {
    videoId: 2958,
    title: '宣传片',
    ctime: 1_569_813_894_000,
    ...extra,
  }
}

function makeSiteGroup(): OfficialSiteVideoGroupData {
  return {
    gid: 1,
    groupKey: 'snh',
    items: [{
      id: '1',
      title: 'MV',
      image: 'https://www.snh48.com/a.jpg',
      href: 'https://www.bilibili.com/video/BV1',
      groupKey: 'snh',
      gid: 1,
      addTime: 100,
      catname: '官方MV',
      categoryKey: 'mv',
    }],
  }
}

describe('影音本地缓存', () => {
  it('专辑缓存写入后可读回，并保留时间戳', () => {
    writeCachedAlbums([makeAlbum()])

    const cached = readCachedAlbums()
    expect(cached?.data).toHaveLength(1)
    expect(cached?.data[0].sid).toBe('alb-1')
    expect(cached?.savedAt).toBeGreaterThan(0)
    expect(storage.has(ALBUMS_CACHE_STORAGE_KEY)).toBe(true)
  })

  it('专辑缓存损坏/空数据/非法条目时返回 null 或丢弃坏项', () => {
    expect(parseCachedAlbums('not json')).toBeNull()
    expect(parseCachedAlbums(JSON.stringify({ savedAt: Date.now(), data: {} }))).toBeNull()
    expect(parseCachedAlbums(JSON.stringify({ savedAt: 1, data: [{ sid: '', song: [] }] }))).toBeNull()

    const cached = parseCachedAlbums(JSON.stringify({
      savedAt: 1,
      data: [
        makeAlbum(),
        { sid: 'bad', song: 'oops' },
        { sid: 'no-song' },
        { ...makeAlbum({ sid: 'bad-song-item' }), song: [{ songs_id: '1' }] },
      ],
    }))
    expect(cached?.data).toHaveLength(1)
    expect(cached?.data[0].sid).toBe('alb-1')
  })

  it('官方视频第一页缓存写入后可读回，坏条目被过滤', () => {
    writeCachedOfficialVideos({ next: '1569813894000', items: [makeVideo()] })

    const cached = readCachedOfficialVideos()
    expect(cached?.data.next).toBe('1569813894000')
    expect(cached?.data.items).toHaveLength(1)
    expect(storage.has(OFFICIAL_VIDEOS_CACHE_STORAGE_KEY)).toBe(true)

    const parsed = parseCachedOfficialVideos(JSON.stringify({
      savedAt: 1,
      data: { next: '0', items: [makeVideo(), { title: '缺 id' }] },
    }))
    expect(parsed?.data.items).toHaveLength(1)
    expect(parseCachedOfficialVideos(JSON.stringify({ savedAt: 1, data: { next: '0', items: [] } }))).toBeNull()
  })

  it('官网精选缓存按已知团体重建，丢弃未知团与字段不全的视频', () => {
    writeCachedOfficialSiteVideos({ snh: makeSiteGroup() })

    const cached = readCachedOfficialSiteVideos()
    expect(cached?.data.snh.items).toHaveLength(1)
    expect(storage.has(OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY)).toBe(true)

    const parsed = parseCachedOfficialSiteVideos(JSON.stringify({
      savedAt: 1,
      data: {
        snh: { items: [...makeSiteGroup().items, { id: 'x', title: '坏链接', href: 'javascript:alert(1)' }] },
        unknown: { items: [makeSiteGroup().items[0]] },
      },
    }))
    expect(Object.keys(parsed?.data ?? {})).toEqual(['snh'])
    expect(parsed?.data.snh.gid).toBe(1)
    expect(parsed?.data.snh.items).toHaveLength(1)
    expect(parseCachedOfficialSiteVideos(JSON.stringify({ savedAt: 1, data: { unknown: { items: [] } } }))).toBeNull()
  })
})
