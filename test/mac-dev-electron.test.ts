import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { macDevElectron, pruneStaleDevCaches } from '../scripts/mac-dev-electron'
import { createTempDir } from './helpers/temp-dir'

function makeCache(root: string, name: string): string {
  const directory = join(root, 'node_modules/.cache', name)
  mkdirSync(directory, { recursive: true })
  return directory
}

function makeFakeProject(root: string, version = '45.7.0', iconContent = 'icon-v1'): void {
  const electronApp = join(root, 'node_modules/electron/dist/Electron.app')
  mkdirSync(join(electronApp, 'Contents/MacOS'), { recursive: true })
  mkdirSync(join(electronApp, 'Contents/Resources'), { recursive: true })
  writeFileSync(join(electronApp, 'Contents/MacOS/Electron'), 'binary', 'utf8')
  writeFileSync(join(electronApp, 'Contents/Info.plist'), '<plist/>', 'utf8')
  writeFileSync(join(root, 'node_modules/electron/dist/version'), `${version}\n`, 'utf8')
  mkdirSync(join(root, 'build'), { recursive: true })
  writeFileSync(join(root, 'build/icon.icns'), iconContent, 'utf8')
}

describe('pruneStaleDevCaches', () => {
  it('注销并删除旧版带哈希副本与残留 prepare-* 目录，保留当前目录与无关缓存', () => {
    const root = createTempDir('desktop48-electron-prune-')
    const current = makeCache(root, 'desktop48-electron')
    const leftoverPrepare = join(current, 'prepare-abandoned')
    mkdirSync(join(leftoverPrepare, 'Desktop48 Dev.app'), { recursive: true })
    mkdirSync(join(current, 'Desktop48 Dev.app'), { recursive: true })
    const oldA = makeCache(root, 'desktop48-electron-45.7.0-arm64-69266c9e0e23')
    const oldB = makeCache(root, 'desktop48-electron-45.7.0-arm64-92d2c2fa30ac')
    makeCache(root, 'unrelated-cache')

    const unregister = vi.fn()
    const pruned = pruneStaleDevCaches(root, current, unregister)

    expect(pruned).toBe(3)
    expect(unregister.mock.calls.map(([bundle]) => bundle).sort()).toEqual([
      join(leftoverPrepare, 'Desktop48 Dev.app'),
      join(oldA, 'Desktop48 Dev.app'),
      join(oldB, 'Desktop48 Dev.app'),
    ].sort())
    expect(readdirSync(join(root, 'node_modules/.cache')).sort()).toEqual([
      'desktop48-electron',
      'unrelated-cache',
    ])
    expect(readdirSync(current)).toEqual(['Desktop48 Dev.app'])
  })

  it('注销回调抛错时仍继续删除旧副本', () => {
    const root = createTempDir('desktop48-electron-prune-err-')
    const current = makeCache(root, 'desktop48-electron')
    makeCache(root, 'desktop48-electron-45.7.0-arm64-legacy')

    const pruned = pruneStaleDevCaches(root, current, () => {
      throw new Error('lsregister failed')
    })

    expect(pruned).toBe(1)
    expect(readdirSync(join(root, 'node_modules/.cache'))).toEqual(['desktop48-electron'])
  })

  it('缓存目录不存在时直接返回 0', () => {
    const root = createTempDir('desktop48-electron-prune-empty-')
    expect(pruneStaleDevCaches(root, join(root, 'node_modules/.cache/desktop48-electron'), vi.fn())).toBe(0)
  })
})

describe('macDevElectron', () => {
  it('首次构建写入固定路径与 stamp、清理旧缓存并刷新注册，再次调用命中缓存直接复用', () => {
    const root = createTempDir('desktop48-electron-build-')
    makeFakeProject(root)
    const oldCache = makeCache(root, 'desktop48-electron-45.7.0-arm64-69266c9e0e23')
    const currentDir = join(root, 'node_modules/.cache/desktop48-electron')
    const leftoverPrepare = join(currentDir, 'prepare-crashed')
    mkdirSync(leftoverPrepare, { recursive: true })

    const deps = {
      verifyCodesign: vi.fn(() => true),
      configureBundle: vi.fn(),
      signBundle: vi.fn(),
      registerBundle: vi.fn(),
      unregisterBundle: vi.fn(),
    }

    const expectedBundle = join(currentDir, 'Desktop48 Dev.app')
    const expectedExec = join(expectedBundle, 'Contents/MacOS/Electron')

    expect(macDevElectron(root, deps)).toBe(expectedExec)
    expect(existsSync(expectedExec)).toBe(true)
    expect(existsSync(oldCache)).toBe(false)
    expect(existsSync(leftoverPrepare)).toBe(false)
    expect(deps.configureBundle).toHaveBeenCalledTimes(1)
    expect(deps.signBundle).toHaveBeenCalledTimes(1)
    expect(deps.registerBundle).toHaveBeenCalledWith(expectedBundle)
    expect(deps.unregisterBundle.mock.calls.map(([bundle]) => bundle).sort()).toEqual([
      join(leftoverPrepare, 'Desktop48 Dev.app'),
      join(oldCache, 'Desktop48 Dev.app'),
    ].sort())

    // 第二次调用命中固定目录与 stamp，不再重建也不重复注册
    vi.clearAllMocks()
    expect(macDevElectron(root, deps)).toBe(expectedExec)
    expect(deps.verifyCodesign).toHaveBeenCalledWith(expectedBundle)
    expect(deps.configureBundle).not.toHaveBeenCalled()
    expect(deps.signBundle).not.toHaveBeenCalled()
    expect(deps.registerBundle).not.toHaveBeenCalled()
  })

  it('命中缓存但存在残留副本时清理并补刷注册', () => {
    const root = createTempDir('desktop48-electron-hit-prune-')
    makeFakeProject(root)
    const deps = {
      verifyCodesign: vi.fn(() => true),
      configureBundle: vi.fn(),
      signBundle: vi.fn(),
      registerBundle: vi.fn(),
      unregisterBundle: vi.fn(),
    }
    macDevElectron(root, deps)
    vi.clearAllMocks()

    const stalePrepare = join(root, 'node_modules/.cache/desktop48-electron/prepare-killed')
    mkdirSync(stalePrepare, { recursive: true })

    macDevElectron(root, deps)
    expect(existsSync(stalePrepare)).toBe(false)
    expect(deps.configureBundle).not.toHaveBeenCalled()
    expect(deps.unregisterBundle).toHaveBeenCalledWith(join(stalePrepare, 'Desktop48 Dev.app'))
    expect(deps.registerBundle).toHaveBeenCalledWith(join(root, 'node_modules/.cache/desktop48-electron/Desktop48 Dev.app'))
  })

  it('stamp 变化或签名校验失败时原地重建并刷新注册', () => {
    const root = createTempDir('desktop48-electron-rebuild-')
    makeFakeProject(root, '45.7.0', 'icon-v1')
    const deps = {
      verifyCodesign: vi.fn(() => true),
      configureBundle: vi.fn(),
      signBundle: vi.fn(),
      registerBundle: vi.fn(),
      unregisterBundle: vi.fn(),
    }
    const stampPath = join(root, 'node_modules/.cache/desktop48-electron/revision')
    macDevElectron(root, deps)
    const firstStamp = readFileSync(stampPath, 'utf8').trim()

    // 图标变更导致 stamp 不匹配，触发原地重建
    vi.clearAllMocks()
    writeFileSync(join(root, 'build/icon.icns'), 'icon-v2', 'utf8')
    macDevElectron(root, deps)
    const secondStamp = readFileSync(stampPath, 'utf8').trim()

    expect(secondStamp).not.toBe(firstStamp)
    expect(deps.configureBundle).toHaveBeenCalledTimes(1)
    expect(deps.signBundle).toHaveBeenCalledTimes(1)
    expect(deps.registerBundle).toHaveBeenCalledTimes(1)

    // 签名校验失败也会触发原地重建
    vi.clearAllMocks()
    deps.verifyCodesign.mockReturnValueOnce(false)
    macDevElectron(root, deps)
    expect(deps.configureBundle).toHaveBeenCalledTimes(1)
    expect(deps.signBundle).toHaveBeenCalledTimes(1)
    expect(deps.registerBundle).toHaveBeenCalledTimes(1)
  })
})
