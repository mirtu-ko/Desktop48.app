/**
 * B 站「关注的直播」列表：用已保存的 Cookie 分页请求 PC 端「关注」接口，
 * 只保留直播中（live_status===1）的房间，直接使用列表里的封面 / 在线人数 / 分区。
 *
 * 不再逐房间调用 get_info，避免关注很多开播房间时产生请求风暴。
 * Cookie 只在主进程使用，返回给渲染层的 DTO 不含任何凭据；Cookie 变更时调用
 * clearBilibiliFollowCache() 清理缓存（见 register-stream-ipc.ts）。
 */
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import { debug } from '../logger'
import { isAllowedBilibiliApiUrl } from '../net/allowed-hosts'
import { BILIBILI_REFERER, BILIBILI_USER_AGENT } from './browser-headers'
import { ensureBuvidCookie } from './buvid'
import { getBilibiliCookie } from './cookie-store'

const FOLLOW_LIST_URL = 'https://api.live.bilibili.com/xlive/web-ucenter/user/following'
const REQUEST_TIMEOUT_MS = 10_000
const CACHE_TTL_MS = 60_000
/** 强制刷新最小间隔：避免切页/重试瞬间连续打带 Cookie 的列表接口 */
const FORCE_REFRESH_COOLDOWN_MS = 15_000
/** 接口 page_size 上限 1-10（实测与文档一致） */
const FOLLOW_PAGE_SIZE = 10
/** 最多翻多少页，防止关注数异常大时产生请求风暴（200 个关注） */
const MAX_FOLLOW_PAGES = 20
/** 首屏拿到 totalPage 后，其余页并发拉取；限制并发避免触发关注接口风控 */
const FOLLOW_PAGE_CONCURRENCY = 4

export type BilibiliFollowListErrorCode
  = | 'cookie_missing'
    | 'cookie_invalid'
    | 'api_risk'
    | 'network'
    | 'api_error'

export class BilibiliFollowListError extends Error {
  constructor(readonly code: BilibiliFollowListErrorCode, message: string) {
    super(message)
    this.name = 'BilibiliFollowListError'
  }
}

interface FollowRawRoom {
  room_id?: number
  roomid?: number
  title?: string
  roomname?: string
  uname?: string
  nickname?: string
  face?: string
  live_status?: number
  online?: number
  text_small?: string
  area_name?: string
  area_v2_name?: string
  area_name_v2?: string
  cover_from_user?: string
  keyframe?: string
  cover?: string
  room_cover?: string
}

interface FollowListResponse {
  code?: number
  message?: string
  msg?: string
  data?: {
    rooms?: FollowRawRoom[]
    list?: FollowRawRoom[]
    totalPage?: number
    total_page?: number
    live_count?: number
    liveCount?: number
  }
}

interface FollowPageResult {
  rooms: FollowRawRoom[]
  totalPage: number
  liveCount: number | null
}

interface FollowCacheEntry {
  at: number
  rooms: BilibiliFollowedRoom[]
}

let cache: FollowCacheEntry | null = null
let inflight: Promise<BilibiliFollowedRoom[]> | null = null
let lastForcedAt = 0
/** 缓存代际：Cookie 变更清理时递增，防止旧账号的在途请求回包覆盖新账号缓存 */
let cacheGeneration = 0

/** Cookie 变更后调用，清掉旧列表缓存 */
export function clearBilibiliFollowCache(): void {
  cacheGeneration += 1
  cache = null
  inflight = null
  lastForcedAt = 0
}

function toHttps(url: unknown): string {
  if (typeof url !== 'string')
    return ''
  const trimmed = url.trim()
  if (!trimmed)
    return ''
  if (trimmed.startsWith('//'))
    return `https:${trimmed}`
  return trimmed.replace(/^http:\/\//i, 'https://')
}

function parseOnline(raw: FollowRawRoom | undefined): number {
  if (!raw)
    return 0
  const numeric = Number(raw.online)
  if (Number.isFinite(numeric) && numeric > 0)
    return Math.max(0, Math.floor(numeric))
  const text = typeof raw.text_small === 'string' ? raw.text_small.trim() : ''
  if (text) {
    const match = /^(\d+(?:\.\d+)?)\s*([万亿])?$/.exec(text)
    if (match) {
      const base = Number(match[1])
      if (Number.isFinite(base)) {
        const unit = match[2] === '亿' ? 100_000_000 : match[2] === '万' ? 10_000 : 1
        return Math.max(0, Math.floor(base * unit))
      }
    }
  }
  return Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0
}

/** 把 /user/following 原始 payload 转成卡片 DTO，只保留 live_status===1 的房间并去重 */
export function parseBilibiliFollowListPayload(body: unknown): BilibiliFollowedRoom[] {
  const data = (body as FollowListResponse)?.data
  const rawList = Array.isArray(data?.rooms) ? data.rooms : Array.isArray(data?.list) ? data.list : []
  const seen = new Set<number>()
  const rooms: BilibiliFollowedRoom[] = []
  for (const raw of rawList) {
    const roomId = Number(raw?.room_id ?? raw?.roomid ?? 0)
    if (!Number.isSafeInteger(roomId) || roomId <= 0 || seen.has(roomId))
      continue
    if (raw?.live_status !== 1)
      continue
    seen.add(roomId)
    const face = toHttps(raw.face)
    const cover = toHttps(raw.room_cover)
      || toHttps(raw.cover)
      || toHttps(raw.keyframe)
      || toHttps(raw.cover_from_user)
      || face
    rooms.push({
      roomId,
      title: raw.title || raw.roomname || '',
      uname: raw.uname || raw.nickname || '',
      face,
      cover,
      liveStatus: 1,
      online: parseOnline(raw),
      areaName: raw.area_name_v2 || raw.area_name || raw.area_v2_name || '',
    })
  }
  return rooms
}

function headersWithCookie(cookie: string): Record<string, string> {
  return {
    'User-Agent': BILIBILI_USER_AGENT,
    'Referer': BILIBILI_REFERER,
    'Accept': 'application/json, text/plain, */*',
    'Cookie': cookie,
  }
}

function errorForCode(code: number | undefined): BilibiliFollowListError {
  if (code === -101 || code === -400)
    return new BilibiliFollowListError('cookie_invalid', 'B 站 Cookie 已失效，请在设置中重新登录')
  if (code === -352 || code === -412)
    return new BilibiliFollowListError('api_risk', 'B 站接口触发风控，请稍后重试')
  return new BilibiliFollowListError('api_error', `获取 B 站关注直播失败（错误码 ${code ?? '未知'}）`)
}

function buildFollowPageUrl(page: number): string {
  const params = new URLSearchParams({
    page: String(page),
    page_size: String(FOLLOW_PAGE_SIZE),
    ignoreRecord: '1',
    hit_ab: 'true',
  })
  return `${FOLLOW_LIST_URL}?${params.toString()}`
}

async function fetchFollowPage(page: number, cookie: string): Promise<FollowPageResult> {
  const url = buildFollowPageUrl(page)
  if (!isAllowedBilibiliApiUrl(url))
    throw new BilibiliFollowListError('network', 'B 站接口地址不在允许范围内')
  let response: Response
  try {
    response = await fetch(url, {
      headers: headersWithCookie(cookie),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  }
  catch (error) {
    debug('bilibili', '关注直播列表请求失败:', error instanceof Error ? error.message : error)
    throw new BilibiliFollowListError('network', '获取 B 站关注直播失败，请检查网络后重试')
  }
  if (response.status === 412)
    throw new BilibiliFollowListError('api_risk', 'B 站接口触发风控，请稍后重试')
  if (!response.ok)
    throw new BilibiliFollowListError('network', `获取 B 站关注直播失败（HTTP ${response.status}）`)
  let body: FollowListResponse
  try {
    body = await response.json() as FollowListResponse
  }
  catch {
    throw new BilibiliFollowListError('network', '解析 B 站关注直播数据失败')
  }
  if (body.code !== 0)
    throw errorForCode(body.code)
  const data = body.data
  const rooms = Array.isArray(data?.list)
    ? data.list
    : Array.isArray(data?.rooms) ? data.rooms : []
  const totalPageRaw = data?.totalPage ?? data?.total_page
  const totalPage = Number.isFinite(Number(totalPageRaw)) ? Math.max(0, Math.floor(Number(totalPageRaw))) : 0
  const liveCountRaw = data?.live_count ?? data?.liveCount
  const liveCount = liveCountRaw === undefined || liveCountRaw === null
    ? null
    : Number.isFinite(Number(liveCountRaw)) ? Math.max(0, Math.floor(Number(liveCountRaw))) : null
  return { rooms, totalPage, liveCount }
}

/** 统计去重后的开播房间数：接口实测会把开播房间排在关注列表最前面 */
function countLiveRooms(rawList: FollowRawRoom[]): number {
  const seen = new Set<number>()
  for (const raw of rawList) {
    if (raw.live_status !== 1)
      continue
    const roomId = Number(raw.room_id ?? raw.roomid ?? 0)
    if (Number.isSafeInteger(roomId) && roomId > 0)
      seen.add(roomId)
  }
  return seen.size
}

async function fetchFollowPages(pages: number[], cookie: string): Promise<FollowRawRoom[]> {
  if (pages.length === 0)
    return []
  const buckets: FollowRawRoom[][] = Array.from({ length: pages.length }, () => [])
  let cursor = 0
  const worker = async () => {
    while (cursor < pages.length) {
      const index = cursor++
      const result = await fetchFollowPage(pages[index], cookie)
      buckets[index] = result.rooms
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(FOLLOW_PAGE_CONCURRENCY, pages.length) }, () => worker()),
  )
  return buckets.flat()
}

async function loadFollowedLiveRooms(): Promise<BilibiliFollowedRoom[]> {
  const startedAt = Date.now()
  const cookie = await getBilibiliCookie()
  if (!cookie)
    throw new BilibiliFollowListError('cookie_missing', '尚未保存 B 站 Cookie，请先在设置中登录 B 站')
  const headersCookie = await ensureBuvidCookie(cookie)
  const cookiesReadyAt = Date.now()
  const first = await fetchFollowPage(1, headersCookie)
  const firstPageAt = Date.now()
  const rawList: FollowRawRoom[] = [...first.rooms]

  const lastPage = first.totalPage > 0
    ? Math.min(first.totalPage, MAX_FOLLOW_PAGES)
    : first.rooms.length < FOLLOW_PAGE_SIZE
      ? 1
      : 0

  // 接口响应里的 live_count 是「所有关注中正在直播的数量」；
  // 实测开播房间排在列表最前面，因此收集够 live_count 个 live_status===1 后即可提前停止翻页。
  let liveTarget = first.liveCount
  if (liveTarget !== null && liveTarget === 0 && countLiveRooms(rawList) > 0)
    liveTarget = null // 字段自相矛盾时忽略优化，完整扫描避免漏播

  const hasEnoughLive = () => liveTarget !== null && countLiveRooms(rawList) >= liveTarget
  const firstPageDurationMs = firstPageAt - cookiesReadyAt
  let fetchedPages = 1

  if (lastPage > 1 && !hasEnoughLive()) {
    // totalPage 已知：剩余页按批并发拉取，并在凑够开播数后停止后续批次
    let nextPage = 2
    while (nextPage <= lastPage && !hasEnoughLive()) {
      const pageEnd = Math.min(lastPage, nextPage + FOLLOW_PAGE_CONCURRENCY - 1)
      const pages = Array.from({ length: pageEnd - nextPage + 1 }, (_, index) => nextPage + index)
      rawList.push(...await fetchFollowPages(pages, headersCookie))
      fetchedPages = pageEnd
      nextPage = pageEnd + 1
    }
  }
  else if (lastPage === 0 && !hasEnoughLive()) {
    // 极端情况接口未返回 totalPage：保持顺序探测，最多 MAX_FOLLOW_PAGES 页
    for (let page = 2; page <= MAX_FOLLOW_PAGES; page++) {
      if (hasEnoughLive())
        break
      const result = await fetchFollowPage(page, headersCookie)
      rawList.push(...result.rooms)
      fetchedPages = page
      if (result.rooms.length < FOLLOW_PAGE_SIZE)
        break
    }
  }

  debug(
    'bilibili',
    `[follow-list] room pages=${fetchedPages} live=${countLiveRooms(rawList)}/${liveTarget ?? '?'} cookie=${cookiesReadyAt - startedAt}ms first=${firstPageDurationMs}ms rest=${Date.now() - firstPageAt}ms`,
  )
  return parseBilibiliFollowListPayload({ data: { list: rawList } })
}

/**
 * 获取当前正在开播的 B 站关注直播间；短缓存 60 秒，force 绕过缓存。
 * @param force 是否强制刷新
 */
export async function getBilibiliFollowedLiveRooms(force = false): Promise<BilibiliFollowedRoom[]> {
  const now = Date.now()
  if (cache && now - cache.at < CACHE_TTL_MS) {
    // force 也要服从最小刷新间隔；否则页面激活/重试可能在短时间内连续打接口
    if (!force || now - lastForcedAt < FORCE_REFRESH_COOLDOWN_MS)
      return cache.rooms
  }
  if (inflight)
    return inflight
  if (force)
    lastForcedAt = now
  const generation = cacheGeneration
  const pending = loadFollowedLiveRooms()
    .then((rooms) => {
      // 请求期间 Cookie 被替换/清除：不写入新代际的缓存，避免旧账号结果污染新账号
      if (generation === cacheGeneration)
        cache = { at: Date.now(), rooms }
      return rooms
    })
    .finally(() => {
      if (inflight === pending)
        inflight = null
    })
  inflight = pending
  return pending
}
