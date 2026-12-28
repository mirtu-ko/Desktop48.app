import type { PocketBubbleSkin } from '../src/preload/ipc-contract'
import { describe, expect, it } from 'vitest'
import { buildDanmakuBubbleSkinStyle, resolveBubbleSkinUrl } from '../src/renderer/src/utils/danmaku-bubble-skin'

function makeSkin(overrides: Partial<PocketBubbleSkin> = {}): PocketBubbleSkin {
  return {
    image: 'data:image/png;base64,AAAA',
    scale: 3,
    textColor: 'ffffff',
    nickColor: 'd9fdff',
    insets: { top: 12, left: 22, bottom: 15, right: 20 },
    minSize: { width: 60, height: 57 },
    ...overrides,
  }
}

describe('danmaku-bubble-skin.resolveBubbleSkinUrl', () => {
  it('相对路径挂 source.48.cn；完整 URL 原样；收拢 host 后重复斜杠', () => {
    expect(resolveBubbleSkinUrl('/backstage/2026/0730/a.zip')).toBe('https://source.48.cn/backstage/2026/0730/a.zip')
    expect(resolveBubbleSkinUrl('https://source.48.cn/bubble/x.zip')).toBe('https://source.48.cn/bubble/x.zip')
    expect(resolveBubbleSkinUrl('https://source.48.cn//backstage/x.zip')).toBe('https://source.48.cn/backstage/x.zip')
    expect(resolveBubbleSkinUrl('  ')).toBe('')
  })
})

describe('danmaku-bubble-skin.buildDanmakuBubbleSkinStyle', () => {
  it('九宫格：切片像素 = insets×scale，border-image-width / padding 用 CSS px，文字色进变量', () => {
    const style = buildDanmakuBubbleSkinStyle(makeSkin())
    expect(style).toMatchObject({
      '--dm-skin-text': '#ffffff',
      '--dm-skin-nick': '#d9fdff',
      'borderStyle': 'solid',
      'borderImageSource': 'url("data:image/png;base64,AAAA")',
      'borderImageSlice': '36 60 45 66 fill',
      'borderImageWidth': '12px 20px 15px 22px',
      'borderImageRepeat': 'stretch',
      'padding': '12px 20px 15px 22px',
    })
  })

  it('insets 全 0 退化为整图拉伸；空/不可用皮肤返回 undefined', () => {
    const stretched = buildDanmakuBubbleSkinStyle(makeSkin({ insets: { top: 0, left: 0, bottom: 0, right: 0 } }))
    expect(stretched).toMatchObject({
      backgroundImage: 'url("data:image/png;base64,AAAA")',
      backgroundSize: '100% 100%',
      backgroundColor: 'transparent',
    })
    expect(stretched?.borderImageSource).toBeUndefined()
    expect(buildDanmakuBubbleSkinStyle(undefined)).toBeUndefined()
    expect(buildDanmakuBubbleSkinStyle(makeSkin({ image: '' }))).toBeUndefined()
    expect(buildDanmakuBubbleSkinStyle(makeSkin({ isDefault: true }))).toBeUndefined()
  })

  it('非法文字色回落白色（防样式注入），带 # 与无 # 都归一', () => {
    const bad = buildDanmakuBubbleSkinStyle(makeSkin({ textColor: 'red;background:url(x)', nickColor: '' }))
    expect(bad?.['--dm-skin-text']).toBe('#ffffff')
    expect(bad?.['--dm-skin-nick']).toBe('#ffffff')
    const hashed = buildDanmakuBubbleSkinStyle(makeSkin({ textColor: '#FFE3AC', nickColor: 'abc' }))
    expect(hashed?.['--dm-skin-text']).toBe('#FFE3AC')
    expect(hashed?.['--dm-skin-nick']).toBe('#abc')
  })

  it('insetScale 缩放：切片像素不变，CSS 边宽与内边距按比例收窄', () => {
    const compact = buildDanmakuBubbleSkinStyle(makeSkin(), { insetScale: 0.7 })
    expect(compact?.borderImageSlice).toBe('36 60 45 66 fill')
    expect(compact?.borderImageWidth).toBe('8.4px 14px 10.5px 15.4px')
    expect(compact?.padding).toBe('8.4px 14px 10.5px 15.4px')
  })

  it('九宫格切片超过图片尺寸时按比例钳制，防止中心 fill 区塌陷（p759dia 80×50 @2x 回归）', () => {
    const overflow = buildDanmakuBubbleSkinStyle(makeSkin({
      scale: 2,
      insets: { top: 12, left: 17, bottom: 15, right: 20 },
      imageSize: { width: 80, height: 50 },
    }))
    // 原纵轴切片 24 + 30 = 54 > 48，按 48/54 钳制为 21 / 26（和 47 <= 48）；横轴 34 + 40 = 74 <= 78 不变
    expect(overflow?.borderImageSlice).toBe('21 40 26 34 fill')
    expect(overflow?.borderImageWidth).toBe('10.7px 20px 13.3px 17px')
    expect(overflow?.padding).toBe('10.7px 20px 13.3px 17px')
  })

  it('horizontalPaddingScale 仅对称收窄左右 padding，border-image-width 保持边角比例且尊重下限', () => {
    const style = buildDanmakuBubbleSkinStyle(makeSkin({
      insets: { top: 8, left: 22, bottom: 8, right: 20 },
    }), { insetScale: 0.72, horizontalPaddingScale: 0.6, minHorizontalPadding: 7 })
    expect(style?.borderImageWidth).toBe('5.8px 14.4px 5.8px 15.8px')
    expect(style?.padding).toBe('5.8px 8.6px 5.8px 9.5px')

    // 较窄皮肤触及 minHorizontalPadding 下限（无显式 slice 时不超过原边宽）
    const narrow = buildDanmakuBubbleSkinStyle(makeSkin({
      insets: { top: 10, left: 12, bottom: 10, right: 4 },
    }), { insetScale: 0.72, horizontalPaddingScale: 0.6, minHorizontalPadding: 7 })
    expect(narrow?.borderImageWidth).toBe('7.2px 2.9px 7.2px 8.6px')
    expect(narrow?.padding).toBe('7.2px 2.9px 7.2px 7px')
  })

  it('显式 slice 与 insets 解耦：border-image-width 按 slice/scale 等比保真，padding 独立消费 insets 并守住下限', () => {
    // 冰雪蓝 Android .9.png：170×93 @3x，姜饼屋/雪人完整留在四角不拉伸
    const winter = buildDanmakuBubbleSkinStyle(makeSkin({
      scale: 3,
      insets: { top: 7, left: 18, bottom: 8, right: 16 },
      slice: { top: 39, right: 82, bottom: 45, left: 76 },
      imageSize: { width: 170, height: 93 },
    }), { insetScale: 0.85, horizontalPaddingScale: 0.7, minHorizontalPadding: 8, minVerticalPadding: 4 })
    expect(winter?.borderImageSlice).toBe('39 82 45 76 fill')
    expect(winter?.borderImageWidth).toBe('11px 23.2px 12.8px 21.5px')
    expect(winter?.padding).toBe('6px 9.5px 6.8px 10.7px')

    // 紫色 defaultvip.9.png：120×75 @3x，圆角切片保真，文字内边距守住最小可读下限
    const vip = buildDanmakuBubbleSkinStyle(makeSkin({
      scale: 3,
      insets: { top: 4, left: 5, bottom: 3.7, right: 5 },
      slice: { top: 15, right: 13, bottom: 15, left: 13 },
      imageSize: { width: 120, height: 75 },
    }), { insetScale: 0.85, horizontalPaddingScale: 0.7, minHorizontalPadding: 8, minVerticalPadding: 4 })
    expect(vip?.borderImageSlice).toBe('15 13 15 13 fill')
    expect(vip?.borderImageWidth).toBe('4.3px 3.7px 4.3px 3.7px')
    expect(vip?.padding).toBe('4px 8px 4px 8px')
  })
})
