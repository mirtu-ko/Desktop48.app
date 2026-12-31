import { describe, expect, it } from 'vitest'
import { resolveRoomBackground, resolveRoomBackgroundValue, roomBackgroundPositionForSize } from '../src/renderer/src/utils/room-background'

describe('房间聊天背景', () => {
  it('当前用户背景优先于房间级背景；显式 default 覆盖房间背景并回落应用默认', () => {
    expect(resolveRoomBackgroundValue({ userChatConfigBgImg: '/user.png', roomBgImg: '/room.png' })).toBe('/user.png')
    expect(resolveRoomBackgroundValue({ userChatConfigBgImg: '', roomBgImg: '/room.png' })).toBe('/room.png')
    expect(resolveRoomBackgroundValue({ userChatConfigBgImg: 'default', roomBgImg: '/room.png' })).toBe('')
    expect(resolveRoomBackgroundValue({ userChatConfigBgImg: 'DEFAULT', roomBgImg: '#1e3a8a' })).toBe('')
    expect(resolveRoomBackgroundValue({ roomBgImg: 'default' })).toBe('')
    expect(resolveRoomBackgroundValue(null)).toBe('')
  })

  it('按 Android Color.parseColor 规范解析 3/4/6/8 位十六进制色值并计算明暗色调', () => {
    expect(resolveRoomBackground('#ffffff')).toEqual({ kind: 'color', color: '#ffffff', tone: 'light' })
    expect(resolveRoomBackground('#f6f6f6')).toEqual({ kind: 'color', color: '#f6f6f6', tone: 'light' })
    expect(resolveRoomBackground('#ff9800')).toEqual({ kind: 'color', color: '#ff9800', tone: 'light' })
    expect(resolveRoomBackground('#1e3a8a')).toEqual({ kind: 'color', color: '#1e3a8a', tone: 'dark' })
    expect(resolveRoomBackground('#000000')).toEqual({ kind: 'color', color: '#000000', tone: 'dark' })
    expect(resolveRoomBackground('#fff')).toEqual({ kind: 'color', color: '#ffffff', tone: 'light' })
    // 8 位 #AARRGGBB（Android 顺序）：不透明深蓝与浅米黄
    expect(resolveRoomBackground('#FF123456')).toEqual({ kind: 'color', color: '#123456', tone: 'dark' })
    expect(resolveRoomBackground('#FFFEF8E0')).toEqual({ kind: 'color', color: '#fef8e0', tone: 'light' })
    // 半透明 #AARRGGBB 与 #ARGB：转换为 CSS rgb(r g b / a)
    expect(resolveRoomBackground('#80123456')).toEqual({ kind: 'color', color: 'rgb(18 52 86 / 0.502)', tone: 'dark' })
    expect(resolveRoomBackground('#8fff')).toEqual({ kind: 'color', color: 'rgb(255 255 255 / 0.5333)', tone: 'light' })
    // 全透明色视为无背景，避免误切色调
    expect(resolveRoomBackground('#00123456')).toBeNull()
    expect(resolveRoomBackground('#0fff')).toBeNull()
    expect(resolveRoomBackground('#12345')).toBeNull()
  })

  it('校验图片路径前缀并归一为完整 URL，拒绝非法非色值占位串', () => {
    expect(resolveRoomBackground('/bg/room.png')).toEqual({
      kind: 'image',
      url: 'https://source.48.cn/bg/room.png',
      tone: 'dark',
    })
    expect(resolveRoomBackground('https://example.com/a "b".png')).toEqual({
      kind: 'image',
      url: 'https://example.com/a "b".png',
      tone: 'dark',
    })
    expect(resolveRoomBackground('none')).toBeNull()
    expect(resolveRoomBackground('//relative/bg.png')).toBeNull()
    expect(resolveRoomBackground('/')).toBeNull()
    expect(resolveRoomBackground('default')).toBeNull()
    expect(resolveRoomBackground('')).toBeNull()
  })

  it('方形/竖图背景偏上定位保头，横图居中', () => {
    expect(roomBackgroundPositionForSize(500, 500)).toBe('center 20%')
    expect(roomBackgroundPositionForSize(900, 1600)).toBe('center 20%')
    expect(roomBackgroundPositionForSize(1200, 1000)).toBe('center 20%')
    expect(roomBackgroundPositionForSize(1600, 900)).toBe('center')
    expect(roomBackgroundPositionForSize(0, 900)).toBe('center')
  })
})
