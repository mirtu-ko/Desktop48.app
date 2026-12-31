import type { PocketRoomBubbleSkin } from '../src/preload/ipc-contract'
import { describe, expect, it } from 'vitest'
import { buildRoomBubbleDecorations, buildRoomBubbleSkinStyle, getRoomBubbleSide, resolveRoomBubbleSkinSide } from '../src/renderer/src/utils/room-bubble-skin'

const SKIN: PocketRoomBubbleSkin = {
  bubbleId: '42',
  left: {
    image: 'data:image/png;base64,left',
    scale: 3,
    textColor: '#ffffff',
    nickColor: '#ff00ff',
    insets: { top: 3, left: 5, bottom: 3, right: 4 },
    slice: { top: 15, right: 20, bottom: 15, left: 20 },
    imageSize: { width: 90, height: 60 },
    minSize: { width: 0, height: 0 },
  },
  right: {
    image: 'data:image/png;base64,right',
    scale: 3,
    textColor: '00ff00',
    nickColor: '000000',
    insets: { top: 2, left: 2, bottom: 2, right: 2 },
    slice: { top: 10, right: 12, bottom: 10, left: 12 },
    imageSize: { width: 60, height: 45 },
    minSize: { width: 0, height: 0 },
  },
}

describe('room-bubble-skin / 侧别选择', () => {
  it('自己的消息用 right，别人的消息用 left', () => {
    expect(resolveRoomBubbleSkinSide(true)).toBe('right')
    expect(resolveRoomBubbleSkinSide(false)).toBe('left')
    expect(getRoomBubbleSide(SKIN, 'left')?.image).toContain('left')
    expect(getRoomBubbleSide(SKIN, 'right')?.image).toContain('right')
  })

  it('默认皮肤 / 缺侧返回 undefined', () => {
    expect(getRoomBubbleSide({ bubbleId: '7', isDefault: true, left: SKIN.left }, 'left')).toBeUndefined()
    expect(getRoomBubbleSide({ bubbleId: '7' }, 'left')).toBeUndefined()
  })
})

describe('room-bubble-skin / buildRoomBubbleSkinStyle', () => {
  it('生成九宫格 border-image、CSS px 内边距与房间文字色变量', () => {
    const style = buildRoomBubbleSkinStyle(SKIN, 'left')
    expect(style).toBeDefined()
    expect(style?.['--room-skin-text']).toBe('#ffffff')
    expect(style?.['--room-skin-nick']).toBe('#ff00ff')
    expect(style?.['--dm-skin-text']).toBeUndefined()
    expect(style?.borderImageSource).toContain('left')
    expect(style?.borderImageSlice).toBe('15 20 15 20 fill')
    expect(style?.borderImageWidth).toBe('5px 6.7px 5px 6.7px')
    expect(style?.padding).toBe('7px 12px 7px 12px')
    expect(style?.backgroundColor).toBe('transparent')
    expect(style?.boxShadow).toBe('none')
  })

  it('按消息字号缩放内边距，不改变九宫格边角尺寸', () => {
    const base = buildRoomBubbleSkinStyle(SKIN, 'left')
    const compact = buildRoomBubbleSkinStyle(SKIN, 'left', { fontScale: 12 / 13 })
    const large = buildRoomBubbleSkinStyle(SKIN, 'left', { fontScale: 15 / 13 })
    expect(base?.padding).toBe('7px 12px 7px 12px')
    expect(compact?.padding).toBe('6.5px 11.1px 6.5px 11.1px')
    expect(large?.padding).toBe('8.1px 13.8px 8.1px 13.8px')
    expect(compact?.borderImageWidth).toBe(base?.borderImageWidth)
    expect(large?.borderImageWidth).toBe(base?.borderImageWidth)
  })

  it('右侧颜色归一化（6 位 hex → #rrggbb）；无资源返回 undefined', () => {
    const style = buildRoomBubbleSkinStyle(SKIN, 'right')
    expect(style?.['--room-skin-text']).toBe('#00ff00')
    expect(style?.['--room-skin-nick']).toBe('#000000')
    expect(buildRoomBubbleSkinStyle({ bubbleId: '9' }, 'left')).toBeUndefined()
    expect(buildRoomBubbleSkinStyle(null, 'left')).toBeUndefined()
  })
})

describe('room-bubble-skin / buildRoomBubbleDecorations', () => {
  it('按 type 映射四角位置与边距；GIF 四角按 [start, top, end, bottom] 定位', () => {
    const skin: PocketRoomBubbleSkin = {
      bubbleId: '42',
      left: {
        ...SKIN.left!,
        corners: [
          { type: 1, image: 'data:image/png;base64,tr', width: 0, height: 0, marginTop: 2, marginBottom: 0, marginStart: 0, marginEnd: 4 },
          { type: 2, image: 'data:image/png;base64,tl', width: 0, height: 0, marginTop: 3, marginBottom: 0, marginStart: 5, marginEnd: 0 },
          { type: 3, image: 'data:image/png;base64,bl', width: 0, height: 0, marginTop: 0, marginBottom: 6, marginStart: 7, marginEnd: 0 },
          { type: 4, image: 'data:image/png;base64,br', width: 0, height: 0, marginTop: 0, marginBottom: 8, marginStart: 0, marginEnd: 9 },
          { type: 99, image: 'data:image/png;base64,x', width: 0, height: 0, marginTop: 0, marginBottom: 0, marginStart: 0, marginEnd: 0 },
        ],
        gifCorners: { topLeft: 'data:image/png;base64,g-tl', bottomRight: 'data:image/png;base64,g-br' },
        gifMargins: {
          topLeft: [1, 2, 3, 4],
          bottomRight: [5, 6, 7, 8],
        },
      },
    }
    const decorations = buildRoomBubbleDecorations(skin, 'left')
    expect(decorations.map(d => d.key)).toEqual(['corner-1-0', 'corner-2-1', 'corner-3-2', 'corner-4-3', 'gif-topLeft', 'gif-bottomRight'])
    expect(decorations[0].style).toEqual({ top: '2px', right: '4px', transform: 'scale(0.3333)', transformOrigin: 'right top' })
    expect(decorations[1].style).toEqual({ top: '3px', left: '5px', transform: 'scale(0.3333)', transformOrigin: 'left top' })
    expect(decorations[2].style).toEqual({ bottom: '6px', left: '7px', transform: 'scale(0.3333)', transformOrigin: 'left bottom' })
    expect(decorations[3].style).toEqual({ bottom: '8px', right: '9px', transform: 'scale(0.3333)', transformOrigin: 'right bottom' })
    expect(decorations[4]).toMatchObject({ image: 'data:image/png;base64,g-tl', style: { top: '2px', left: '1px', transform: 'scale(0.3333)', transformOrigin: 'left top' } })
    expect(decorations[5]).toMatchObject({ image: 'data:image/png;base64,g-br', style: { bottom: '8px', right: '7px', transform: 'scale(0.3333)', transformOrigin: 'right bottom' } })
  })

  it('无皮肤 / 默认皮肤 / 无装饰返回空数组；GIF 无 margins 时贴边', () => {
    expect(buildRoomBubbleDecorations(null, 'left')).toEqual([])
    expect(buildRoomBubbleDecorations({ bubbleId: '1', isDefault: true, left: SKIN.left }, 'left')).toEqual([])
    const skin: PocketRoomBubbleSkin = {
      bubbleId: '42',
      left: { ...SKIN.left!, gifCorners: { topRight: 'data:image/png;base64,g-tr' } },
    }
    expect(buildRoomBubbleDecorations(skin, 'left')).toEqual([
      { key: 'gif-topRight', image: 'data:image/png;base64,g-tr', style: { top: '0px', right: '0px', transform: 'scale(0.3333)', transformOrigin: 'right top' } },
    ])
  })

  it('角标自带宽高或 GIF 6 元素带宽高时优先输出显式尺寸', () => {
    const skin: PocketRoomBubbleSkin = {
      bubbleId: '42',
      left: {
        ...SKIN.left!,
        corners: [
          { type: 2, image: 'data:image/png;base64,tl', width: 12, height: 14, marginTop: 1, marginBottom: 0, marginStart: 2, marginEnd: 0 },
        ],
        gifCorners: { bottomRight: 'data:image/png;base64,g-br' },
        gifMargins: { bottomRight: [0, 0, 4, 6, 90, 60] },
      },
    }
    expect(buildRoomBubbleDecorations(skin, 'left')).toEqual([
      { key: 'corner-2-0', image: 'data:image/png;base64,tl', style: { top: '1px', left: '2px', width: '12px', height: '14px' } },
      { key: 'gif-bottomRight', image: 'data:image/png;base64,g-br', style: { bottom: '6px', right: '4px', width: '30px', height: '20px' } },
    ])
  })
})
