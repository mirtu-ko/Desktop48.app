import type { PocketSenderDecorations } from '../src/renderer/src/utils/pocket-chat-message'
import { describe, expect, it } from 'vitest'
import { normalizeDanmakuColor, resolveDanmakuBadgePlan } from '../src/renderer/src/utils/danmaku-decorations'

function makeDecorations(overrides: Partial<PocketSenderDecorations> = {}): PocketSenderDecorations {
  return { badges: [], seineBadges: [], specialBadges: [], nameplates: [], ...overrides }
}

describe('danmaku-decorations.resolveDanmakuBadgePlan', () => {
  it('无装饰返回 undefined', () => {
    expect(resolveDanmakuBadgePlan(undefined)).toBeUndefined()
    expect(resolveDanmakuBadgePlan(makeDecorations())).toBeUndefined()
  })

  it('榜单文案：liveRank>0 报名次（榜1），仅 inTop 报「榜」', () => {
    expect(resolveDanmakuBadgePlan(makeDecorations({ inTop: true }))?.rankLabel).toBe('榜')
    expect(resolveDanmakuBadgePlan(makeDecorations({ inTop: true, liveRank: 1 }))?.rankLabel).toBe('榜1')
    expect(resolveDanmakuBadgePlan(makeDecorations({ liveRank: 3 }))?.rankLabel).toBe('榜3')
  })

  it('badge 与 seineBadge 合并去重并保序；上限：无大牌 2 枚、有大牌 1 枚', () => {
    const merged = resolveDanmakuBadgePlan(makeDecorations({
      badges: ['/a.png', '/b.png'],
      seineBadges: ['/b.png', '/c.png'],
    }))
    expect(merged?.imageBadges).toEqual([
      { url: '/a.png', kind: 'generic' },
      { url: '/b.png', kind: 'generic' },
    ])

    const withFan = resolveDanmakuBadgePlan(makeDecorations({
      badges: ['/a.png', '/b.png'],
      fanBadge: { text: '沈馨', level: 23, img: '/fan.png', levelColor: '7A6AE4', textColor: 'ffffff' },
    }))
    expect(withFan?.imageBadges).toEqual([{ url: '/a.png', kind: 'generic' }])
    expect(withFan?.fanBadge?.level).toBe(23)
  })

  it('专属徽章只取首枚，排在通用徽章之前', () => {
    const plan = resolveDanmakuBadgePlan(makeDecorations({
      specialBadges: ['/special-1.png', '/special-2.png'],
      badges: ['/a.png'],
    }))
    expect(plan?.imageBadges).toEqual([
      { url: '/special-1.png', kind: 'special' },
      { url: '/a.png', kind: 'generic' },
    ])
  })

  it('双端去重：优先口袋48主端 monthCardBadge + specialBadge，跳过镜像 nameplateList', () => {
    // 典型 seine48 用户同时带粉丝牌 + cat2 + cat1 + specialBadge：只保留主端粉丝牌与专属徽章，不再重复粉丝牌也不挤掉聚聚牌
    const full = resolveDanmakuBadgePlan(makeDecorations({
      specialBadges: ['/special-ssr.png'],
      fanBadge: { text: '沈馨', level: 23, img: '/fan.png', levelColor: '7A6AE4', textColor: 'ffffff' },
      nameplates: [
        { starId: '1', text: '沈馨', level: 23, img: '/cat2.png', categoryId: 2 },
        { starId: '1', text: '沈馨', level: 0, img: '/cat1-ssr.png', categoryId: 1 },
      ],
      badges: ['/a.png', '/b.png'],
    }))
    expect(full?.fanBadge?.level).toBe(23)
    expect(full?.nameplate).toBeUndefined()
    expect(full?.imageBadges).toEqual([
      { url: '/special-ssr.png', kind: 'special' },
      { url: '/a.png', kind: 'generic' },
    ])

    // 典型 seine48 无粉丝牌用户（如双 SSR聚聚场景）：有 specialBadge 时跳过 cat1 名牌，通用徽章保持 2 枚上限
    const noFan = resolveDanmakuBadgePlan(makeDecorations({
      specialBadges: ['/special-ssr.png'],
      nameplates: [{ starId: '1', text: '何馨曼', level: 0, img: '/cat1-ssr.png', categoryId: 1 }],
      badges: ['/a.png', '/b.png'],
    }))
    expect(noFan?.nameplate).toBeUndefined()
    expect(noFan?.imageBadges).toEqual([
      { url: '/special-ssr.png', kind: 'special' },
      { url: '/a.png', kind: 'generic' },
      { url: '/b.png', kind: 'generic' },
    ])
  })

  it('兜底回退：缺少主端字段时分别用 nameplateList 的 cat2 / cat1 补位', () => {
    // 仅 cat1 兜底专属徽章（缺图缺字项跳过；粉丝牌空对象忽略）
    const cat1Only = resolveDanmakuBadgePlan(makeDecorations({
      nameplates: [
        { starId: '1', text: '', level: 0, img: '', categoryId: 1 },
        { starId: '1', text: '沈馨', level: 0, img: '/cat1.png', categoryId: 1 },
      ],
      fanBadge: { text: '', level: 0, img: '', levelColor: '', textColor: '' },
      badges: ['/a.png', '/b.png'],
    }))
    expect(cat1Only?.nameplate?.img).toBe('/cat1.png')
    expect(cat1Only?.fanBadge).toBeUndefined()
    expect(cat1Only?.imageBadges).toEqual([
      { url: '/a.png', kind: 'generic' },
      { url: '/b.png', kind: 'generic' },
    ])

    // 同时缺少 monthCardBadge 与 specialBadge，但 nameplateList 带 cat2 + cat1：两槽各取其一
    const cat2AndCat1 = resolveDanmakuBadgePlan(makeDecorations({
      nameplates: [
        { starId: '1', text: '刘诗彤', level: 26, img: '/cat2.png', categoryId: 2 },
        { starId: '1', text: '刘诗彤', level: 0, img: '/cat1.png', categoryId: 1 },
      ],
      badges: ['/a.png', '/b.png'],
    }))
    expect(cat2AndCat1?.nameplate?.categoryId).toBe(2)
    expect(cat2AndCat1?.imageBadges).toEqual([
      { url: '/cat1.png', kind: 'special' },
      { url: '/a.png', kind: 'generic' },
    ])

    // 有 monthCardBadge 但无 specialBadge 时，cat1 仍可补位专属徽章
    const fanAndCat1 = resolveDanmakuBadgePlan(makeDecorations({
      fanBadge: { text: '沈馨', level: 23, img: '/fan.png', levelColor: '7A6AE4', textColor: 'ffffff' },
      nameplates: [{ starId: '1', text: '沈馨', level: 0, img: '/cat1.png', categoryId: 1 }],
      badges: ['/a.png'],
    }))
    expect(fanAndCat1?.fanBadge?.level).toBe(23)
    expect(fanAndCat1?.nameplate?.img).toBe('/cat1.png')
    expect(fanAndCat1?.imageBadges).toEqual([{ url: '/a.png', kind: 'generic' }])
  })

  it('showSpecial=false（普通弹幕）：隐藏 specialBadge 与 cat1 图片名牌，保留榜单/粉丝牌/通用徽章', () => {
    const normal = resolveDanmakuBadgePlan(makeDecorations({
      inTop: true,
      specialBadges: ['/special-ssr.png'],
      fanBadge: { text: '沈馨', level: 23, img: '/fan.png', levelColor: '7A6AE4', textColor: 'ffffff' },
      nameplates: [{ starId: '1', text: '沈馨', level: 0, img: '/cat1-ssr.png', categoryId: 1 }],
      badges: ['/a.png', '/b.png'],
    }), { showSpecial: false })
    expect(normal?.rankLabel).toBe('榜')
    expect(normal?.fanBadge?.level).toBe(23)
    expect(normal?.nameplate).toBeUndefined()
    expect(normal?.imageBadges).toEqual([{ url: '/a.png', kind: 'generic' }])

    // 仅携带 specialBadge / cat1 时返回 undefined
    expect(resolveDanmakuBadgePlan(makeDecorations({
      specialBadges: ['/special-ssr.png'],
      nameplates: [{ starId: '1', text: '沈馨', level: 0, img: '/cat1-ssr.png', categoryId: 1 }],
    }), { showSpecial: false })).toBeUndefined()
  })
})

describe('danmaku-decorations.normalizeDanmakuColor', () => {
  it('无 # 的服务端色值补 #，非法值回落 fallback，带 # 不重复拼', () => {
    expect(normalizeDanmakuColor('7A6AE4', '#000000')).toBe('#7A6AE4')
    expect(normalizeDanmakuColor('#FFE3AC', '#000000')).toBe('#FFE3AC')
    expect(normalizeDanmakuColor('red;background:url(x)', '#ffffff')).toBe('#ffffff')
    expect(normalizeDanmakuColor('', '#ffffff')).toBe('#ffffff')
    expect(normalizeDanmakuColor(undefined, '#ffffff')).toBe('#ffffff')
  })
})
