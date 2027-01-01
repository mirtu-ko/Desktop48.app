import type { OfficialSiteVideoGroupData } from '@renderer/utils/official-site-video'
import type {
  AllMemberEnvelope,
  AllMemberItem,
  ApiEnvelope,
  LiveDetail,
  LiveListContent,
  MusicAlbum,
  OfficialVideoDetailContent,
  OfficialVideoListContent,
  OpenLive,
  OpenLiveDetail,
  SyncInfoContent,
} from './api-types'
import { mergeMusicAlbums, parseMusicAlbums } from '@renderer/utils/album'
import { debugLog } from '@renderer/utils/debug'
import { isLiveEndedMessage } from '@renderer/utils/live-stream'
import { normalizeOfficialSiteVideoResponse } from '@renderer/utils/official-site-video'
import { ElMessage } from 'element-plus'
import ApiUrls from './api-urls'
import EventBus from './event-bus'
import { CircuitOpenError } from './net-circuit'
import Request, { HttpError } from './request'

/**
 * 解析 h5.48.cn 的 jsonp 响应：真实接口返回 `callback({...})`，需剥 `函数名(` 前缀与末尾 `;`/`)`；
 * 首个非空白字符是 `{`/`[` 时（测试里的纯 JSON）直接解析。
 */
function parseJsonpBody<T>(raw: string): T {
  const body = raw.trim()
  const head = body[0]
  if (head === '{' || head === '[')
    return JSON.parse(body) as T
  const start = body.indexOf('(') + 1
  const json = body.slice(start).trim().replace(/\);?\s*$/, '')
  return JSON.parse(json) as T
}

/** 拉取 h5.48.cn 成员名单并返回 rows（解析/网络失败都抛，由调用方降级） */
async function fetchAllMembers<T>(url: string): Promise<T[]> {
  const raw = await Request.get(url)
  const payload = parseJsonpBody<AllMemberEnvelope<T>>(raw)
  return payload.rows ?? []
}

/**
 * 成员名单来源，按优先级：静态快照为主，jsonp 接口兜底。
 * 两者同一发布产物、回包同构；接口 502 期间快照照常 200（2026-10 实测），只在快照未随发布更新时用接口。
 */
const ALL_MEMBER_SOURCES = [ApiUrls.ALL_MEMBER_SNAPSHOT_URL, ApiUrls.ALL_MEMBER_URL]

/**
 * 补充源专用：按优先级逐个来源试，失败或拿到空名单就换下一个，全部失败返回 undefined（调用方据此不带该 key）。
 * 空名单也算失败：接口正常恒有 700+ 条，而 saveMemberData 的 `if (content.allmembers)` 会判 `[]` 为真、上送清空库。
 * 这条链路不走瞬时重试，被风控返回 HTML 时 JSON.parse 会抛，异常只能在这里收敛。
 */
async function fetchAllMembersOrSkip(): Promise<AllMemberItem[] | undefined> {
  for (const url of ALL_MEMBER_SOURCES) {
    try {
      const rows = await fetchAllMembers<AllMemberItem>(url)
      if (rows.length === 0) {
        console.error('[apis.ts]allmembers 返回空名单，换下一个来源:', url)
        continue
      }
      debugLog('net', 'allmembers 拉取完成', url, rows.length)
      return rows
    }
    catch (e: any) {
      console.error('[apis.ts]allmembers 来源失败，换下一个:', url, e?.message || e)
    }
  }
  console.error('[apis.ts]allmembers 全部来源失败，跳过本次补充源')
  return undefined
}

/**
 * SNH48 官网视频列表（JSONP）：`gid` 对应官网团体 1/2/3/5/6，接口没有分页与跨团查询。
 * 官方站点有 Referer ACL（不带 `https://www.snh48.com/` 直接 403），请求头必须显式带上。
 * 回调函数名只用于包壳，JSONP 由 parseJsonpBody 剥掉，不执行脚本。
 */
async function officialSiteVideos(gid: number): Promise<OfficialSiteVideoGroupData> {
  const url = `${ApiUrls.OFFICIAL_SITE_VIDEO_LIST_URL}?gid=${encodeURIComponent(String(gid))}`
    + `&callback=desktop48OfficialSiteVideo&_=${Date.now()}`
  const raw = await Request.get(url, {
    Referer: 'https://www.snh48.com/',
    Accept: '*/*',
  })
  return normalizeOfficialSiteVideoResponse(parseJsonpBody<unknown>(raw), gid)
}

/**
 * 同步成员信息：拉取并落库（database.json 的 starInfo/teamInfo/groupInfo），
 * 同时从 h5.48.cn 拉取补充成员名单（见 ALL_MEMBER_SOURCES）一并存库，成功后广播 members-updated。
 *
 * allmembers 是次要数据源：返回 undefined 时只跳过本次补充，9 个主分节照常落库（缺 key → 保留旧值）。
 */
async function syncInfo(): Promise<SyncInfoContent> {
  debugLog('net', '开始更新成员信息')
  // 更新数据到数据库（UPDATE_INFO_URL，9 个分节）
  const content = await request<SyncInfoContent>(ApiUrls.UPDATE_INFO_URL, {}, {})
  debugLog('net', '更新成员信息', content)
  // 补充数据源：h5.48.cn 全量成员名单（独立信封，不参与 UPDATE 分节）
  const allmembers = await fetchAllMembersOrSkip()
  // ★ 跨进程：preload/index.ts → main/ipc/register-database-ipc.ts（写 database.json 并重建成员树）
  await window.mainAPI.saveMemberData(allmembers ? { ...content, allmembers } : content)
  // 广播紧贴数据变更点：任何调用方走到这里都会通知，不依赖「记得在封装层补一句」的约定
  EventBus.emit('members-updated')
  return content
}

/**
 * 直播列表
 * @param next 翻页游标，首页传 '0'
 * @param options 见 RequestOptions，后台轮询传 `{ silent: true }`
 */
function lives(next: string = '0', options?: RequestOptions): Promise<LiveListContent> {
  const data = {
    next,
    loadMore: 'true',
    userId: '0',
    teamId: '0',
    groupId: '0',
    record: 'false',
  }

  return list(data, options)
}

/** 回放列表（record=true）；options 同直播列表 */
function playbackList({
  next = '0',
  userId = '0',
  teamId = '0',
  groupId = '0',
}: {
  next: string
  userId: string
  teamId: string
  groupId: string
}, requestOptions?: RequestOptions): Promise<LiveListContent> {
  const data = {
    next,
    loadMore: 'true',
    userId,
    teamId,
    groupId,
    record: 'true',
  }

  return list(data, requestOptions)
}

/** 直播列表通用请求：参数原样透传 */
function list(data: object, options?: RequestOptions): Promise<LiveListContent> {
  return request<LiveListContent>(ApiUrls.LIVE_LIST_URL, data, {}, options)
}

/**
 * 直播|回放详情
 * @param liveId 直播|回放id
 * @param options 见 RequestOptions，在线人数轮询传 `{ silent: true }`
 */
function live(liveId: string, options?: RequestOptions): Promise<LiveDetail> {
  const data = {
    type: 1,
    userId: '0',
    liveId,
  }

  return request<LiveDetail>(ApiUrls.LIVE_ONE_URL, data, {}, options)
}

/**
 * 开放公演详情
 * @param liveId 开放公演的 snowflake liveId（来自 getOpenLiveList）
 * @returns content，其中 roomId 是 live.48.cn 体系里的数字 id
 */
function openLive(liveId: string): Promise<OpenLiveDetail> {
  const data = {
    liveId,
  }
  return request<OpenLiveDetail>(ApiUrls.OPEN_LIVE_URL, data, {})
}

/**
 * 下载弹幕原文（LRC 文本），解析见 use-playback-danmaku / Tools.lyricsParse
 */
function barrage(barrageUrl: string): Promise<string> {
  return Request.get(barrageUrl)
}

/**
 * 专辑曲库：SNH48/BEJ48/GNZ48 三团官方静态 JSON 并行拉取后按 sid 合并
 * （sid 全团共享编号、三份零重叠，见 api-urls 的 MUSIC_LIST_URLS；
 * music_ckg.json/music_cgt.json 是 SNH 专辑元数据旧快照（song 全空），不在来源内）。
 * 各源只认 `all` 并滤掉空占位，绝不拼接 ep/zj/sg 分组兜底，见 utils/album.parseMusicAlbums。
 * tag：ep=EP / zj=专辑 / sg=单曲。一源拉取失败或为空只告警跳过，三源全无货才抛错。
 */
async function musicAlbums(): Promise<MusicAlbum[]> {
  const urls = ApiUrls.MUSIC_LIST_URLS
  const results = await Promise.allSettled(urls.map(async (url) => {
    let data: unknown = await Request.get(url)
    if (typeof data === 'string')
      data = JSON.parse(data)
    return parseMusicAlbums(data)
  }))
  const lists: MusicAlbum[][] = []
  let firstError: unknown
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      if (result.value.length > 0)
        lists.push(result.value)
      else
        debugLog('net', `[apis.ts]musicAlbums 源返回空专辑列表，跳过: ${urls[i]}`)
    }
    else {
      firstError ??= result.reason
      console.error(`[apis.ts]musicAlbums 源拉取失败，跳过: ${urls[i]}`, result.reason)
    }
  })
  const albums = mergeMusicAlbums(lists)
  if (albums.length > 0)
    return albums
  if (firstError instanceof SyntaxError) {
    console.error('[apis.ts]musicAlbums 响应不是 JSON', firstError)
    toastApiError('专辑接口返回数据异常，请稍后重试')
    throw new Error('[apis.ts]音乐专辑接口返回非JSON')
  }
  const e = firstError as { message?: string } | undefined
  toastApiError(`获取专辑列表失败：${e?.message || '网络错误'}`)
  throw firstError instanceof Error ? firstError : new Error('[apis.ts]音乐专辑接口无可用数据')
}

/** 官方视频列表参数（ctime 为毫秒游标，首页传 0；limit 上限 30） */
export interface OfficialVideoListParams {
  ctime?: number
  typeId?: number
  groupId?: number
  limit?: number
}

/**
 * 口袋48 官方视频列表（公开只读，免登录）
 * 返回当前页与分类字典；没有 total / hasMore，下一页游标取本页最后一条的 ctime。
 */
function officialVideos(params: OfficialVideoListParams = {}): Promise<OfficialVideoListContent> {
  const { ctime = 0, typeId = 0, groupId = 0, limit = 30 } = params
  return request<OfficialVideoListContent>(
    ApiUrls.OFFICIAL_VIDEO_LIST_URL,
    { ctime, typeId, groupId, limit },
    {},
  )
}

/** 官方视频详情：拿到 filePath（播放地址）以及时长、简介、参与成员等 */
function officialVideoDetail(resId: string | number): Promise<OfficialVideoDetailContent> {
  return request<OfficialVideoDetailContent>(
    ApiUrls.OFFICIAL_VIDEO_DETAIL_URL,
    { resId: String(resId) },
    {},
  )
}

/**
 * 开放公演列表
 * @param groupId 团体 id，见 Constants.GroupTabs，0=全部
 * @param next 翻页游标，首页传 '0'
 * @param record true=可回放的已结束公演，false=排期/进行中
 * @param options 见 RequestOptions，后台轮询传 `{ silent: true }`
 */
function openLives(groupId: number = 0, next: string = '0', record: boolean = false, options?: RequestOptions): Promise<LiveListContent<OpenLive>> {
  const data = {
    groupId,
    next,
    debug: false,
    record,
  }
  return request<LiveListContent<OpenLive>>(ApiUrls.OPEN_LIVE_LIST_URL, data, {}, options)
}

/**
 * 统一错误提示（3 秒内同文案去重）：断流重试会连续失败多次，重复弹只会刷屏。
 * 去重状态放模块作用域——ES 模块本身就是单例。
 */
let lastToastText = ''
let lastToastAt = 0

function toastApiError(message: string): void {
  const now = Date.now()
  if (message === lastToastText && now - lastToastAt < 3000)
    return
  lastToastText = message
  lastToastAt = now
  ElMessage.error(message)
}

/** 请求选项（见 request 的重试与提示策略） */
export interface RequestOptions {
  /** 瞬时失败的重试次数（不含首次），默认 DEFAULT_RETRIES；0 = 不重试 */
  retries?: number
  /** true = 最终失败也不弹全局提示，只留日志（后台轮询失败不该打扰用户） */
  silent?: boolean
}

/**
 * 瞬时失败的重试：网络层异常（超时/断网/主进程拒绝）与 RETRYABLE_SERVER_STATUS 命中的业务状态码，
 * 退避 400ms → 800ms → 1200ms。只用于读接口，不会产生重复副作用。
 */
const DEFAULT_RETRIES = 3
const RETRY_BASE_DELAY = 400

/**
 * 值得重试的服务端业务状态码。
 * `1017 参数错误` 是 pocketapi 的瞬时失败（实测与参数 / 频率 / 并发无关），重试即可恢复；
 * 其余（如 `10049 直播已被删除`）是确定性结论，重试无意义，原样上抛。
 */
const RETRYABLE_SERVER_STATUS = new Set([1017])

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 单次请求结果：失败时带上「是否值得重试」与原始异常（网络层错误保留原对象给调用方） */
type RequestAttempt<T>
  = | { ok: true, content: T }
    | { ok: false, message: string, retryable: boolean, cause?: unknown }

/** 统一请求：解析 JSON 信封，成功返回 content，失败抛 message（瞬时失败由 request 负责重试） */
async function requestOnce<T>(url: string, data: object, headers: Record<string, string>): Promise<RequestAttempt<T>> {
  let responseBody: string
  try {
    responseBody = await Request.post(url, data, headers)
  }
  catch (e: any) {
    // 域名熔断打开：直接返回不可重试，避免在冷却期内继续消耗重试退避
    if (e instanceof CircuitOpenError)
      return { ok: false, message: e.message, retryable: false, cause: e }
    if (e instanceof HttpError) {
      // 429 是「该停」而不是「该重试」：服务端限流窗口已生效，再打只会把窗口拖长。
      // 主进程已按 Retry-After 让整域冷却（main/net/net-rate-limit.ts）
      if (e.status === 429)
        return { ok: false, message: '请求过于频繁，请稍后再试', retryable: false, cause: e }
      // 5xx / 408 才是瞬时故障；其余 4xx 是请求本身的问题，重试没有意义
      return {
        ok: false,
        message: `网络请求失败：${e.message}`,
        retryable: e.status === 408 || e.status >= 500,
        cause: e,
      }
    }
    // 网络层失败（超时/断网/主进程拒绝）一律可重试；提示在 request 最终失败时统一弹
    return { ok: false, message: `网络请求失败：${e?.message || '未知错误'}`, retryable: true, cause: e }
  }
  if (typeof responseBody === 'string') {
    try {
      responseBody = JSON.parse(responseBody)
    }
    catch (e) {
      console.error('[apis.ts]responseBody 不是 JSON', responseBody, e)
      return { ok: false, message: '接口返回数据异常，请稍后重试', retryable: true }
    }
  }
  const envelope = responseBody as ApiEnvelope<T>
  if (envelope && envelope.success)
    return { ok: true, content: envelope.content as T }

  const message = envelope && envelope.message ? envelope.message : '接口无 success 字段'
  console.error('[apis.ts]reject', message, data)
  const status = envelope?.status
  return { ok: false, message, retryable: status !== undefined && RETRYABLE_SERVER_STATUS.has(status) }
}

/** 统一请求：按 RequestOptions 重试瞬时失败，只在最终失败时提示并上抛 */
async function request<T>(url: string, data: object, headers: Record<string, string>, options: RequestOptions = {}): Promise<T> {
  const attempts = (options.retries ?? DEFAULT_RETRIES) + 1
  for (let attempt = 1; ; attempt++) {
    const result = await requestOnce<T>(url, data, headers)
    if (result.ok)
      return result.content
    // 确定性失败（业务结论）或重试预算用尽：提示一次并上抛，调用方按错误文案决定后续。
    // 「回放生成中」是本场下播的正常状态，由播放层切结束卡，不报红
    if (!result.retryable || attempt >= attempts) {
      if (!options.silent && !isLiveEndedMessage(result.message))
        toastApiError(result.message)
      throw result.cause ?? new Error(result.message)
    }
    const delay = RETRY_BASE_DELAY * attempt
    debugLog('net', `瞬时失败（第 ${attempt}/${attempts} 次尝试），${delay}ms 后重试`, result.message)
    await sleep(delay)
  }
}

/** 渲染层接口层（全部无状态）：模块级封装，不依赖实例状态 */
const Apis = {
  syncInfo,
  lives,
  playbackList,
  live,
  openLive,
  barrage,
  musicAlbums,
  officialVideos,
  officialVideoDetail,
  officialSiteVideos,
  openLives,
}

export default Apis
