import type { OfficialVideo } from '../src/renderer/src/services/api-types'
import { describe, expect, it } from 'vitest'
import {
  formatPlayCount,
  formatVideoDate,
  mergeOfficialVideoTypes,
  normalizeOfficialVideoTypes,
  OFFICIAL_VIDEO_GROUP_FILTERS,
  OFFICIAL_VIDEO_PAGE_LIMIT,
  officialVideoGroupColor,
  officialVideoGroupLabel,
  officialVideoPage,
  officialVideoSubtitle,
  officialVideoTypeLabel,
  resolveOfficialVideoUrl,
} from '../src/renderer/src/utils/official-video'

function video(extra: Partial<OfficialVideo> = {}): OfficialVideo {
  return {
    videoId: 2958,
    title: '宣传片',
    subTitle: '',
    typeId: 20,
    typeName: '宣传片',
    thumbPath: '/mediasource/video/a.png',
    groupId: '11',
    play: 4027,
    ctime: 1_569_813_894_000,
    ...extra,
  }
}

describe('官方视频团体名称', () => {
  it('把接口的字符串 groupId 映射为分团名', () => {
    expect(officialVideoGroupLabel('10')).toBe('SNH48')
    expect(officialVideoGroupLabel(11)).toBe('BEJ48')
    expect(officialVideoGroupLabel('12')).toBe('GNZ48')
    expect(officialVideoGroupLabel('13')).toBe('SHY48')
    expect(officialVideoGroupLabel('14')).toBe('CKG48')
    expect(officialVideoGroupLabel('21')).toBe('CGT48')
  })

  it('0 是未分组特殊投稿，不是「全部」', () => {
    expect(officialVideoGroupLabel('0')).toBe('未分组')
  })

  it('未知 / 缺失团体返回空串，不把原始值当名称展示', () => {
    expect(officialVideoGroupLabel('99')).toBe('')
    expect(officialVideoGroupLabel(undefined)).toBe('')
    expect(officialVideoGroupLabel('  ')).toBe('')
  })
})

describe('官方视频分团主题色', () => {
  it('复用现役团体色与 SHY48 历史色', () => {
    expect(officialVideoGroupColor('10')).toBe('#8FD3F6')
    expect(officialVideoGroupColor('11')).toBe('#FE2472')
    expect(officialVideoGroupColor('12')).toBe('#ABCA14')
    expect(officialVideoGroupColor('13')).toBe('#5b8def')
    expect(officialVideoGroupColor('14')).toBe('#FFBA07')
    expect(officialVideoGroupColor('21')).toBe('#D21217')
  })

  it('未分组用中性灰，未知团体返回空串', () => {
    expect(officialVideoGroupColor('0')).toBe('#909399')
    expect(officialVideoGroupColor(undefined)).toBe('')
    expect(officialVideoGroupColor('99')).toBe('')
  })
})

describe('官方视频副标题去重', () => {
  it('有独立副标题时展示副标题并去首尾空格', () => {
    expect(officialVideoSubtitle({ title: '主标题', subTitle: ' 副标题 ' })).toBe('副标题')
  })

  it('没有副标题或只有空白时返回空串', () => {
    expect(officialVideoSubtitle({ title: ' 主标题 ', subTitle: '' })).toBe('')
    expect(officialVideoSubtitle({ title: '主标题' })).toBe('')
    expect(officialVideoSubtitle({ title: '主标题', subTitle: '   ' })).toBe('')
  })

  it('副标题与主标题相同时返回空串，避免重复展示', () => {
    expect(officialVideoSubtitle({ title: '同一句', subTitle: ' 同一句 ' })).toBe('')
  })
})

describe('官方视频分类名称', () => {
  it('去掉接口值的前导空格', () => {
    expect(officialVideoTypeLabel({ typeId: 21, typeName: ' MV' })).toBe('MV')
  })

  it('typeName 缺失时用 typeId 兜底，两者都缺失才返回空串', () => {
    expect(officialVideoTypeLabel({ typeId: 20 })).toBe('分类 20')
    expect(officialVideoTypeLabel({})).toBe('')
  })
})

describe('官方视频分类字典', () => {
  it('规整接口 / 本地缓存：去空格、去重、过滤非法项，并保证「全部」固定在最前', () => {
    expect(normalizeOfficialVideoTypes([
      { typeId: 20, typeName: ' 宣传片 ' },
      { typeId: 21, typeName: ' MV' },
      { typeId: 20, typeName: '重复项' },
      { typeId: 'bad', typeName: '坏数据' },
      { typeId: 22, typeName: '   ' },
      null,
    ])).toEqual([
      { typeId: 0, typeName: '全部' },
      { typeId: 20, typeName: '宣传片' },
      { typeId: 21, typeName: 'MV' },
    ])
  })

  it('损坏的本地缓存回落为只有「全部」', () => {
    expect(normalizeOfficialVideoTypes(null)).toEqual([{ typeId: 0, typeName: '全部' }])
    expect(normalizeOfficialVideoTypes({})).toEqual([{ typeId: 0, typeName: '全部' }])
  })

  it('分团筛选返回的类型子集只做并集，不会冲掉默认请求拿到的完整字典', () => {
    const full = normalizeOfficialVideoTypes([
      { typeId: 20, typeName: '宣传片' },
      { typeId: 21, typeName: ' MV' },
      { typeId: 33, typeName: '自制综艺' },
    ])
    const subset = [
      { typeId: 0, typeName: '全部' },
      { typeId: 20, typeName: '宣传片' },
      { typeId: 48, typeName: '一周Drama' },
    ]
    expect(mergeOfficialVideoTypes(full, subset)).toEqual([
      { typeId: 0, typeName: '全部' },
      { typeId: 20, typeName: '宣传片' },
      { typeId: 21, typeName: 'MV' },
      { typeId: 33, typeName: '自制综艺' },
      { typeId: 48, typeName: '一周Drama' },
    ])
  })

  it('一级分团含已停运的 SHY48，并把「全部」放在首位', () => {
    expect(OFFICIAL_VIDEO_GROUP_FILTERS[0]).toMatchObject({ key: '0', label: '全部' })
    expect(OFFICIAL_VIDEO_GROUP_FILTERS.find(option => option.key === '13')).toMatchObject({ label: 'SHY48' })
    expect(OFFICIAL_VIDEO_GROUP_FILTERS.map(option => option.key)).toEqual(['0', '10', '11', '12', '13', '14', '21'])
  })
})

describe('官方视频播放量格式', () => {
  it('大于 0 才进入展示，万 / 亿保留一位小数', () => {
    expect(formatPlayCount(4027)).toBe('4027')
    expect(formatPlayCount(12_345)).toBe('1.2万')
    expect(formatPlayCount(123_456_789)).toBe('1.2亿')
  })

  it('0、负数与非法值返回 0，卡片据此隐藏左下角角标', () => {
    expect(formatPlayCount(0)).toBe('0')
    expect(formatPlayCount(-3)).toBe('0')
    expect(formatPlayCount(undefined)).toBe('0')
    expect(formatPlayCount(Number.NaN)).toBe('0')
  })
})

describe('官方视频发布时间', () => {
  it('毫秒时间戳格式化到日', () => {
    expect(formatVideoDate(Date.UTC(2024, 4, 20, 12))).toBe('2024-05-20')
  })

  it('缺失或非法时间戳返回空串', () => {
    expect(formatVideoDate(undefined)).toBe('')
    expect(formatVideoDate(Number.NaN)).toBe('')
    expect(formatVideoDate(Number.POSITIVE_INFINITY)).toBe('')
  })
})

describe('官方视频游标分页', () => {
  it('每页上限 30 条', () => {
    expect(OFFICIAL_VIDEO_PAGE_LIMIT).toBe(30)
  })

  it('不足一页即没有下一页', () => {
    const rows = [video({ ctime: 300 }), video({ ctime: 200 })]
    const page = officialVideoPage(rows)
    expect(page.items).toEqual(rows)
    expect(page.next).toBe('0')
  })

  it('满页时用最后一条 ctime 继续翻页', () => {
    const rows = Array.from({ length: 30 }, (_, index) => video({ videoId: index + 1, ctime: 3000 - index }))
    const page = officialVideoPage(rows)
    expect(page.items).toHaveLength(30)
    expect(page.next).toBe('2971')
  })

  it('自定义 limit 与尾条游标不可用时收口，避免从第一页无限重拉', () => {
    expect(officialVideoPage([video({ ctime: 300 }), video({ ctime: 200 })], 2).next).toBe('200')
    expect(officialVideoPage([video({ ctime: 300 }), video({ ctime: 0 })], 2).next).toBe('0')
    expect(officialVideoPage([], 2)).toEqual({ next: '0', items: [] })
  })
})

describe('官方视频播放地址', () => {
  it('新数据的完整 URL 原样通过', () => {
    const url = 'https://mp4-new1.48.cn/2026/1231/j259xgm9noyxfzr5l1zpszv.mp4'
    expect(resolveOfficialVideoUrl(url)).toBe(url)
  })

  it('老数据的相对路径补到 mp4.48.cn（不是封面用的 source.48.cn）', () => {
    expect(resolveOfficialVideoUrl('/20190930/1569813491253z8h6g08032.mp4'))
      .toBe('https://mp4.48.cn/20190930/1569813491253z8h6g08032.mp4')
    expect(resolveOfficialVideoUrl('20190930/a.MP4'))
      .toBe('https://mp4.48.cn/20190930/a.MP4')
    expect(resolveOfficialVideoUrl('//mp4.48.cn/a.mp4')).toBe('https://mp4.48.cn/a.mp4')
  })

  it('缺失或空白地址返回空串，调用方据此提示而不是打开空窗', () => {
    expect(resolveOfficialVideoUrl('')).toBe('')
    expect(resolveOfficialVideoUrl('   ')).toBe('')
    expect(resolveOfficialVideoUrl(undefined)).toBe('')
  })
})
