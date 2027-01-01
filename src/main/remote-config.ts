/**
 * 远程配置（紧急开关）主进程模块：拉取、本地缓存、定时刷新与广播。
 *
 * 与业务请求完全解耦：远端不可达 / 返回格式错误时保留未过期缓存或回退默认展示（fail-open），
 * 绝不阻塞窗口创建与页面渲染。渲染层通过 getRemoteConfig 取当前快照并订阅 remoteConfigChanged。
 */
import type { RemoteConfigCacheFile, RemoteConfigSnapshot } from '@common/remote-config'
import { join } from 'node:path'
import {
  EMPTY_REMOTE_CONFIG_SNAPSHOT,
  isRemoteConfigExpired,
  parseRemoteConfig,
  parseRemoteConfigCache,
  REMOTE_CONFIG_MAX_STALE_MS,
  REMOTE_CONFIG_REFRESH_MS,
  REMOTE_CONFIG_TIMEOUT_MS,
  REMOTE_CONFIG_URL,
} from '@common/remote-config'
import { app } from 'electron'
import { broadcastIpc } from './ipc/send'
import { log } from './logger'
import { SafeJSONFileSync } from './safe-json-file-sync'

export interface RemoteConfigStoreOptions {
  filePath: string
  fetchConfig: () => Promise<unknown>
  onChange?: (snapshot: RemoteConfigSnapshot) => void
  refreshMs?: number
  now?: () => number
}

/** 可注入依赖的核心状态机（便于单测；单例在文件底部接线主进程） */
export class RemoteConfigStore {
  private readonly storage: SafeJSONFileSync<unknown>
  private readonly fetchConfig: () => Promise<unknown>
  private readonly onChange: (snapshot: RemoteConfigSnapshot) => void
  private readonly refreshMs: number
  private readonly now: () => number

  /** 最近一次成功拉取（或磁盘缓存）的原始快照；是否过期由 activeSnapshot 统一判断 */
  private raw: RemoteConfigSnapshot = EMPTY_REMOTE_CONFIG_SNAPSHOT
  private lastPublished = JSON.stringify(EMPTY_REMOTE_CONFIG_SNAPSHOT)
  private started = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<void> | null = null

  constructor(options: RemoteConfigStoreOptions) {
    this.storage = new SafeJSONFileSync<unknown>(options.filePath)
    this.fetchConfig = options.fetchConfig
    this.onChange = options.onChange ?? (() => {})
    this.refreshMs = options.refreshMs ?? REMOTE_CONFIG_REFRESH_MS
    this.now = options.now ?? Date.now
  }

  /** 同步读盘缓存并启动首次拉取与定时刷新（不等待网络） */
  start(): void {
    if (this.started)
      return
    this.started = true
    const cached = parseRemoteConfigCache(this.storage.read())
    if (cached)
      this.raw = { config: cached.config, fetchedAt: cached.fetchedAt }
    this.publish()
    this.schedule()
    void this.refresh()
  }

  stop(): void {
    this.started = false
    if (this.timer)
      clearTimeout(this.timer)
    this.timer = null
  }

  /** 当前生效快照：过期或无配置时返回空快照（渲染层据此回退默认全部展示） */
  getSnapshot(): RemoteConfigSnapshot {
    return this.activeSnapshot()
  }

  /** 拉取并落地；并发调用复用同一个在途请求 */
  refresh(): Promise<void> {
    if (this.inFlight)
      return this.inFlight
    this.inFlight = this.runRefresh().finally(() => {
      this.inFlight = null
      if (this.started)
        this.schedule()
    })
    return this.inFlight
  }

  private activeSnapshot(): RemoteConfigSnapshot {
    const { config, fetchedAt } = this.raw
    if (!config || isRemoteConfigExpired(config, fetchedAt, this.now()))
      return EMPTY_REMOTE_CONFIG_SNAPSHOT
    return { config, fetchedAt }
  }

  private publish(): void {
    const snapshot = this.activeSnapshot()
    const serialized = JSON.stringify(snapshot)
    if (serialized === this.lastPublished)
      return
    this.lastPublished = serialized
    this.onChange(snapshot)
  }

  private async runRefresh(): Promise<void> {
    let raw: unknown
    try {
      raw = await this.fetchConfig()
    }
    catch (error) {
      log('[remote-config] 拉取失败，保留未过期的本地缓存：', error instanceof Error ? error.message : error)
      // 缓存可能恰好在本次失败前到期：由 publish 广播回退默认
      this.publish()
      return
    }

    const config = parseRemoteConfig(raw)
    if (!config) {
      // 服务端返回了 2xx 但内容非法 / 版本不认识：按「未配置」立即 fail-open，并清掉旧缓存
      log('[remote-config] 远端配置格式无效，回退默认展示')
      try {
        this.storage.remove()
      }
      catch (error) {
        log('[remote-config] 清理无效远端配置缓存失败：', error)
      }
      this.raw = EMPTY_REMOTE_CONFIG_SNAPSHOT
      this.publish()
      return
    }

    const fetchedAt = this.now()
    this.raw = { config, fetchedAt }
    try {
      const cacheFile: RemoteConfigCacheFile = { fetchedAt, config }
      this.storage.write(cacheFile)
    }
    catch (error) {
      // 落盘失败只影响下次启动的离线兜底，不影响本次内存生效
      log('[remote-config] 写入本地缓存失败：', error)
    }
    const media = config.entries.media
    log(
      '[remote-config] 已更新：影音入口',
      media.visible ? '展示' : '隐藏',
      `（专辑 ${media.tabs.albums ? '开' : '关'} / 官方视频 ${media.tabs.videos ? '开' : '关'} / 官网精选 ${media.tabs.site ? '开' : '关'}）`,
    )
    this.publish()
  }

  private nextDelay(): number {
    const { config, fetchedAt } = this.raw
    if (!config)
      return this.refreshMs
    const expiry = config.expiresAt ?? fetchedAt + REMOTE_CONFIG_MAX_STALE_MS
    const remaining = expiry - this.now()
    if (remaining <= 0)
      return this.refreshMs
    // 到期后多等 1s 再触发，确保 activeSnapshot 已判定为过期并广播默认配置
    return Math.min(this.refreshMs, remaining + 1000)
  }

  private schedule(): void {
    if (!this.started)
      return
    if (this.timer)
      clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      // 先广播过期回退，再尝试刷新（成功则继续广播新配置）
      this.publish()
      void this.refresh()
    }, this.nextDelay())
    ;(this.timer as { unref?: () => void }).unref?.()
  }
}

async function fetchRemoteConfig(): Promise<unknown> {
  const response = await fetch(REMOTE_CONFIG_URL, {
    headers: {
      'Accept': 'application/json',
      'User-Agent': `Desktop48/${app.getVersion()}`,
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(REMOTE_CONFIG_TIMEOUT_MS),
  })
  if (!response.ok)
    throw new Error(`HTTP ${response.status}`)
  return await response.json()
}

let store: RemoteConfigStore | null = null
let started = false

function getStore(): RemoteConfigStore {
  if (!store) {
    store = new RemoteConfigStore({
      filePath: join(app.getPath('userData'), 'remote-config.json'),
      fetchConfig: fetchRemoteConfig,
      onChange: snapshot => broadcastIpc('remoteConfigChanged', snapshot),
    })
  }
  return store
}

/** app ready 后调用：同步加载磁盘缓存并异步刷新，不阻塞窗口创建 */
export function startRemoteConfig(): void {
  if (started)
    return
  started = true
  getStore().start()
}

export function getRemoteConfigSnapshot(): RemoteConfigSnapshot {
  return store ? store.getSnapshot() : EMPTY_REMOTE_CONFIG_SNAPSHOT
}

/** 测试 / 退出清理用 */
export function stopRemoteConfig(): void {
  store?.stop()
  store = null
  started = false
}
