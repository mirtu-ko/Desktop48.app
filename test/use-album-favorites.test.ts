import type { AlbumSong, MusicAlbum } from '../src/renderer/src/services/api-types'
import type { AudioTrack } from '../src/renderer/src/stores/audio-player'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { ElMessageMock, audioMock, trackEventMock } = vi.hoisted(() => {
  const message = Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  })
  const audio = {
    playlist: { value: [] as AudioTrack[] },
    playAt: vi.fn(),
    addTrack: vi.fn(),
    playAlbum: vi.fn(),
    isBroken: vi.fn(() => false),
  }
  return {
    ElMessageMock: message,
    audioMock: audio,
    trackEventMock: vi.fn(),
  }
})

vi.mock('element-plus', () => ({
  ElMessage: ElMessageMock,
  ElMessageBox: { confirm: vi.fn() },
}))
vi.mock('@renderer/utils/umami', () => ({ trackEvent: trackEventMock }))
vi.mock('@renderer/stores/audio-player', () => ({ default: () => audioMock }))

function makeTrack(key: string, url: string): AudioTrack {
  return {
    key,
    songsId: key.split(':')[1] ?? '1',
    sid: key.split(':')[0] ?? 'album',
    name: '夜风',
    url,
    cover: '',
    albumTitle: '测试专辑',
    singer: '测试成员',
  }
}

function makeAlbumAndSong(): { album: MusicAlbum, song: AlbumSong } {
  const song: AlbumSong = {
    songs_id: '1001',
    songs_name: '夜风',
    songs_time: '3:45',
    url: 'https://example.com/new.mp3',
  }
  const album: MusicAlbum = {
    sid: 'album',
    title: '测试专辑',
    singer: '测试成员',
    tag: 'zj',
    image: '',
    year: '2024',
    start_time: '',
    link: '',
    href: '',
    song: [song],
  }
  return { album, song }
}

describe('useAlbumFavorites', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    audioMock.playlist.value = []
    audioMock.isBroken.mockReturnValue(false)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('队列已有同 key 曲目时，用收藏快照的新 URL 同步后再播放', async () => {
    audioMock.playlist.value = [makeTrack('album:1001', 'https://example.com/old.mp3')]
    const { useAlbumFavorites } = await import('../src/renderer/src/composables/use-album-favorites')
    const { playFavorite } = useAlbumFavorites()

    playFavorite({
      key: 'album:1001',
      sid: 'album',
      songsId: '1001',
      name: '夜风',
      albumTitle: '测试专辑',
      singer: '测试成员',
      cover: '',
      time: '3:45',
      url: 'https://example.com/new.mp3',
      favoritedAt: 1,
    })

    expect(audioMock.playlist.value[0]?.url).toBe('https://example.com/new.mp3')
    expect(audioMock.playAt).toHaveBeenCalledWith(0)
  })

  it('收藏读盘失败时操作不报成功，并提示重试', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('window', {
      mainAPI: {
        getAlbumFavorites: vi.fn().mockRejectedValue(new Error('read failed')),
        setAlbumFavorites: vi.fn().mockResolvedValue(undefined),
      },
    })
    const { useAlbumFavorites } = await import('../src/renderer/src/composables/use-album-favorites')
    const { toggleFromSong } = useAlbumFavorites()
    const { album, song } = makeAlbumAndSong()

    await toggleFromSong(album, song, 'detail')

    expect(ElMessageMock.success).not.toHaveBeenCalled()
    expect(ElMessageMock.error).toHaveBeenCalledWith('收藏列表读取失败，请重试')
    expect(audioMock.playAt).not.toHaveBeenCalled()
  })
})
