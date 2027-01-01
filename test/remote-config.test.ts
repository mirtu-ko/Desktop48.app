import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  defaultRemoteConfig,
  isRemoteConfigExpired,
  parseRemoteConfig,
  parseRemoteConfigCache,
  REMOTE_CONFIG_MAX_STALE_MS,
  resolveMediaConfig,
} from '../src/common/remote-config'

const { appMock } = vi.hoisted(() => ({
  appMock: { getVersion: () => '0.3.9', getPath: () => '' },
}))
vi.mock('electron', () => ({
  app: appMock,
  BrowserWindow: { getAllWindows: () => [] },
}))

const { RemoteConfigStore } = await import('../src/main/remote-config')

describe('远程配置解析', () => {
  it('空配置/缺省字段按全部展示处理', () => {
    const config = parseRemoteConfig({ version: 1, entries: {} })
    expect(config).not.toBeNull()
    expect(config?.entries.media).toEqual({
      visible: true,
      reason: '',
      tabs: { albums: true, videos: true, site: true },
    })
    expect(resolveMediaConfig({ config: config!, fetchedAt: Date.now() })).toEqual(config!.entries.media)
  })

  it('完整解析 visible / reason / tabs 并过滤未知字段', () => {
    const config = parseRemoteConfig({
      version: 1,
      expiresAt: 1_800_000_000_000,
      futureField: true,
      entries: {
        media: {
          visible: false,
          reason: '  临时维护  ',
          unknown: 1,
          tabs: { albums: true, videos: false, other: false },
        },
        unknownEntry: { visible: false },
      },
    })
    expect(config).toEqual({
      version: 1,
      expiresAt: 1_800_000_000_000,
      entries: {
        media: {
          visible: false,
          reason: '临时维护',
          tabs: { albums: true, videos: false, site: true },
        },
      },
    })
  })

  it('版本不认识 / 字段类型非法 / 过期时间非法一律返回 null（fail-open）', () => {
    expect(parseRemoteConfig(null)).toBeNull()
    expect(parseRemoteConfig([])).toBeNull()
    expect(parseRemoteConfig({ version: 2, entries: {} })).toBeNull()
    expect(parseRemoteConfig({ version: 1, entries: { media: { visible: 'false' } } })).toBeNull()
    expect(parseRemoteConfig({ version: 1, entries: { media: { tabs: { albums: 1 } } } })).toBeNull()
    expect(parseRemoteConfig({ version: 1, expiresAt: 'not-date', entries: {} })).toBeNull()
    expect(parseRemoteConfig({ version: 1, entries: 'oops' })).toBeNull()
  })

  it('expiresAt 支持 ISO 字符串；reason 截断到 120 字', () => {
    const config = parseRemoteConfig({
      version: 1,
      expiresAt: '2026-12-31T00:00:00.000Z',
      entries: { media: { reason: 'a'.repeat(200) } },
    })
    expect(config?.expiresAt).toBe(Date.parse('2026-12-31T00:00:00.000Z'))
    expect(config?.entries.media.reason.length).toBe(120)
  })

  it('到期或缓存超过最大信任时长后回退默认展示', () => {
    const now = 1_800_000_000_000
    const config = parseRemoteConfig({ version: 1, expiresAt: now + 1000, entries: { media: { visible: false } } })!
    expect(resolveMediaConfig({ config, fetchedAt: now }, now).visible).toBe(false)
    expect(isRemoteConfigExpired(config, now, now + 1000)).toBe(true)
    expect(resolveMediaConfig({ config, fetchedAt: now }, now + 1000).visible).toBe(true)

    const noExpiry = parseRemoteConfig({ version: 1, entries: { media: { visible: false } } })!
    expect(isRemoteConfigExpired(noExpiry, now, now + REMOTE_CONFIG_MAX_STALE_MS - 1)).toBe(false)
    expect(isRemoteConfigExpired(noExpiry, now, now + REMOTE_CONFIG_MAX_STALE_MS)).toBe(true)
    expect(resolveMediaConfig({ config: noExpiry, fetchedAt: now }, now + REMOTE_CONFIG_MAX_STALE_MS).tabs).toEqual({
      albums: true,
      videos: true,
      site: true,
    })
    expect(resolveMediaConfig(null)).toEqual(defaultRemoteConfig().entries.media)
  })

  it('落盘缓存校验 fetchedAt 与 config', () => {
    const config = parseRemoteConfig({ version: 1, entries: {} })!
    expect(parseRemoteConfigCache({ fetchedAt: 100, config })).toEqual({ fetchedAt: 100, config })
    expect(parseRemoteConfigCache({ fetchedAt: 0, config })).toBeNull()
    expect(parseRemoteConfigCache({ fetchedAt: 100, config: { version: 2 } })).toBeNull()
    expect(parseRemoteConfigCache('oops')).toBeNull()
  })
})

describe('remoteConfigStore', () => {
  let dir = ''
  let filePath = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'desktop48-remote-config-'))
    filePath = join(dir, 'remote-config.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function makeConfig(visible: boolean) {
    return { version: 1, entries: { media: { visible, tabs: { videos: false } } } }
  }

  it('拉取成功后更新快照、广播并写入本地缓存', async () => {
    const changes: unknown[] = []
    const store = new RemoteConfigStore({
      filePath,
      fetchConfig: async () => makeConfig(false),
      onChange: snapshot => changes.push(snapshot),
      refreshMs: 60_000,
    })
    store.start()
    await store.refresh()

    const snapshot = store.getSnapshot()
    expect(snapshot.config?.entries.media.visible).toBe(false)
    expect(snapshot.config?.entries.media.tabs.videos).toBe(false)
    expect(changes.length).toBeGreaterThanOrEqual(1)
    expect(changes.at(-1)).toEqual(snapshot)
    expect(existsSync(filePath)).toBe(true)
    const saved = JSON.parse(readFileSync(filePath, 'utf-8'))
    expect(saved.config.entries.media.visible).toBe(false)
    store.stop()
  })

  it('网络失败保留未过期缓存；缓存过期后 getSnapshot 回退空快照', async () => {
    let now = 10_000_000
    writeFileSync(filePath, JSON.stringify({ fetchedAt: now, config: makeConfig(false) }))
    const store = new RemoteConfigStore({
      filePath,
      fetchConfig: async () => {
        throw new Error('offline')
      },
      refreshMs: 60_000,
      now: () => now,
    })
    store.start()
    await store.refresh()
    expect(store.getSnapshot().config?.entries.media.visible).toBe(false)

    now += REMOTE_CONFIG_MAX_STALE_MS
    expect(store.getSnapshot()).toEqual({ config: null, fetchedAt: 0 })
    store.stop()
  })

  it('配置带 expiresAt 到期后立即视为未配置', async () => {
    let now = 10_000_000
    const store = new RemoteConfigStore({
      filePath,
      fetchConfig: async () => ({
        version: 1,
        expiresAt: now + 30_000,
        entries: { media: { visible: false } },
      }),
      refreshMs: 60_000,
      now: () => now,
    })
    store.start()
    await store.refresh()
    expect(store.getSnapshot().config?.entries.media.visible).toBe(false)

    now += 30_001
    expect(store.getSnapshot().config).toBeNull()
    store.stop()
  })

  it('远端返回非法配置时按默认 fail-open 并清掉旧缓存', async () => {
    writeFileSync(filePath, JSON.stringify({ fetchedAt: Date.now(), config: makeConfig(false) }))
    const changes: unknown[] = []
    const store = new RemoteConfigStore({
      filePath,
      fetchConfig: async () => ({ version: 99, entries: {} }),
      onChange: snapshot => changes.push(snapshot),
      refreshMs: 60_000,
    })
    store.start()
    await store.refresh()

    expect(store.getSnapshot()).toEqual({ config: null, fetchedAt: 0 })
    expect(changes.at(-1)).toEqual({ config: null, fetchedAt: 0 })
    expect(existsSync(filePath)).toBe(false)
    store.stop()
  })
})
