/**
 * B 站直播间拉流地址解析：get_info（确认开播 + 真实房间号）→ WBI 签名 getRoomPlayInfo →
 * 选 HTTP-FLV（AVC）候选并附带 HTTP-HLS(ts/avc) 兜底 → 拼接 CDN 地址并过 bilivideo.com 白名单。
 * 供主进程 stream.ts 登记 B 站直播会话使用；渲染层只传房间号，不接触 CDN 地址与 Cookie。
 */
import type { BilibiliLiveErrorCode, BilibiliLiveQuality } from '../../common/bilibili-rooms'
import { DEFAULT_BILIBILI_LIVE_QN, formatBilibiliQnLabel } from '../../common/bilibili-rooms'
import { debug } from '../logger'
import { isAllowedBilibiliMediaUrl } from '../net/allowed-hosts'
import { BilibiliApiHttpError, bilibiliFetch, fetchBilibiliApiJson, isBilibiliRiskCode } from './api-client'
import { BILIBILI_USER_AGENT } from './browser-headers'
import { ensureBuvidCookie } from './buvid'
import { getBilibiliCookie } from './cookie-store'
import { buildWbiKey, buildWbiQuery } from './wbi'

const ROOM_INFO_URL = 'https://api.live.bilibili.com/room/v1/Room/get_info'
const PLAY_INFO_URL = 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo'
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'

/** 成功解析结果缓存：CDN 地址约 30 分钟过期，这里用更短 TTL 并支持强制刷新 */
const STREAM_CACHE_TTL_MS = 3 * 60 * 1000
/** 强制刷新最小间隔：播放器重试/看门狗恢复时复用缓存，避免连续打带 Cookie 的解析接口 */
const FORCE_REFRESH_MIN_INTERVAL_MS = 30_000
/** 触发风控后的全局冷却时间（接口有限流，期间直接报错或复用有效缓存） */
const API_RISK_COOLDOWN_MS = 60_000
const WBI_CACHE_TTL_MS = 2 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 10_000
/** CDN 探测超时：只用于多线路时排健康顺序，不能拖慢起播 */
const PROBE_TIMEOUT_MS = 4_000
const PROBE_RANGE = 'bytes=0-262143'

export class BilibiliLiveError extends Error {
  constructor(readonly code: BilibiliLiveErrorCode, message: string, readonly retryAt?: number) {
    super(message)
    this.name = 'BilibiliLiveError'
  }
}

export interface BilibiliLiveStream {
  /** 排序后的首选播放地址（FFmpeg 先试这个，失败切 candidates 下一个） */
  url: string
  /** 全部白名单内的 HTTP-FLV 候选（已按线路健康度排序，去重） */
  candidates: string[]
  /** 白名单内的 HTTP-HLS(ts/avc) 兜底候选：FLV 候选全部失败时按顺序尝试 */
  fallbackCandidates: string[]
  roomId: number
  title: string
  /** 服务端实际返回的画质（current_qn） */
  qn: number
  /** 当前房间可选画质档位（按 qn 降序） */
  qualities: BilibiliLiveQuality[]
  /** 该房间 CDN 所需 Referer */
  referer: string
}

export interface BilibiliFlvSelection {
  candidates: string[]
  /** HTTP-HLS(ts/avc) 兜底候选（B 站 FLV 线路偶发 404 时 HLS 往往仍可用） */
  fallbackCandidates: string[]
  qn: number
  qualities: BilibiliLiveQuality[]
}

interface CachedStream {
  stream: BilibiliLiveStream
  expiresAt: number
  fetchedAt: number
}

const streamCache = new Map<string, CachedStream>()
const inflightResolves = new Map<string, Promise<BilibiliLiveStream>>()
/** 请求房间号（可能是短号）→ 真实房间号：缓存统一按真实号写入，短号查缓存/清缓存都能对齐 */
const roomIdCanonical = new Map<number, number>()
let wbiCache: { key: string, expiresAt: number } | null = null
let riskCooldownUntil = 0

function streamCacheKey(roomId: number, qn: number): string {
  return `${roomId}:${qn}`
}

function cloneStream(stream: BilibiliLiveStream): BilibiliLiveStream {
  return {
    ...stream,
    candidates: [...stream.candidates],
    fallbackCandidates: [...(stream.fallbackCandidates ?? [])],
    qualities: stream.qualities.map(item => ({ ...item })),
  }
}

/** 清掉已缓存的播放地址（Cookie 变更时调用；不传 roomId 清全部，传 roomId 清该房间全部画质） */
export function clearBilibiliLiveCache(roomId?: number): void {
  if (roomId === undefined) {
    streamCache.clear()
    inflightResolves.clear()
    roomIdCanonical.clear()
    wbiCache = null
    riskCooldownUntil = 0
    return
  }
  const canonical = roomIdCanonical.get(roomId) ?? roomId
  // 收集指向同一真实房间号的短号别名：无论按真实号还是短号清理都能命中
  const roomIds = new Set<number>([roomId, canonical])
  for (const [alias, real] of roomIdCanonical) {
    if (real === canonical)
      roomIds.add(alias)
  }
  const prefixes = [...roomIds].map(id => `${id}:`)
  for (const [key, cached] of streamCache) {
    if (prefixes.some(prefix => key.startsWith(prefix)) || roomIds.has(cached.stream.roomId))
      streamCache.delete(key)
  }
  for (const key of inflightResolves.keys()) {
    if (prefixes.some(prefix => key.startsWith(prefix)))
      inflightResolves.delete(key)
  }
}

function apiRiskError(detail = 'B 站接口触发风控'): BilibiliLiveError {
  const now = Date.now()
  // 冷却期内再次命中不续期，避免重试把冷却窗口无限推后
  if (now >= riskCooldownUntil)
    riskCooldownUntil = now + API_RISK_COOLDOWN_MS
  // 把剩余冷却时间带给渲染层：重试必须等冷却结束，加载提示也据此显示倒计时
  const seconds = Math.max(1, Math.ceil((riskCooldownUntil - now) / 1000))
  return new BilibiliLiveError('api_risk', `${detail}，约 ${seconds} 秒后重试`, riskCooldownUntil)
}

/** 拼接 host + base_url + extra；兼容 base_url 自带 `?`/`&` 或 extra 自带前导符的写法 */
export function buildBilibiliMediaUrl(host: string, baseUrl: string, extra: string): string {
  let url = `${host}${baseUrl}`
  if (!extra)
    return url
  if (extra.startsWith('?') || extra.startsWith('&')) {
    url += extra
  }
  else if (url.endsWith('?') || url.endsWith('&')) {
    url += extra
  }
  else {
    url += url.includes('?') ? `&${extra}` : `?${extra}`
  }
  return url
}

interface AvcCodecUrls {
  codec: any
  urls: string[]
  /** 是否存在至少一条 host/extra 完整、需要走白名单校验的地址 */
  sawUrl: boolean
}

/** 按协议/封装/解码器遍历 AVC codec 并收集白名单内地址，供 FLV 主候选与 HLS 兜底共用 */
function collectAvcCodecUrls(playurl: unknown, protocolName: string, formatNames: string[]): AvcCodecUrls[] {
  const streams = (playurl as any)?.stream
  if (!Array.isArray(streams))
    return []
  const results: AvcCodecUrls[] = []
  for (const stream of streams) {
    if (stream?.protocol_name !== protocolName)
      continue
    for (const format of stream?.format ?? []) {
      if (!formatNames.includes(format?.format_name))
        continue
      for (const codec of format?.codec ?? []) {
        if (codec?.codec_name && codec.codec_name !== 'avc')
          continue
        const baseUrl = typeof codec?.base_url === 'string' ? codec.base_url : ''
        if (!baseUrl)
          continue
        const urls: string[] = []
        let sawUrl = false
        for (const info of codec?.url_info ?? []) {
          if (typeof info?.host !== 'string' || typeof info?.extra !== 'string')
            continue
          sawUrl = true
          const url = buildBilibiliMediaUrl(info.host, baseUrl, info.extra)
          if (isAllowedBilibiliMediaUrl(url))
            urls.push(url)
        }
        results.push({ codec, urls, sawUrl })
      }
    }
  }
  return results
}

/**
 * 从 getRoomPlayInfo 的 playurl 中收集全部 HTTP-FLV 候选，并收集 HTTP-HLS(ts/avc) 兜底候选：
 * 只保留 http_stream/flv/avc 与 http_hls/ts/avc 且域名在白名单内的地址；跳过 fmp4、hevc。
 */
export function pickBilibiliFlvSelection(playurl: unknown): BilibiliFlvSelection | null {
  if (!Array.isArray((playurl as any)?.stream))
    return null

  const qnDesc = new Map<number, string>()
  for (const item of (playurl as any)?.g_qn_desc ?? []) {
    if (typeof item?.qn === 'number' && typeof item?.desc === 'string' && item.desc)
      qnDesc.set(item.qn, item.desc)
  }

  const candidates: string[] = []
  const fallbackCandidates: string[] = []
  const seenUrls = new Set<string>()
  const qnSet = new Set<number>()
  let firstQn: number | null = null
  let sawCandidate = false

  for (const { codec, urls, sawUrl } of collectAvcCodecUrls(playurl, 'http_stream', ['flv'])) {
    const currentQn = typeof codec.current_qn === 'number' && codec.current_qn > 0 ? codec.current_qn : 0
    if (currentQn > 0)
      qnSet.add(currentQn)
    if (Array.isArray(codec.accept_qn)) {
      for (const accepted of codec.accept_qn) {
        if (typeof accepted === 'number' && accepted > 0)
          qnSet.add(accepted)
      }
    }
    if (sawUrl)
      sawCandidate = true
    for (const url of urls) {
      if (!seenUrls.has(url)) {
        seenUrls.add(url)
        candidates.push(url)
      }
    }
    if (urls.length > 0 && firstQn === null && currentQn > 0)
      firstQn = currentQn
  }

  // HTTP-HLS(ts/avc) 作为 FLV 全挂时的兜底：实测 B 站 FLV 路径偶发 404 期间 HLS 仍正常返回分片
  for (const { urls } of collectAvcCodecUrls(playurl, 'http_hls', ['ts'])) {
    for (const url of urls) {
      if (!seenUrls.has(url)) {
        seenUrls.add(url)
        fallbackCandidates.push(url)
      }
    }
  }

  if (sawCandidate && candidates.length === 0)
    throw new BilibiliLiveError('invalid_media_host', 'B 站直播流地址不在允许范围内')
  if (candidates.length === 0)
    return null

  const qn = firstQn ?? 0
  if (qn > 0)
    qnSet.add(qn)
  const qualities: BilibiliLiveQuality[] = [...qnSet]
    .sort((a, b) => b - a)
    .map(item => ({ qn: item, label: qnDesc.get(item) ?? formatBilibiliQnLabel(item) }))

  return { candidates, fallbackCandidates, qn, qualities }
}

/**
 * 从 getRoomPlayInfo 的 playurl 中挑首个可用的 HTTP-FLV 地址（兼容旧调用）。
 */
export function pickBilibiliFlvUrl(playurl: unknown): { url: string, qn: number } | null {
  const selection = pickBilibiliFlvSelection(playurl)
  return selection ? { url: selection.candidates[0], qn: selection.qn } : null
}

function roomReferer(roomId: number): string {
  return `https://live.bilibili.com/${roomId}`
}

function apiHeaders(cookie: string, roomId: number): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': BILIBILI_USER_AGENT,
    'Referer': roomReferer(roomId),
    'Accept': 'application/json, text/plain, */*',
  }
  if (cookie)
    headers.Cookie = cookie
  return headers
}

interface CdnProbeResult {
  host: string
  ok: boolean
  elapsedMs: number
}

/** 探测首段数据：206 且非空才算健康；不跟随重定向，不带 Cookie */
async function probeCdnHost(host: string, url: string, referer: string): Promise<CdnProbeResult> {
  const startedAt = Date.now()
  try {
    const response = await bilibiliFetch(url, {
      headers: {
        'User-Agent': BILIBILI_USER_AGENT,
        'Referer': referer,
        'Range': PROBE_RANGE,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (response.status !== 206) {
      void response.body?.cancel?.()
      return { host, ok: false, elapsedMs: Date.now() - startedAt }
    }
    const buffer = await response.arrayBuffer()
    return { host, ok: buffer.byteLength > 0, elapsedMs: Date.now() - startedAt }
  }
  catch {
    return { host, ok: false, elapsedMs: Date.now() - startedAt }
  }
}

/**
 * 多 host 时按线路健康度排序候选（健康优先、延迟低优先），同一 host 保留原始候选顺序；
 * 单 host/单候选直接跳过探测，避免无谓请求。
 */
async function orderCandidatesByCdnHealth(candidates: string[], referer: string): Promise<string[]> {
  if (candidates.length <= 1)
    return candidates

  const hostOrder: string[] = []
  const hostCandidates = new Map<string, string[]>()
  for (const url of candidates) {
    let host = ''
    try {
      host = new URL(url).hostname
    }
    catch {
      continue
    }
    if (!hostCandidates.has(host)) {
      hostOrder.push(host)
      hostCandidates.set(host, [])
    }
    hostCandidates.get(host)!.push(url)
  }
  if (hostOrder.length <= 1)
    return candidates

  const probes = await Promise.all(hostOrder.map((host) => {
    const firstUrl = hostCandidates.get(host)![0]
    return probeCdnHost(host, firstUrl, referer)
  }))
  const probeByHost = new Map(probes.map(probe => [probe.host, probe]))
  const orderedHosts = [...hostOrder].sort((a, b) => {
    const pa = probeByHost.get(a)
    const pb = probeByHost.get(b)
    if (pa?.ok !== pb?.ok)
      return pa?.ok ? -1 : 1
    if (pa?.ok && pb?.ok)
      return pa.elapsedMs - pb.elapsedMs
    return hostOrder.indexOf(a) - hostOrder.indexOf(b)
  })

  return orderedHosts.flatMap(host => hostCandidates.get(host) ?? [])
}

function extractRefererFromHeaders(headers: Record<string, string>): string | undefined {
  return headers.Referer || headers.referer
}

async function fetchBilibiliJson(url: string, headers: Record<string, string>): Promise<any> {
  try {
    return await fetchBilibiliApiJson(url, {
      cookie: headers.Cookie,
      referer: extractRefererFromHeaders(headers),
      accept: headers.Accept,
      timeoutMs: REQUEST_TIMEOUT_MS,
    })
  }
  catch (err) {
    if (err instanceof BilibiliApiHttpError) {
      if (err.kind === 'risk')
        throw apiRiskError()
      if (err.kind === 'http')
        throw new BilibiliLiveError('network', `B 站接口异常（HTTP ${err.status}）`)
      if (err.kind === 'invalid_json')
        throw new BilibiliLiveError('network', 'B 站接口返回内容异常')
    }
    debug('[bilibili-live] 接口请求失败:', err)
    throw new BilibiliLiveError('network', 'B 站接口请求失败，请检查网络后重试')
  }
}

function isRiskCode(code: unknown): boolean {
  return isBilibiliRiskCode(code)
}

async function getWbiKey(headers: Record<string, string>): Promise<string> {
  if (wbiCache && wbiCache.expiresAt > Date.now())
    return wbiCache.key

  // 未登录时 nav 仍会返回 wbi_img（code 可能为 -101），所以只看 data 是否带图
  const body = await fetchBilibiliJson(NAV_URL, headers)
  const imgUrl = body?.data?.wbi_img?.img_url
  const subUrl = body?.data?.wbi_img?.sub_url
  if (typeof imgUrl !== 'string' || typeof subUrl !== 'string')
    throw apiRiskError('B 站 WBI 签名获取失败')
  const key = buildWbiKey(imgUrl, subUrl)
  wbiCache = { key, expiresAt: Date.now() + WBI_CACHE_TTL_MS }
  return key
}

interface RoomCheck {
  roomId: number
  title: string
}

async function getLiveRoom(roomId: number, headers: Record<string, string>): Promise<RoomCheck> {
  const body = await fetchBilibiliJson(`${ROOM_INFO_URL}?room_id=${roomId}`, headers)
  if (isRiskCode(body?.code))
    throw apiRiskError()
  if (body?.code !== 0 || !body?.data)
    throw new BilibiliLiveError('not_found', '未找到对应的 B 站直播间')
  const data = body.data
  if (data.live_status !== 1)
    throw new BilibiliLiveError('not_live', 'B 站直播间当前未开播')
  const realRoomId = typeof data.room_id === 'number' && data.room_id > 0 ? data.room_id : roomId
  return { roomId: realRoomId, title: typeof data.title === 'string' ? data.title : '' }
}

/**
 * 解析 B 站直播间当前可播的 HTTP-FLV 地址。
 * @param roomId 直播间号（支持短号，内部换成 get_info 返回的真实房间号）
 * @param options 可选配置
 * @param options.qn 可选：画质请求值
 * @param options.forceRefresh true 跳过成功缓存（Cookie 变更后的重试/播放器恢复用）
 */
export async function resolveBilibiliLiveStream(
  roomId: number,
  options?: { qn?: number, forceRefresh?: boolean },
): Promise<BilibiliLiveStream> {
  if (!Number.isInteger(roomId) || roomId <= 0)
    throw new BilibiliLiveError('invalid_request', '无效的 B 站直播间号')

  const now = Date.now()
  const qn = options?.qn ?? DEFAULT_BILIBILI_LIVE_QN
  if (!Number.isInteger(qn) || qn <= 0)
    throw new BilibiliLiveError('invalid_request', '无效的 B 站直播画质')
  const canonicalRoomId = roomIdCanonical.get(roomId) ?? roomId
  const cacheKey = streamCacheKey(canonicalRoomId, qn)
  const cached = streamCache.get(cacheKey)
  if (cached && cached.expiresAt > now) {
    // 重试/恢复传入 forceRefresh 时也做最小间隔限流，避免多轮重试瞬间放大成 API 请求风暴
    if (!options?.forceRefresh || now - cached.fetchedAt < FORCE_REFRESH_MIN_INTERVAL_MS)
      return cloneStream(cached.stream)
  }

  if (now < riskCooldownUntil)
    throw apiRiskError()

  const inflightKey = cacheKey
  const pending = inflightResolves.get(inflightKey)
  if (pending)
    return cloneStream(await pending)

  const task = resolveBilibiliLiveStreamUncached(roomId, qn, options?.forceRefresh === true)
  inflightResolves.set(inflightKey, task)
  try {
    return cloneStream(await task)
  }
  finally {
    if (inflightResolves.get(inflightKey) === task)
      inflightResolves.delete(inflightKey)
  }
}

async function resolveBilibiliLiveStreamUncached(
  roomId: number,
  qn: number,
  forceRefresh: boolean,
): Promise<BilibiliLiveStream> {
  const cookie = await ensureBuvidCookie(await getBilibiliCookie())
  const room = await getLiveRoom(roomId, apiHeaders(cookie, roomId))
  // 缓存统一按真实房间号写入，并记录短号别名，避免短号/真实号各缓存一份或清错 key
  roomIdCanonical.set(roomId, room.roomId)
  roomIdCanonical.set(room.roomId, room.roomId)
  const cacheKey = streamCacheKey(room.roomId, qn)
  const cachedByReal = streamCache.get(cacheKey)
  if (cachedByReal && cachedByReal.expiresAt > Date.now()) {
    if (!forceRefresh || Date.now() - cachedByReal.fetchedAt < FORCE_REFRESH_MIN_INTERVAL_MS)
      return cloneStream(cachedByReal.stream)
  }
  // 拿到真实房间号后统一用房间页 Referer（短号解析后与请求号可能不同）
  const headers = apiHeaders(cookie, room.roomId)
  const wbiKey = await getWbiKey(headers)
  const query = buildWbiQuery(
    {
      room_id: room.roomId,
      qn,
      platform: 'web',
      protocol: '0,1',
      format: '0,1,2',
      codec: '0,1',
      ptype: 8,
      dolby: 5,
      panorama: 1,
      web_location: '444.8',
    },
    wbiKey,
    Math.floor(Date.now() / 1000),
  )
  const playBody = await fetchBilibiliJson(`${PLAY_INFO_URL}?${query}`, headers)
  if (isRiskCode(playBody?.code))
    throw apiRiskError()
  if (playBody?.code !== 0)
    throw new BilibiliLiveError('no_stream', `B 站直播流获取失败（code=${String(playBody?.code)}）`)
  if (playBody?.data?.live_status !== 1)
    throw new BilibiliLiveError('not_live', 'B 站直播间当前未开播')
  const picked = pickBilibiliFlvSelection(playBody?.data?.playurl_info?.playurl)
  if (!picked)
    throw new BilibiliLiveError('no_stream', '未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）')

  const referer = roomReferer(room.roomId)
  const ordered = await orderCandidatesByCdnHealth(picked.candidates, referer)
  const fallbackCandidates = picked.fallbackCandidates
  const qualities = picked.qualities.length > 0
    ? picked.qualities
    : (picked.qn > 0 ? [{ qn: picked.qn, label: formatBilibiliQnLabel(picked.qn) }] : [])
  const stream: BilibiliLiveStream = {
    url: ordered[0],
    candidates: ordered,
    fallbackCandidates,
    roomId: room.roomId,
    title: room.title,
    qn: picked.qn,
    qualities,
    referer,
  }
  const fetchedAt = Date.now()
  streamCache.set(cacheKey, { stream, expiresAt: fetchedAt + STREAM_CACHE_TTL_MS, fetchedAt })
  let host = ''
  try {
    host = new URL(stream.url).hostname
  }
  catch {}
  debug(`[bilibili-live] 已解析直播流: roomId=${room.roomId}, qn=${picked.qn}, host=${host}, candidates=${ordered.length}, fallbacks=${fallbackCandidates.length}`)
  return cloneStream(stream)
}
