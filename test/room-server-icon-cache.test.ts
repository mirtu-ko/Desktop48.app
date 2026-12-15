import { describe, expect, it } from 'vitest'
import {
  isRoomServerIconCacheFresh,
  parseRoomServerIconCache,
  ROOM_SERVER_ICON_CACHE_TTL,
  ROOM_SERVER_ICON_MISS_TTL,
  serializeRoomServerIconCache,
} from '../src/renderer/src/utils/room-server-icon-cache'

describe('room-server-icon-cache', () => {
  it('解析合法缓存并保留空头像负缓存', () => {
    const now = 1_700_000_000_000
    const raw = JSON.stringify({
      icons: {
        s1: { avatar: '/icon/s1.jpg', at: now },
        s2: { avatar: '', at: now - 1_000 },
      },
    })
    expect(parseRoomServerIconCache(raw)).toEqual({
      s1: { avatar: '/icon/s1.jpg', at: now },
      s2: { avatar: '', at: now - 1_000 },
    })
  })

  it('脏 JSON / 非法结构 / 坏条目直接丢弃', () => {
    expect(parseRoomServerIconCache(null)).toEqual({})
    expect(parseRoomServerIconCache('{bad')).toEqual({})
    expect(parseRoomServerIconCache('{"icons":[]}')).toEqual({})
    expect(parseRoomServerIconCache(JSON.stringify({
      icons: {
        's1': { avatar: 123, at: 1 },
        's2': { avatar: 'x', at: 0 },
        '': { avatar: 'x', at: 1 },
        's3': { avatar: ' /ok.jpg ', at: 5 },
      },
    }))).toEqual({ s3: { avatar: '/ok.jpg', at: 5 } })
  })

  it('序列化按时间倒序并截断到上限', () => {
    const cache = Object.fromEntries(Array.from({ length: 410 }, (_, index) => [`s${index}`, { avatar: '', at: index + 1 }]))
    expect(Object.keys(parseRoomServerIconCache(serializeRoomServerIconCache(cache)))).toHaveLength(400)
    const ordered = parseRoomServerIconCache(serializeRoomServerIconCache({
      old: { avatar: 'a', at: 1 },
      new: { avatar: 'b', at: 2 },
    }))
    expect(Object.keys(ordered)).toEqual(['new', 'old'])
  })

  it('有图标走长 TTL，空头像负缓存走短 TTL', () => {
    const now = 10_000_000
    expect(isRoomServerIconCacheFresh({ avatar: 'x', at: now - ROOM_SERVER_ICON_CACHE_TTL + 1 }, now)).toBe(true)
    expect(isRoomServerIconCacheFresh({ avatar: 'x', at: now - ROOM_SERVER_ICON_CACHE_TTL }, now)).toBe(false)
    expect(isRoomServerIconCacheFresh({ avatar: '', at: now - ROOM_SERVER_ICON_MISS_TTL + 1 }, now)).toBe(true)
    expect(isRoomServerIconCacheFresh({ avatar: '', at: now - ROOM_SERVER_ICON_MISS_TTL }, now)).toBe(false)
  })
})
