import type { OfficialVideo, OfficialVideoType } from '@renderer/services/api-types'
import Constants from '@renderer/utils/constants'
import dayjs from 'dayjs'

/** 官方视频列表的每页条数：接口只接受 1–30，超过 30 会返回业务 500 */
export const OFFICIAL_VIDEO_PAGE_LIMIT = 30

/** groupId 展示名：官方视频比 Constants.GroupTabs 多出已停运的 SHY48(13) 与未分组合集(0) */
const GROUP_LABELS: Record<string, string> = {
  0: '未分组',
  10: 'SNH48',
  11: 'BEJ48',
  12: 'GNZ48',
  13: 'SHY48',
  14: 'CKG48',
  21: 'CGT48',
}

export interface OfficialVideoGroupFilter {
  label: string
  key: string
  color: string
}

/**
 * 一级分类（分团）：沿用全局分团表，补上官方视频仍有存档的 SHY48。
 * CGT48 当前没有视频，但作为现役团体保留入口；选中后接口返回空列表。
 */
export const OFFICIAL_VIDEO_GROUP_FILTERS: OfficialVideoGroupFilter[] = (() => {
  const tabs = Constants.GroupTabs.map(tab => ({ label: tab.label, key: tab.key, color: tab.color }))
  const shy: OfficialVideoGroupFilter = { label: 'SHY48', key: '13', color: '#5b8def' }
  const ckgIndex = tabs.findIndex(tab => tab.key === '14')
  if (ckgIndex < 0)
    return [...tabs, shy]
  return [...tabs.slice(0, ckgIndex), shy, ...tabs.slice(ckgIndex)]
})()

/** 二级分类缓存：服务端下发的分类表写在这里，下次进入先用旧值，网络回来后再合并刷新 */
export const OFFICIAL_VIDEO_TYPES_STORAGE_KEY = 'desktop48:official-video:types'

function normalizeType(input: unknown): OfficialVideoType | null {
  if (!input || typeof input !== 'object')
    return null
  const raw = input as { typeId?: unknown, typeName?: unknown }
  const typeId = Number(raw.typeId)
  if (!Number.isInteger(typeId) || typeId < 0)
    return null
  if (typeId === 0)
    return { typeId: 0, typeName: '全部' }
  const name = typeof raw.typeName === 'string' ? raw.typeName.trim() : ''
  return name ? { typeId, typeName: name } : null
}

/** 把任意来源（接口响应 / 本地缓存解析结果）规整为合法分类：去重、去首尾空格、保证 0=全部在最前 */
export function normalizeOfficialVideoTypes(input: unknown): OfficialVideoType[] {
  if (!Array.isArray(input))
    return [{ typeId: 0, typeName: '全部' }]
  const byId = new Map<number, OfficialVideoType>()
  for (const item of input) {
    const normalized = normalizeType(item)
    if (normalized && normalized.typeId !== 0 && !byId.has(normalized.typeId))
      byId.set(normalized.typeId, normalized)
  }
  return [{ typeId: 0, typeName: '全部' }, ...byId.values()]
}

/**
 * 合并分类字典。分团筛选时接口的 content.type 只返回该团有数据的子集
 * （如 BEJ48 仅 10 项），不能直接拿它覆盖全量字典；这里按 typeId 并集并保留首见顺序，
 * 名称以最新响应为准。无筛选请求会带回完整 30 项，可自然补齐未来新增的分类。
 */
export function mergeOfficialVideoTypes(
  current: readonly OfficialVideoType[],
  incoming: unknown,
): OfficialVideoType[] {
  const byId = new Map<number, OfficialVideoType>()
  for (const list of [current, normalizeOfficialVideoTypes(incoming)]) {
    for (const item of list) {
      if (item.typeId !== 0)
        byId.set(item.typeId, item)
    }
  }
  return [{ typeId: 0, typeName: '全部' }, ...byId.values()]
}

/** 未知团体返回空串（卡片上不展示），不把原始数字直接抛给用户 */
export function officialVideoGroupLabel(groupId?: string | number): string {
  const key = String(groupId ?? '').trim()
  return GROUP_LABELS[key] || ''
}

const GROUP_COLORS = new Map(
  OFFICIAL_VIDEO_GROUP_FILTERS
    .filter(option => option.key !== '0')
    .map(option => [option.key, option.color]),
)

/** 分团胶囊主题色：复用 GroupTabs / SHY48 历史色，未分组特殊投稿用中性灰 */
export function officialVideoGroupColor(groupId?: string | number): string {
  const key = String(groupId ?? '').trim()
  if (key === '0')
    return '#909399'
  return GROUP_COLORS.get(key) || ''
}

/** 分类名去空白：实测个别 typeName 带前导空格 */
export function officialVideoTypeLabel(video: Pick<OfficialVideo, 'typeName' | 'typeId'>): string {
  const name = (video.typeName || '').trim()
  if (name)
    return name
  return video.typeId === undefined ? '' : `分类 ${video.typeId}`
}

/** 副标题去重：无副标题、纯空白或与主标题相同时返回空串，避免卡片正下方重复展示主标题 */
export function officialVideoSubtitle(video: Pick<OfficialVideo, 'title' | 'subTitle'>): string {
  const title = (video.title || '').trim()
  const subtitle = (video.subTitle || '').trim()
  return subtitle && subtitle !== title ? subtitle : ''
}

function compactNumber(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '')
}

/** 播放量展示：不足一万原样，万 / 亿保留一位小数并去掉多余的 .0 */
export function formatPlayCount(play?: number): string {
  const value = Number(play)
  if (!Number.isFinite(value) || value <= 0)
    return '0'
  if (value >= 100_000_000)
    return `${compactNumber(value / 100_000_000)}亿`
  if (value >= 10_000)
    return `${compactNumber(value / 10_000)}万`
  return String(Math.floor(value))
}

/** 发布时间：列表里的 ctime 是毫秒时间戳；非法值不留「Invalid Date」 */
export function formatVideoDate(ctime?: number): string {
  if (!Number.isFinite(ctime))
    return ''
  const date = dayjs(ctime)
  return date.isValid() ? date.format('YYYY-MM-DD') : ''
}

/**
 * 详情接口的 filePath → 可播放地址。
 * 新数据是 mp4-new1.48.cn 的完整 URL，老数据是 `/2019.../xxx.mp4` 这类相对路径：
 * 后者实测挂在 mp4.48.cn（不是封面用的 source.48.cn），补全时不能复用 Tools.sourceUrl。
 */
export function resolveOfficialVideoUrl(filePath?: string): string {
  const value = (filePath || '').trim()
  if (!value)
    return ''
  if (/^https?:\/\//i.test(value))
    return value
  if (value.startsWith('//'))
    return `https:${value}`
  return `https://mp4.48.cn${value.startsWith('/') ? '' : '/'}${value}`
}

/**
 * 官方视频一页数据 → usePagedList 的 { next, items }。
 * 接口没有 total / hasMore：不足一页即到底，满页则用最后一条 ctime 继续（接口按严格小于过滤）。
 * 出现无法解析的游标时按「没有更多」收口，避免拿 0 从第一页开始无限重拉。
 */
export function officialVideoPage<const T extends Pick<OfficialVideo, 'ctime'>>(
  rows: T[],
  limit: number = OFFICIAL_VIDEO_PAGE_LIMIT,
): { next: string, items: T[] } {
  const items = Array.isArray(rows) ? rows : []
  const last = items[items.length - 1]
  const canContinue = items.length >= limit
    && !!last
    && Number.isFinite(last.ctime)
    && last.ctime > 0
  return { next: canContinue ? String(last!.ctime) : '0', items }
}
