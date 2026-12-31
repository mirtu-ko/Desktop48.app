import { describe, expect, it } from 'vitest'
import {
  formatOfficialSiteVideoDate,
  normalizeOfficialSiteVideoResponse,
  OFFICIAL_SITE_VIDEO_GROUP_FILTERS,
  OFFICIAL_SITE_VIDEO_GROUPS,
  officialSiteVideoCategoryKey,
  officialSiteVideoCategoryLabel,
  officialSiteVideoGroupColor,
  officialSiteVideoGroupLabel,
  officialSiteVideoPlatform,
  resolveOfficialSiteImage,
  sortOfficialSiteVideos,
} from '../src/renderer/src/utils/official-site-video'

function groupPayload() {
  return {
    status: '200',
    desc: {
      g1: [
        {
          title: ' SNH48 GROUP《千金》MV ',
          image: '/resize_483X278/attached/video/2026-11-12/a.jpg',
          href: 'https://www.bilibili.com/video/BV1kGnC61EPR?t=2.2',
          id: '30',
          group: 'snh',
          add_time: '200',
          catname: '官方MV',
        },
        {
          title: '旧视频',
          image: 'https://newsimg.48.cn/old.jpg',
          href: 'https://v.qq.com/x/cover/a.html',
          id: '10',
          group: 'snh',
          add_time: '100',
          catname: '官方MV',
        },
      ],
      g29: [
        {
          title: '更新的更多视频',
          image: '//www.snh48.com/b.jpg',
          href: 'https://www.bilibili.com/video/BV2',
          id: '40',
          group: 'snh',
          add_time: '300',
          catname: '更多视频',
        },
        {
          title: '',
          image: '',
          href: '',
          id: '',
          group: null,
        },
        {
          title: '重复 id 应跳过',
          image: '',
          href: 'https://www.bilibili.com/video/BV3',
          id: '30',
          group: 'snh',
          add_time: '999',
        },
        {
          title: '非法链接应跳过',
          image: '',
          href: 'ftp://example.com/a.mp4',
          id: '50',
          group: 'snh',
          add_time: '999',
        },
      ],
      type: [
        { id: '1', catid: 'mv', catname: '官方MV' },
        { id: '29', catid: 'snh_more', catname: '更多视频' },
      ],
    },
  }
}

describe('官网视频分团配置', () => {
  it('只列接口有效团体，gid 与 group 字段一致', () => {
    expect(OFFICIAL_SITE_VIDEO_GROUPS.map(group => group.gid)).toEqual([1, 2, 3, 5, 6])
    expect(OFFICIAL_SITE_VIDEO_GROUPS.map(group => group.key)).toEqual(['snh', 'bej', 'gnz', 'ckg', 'cgt'])
    expect(OFFICIAL_SITE_VIDEO_GROUP_FILTERS[0]).toMatchObject({ key: 'all', label: '全部' })
    expect(officialSiteVideoGroupLabel('gnz')).toBe('GNZ48')
    expect(officialSiteVideoGroupLabel('unknown')).toBe('')
  })

  it('分团胶囊主题色与全局团体色一致', () => {
    expect(officialSiteVideoGroupColor('snh')).toBe('#8FD3F6')
    expect(officialSiteVideoGroupColor('bej')).toBe('#FE2472')
    expect(officialSiteVideoGroupColor('gnz')).toBe('#ABCA14')
    expect(officialSiteVideoGroupColor('ckg')).toBe('#FFBA07')
    expect(officialSiteVideoGroupColor('cgt')).toBe('#D21217')
    expect(officialSiteVideoGroupColor('unknown')).toBe('')
  })
})

describe('官网视频数据规整', () => {
  it('按栏目取数、过滤空占位与非法项、去重并按时间倒序', () => {
    const data = normalizeOfficialSiteVideoResponse(groupPayload(), 1)
    expect(data.gid).toBe(1)
    expect(data.groupKey).toBe('snh')
    expect(data.items.map(item => item.id)).toEqual(['40', '30', '10'])
    expect(data.items[1]).toMatchObject({
      title: 'SNH48 GROUP《千金》MV',
      image: 'https://www.snh48.com/resize_483X278/attached/video/2026-11-12/a.jpg',
      href: 'https://www.bilibili.com/video/BV1kGnC61EPR?t=2.2',
      groupKey: 'snh',
      gid: 1,
      addTime: 200,
      catname: '官方MV',
      categoryKey: 'mv',
    })
    expect(data.items[0].categoryKey).toBe('more')
    expect(data.items[1].image).toContain('www.snh48.com')
  })

  it('缺失 / 0 / 非法时间戳落到 0，排序时排在正常时间之后并按 id 倒序', () => {
    const payload = {
      status: '200',
      desc: {
        type: [{ id: '1', catid: 'mv', catname: '官方MV' }],
        g1: [
          { id: '7', title: '无时间高 id', href: 'https://www.bilibili.com/video/BV7' },
          { id: '8', title: '时间戳 0', href: 'https://www.bilibili.com/video/BV8', add_time: '0', catname: '官方MV' },
          { id: '9', title: '坏时间', href: 'https://www.bilibili.com/video/BV9', add_time: 'bad', catname: '官方MV' },
          { id: '1', title: '有时间', href: 'https://www.bilibili.com/video/BV1', add_time: '123', catname: '官方MV' },
        ],
      },
    }
    const data = normalizeOfficialSiteVideoResponse(payload, 1)
    expect(data.items.map(item => item.id)).toEqual(['1', '9', '8', '7'])
    expect(data.items.slice(1).every(item => item.addTime === 0)).toBe(true)
  })

  it('未知 gid、非 200 状态和缺失 desc 都抛出可读错误', () => {
    expect(() => normalizeOfficialSiteVideoResponse(groupPayload(), 4)).toThrow('未知 gid 4')
    expect(() => normalizeOfficialSiteVideoResponse({ status: '201', desc: null }, 1)).toThrow('SNH48暂无官网视频')
    expect(() => normalizeOfficialSiteVideoResponse({ status: '200', desc: null }, 1)).toThrow('官网视频接口返回异常')
    expect(() => normalizeOfficialSiteVideoResponse(null, 1)).toThrow('官网视频接口返回异常')
  })
})

describe('官网视频展示辅助', () => {
  it('封面相对路径补 www.snh48.com，绝对地址原样保留', () => {
    expect(resolveOfficialSiteImage('/resize_483X278/a.jpg')).toBe('https://www.snh48.com/resize_483X278/a.jpg')
    expect(resolveOfficialSiteImage('resize_483X278/a.jpg')).toBe('https://www.snh48.com/resize_483X278/a.jpg')
    expect(resolveOfficialSiteImage('https://newsimg.48.cn/a.jpg')).toBe('https://newsimg.48.cn/a.jpg')
    expect(resolveOfficialSiteImage('//cdn/a.jpg')).toBe('https://cdn/a.jpg')
    expect(resolveOfficialSiteImage('')).toBe('')
  })

  it('各团栏目 catid 收敛为 mv / more', () => {
    expect(officialSiteVideoCategoryKey('mv', '官方MV')).toBe('mv')
    expect(officialSiteVideoCategoryKey('bej_more', '更多视频')).toBe('more')
    expect(officialSiteVideoCategoryKey('', '官方MV')).toBe('mv')
    expect(officialSiteVideoCategoryKey(undefined, '未知栏目')).toBe('other')
  })

  it('二级栏目展示名把接口的「更多视频」统一显示为「其他」', () => {
    expect(officialSiteVideoCategoryLabel('mv', '官方MV')).toBe('官方MV')
    expect(officialSiteVideoCategoryLabel('more', '更多视频')).toBe('其他')
    expect(officialSiteVideoCategoryLabel('other', ' 花絮 ')).toBe('花絮')
    expect(officialSiteVideoCategoryLabel('other')).toBe('')
  })

  it('外部平台识别与时间格式化', () => {
    expect(officialSiteVideoPlatform('https://www.bilibili.com/video/BV1')).toBe('哔哩哔哩')
    expect(officialSiteVideoPlatform('https://v.qq.com/x/cover/a.html')).toBe('腾讯视频')
    expect(officialSiteVideoPlatform('https://t.cn/A6abc')).toBe('微博')
    expect(officialSiteVideoPlatform('https://example.com/video')).toBe('外部链接')
    expect(officialSiteVideoPlatform('not a url')).toBe('外部链接')
    expect(formatOfficialSiteVideoDate(Date.UTC(2024, 4, 20, 12) / 1000)).toBe('2024-05-20')
    expect(formatOfficialSiteVideoDate(0)).toBe('')
  })

  it('整体排序不修改入参数组', () => {
    const items = [
      { id: '1', addTime: 0 },
      { id: '2', addTime: 10 },
    ] as any
    const sorted = sortOfficialSiteVideos(items)
    expect(sorted.map(item => item.id)).toEqual(['2', '1'])
    expect(items.map(item => item.id)).toEqual(['1', '2'])
  })
})
