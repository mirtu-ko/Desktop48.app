import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

// 修改副本的生成、签名或资源写入逻辑时递增，避免复用旧逻辑生成的缓存。
const DEV_BUNDLE_SCHEMA_VERSION = 1
const CACHE_PREFIX = 'desktop48-electron-'
// 包含当前副本在内最多保留三份；其余超过 14 天未使用的旧副本会被清理。
const CACHE_KEEP_COUNT = 3
const CACHE_MAX_IDLE_MS = 14 * 24 * 60 * 60 * 1000

export function pruneStaleDevCaches(root: string, current: string, now = Date.now()): void {
  const cacheRoot = join(root, 'node_modules/.cache')
  let entries
  try {
    entries = readdirSync(cacheRoot, { withFileTypes: true })
  }
  catch {
    return
  }

  const candidates: { directory: string, mtimeMs: number }[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(CACHE_PREFIX))
      continue
    const directory = join(cacheRoot, entry.name)
    if (directory === current)
      continue
    try {
      candidates.push({ directory, mtimeMs: statSync(directory).mtimeMs })
    }
    catch {}
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  // 前面的名额留给当前副本和最近两份旧副本；更旧的副本还需超过闲置期限才会删除。
  for (const { directory, mtimeMs } of candidates.slice(CACHE_KEEP_COUNT - 1)) {
    if (now - mtimeMs < CACHE_MAX_IDLE_MS)
      continue
    try {
      rmSync(directory, { recursive: true, force: true })
    }
    catch {}
  }
}

// 独立的 Bundle ID 让 macOS 分开管理开发版、正式版和其他 Electron 应用的通知。
// 保留 Electron 可执行文件名，避免改变 app.isPackaged 和开发入口的行为。
export function macDevElectron(root: string): string {
  const dist = join(root, 'node_modules/electron/dist')
  const version = readFileSync(join(dist, 'version'), 'utf8').trim()
  const name = 'Desktop48 Dev'
  const identity = {
    CFBundleIdentifier: 'com.electron.desktop48.dev',
    CFBundleName: name,
    CFBundleDisplayName: name,
    CFBundleIconFile: 'desktop48.icns',
  }
  const icon = join(root, 'build/icon.icns')
  // 版本、架构、生成逻辑、应用信息或图标变化时才换缓存，避免每次启动都复制和签名。
  const revision = createHash('sha256')
    .update(`schema:${DEV_BUNDLE_SCHEMA_VERSION}\0`)
    .update(JSON.stringify(identity))
    .update(readFileSync(icon))
    .digest('hex')
    .slice(0, 12)
  const directory = join(root, 'node_modules/.cache', `${CACHE_PREFIX}${version}-${process.arch}-${revision}`)
  const cache = join(directory, `${name}.app`)
  const executable = join(cache, 'Contents/MacOS/Electron')
  if (existsSync(executable) && spawnSync('/usr/bin/codesign', ['--verify', '--deep', cache]).status === 0) {
    pruneStaleDevCaches(root, directory)
    return executable
  }

  // 在临时目录签名，失败时只清理本次副本。支持写时复制的文件系统可减少磁盘占用。
  mkdirSync(directory, { recursive: true })
  const temp = mkdtempSync(join(directory, 'prepare-'))
  try {
    const bundle = join(temp, `${name}.app`)
    cpSync(join(dist, 'Electron.app'), bundle, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
    const plist = join(bundle, 'Contents/Info.plist')
    for (const [key, value] of Object.entries(identity))
      execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
    copyFileSync(icon, join(bundle, 'Contents/Resources', identity.CFBundleIconFile))

    // 修改 Info.plist 和图标后需重新签名。使用本地 ad-hoc 签名，无需开发者证书。
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle])
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', bundle])
    rmSync(cache, { recursive: true, force: true })
    renameSync(bundle, cache)
    pruneStaleDevCaches(root, directory)
    return executable
  }
  finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
