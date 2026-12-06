import type { ClearCacheResult, StorageUsage } from '@preload/ipc-contract'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { mapWithConcurrency } from '@common/concurrency'
import { app, session } from 'electron'
import { log, warn } from './logger'

/**
 * 缓存占用统计与浏览器缓存清理的唯一口径：设置页卡片与启动阈值清理共用。
 * 只统计/清理缓存目录，localStorage 与登录凭证都不在其中；Chromium 缓存单池、无法按 URL 驱逐，
 * 靠磁盘上限 + LRU 淘汰，手动清理只是「回收磁盘」的逃生口。
 */

/**
 * Chromium HTTP 缓存硬上限（--disk-cache-size）：512MB 远大于头像/封面热集合，超限按 LRU
 * 淘汰，先出局的是只看一次的消息图片；直播/回放/录制不进这个缓存。
 */
export const DISK_CACHE_LIMIT_BYTES = 512 * 1024 * 1024

/** 兜底清理阈值 1GB：覆盖 HTTP 上限管不到的代码/着色器缓存与历史文件；正常到不了 */
export const CACHE_AUTO_CLEAN_THRESHOLD_BYTES = 1024 * 1024 * 1024

/** 启动后延迟清理：避开首屏渲染与登录请求，不在刚打开时抢磁盘 IO */
const AUTO_CLEAN_DELAY_MS = 20 * 1000

/**
 * 目录统计有界并发：Chromium 缓存目录常有上万小文件，并发 stat/dir 比串行快一个量级。
 *
 * 注意这里的「有界」是逐层的：递归不共享信号量，实际在途任务数上界约为 DIR_CONCURRENCY^深度
 * （再乘以每层的 STAT_CONCURRENCY）。真实缓存目录只有 2–3 层，量级可控；
 * 若将来统计更深的目录树，要把信号量传到下一层而不是只靠这两个常量。
 */
const STAT_CONCURRENCY = 32
const DIR_CONCURRENCY = 8

/**
 * 计入「缓存」的目录（相对 userData），口径与 clearData(['cache']) 一致；
 * GPUPersistentCache 存 WebGPU 持久化数据、BrowsingDataRemover 不清，故不列。
 */
export const BROWSER_CACHE_DIRS = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'ShaderCache',
  'GrShaderCache',
  'Shared Dictionary',
  'VideoDecodeStats',
] as const

/** 成员库文件名 */
const DATABASE_FILE = 'database.json'
const FFMPEG_DIR = 'ffmpeg'

async function safeFileSize(fullPath: string): Promise<number> {
  try {
    return (await stat(fullPath)).size
  }
  catch {
    // 并发写入/淘汰时文件可能已消失，统计不需要精确到字节
    return 0
  }
}

/** 递归统计目录占用（逐层有界并发，见 DIR_CONCURRENCY 注释）；目录不存在或文件遍历中被删按 0 处理，不跟随符号链接 */
export async function directorySize(root: string): Promise<number> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  }
  catch {
    return 0
  }
  const subdirs: string[] = []
  const files: string[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      continue
    const fullPath = path.join(root, entry.name)
    if (entry.isDirectory())
      subdirs.push(fullPath)
    else if (entry.isFile())
      files.push(fullPath)
  }
  const [fileSizes, dirSizes] = await Promise.all([
    files.length ? mapWithConcurrency(files, STAT_CONCURRENCY, safeFileSize) : Promise.resolve([]),
    subdirs.length ? mapWithConcurrency(subdirs, DIR_CONCURRENCY, directorySize) : Promise.resolve([]),
  ])
  let total = 0
  for (const size of fileSizes)
    total += size
  for (const size of dirSizes)
    total += size
  return total
}

async function collectDatabaseBytes(userDataDir: string): Promise<number> {
  try {
    const entries = await readdir(userDataDir, { withFileTypes: true })
    const dbFiles = entries
      .filter(entry => entry.isFile() && (entry.name === DATABASE_FILE || entry.name.startsWith(`${DATABASE_FILE}.`)))
      .map(entry => path.join(userDataDir, entry.name))
    const sizes = await mapWithConcurrency(dbFiles, STAT_CONCURRENCY, safeFileSize)
    return sizes.reduce((sum, size) => sum + size, 0)
  }
  catch {
    // userData 尚未创建
    return 0
  }
}

/** 汇总 userData 占用（纯 IO，不依赖 app，便于单测）；databaseBytes 含 database.json 及其备份/隔离文件 */
export async function collectStorageUsage(userDataDir: string): Promise<StorageUsage> {
  const [cacheSizes, databaseBytes, ffmpegBytes] = await Promise.all([
    Promise.all(BROWSER_CACHE_DIRS.map(dir => directorySize(path.join(userDataDir, dir)))),
    collectDatabaseBytes(userDataDir),
    directorySize(path.join(userDataDir, FFMPEG_DIR)),
  ])

  return {
    cacheBytes: cacheSizes.reduce((sum, size) => sum + size, 0),
    databaseBytes,
    ffmpegBytes,
    cacheLimitBytes: DISK_CACHE_LIMIT_BYTES,
  }
}

/** 读取当前 userData 的占用明细（IPC getStorageUsage 的实现） */
export function getStorageUsage(): Promise<StorageUsage> {
  return collectStorageUsage(app.getPath('userData'))
}

/**
 * 清理缓存（IPC clearCache）。用 clearData(['cache']) 而非无参 clearStorageData()：后者会连
 * localStorage / IndexedDB / Cookies 一起清掉用户设置与登录态。in-flight 守卫在这里，
 * 手动清理与启动兜底共用：并发两次 clearData 会让 before/after 互相污染。
 */
let clearing: Promise<ClearCacheResult> | null = null

export function clearBrowserCache(): Promise<ClearCacheResult> {
  clearing ??= runClearBrowserCache().finally(() => {
    clearing = null
  })
  return clearing
}

async function runClearBrowserCache(): Promise<ClearCacheResult> {
  const userDataDir = app.getPath('userData')
  const before = await collectStorageUsage(userDataDir)
  try {
    await session.defaultSession.clearData({ dataTypes: ['cache'] })
  }
  catch (error) {
    // 清理失败通常是 session 未就绪，向上抛给渲染层提示
    warn('[cache-storage] 清理浏览器缓存失败:', error)
    throw error
  }
  const usage = await collectStorageUsage(userDataDir)
  const freedBytes = Math.max(0, before.cacheBytes - usage.cacheBytes)
  log('[cache-storage] 缓存已清理:', { before: before.cacheBytes, after: usage.cacheBytes, freedBytes })
  return { freedBytes, usage }
}

/** 启动后延迟检查一次，仅超过阈值才清；定时器 unref，退出应用不被后台任务拖住 */
export function scheduleCacheAutoClean(): void {
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const usage = await getStorageUsage()
        if (usage.cacheBytes <= CACHE_AUTO_CLEAN_THRESHOLD_BYTES)
          return
        log('[cache-storage] 缓存超过阈值，自动清理:', usage.cacheBytes)
        await clearBrowserCache()
      }
      catch (error) {
        // 尽力而为：失败不影响使用，也不弹窗打扰
        warn('[cache-storage] 自动清理缓存失败:', error)
      }
    })()
  }, AUTO_CLEAN_DELAY_MS)
  timer.unref?.()
}
