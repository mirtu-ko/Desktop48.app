import Constants from '@renderer/utils/constants'
import { formatVideoDate } from '@renderer/utils/official-video'

/**
 * SNH48 官网视频（api.snh48.com/getvideolist.php）的纯函数层：
 * 官网接口按 gid 返回多组栏目，字段为字符串且夹带空占位/缺时间戳的脏数据，这里统一规整。
 */

export interface OfficialSiteVideoGroup {
  /** 官网接口的 gid；与口袋48 的 groupId 不是同一套编号 */
  gid: number
  /** 响应里 group 字段的小写值 */
  key: string
  label: string
  color: string
}

const GROUP_COLOR = new Map(Constants.GroupTabs.map(tab => [tab.label, tab.color]))

/**
 * 官网接口现有有效团体：gid=4 返回 status 201、无数据（已停运的 SHY48 入口不可用），故不列出。
 * gid 与团体的对应关系由各 gid 响应的 items[].group（snh/bej/gnz/ckg/cgt）实测确认。
 */
export const OFFICIAL_SITE_VIDEO_GROUPS: OfficialSiteVideoGroup[] = [
  { gid: 1, key: 'snh', label: 'SNH48', color: GROUP_COLOR.get('SNH48') || '' },
  { gid: 2, key: 'bej', label: 'BEJ48', color: GROUP_COLOR.get('BEJ48') || '' },
  { gid: 3, key: 'gnz', label: 'GNZ48', color: GROUP_COLOR.get('GNZ48') || '' },
  { gid: 5, key: 'ckg', label: 'CKG48', color: GROUP_COLOR.get('CKG48') || '' },
  { gid: 6, key: 'cgt', label: 'CGT48', color: GROUP_COLOR.get('CGT48') || '' },
]

export interface OfficialSiteVideoGroupFilter {
  key: string
  label: string
  color: string
  gid?: number
}

/** 一级筛选：官网没有跨团查询参数，选「全部」时由渲染层合并五个 gid 的响应 */
export const OFFICIAL_SITE_VIDEO_GROUP_FILTERS: OfficialSiteVideoGroupFilter[] = [
  { key: 'all', label: '全部', color: '' },
  ...OFFICIAL_SITE_VIDEO_GROUPS.map(group => ({ ...group })),
]

export interface OfficialSiteVideoCategoryFilter {
  key: string
  label: string
}

/** 二级筛选：官网每个团只给「官方MV / 其他」两栏（接口原名叫「更多视频」；各团栏目 id 不同，catid 家族一致） */
export const OFFICIAL_SITE_VIDEO_CATEGORY_FILTERS: OfficialSiteVideoCategoryFilter[] = [
  { key: 'all', label: '全部' },
  { key: 'mv', label: '官方MV' },
  { key: 'more', label: '其他' },
]

export interface OfficialSiteVideo {
  id: string
  title: string
  /** 已补全的封面地址（相对路径走 www.snh48.com） */
  image: string
  /** 外部播放页（B站 / 腾讯视频 / 微博短链） */
  href: string
  groupKey: string
  gid: number
  /** Unix 秒；缺失/0 时为 0 */
  addTime: number
  catname: string
  categoryKey: string
}

export interface OfficialSiteVideoGroupData {
  gid: number
  groupKey: string
  items: OfficialSiteVideo[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** 封面相对路径补到 www.snh48.com；旧数据里的 newsimg.48.cn 绝对地址保持原样 */
export function resolveOfficialSiteImage(image?: string): string {
  const value = (image || '').trim()
  if (!value)
    return ''
  if (/^https?:\/\//i.test(value))
    return value
  if (value.startsWith('//'))
    return `https:${value}`
  return `https://www.snh48.com${value.startsWith('/') ? '' : '/'}${value}`
}

function normalizeExternalHref(href: unknown): string {
  if (typeof href !== 'string')
    return ''
  const value = href.trim()
  if (/^https?:\/\//i.test(value))
    return value
  if (value.startsWith('//'))
    return `https:${value}`
  return ''
}

/** 官网 catid 各团不同（snh_more/bej_more/...），收敛成稳定的展示分类键 */
export function officialSiteVideoCategoryKey(catid: unknown, catname?: string): string {
  const raw = typeof catid === 'string' ? catid.trim().toLowerCase() : ''
  if (raw === 'mv')
    return 'mv'
  if (raw.endsWith('_more'))
    return 'more'
  if (raw)
    return raw
  if (catname === '官方MV')
    return 'mv'
  if (catname === '更多视频')
    return 'more'
  return 'other'
}

/** 栏目展示名：把接口的「更多视频」收敛成页面统一叫法「其他」 */
export function officialSiteVideoCategoryLabel(categoryKey: string, fallback?: string): string {
  if (categoryKey === 'mv')
    return '官方MV'
  if (categoryKey === 'more')
    return '其他'
  return (fallback || '').trim()
}

function numericId(id: string): number {
  const value = Number(id)
  return Number.isFinite(value) ? value : 0
}

/** 时间倒序；官网原顺序并不稳定，时间戳为 0 的旧数据退到后面按站点 id 倒序 */
export function compareOfficialSiteVideos(a: OfficialSiteVideo, b: OfficialSiteVideo): number {
  if (b.addTime !== a.addTime)
    return b.addTime - a.addTime
  return numericId(b.id) - numericId(a.id) || a.id.localeCompare(b.id)
}

export function sortOfficialSiteVideos(items: readonly OfficialSiteVideo[]): OfficialSiteVideo[] {
  return [...items].sort(compareOfficialSiteVideos)
}

/** 外部播放页的平台标签：只用于卡片提示，不参与安全判断（URL 已在规整时限定 http/https） */
export function officialSiteVideoPlatform(href: string): string {
  try {
    const host = new URL(href).hostname.toLowerCase()
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com'))
      return '哔哩哔哩'
    if (host === 'v.qq.com' || host.endsWith('.v.qq.com') || host === 'qq.com')
      return '腾讯视频'
    if (host === 't.cn' || host.endsWith('.t.cn'))
      return '微博'
    return '外部链接'
  }
  catch {
    return '外部链接'
  }
}

export function formatOfficialSiteVideoDate(addTime: number): string {
  return Number.isFinite(addTime) && addTime > 0 ? formatVideoDate(addTime * 1000) : ''
}

/**
 * 解析 getvideolist.php 的响应体（JSONP 已由 apis 的 parseJsonpBody 剥壳）。
 * 按 desc.type 的栏目依次取 `g{id}`，跳过空占位行 / 无标题 / 无有效外链的记录；
 * 同一团内以站点 id 去重，最后按时间倒序。
 */
export function normalizeOfficialSiteVideoResponse(payload: unknown, gid: number): OfficialSiteVideoGroupData {
  const group = OFFICIAL_SITE_VIDEO_GROUPS.find(item => item.gid === gid)
  if (!group)
    throw new Error(`官网视频接口：未知 gid ${gid}`)

  const body = asRecord(payload)
  const status = Number(body?.status)
  if (status !== 200)
    throw new Error(status === 201 ? `${group.label}暂无官网视频` : '官网视频接口返回异常')

  const desc = asRecord(body?.desc)
  if (!desc)
    throw new Error('官网视频接口返回异常')

  const sections = Array.isArray(desc.type) ? desc.type : []
  const items: OfficialSiteVideo[] = []
  const seen = new Set<string>()

  for (const sectionRaw of sections) {
    const section = asRecord(sectionRaw)
    if (!section)
      continue
    const sectionId = String(section.id ?? '').trim()
    const rows = desc[`g${sectionId}`]
    if (!sectionId || !Array.isArray(rows))
      continue

    for (const rowRaw of rows) {
      const row = asRecord(rowRaw)
      if (!row)
        continue
      const id = String(row.id ?? '').trim()
      const title = typeof row.title === 'string' ? row.title.trim() : ''
      const href = normalizeExternalHref(row.href)
      if (!id || !title || !href || seen.has(id))
        continue

      const catname = (typeof row.catname === 'string' && row.catname.trim())
        || (typeof section.catname === 'string' ? section.catname.trim() : '')
      const rawTime = Number(row.add_time)
      const addTime = Number.isFinite(rawTime) && rawTime > 0 ? Math.floor(rawTime) : 0

      seen.add(id)
      items.push({
        id,
        title,
        image: resolveOfficialSiteImage(typeof row.image === 'string' ? row.image : ''),
        href,
        groupKey: group.key,
        gid,
        addTime,
        catname,
        categoryKey: officialSiteVideoCategoryKey(section.catid, catname),
      })
    }
  }

  items.sort(compareOfficialSiteVideos)
  return { gid, groupKey: group.key, items }
}

/** 官网接口的 group 字段 → 展示名；未知值返回空串 */
export function officialSiteVideoGroupLabel(groupKey?: string): string {
  return OFFICIAL_SITE_VIDEO_GROUPS.find(group => group.key === groupKey)?.label || ''
}

/** 官网视频分团胶囊主题色：与全局分团色同源，未知团体返回空串 */
export function officialSiteVideoGroupColor(groupKey?: string): string {
  const key = String(groupKey ?? '').trim().toLowerCase()
  return OFFICIAL_SITE_VIDEO_GROUPS.find(group => group.key === key)?.color || ''
}
