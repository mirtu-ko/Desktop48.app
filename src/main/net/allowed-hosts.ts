// 主进程网络请求白名单：主进程独立维护安全策略，避免渲染层 URL 配置影响白名单。
const ALLOWED_HOSTS = new Set([
  'pocketapi.48.cn',
  'www.cgt48.com',
  'b50.ckg48.com',
  'live.48.cn',
])

// 直播/点播/房间图片域名由接口动态下发，按后缀兜底；yunxinsvr.com 是网易云信媒体 CDN，子域随上传节点变化。
const ALLOWED_HOST_SUFFIXES = ['.48.cn', '.snh48.com', '.yunxinsvr.com']

/** rtmp 拉流后缀表（与 HTTP 白名单分开：RTMP 域名体系不同） */
const ALLOWED_RTMP_SUFFIXES = ['.48.cn', '.snh48.com']

// B 站弹幕链路专用：只给 danmaku-session 用，不并入 netRequest 放行集合
const BILIBILI_API_HOSTS = new Set(['api.bilibili.com', 'api.live.bilibili.com'])
/** 弹幕服务器地址由 getDanmuInfo 动态下发，无法枚举，按域名后缀兜底 */
const BILIBILI_SOCKET_SUFFIXES = ['.chat.bilibili.com']

/** 解析并归一化 hostname；解析不了返回 null —— 白名单一律「解析不了不放行」 */
function parseUrl(url: string): { protocol: string, hostname: string } | null {
  if (!URL.canParse(url))
    return null
  const { protocol, hostname } = new URL(url)
  return { protocol, hostname: hostname.toLowerCase() }
}

/** hostname 须已小写（由 parseUrl 归一） */
function isAllowedHost(hostname: string, suffixes: string[] = ALLOWED_HOST_SUFFIXES): boolean {
  return ALLOWED_HOSTS.has(hostname) || suffixes.some(suffix => hostname.endsWith(suffix))
}

function isHttpProtocol(protocol: string): boolean {
  return protocol === 'https:' || protocol === 'http:'
}

/** B 站接口地址校验（WBI / 房间信息 / 弹幕服务器列表），见 danmaku-session.ts */
export function isAllowedBilibiliApiUrl(url: string): boolean {
  const parsed = parseUrl(url)
  return !!parsed && isHttpProtocol(parsed.protocol) && BILIBILI_API_HOSTS.has(parsed.hostname)
}

/** B 站弹幕长连接地址校验：ws(s) 协议 + `.chat.bilibili.com` 后缀 */
export function isAllowedBilibiliSocketUrl(url: string): boolean {
  const parsed = parseUrl(url)
  if (!parsed || (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:'))
    return false
  return BILIBILI_SOCKET_SUFFIXES.some(suffix => parsed.hostname.endsWith(suffix))
}

/**
 * B 站直播媒体 CDN 校验：仅放行 HTTPS 且 host 为 bilivideo.com 或其子域。
 * CDN 节点由 playurl 接口动态下发，无法枚举；只用于 B 站直播流会话（会话登记前 + FFmpeg spawn 前都校验）。
 */
export function isAllowedBilibiliMediaUrl(url: string): boolean {
  const parsed = parseUrl(url)
  if (!parsed || parsed.protocol !== 'https:')
    return false
  return parsed.hostname === 'bilivideo.com' || parsed.hostname.endsWith('.bilivideo.com')
}

export function isAllowedUrl(url: string): boolean {
  const parsed = parseUrl(url)
  return !!parsed && isHttpProtocol(parsed.protocol) && isAllowedHost(parsed.hostname)
}

/**
 * ffmpeg 输入校验（createLiveStream / downloadTaskStart / recordTaskStart）：rtmp 走后缀表（域名由接口下发），
 * http(s) 同 netRequest 白名单。URL 直接交给 spawn，不校验即是安全旁路（可被导向任意地址连接 / 写文件）。
 */
export function isAllowedStreamUrl(url: string): boolean {
  const parsed = parseUrl(url)
  if (!parsed)
    return false
  if (parsed.protocol === 'rtmp:')
    return isAllowedHost(parsed.hostname, ALLOWED_RTMP_SUFFIXES)
  return isHttpProtocol(parsed.protocol) && isAllowedHost(parsed.hostname)
}
