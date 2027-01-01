/**
 * 远程配置（紧急开关）共享定义：配置地址、结构、解析与生效判断。
 *
 * 设计约束（客户端不依赖服务端一定正确）：
 * - 拉不到 / 解析失败 / 版本不认识 / 过期 → 一律回退默认配置（全部展示），即 fail-open；
 * - 默认所有入口与 tab 都是启用，远端只能显式关闭；
 * - 纯函数层，主进程与测试共用；网络与落盘分别在 main/remote-config.ts。
 */

/** 产品主页 Worker 的远程配置路由（见 desktop48-site 仓库的 /api/remote-config） */
export const REMOTE_CONFIG_URL: string = 'https://48.v2ing.com/api/remote-config'

/** 单次拉取超时（不阻塞启动，失败保留缓存/回退默认） */
export const REMOTE_CONFIG_TIMEOUT_MS = 5000

/** 运行期间的刷新周期：紧急开关在该周期内生效 */
export const REMOTE_CONFIG_REFRESH_MS = 5 * 60 * 1000

/**
 * 未配置 expiresAt 时的本地缓存最大信任时长。
 * 超过后即使拉到过配置也回退默认展示，避免配置端长期不可达时入口被旧配置永久藏住。
 */
export const REMOTE_CONFIG_MAX_STALE_MS = 24 * 60 * 60 * 1000

export const REMOTE_CONFIG_VERSION = 1

export const MEDIA_TAB_KEYS = ['albums', 'videos', 'site'] as const
export type MediaTabKey = typeof MEDIA_TAB_KEYS[number]

export interface RemoteMediaEntryConfig {
  /** false = 隐藏「影音」Dock 入口 */
  visible: boolean
  /** 关闭时展示的纯文本说明（最长 120 字） */
  reason: string
  /** 各内部 tab 是否启用；默认全部 true */
  tabs: Record<MediaTabKey, boolean>
}

export interface RemoteConfig {
  version: typeof REMOTE_CONFIG_VERSION
  /** 绝对过期时间（epoch ms）；到期后整份配置视同未配置 */
  expiresAt?: number
  entries: {
    media: RemoteMediaEntryConfig
  }
}

/** 渲染层与主进程之间传递的快照：config 为 null 表示当前没有生效配置（默认展示） */
export interface RemoteConfigSnapshot {
  config: RemoteConfig | null
  fetchedAt: number
}

/** 落盘缓存文件结构（main/remote-config.ts 读写） */
export interface RemoteConfigCacheFile {
  fetchedAt: number
  config: RemoteConfig
}

export const EMPTY_REMOTE_CONFIG_SNAPSHOT: RemoteConfigSnapshot = {
  config: null,
  fetchedAt: 0,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function defaultMediaEntry(): RemoteMediaEntryConfig {
  return {
    visible: true,
    reason: '',
    tabs: { albums: true, videos: true, site: true },
  }
}

/** 默认生效配置（全部展示）；每次返回新对象，避免调用方修改共享状态 */
export function defaultRemoteConfig(): RemoteConfig {
  return { version: REMOTE_CONFIG_VERSION, entries: { media: defaultMediaEntry() } }
}

function parseExpiresAt(value: unknown): number | undefined | null {
  if (value === undefined || value === null || value === '')
    return undefined
  if (typeof value === 'number')
    return Number.isFinite(value) && value > 0 ? value : null
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function parseMediaEntry(value: unknown): RemoteMediaEntryConfig | null {
  if (value === undefined || value === null)
    return defaultMediaEntry()
  if (!isRecord(value))
    return null

  const visible = value.visible === undefined ? true : value.visible
  if (typeof visible !== 'boolean')
    return null

  let reason = ''
  if (value.reason !== undefined) {
    if (typeof value.reason !== 'string')
      return null
    reason = value.reason.trim().slice(0, 120)
  }

  const tabs = defaultMediaEntry().tabs
  if (value.tabs !== undefined) {
    if (!isRecord(value.tabs))
      return null
    for (const key of MEDIA_TAB_KEYS) {
      const flag = value.tabs[key]
      if (flag === undefined)
        continue
      if (typeof flag !== 'boolean')
        return null
      tabs[key] = flag
    }
  }

  return { visible, reason, tabs }
}

/**
 * 解析远端 JSON（对象）。任何字段类型不对、版本不认识都返回 null，由调用方按「未配置」处理。
 * 未知字段与未知 entry 一律忽略，便于服务端以后加开关而旧客户端不受影响。
 */
export function parseRemoteConfig(raw: unknown): RemoteConfig | null {
  if (!isRecord(raw))
    return null
  if (raw.version !== REMOTE_CONFIG_VERSION)
    return null

  const expiresAt = parseExpiresAt(raw.expiresAt)
  if (expiresAt === null)
    return null

  let media = defaultMediaEntry()
  if (raw.entries !== undefined && raw.entries !== null) {
    if (!isRecord(raw.entries))
      return null
    const parsedMedia = parseMediaEntry(raw.entries.media)
    if (!parsedMedia)
      return null
    media = parsedMedia
  }

  const config: RemoteConfig = {
    version: REMOTE_CONFIG_VERSION,
    entries: { media },
  }
  if (expiresAt !== undefined)
    config.expiresAt = expiresAt
  return config
}

export function isRemoteConfigExpired(
  config: RemoteConfig,
  fetchedAt: number,
  now: number = Date.now(),
): boolean {
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0)
    return true
  if (config.expiresAt !== undefined)
    return now >= config.expiresAt
  return now - fetchedAt >= REMOTE_CONFIG_MAX_STALE_MS
}

export function parseRemoteConfigCache(raw: unknown): RemoteConfigCacheFile | null {
  if (!isRecord(raw))
    return null
  const fetchedAt = Number(raw.fetchedAt)
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0)
    return null
  const config = parseRemoteConfig(raw.config)
  if (!config)
    return null
  return { fetchedAt, config }
}

/** 页面实际使用的影音开关（合并默认值，过期/无配置时全部展示） */
export interface EffectiveMediaConfig {
  visible: boolean
  reason: string
  tabs: Record<MediaTabKey, boolean>
}

export function resolveMediaConfig(
  snapshot: RemoteConfigSnapshot | null | undefined,
  now: number = Date.now(),
): EffectiveMediaConfig {
  const config = snapshot?.config
  const fetchedAt = snapshot?.fetchedAt ?? 0
  if (!config || isRemoteConfigExpired(config, fetchedAt, now))
    return defaultMediaEntry()
  return {
    visible: config.entries.media.visible,
    reason: config.entries.media.reason,
    tabs: { ...config.entries.media.tabs },
  }
}
