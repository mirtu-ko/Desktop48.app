import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

// 修改副本的生成、签名或资源写入逻辑时递增，避免复用旧逻辑生成的缓存。
const DEV_BUNDLE_SCHEMA_VERSION = 2
const APP_NAME = 'Desktop48 Dev'
const CACHE_DIR = 'desktop48-electron'
const LEGACY_CACHE_PREFIX = 'desktop48-electron-'
const PREPARE_PREFIX = 'prepare-'
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

export interface MacDevElectronDeps {
  verifyCodesign?: (bundle: string) => boolean
  configureBundle?: (bundle: string, identity: Record<string, string>, icon: string) => void
  signBundle?: (bundle: string) => void
  registerBundle?: (bundle: string) => void
  unregisterBundle?: (bundle: string) => void
}

function runLsregister(bundle: string, flag: '-f' | '-u'): void {
  if (process.platform !== 'darwin' || !existsSync(LSREGISTER))
    return
  const result = spawnSync(LSREGISTER, [flag, bundle], { encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr?.trim() || `exit ${result.status ?? 'unknown'}`
    console.error(`[macOS] LaunchServices ${flag === '-u' ? '注销' : '注册'}失败 (${bundle}):`, detail)
  }
}

function defaultVerifyCodesign(bundle: string): boolean {
  return spawnSync('/usr/bin/codesign', ['--verify', '--deep', bundle]).status === 0
}

function defaultConfigureBundle(bundle: string, identity: Record<string, string>, icon: string): void {
  const plist = join(bundle, 'Contents/Info.plist')
  for (const [key, value] of Object.entries(identity))
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
  copyFileSync(icon, join(bundle, 'Contents/Resources', identity.CFBundleIconFile))
}

function defaultSignBundle(bundle: string): void {
  // 修改 Info.plist 和图标后需重新签名。使用本地 ad-hoc 签名，无需开发者证书。
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle])
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', bundle])
}

function removeStaleDirectory(directory: string, unregister: (bundle: string) => void): boolean {
  try {
    unregister(join(directory, `${APP_NAME}.app`))
  }
  catch {}
  try {
    rmSync(directory, { recursive: true, force: true })
    return true
  }
  catch {
    return false
  }
}

/**
 * 清理旧版按哈希分目录留下的同 Bundle ID 开发副本，以及异常终止后残留在固定目录内的 prepare-* 临时目录。
 * 多个同 CFBundleIdentifier 的 .app 并存会让 macOS LaunchServices 把通知点击路由到旧副本。
 */
export function pruneStaleDevCaches(
  root: string,
  current: string,
  unregister: (bundle: string) => void = bundle => runLsregister(bundle, '-u'),
): number {
  let pruned = 0
  const cacheRoot = join(root, 'node_modules/.cache')
  try {
    for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(LEGACY_CACHE_PREFIX))
        continue
      const directory = join(cacheRoot, entry.name)
      if (directory === current)
        continue
      if (removeStaleDirectory(directory, unregister))
        pruned += 1
    }
  }
  catch {}

  try {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(PREPARE_PREFIX))
        continue
      if (removeStaleDirectory(join(current, entry.name), unregister))
        pruned += 1
    }
  }
  catch {}

  return pruned
}

function readStamp(stampPath: string): string | undefined {
  try {
    return readFileSync(stampPath, 'utf8').trim()
  }
  catch {
    return undefined
  }
}

// 独立的 Bundle ID 让 macOS 分开管理开发版、正式版和其他 Electron 应用的通知。
// 固定单一路径并在替换后刷新 LaunchServices，避免同 Bundle ID 多副本并存导致通知点开空壳 Electron。
// 保留 Electron 可执行文件名，避免改变 app.isPackaged 和开发入口的行为。
export function macDevElectron(root: string, deps: MacDevElectronDeps = {}): string {
  const verifyCodesign = deps.verifyCodesign ?? defaultVerifyCodesign
  const configureBundle = deps.configureBundle ?? defaultConfigureBundle
  const signBundle = deps.signBundle ?? defaultSignBundle
  const registerBundle = deps.registerBundle ?? (bundle => runLsregister(bundle, '-f'))
  const unregisterBundle = deps.unregisterBundle ?? (bundle => runLsregister(bundle, '-u'))

  const dist = join(root, 'node_modules/electron/dist')
  const version = readFileSync(join(dist, 'version'), 'utf8').trim()
  const identity = {
    CFBundleIdentifier: 'com.electron.desktop48.dev',
    CFBundleName: APP_NAME,
    CFBundleDisplayName: APP_NAME,
    CFBundleIconFile: 'desktop48.icns',
  }
  const icon = join(root, 'build/icon.icns')
  // 版本、架构、生成逻辑、应用信息或图标变化时才重建，避免每次启动都复制和签名。
  const revision = createHash('sha256')
    .update(`schema:${DEV_BUNDLE_SCHEMA_VERSION}\0`)
    .update(JSON.stringify(identity))
    .update(readFileSync(icon))
    .digest('hex')
    .slice(0, 12)
  const expectedStamp = `${version}-${process.arch}-${revision}`
  const directory = join(root, 'node_modules/.cache', CACHE_DIR)
  const cache = join(directory, `${APP_NAME}.app`)
  const stampPath = join(directory, 'revision')
  const executable = join(cache, 'Contents/MacOS/Electron')

  if (
    readStamp(stampPath) === expectedStamp
    && existsSync(executable)
    && verifyCodesign(cache)
  ) {
    if (pruneStaleDevCaches(root, directory, unregisterBundle) > 0)
      registerBundle(cache)
    return executable
  }

  // 在临时目录签名，失败时只清理本次副本。支持写时复制的文件系统可减少磁盘占用。
  mkdirSync(directory, { recursive: true })
  const temp = mkdtempSync(join(directory, PREPARE_PREFIX))
  try {
    const bundle = join(temp, `${APP_NAME}.app`)
    cpSync(join(dist, 'Electron.app'), bundle, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
    configureBundle(bundle, identity, icon)
    signBundle(bundle)
    rmSync(cache, { recursive: true, force: true })
    renameSync(bundle, cache)
    writeFileSync(stampPath, `${expectedStamp}\n`, 'utf8')
  }
  finally {
    rmSync(temp, { recursive: true, force: true })
  }

  pruneStaleDevCaches(root, directory, unregisterBundle)
  registerBundle(cache)
  return executable
}
