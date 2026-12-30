import { mkdirSync, readdirSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pruneStaleDevCaches } from '../scripts/mac-dev-electron'
import { createTempDir } from './helpers/temp-dir'

const DAY_MS = 24 * 60 * 60 * 1000

function makeCache(root: string, name: string, now: number, ageDays: number): string {
  const directory = join(root, 'node_modules/.cache', name)
  mkdirSync(directory, { recursive: true })
  const time = new Date(now - ageDays * DAY_MS)
  utimesSync(directory, time, time)
  return directory
}

describe('pruneStaleDevCaches', () => {
  it('仅删除超出保留名额且长期未使用的旧副本', () => {
    const root = createTempDir('desktop48-electron-prune-')
    const now = Date.UTC(2026, 11, 30)
    const current = makeCache(root, 'desktop48-electron-current', now, 60)
    makeCache(root, 'desktop48-electron-newest', now, 1)
    makeCache(root, 'desktop48-electron-newer', now, 2)
    makeCache(root, 'desktop48-electron-recent', now, 5)
    makeCache(root, 'desktop48-electron-stale', now, 20)
    makeCache(root, 'desktop48-electron-oldest', now, 30)
    makeCache(root, 'unrelated-cache', now, 30)

    pruneStaleDevCaches(root, current, now)

    expect(readdirSync(join(root, 'node_modules/.cache')).sort()).toEqual([
      'desktop48-electron-current',
      'desktop48-electron-newer',
      'desktop48-electron-newest',
      'desktop48-electron-recent',
      'unrelated-cache',
    ])
  })

  it('缓存目录不存在时直接返回', () => {
    const root = createTempDir('desktop48-electron-prune-empty-')
    expect(() => pruneStaleDevCaches(root, join(root, 'node_modules/.cache/desktop48-electron-current'))).not.toThrow()
  })
})
